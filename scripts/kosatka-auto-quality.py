#!/usr/bin/env python3
"""Measure the existing encrypted Auto outbounds and steer Xray's loopback balancer."""
import argparse
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import signal
import socket
from statistics import median
import subprocess
import sys
import tempfile
import time

TAG = re.compile(r"cascade-link-out-\d+")
COMPONENT = "kosatka-auto-quality"
BALANCER = "auto"
BLACKHOLE = "blocked"
TARGETS = ("https://www.gstatic.com/generate_204", "https://www.cloudflare.com/cdn-cgi/trace")
THROUGHPUT = "https://speed.cloudflare.com/__down?bytes=65536"

DOWNLOAD_SKIPPED = "skipped"
DOWNLOAD_SCHEDULED = "scheduled"
DOWNLOAD_TIMEOUT = "timeout"
DOWNLOAD_PARTIAL = "partial"
DOWNLOAD_SUCCESS = "success"
DOWNLOAD_ERROR = "error"
DOWNLOAD_OUTCOMES = frozenset({
    DOWNLOAD_SKIPPED, DOWNLOAD_SCHEDULED, DOWNLOAD_TIMEOUT,
    DOWNLOAD_PARTIAL, DOWNLOAD_SUCCESS, DOWNLOAD_ERROR,
})

# A 64 KiB throughput probe is due at most once per 80 s per link. One link
# therefore spends at most floor(86400/80) * 64 KiB = 67.5 MiB per 24 h
# (67,108,864 bytes; 70,778,880 bytes with decimal units), under the daily cap.
PROBE_BYTES = 65536
THROUGHPUT_INTERVAL = 80.0
DAY_SECONDS = 86400.0
DAILY_PROBE_BYTES_PER_LINK = 80 * 1024 * 1024

SPEED_TTL = 240.0
DOWNLOAD_TTL = 240.0
GEO_GRACE_SECONDS = 90.0
MAX_SAMPLE_AGE = 60.0
CLOCK_SKEW_TOLERANCE = 5.0

SWITCH_MARGIN_ABS = 30.0
SWITCH_MARGIN_REL = 0.15
SWITCH_WINS = 3
SWITCH_COOLDOWN = 90.0

# Identifies observations made by this process. A Sample carrying another epoch
# is never accepted as a fresh measurement, even if its monotonic number fits.
PROCESS_EPOCH = secrets.token_hex(8)


@dataclass
class Sample:
    attempted: int
    ok: int
    ttfb_ms: float = 0.0
    mbps: float | None = None
    local_exit: bool = False
    download: str = DOWNLOAD_SKIPPED
    observed_at: float | None = None
    geo_ok: bool | None = None
    epoch: str | None = None


@dataclass
class HttpResponse:
    exit_code: int
    code: int = 0
    ttfb: float = 0.0
    total: float = 0.0
    size: int = 0
    body: str = ""
    timed_out: bool = False


class ThroughputPolicy:
    """Bounds active throughput probes by time and by a rolling daily byte cap."""

    def __init__(self, interval=THROUGHPUT_INTERVAL, daily_bytes=DAILY_PROBE_BYTES_PER_LINK,
                 window=DAY_SECONDS, bytes_per_probe=PROBE_BYTES):
        self.interval = float(interval)
        self.daily_bytes = int(daily_bytes)
        self.window = float(window)
        self.bytes_per_probe = int(bytes_per_probe)
        self.events = defaultdict(deque)
        self.last = {}

    def due(self, tag, now):
        now = float(now)
        history = self.events[tag]
        while history and now - history[0][0] >= self.window:
            history.popleft()
        if tag in self.last and now - self.last[tag] < self.interval:
            return False
        used = sum(size for _, size in history)
        if used + self.bytes_per_probe > self.daily_bytes:
            return False
        self.last[tag] = now
        history.append((now, self.bytes_per_probe))
        return True

    def stats(self, tag, now):
        now = float(now)
        history = self.events[tag]
        while history and now - history[0][0] >= self.window:
            history.popleft()
        return {"daily_bytes": sum(size for _, size in history),
                "daily_budget": self.daily_bytes}


