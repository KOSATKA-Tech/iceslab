#!/usr/bin/env python3
"""Sample kernel counters and Auto link health for the existing KOSATKA monitor."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import fcntl
import json
from pathlib import Path
import re
import socket
import subprocess
import syslog
import time

STATE = Path("/var/lib/kosatka-observe")
EXIT_NUMBERS = (3, 4, 5, 6, 7, 11, 12)
LINKS = {"istanbul": ("exit6.kosatka.tech", 24001), "netherlands": ("exit12.kosatka.tech", 24002)}


def snapshot():
    cpu = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    memory = dict(re.findall(r"^(MemTotal|MemAvailable):\s+(\d+)", Path("/proc/meminfo").read_text(), re.M))
    total, available = (int(memory[name]) * 1024 for name in ("MemTotal", "MemAvailable"))
    tcp_lines = [line.split()[1:] for line in Path("/proc/net/snmp").read_text().splitlines() if line.startswith("Tcp:")]
    tcp = dict(zip(tcp_lines[0], map(int, tcp_lines[1])))
    return {"timestamp": time.time(), "ticks": sum(cpu), "idle": cpu[3] + cpu[4],
            "steal": cpu[7], "ram_used_bytes": total - available, "ram_total_bytes": total,
            "tcp_retransmits": tcp["RetransSegs"], "tcp_out_segments": tcp["OutSegs"],
            "tcp_attempt_fails": tcp["AttemptFails"], "tcp_active_opens": tcp["ActiveOpens"],
            "tcp_resets": tcp["EstabResets"]}


def interval(now, previous):
    if not previous or now["ticks"] <= previous["ticks"]:
        return {}
    ticks = now["ticks"] - previous["ticks"]
    idle = now["idle"] - previous["idle"]
    steal = now["steal"] - previous["steal"]
    result = {"seconds": round(now["timestamp"] - previous["timestamp"], 1),
              "cpu_busy_pct": round(100 * (ticks - idle - steal) / ticks, 2),
              "cpu_steal_pct": round(100 * steal / ticks, 2)}
    for key in ("tcp_retransmits", "tcp_out_segments", "tcp_attempt_fails", "tcp_active_opens", "tcp_resets"):
        if now[key] >= previous[key]:
            result[key] = now[key] - previous[key]
    return result


def ping(host):
    try:
        process = subprocess.run(["ping", "-4", "-n", "-q", "-c", "4", "-i", ".25", "-W", "1", host],
                                 capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return {"error": "probe_unavailable"}
    result = {}
    loss = re.search(r"([\d.]+)% packet loss", process.stdout)
    times = re.search(r"= ([\d.]+)/([\d.]+)/([\d.]+)/([\d.]+) ms", process.stdout)
    if loss:
        result["loss_pct"] = float(loss[1])
    if times:
        result.update(rtt_ms=float(times[2]), jitter_stddev_ms=float(times[4]))
    return result or {"error": "no_icmp_statistics"}


def connect(endpoint):
    start = time.monotonic()
    try:
        with socket.create_connection(endpoint, timeout=2):
            return {"tcp_ms": round((time.monotonic() - start) * 1000, 1)}
    except OSError as error:
        return {"error": type(error).__name__}


def auto_health():
    try:
        output = subprocess.run(
            ["journalctl", "-u", "iceslab-node", "--since=-3min", "-n", "200", "-o", "cat",
             "--grep=app/observatory: the outbound cascade-link-out-", "--no-pager"],
            capture_output=True, text=True, timeout=8, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return {}
    return dict(re.findall(r"the outbound (cascade-link-out-\d+) is (alive|dead)", output))


def hy2_sessions():
    try:
        query = subprocess.run(
            ["journalctl", "-u", "hysteria", "--since=-6min", "-n", "1000", "-o", "json",
             "--grep=client (connected|disconnected)", "--no-pager"],
            capture_output=True, text=True, timeout=7)
    except (OSError, subprocess.SubprocessError):
        return {"error": "log_unavailable"}
    if query.returncode not in (0, 1) or (query.returncode == 1 and query.stderr.strip()):
        return {"error": "log_unavailable"}
    log = query.stdout.splitlines()
    since = time.time() - 300
    disconnects = {}
    counts = {"starts": 0, "ends": 0, "possible_reconnects_within_60s": 0, "log_limit_reached": len(log) >= 1000}
    for line in log:
        entry = json.loads(line)
        message = entry.get("MESSAGE", "")
        if isinstance(message, list):
            message = bytes(message).decode(errors="replace")
        event = re.search(r"client (connected|disconnected)", message)
        if not event:
            continue
        observed = int(entry["__REALTIME_TIMESTAMP"]) / 1_000_000
        _, sep, raw = message.partition("{")
        try:
            identity = json.loads(sep + raw).get("id") if sep else None
        except (json.JSONDecodeError, AttributeError):
            identity = None
        if not isinstance(identity, str):
            identity = None
        if event[1] == "disconnected":
            if identity is not None:
                disconnects[identity] = observed
            if observed >= since:
                counts["ends"] += 1
        else:
            previous = disconnects.pop(identity, None)
            if observed >= since:
                counts["starts"] += 1
                if previous is not None and 0 <= observed - previous <= 60:
                    counts["possible_reconnects_within_60s"] += 1
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", action="store_true")
    parser.add_argument("--stdout", action="store_true")
    parser.add_argument("--node", default=socket.gethostname())
    args = parser.parse_args()
    STATE.mkdir(mode=0o700, exist_ok=True)
    file = STATE / "counters.json"
    with (STATE / "sample.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        current = snapshot()
        previous = json.loads(file.read_text()) if file.exists() else None
        temp = file.with_suffix(".tmp")
        temp.write_text(json.dumps(current))
        temp.replace(file)
    record = {"at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "node": args.node,
              "ram_used_bytes": current["ram_used_bytes"], "ram_total_bytes": current["ram_total_bytes"],
              "interval": interval(current, previous)}
    if not args.gateway:
        record["hy2_sessions_last_5m"] = hy2_sessions()
    if args.gateway:
        targets = [f"exit{n}.kosatka.tech" for n in EXIT_NUMBERS]
        with ThreadPoolExecutor(max_workers=10) as pool:
            probes = {host: pool.submit(ping, host) for host in targets}
            links = {name: pool.submit(connect, endpoint) for name, endpoint in LINKS.items()}
            health = pool.submit(auto_health)
            record["icmp"] = {host: probe.result() for host, probe in probes.items()}
            record["auto_links_tcp"] = {name: probe.result() for name, probe in links.items()}
            record["auto_observatory_recent"] = health.result()
    line = json.dumps(record, separators=(",", ":"))
    syslog.openlog("kosatka-observe")
    syslog.syslog(syslog.LOG_INFO, line)
    if args.stdout:
        print(line)


if __name__ == "__main__":
    main()
