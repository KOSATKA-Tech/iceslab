#!/usr/bin/env python3
"""Strip IP-check / geo-detection domains from the compact INCY geosite pack.

RoscomVPN's compact pack lists IP detection hosts (ipify.org, ifconfig.me,
ip.sb, ...) inside CATEGORY-RU and WHITELIST. INCY uses both categories as
DIRECT rules, so those hosts bypass the VPN and report the subscriber's real
IP. Remove them before publishing the mirror; leave all other categories,
attributes and bytes untouched (v2fly GeoSiteList protobuf).
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

# Domains that reveal the real client IP and must never be routed DIRECT by a
# whitelist/RU category in this pack. Extend only with reviewed additions.
IP_CHECK_DOMAINS = frozenset(
    {
        "2ip.ru",
        "api.sypexgeo.net",
        "checkip.amazonaws.com",
        "ifconfig.me",
        "ip.sb",
        "ipapi.is",
        "ipify.org",
        "iplocate.io",
        "showip.net",
    }
)


def read_varint(data: bytes, pos: int) -> tuple[int, int]:
    value = 0
    shift = 0
    for _ in range(10):
        if pos >= len(data):
            raise ValueError("truncated varint")
        b = data[pos]
        pos += 1
        value |= (b & 0x7F) << shift
        if not (b & 0x80):
            return value, pos
        shift += 7
    raise ValueError("varint too long")


def encode_varint(value: int) -> bytes:
    out = bytearray()
    while True:
        b = value & 0x7F
        value >>= 7
        if value:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def iter_fields(data: bytes):
    """Yield (field_number, wire_type, raw_chunk, payload) for a protobuf message."""
    pos = 0
    n = len(data)
    while pos < n:
        start = pos
        key, pos = read_varint(data, pos)
        field = key >> 3
        wire = key & 7
        if wire == 0:
            _, pos = read_varint(data, pos)
            payload = b""
        elif wire == 1:
            payload = data[pos : pos + 8]
            pos += 8
        elif wire == 2:
            ln, pos = read_varint(data, pos)
            payload = data[pos : pos + ln]
            pos += ln
        elif wire == 5:
            payload = data[pos : pos + 4]
            pos += 4
        else:
            raise ValueError(f"unsupported wire type {wire}")
        if pos > n:
            raise ValueError("truncated field")
        yield field, wire, data[start:pos], payload


def len_field(field: int, payload: bytes) -> bytes:
    return encode_varint((field << 3) | 2) + encode_varint(len(payload)) + payload


def sanitize_geosite(data: bytes) -> tuple[bytes, list[tuple[str, str]]]:
    out = bytearray()
    removed: list[tuple[str, str]] = []
    for field, wire, raw, payload in iter_fields(data):
        if field != 1 or wire != 2:
            out += raw
            continue
        site_out = bytearray()
        code = ""
        for f2, w2, raw2, payload2 in iter_fields(payload):
            if f2 == 1 and w2 == 2:
                code = payload2.decode("utf-8", "replace")
                site_out += raw2
            elif f2 == 2 and w2 == 2:
                value = ""
                for f3, w3, _raw3, payload3 in iter_fields(payload2):
                    if f3 == 2 and w3 == 2:
                        value = payload3.decode("utf-8", "replace")
                if value.lower() in IP_CHECK_DOMAINS:
                    removed.append((code, value.lower()))
                    continue
                site_out += raw2
            else:
                site_out += raw2
        out += len_field(1, bytes(site_out))
    return bytes(out), removed


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 3):
        print("usage: kosatka-geo-sanitize.py <input geosite.dat> [output]", file=sys.stderr)
        return 2
    src = Path(argv[1])
    data = src.read_bytes()
    clean, removed = sanitize_geosite(data)
    dst = Path(argv[2]) if len(argv) == 3 else None
    if dst is not None:
        dst.write_bytes(clean)
    print(
        f"removed={len(removed)} bytes={len(clean)} sha256={hashlib.sha256(clean).hexdigest()} "
        + ",".join(f"{c}:{d}" for c, d in removed),
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
