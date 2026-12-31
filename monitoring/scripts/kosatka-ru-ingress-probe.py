#!/usr/bin/env python3
"""KOSATKA RU-network ingress probe for Prometheus (node_exporter textfile).

Runs on Russian vantage hosts (bot in Novosibirsk, exit11 in Moscow):
  * vantage=novosibirsk, targets=moscow  -> Moscow ingress -> Frankfurt exit
    (both Moscow Reality 33163 and Moscow TLS 33165 outbounds)
  * vantage=moscow, targets=exit3        -> exit3 ingress -> Riga Reality
The script reads the production subscription (xrayjson-array), builds a
single-outbound Xray client per target, fetches https://api.ipify.org through
the tunnel, verifies the expected exit IP and writes textfile metrics.
"""
from __future__ import annotations

import json
import os
import re
import socket
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request

SUB_URL_FILE = os.environ.get('KOSATKA_RU_PROBE_SUB_URL_FILE', '/etc/kosatka-ru-probe/sub_url')
SUB_FILE = os.environ.get('KOSATKA_RU_PROBE_SUB_FILE', '').strip()
XRAY = os.environ.get('KOSATKA_RU_PROBE_XRAY', '/opt/kosatka-ru-probe/xray-26.11.9')
INTERFACE = os.environ.get('KOSATKA_RU_PROBE_INTERFACE', '').strip()
OUT_DIR = os.environ.get('KOSATKA_RU_PROBE_OUT_DIR', '/var/lib/node_exporter/textfile_collector')
OUT = os.path.join(OUT_DIR, 'ru_ingress_probe.prom')
VANTAGE = os.environ.get('KOSATKA_RU_PROBE_VANTAGE', socket.gethostname())
TARGETS = [t.strip() for t in os.environ.get('KOSATKA_RU_PROBE_TARGETS', '').split(',') if t.strip()]

EXIT3_HOST = '31.57.28.250'
EXIT3_SNI = 'exit3.kosatka.tech'
EXIT3_EXIT_IP = '31.57.28.250'
MOSCOW_HOST = '157.22.241.34'
FRANKFURT_EXIT_IP = '132.243.160.174'
MOSCOW_PORTS = {'33163': 'moscow-frankfurt-reality', '33165': 'moscow-frankfurt-tls'}


def fetch_array() -> list[dict]:
    if SUB_FILE:
        with open(SUB_FILE) as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    raw_url = open(SUB_URL_FILE).read().strip()
    p = urllib.parse.urlparse(raw_url)
    q = urllib.parse.parse_qs(p.query, keep_blank_values=True)
    q['format'] = ['xrayjson-array']
    url = urllib.parse.urlunparse(p._replace(query=urllib.parse.urlencode(q, doseq=True)))
    req = urllib.request.Request(url, headers={'User-Agent': 'KOSATKA-probe/1.0'})
    with urllib.request.urlopen(req, timeout=20) as r:
        data = json.loads(r.read().decode())
    return data if isinstance(data, list) else []


def proxy_outbounds(item: dict) -> list[dict]:
    return [o for o in item.get('outbounds', []) if o.get('protocol') not in ('freedom', 'blackhole')]


def outbound_addr(o: dict) -> tuple[str, int | None]:
    s = o.get('settings') or {}
    if o.get('protocol') == 'vless':
        v = (s.get('vnext') or [{}])[0]
        return str(v.get('address') or ''), v.get('port')
    return str(s.get('address') or ''), s.get('port')


def outbound_sni(o: dict) -> str:
    ss = o.get('streamSettings') or {}
    for key in ('realitySettings', 'tlsSettings'):
        name = (ss.get(key) or {}).get('serverName')
        if name:
            return str(name)
    return ''


def free_port() -> int:
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_port(port: int, proc: subprocess.Popen) -> bool:
    for _ in range(80):
        if proc.poll() is not None:
            return False
        try:
            c = socket.create_connection(('127.0.0.1', port), 0.2)
            c.close()
            return True
        except OSError:
            time.sleep(0.1)
    return False


