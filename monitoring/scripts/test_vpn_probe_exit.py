import importlib.util
import socket
import subprocess
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / 'kosatka-vpn-probe.py'


def load():
    spec = importlib.util.spec_from_file_location('vpn_probe', SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_expected_exit_ips_and_match(monkeypatch):
    mod = load()
    monkeypatch.setattr(
        socket, 'getaddrinfo',
        lambda host, port, family=0, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('132.243.160.174', port))],
    )
    assert mod.expected_exit_ips('exit7.kosatka.tech') == ['132.243.160.174']
    assert mod.exit_match(['132.243.160.174'], '132.243.160.174') == 1
    assert mod.exit_match(['132.243.160.174'], '90.189.175.111') == 0
    assert mod.exit_match([], '132.243.160.174') == 0
    assert mod.expected_exit_ips('') == []


def test_expected_exit_ips_dns_fail(monkeypatch):
    mod = load()
    def boom(*a, **k):
        raise socket.gaierror('dns down')
    monkeypatch.setattr(socket, 'getaddrinfo', boom)
    assert mod.expected_exit_ips('exit7.kosatka.tech') == []


def test_fetch_exit_ip_rejects_garbage(monkeypatch):
    mod = load()
    monkeypatch.setattr(subprocess, 'run', lambda *a, **k: subprocess.CompletedProcess(a[0], 0, stdout='90.189.175.111\n', stderr=''))
    assert mod.fetch_exit_ip('socks5h://127.0.0.1:1') == '90.189.175.111'
    monkeypatch.setattr(subprocess, 'run', lambda *a, **k: subprocess.CompletedProcess(a[0], 0, stdout='<html>error</html>', stderr=''))
    assert mod.fetch_exit_ip('socks5h://127.0.0.1:1') == ''


def test_item_expected_host_from_production_shape():
    mod = load()
    item = {
        'outbounds': [
            {'protocol': 'freedom'},
            {'protocol': 'vless', 'streamSettings': {'realitySettings': {'serverName': 'exit7.kosatka.tech'}}},
        ]
    }
    assert mod.item_expected_host(item) == 'exit7.kosatka.tech'
    assert mod.item_expected_host({'outbounds': [{'protocol': 'blackhole'}]}) == ''
