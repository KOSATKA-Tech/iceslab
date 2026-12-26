#!/usr/bin/env python3
"""KOSATKA end-to-end VPN probe for Prometheus (node_exporter textfile)."""
from __future__ import annotations
import ipaddress, json, os, re, socket, subprocess, tempfile, time, urllib.parse, urllib.request

SUB_URL_FILE = os.environ.get('KOSATKA_PROBE_SUB_URL_FILE', '/etc/kosatka-probe/sub_url')
# Optional local endpoint (host:port) used instead of the public subscription
# address. The probe host can be cut off from the panel's public 443 by the
# upstream network; a local SSH forward to a node that can reach the panel
# keeps the subscription fetch working without changing DNS or the URL.
SUB_CONNECT_TO = os.environ.get('KOSATKA_PROBE_SUB_CONNECT_TO', '').strip()
XRAY = '/opt/kosatka-probe/xray'
XRAY_FM = '/opt/kosatka-probe/xray-26.11.9'
HYSTERIA = '/opt/kosatka-probe/hysteria'
OUT_DIR = os.environ.get('KOSATKA_PROBE_OUT_DIR', '/var/lib/node_exporter/textfile_collector')
OUT = os.path.join(OUT_DIR, 'vpn_probe.prom')

def slug(s: str) -> str:
    s = re.sub(r'[^a-zA-Z0-9]+', '-', s.lower()).strip('-')
    return re.sub(r'-+', '-', s) or 'profile'

# Per-profile healthy throughput baseline measured from the bot host. Alerting
# compares each profile with its own baseline instead of one absolute threshold.
_BASELINES = (
    ('frankfurt', 10.0),
    ('netherlands', 10.0),
    ('istanbul', 6.2),
    ('riga', 5.5),
    ('novosibirsk', 4.5),
)

def baseline_for(label: str) -> float:
    low = str(label or '').lower()
    for needle, value in _BASELINES:
        if needle in low:
            return value
    return 5.0

def expected_exit_ips(host: str) -> list[str]:
    """Resolve the exit node host (SNI) to the IPv4 addresses clients must exit from."""
    if not host:
        return []
    try:
        infos = socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM)
    except OSError:
        return []
    return sorted({str(ai[4][0]) for ai in infos if ai and ai[4]})


def fetch_exit_ip(proxy: str, timeout: int = 10) -> str:
    """Independent IPv4 echo through the VPN SOCKS proxy."""
    try:
        r = subprocess.run(
            ['curl', '-4', '-sS', '--max-time', str(timeout), '-x', proxy, 'https://api.ipify.org'],
            capture_output=True, text=True,
        )
        ip = (r.stdout or '').strip()
        ipaddress.IPv4Address(ip)
        return ip
    except Exception:
        return ''


def exit_match(expected: list[str], actual: str) -> int:
    return 1 if actual and expected and actual in expected else 0


def item_expected_host(item: dict) -> str:
    """Exit-node SNI of a production xrayjson-array profile."""
    for o in item.get('outbounds') or []:
        if o.get('protocol') in ('freedom', 'blackhole'):
            continue
        ss = o.get('streamSettings') or {}
        for key in ('realitySettings', 'tlsSettings'):
            name = (ss.get(key) or {}).get('serverName')
            if name:
                return str(name)
        name = (o.get('settings') or {}).get('sni')
        if name:
            return str(name)
    return ''