class Link:
    def __init__(self):
        self.recent = deque(maxlen=8)
        self.downloads = deque(maxlen=32)
        self.up = 0
        self.down = 0
        self.ready = False
        self.last_foreign_at = None
        self.last_local_at = None
        self.last_geo_unknown_at = None
        self.last_now = None
        self.stale_rejected = 0

    def _clock(self, now):
        return float(self.last_now if now is None and self.last_now is not None else
                     time.monotonic() if now is None else now)

    def foreign_confirmed(self, now=None):
        now = self._clock(now)
        return (self.last_foreign_at is not None
                and self.last_local_at is None
                and now - self.last_foreign_at <= GEO_GRACE_SECONDS)

    def geo_unknown(self, now=None):
        now = self._clock(now)
        return (self.last_geo_unknown_at is not None
                and now - self.last_geo_unknown_at <= GEO_GRACE_SECONDS)

    def probing(self):
        return not self.ready and self.last_local_at is None and self.down < 2

    def observe(self, sample, now=None):
        now = self._clock(now)
        self.last_now = now if self.last_now is None else max(self.last_now, now)
        observed_at = now if sample.observed_at is None else float(sample.observed_at)
        if sample.epoch is not None and sample.epoch != PROCESS_EPOCH:
            self.stale_rejected += 1
            self.up = 0
            self.down += 1
            if self.down >= 2:
                self.ready = False
            return False
        if observed_at > now + CLOCK_SKEW_TOLERANCE or now - observed_at > MAX_SAMPLE_AGE:
            self.stale_rejected += 1
            self.up = 0
            self.down += 1
            if self.down >= 2:
                self.ready = False
            return False

        outcome = sample.download
        if outcome not in DOWNLOAD_OUTCOMES:
            outcome = DOWNLOAD_ERROR
        if outcome == DOWNLOAD_SKIPPED and sample.mbps is not None:
            # Backward-compatible synthetic Samples without an explicit outcome.
            outcome = DOWNLOAD_SUCCESS
        if outcome != DOWNLOAD_SKIPPED:
            speed = sample.mbps if outcome == DOWNLOAD_SUCCESS else None
            self.downloads.append((observed_at, outcome, speed))

        self.recent.append(sample)
        geo_ok = sample.geo_ok
        if geo_ok is None:
            geo_ok = bool(sample.ok > 0 and not sample.local_exit)

        if sample.local_exit:
            self.last_local_at = observed_at
            self.last_foreign_at = None
            self.up = 0
            self.down += 1
            self.ready = False
        elif geo_ok and sample.ok > 0:
            self.last_foreign_at = observed_at
            self.last_local_at = None
            self.up += 1
            self.down = 0
            if self.up >= 2:
                self.ready = True
        elif sample.ok == 0:
            # Both short checks failed: this is a path failure, not a geo outage.
            self.up = 0
            self.down += 1
            if self.down >= 2:
                self.ready = False
        else:
            # Some short check answered, but geolocation was not confirmed.
            self.last_geo_unknown_at = observed_at
            if not self.foreign_confirmed(now):
                self.up = 0
                self.down += 1
                self.ready = False
            # During a brief geo outage keep the already selected route if its
            # foreign exit was confirmed less than GEO_GRACE_SECONDS ago.
        if not self.foreign_confirmed(now):
            self.ready = False
        return True

    def _fresh_downloads(self, now):
        return [(observed_at, outcome, speed) for observed_at, outcome, speed in self.downloads
                if -CLOCK_SKEW_TOLERANCE <= now - observed_at <= DOWNLOAD_TTL]

    def _fresh_speeds(self, now):
        return [speed for observed_at, outcome, speed in self.downloads
                if outcome == DOWNLOAD_SUCCESS and speed is not None
                and -CLOCK_SKEW_TOLERANCE <= now - observed_at <= SPEED_TTL]

    def score(self, now=None):
        now = self._clock(now)
        if self.last_local_at is not None:
            return float("inf")
        delays = [s.ttfb_ms for s in self.recent if s.ok > 0 and not s.local_exit]
        if not delays:
            return float("inf")
        attempts = sum(s.attempted for s in self.recent)
        ok = sum(s.ok if not s.local_exit else 0 for s in self.recent)
        loss = 1 - ok / attempts if attempts else 1
        value = median(delays) + 600 * max(0.0, min(1.0, loss))

        downloads = self._fresh_downloads(now)
        if downloads:
            weights = {DOWNLOAD_SUCCESS: 0.0, DOWNLOAD_PARTIAL: 1.0,
                       DOWNLOAD_TIMEOUT: 1.25, DOWNLOAD_ERROR: 1.0,
                       DOWNLOAD_SCHEDULED: 1.0}
            bad = sum(weights.get(outcome, 1.0) for _, outcome, _ in downloads)
            value += 500 * bad / len(downloads)
            timeouts = sum(outcome == DOWNLOAD_TIMEOUT for _, outcome, _ in downloads)
            if timeouts >= 2:
                value += 25 * (timeouts - 1)
            speeds = self._fresh_speeds(now)
            if speeds:
                value += min(200, 200 / max(median(speeds), .25))
            else:
                value += 200
        return value

    def stats(self, now=None):
        now = self._clock(now)
        score = self.score(now)
        speeds = self._fresh_speeds(now)
        downloads = self._fresh_downloads(now)
        outcomes = {key: 0 for key in sorted(DOWNLOAD_OUTCOMES)}
        for _, outcome, _ in downloads:
            outcomes[outcome] = outcomes.get(outcome, 0) + 1
        success_times = [observed_at for observed_at, outcome, speed in self.downloads
                         if outcome == DOWNLOAD_SUCCESS and speed is not None]
        return {"ready": self.ready, "success_streak": self.up, "failure_streak": self.down,
                "score_ms": round(score, 1) if math.isfinite(score) else None,
                "body_probe_mbps": round(median(speeds), 2) if speeds else None,
                "body_probe_age_s": round(now - max(success_times), 1) if success_times else None,
                "samples_ok": sum(s.ok for s in self.recent),
                "samples_attempted": sum(s.attempted for s in self.recent),
                "download_outcomes": outcomes, "stale_rejected": self.stale_rejected}


