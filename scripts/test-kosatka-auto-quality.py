import importlib.util
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("quality", Path(__file__).with_name("kosatka-auto-quality.py"))
quality = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quality)
A, B = "cascade-link-out-0", "cascade-link-out-1"


# Frozen copy of the scoring that was deployed before this change. It is used
# only to compare decisions on identical synthetic observations.
@dataclass
class LegacySample:
    attempted: int
    ok: int
    ttfb_ms: float = 0.0
    mbps: float | None = None
    local_exit: bool = False


@dataclass
class LegacyLink:
    recent: deque = field(default_factory=lambda: deque(maxlen=8))
    throughput: deque = field(default_factory=lambda: deque(maxlen=3))
    up: int = 0
    down: int = 0
    ready: bool = False

    def observe(self, sample):
        self.recent.append(sample)
        if sample.mbps is not None:
            self.throughput.append(sample.mbps)
        if sample.ok and not sample.local_exit:
            self.up += 1
            self.down = 0
            if self.up >= 2:
                self.ready = True
        else:
            self.up = 0
            self.down += 1
            if self.down >= 2 or sample.local_exit:
                self.ready = False

    def score(self):
        delays = [s.ttfb_ms for s in self.recent if s.ok and not s.local_exit]
        if not delays:
            return float("inf")
        attempts = sum(s.attempted for s in self.recent)
        loss = 1 - sum(s.ok if not s.local_exit else 0 for s in self.recent) / attempts
        speed_penalty = 0 if not self.throughput else min(200, 200 / max(quality.median(self.throughput), .25))
        return quality.median(delays) + 600 * loss + speed_penalty


class LegacySelector:
    def __init__(self):
        self.links = {}
        self.current = None
        self.last_switch = float("-inf")
        self.challenger = None
        self.wins = 0

    def update(self, results, now):
        for tag in self.links.keys() - results.keys():
            del self.links[tag]
        for tag, sample in results.items():
            self.links.setdefault(tag, LegacyLink()).observe(sample)
        ready = {t: l.score() for t, l in self.links.items() if l.ready}
        best = min(ready, key=ready.get) if ready else quality.BLACKHOLE
        if self.current is None and not ready and any(link.down < 2 for link in self.links.values()):
            return None
        if self.current not in ready:
            return self.switch(best, now)
        if best == self.current or ready[best] + 30 >= ready[self.current] * .8:
            self.challenger = None
            self.wins = 0
            return self.current
        self.wins = self.wins + 1 if self.challenger == best else 1
        self.challenger = best
        if self.wins >= 3 and now - self.last_switch >= 90:
            return self.switch(best, now)
        return self.current

    def switch(self, target, now):
        if self.current != target:
            self.current = target
            self.last_switch = now
        self.challenger = None
        self.wins = 0
        return target


