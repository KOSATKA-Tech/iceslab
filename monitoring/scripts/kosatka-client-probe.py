#!/usr/bin/env python3
"""Client-network probe from the owner's physical en0 (Rostelecom) to KOSATKA.

Checks every xray/hysteria endpoint from the live subscription with reference
cores through a loopback relay pinned to en0. Writes a Prometheus textfile so
the monitoring stack can distinguish a client-path outage from server-side
blackbox/node-agent failures. No credentials are printed.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

RUN_DEFAULT = Path("/Users/yablochko/kosatka-night/20261223-c42a96f6")
SMALL = "https://www.gstatic.com/generate_204"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def clean_env() -> dict:
    env = os.environ.copy()
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "no_proxy"):
        env.pop(key, None)
    return env


def wait_listen(port: int, proc, timeout: float) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if proc.poll() is not None:
            return False
        with socket.socket() as s:
            s.settimeout(0.2)
            try:
                s.connect(("127.0.0.1", port))
                return True
            except OSError:
                time.sleep(0.1)
    return False


def curl_small(port: int, timeout: float) -> tuple[bool, float | None, str]:
    started = time.monotonic()
    cmd = [
        "/usr/bin/curl",
        "--silent",
        "--show-error",
        "--max-time",
        str(timeout),
        "--socks5-hostname",
        f"127.0.0.1:{port}",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code} %{time_starttransfer}",
        SMALL,
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 2, env=clean_env())
    except subprocess.TimeoutExpired:
        return False, None, "timeout"
    if proc.returncode != 0:
        return False, None, "timeout" if proc.returncode == 28 else f"curl_{proc.returncode}"
    try:
        code, ttfb = proc.stdout.strip().split()
        ok = int(code) in (200, 204)
        return ok, (float(ttfb) if ok else None), "ok" if ok else f"http_{code}"
    except ValueError:
        return False, None, "unparsable"


def xray_config(e: dict, relay_port: int, listen_port: int) -> dict:
    net = e.get("network") or "raw"
    sec = e.get("securityLayer") or "default"
    security = "reality" if sec == "default" else sec
    stream: dict = {"network": net}
    if security == "reality":
        stream["security"] = "reality"
        stream["realitySettings"] = {
            "publicKey": e.get("publicKey", ""),
            "shortId": e.get("shortId", ""),
            "serverName": e.get("sni", ""),
            "fingerprint": e.get("fingerprint") or "chrome",
            "show": False,
        }
    elif security == "tls":
        stream["security"] = "tls"
        stream["tlsSettings"] = {
            "serverName": e.get("sni") or e.get("host"),
            "fingerprint": e.get("fingerprint") or "chrome",
            **({"allowInsecure": True} if e.get("allowInsecure") else {}),
        }
    else:
        stream["security"] = "none"
    if net == "xhttp":
        mode = e.get("xhttpMode") or "packet-up"
        if mode == "auto":
            mode = "packet-up"
        stream["xhttpSettings"] = {"path": e.get("path") or "/", "mode": mode}
        if e.get("hostHeader"):
            stream["xhttpSettings"]["host"] = e["hostHeader"]
        if mode == "packet-up":
            stream["xhttpSettings"]["extra"] = {"path": e.get("path") or "/", "uplinkHTTPMethod": "GET"}
    elif net == "grpc":
        stream["grpcSettings"] = {"serviceName": e.get("serviceName") or ""}
    user = {"id": e["uuid"], "encryption": "none"}
    if e.get("flow") and net in ("raw", "xhttp"):
        user["flow"] = e["flow"]
    return {
        "log": {"loglevel": "error"},
        "inbounds": [{"listen": "127.0.0.1", "port": listen_port, "protocol": "socks", "settings": {"auth": "noauth", "udp": True}}],
        "outbounds": [{
            "tag": "proxy",
            "protocol": "vless",
            "settings": {"vnext": [{"address": "127.0.0.1", "port": relay_port, "users": [user]}]},
            "streamSettings": stream,
        }],
        "routing": {"domainStrategy": "AsIs", "rules": [{"type": "field", "network": "tcp,udp", "outboundTag": "proxy"}]},
    }


def hysteria_config(e: dict, relay_port: int, listen_port: int) -> str:
    lines = [
        f"server: {json.dumps('127.0.0.1:' + str(relay_port))}",
        f"auth: {json.dumps(str(e['password']))}",
        "tls:",
        f"  sni: {json.dumps(str(e.get('sni') or e['host']))}",
    ]
    pin = e.get("tlsPin")
    if pin:
        lines += ["  insecure: true", f"  pinSHA256: {json.dumps(str(pin.get('certSha256')))}"]
    else:
        lines += ["  insecure: false"]
    if e.get("obfsPassword"):
        lines += ["obfs:", "  type: salamander", "  salamander:", f"    password: {json.dumps(str(e['obfsPassword']))}"]
    lines += ["socks5:", f"  listen: 127.0.0.1:{listen_port}", "  disableUDP: true", "log:", "  level: error"]
    return "\n".join(lines) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run-dir", default=str(RUN_DEFAULT))
    ap.add_argument("--sub-url-file", default="/Users/yablochko/kosatka-night/20261223-c42a96f6/probe_sub_url.txt")
    ap.add_argument("--out", default="/private/tmp/kosatka-client-probe.prom")
    ap.add_argument("--timeout", type=float, default=5.0)
    args = ap.parse_args()
    run_dir = Path(args.run_dir)
    sys.path.insert(0, str(run_dir))
    import relay_en0  # type: ignore

    xray = str(run_dir / "bin/xray")
    hysteria = str(run_dir / "bin/hysteria")
    sub_url = Path(args.sub_url_file).read_text().strip()
    # Fetch the subscription directly on en0 via curl; avoids fake-IP/proxy
    # surprises in launchd and keeps the token out of argv (curl config on stdin).
    curl_cfg = f'url = "{sub_url}"\nheader = "User-Agent: KOSATKA-client-probe/1.0"\n'
    proc = subprocess.run(
        ["/usr/bin/curl", "--silent", "--show-error", "--ipv4", "--interface", "en0", "--max-time", "20", "--config", "-"],
        input=curl_cfg,
        capture_output=True,
        text=True,
        timeout=25,
        env=clean_env(),
    )
    if proc.returncode != 0:
        raise SystemExit(f"subscription fetch failed: curl {proc.returncode}")
    data = json.loads(proc.stdout)
    endpoints = data["endpoints"]

    lines: list[str] = [
        "# HELP kosatka_client_probe_success Client-path endpoint probe (1=ok)",
        "# TYPE kosatka_client_probe_success gauge",
        "# HELP kosatka_client_probe_ttfb_seconds TTFB of the 204 check via en0",
        "# TYPE kosatka_client_probe_ttfb_seconds gauge",
        "# HELP kosatka_client_probe_timestamp_seconds Last client probe timestamp",
        "# TYPE kosatka_client_probe_timestamp_seconds gauge",
    ]
    ok_count = 0
    failed_count = 0
    measured = 0
    for idx, e in enumerate(endpoints):
        proto = e.get("protocol")
        if proto not in ("xray", "hysteria"):
            continue
        raw_name = str(e.get("nodeName") or f"profile-{idx}")
        # Keep cardinality bounded and stable: use nodeName + protocol + host:port.
        name = re.sub(r"[^a-zA-Z0-9]+", "-", raw_name).strip("-").lower() or f"profile-{idx}"
        name = f"{name}-{e.get('host')}-{e.get('port')}"
        measured += 1
        ok = False
        ttfb = None
        stage = "init"
        temp = Path(tempfile.mkdtemp(prefix="client-probe-", dir="/private/tmp"))
        tcp = udp = client = None
        try:
            up_ip = relay_en0.resolve_ipv4(e["host"], int(e["port"]))
            tcp = relay_en0.TcpRelay(up_ip, int(e["port"]))
            listen_port = free_port()
            if proto == "xray":
                cfg = xray_config(e, tcp.port, listen_port)
                cfg_path = temp / "xray.json"
                cfg_path.write_text(json.dumps(cfg))
                os.chmod(cfg_path, 0o600)
                argv = [xray, "run", "-c", str(cfg_path)]
            else:
                udp = relay_en0.UdpRelay(up_ip, int(e["port"]))
                cfg_path = temp / "hy2.yaml"
                cfg_path.write_text(hysteria_config(e, udp.port, listen_port))
                os.chmod(cfg_path, 0o600)
                argv = [hysteria, "client", "-c", str(cfg_path)]
            logf = open(temp / "client.log", "w")
            client = subprocess.Popen(argv, stdout=logf, stderr=subprocess.STDOUT, env=clean_env())
            if wait_listen(listen_port, client, 3.5):
                ok, ttfb, stage = curl_small(listen_port, args.timeout)
            else:
                stage = "client_not_listening"
        except Exception as exc:
            stage = type(exc).__name__
        finally:
            if client is not None and client.poll() is None:
                try:
                    client.send_signal(signal.SIGTERM)
                    client.wait(timeout=2)
                except Exception:
                    try:
                        client.kill()
                    except Exception:
                        pass
            if tcp:
                tcp.close()
            if udp:
                udp.close()
            shutil.rmtree(temp, ignore_errors=True)
        if ok:
            ok_count += 1
        else:
            failed_count += 1
        safe_label = str(raw_name).replace("\\", "\\\\").replace('"', '\\"')
        labels = f'source="rostel",profile="{name}",label="{safe_label}",protocol="{proto}"'
        lines.append(f"kosatka_client_probe_success{{{labels},stage=\"{stage}\"}} {1 if ok else 0}")
        if ttfb is not None:
            lines.append(f"kosatka_client_probe_ttfb_seconds{{{labels}}} {ttfb:.3f}")
    # FinalMask HY2 R profiles are hidden from the raw JSON format; fetch the
    # production xrayjson-array and probe them with the same reference Xray
    # 26.11.9 core that INCY/Ferrum uses.
    try:
        p = urllib.parse.urlparse(sub_url)
        q = urllib.parse.parse_qs(p.query, keep_blank_values=True)
        q["format"] = ["xrayjson-array"]
        arr_url = urllib.parse.urlunparse(p._replace(query=urllib.parse.urlencode(q, doseq=True)))
        cfg2 = f'url = "{arr_url}"\nheader = "User-Agent: INCY/2.0"\n'
        p2 = subprocess.run(
            ["/usr/bin/curl", "--silent", "--show-error", "--ipv4", "--interface", "en0", "--max-time", "20", "--config", "-"],
            input=cfg2, capture_output=True, text=True, timeout=25, env=clean_env(),
        )
        arr = json.loads(p2.stdout) if p2.returncode == 0 else []
    except Exception:
        arr = []
    for item in arr if isinstance(arr, list) else []:
        remarks = str(item.get("remarks") or "")
        if "HY2 R" not in remarks:
            continue
        cfg = json.loads(json.dumps(item))
        out = next((o for o in cfg.get("outbounds", []) if o.get("protocol") not in ("freedom", "blackhole")), None)
        if out is None:
            continue
        proto = str(out.get("protocol") or "xray")
        raw_name = remarks
        name = "r-" + (re.sub(r"[^a-zA-Z0-9]+", "-", remarks.replace("·", " ")).strip("-").lower() or "hy2")
        measured += 1
        ok = False
        ttfb = None
        stage = "init"
        temp = Path(tempfile.mkdtemp(prefix="client-probe-r-", dir="/private/tmp"))
        tcp = udp = client = None
        try:
            cfg["log"] = {"loglevel": "error"}
            cfg["inbounds"][0]["port"] = free_port()
            listen_port = cfg["inbounds"][0]["port"]
            cfg.pop("dns", None)
            cfg["routing"] = {"domainStrategy": "AsIs", "rules": [{"type": "field", "network": "tcp,udp", "outboundTag": out.get("tag") or "proxy"}]}
            if proto == "hysteria":
                addr = out["settings"]["address"]; port = int(out["settings"]["port"])
                udp = relay_en0.UdpRelay(relay_en0.resolve_ipv4(addr, port), port)
                out["settings"]["address"] = "127.0.0.1"; out["settings"]["port"] = udp.port
            else:
                v = out["settings"]["vnext"][0]
                addr = v["address"]; port = int(v["port"])
                tcp = relay_en0.TcpRelay(relay_en0.resolve_ipv4(addr, port), port)
                v["address"] = "127.0.0.1"; v["port"] = tcp.port
            cfg_path = temp / "xray-r.json"
            cfg_path.write_text(json.dumps(cfg))
            os.chmod(cfg_path, 0o600)
            logf = open(temp / "client.log", "w")
            client = subprocess.Popen([xray, "run", "-c", str(cfg_path)], stdout=logf, stderr=subprocess.STDOUT, env=clean_env())
            if wait_listen(listen_port, client, 3.5):
                time.sleep(0.7)
                for _attempt in range(3):
                    ok, ttfb, stage = curl_small(listen_port, max(args.timeout, 15.0))
                    if ok:
                        break
                    time.sleep(1.0)
            else:
                stage = "client_not_listening"
        except Exception as exc:
            stage = type(exc).__name__
        finally:
            if client is not None and client.poll() is None:
                try:
                    client.send_signal(signal.SIGTERM); client.wait(timeout=2)
                except Exception:
                    try: client.kill()
                    except Exception: pass
            if tcp: tcp.close()
            if udp: udp.close()
            shutil.rmtree(temp, ignore_errors=True)
        if ok:
            ok_count += 1
        else:
            failed_count += 1
        safe_label = str(raw_name).replace("\\", "\\\\").replace('"', '\\"')
        labels = f'source="rostel",profile="{name}",label="{safe_label}",protocol="{proto}"'
        lines.append(f"kosatka_client_probe_success{{{labels},stage=\"{stage}\"}} {1 if ok else 0}")
        if ttfb is not None:
            lines.append(f"kosatka_client_probe_ttfb_seconds{{{labels}}} {ttfb:.3f}")
    lines.append(f'kosatka_client_probe_timestamp_seconds{{source="rostel"}} {int(time.time())}')
    lines.append("# HELP kosatka_client_probe_profiles_total Endpoints measured in the last client probe")
    lines.append("# TYPE kosatka_client_probe_profiles_total gauge")
    lines.append(f'kosatka_client_probe_profiles_total{{source="rostel"}} {measured}')
    lines.append("# HELP kosatka_client_probe_profiles_ok Endpoints successful in the last client probe")
    lines.append("# TYPE kosatka_client_probe_profiles_ok gauge")
    lines.append(f'kosatka_client_probe_profiles_ok{{source="rostel"}} {ok_count}')
    lines.append("# HELP kosatka_client_probe_profiles_failed Endpoints failed in the last client probe")
    lines.append("# TYPE kosatka_client_probe_profiles_failed gauge")
    lines.append(f'kosatka_client_probe_profiles_failed{{source="rostel"}} {failed_count}')
    Path(args.out).write_text("\n".join(lines) + "\n")
    print(json.dumps({"measured": measured, "ok": ok_count, "ts": int(time.time())}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