class Selector:
    def __init__(self):
        self.links = {}
        self.current = None
        self.reason = "startup"
        self.last_switch = float("-inf")
        self.challenger = None
        self.wins = 0

    def _blocked_reason(self, now):
        if any(link.last_local_at is not None for link in self.links.values()):
            return "blocked:ru_exit"
        if any(link.geo_unknown(now) for link in self.links.values()):
            return "blocked:geo_unavailable"
        if any(link.down >= 2 for link in self.links.values()):
            return "blocked:all_links_unhealthy"
        return "blocked:no_eligible_exit"

    def update(self, results, now):
        now = float(now)
        for tag in self.links.keys() - results.keys():
            del self.links[tag]
        for tag, sample in results.items():
            self.links.setdefault(tag, Link()).observe(sample, now)
        ready = {t: l.score(now) for t, l in self.links.items()
                 if l.ready and l.foreign_confirmed(now)}
        best = min(ready, key=ready.get) if ready else BLACKHOLE

        if not ready and self.current is None and any(link.probing() for link in self.links.values()):
            self.reason = "startup"
            return None
        if self.current not in ready:
            if best == BLACKHOLE:
                reason = self._blocked_reason(now)
            elif self.current is None:
                reason = "select:initial"
            elif self.current == BLACKHOLE:
                reason = "switch:recovery"
            else:
                reason = "switch:failover"
            return self.switch(best, now, reason)
        if best == self.current or best == BLACKHOLE:
            self.challenger = None
            self.wins = 0
            self.reason = "stay"
            return self.current
        margin = max(SWITCH_MARGIN_ABS, SWITCH_MARGIN_REL * ready[self.current])
        if ready[best] <= ready[self.current] - margin:
            self.wins = self.wins + 1 if self.challenger == best else 1
            self.challenger = best
        else:
            self.challenger = None
            self.wins = 0
        if self.wins >= SWITCH_WINS and now - self.last_switch >= SWITCH_COOLDOWN:
            return self.switch(best, now, "switch:better_quality")
        self.reason = "challenger" if self.challenger == best and self.wins else "stay"
        return self.current

    def switch(self, target, now, reason="switch"):
        if self.current != target:
            self.current = target
            self.last_switch = now
        self.challenger = None
        self.wins = 0
        self.reason = reason
        return target


