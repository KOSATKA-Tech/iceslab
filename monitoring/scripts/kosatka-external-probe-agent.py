#!/usr/bin/env python3
"""Optional external probe agent for KOSATKA.

This is an *optional* component: it runs on any external host/network that an
operator wants to measure from, reads its targets from a declarative JSON
registry, probes the production subscription with reference cores and writes
`kosatka_external_probe_*` metrics.

No personal device, interface name or home directory is built in. If an agent
is not enabled/configured or stops sending metrics, Prometheus simply has no
`kosatka_external_probe_*` series: that means "no data", never "VPN is down".
There is deliberately no stale-agent Telegram alert; agent freshness is shown
only in Grafana.

Registry example (see monitoring/probes/agents.example.json):

{
  "agents": [
    {
      "id": "external-rostel-01",
      "enabled": true,
      "source": "rostelecom",
      "label": "Rostelecom external",
      "network": "external",
      "subscription_url_file": "/etc/kosatka-external-probe/sub_url",
      "interface": null,
      "xray_bin": "/opt/kosatka-probe/xray",
      "hysteria_bin": "/opt/kosatka-probe/hysteria",
      "timeout_seconds": 5,
      "push": {"mode": "file", "output": "/var/lib/node_exporter/textfile_collector/external_probe.prom"}
    }
  ]
}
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
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

SMALL = "https://www.gstatic.com/generate_204"
ROOT = Path("/tmp/kosatka-external-probe")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def clean_env() -> dict:
    env = os.environ.copy()
    for key in ("http_proxy", "https_proxy", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "no_proxy"):
        env.pop(key, None)
    return env


def bind_iface(sock: socket.socket, interface: str | None) -> None:
    """Bind an outbound socket to a configured interface when requested.

    Linux uses SO_BINDTODEVICE; macOS uses IP_BOUND_IF (25). Failures are left
    to the caller so an agent fails its probe loudly instead of silently
    leaking through the wrong route.
    """
    if not interface:
        return
    if hasattr(socket, "SO_BINDTODEVICE"):
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, interface.encode())
    else:
        try:
            import struct

            sock.setsockopt(socket.IPPROTO_IP, 25, struct.pack("I", socket.if_nametoindex(interface)))
        except Exception as exc:  # pragma: no cover - only on non-Linux hosts
            raise OSError(f"cannot bind socket to interface {interface}: {exc}") from exc


def resolve_ipv4(host: str, interface: str | None = None) -> str:
    infos = socket.getaddrinfo(host, None, socket.AF_INET, socket.SOCK_STREAM)
    if not infos:
        raise OSError(f"no IPv4 address for {host}")
    return infos[0][4][0]


class TcpRelay:
    def __init__(self, upstream_ip: str, upstream_port: int, interface: str | None = None):
        self.upstream = (upstream_ip, upstream_port)
        self.interface = interface
        self.stop_event = threading.Event()
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.listener.bind(("127.0.0.1", 0))
        self.port = self.listener.getsockname()[1]
        self.listener.listen(64)
        self.listener.settimeout(0.5)
        self.thread = threading.Thread(target=self._accept_loop, daemon=True)
        self.thread.start()

    def _accept_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                client, _ = self.listener.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client: socket.socket) -> None:
        upstream = None
        try:
            upstream = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            bind_iface(upstream, self.interface)
            upstream.settimeout(10)
            upstream.connect(self.upstream)
            client.settimeout(None)
            upstream.settimeout(None)
            self._pipe(client, upstream)
        except Exception:
            pass
        finally:
            for s in (client, upstream):
                try:
                    if s:
                        s.close()
                except OSError:
                    pass

    @staticmethod
    def _pipe(a: socket.socket, b: socket.socket) -> None:
        def copy(src, dst):
            try:
                while True:
                    data = src.recv(65536)
                    if not data:
                        break
                    dst.sendall(data)
            except OSError:
                pass
            finally:
                try:
                    dst.shutdown(socket.SHUT_WR)
                except OSError:
                    pass

        t = threading.Thread(target=copy, args=(b, a), daemon=True)
        t.start()
        copy(a, b)
        t.join(timeout=2)

    def close(self) -> None:
        self.stop_event.set()
        try:
            self.listener.close()
        except OSError:
            pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


class UdpRelay:
    def __init__(self, upstream_ip: str, upstream_port: int, interface: str | None = None):
        self.upstream = (upstream_ip, upstream_port)
        self.interface = interface
        self.stop_event = threading.Event()
        self.front = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.front.bind(("127.0.0.1", 0))
        self.port = self.front.getsockname()[1]
        self.front.settimeout(0.5)
        self.clients: dict[tuple, tuple[socket.socket, threading.Thread]] = {}
        self.thread = threading.Thread(target=self._accept_loop, daemon=True)
        self.thread.start()

    def _accept_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                data, client = self.front.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                break
            entry = self.clients.get(client)
            if entry is None:
                back = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                back.settimeout(0.5)
                try:
                    bind_iface(back, self.interface)
                    back.connect(self.upstream)
                except Exception:
                    back.close()
                    continue
                def relay(back=back, client=client):
                    while not self.stop_event.is_set():
                        try:
                            reply = back.recv(65535)
                            self.front.sendto(reply, client)
                        except socket.timeout:
                            continue
                        except OSError:
                            break
                t = threading.Thread(target=relay, daemon=True)
                t.start()
                self.clients[client] = (back, t)
                entry = self.clients[client]
            try:
                entry[0].send(data)
            except OSError:
                pass

    def close(self) -> None:
        self.stop_event.set()
        try:
            self.front.close()
        except OSError:
            pass
        for back, _ in self.clients.values():
            try:
                back.close()
            except OSError:
                pass
        self.clients.clear()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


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
        "curl", "--silent", "--show-error", "--max-time", str(timeout),
        "--socks5-hostname", f"127.0.0.1:{port}", "-o", "/dev/null",
        "-w", "%{http_code} %{time_starttransfer}", SMALL,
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


def fetch_subscription(url: str, interface: str | None, ua: str, timeout: float = 20.0) -> dict:
    cmd = ["curl", "--silent", "--show-error", "--ipv4", "--max-time", str(timeout), "--config", "-"]
    if interface:
        cmd.insert(-2, "--interface")
        cmd.insert(-2, interface)
    cfg = f'url = "{url}"\nheader = "User-Agent: {ua}"\n'
    proc = subprocess.run(cmd, input=cfg, capture_output=True, text=True, timeout=timeout + 5, env=clean_env())
    if proc.returncode != 0:
        raise RuntimeError(f"subscription fetch failed: curl {proc.returncode}")
    return json.loads(proc.stdout)


def fetch_array(url: str, interface: str | None, timeout: float = 20.0) -> list:
    p = urllib.parse.urlparse(url)
    q = urllib.parse.parse_qs(p.query, keep_blank_values=True)
    q["format"] = ["xrayjson-array"]
    arr_url = urllib.parse.urlunparse(p._replace(query=urllib.parse.urlencode(q, doseq=True)))
    cmd = ["curl", "--silent", "--show-error", "--ipv4", "--max-time", str(timeout), "--config", "-"]
    if interface:
        cmd.insert(-2, "--interface")
        cmd.insert(-2, interface)
    cfg = f'url = "{arr_url}"\nheader = "User-Agent: INCY/2.0"\n'
    proc = subprocess.run(cmd, input=cfg, capture_output=True, text=True, timeout=timeout + 5, env=clean_env())
    if proc.returncode != 0:
        return []
    try:
        data = json.loads(proc.stdout)
        return data if isinstance(data, list) else []
    except ValueError:
        return []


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
            "tag": "proxy", "protocol": "vless",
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


def esc(value: str) -> str:
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


def probe_agent(agent: dict, tmp_root: Path) -> list[str]:
    if not agent.get("enabled", False):
        return []
    agent_id = str(agent.get("id") or "external")
    source = str(agent.get("source") or agent_id)
    network = str(agent.get("network") or "external")
    interface = agent.get("interface") or None
    xray = str(agent.get("xray_bin") or "/opt/kosatka-probe/xray")
    hysteria = str(agent.get("hysteria_bin") or "/opt/kosatka-probe/hysteria")
    timeout = float(agent.get("timeout_seconds") or 5.0)
    sub_url = Path(agent["subscription_url_file"]).read_text().strip()
    data = fetch_subscription(sub_url, interface, str(agent.get("subscription_user_agent") or "KOSATKA-external-probe/1.0"))
    endpoints = data.get("endpoints") or []
    lines = [
        f'# HELP kosatka_external_probe_success Optional external path endpoint probe (1=ok)',
        f'# TYPE kosatka_external_probe_success gauge',
        f'# HELP kosatka_external_probe_ttfb_seconds TTFB of the 204 check from external agent',
        f'# TYPE kosatka_external_probe_ttfb_seconds gauge',
        f'# HELP kosatka_external_probe_timestamp_seconds Last external agent probe timestamp',
        f'# TYPE kosatka_external_probe_timestamp_seconds gauge',
    ]
    common = f'agent="{esc(agent_id)}",source="{esc(source)}",network="{esc(network)}"'
    ok_count = failed_count = measured = 0
    for idx, e in enumerate(endpoints):
        proto = e.get("protocol")
        if proto not in ("xray", "hysteria"):
            continue
        raw_name = str(e.get("nodeName") or f"profile-{idx}")
        name = re.sub(r"[^a-zA-Z0-9]+", "-", raw_name).strip("-").lower() or f"profile-{idx}"
        name = f"{name}-{e.get('host')}-{e.get('port')}"
        measured += 1
        ok = False
        ttfb = None
        stage = "init"
        temp = Path(tempfile.mkdtemp(prefix="ext-probe-", dir=str(tmp_root)))
        try:
            up_ip = resolve_ipv4(e["host"], interface)
            if proto == "xray":
                with TcpRelay(up_ip, int(e["port"]), interface) as relay:
                    listen_port = free_port()
                    cfg_path = temp / "xray.json"
                    cfg_path.write_text(json.dumps(xray_config(e, relay.port, listen_port)))
                    os.chmod(cfg_path, 0o600)
                    proc = subprocess.Popen([xray, "run", "-c", str(cfg_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=clean_env())
                    try:
                        if wait_listen(listen_port, proc, 3.5):
                            ok, ttfb, stage = curl_small(listen_port, timeout)
                        else:
                            stage = "client_not_listening"
                    finally:
                        proc.terminate()
                        try:
                            proc.wait(timeout=2)
                        except Exception:
                            proc.kill()
            else:
                with UdpRelay(up_ip, int(e["port"]), interface) as relay:
                    listen_port = free_port()
                    cfg_path = temp / "hy2.yaml"
                    cfg_path.write_text(hysteria_config(e, relay.port, listen_port))
                    os.chmod(cfg_path, 0o600)
                    proc = subprocess.Popen([hysteria, "client", "-c", str(cfg_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=clean_env())
                    try:
                        if wait_listen(listen_port, proc, 3.5):
                            ok, ttfb, stage = curl_small(listen_port, timeout)
                        else:
                            stage = "client_not_listening"
                    finally:
                        proc.terminate()
                        try:
                            proc.wait(timeout=2)
                        except Exception:
                            proc.kill()
        except Exception as exc:
            stage = type(exc).__name__
        finally:
            shutil.rmtree(temp, ignore_errors=True)
        if ok:
            ok_count += 1
        else:
            failed_count += 1
        labels = f'{common},profile="{esc(name)}",label="{esc(raw_name)}",protocol="{proto}"'
        lines.append(f'kosatka_external_probe_success{{{labels},stage="{esc(stage)}"}} {1 if ok else 0}')
        if ttfb is not None:
            lines.append(f"kosatka_external_probe_ttfb_seconds{{{labels}}} {ttfb:.3f}")
    # HY2 R profiles are hidden from raw JSON; probe the array with the
    # reference Xray core, same as INCY.
    arr = fetch_array(sub_url, interface)
    for item in arr:
        remarks = str(item.get("remarks") or "")
        if "HY2 R" not in remarks:
            continue
        cfg = json.loads(json.dumps(item))
        out = next((o for o in cfg.get("outbounds", []) if o.get("protocol") not in ("freedom", "blackhole")), None)
        if out is None:
            continue
        proto = str(out.get("protocol") or "xray")
        name = "r-" + (re.sub(r"[^a-zA-Z0-9]+", "-", remarks.replace("·", " ")).strip("-").lower() or "hy2")
        measured += 1
        ok = False
        ttfb = None
        stage = "init"
        temp = Path(tempfile.mkdtemp(prefix="ext-probe-r-", dir=str(tmp_root)))
        try:
            cfg["log"] = {"loglevel": "error"}
            cfg["inbounds"][0]["port"] = free_port()
            listen_port = cfg["inbounds"][0]["port"]
            cfg.pop("dns", None)
            cfg["routing"] = {"domainStrategy": "AsIs", "rules": [{"type": "field", "network": "tcp,udp", "outboundTag": out.get("tag") or "proxy"}]}
            if proto == "hysteria":
                addr = out["settings"]["address"]
                port = int(out["settings"]["port"])
                with UdpRelay(resolve_ipv4(addr, interface), port, interface) as relay:
                    out["settings"]["address"] = "127.0.0.1"
                    out["settings"]["port"] = relay.port
                    cfg_path = temp / "xray-r.json"
                    cfg_path.write_text(json.dumps(cfg))
                    os.chmod(cfg_path, 0o600)
                    proc = subprocess.Popen([xray, "run", "-c", str(cfg_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=clean_env())
                    try:
                        if wait_listen(listen_port, proc, 3.5):
                            time.sleep(0.7)
                            for _ in range(3):
                                ok, ttfb, stage = curl_small(listen_port, max(timeout, 15.0))
                                if ok:
                                    break
                                time.sleep(1.0)
                        else:
                            stage = "client_not_listening"
                    finally:
                        proc.terminate()
                        try:
                            proc.wait(timeout=2)
                        except Exception:
                            proc.kill()
            else:
                v = out["settings"]["vnext"][0]
                addr = v["address"]
                port = int(v["port"])
                with TcpRelay(resolve_ipv4(addr, interface), port, interface) as relay:
                    v["address"] = "127.0.0.1"
                    v["port"] = relay.port
                    cfg_path = temp / "xray-r.json"
                    cfg_path.write_text(json.dumps(cfg))
                    os.chmod(cfg_path, 0o600)
                    proc = subprocess.Popen([xray, "run", "-c", str(cfg_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=clean_env())
                    try:
                        if wait_listen(listen_port, proc, 3.5):
                            time.sleep(0.7)
                            for _ in range(3):
                                ok, ttfb, stage = curl_small(listen_port, max(timeout, 15.0))
                                if ok:
                                    break
                                time.sleep(1.0)
                        else:
                            stage = "client_not_listening"
                    finally:
                        proc.terminate()
                        try:
                            proc.wait(timeout=2)
                        except Exception:
                            proc.kill()
        except Exception as exc:
            stage = type(exc).__name__
        finally:
            shutil.rmtree(temp, ignore_errors=True)
        if ok:
            ok_count += 1
        else:
            failed_count += 1
        labels = f'{common},profile="{esc(name)}",label="{esc(remarks)}",protocol="{proto}"'
        lines.append(f'kosatka_external_probe_success{{{labels},stage="{esc(stage)}"}} {1 if ok else 0}')
        if ttfb is not None:
            lines.append(f"kosatka_external_probe_ttfb_seconds{{{labels}}} {ttfb:.3f}")
    now = int(time.time())
    lines.append(f'kosatka_external_probe_timestamp_seconds{{{common}}} {now}')
    lines.append("# HELP kosatka_external_probe_profiles_total Endpoints measured by external agent")
    lines.append("# TYPE kosatka_external_probe_profiles_total gauge")
    lines.append(f'kosatka_external_probe_profiles_total{{{common}}} {measured}')
    lines.append("# HELP kosatka_external_probe_profiles_ok Endpoints successful by external agent")
    lines.append("# TYPE kosatka_external_probe_profiles_ok gauge")
    lines.append(f'kosatka_external_probe_profiles_ok{{{common}}} {ok_count}')
    lines.append("# HELP kosatka_external_probe_profiles_failed Endpoints failed by external agent")
    lines.append("# TYPE kosatka_external_probe_profiles_failed gauge")
    lines.append(f'kosatka_external_probe_profiles_failed{{{common}}} {failed_count}')
    return lines


def push_file(text: str, push: dict) -> None:
    mode = push.get("mode") or "file"
    if mode == "file":
        out = Path(push.get("output") or "/var/lib/node_exporter/textfile_collector/external_probe.prom")
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_suffix(".tmp")
        tmp.write_text(text)
        tmp.replace(out)
        return
    if mode == "ssh":
        target = push.get("target")
        remote = push.get("remote_file") or "/var/lib/node_exporter/textfile_collector/external_probe.prom"
        if not target:
            raise SystemExit("push.mode=ssh requires push.target")
        cmd = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]
        cmd += list(push.get("ssh_options") or [])
        cmd += [str(target), "cat > /tmp/kosatka-external-probe.prom && mv /tmp/kosatka-external-probe.prom " + str(remote)]
        proc = subprocess.run(cmd, input=text.encode(), capture_output=True)
        if proc.returncode != 0:
            raise RuntimeError(f"ssh push failed: {proc.stderr.decode()[-200:]}")
        return
    if mode == "stdout":
        print(text, end="")
        return
    raise SystemExit(f"unknown push mode: {mode}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default="/etc/kosatka-external-probe/agents.json")
    ap.add_argument("--agent", help="only run this agent id")
    args = ap.parse_args()
    cfg = json.loads(Path(args.config).read_text())
    agents = cfg.get("agents") if isinstance(cfg, dict) else cfg
    if not isinstance(agents, list):
        raise SystemExit("agents config must be a list or {agents: [...]}")
    any_run = False
    for agent in agents:
        if not isinstance(agent, dict) or not agent.get("enabled", False):
            continue
        if args.agent and agent.get("id") != args.agent:
            continue
        any_run = True
        root = Path(agent.get("work_dir") or ROOT)
        root.mkdir(parents=True, exist_ok=True)
        lines = probe_agent(agent, root)
        if not lines:
            continue
        text = "\n".join(lines) + "\n"
        push = agent.get("push") or {"mode": "file"}
        push_file(text, push)
        print(json.dumps({"agent": agent.get("id"), "lines": len(lines)}))
    if not any_run:
        print(json.dumps({"agents": 0, "note": "no enabled external probe agents; no metrics written"}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
