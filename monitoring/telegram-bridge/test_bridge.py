import importlib.util
import json
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

spec = importlib.util.spec_from_file_location("bridge", Path(__file__).with_name("bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

NOW = datetime(2026, 12, 23, 22, 0, tzinfo=timezone.utc)


def _reset(tmpdir):
    bridge.STATE_DIR = Path(tmpdir)
    bridge.STATE_FILE = bridge.STATE_DIR / "state.json"
    bridge._seen.clear()
    bridge.sent = []
    bridge.send_rich = lambda html, buttons, text, silent=False: bridge.sent.append({"html": html, "buttons": buttons, "text": text, "silent": silent}) or True


def _alert(name, labels, ann=None, status="firing", starts=None, ends=None, fp=None):
    return {
        "status": status,
        "labels": {"alertname": name, **labels},
        "annotations": ann or {},
        "startsAt": starts or (NOW - timedelta(minutes=15)).isoformat().replace("+00:00", "Z"),
        "endsAt": ends or ("0001-01-01T00:00:00Z" if status == "firing" else NOW.isoformat().replace("+00:00", "Z")),
        "fingerprint": fp or f"fp-{name}-{labels.get('host', labels.get('label', ''))}",
    }


def test_plural_duration():
    assert bridge.fmt_duration_ru(1) == "1 секунда"
    assert bridge.fmt_duration_ru(2) == "2 секунды"
    assert bridge.fmt_duration_ru(5) == "5 секунд"
    assert bridge.fmt_duration_ru(60) == "1 минута"
    assert bridge.fmt_duration_ru(120) == "2 минуты"
    assert bridge.fmt_duration_ru(300) == "5 минут"
    assert bridge.fmt_duration_ru(3600) == "1 час"
    assert bridge.fmt_duration_ru(7200) == "2 часа"
    assert bridge.fmt_duration_ru(5 * 3600) == "5 часов"
    assert bridge.fmt_duration_ru(86400) == "1 день"
    assert bridge.fmt_duration_ru(2 * 86400 + 3600) == "2 дня 01 ч"


def test_speed_alert_shows_profiles_and_probe_source_not_bot_as_target():
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        alerts = [
            _alert("VpnSpeedDegraded", {"host": "bot", "severity": "warning", "scope": "profile", "label": "🇨🇿 Prague · Reality", "profile": "17-prague-reality"}),
            _alert("VpnSpeedDegraded", {"host": "bot", "severity": "warning", "scope": "profile", "label": "🇩🇪 Frankfurt · HY2", "profile": "02-frankfurt-hy2"}, fp="fp2"),
        ]
        sent = bridge.process_payload({"status": "firing", "groupKey": "g-speed", "alerts": alerts}, NOW)
        assert len(sent) == 1
        html = sent[0]["html"]
        assert "Затронуто" in html and "Prague · Reality" in html and "Frankfurt · HY2" in html
        assert "Проверка: серверные пробы с Bot" in html
        assert "Сервер: Bot" not in html
        assert "<h1>" not in html and "<h2>" not in html
        assert '<tg-button-row><tg-button type="url"' in html
        assert html.endswith("<footer>KOSATKA VPN</footer>")


def test_resolved_suppressed_when_firing_not_delivered_and_sent_once_after_delivery():
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        a = _alert("VpnProfileUnavailable", {"host": "bot", "severity": "warning", "scope": "profile", "label": "🇹🇷 Istanbul · XHTTP", "profile": "12-istanbul-xhttp"})
        # no firing delivered -> suppression
        sent = bridge.process_payload({"status": "resolved", "groupKey": "g-x", "alerts": [dict(a, status="resolved")]}, NOW)
        assert sent == [] and bridge.sent == []
        sent = bridge.process_payload({"status": "firing", "groupKey": "g-x", "alerts": [a]}, NOW)
        assert len(sent) == 1
        sent = bridge.process_payload({"status": "resolved", "groupKey": "g-x", "alerts": [dict(a, status="resolved")]}, NOW + timedelta(minutes=20))
        assert len(sent) == 1
        html = sent[0]["html"]
        assert "Проблема устранена" in html and "Istanbul · XHTTP" in html and "норма" in html and "штатном режиме" in html
        # repeat resolved suppressed
        sent2 = bridge.process_payload({"status": "resolved", "groupKey": "g-x", "alerts": [dict(a, status="resolved")]}, NOW + timedelta(minutes=21))
        assert sent2 == []
        assert len(bridge.sent) == 2


def test_dedup_repeated_firing_and_repeat_after_ttl():
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        a = _alert("HighCpuSteal", {"host": "prague", "severity": "warning", "scope": "host"}, {"current": "76.6%", "threshold": "20%"})
        sent = bridge.process_payload({"status": "firing", "groupKey": "g-cpu", "alerts": [a]}, NOW)
        assert len(sent) == 1
        sent2 = bridge.process_payload({"status": "firing", "groupKey": "g-cpu", "alerts": [a]}, NOW + timedelta(seconds=5))
        assert sent2 == []
        # another alert/group is not deduped
        b = _alert("VpnEndpointProbeFailed", {"host": "riga", "severity": "warning", "scope": "relay", "probe": "relay-riga-nl-reality"}, {"current": "0", "threshold": "1"})
        assert len(bridge.process_payload({"status": "firing", "groupKey": "g-relay", "alerts": [b]}, NOW)) == 1


def test_mass_failure_enriches_affected_profiles_from_prometheus():
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        old = bridge.prom_query
        bridge.prom_query = lambda expr: [({"label": "🇩🇪 Frankfurt · HY2", "profile": "02-frankfurt-hy2"}, 0.0), ({"label": "🇹🇷 Istanbul · XHTTP", "profile": "12-istanbul-xhttp"}, 0.0)]
        try:
            a = _alert("VpnProfileMassFailure", {"host": "bot", "severity": "critical", "scope": "profile"}, {"current": "3", "threshold": "3"})
            cards = bridge.build_rich_messages({"status": "firing", "alerts": [a]}, NOW)
            assert len(cards) == 1
            html = cards[0]["html"]
            assert "Критический инцидент" in html
            assert "Frankfurt · HY2" in html and "Istanbul · XHTTP" in html
            assert "Проверка: серверные пробы с Bot" in html
        finally:
            bridge.prom_query = old


def test_info_events_are_queued_for_daily_digest():
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        a = _alert("HighCpuSteal", {"host": "prague", "severity": "info", "scope": "host"}, {"problem": "плановое событие"})
        sent = bridge.process_payload({"status": "firing", "groupKey": "g-info", "alerts": [a]}, NOW)
        assert sent == []
        assert not bridge.flush_info_digest(force=False, now=datetime(2026, 12, 23, 1, 0, tzinfo=timezone.utc))
        assert bridge.flush_info_digest(force=False, now=datetime(2026, 12, 23, 2, 0, tzinfo=timezone.utc))
        assert len(bridge.sent) == 1 and "Информационная сводка" in bridge.sent[0]["html"]
        assert bridge.sent[0]["silent"] is True


def test_daily_summary_at_0900_nsk_once_and_not_before(monkeypatch):
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        calls = []

        def fake_prom(expr, strict=False):
            calls.append(expr)
            if 'up{job=~"node|node_remote"}' in expr and 'sum' in expr:
                return [({}, 8.0)]
            if 'count(up{job=~"node|node_remote"})' in expr:
                return [({}, 8.0)]
            if 'kosatka_vpn_probe_success' in expr and 'sum' in expr:
                return [({}, 19.0)]
            if 'count(kosatka_vpn_probe_success)' in expr:
                return [({}, 19.0)]
            if 'exit_match' in expr and 'sum' in expr:
                return [({}, 19.0)]
            if 'count(kosatka_vpn_probe_exit_match)' in expr:
                return [({}, 19.0)]
            if 'kosatka_traffic_bytes' in expr:
                if 'window="week"' in expr or 'window="30d"' in expr:
                    return []
                return [({}, 123_000_000_000.0)]
            if 'ALERTS' in expr and 'severity="critical"' in expr:
                return [({}, 0.0)]
            if 'ALERTS' in expr:
                return [({}, 2.0)]
            if 'topk' in expr:
                return [({'user': 'alice'}, 5_000_000_000.0)]
            return []

        old = bridge.prom_query
        bridge.prom_query = fake_prom
        try:
            # 08:59 Nsk = 01:59 UTC
            assert not bridge.flush_daily_summary(now=datetime(2026, 12, 23, 1, 59, tzinfo=timezone.utc))
            # 09:00 Nsk = 02:00 UTC
            assert bridge.flush_daily_summary(now=datetime(2026, 12, 23, 2, 0, tzinfo=timezone.utc))
            assert len(bridge.sent) == 1
            html = bridge.sent[0]["html"]
            assert "Ежедневная сводка KOSATKA" in html and "8/8" in html and "19/19" in html
            assert "alice" in html and "Трафик сегодня / месяц / год" in html and "Инциденты" in html
            assert bridge.sent[0]["silent"] is True
            # repeat on the same day is suppressed
            assert not bridge.flush_daily_summary(now=datetime(2026, 12, 23, 2, 1, tzinfo=timezone.utc))
            assert len(bridge.sent) == 1
        finally:
            bridge.prom_query = old


def test_daily_summary_reports_monitoring_unavailable_not_green(monkeypatch):
    with tempfile.TemporaryDirectory() as td:
        _reset(td)

        def failing(expr, strict=False):
            raise RuntimeError("connection refused")

        old = bridge.prom_query
        bridge.prom_query = failing
        try:
            assert bridge.flush_daily_summary(now=datetime(2026, 12, 23, 2, 0, tzinfo=timezone.utc))
            assert len(bridge.sent) == 1
            assert "Мониторинг недоступен" in bridge.sent[0]["html"]
            assert "8/8" not in bridge.sent[0]["html"]
        finally:
            bridge.prom_query = old


def test_notify_structured_card_immediate_info_and_dedup():
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        event = {
            "source": "panel",
            "key": "panel-health-check",
            "severity": "warning",
            "title": "Панель управления недоступна",
            "component": "panel",
            "current": "HTTP 503",
            "threshold": "HTTP 200",
            "impact": "администраторы не могут открыть панель",
            "started_at": NOW.isoformat(),
        }
        payload = bridge.build_notify_payload(event, NOW)
        sent = bridge.process_payload(payload, NOW + timedelta(minutes=1), immediate_info=True)
        assert len(sent) == 1
        html = sent[0]["html"]
        assert "Панель управления недоступна" in html
        assert "Уровень" in html and "Предупреждение" in html
        assert "HTTP 503" in html and "HTTP 200" in html
        assert "администраторы не могут открыть панель" in html
        assert "Открыть график" in html
        # duplicate firing is suppressed through the shared state
        assert bridge.process_payload(payload, NOW + timedelta(minutes=2), immediate_info=True) == []
        # info events with immediate_info are sent immediately too
        info = bridge.build_notify_payload({**event, "key": "panel-info", "severity": "info", "title": "Обновление панели"}, NOW)
        sent_info = bridge.process_payload(info, NOW + timedelta(minutes=3), immediate_info=True)
        assert len(sent_info) == 1 and "Обновление панели" in sent_info[0]["html"]


def test_notify_recovery_card_and_repeat_suppressed():
    with tempfile.TemporaryDirectory() as td:
        _reset(td)
        base = {
            "source": "bot",
            "key": "vpn-mesh",
            "severity": "critical",
            "title": "VPN-авторизация недоступна",
            "component": "VPN",
            "current": "ошибка авторизации",
            "threshold": "1 успешный запрос",
            "impact": "новые подключения не проходят",
            "started_at": NOW.isoformat(),
        }
        firing = bridge.build_notify_payload(base, NOW)
        assert len(bridge.process_payload(firing, NOW, immediate_info=True)) == 1
        resolved = bridge.build_notify_payload(
            {**base, "status": "resolved", "ended_at": (NOW + timedelta(minutes=12)).isoformat()},
            NOW + timedelta(minutes=12),
        )
        sent = bridge.process_payload(resolved, NOW + timedelta(minutes=12), immediate_info=True)
        assert len(sent) == 1
        html = sent[0]["html"]
        assert "Проблема устранена" in html and "VPN-авторизация недоступна" in html
        assert "Текущее состояние" in html and "норма" in html
        assert "12 минут" in html
        assert bridge.process_payload(resolved, NOW + timedelta(minutes=13), immediate_info=True) == []
        assert len(bridge.sent) == 2