def curl(endpoint, url, timeout):
    port, password = endpoint
    cmd = ["curl", "--max-time", str(timeout), "--silent", "--show-error", "--noproxy", "",
           "--proxy", f"socks5h://127.0.0.1:{port}", "--config", "-"]
    if url != TARGETS[1]:
        cmd += ["-o", "/dev/null"]
    try:
        p = subprocess.run(cmd + ["-w", "\n%{http_code} %{time_starttransfer} %{time_total} %{size_download}", url],
                           text=True, input='proxy-user = "probe:' + password + '"\n',
                           capture_output=True, timeout=timeout + 1, check=False)
    except subprocess.TimeoutExpired:
        return HttpResponse(exit_code=124, timed_out=True)
    except OSError:
        return HttpResponse(exit_code=127)
    if p.returncode != 0:
        return HttpResponse(exit_code=p.returncode, body=p.stdout or "")
    body, _, values = p.stdout.rpartition("\n")
    try:
        code, ttfb, total, size = map(float, values.split())
    except ValueError:
        return HttpResponse(exit_code=65, body=body, timed_out=False)
    return HttpResponse(exit_code=0, code=int(code), ttfb=ttfb, total=total,
                        size=int(size), body=body)


def _download_outcome(response):
    if response.timed_out:
        return DOWNLOAD_TIMEOUT, None
    if response.exit_code != 0:
        return DOWNLOAD_ERROR, None
    if response.code == 200 and response.size == PROBE_BYTES and response.total > 0:
        return DOWNLOAD_SUCCESS, response.size * 8 / response.total / 1e6
    if response.code == 200 and 0 < response.size < PROBE_BYTES:
        return DOWNLOAD_PARTIAL, None
    return DOWNLOAD_ERROR, None


def measure(port, throughput, observed_at=None):
    observed_at = time.monotonic() if observed_at is None else float(observed_at)
    with ThreadPoolExecutor(max_workers=len(TARGETS)) as pool:
        probes = [pool.submit(curl, port, url, 5) for url in TARGETS]
        observed = [probe.result() for probe in probes]
    short, trace = observed
    short_ok = short.exit_code == 0 and short.code == 204
    location = re.search(r"^loc=([A-Z]{2})$", trace.body, re.M) if trace.exit_code == 0 else None
    location_code = location[1] if location else None
    trace_ok = trace.exit_code == 0 and trace.code == 200 and location_code is not None
    valid = []
    if short_ok:
        valid.append(short.ttfb)
    if trace_ok:
        valid.append(trace.ttfb)
    local_exit = bool(trace_ok and location_code == "RU")
    geo_ok = bool(trace_ok and location_code != "RU")

    outcome = DOWNLOAD_SKIPPED
    speed = None
    if throughput and valid and not local_exit:
        outcome, speed = _download_outcome(curl(port, THROUGHPUT, 5))
    return Sample(attempted=len(observed), ok=len(valid),
                  ttfb_ms=median(valid) * 1000 if valid else 0,
                  mbps=speed, local_exit=local_exit, download=outcome,
                  observed_at=observed_at, geo_ok=geo_ok, epoch=PROCESS_EPOCH)


def read_links(path):
    doc = json.loads(path.read_text())
    balancer = next((x for x in doc["routing"]["balancers"] if x.get("tag") == BALANCER), None)
    if not balancer or balancer.get("fallbackTag") != BLACKHOLE:
        raise ValueError("Auto fail-closed configuration was not found")
    if not any(o.get("tag") == BLACKHOLE and o.get("protocol") == "blackhole" for o in doc["outbounds"]):
        raise ValueError("Auto blackhole outbound was not found")
    links = [o for o in doc["outbounds"] if TAG.fullmatch(o.get("tag", "")) and o.get("protocol") in {"vless", "shadowsocks"}
             and any(o["tag"].startswith(p) for p in balancer["selector"])]
    if not links:
        raise ValueError("No matching Auto link outbounds")
    return links