def fetch_subscription_json(url, timeout=15):
    """Fetch JSON from the subscription URL, optionally via a local forward."""
    ua = 'KOSATKA-probe/1.0'
    if SUB_CONNECT_TO:
        p = urllib.parse.urlparse(url)
        port = p.port or (443 if p.scheme == 'https' else 80)
        # --connect-to changes only the TCP destination; Host, SNI and
        # certificate hostname verification still use the URL hostname.
        r = subprocess.run(
            ['curl', '-fsS', '--max-time', str(timeout), '-A', ua,
             '--connect-to', f'{p.hostname}:{port}:{SUB_CONNECT_TO}', url],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            raise RuntimeError(f'subscription fetch failed: {r.stderr.strip()[:200]}')
        return json.loads(r.stdout)
    req = urllib.request.Request(url, headers={'User-Agent': ua})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def fetch_endpoints():
    url = open(SUB_URL_FILE).read().strip()
    return fetch_subscription_json(url, timeout=15)['endpoints']

def free_port(start=19100):
    for p in range(start, start + 200):
        s = socket.socket()
        try:
            s.bind(('127.0.0.1', p)); s.close(); return p
        except OSError:
            s.close()
    raise RuntimeError('no free local port')

def wait_port(port, proc):
    for _ in range(80):
        if proc.poll() is not None:
            return False
        try:
            s = socket.create_connection(('127.0.0.1', port), 0.2); s.close(); return True
        except OSError:
            time.sleep(0.1)
    return False

def xray_config(e, port):
    net = e.get('network') or 'raw'
    sec_layer = e.get('securityLayer') or 'default'
    security = 'reality' if sec_layer == 'default' else sec_layer
    stream = {'network': net}
    if security == 'reality':
        stream['security'] = 'reality'
        stream['realitySettings'] = {
            'publicKey': e.get('publicKey', ''),
            'shortId': e.get('shortId', ''),
            'serverName': e.get('sni', ''),
            'fingerprint': e.get('fingerprint') or 'chrome',
            'show': False,
        }
    elif security == 'tls':
        stream['security'] = 'tls'
        stream['tlsSettings'] = {
            'serverName': e.get('sni') or e.get('host'),
            'fingerprint': e.get('fingerprint') or 'chrome',
            **({'allowInsecure': True} if e.get('allowInsecure') else {}),
        }
    else:
        stream['security'] = 'none'
    if net == 'xhttp':
        mode = e.get('xhttpMode') or 'packet-up'
        if mode == 'auto': mode = 'packet-up'
        stream['xhttpSettings'] = {
            'path': e.get('path') or '/',
            **({'host': e['hostHeader']} if e.get('hostHeader') else {}),
            'mode': mode,
        }
        if mode == 'packet-up':
            stream['xhttpSettings']['extra'] = {'path': e.get('path') or '/', 'uplinkHTTPMethod': 'GET'}
    elif net == 'grpc':
        stream['grpcSettings'] = {'serviceName': e.get('serviceName') or ''}
    user = {'id': e['uuid'], 'encryption': 'none'}
    if e.get('flow') and net in ('raw', 'xhttp'):
        user['flow'] = e['flow']
    return {
        'log': {'loglevel': 'error'},
        'inbounds': [{'tag': 'socks-in', 'listen': '127.0.0.1', 'port': port, 'protocol': 'socks',
                      'settings': {'auth': 'noauth', 'udp': True}}],
        'outbounds': [{
            'tag': 'proxy', 'protocol': 'vless',
            'settings': {'vnext': [{'address': e['host'], 'port': e['port'], 'users': [user]}]},
            'streamSettings': stream,
        }],
        'routing': {'domainStrategy': 'AsIs', 'rules': [{'type': 'field', 'network': 'tcp,udp', 'outboundTag': 'proxy'}]},
    }

def yaml_str(s):
    return json.dumps(str(s))

def hysteria_config(e, port):
    lines = [
        f"server: {e['host']}:{e['port']}",
        f"auth: {yaml_str(e['password'])}",
        "tls:",
        f"  sni: {yaml_str(e.get('sni') or e['host'])}",
    ]
    pin = e.get('tlsPin')
    if pin:
        lines += ["  insecure: true", f"  pinSHA256: {yaml_str(pin['certSha256'])}"]
    else:
        lines += ["  insecure: false"]
    if e.get('obfsPassword'):
        lines += ["obfs:", "  type: salamander", "  salamander:", f"    password: {yaml_str(e['obfsPassword'])}"]
    lines += ["socks5:", f"  listen: 127.0.0.1:{port}", "log:", "  level: error"]
    return '\n'.join(lines) + '\n'

def probe_one(e, idx):
    label = e.get('nodeName') or e.get('protocol') or str(idx)
    name = f"{idx:02d}-{slug(label)}"
    kind = e.get('protocol')
    if kind == 'amneziawg':
        return None
    port = free_port()
    proc = None
    cfg_path = None
    try:
        if kind == 'xray':
            cfg_path = f'/tmp/kosatka-probe-{os.getpid()}-{idx}.json'
            open(cfg_path, 'w').write(json.dumps(xray_config(e, port)))
            proc = subprocess.Popen([XRAY, 'run', '-c', cfg_path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        elif kind == 'hysteria':
            cfg_path = f'/tmp/kosatka-probe-{os.getpid()}-{idx}.yaml'
            open(cfg_path, 'w').write(hysteria_config(e, port))
            proc = subprocess.Popen([HYSTERIA, 'client', '-c', cfg_path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            return None
        if not wait_port(port, proc):
            return {'name': name, 'label': label, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0}
        time.sleep(0.5)
        proxy = f'socks5h://127.0.0.1:{port}'
        # cp.cloudflare.com/generate_204 is a tiny, neutral captive-portal
        # endpoint that answers on every PoP where speed.cloudflare.com does.
        r = subprocess.run(['curl', '-sS', '--max-time', '15', '-x', proxy, '-o', '/dev/null',
                            '-w', '%{http_code}', 'https://cp.cloudflare.com/generate_204'],
                           capture_output=True, text=True)
        if r.returncode != 0 or not r.stdout.strip().isdigit() or not 200 <= int(r.stdout.strip()) < 400:
            return {'name': name, 'label': label, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0, 'expected_exit': '', 'exit_ip': '', 'exit_match': 0}
        # For relayed profiles `sni` is the exit node's own domain; for a
        # direct REALITY node `sni` may be a camouflage name (cloudflare) and
        # the actual exit host is `host`. Prefer a *.kosatka.tech name.
        expected_host = e.get('sni') or e.get('host') or ''
        if expected_host and not expected_host.endswith('.kosatka.tech'):
            expected_host = e.get('host') or expected_host
        expected_ips = expected_exit_ips(expected_host)
        actual_ip = fetch_exit_ip(proxy)
        em = exit_match(expected_ips, actual_ip)
        if not em:
            return {'name': name, 'label': label, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0,
                    'expected_exit': ','.join(expected_ips), 'exit_ip': actual_ip, 'exit_match': 0}
        r2 = subprocess.run(['curl', '-sS', '--max-time', '25', '-x', proxy, '-o', '/dev/null',
                             '-w', '%{http_code} %{speed_download} %{time_starttransfer}',
                             'https://speed.cloudflare.com/__down?bytes=524288'], capture_output=True, text=True)
        parts = r2.stdout.split()
        http = int(parts[0]) if len(parts) > 0 and parts[0].isdigit() else 0
        speed = float(parts[1]) if len(parts) > 1 else 0.0
        ttfb = float(parts[2]) if len(parts) > 2 else 0.0
        ok = 1 if r2.returncode == 0 and 200 <= http < 400 and speed > 0 else 0
        return {'name': name, 'label': label, 'success': ok, 'ttfb': ttfb, 'speed_mbps': speed * 8 / 1e6, 'http': http,
                'expected_exit': ','.join(expected_ips), 'exit_ip': actual_ip, 'exit_match': em}
    except Exception:
        return {'name': name, 'label': label, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0, 'expected_exit': '', 'exit_ip': '', 'exit_match': 0}
    finally:
        if proc is not None:
            proc.terminate()
            try: proc.wait(timeout=2)
            except Exception: proc.kill()
        if cfg_path:
            try: os.unlink(cfg_path)
            except OSError: pass


def fetch_xray_array():
    """Fetch xrayjson-array items (includes FinalMask HY2 R profiles hidden from raw JSON)."""
    raw_url = open(SUB_URL_FILE).read().strip()
    p = urllib.parse.urlparse(raw_url)
    q = urllib.parse.parse_qs(p.query, keep_blank_values=True)
    q['format'] = ['xrayjson-array']
    url = urllib.parse.urlunparse(p._replace(query=urllib.parse.urlencode(q, doseq=True)))
    data = fetch_subscription_json(url, timeout=20)
    return data if isinstance(data, list) else []


def probe_xray_json(item):
    """Probe one HY2 R profile from the production xrayjson-array with Xray 26.11.9."""
    remarks = str(item.get('remarks') or 'HY2 R')
    name = 'r-' + slug(remarks.replace('·', ' ').replace('🇩🇪', 'de').replace('🇳🇱', 'nl').replace('🇹🇷', 'tr').replace('🇱🇻', 'lv').replace('🇨🇿', 'cz').replace('🇷🇺', 'ru'))
    port = free_port()
    cfg = json.loads(json.dumps(item))
    cfg['log'] = {'loglevel': 'error'}
    if cfg.get('inbounds'):
        cfg['inbounds'][0]['port'] = port
    cfg.pop('dns', None)
    out = next((o for o in cfg.get('outbounds', []) if o.get('protocol') not in ('freedom', 'blackhole')), None)
    if out is None:
        return {'name': name, 'label': remarks, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0}
    cfg['routing'] = {'domainStrategy': 'AsIs', 'rules': [{'type': 'field', 'network': 'tcp,udp', 'outboundTag': out.get('tag') or 'proxy'}]}
    path = f'/tmp/kosatka-probe-{os.getpid()}-{port}.json'
    proc = None
    try:
        open(path, 'w').write(json.dumps(cfg))
        os.chmod(path, 0o600)
        proc = subprocess.Popen([XRAY_FM, 'run', '-c', path], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not wait_port(port, proc):
            return {'name': name, 'label': remarks, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0}
        time.sleep(0.5)
        proxy = f'socks5h://127.0.0.1:{port}'
        r = subprocess.run(['curl', '-sS', '--max-time', '15', '-x', proxy, '-o', '/dev/null',
                            '-w', '%{http_code}', 'https://cp.cloudflare.com/generate_204'], capture_output=True, text=True)
        if r.returncode != 0 or not r.stdout.strip().isdigit() or not 200 <= int(r.stdout.strip()) < 400:
            return {'name': name, 'label': remarks, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0, 'expected_exit': '', 'exit_ip': '', 'exit_match': 0}
        expected_ips = expected_exit_ips(item_expected_host(item))
        actual_ip = fetch_exit_ip(proxy)
        em = exit_match(expected_ips, actual_ip)
        if not em:
            return {'name': name, 'label': remarks, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0,
                    'expected_exit': ','.join(expected_ips), 'exit_ip': actual_ip, 'exit_match': 0}
        r2 = subprocess.run(['curl', '-sS', '--max-time', '25', '-x', proxy, '-o', '/dev/null',
                             '-w', '%{http_code} %{speed_download} %{time_starttransfer}',
                             'https://speed.cloudflare.com/__down?bytes=524288'], capture_output=True, text=True)
        parts = r2.stdout.split()
        http = int(parts[0]) if len(parts) > 0 and parts[0].isdigit() else 0
        speed = float(parts[1]) if len(parts) > 1 else 0.0
        ttfb = float(parts[2]) if len(parts) > 2 else 0.0
        ok = 1 if r2.returncode == 0 and 200 <= http < 400 and speed > 0 else 0
        return {'name': name, 'label': remarks, 'success': ok, 'ttfb': ttfb, 'speed_mbps': speed * 8 / 1e6, 'http': http,
                'expected_exit': ','.join(expected_ips), 'exit_ip': actual_ip, 'exit_match': em}
    except Exception:
        return {'name': name, 'label': remarks, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0, 'expected_exit': '', 'exit_ip': '', 'exit_match': 0}
    finally:
        if proc is not None:
            proc.terminate()
            try: proc.wait(timeout=2)
            except Exception: proc.kill()
        try: os.unlink(path)
        except OSError: pass

def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    try:
        endpoints = fetch_endpoints()
    except Exception as exc:
        lines = ['# vpn probe failed to fetch subscription', f'kosatka_vpn_probe_run_success 0']
        open(OUT + '.tmp', 'w').write('\n'.join(lines) + '\n')
        os.replace(OUT + '.tmp', OUT)
        return
    results = []
    for i, e in enumerate(endpoints):
        res = probe_one(e, i)
        if res: results.append(res)
    try:
        for item in fetch_xray_array():
            if 'HY2 R' in str(item.get('remarks') or ''):
                results.append(probe_xray_json(item))
    except Exception:
        pass
    lines = [
        '# HELP kosatka_vpn_probe_success End-to-end VPN probe succeeded (1 yes / 0 no)',
        '# TYPE kosatka_vpn_probe_success gauge',
        '# HELP kosatka_vpn_probe_ttfb_seconds Time to first byte of a 512KiB HTTPS download through the VPN profile',
        '# TYPE kosatka_vpn_probe_ttfb_seconds gauge',
        '# HELP kosatka_vpn_probe_speed_mbps Measured throughput through the VPN profile (Mbps)',
        '# TYPE kosatka_vpn_probe_speed_mbps gauge',
        '# HELP kosatka_vpn_probe_http_status HTTP status returned through the VPN profile',
        '# TYPE kosatka_vpn_probe_http_status gauge',
        '# HELP kosatka_vpn_probe_speed_baseline_mbps Healthy throughput baseline for this profile (Mbps)',
        '# TYPE kosatka_vpn_probe_speed_baseline_mbps gauge',
        '# HELP kosatka_vpn_probe_exit_match Exit IP matched the expected exit node address (1 yes / 0 no)',
        '# TYPE kosatka_vpn_probe_exit_match gauge',
        '# HELP kosatka_vpn_probe_timestamp_seconds Last successful server VPN probe timestamp',
        '# TYPE kosatka_vpn_probe_timestamp_seconds gauge',
        f'# probe run at {time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}',
    ]
    for r in results:
        lbl = f'profile="{r["name"]}",label="{r["label"]}"'
        lines.append(f'kosatka_vpn_probe_success{{{lbl}}} {r["success"]}')
        lines.append(f'kosatka_vpn_probe_ttfb_seconds{{{lbl}}} {r["ttfb"]:.4f}')
        lines.append(f'kosatka_vpn_probe_speed_mbps{{{lbl}}} {r["speed_mbps"]:.3f}')
        lines.append(f'kosatka_vpn_probe_speed_baseline_mbps{{{lbl}}} {baseline_for(r["label"]):.3f}')
        lines.append(f'kosatka_vpn_probe_http_status{{{lbl}}} {r["http"]}')
        lines.append(f'kosatka_vpn_probe_exit_match{{{lbl}}} {r.get("exit_match", 0)}')
    lines.append(f'kosatka_vpn_probe_run_success 1')
    lines.append(f'kosatka_vpn_probe_timestamp_seconds {int(time.time())}')
    with open(OUT + '.tmp', 'w') as f:
        f.write('\n'.join(lines) + '\n')
    os.chmod(OUT + '.tmp', 0o644)
    os.replace(OUT + '.tmp', OUT)

if __name__ == '__main__':
    main()
