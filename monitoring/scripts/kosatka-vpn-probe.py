#!/usr/bin/env python3
"""KOSATKA end-to-end VPN probe for Prometheus (node_exporter textfile)."""
import json, os, re, socket, subprocess, tempfile, time, urllib.parse, urllib.request

SUB_URL_FILE = '/etc/kosatka-probe/sub_url'
XRAY = '/opt/kosatka-probe/xray'
HYSTERIA = '/opt/kosatka-probe/hysteria'
OUT_DIR = '/var/lib/node_exporter/textfile_collector'
OUT = os.path.join(OUT_DIR, 'vpn_probe.prom')

def slug(s: str) -> str:
    s = re.sub(r'[^a-zA-Z0-9]+', '-', s.lower()).strip('-')
    return re.sub(r'-+', '-', s) or 'profile'

def fetch_endpoints():
    url = open(SUB_URL_FILE).read().strip()
    req = urllib.request.Request(url, headers={'User-Agent': 'KOSATKA-probe/1.0'})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode())['endpoints']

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
            return {'name': name, 'label': label, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0}
        r2 = subprocess.run(['curl', '-sS', '--max-time', '25', '-x', proxy, '-o', '/dev/null',
                             '-w', '%{http_code} %{speed_download} %{time_starttransfer}',
                             'https://speed.cloudflare.com/__down?bytes=524288'], capture_output=True, text=True)
        parts = r2.stdout.split()
        http = int(parts[0]) if len(parts) > 0 and parts[0].isdigit() else 0
        speed = float(parts[1]) if len(parts) > 1 else 0.0
        ttfb = float(parts[2]) if len(parts) > 2 else 0.0
        ok = 1 if r2.returncode == 0 and 200 <= http < 400 and speed > 0 else 0
        return {'name': name, 'label': label, 'success': ok, 'ttfb': ttfb, 'speed_mbps': speed * 8 / 1e6, 'http': http}
    except Exception:
        return {'name': name, 'label': label, 'success': 0, 'ttfb': 0.0, 'speed_mbps': 0.0, 'http': 0}
    finally:
        if proc is not None:
            proc.terminate()
            try: proc.wait(timeout=2)
            except Exception: proc.kill()
        if cfg_path:
            try: os.unlink(cfg_path)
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
    lines = [
        '# HELP kosatka_vpn_probe_success End-to-end VPN probe succeeded (1 yes / 0 no)',
        '# TYPE kosatka_vpn_probe_success gauge',
        '# HELP kosatka_vpn_probe_ttfb_seconds Time to first byte of a 512KiB HTTPS download through the VPN profile',
        '# TYPE kosatka_vpn_probe_ttfb_seconds gauge',
        '# HELP kosatka_vpn_probe_speed_mbps Measured throughput through the VPN profile (Mbps)',
        '# TYPE kosatka_vpn_probe_speed_mbps gauge',
        '# HELP kosatka_vpn_probe_http_status HTTP status returned through the VPN profile',
        '# TYPE kosatka_vpn_probe_http_status gauge',
        f'# probe run at {time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}',
    ]
    for r in results:
        lbl = f'profile="{r["name"]}",label="{r["label"]}"'
        lines.append(f'kosatka_vpn_probe_success{{{lbl}}} {r["success"]}')
        lines.append(f'kosatka_vpn_probe_ttfb_seconds{{{lbl}}} {r["ttfb"]:.4f}')
        lines.append(f'kosatka_vpn_probe_speed_mbps{{{lbl}}} {r["speed_mbps"]:.3f}')
        lines.append(f'kosatka_vpn_probe_http_status{{{lbl}}} {r["http"]}')
    lines.append(f'kosatka_vpn_probe_run_success 1')
    with open(OUT + '.tmp', 'w') as f:
        f.write('\n'.join(lines) + '\n')
    os.chmod(OUT + '.tmp', 0o644)
    os.replace(OUT + '.tmp', OUT)

if __name__ == '__main__':
    main()