def run_probe(label: str, ingress: str, route: str, item: dict, outbound: dict, expected_ip: str, port: int) -> dict:
    out_tag = outbound.get('tag') or 'proxy'
    cfg = {
        'log': {'loglevel': 'error'},
        'inbounds': [{'tag': 'socks-in', 'listen': '127.0.0.1', 'port': port, 'protocol': 'socks',
                      'settings': {'auth': 'noauth', 'udp': True}}],
        'outbounds': [outbound, {'tag': 'block', 'protocol': 'blackhole'}],
        'routing': {'domainStrategy': 'AsIs', 'rules': [
            {'type': 'field', 'network': 'tcp,udp', 'outboundTag': out_tag},
        ]},
    }
    if INTERFACE:
        outbound.setdefault('streamSettings', {})['sockopt'] = {'interface': INTERFACE}
    rec = {'vantage': VANTAGE, 'ingress': ingress, 'route': route, 'success': 0, 'ttfb': 0.0,
           'exit_ip': '', 'exit_match': 0, 'error': ''}
    fd, cfg_path = tempfile.mkstemp(prefix='kosatka-ru-probe-', suffix='.json')
    proc = None
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(cfg, f)
        os.chmod(cfg_path, 0o600)
        proc = subprocess.Popen([XRAY, 'run', '-c', cfg_path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not wait_port(port, proc):
            rec['error'] = 'xray_start_failed'
            return rec
        proxy = f'socks5h://127.0.0.1:{port}'
        t0 = time.time()
        r = subprocess.run(['curl', '-sS', '--max-time', '12', '-x', proxy, 'https://api.ipify.org'],
                           capture_output=True, text=True)
        rec['ttfb'] = round(time.time() - t0, 3)
        ip = (r.stdout or '').strip()
        if r.returncode != 0 or not ip:
            rec['error'] = (r.stderr or 'curl_failed').strip()[:120]
            return rec
        rec['exit_ip'] = ip
        rec['exit_match'] = 1 if ip == expected_ip else 0
        rec['success'] = 1 if rec['exit_match'] and rec['ttfb'] > 0 else 0
        if not rec['exit_match']:
            rec['error'] = f'exit_mismatch:{ip}'
        return rec
    except Exception as exc:  # noqa: BLE001
        rec['error'] = f'{type(exc).__name__}:{exc}'[:120]
        return rec
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except Exception:  # noqa: BLE001
                proc.kill()
        try:
            os.unlink(cfg_path)
        except OSError:
            pass


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    results: list[dict] = []
    try:
        items = fetch_array()
    except Exception as exc:  # noqa: BLE001
        items = []
        fetch_error = f'{type(exc).__name__}:{exc}'[:160]
    else:
        fetch_error = ''

    if 'exit3' in TARGETS:
        found = None
        for item in items:
            if 'Auto' in str(item.get('remarks') or ''):
                continue
            for o in proxy_outbounds(item):
                addr, port = outbound_addr(o)
                if addr == EXIT3_HOST and port == 443 and outbound_sni(o) == EXIT3_SNI:
                    found = (item, o)
                    break
            if found:
                break
        if found:
            label = str(found[0].get('remarks') or 'exit3')
            results.append(run_probe(label, 'exit3', 'exit3-riga-reality', found[0], json.loads(json.dumps(found[1])), EXIT3_EXIT_IP, free_port()))
        else:
            results.append({'vantage': VANTAGE, 'ingress': 'exit3', 'route': 'exit3-riga-reality', 'success': 0,
                            'ttfb': 0.0, 'exit_ip': '', 'exit_match': 0, 'error': fetch_error or 'profile_not_found'})

    if 'moscow' in TARGETS:
        auto = next((x for x in items if 'Auto' in str(x.get('remarks') or '')), None)
        mos = []
        if auto:
            for o in proxy_outbounds(auto):
                addr, port = outbound_addr(o)
                if addr == MOSCOW_HOST and str(port) in MOSCOW_PORTS:
                    mos.append((MOSCOW_PORTS[str(port)], o))
        for route in ('moscow-frankfurt-reality', 'moscow-frankfurt-tls'):
            found_o = next((o for r, o in mos if r == route), None)
            if found_o:
                results.append(run_probe(route, 'moscow', route, auto, json.loads(json.dumps(found_o)), FRANKFURT_EXIT_IP, free_port()))
            else:
                results.append({'vantage': VANTAGE, 'ingress': 'moscow', 'route': route, 'success': 0,
                                'ttfb': 0.0, 'exit_ip': '', 'exit_match': 0, 'error': fetch_error or 'profile_not_found'})

    now = int(time.time())
    lines = [
        '# HELP kosatka_ru_ingress_success End-to-end ingress probe from a Russian vantage succeeded (1/0)',
        '# TYPE kosatka_ru_ingress_success gauge',
        '# HELP kosatka_ru_ingress_ttfb_seconds Time to fetch api.ipify.org through the ingress/route',
        '# TYPE kosatka_ru_ingress_ttfb_seconds gauge',
        '# HELP kosatka_ru_ingress_exit_match Exit IP matched the expected exit node (1/0)',
        '# TYPE kosatka_ru_ingress_exit_match gauge',
        '# HELP kosatka_ru_ingress_timestamp_seconds Last probe timestamp per route',
        '# TYPE kosatka_ru_ingress_timestamp_seconds gauge',
        f'# probe vantage={VANTAGE} targets={",".join(TARGETS)} at {time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}',
    ]
    for r in results:
        lbl = f'vantage="{r["vantage"]}",ingress="{r["ingress"]}",route="{r["route"]}"'
        lines.append(f'kosatka_ru_ingress_success{{{lbl}}} {r["success"]}')
        lines.append(f'kosatka_ru_ingress_ttfb_seconds{{{lbl}}} {r["ttfb"]:.3f}')
        lines.append(f'kosatka_ru_ingress_exit_match{{{lbl}}} {r["exit_match"]}')
        lines.append(f'kosatka_ru_ingress_timestamp_seconds{{{lbl}}} {now}')
        if r.get('error'):
            print(f'{r["vantage"]}/{r["route"]}: {r["success"]} {r["error"]}', flush=True)
    lines.append('kosatka_ru_ingress_run_success 1' if not fetch_error else 'kosatka_ru_ingress_run_success 0')
    tmp = OUT + '.tmp'
    with open(tmp, 'w') as f:
        f.write('\n'.join(lines) + '\n')
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)


if __name__ == '__main__':
    main()
