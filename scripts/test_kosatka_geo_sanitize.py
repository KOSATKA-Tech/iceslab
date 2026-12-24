import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location('geo_sanitize', Path(__file__).with_name('kosatka-geo-sanitize.py'))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


def _domain(value: str) -> bytes:
    return mod.len_field(2, mod.len_field(1, b'\x02') + mod.len_field(2, value.encode()))


def _site(code: str, values: list[str]) -> bytes:
    return mod.len_field(1, code.encode()) + b''.join(_domain(v) for v in values)


def _pack(*sites: bytes) -> bytes:
    return b''.join(mod.len_field(1, s) for s in sites)


def test_sanitize_removes_ip_check_domains_and_keeps_russian_sites():
    raw = _pack(
        _site('CATEGORY-RU', ['2ip.ru', '2gis.ru', 'ifconfig.me', 'ipify.org', 'yandex.ru']),
        _site('WHITELIST', ['ip.sb', 'gosuslugi.ru', 'ipify.org']),
        _site('PRIVATE', ['localhost', 'ipify.org']),
    )
    clean, removed = mod.sanitize_geosite(raw)
    assert len(removed) == 6
    out = {}
    for field, wire, raw_field, payload in mod.iter_fields(clean):
        code = None
        vals = []
        for f2, w2, _r2, p2 in mod.iter_fields(payload):
            if f2 == 1:
                code = p2.decode()
            elif f2 == 2:
                for f3, _w3, _r3, p3 in mod.iter_fields(p2):
                    if f3 == 2:
                        vals.append(p3.decode())
        out[code] = vals
    assert out['CATEGORY-RU'] == ['2gis.ru', 'yandex.ru']
    assert out['WHITELIST'] == ['gosuslugi.ru']
    # IP-check names are stripped everywhere so no category can route them DIRECT
    assert out['PRIVATE'] == ['localhost']