class AutoQualityTest(unittest.TestCase):
    def setUp(self):
        self.selector = quality.Selector()
        self.fast = quality.Sample(2, 2, 70, 20)
        self.slow = quality.Sample(2, 2, 210, 4)
        self.dead = quality.Sample(2, 0)

    def sample(self, ok=2, ttfb=100, mbps=None, download=quality.DOWNLOAD_SKIPPED,
               geo_ok=True, local_exit=False, attempted=2):
        return quality.Sample(attempted, ok, ttfb, mbps, local_exit, download,
                              geo_ok=geo_ok)

    def test_quarantine_failover_and_all_failed(self):
        s = self.selector
        self.assertIsNone(s.update({A: self.fast, B: self.slow}, 0))
        self.assertEqual(s.update({A: self.fast, B: self.slow}, 12), A)
        self.assertEqual(s.update({A: self.dead, B: self.slow}, 24), A)
        self.assertEqual(s.update({A: self.dead, B: self.slow}, 36), B)
        self.assertEqual(s.update({A: self.dead, B: self.dead}, 48), B)
        self.assertEqual(s.update({A: self.dead, B: self.dead}, 60), quality.BLACKHOLE)
        self.assertEqual(s.update({A: self.fast, B: self.dead}, 72), quality.BLACKHOLE)
        self.assertEqual(s.update({A: self.fast, B: self.dead}, 84), A)

    def test_routing_cooldown_and_sustained_improvement(self):
        s = self.selector
        self.assertIsNone(s.update({A: self.fast, B: self.dead}, 0))
        self.assertEqual(s.update({A: self.fast, B: self.dead}, 12), A)
        for t in (24, 36, 48, 60, 72, 84, 96, 108):
            self.assertEqual(s.update({A: self.slow, B: self.fast}, t), A)
        self.assertEqual(s.update({A: self.slow, B: self.fast}, 120), B)

    def test_russian_trace_is_immediate_exclusion(self):
        s = self.selector
        s.update({A: self.fast, B: self.slow}, 0)
        s.update({A: self.fast, B: self.slow}, 12)
        self.assertEqual(s.update({A: quality.Sample(2, 2, 50, 100, True), B: self.slow}, 13), B)

    def test_available_link_survives_single_target_outage(self):
        s = self.selector
        partial = quality.Sample(2, 1, 80)
        self.assertIsNone(s.update({A: partial}, 0))
        self.assertEqual(s.update({A: partial}, 12), A)
        self.assertEqual(s.update({A: partial}, 24), A)
        self.assertGreater(s.links[A].score(), 300)

    def test_failed_downloads_do_not_beat_healthy_downloads_and_old_logic_differs(self):
        # Same short checks (two valid answers, 100 ms) on both links. Every
        # eighth cycle is scheduled for a 64 KiB body probe: A always fails,
        # B transfers 20 Mbit/s.
        new_selector = quality.Selector()
        old_selector = LegacySelector()
        for cycle in range(25):
            now = cycle * 10
            scheduled = cycle % 8 == 0
            observed_a = self.sample(download=quality.DOWNLOAD_TIMEOUT if scheduled else quality.DOWNLOAD_SKIPPED)
            observed_b = self.sample(mbps=20 if scheduled else None,
                                     download=quality.DOWNLOAD_SUCCESS if scheduled else quality.DOWNLOAD_SKIPPED)
            new_selector.update({A: observed_a, B: observed_b}, now)
            old_selector.update({A: LegacySample(2, 2, 100, None),
                                 B: LegacySample(2, 2, 100, 20 if scheduled else None)}, now)
        self.assertEqual(old_selector.current, A)
        self.assertEqual(new_selector.current, B)
        self.assertNotEqual(new_selector.links[A].stats(240)["download_outcomes"][quality.DOWNLOAD_TIMEOUT], 0)

    def test_switches_away_after_initial_healthy_selection_when_downloads_degrade(self):
        s = self.selector
        # Both start with a good transfer; A is initially chosen by TTFB.
        s.update({A: self.sample(ttfb=50, mbps=30, download=quality.DOWNLOAD_SUCCESS),
                  B: self.sample(ttfb=80, mbps=30, download=quality.DOWNLOAD_SUCCESS)}, 0)
        self.assertEqual(s.update({A: self.sample(ttfb=50, mbps=30, download=quality.DOWNLOAD_SUCCESS),
                                   B: self.sample(ttfb=80, mbps=30, download=quality.DOWNLOAD_SUCCESS)}, 10), A)
        # A now fails every scheduled body probe after t=10; B succeeds. The
        # switch requires sustained advantage plus the 90 s cooldown.
        chosen = A
        for cycle in range(2, 20):
            now = cycle * 10
            scheduled = now % 80 == 0
            chosen = s.update({
                A: self.sample(ttfb=50, download=quality.DOWNLOAD_TIMEOUT if scheduled else quality.DOWNLOAD_SKIPPED),
                B: self.sample(ttfb=80, mbps=20 if scheduled else None,
                               download=quality.DOWNLOAD_SUCCESS if scheduled else quality.DOWNLOAD_SKIPPED),
            }, now)
        self.assertEqual(chosen, B)
        self.assertGreater(s.links[A].score(190), s.links[B].score(190) + 100)

    def test_stale_speed_expires_after_50_cycles_without_new_data(self):
        link = quality.Link()
        link.observe(self.sample(mbps=20, download=quality.DOWNLOAD_SUCCESS), 0)
        self.assertAlmostEqual(link.stats(0)["body_probe_mbps"], 20)
        for cycle in range(1, 51):
            link.observe(self.sample(download=quality.DOWNLOAD_SKIPPED), cycle * 10)
        self.assertIsNone(link.stats(500)["body_probe_mbps"])
        self.assertIsNone(link._fresh_speeds(500) or None)
        self.assertEqual(link.downloads[0][1], quality.DOWNLOAD_SUCCESS)
        self.assertLess(link.score(500), 101)  # no stale speed penalty, only TTFB

    def test_old_monotonic_timestamp_and_foreign_epoch_are_rejected(self):
        s = self.selector
        old_timestamp = quality.Sample(2, 2, 50, 20, download=quality.DOWNLOAD_SUCCESS,
                                       observed_at=5, geo_ok=True, epoch=quality.PROCESS_EPOCH)
        foreign_epoch = quality.Sample(2, 2, 50, 20, download=quality.DOWNLOAD_SUCCESS,
                                       geo_ok=True, epoch="previous-process")
        self.assertIsNone(s.update({A: old_timestamp}, 500))
        self.assertEqual(s.update({A: old_timestamp}, 510), quality.BLACKHOLE)
        self.assertEqual(s.links[A].stale_rejected, 2)
        s2 = self.selector = quality.Selector()
        s2.update({A: foreign_epoch}, 0)
        self.assertEqual(s2.update({A: foreign_epoch}, 10), quality.BLACKHOLE)
        self.assertEqual(s2.links[A].stale_rejected, 2)

    def test_geo_outage_is_not_ru_and_fails_closed_after_grace(self):
        s = self.selector
        healthy = self.sample(ttfb=100, mbps=20, download=quality.DOWNLOAD_SUCCESS)
        self.assertIsNone(s.update({A: healthy, B: healthy}, 0))
        self.assertEqual(s.update({A: healthy, B: healthy}, 10), A)
        unknown = self.sample(ok=1, ttfb=100, download=quality.DOWNLOAD_SKIPPED, geo_ok=False)
        # 204 still answers, but geolocation is unavailable. Brief outage keeps
        # an already confirmed route instead of flapping.
        for now in (20, 30, 40, 50, 60):
            self.assertEqual(s.update({A: unknown, B: unknown}, now), A)
        self.assertEqual(s.links[A].stats(60)["ready"], True)
        # After the confirmation TTL no exit is proven: fail closed, not RU.
        self.assertEqual(s.update({A: unknown, B: unknown}, 110), quality.BLACKHOLE)
        self.assertEqual(s.reason, "blocked:geo_unavailable")
        self.assertEqual(s.update({A: unknown, B: unknown}, 120), quality.BLACKHOLE)
        self.assertNotEqual(s.current, A)
        # Recovery requires two fresh confirmations and admission again.
        self.assertEqual(s.update({A: healthy, B: healthy}, 130), quality.BLACKHOLE)
        self.assertEqual(s.update({A: healthy, B: healthy}, 140), A)
        self.assertEqual(s.current, A)

    def test_false_204_alone_is_not_admitted(self):
        s = self.selector
        only_204 = self.sample(ok=1, ttfb=50, download=quality.DOWNLOAD_SKIPPED, geo_ok=False)
        self.assertIsNone(s.update({A: only_204}, 0))
        self.assertEqual(s.update({A: only_204}, 10), quality.BLACKHOLE)
        self.assertEqual(s.reason, "blocked:geo_unavailable")
        self.assertEqual(s.update({A: only_204}, 20), quality.BLACKHOLE)

    def test_confirmed_ru_exit_is_hard_policy_failure(self):
        s = self.selector
        fast = self.sample(ttfb=30, mbps=50, download=quality.DOWNLOAD_SUCCESS)
        slow = self.sample(ttfb=200, mbps=5, download=quality.DOWNLOAD_SUCCESS)
        s.update({A: fast, B: slow}, 0)
        self.assertEqual(s.update({A: fast, B: slow}, 10), A)
        ru = self.sample(ttfb=20, mbps=100, download=quality.DOWNLOAD_SUCCESS, local_exit=True, geo_ok=False)
        self.assertEqual(s.update({A: ru, B: slow}, 20), B)
        self.assertEqual(s.update({A: ru, B: ru}, 30), quality.BLACKHOLE)
        self.assertEqual(s.reason, "blocked:ru_exit")
        foreign = self.sample(ttfb=100, mbps=20, download=quality.DOWNLOAD_SUCCESS)
        self.assertEqual(s.update({A: ru, B: foreign}, 40), quality.BLACKHOLE)
        self.assertEqual(s.update({A: ru, B: foreign}, 50), B)

    def test_hysteresis_brief_noise_and_single_probe_failure(self):
        s = self.selector
        equal = lambda ttfb: self.sample(ttfb=ttfb, mbps=20, download=quality.DOWNLOAD_SUCCESS)
        s.update({A: equal(100), B: equal(100)}, 0)
        self.assertEqual(s.update({A: equal(100), B: equal(100)}, 10), A)
        # 20 ms advantage is below the 30 ms/15% margin: no switch.
        for now in range(20, 120, 10):
            self.assertEqual(s.update({A: equal(100), B: equal(80)}, now), A)
        # Sustained large advantage switches only after margin, wins and cooldown.
        s = quality.Selector()
        s.update({A: equal(200), B: equal(200)}, 0)
        self.assertEqual(s.update({A: equal(200), B: equal(200)}, 10), A)
        for now in range(20, 100, 10):
            self.assertEqual(s.update({A: equal(200), B: equal(50)}, now), A)
        self.assertEqual(s.update({A: equal(200), B: equal(50)}, 100), B)

    def test_single_noise_survives_two_failures_fail_over(self):
        s = self.selector
        good = self.sample(ttfb=100, mbps=20, download=quality.DOWNLOAD_SUCCESS)
        s.update({A: good, B: good}, 0)
        self.assertEqual(s.update({A: good, B: good}, 10), A)
        # One failed sample on the current route is brief noise.
        noisy = self.sample(ok=1, ttfb=100, download=quality.DOWNLOAD_TIMEOUT, geo_ok=True)
        self.assertEqual(s.update({A: noisy, B: good}, 20), A)
        self.assertEqual(s.update({A: self.dead, B: good}, 30), A)
        self.assertEqual(s.update({A: self.dead, B: good}, 40), B)

    def test_missing_tag_removed_and_route_recovers(self):
        s = self.selector
        good = self.sample(ttfb=80, mbps=20, download=quality.DOWNLOAD_SUCCESS)
        s.update({A: good, B: good}, 0)
        self.assertEqual(s.update({A: good, B: good}, 10), A)
        # Tag disappears from config/probe results.
        self.assertEqual(s.update({B: good}, 20), B)
        self.assertNotIn(A, s.links)
        self.assertEqual(s.update({}, 30), quality.BLACKHOLE)
        self.assertEqual(s.update({}, 40), quality.BLACKHOLE)
        # A returning tag needs two successful probes before admission.
        self.assertEqual(s.update({A: good}, 50), quality.BLACKHOLE)
        self.assertEqual(s.update({A: good}, 60), A)

    def test_api_unavailable_is_reported_as_failure(self):
        self.assertFalse(quality.set_override("/nonexistent/xray-binary", "127.0.0.1:1", A))
        self.assertFalse(quality.set_override("/bin/false", "127.0.0.1:1", A))

    def test_download_outcomes_and_partial_bytes(self):
        def response(**kw):
            return quality.HttpResponse(**kw)
        self.assertEqual(quality._download_outcome(response(exit_code=124, timed_out=True)), (quality.DOWNLOAD_TIMEOUT, None))
        self.assertEqual(quality._download_outcome(response(exit_code=7))[0], quality.DOWNLOAD_ERROR)
        self.assertEqual(quality._download_outcome(response(exit_code=0, code=200, total=1, size=32768))[0], quality.DOWNLOAD_PARTIAL)
        self.assertEqual(quality._download_outcome(response(exit_code=0, code=200, total=1, size=0))[0], quality.DOWNLOAD_ERROR)
        self.assertEqual(quality._download_outcome(response(exit_code=0, code=502, total=1, size=65536))[0], quality.DOWNLOAD_ERROR)
        outcome, speed = quality._download_outcome(response(exit_code=0, code=200, total=0.02, size=65536))
        self.assertEqual(outcome, quality.DOWNLOAD_SUCCESS)
        self.assertAlmostEqual(speed, 26.2144, places=2)

    def test_throughput_policy_bounds_daily_traffic(self):
        policy = quality.ThroughputPolicy()
        due_at = [t for t in range(0, 86400, 1) if policy.due(A, t)]
        self.assertEqual(len(due_at), 1080)
        self.assertEqual(due_at[:3], [0, 80, 160])
        self.assertLessEqual(len(due_at) * quality.PROBE_BYTES, quality.DAILY_PROBE_BYTES_PER_LINK)
        self.assertEqual(len(due_at) * quality.PROBE_BYTES, 70778880)
        limited = quality.ThroughputPolicy(interval=1, daily_bytes=4 * quality.PROBE_BYTES)
        self.assertEqual([limited.due(A, t) for t in range(5)], [True, True, True, True, False])
        self.assertTrue(limited.due(A, 86400))

    def test_repeated_timeouts_cost_more_than_single_target_noise(self):
        one_timeout = quality.Link()
        one_timeout.observe(self.sample(ttfb=100, download=quality.DOWNLOAD_TIMEOUT), 0)
        repeated = quality.Link()
        repeated.observe(self.sample(ttfb=100, download=quality.DOWNLOAD_TIMEOUT), 0)
        repeated.observe(self.sample(ttfb=100, download=quality.DOWNLOAD_TIMEOUT), 10)
        clean = quality.Link()
        clean.observe(self.sample(ttfb=100, download=quality.DOWNLOAD_SUCCESS, mbps=20), 0)
        self.assertGreater(repeated.score(10), one_timeout.score(0))
        self.assertGreater(one_timeout.score(0), clean.score(0))


if __name__ == "__main__":
    unittest.main()
