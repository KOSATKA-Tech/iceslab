#!/usr/bin/env python3
"""KOSATKA batch network diagnostics. JSON output contains aggregate observations."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
from pathlib import Path
import platform
import re
import socket
from statistics import median, pstdev
import subprocess
import sys
import time

FLEET = ("kosatka-lv-exit-3", "kosatka-cz-exit-4", "kosatka-ru-exit-5", "kosatka-tr-exit-6",
         "kosatka-de-exit-7", "kosatka-ru-exit-11", "kosatka-nl-exit-12", "kosatka-panel", "kosatka-bot")


def run(argv, timeout=9, data=None):
    try:
        p = subprocess.run(argv, text=True, input=data, capture_output=True, timeout=timeout)
        return p.returncode, p.stdout
    except (OSError, subprocess.TimeoutExpired):
        return 124, ""


def aggregate(values):
    if not values:
        return None
    samples = sorted(values)
    return {"n": len(samples), "p50": round(median(samples), 3),
            "p95": round(samples[math.ceil(len(samples) * 0.95) - 1], 3),
            "stddev": round(pstdev(samples), 3)}


def icmp(host, interface=None, payload=None):
    mac = platform.system() == "Darwin"
    cmd = ["ping", "-n", "-c", "10" if payload is None else "2", "-i", ".25",
           "-W", "1000" if mac else "1"]
    if interface:
        cmd += ["-b" if mac else "-I", interface]
    if payload is not None:
        cmd += (["-D"] if mac else ["-M", "do"]) + ["-s", str(payload)]
    code, stdout = run(cmd + [host])
    m = re.search(r"(\d+) packets transmitted, (\d+)(?: packets)? received", stdout)
    by_sequence = {}
    for number, delay in re.findall(r"icmp_seq=(\d+)[^\n]*?time[=<]([\d.]+) ms", stdout):
        by_sequence.setdefault(number, float(delay))
    values = list(by_sequence.values())
    if not m:
        return {"error": code}
    return {"sent": int(m[1]), "received": int(m[2]), "loss_pct": round(100*(1-int(m[2])/int(m[1])), 1),
            "rtt_ms": aggregate(values)}


def https(proxy=None, interface=None, samples=8):
    small = "https://www.gstatic.com/generate_204"
    big = "https://speed.cloudflare.com/__down?bytes=8388608"
    stats = []
    cmd = ["curl", "--max-time", "22", "-sS", "-o", "/dev/null", "--noproxy", "" if proxy else "*",
           "-w", "%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{size_download}"]
    if proxy:
        cmd += ["--proxy", proxy]
    elif interface:
        cmd += ["--interface", interface]
    for i in range(samples+2):
        data = i >= samples
        code, line = run(cmd + [big if data else small], timeout=24)
        if not line.strip():
            stats.append({"exit": code})
            continue
        status, dns, tcp, tls, first, total, size = map(float, line.split())
        row = {"status": int(status), "exit": code, "dns_ms": round(dns*1000, 3) if not proxy else None,
               "tcp_ms": round((tcp-dns)*1000, 3) if tcp else None,
               "tls_ms": round((tls-tcp)*1000, 3) if tls else None,
               "ttfb_ms": round(first*1000, 3) if first else None, "seconds": total, "bytes": int(size)}
        stats.append(row)
    ok = [s for s in stats[:samples] if s.get("status")==204 and s["exit"]==0]
    downloads = [s for s in stats[samples:] if s.get("bytes")==8388608 and s["exit"]==0]
    return {"https_ok": len(ok), "https_total": samples,
            "ttfb_ms": aggregate([s["ttfb_ms"] for s in ok]),
            "tls_ms": aggregate([s["tls_ms"] for s in ok if s["tls_ms"] is not None]),
            "dns_ms": aggregate([s["dns_ms"] for s in ok if s["dns_ms"] is not None]),
            "download_ok": len(downloads), "download_total": 2,
            "download_mbps": aggregate([s["bytes"]*8/s["seconds"]/1e6 for s in downloads]), "samples": stats}


def tcp_counters():
    matches = [l.split()[1:] for l in Path("/proc/net/snmp").read_text().splitlines() if l.startswith("Tcp:")]
    fields = dict(zip(matches[0], map(int, matches[1])))
    return {k:fields[k] for k in ("OutSegs","RetransSegs","AttemptFails","EstabResets")}


def host_snapshot():
    cpu = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    devices = {}
    for entry in Path("/sys/class/net").iterdir():
        keys = ("rx_bytes","tx_bytes","rx_dropped","tx_dropped","rx_errors","tx_errors")
        devices[entry.name] = {k:int((entry/"statistics"/k).read_text()) for k in keys}
        devices[entry.name]["mtu"] = int((entry/"mtu").read_text())
    return time.monotonic(), cpu, devices, tcp_counters()


def wireguard():
    status, handshakes = run(["wg", "show", "all", "latest-handshakes"])
    if status:
        return {"error": "wireguard data unavailable"}
    _, counters = run(["wg", "show", "all", "transfer"])
    transfers = {(v[0],v[1]): tuple(map(int,v[2:4])) for line in counters.splitlines()
                 if len(v:=line.split()) == 4}
    peers = []
    for line in handshakes.splitlines():
        fields = line.split()
        if len(fields) != 3:
            continue
        name, key, timestamp = fields
        rx, tx = transfers.get((name,key),(None,None))
        peers.append({"interface":name,"last_handshake_s":round(time.time())-int(timestamp) if int(timestamp) else None,
                      "rx_bytes":rx,"tx_bytes":tx})
    return {"peers":peers}


def daemon_stats():
    versions = {}
    code, stdout = run(["/usr/local/bin/xray","version"],timeout=3)
    if not code and stdout:
        versions["xray"] = stdout.splitlines()[0]
    for binary in ("/usr/local/bin/hysteria","/usr/bin/hysteria"):
        code, stdout = run([binary,"version"],timeout=3)
        if not code and (match:=re.search(r"^Version:\s*(\S+)",stdout,re.M)):
            versions["hysteria"] = match[1]
            break
    summaries={}
    for unit in ("iceslab-node","iceslab-xhttp","hysteria"):
        pattern="handshake (failed|timeout)|failed to (dial|connect)|connection refused|TLS handshake|protocol error"
        code, raw = run(["journalctl","-u",unit,"--since=-10min","-n","250","--no-pager","-o","cat",f"--grep={pattern}"])
        if code not in (0,1):
            summaries[unit]=None
        else:
            summaries[unit]=sum(bool(re.search(pattern,line,re.I)) for line in raw.splitlines())
    return versions,summaries


def host(interval):
    a=host_snapshot()
    time.sleep(interval)
    b=host_snapshot()
    elapsed=b[0]-a[0]
    cpu=[j-i for i,j in zip(a[1],b[1])]
    devices={}
    for name in sorted(a[2].keys() & b[2].keys()):
        before,after=a[2][name],b[2][name]
        devices[name]={"mtu":after["mtu"],"rate_mbps":{
            key:round(max(0,(after[key]-before[key])*8/elapsed/1e6),3) for key in ("rx_bytes","tx_bytes")},
            "events":{key:after[key]-before[key] for key in after if key.endswith(("errors","dropped"))}}
    wg=wireguard()
    versions, errors=daemon_stats()
    _, health = run(["systemctl","is-active","iceslab-node","iceslab-xhttp","hysteria","kosatka-auto-private-egress"])
    return {"hostname":socket.gethostname(),"seconds":round(elapsed,2),
            "cpu_steal_pct":round(cpu[7]*100/sum(cpu),2),
            "cpu_busy_pct":round((sum(cpu)-cpu[3]-cpu[4]-cpu[7])*100/sum(cpu),2),
            "versions":versions,"recent_errors":errors,"devices":devices,"tcp":{k:b[3][k]-a[3][k] for k in b[3]},"wireguard":wg,
            "services":dict(zip(("iceslab-node","iceslab-xhttp","hysteria","auto-route"),health.split()))}


def fleet(hosts, interval):
    source=Path(__file__).read_text()
    def probe(alias):
        code, stdout=run(["ssh","-o","BatchMode=yes","-o","ConnectTimeout=6",alias,
                         "python3","-","host","--interval",str(interval)], timeout=interval+18, data=source)
        if code:
            return alias, {"error":code}
        try:
            return alias,json.loads(stdout)
        except json.JSONDecodeError:
            return alias,{"error":"invalid response"}
    with ThreadPoolExecutor(max_workers=7) as pool:
        return dict(pool.map(probe,hosts))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode",choices=("fleet","host","path","https"))
    parser.add_argument("targets",nargs="*")
    parser.add_argument("--interface")
    parser.add_argument("--proxy",help="Local SOCKS URL without credentials")
    parser.add_argument("--interval",type=int,default=10)
    parser.add_argument("--samples",type=int,default=8)
    args=parser.parse_args()
    if args.interval < 1 or args.samples < 1:
        parser.error("interval and samples must be positive")
    if args.mode=="host":
        result=host(args.interval)
    elif args.mode=="fleet":
        result=fleet(args.targets or FLEET,args.interval)
    elif args.mode=="https":
        result=https(args.proxy,args.interface,args.samples)
    else:
        def path(name):
            return name,{"icmp":icmp(name,args.interface),"pmtud_ipv4":{
                str(n+28):icmp(name,args.interface,n) for n in (1200,1372,1472)}}
        with ThreadPoolExecutor(max_workers=6) as pool:
            result=dict(pool.map(path,args.targets))
    json.dump(result,sys.stdout,ensure_ascii=False)
    print()


if __name__=="__main__":
    main()