def listen_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def probe_document(links):
    ports = {}
    for link in links:
        port = listen_port()
        while any(p == port for p, _ in ports.values()):
            port = listen_port()
        ports[link["tag"]] = (port, secrets.token_hex(16))
    doc = {"log": {"loglevel": "none"}, "inbounds": [],
           "outbounds": [{"tag": BLACKHOLE, "protocol": "blackhole"}] + links, "routing": {"rules": []}}
    for tag, (port, password) in ports.items():
        doc["inbounds"].append({"tag": tag, "protocol": "socks", "listen": "127.0.0.1", "port": port,
                                "settings": {"auth": "password", "accounts": [{"user": "probe", "pass": password}]}})
        doc["routing"]["rules"].append({"type": "field", "inboundTag": [tag], "outboundTag": tag})
    return ports, doc


def set_override(binary, api, target):
    arg = ["-r"] if target is None else [target]
    try:
        p = subprocess.run([binary, "api", "bo", f"--server={api}", "-b", BALANCER] + arg,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
    except (OSError, subprocess.SubprocessError):
        return False
    return p.returncode == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--xray", default="/usr/local/bin/xray")
    parser.add_argument("--config", type=Path, default=Path("/usr/local/etc/xray/config.json"))
    parser.add_argument("--api", default="127.0.0.1:8080")
    parser.add_argument("--interval", type=float, default=10)
    parser.add_argument("--shadow", action="store_true")
    parser.add_argument("--clear", action="store_true")
    parser.add_argument("--cycles", type=int)
    args = parser.parse_args()
    if args.interval < 1:
        parser.error("interval must be at least one second")
    if args.clear:
        return 0 if set_override(args.xray, args.api, None) else 1
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    prober = None
    selector = Selector()
    throughput_policy = ThroughputPolicy()
    revision = None
    ports = {}
    try:
        with tempfile.TemporaryDirectory(prefix=COMPONENT + "-") as directory:
            config = Path(directory) / "probe.json"
            cycle = 0
            while args.cycles is None or cycle < args.cycles:
                start = time.monotonic()
                links = read_links(args.config)
                fingerprint = hashlib.sha256(json.dumps(links, sort_keys=True).encode()).digest()
                if fingerprint != revision or prober is None or prober.poll() is not None:
                    if prober is not None and prober.poll() is None:
                        prober.terminate()
                        prober.wait(timeout=5)
                    ports, doc = probe_document(links)
                    config.write_text(json.dumps(doc))
                    prober = subprocess.Popen([args.xray, "run", "-c", str(config)],
                                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    selector = Selector()
                    revision = fingerprint
                    time.sleep(.35)
                if prober.poll() is not None:
                    raise RuntimeError("Probe runtime did not start")
                observed_at = time.monotonic()
                due = {tag: throughput_policy.due(tag, observed_at) for tag in ports}
                with ThreadPoolExecutor(max_workers=len(ports)) as pool:
                    jobs = {t: pool.submit(measure, p, due[t], observed_at) for t, p in ports.items()}
                    samples = {t: f.result() for t, f in jobs.items()}
                target = selector.update(samples, time.monotonic())
                applied = args.shadow or set_override(args.xray, args.api, target)
                print(json.dumps({"selected": target, "shadow": args.shadow, "applied": applied,
                                  "reason": selector.reason,
                                  "links": {t: l.stats() for t, l in selector.links.items()},
                                  "throughput_budget": {t: throughput_policy.stats(t, observed_at) for t in ports}},
                                 ensure_ascii=False), flush=True)
                if not applied:
                    raise RuntimeError("Xray routing API did not accept the override")
                cycle += 1
                if args.cycles is None or cycle < args.cycles:
                    time.sleep(max(0, args.interval - (time.monotonic() - start)))
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        print(COMPONENT + ": " + type(error).__name__, file=sys.stderr)
        return 1
    finally:
        if prober is not None and prober.poll() is None:
            prober.terminate()
            prober.wait(timeout=5)
        if not args.shadow:
            try:
                set_override(args.xray, args.api, None)
            except (OSError, subprocess.SubprocessError):
                pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
