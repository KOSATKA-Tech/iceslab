#!/usr/bin/env python3
"""Alertmanager -> Telegram Rich Messages bridge for KOSATKA Harbor Glass.

Renders Alertmanager webhook payloads as Bot API 10.3 Rich HTML with embedded
rounded buttons, separates critical / warning / recovery styling, merges
related profile incidents, enriches profile alerts from Prometheus, suppresses
recovery messages for incidents that were never delivered, and keeps a daily
digest queue for informational events.
"""
from __future__ import annotations

import hashlib
import html
import json
import os
import socket
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN", "")
CHAT_ID = os.environ.get("TELEGRAM_CHAT_ID", "")
LISTEN_ADDRS = [item.strip() for item in os.environ.get("LISTEN_ADDR", "127.0.0.1:9099").split(",") if item.strip()]
DEDUP_TTL = float(os.environ.get("DEDUP_TTL_SECONDS", "60"))
GRAFANA_URL = os.environ.get("GRAFANA_BASE_URL", "https://panel.kosatka.tech/api/monitoring/grafana").rstrip("/")
PROMETHEUS_URL = os.environ.get("PROMETHEUS_URL", "http://127.0.0.1:9090").rstrip("/")
STATE_DIR = Path(os.environ.get("STATE_DIR", "/app/state"))
STATE_FILE = STATE_DIR / "bridge_state.json"
INFO_DIGEST_HOUR = int(os.environ.get("INFO_DIGEST_HOUR", "9"))
TELEGRAM_PROXY_URL = os.environ.get("TELEGRAM_PROXY_URL", "").strip()


def _telegram_urlopen(req, timeout: float):
    """Open a Telegram API request, optionally via the local private proxy.

    Only Telegram requests use this opener; Prometheus/Grafana calls keep
    direct network access.
    """
    if TELEGRAM_PROXY_URL:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": TELEGRAM_PROXY_URL, "https": TELEGRAM_PROXY_URL})
        )
        return opener.open(req, timeout=timeout)
    return urllib.request.urlopen(req, timeout=timeout)

# Novosibirsk is UTC+7 with no DST since 2016.
TZ = timezone(timedelta(hours=7))

HOST_LABELS = {
    "frankfurt": "🇩🇪 Frankfurt",
    "netherlands": "🇳🇱 Netherlands",
    "istanbul": "🇹🇷 Istanbul",
    "riga": "🇱🇻 Riga",
    "riga2": "🇱🇻 Riga-2",
    "novosibirsk": "🇷🇺 Novosibirsk",
    "moscow": "🇷🇺 Moscow",
    "panel": "🖥️ Panel",
    "bot": "🤖 Bot",
    "local": "🧪 Local",
    "sub": "🌐 Subscription",
}

SEVERITY_LABEL = {
    "critical": "Критический инцидент",
    "warning": "Предупреждение",
    "info": "Информация",
}

ALERT_META = {
    "NodeExporterDown": {
        "problem": "недоступен сбор метрик узла",
        "impact": "мониторинг метрик узла недоступен; сам VPN-узел может работать — проверьте blackbox-пробы и сервисы",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "VpnServiceDown": {
        "problem": "остановлен VPN-сервис",
        "impact": "часть или все подключения через узел могут не работать",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "VpnCoreProcessDown": {
        "problem": "остановлено VPN-ядро",
        "impact": "подключения через узел могут не работать",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "VpnEndpointProbeFailed": {
        "problem": "не проходит проверка точки входа",
        "impact": "клиенты не могут подключиться через этот вход или relay-маршрут",
        "scope": "relay",
        "dashboard": "kosatka-incident",
        "panel": 7,
    },
    "PanelHealthDown": {
        "problem": "недоступна панель управления",
        "impact": "администраторы не могут управлять подписками и маршрутами",
        "scope": "host",
        "dashboard": "kosatka-overview",
    },
    "SubscriptionFrontDown": {
        "problem": "недоступна публичная выдача подписок",
        "impact": "клиенты не могут получить или обновить подписку без VPN; уже настроенные подключения могут работать",
        "scope": "host",
        "dashboard": "kosatka-overview",
    },
    "BotContainerDown": {
        "problem": "остановлен контейнер Telegram-бота",
        "impact": "пользователи не получают ответы, счета и подписки",
        "scope": "host",
        "dashboard": "kosatka-overview",
    },
    "RelayRouteHighLatency": {
        "problem": "высокая задержка relay-маршрута",
        "impact": "подключение через маршрут работает медленно",
        "scope": "relay",
        "dashboard": "kosatka-incident",
        "panel": 7,
    },
    "HighCpuSteal": {
        "problem": "высокий CPU steal гипервизором",
        "impact": "задержки и просадка скорости VPN на узле",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "HighCpuUsage": {
        "problem": "высокая загрузка CPU",
        "impact": "возможны задержки VPN и сетевых сервисов",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "HighLoadAverage": {
        "problem": "высокий load average",
        "impact": "возможна деградация VPN и сетевых сервисов",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "LowMemoryAvailable": {
        "problem": "мало свободной RAM",
        "impact": "возможны сбои VPN-сервисов",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "DiskAlmostFull": {
        "problem": "почти заполнен диск",
        "impact": "возможна остановка сервисов и записи логов",
        "scope": "host",
        "dashboard": "kosatka-servers",
    },
    "RelayHostDegraded": {
        "problem": "массовый отказ relay-маршрутов на входном узле",
        "impact": "несколько маршрутов не работают; часть профилей может не подключаться",
        "scope": "relay",
        "dashboard": "kosatka-incident",
        "panel": 7,
    },
    "VpnProfileUnavailable": {
        "problem": "VPN-профиль не проходит сквозную проверку",
        "impact": "подключение через профиль недоступно",
        "scope": "profile",
        "dashboard": "kosatka-incident",
        "panel": 6,
    },
    "VpnProfileMassFailure": {
        "problem": "массовый отказ VPN-профилей",
        "impact": "абоненты не могут подключиться через несколько профилей",
        "scope": "profile",
        "dashboard": "kosatka-incident",
        "panel": 6,
    },
    "VpnSpeedDegraded": {
        "problem": "устойчивая деградация скорости VPN-профиля",
        "impact": "медленная загрузка и обрывы у абонентов",
        "scope": "profile",
        "dashboard": "kosatka-incident",
        "panel": 8,
    },
    "ExternalProbeProfileDown": {
        "problem": "профиль недоступен из внешней сети (опциональная проба)",
        "impact": "клиенты в этой внешней сети не могут подключиться через профиль",
        "scope": "external",
        "dashboard": "kosatka-incident",
        "panel": 5,
    },
    "ExternalProbeMassFailure": {
        "problem": "массовый отказ профилей из внешней сети (опциональная проба)",
        "impact": "клиенты в этой внешней сети не могут подключиться через несколько профилей",
        "scope": "external",
        "dashboard": "kosatka-incident",
        "panel": 5,
    },
    "VpnProbeStale": {
        "problem": "серверные VPN-пробы не обновляются",
        "impact": "мониторинг профилей ослеп и может не заметить новый отказ",
        "scope": "probe",
        "dashboard": "kosatka-incident",
        "panel": 6,
    },
    "KosatkaPanelAlert": {
        "problem": "событие панели управления",
        "impact": "требуется проверка администратора",
        "scope": "external",
        "dashboard": "kosatka-overview",
    },
    "KosatkaSystemAlert": {
        "problem": "служебное событие бота",
        "impact": "требуется проверка администратора",
        "scope": "external",
        "dashboard": "kosatka-overview",
    },
}

_orig_getaddrinfo = socket.getaddrinfo


def _ipv4_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    return _orig_getaddrinfo(host, port, socket.AF_INET, type, proto, flags)


socket.getaddrinfo = _ipv4_getaddrinfo

_seen: dict[str, float] = {}
_state_lock = threading.Lock()


def esc(value: object) -> str:
    return html.escape(str(value if value is not None else ""), quote=False)


def parse_ts(value: str | None) -> datetime | None:
    if not value or value.startswith("0001-01-01"):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def fmt_time(dt: datetime | None) -> str:
    if not dt:
        return "—"
    return dt.astimezone(TZ).strftime("%d.%m.%Y %H:%M:%S")


def fmt_start(dt: datetime | None, now: datetime) -> str:
    if not dt:
        return "—"
    local = dt.astimezone(TZ)
    if local.date() == now.astimezone(TZ).date():
        return local.strftime("%H:%M") + " НСК"
    return local.strftime("%d.%m %H:%M") + " НСК"


def plural_ru(n: int, one: str, few: str, many: str) -> str:
    n = abs(int(n))
    if n % 10 == 1 and n % 100 != 11:
        return one
    if 2 <= n % 10 <= 4 and not (12 <= n % 100 <= 14):
        return few
    return many


def fmt_duration_ru(seconds: float) -> str:
    seconds = max(0, int(round(seconds)))
    if seconds < 60:
        return f"{seconds} {plural_ru(seconds, 'секунда', 'секунды', 'секунд')}"
    minutes, sec = divmod(seconds, 60)
    if minutes < 60:
        if sec == 0:
            return f"{minutes} {plural_ru(minutes, 'минута', 'минуты', 'минут')}"
        return f"{minutes} мин {sec:02d} сек"
    hours, minutes = divmod(minutes, 60)
    if hours < 24:
        if minutes == 0:
            return f"{hours} {plural_ru(hours, 'час', 'часа', 'часов')}"
        return f"{hours} ч {minutes:02d} мин"
    days, hours = divmod(hours, 24)
    if hours == 0:
        return f"{days} {plural_ru(days, 'день', 'дня', 'дней')}"
    return f"{days} {plural_ru(days, 'день', 'дня', 'дней')} {hours:02d} ч"


def host_display(labels: dict) -> tuple[str, str]:
    raw = str(labels.get("host") or "").strip()
    if raw.lower() in HOST_LABELS:
        return HOST_LABELS[raw.lower()], raw
    probe = labels.get("probe") or labels.get("instance") or labels.get("label") or "—"
    return str(probe), raw


def _scope(name: str, labels: dict) -> str:
    meta = ALERT_META.get(name) or {}
    return str(labels.get("scope") or meta.get("scope") or "host")


def _problem(name: str, labels: dict, ann: dict) -> str:
    if ann.get("problem"):
        return str(ann["problem"])
    meta = ALERT_META.get(name) or {}
    base = str(meta.get("problem") or ann.get("summary") or name)
    if name == "VpnServiceDown" and labels.get("service"):
        return f"{base} {labels['service']}"
    if name == "VpnCoreProcessDown" and labels.get("process"):
        return f"{base} {labels['process']}"
    if name == "VpnEndpointProbeFailed" and labels.get("probe"):
        return f"{base} {labels['probe']}"
    if name in ("HighCpuSteal", "HighCpuUsage", "HighLoadAverage", "LowMemoryAvailable", "DiskAlmostFull"):
        host = host_display(labels)[0]
        return f"{base} · {host}"
    if name in ("VpnProfileUnavailable", "ExternalProbeProfileDown") and labels.get("label"):
        return f"{base} · {labels['label']}"
    return base


def _impact(name: str, ann: dict) -> str:
    return str(ann.get("impact") or (ALERT_META.get(name) or {}).get("impact") or "требуется проверка")


def _dashboard_link(name: str, labels: dict) -> tuple[str, str]:
    meta = ALERT_META.get(name) or {}
    uid = meta.get("dashboard") or "kosatka-incident"
    params: dict[str, str] = {"from": "now-6h", "to": "now"}
    if uid == "kosatka-servers" and labels.get("host"):
        params["var-host"] = str(labels["host"])
    if meta.get("panel"):
        params["viewPanel"] = str(meta["panel"])
    return f"{GRAFANA_URL}/d/{uid}?{urllib.parse.urlencode(params)}"


def _grafana_buttons(name: str, labels: dict) -> list[tuple[str, str]]:
    meta = ALERT_META.get(name) or {}
    uid = meta.get("dashboard") or "kosatka-incident"
    main = _dashboard_link(name, labels)
    buttons = [("Открыть график", main)]
    if meta.get("panel"):
        buttons.append(("Дашборд инцидентов", f"{GRAFANA_URL}/d/{uid}?from=now-6h&to=now"))
    return buttons


def prom_query(expr: str, strict: bool = False) -> list[tuple[dict, float]]:
    try:
        url = f"{PROMETHEUS_URL}/api/v1/query?{urllib.parse.urlencode({'query': expr})}"
        with urllib.request.urlopen(url, timeout=4) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if (data.get("status") or "") != "success":
            raise RuntimeError(f"prometheus status {data.get('status')!r}")
        out: list[tuple[dict, float]] = []
        for row in (data.get("data") or {}).get("result") or []:
            try:
                out.append((row.get("metric") or {}, float(row["value"][1])))
            except Exception:
                continue
        return out
    except Exception as exc:
        print(f"prometheus query failed: {exc}", flush=True)
        if strict:
            raise
        return []


def _profile_display(metric: dict) -> str:
    label = str(metric.get("label") or metric.get("profile") or "—").strip()
    # Strip leading flag emoji + space for a compact table cell if needed.
    return label


def _enrich_affected(name: str, alerts: list[dict]) -> tuple[list[dict], str]:
    """Return affected rows and a source/probe note.

    Rows: {"target", "current", "threshold"} strings (escaped later).
    """
    rows: list[dict] = []
    note = ""
    if name == "VpnSpeedDegraded":
        speeds = {str(m.get("label") or m.get("profile")): v for m, v in prom_query("avg_over_time(kosatka_vpn_probe_speed_mbps[40m])")}
        baselines = {str(m.get("label") or m.get("profile")): v for m, v in prom_query("max by(label) (kosatka_vpn_probe_speed_baseline_mbps)")}
        for a in alerts:
            labels = a.get("labels") or {}
            label = str(labels.get("label") or labels.get("profile") or "—")
            cur = speeds.get(label)
            base = baselines.get(label)
            threshold_txt = f"{base * 0.4:.2f} Мбит/с (40% от {base:.2f})" if base else "40% от baseline"
            rows.append({
                "target": label,
                "current": f"{cur:.2f} Мбит/с" if cur is not None else "—",
                "threshold": threshold_txt,
            })
        note = "Проверка: серверные пробы с Bot. Это источник пробы, а не затронутый сервер."
        return rows, note

    if name in ("VpnProfileMassFailure", "VpnProfileUnavailable"):
        if name == "VpnProfileMassFailure":
            failed = prom_query("kosatka_vpn_probe_success == 0")
            if failed:
                for metric, _ in sorted(failed, key=lambda x: _profile_display(x[0])):
                    rows.append({"target": _profile_display(metric), "current": "не отвечает", "threshold": "проверка = 1"})
            else:
                for a in alerts:
                    for label in str((a.get("annotations") or {}).get("affected") or "").split(","):
                        if label.strip():
                            rows.append({"target": label.strip(), "current": "не отвечает", "threshold": "проверка = 1"})
            if not rows:
                rows.append({"target": "несколько профилей", "current": "отказ", "threshold": "3 профиля"})
        else:
            for a in alerts:
                labels = a.get("labels") or {}
                label = str(labels.get("label") or labels.get("profile") or "—")
                rows.append({"target": label, "current": "не отвечает", "threshold": "проверка = 1"})
        note = "Проверка: серверные пробы с Bot. Это источник пробы, а не затронутый сервер."
        return rows, note

    if name in ("ExternalProbeProfileDown", "ExternalProbeMassFailure"):
        failed = prom_query('kosatka_external_probe_success == 0')
        if failed:
            for metric, _ in sorted(failed, key=lambda x: _profile_display(x[0])):
                rows.append({"target": _profile_display(metric), "current": "не отвечает", "threshold": "проверка = 1"})
        if not rows:
            for a in alerts:
                labels = a.get("labels") or {}
                if name == "ExternalProbeProfileDown":
                    rows.append({"target": _profile_display(labels), "current": "не отвечает", "threshold": "проверка = 1"})
            if not rows:
                rows.append({"target": "несколько профилей", "current": "отказ из внешней сети", "threshold": "3 профиля"})
        note = "Проверка: опциональный внешний probe-агент. Это источник пробы, а не затронутый сервер."
        return rows, note

    # Host / relay alerts: each alert is an affected target on its own host.
    for a in alerts:
        labels = a.get("labels") or {}
        ann = a.get("annotations") or {}
        scope = _scope(name, labels)
        if scope == "host":
            target = host_display(labels)[0]
        elif scope == "relay" and labels.get("probe"):
            target = f"{host_display(labels)[0]} · {labels['probe']}"
        else:
            target = host_display(labels)[0]
        current = str(ann.get("current") or "—")
        threshold = str(ann.get("threshold") or "—")
        rows.append({"target": target, "current": current, "threshold": threshold})
    return rows, note


def _strip_emoji(text: str) -> str:
    # Keep text ASCII/Russian; emoji flags in profile names are fine in Rich.
    return text.strip()


def _impact_for_alerts(name: str, alerts: list[dict]) -> str:
    for a in alerts:
        impact = _impact(name, a.get("annotations") or {})
        if impact:
            return impact
    return "требуется проверка"


def _common_start(alerts: list[dict]) -> datetime | None:
    starts = [parse_ts(a.get("startsAt")) for a in alerts]
    starts = [s for s in starts if s]
    return min(starts) if starts else None


def _fingerprints(alerts: list[dict]) -> list[str]:
    return sorted(str(a.get("fingerprint") or hashlib.sha256(json.dumps(a.get("labels") or {}, sort_keys=True).encode()).hexdigest()[:16]) for a in alerts)


def _render_card(
    *,
    status: str,
    name: str,
    alerts: list[dict],
    now: datetime,
    stored: dict | None = None,
) -> tuple[str, list[tuple[str, str]], str]:
    labels = (alerts[0].get("labels") or {}) if alerts else {}
    ann = (alerts[0].get("annotations") or {}) if alerts else {}
    severity = str((stored or {}).get("severity") or labels.get("severity") or "warning").lower()
    severity_label = SEVERITY_LABEL.get(severity, SEVERITY_LABEL["warning"])
    if status == "resolved":
        heading = "Проблема устранена"
        problem = (stored or {}).get("problem") or _problem(name, labels, ann)
        impact = "Сервис снова работает в штатном режиме"
        rows = (stored or {}).get("rows") or _enrich_affected(name, alerts)[0]
        note = (stored or {}).get("note") or ""
        starts = parse_ts((stored or {}).get("startsAt")) or _common_start(alerts)
        ends = parse_ts((alerts[0] or {}).get("endsAt")) or now
        duration = fmt_duration_ru((ends - starts).total_seconds()) if starts else "—"
        rows = [{"target": r.get("target", "—"), "current": "норма", "threshold": r.get("threshold", "—")} for r in rows]
    else:
        heading = SEVERITY_LABEL.get(severity, SEVERITY_LABEL["warning"])
        problem = (stored or {}).get("problem") or _problem(name, labels, ann)
        impact = (stored or {}).get("impact") or _impact_for_alerts(name, alerts)
        rows, note = _enrich_affected(name, alerts)
        starts = _common_start(alerts)
        duration = fmt_duration_ru((now - starts).total_seconds()) if starts else "—"

    blocks: list[str] = [f"<p><b>{esc(heading)}</b></p>", f"<p><b>{esc(problem)}</b></p>"]
    blocks.append(
        "<table bordered compact>"
        f'<tr><td>Уровень</td><td align="right"><b>{esc(severity_label)}</b></td></tr>'
        f'<tr><td>Длительность</td><td align="right"><b>{esc(duration)}</b></td></tr>'
        f'<tr><td>Начало</td><td align="right"><b>{esc(fmt_start(starts, now))}</b></td></tr>'
        "</table>"
    )
    if rows:
        body = "".join(
            f'<tr><td>{esc(r.get("target", "—"))}</td><td align="right">{esc(r.get("current", "—"))}</td><td align="right">{esc(r.get("threshold", "—"))}</td></tr>'
            for r in rows[:15]
        )
        if len(rows) > 15:
            body += f'<tr><td colspan="3">… ещё {len(rows) - 15}</td></tr>'
        blocks.append(
            '<table bordered striped compact>'
            '<tr><th>Затронуто</th><th align="right">Сейчас</th><th align="right">Порог</th></tr>'
            + body
            + "</table>"
        )
    blocks.append(f"<p><b>Влияние:</b> {esc(impact)}</p>")
    if status == "resolved":
        blocks.append("<p><b>Текущее состояние:</b> норма</p>")
    if note:
        blocks.append(f"<p><i>{esc(note)}</i></p>")

    buttons = _grafana_buttons(name, labels)
    btn_html = "<tg-button-row>" + "".join(
        f'<tg-button type="url" url="{html.escape(url, quote=True)}">{esc(label)}</tg-button>' for label, url in buttons
    ) + "</tg-button-row>"
    blocks.append(btn_html)
    blocks.append("<footer>KOSATKA VPN</footer>")
    rich = "".join(blocks)
    plain_lines = [heading, problem, f"Длительность: {duration}", f"Начало: {fmt_start(starts, now)}"]
    for r in rows[:15]:
        plain_lines.append(f"{r.get('target', '—')}: {r.get('current', '—')} (порог {r.get('threshold', '—')})")
    plain_lines.append(f"Влияние: {impact}")
    if status == "resolved":
        plain_lines.append("Текущее состояние: норма")
    if note:
        plain_lines.append(note)
    plain_lines.append("KOSATKA VPN")
    return rich, buttons, "\n".join(plain_lines)


def _group_key(payload: dict) -> str:
    if payload.get("groupKey"):
        return str(payload["groupKey"])
    gl = payload.get("groupLabels") or {}
    return "|".join(f"{k}={gl[k]}" for k in sorted(gl)) or "default"


def _load_state() -> dict:
    try:
        if STATE_FILE.exists():
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"state load failed: {exc}", flush=True)
    return {"delivered": {}, "seen": {}, "info_queue": [], "digest_date": "", "daily_summary_date": ""}


def _save_state(state: dict) -> None:
    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = STATE_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
        tmp.replace(STATE_FILE)
    except Exception as exc:
        print(f"state save failed: {exc}", flush=True)


def _ensure_state() -> dict:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    return _load_state()


def split_name_alerts(alerts: list[dict]) -> list[tuple[str, list[dict]]]:
    groups: dict[str, list[dict]] = {}
    for a in alerts:
        name = str((a.get("labels") or {}).get("alertname") or "KOSATKA alert")
        groups.setdefault(name, []).append(a)
    return list(groups.items())


def build_rich_messages(payload: dict, now: datetime | None = None) -> list[dict]:
    """Return cards: {html, buttons, text, key, status, name, severity}."""
    status = str(payload.get("status") or "firing").lower()
    alerts = payload.get("alerts") or []
    if not alerts:
        return []
    now = now or datetime.now(timezone.utc)
    cards: list[dict] = []
    for name, group in split_name_alerts(alerts):
        sev = max((str((a.get("labels") or {}).get("severity") or "warning").lower() for a in group), key=lambda s: {"critical": 3, "warning": 2, "info": 1}.get(s, 0))
        rich, buttons, text = _render_card(status=status, name=name, alerts=group, now=now)
        cards.append({
            "html": rich,
            "buttons": buttons,
            "text": text,
            "name": name,
            "status": status,
            "severity": sev,
            "alerts": group,
        })
    return cards


def build_messages(payload: dict) -> list[str]:
    """Backward-compatible helper used by older tests/tools."""
    return [c["html"] for c in build_rich_messages(payload)]


def send_rich(html_body: str, buttons: list[tuple[str, str]], fallback_text: str, silent: bool = False) -> bool:
    url = f"https://api.telegram.org/bot{TOKEN}/sendRichMessage"
    body = json.dumps({
        "chat_id": CHAT_ID,
        "rich_message": {"html": html_body[:32768]},
        "disable_notification": bool(silent),
    }).encode()
    try:
        req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
        with _telegram_urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", "replace")
            print("telegram rich send ok:", raw[:120], flush=True)
            return True
    except Exception as exc:
        print(f"telegram rich send failed: {exc}", flush=True)
    # Emergency classic fallback (also used when the bridge runs against an
    # older Bot API endpoint).
    markup = {"inline_keyboard": [[{"text": label, "url": url} for label, url in buttons]]} if buttons else None
    payload = {
        "chat_id": CHAT_ID,
        "text": fallback_text[:4096],
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
        "disable_notification": bool(silent),
    }
    if markup:
        payload["reply_markup"] = markup
    try:
        req = urllib.request.Request(
            f"https://api.telegram.org/bot{TOKEN}/sendMessage",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        with _telegram_urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", "replace")
            print("telegram fallback send ok:", raw[:120], flush=True)
        return True
    except Exception as exc:
        print(f"telegram fallback send failed: {exc}", flush=True)
        return False


def send(text: str) -> None:
    """Compatibility wrapper for plain-text callers."""
    send_rich(f"<p>{esc(text)}</p><footer>KOSATKA VPN</footer>", [], text)


def dedup_key(payload: dict) -> str:
    alerts = payload.get("alerts") or []
    parts = [f"{a.get('fingerprint', '')}:{a.get('status', '')}:{a.get('endsAt', '')}" for a in alerts]
    raw = f"{payload.get('status', 'firing')}|{_group_key(payload)}|{','.join(sorted(parts))}"
    return hashlib.sha256(raw.encode()).hexdigest()


def render_info_digest(events: list[dict], now: datetime | None = None) -> str:
    now = now or datetime.now(timezone.utc)
    lines = [f"<p><b>Информационная сводка</b></p>", f"<p><i>{esc(fmt_time(now))} НСК</i></p>"]
    items = []
    for ev in events[-40:]:
        items.append(f"<li>{esc(ev.get('text') or ev.get('problem') or ev.get('alertname') or 'событие')}</li>")
    if items:
        lines.append("<ul>" + "".join(items) + "</ul>")
    else:
        lines.append("<p>Событий нет.</p>")
    lines.append("<footer>KOSATKA VPN</footer>")
    return "".join(lines)


def flush_info_digest(force: bool = False, now: datetime | None = None) -> bool:
    """Send queued info events once per day at INFO_DIGEST_HOUR (Novosibirsk)."""
    now = now or datetime.now(timezone.utc)
    local = now.astimezone(TZ)
    today = local.strftime("%Y-%m-%d")
    with _state_lock:
        state = _ensure_state()
        queue = state.get("info_queue") or []
        if not queue:
            return False
        if not force and (local.hour < INFO_DIGEST_HOUR or state.get("digest_date") == today):
            return False
        html_body = render_info_digest(queue, now)
        ok = send_rich(html_body, [], "Информационная сводка KOSATKA VPN", silent=True)
        if ok:
            state["info_queue"] = []
            state["digest_date"] = today
            _save_state(state)
        return ok


def _fmt_decimal_bytes(value: float | None) -> str:
    if value is None:
        return "—"
    units = ["Б", "КБ", "МБ", "ГБ", "ТБ", "ПБ"]
    v = float(value)
    idx = 0
    while abs(v) >= 1000 and idx < len(units) - 1:
        v /= 1000.0
        idx += 1
    return f"{v:.2f} {units[idx]}" if idx >= 3 else f"{v:.1f} {units[idx]}"


def _one(expr: str) -> float | None:
    rows = prom_query(expr, strict=True)
    return rows[0][1] if rows else None


def render_daily_summary(now: datetime | None = None) -> tuple[str, str]:
    """Compact 09:00 Nsk infrastructure/traffic/incidents summary (Rich HTML + text)."""
    now = now or datetime.now(timezone.utc)
    try:
        nodes_up = _one('sum(up{job=~"node|node_remote"})')
        nodes_total = _one('count(up{job=~"node|node_remote"})')
        profiles_ok = _one('sum(kosatka_vpn_probe_success)')
        profiles_total = _one('count(kosatka_vpn_probe_success)')
        exit_ok = _one('sum(kosatka_vpn_probe_exit_match)')
        exit_total = _one('count(kosatka_vpn_probe_exit_match)')
        traffic_today = _one('sum(kosatka_traffic_bytes{window="today"})')
        traffic_month = _one('sum(kosatka_traffic_bytes{window="month"})')
        traffic_year = _one('sum(kosatka_traffic_bytes{window="year"})')
        firing = _one('count(ALERTS{alertstate="firing"})')
        critical = _one('count(ALERTS{alertstate="firing",severity="critical"})')
        top_rows = prom_query('topk(1, kosatka_top_user_bytes)', strict=True)
        top_user = ""
        if top_rows:
            m, val = top_rows[0]
            top_user = f"{m.get('user', '—')} — {_fmt_decimal_bytes(val)}"
    except Exception as exc:
        msg = f"Мониторинг недоступен: {exc}"
        html_body = (
            "<p><b>Ежедневная сводка KOSATKA</b></p>"
            f"<p><i>{esc(fmt_time(now))} НСК</i></p>"
            f"<p>{esc(msg)}</p><footer>KOSATKA VPN</footer>"
        )
        return html_body, f"Ежедневная сводка KOSATKA\n{fmt_time(now)} НСК\n{msg}\nKOSATKA VPN"
    def pair(ok: float | None, total: float | None) -> str:
        if ok is None and total is None:
            return "—"
        return f"{int(ok or 0)}/{int(total or 0)}"
    infra_ok = pair(nodes_up, nodes_total)
    profiles = pair(profiles_ok, profiles_total)
    exits = pair(exit_ok, exit_total) if (exit_ok is not None or exit_total is not None) else "—"
    incident = f"активных {int(firing or 0)}, критических {int(critical or 0)}"
    rows = [
        ("Узлы доступны", infra_ok),
        ("VPN-профили", profiles),
        ("Выход соответствует узлу", exits),
        ("Трафик сегодня / месяц / год", f"{_fmt_decimal_bytes(traffic_today)} / {_fmt_decimal_bytes(traffic_month)} / {_fmt_decimal_bytes(traffic_year)}"),
        ("Инциденты", incident),
        ("Топ пользователь за сутки", top_user or "—"),
    ]
    table = "".join(f'<tr><td>{esc(k)}</td><td align="right"><b>{esc(v)}</b></td></tr>' for k, v in rows)
    period = "сегодня, месяц, год"
    html_body = (
        "<p><b>Ежедневная сводка KOSATKA</b></p>"
        f"<p><i>{esc(fmt_time(now))} НСК</i></p>"
        f'<table bordered compact striped>{table}</table>'
        f"<p>Трафик: {esc(period)}. Источник: Prometheus.</p>"
        "<footer>KOSATKA VPN</footer>"
    )
    text = "Ежедневная сводка KOSATKA\n" + "\n".join(f"{k}: {v}" for k, v in rows) + "\nKOSATKA VPN"
    return html_body, text


def flush_daily_summary(force: bool = False, now: datetime | None = None) -> bool:
    """Send the compact daily summary once at 09:00 Novosibirsk (02:00 UTC)."""
    now = now or datetime.now(timezone.utc)
    local = now.astimezone(TZ)
    today = local.strftime("%Y-%m-%d")
    with _state_lock:
        state = _ensure_state()
        if not force and (local.hour != 9 or state.get("daily_summary_date") == today):
            return False
        html_body, text = render_daily_summary(now)
        ok = send_rich(html_body, [], text, silent=True)
        if ok:
            state["daily_summary_date"] = today
            _save_state(state)
        return ok


def build_notify_payload(event: dict, now: datetime | None = None) -> dict:
    """Convert a generic event from bot/panel into the Alertmanager-like shape.

    All notification sources then pass through the same renderer, dedup and
    recovery state as Alertmanager alerts.
    """
    now = now or datetime.now(timezone.utc)
    status = str(event.get("status") or "firing").lower()
    if status not in ("firing", "resolved"):
        status = "firing"
    severity = str(event.get("severity") or event.get("level") or "warning").lower()
    if severity in ("error", "fatal"):
        severity = "critical"
    if severity not in ("critical", "warning", "info"):
        severity = "warning"
    source = str(event.get("source") or "Kosatka")
    alertname = str(event.get("alertname") or ("KosatkaPanelAlert" if source.lower() == "panel" else "KosatkaSystemAlert"))
    key = str(event.get("key") or alertname)
    problem = str(event.get("problem") or event.get("title") or "Событие KOSATKA")
    component = str(event.get("component") or source)
    current = str(event.get("current") or "—")
    threshold = str(event.get("threshold") or "—")
    impact = str(event.get("impact") or "требуется проверка")
    started = event.get("started_at") or now.isoformat()
    ended = event.get("ended_at") or (now.isoformat() if status == "resolved" else "0001-01-01T00:00:00Z")
    fingerprint = hashlib.sha256(f"{source}|{key}".encode()).hexdigest()[:16]
    alert = {
        "status": status,
        "labels": {
            "alertname": alertname,
            "severity": severity,
            "host": component,
            "scope": "external",
            "source": source,
        },
        "annotations": {
            "summary": problem,
            "problem": problem,
            "impact": impact,
            "current": current,
            "threshold": threshold,
            "description": str(event.get("description") or ""),
        },
        "startsAt": started,
        "endsAt": ended,
        "fingerprint": fingerprint,
    }
    return {
        "status": status,
        "groupKey": str(event.get("group_key") or f"{source.lower()}:{key}"),
        "alerts": [alert],
    }


def process_payload(payload: dict, now: datetime | None = None, immediate_info: bool = False) -> list[dict]:
    """Process one Alertmanager webhook payload; returns sent card metadata."""
    now = now or datetime.now(timezone.utc)
    status = str(payload.get("status") or "firing").lower()
    alerts = payload.get("alerts") or []
    if not alerts:
        return []
    key = dedup_key(payload)
    mono = time.monotonic()
    if status != "resolved":
        last = _seen.get(key)
        if last is not None and mono - last < DEDUP_TTL:
            return []
    _seen[key] = mono
    if len(_seen) > 2000:
        cutoff = mono - max(DEDUP_TTL, 300)
        for k, ts in list(_seen.items()):
            if ts < cutoff:
                _seen.pop(k, None)

    cards = build_rich_messages(payload, now)
    sent: list[dict] = []
    gkey = _group_key(payload)
    with _state_lock:
        state = _ensure_state()
        delivered = state.setdefault("delivered", {})
        seen = state.setdefault("seen", {})
        info_queue = state.setdefault("info_queue", [])
        if status == "resolved":
            stored = delivered.get(gkey)
            if stored is None:
                # Fallback lookup by fingerprint for bridges/tests without groupKey.
                fps = _fingerprints(alerts)
                for rec_key, rec in list(delivered.items()):
                    if rec.get("fingerprints") and set(rec["fingerprints"]) & set(fps):
                        stored = rec
                        gkey = rec_key
                        break
            if stored is None:
                print("resolved suppressed: firing was not delivered", flush=True)
                _save_state(state)
                return []
            for card in cards:
                rich, buttons, text = _render_card(
                    status="resolved",
                    name=card["name"],
                    alerts=card["alerts"],
                    now=now,
                    stored=stored,
                )
                card["html"], card["buttons"], card["text"] = rich, buttons, text
                if send_rich(rich, buttons, text):
                    sent.append(card)
            delivered.pop(gkey, None)
            _save_state(state)
            return sent

        # Dedupe repeats of the same firing payload seen in persisted state
        # (Alertmanager retries after a bridge restart).
        state_key = hashlib.sha256(f"{gkey}|{','.join(_fingerprints(alerts))}".encode()).hexdigest()
        last_sent = seen.get(state_key)
        if last_sent and now.timestamp() - float(last_sent) < DEDUP_TTL:
            _save_state(state)
            return []

        for card in cards:
            sev = card["severity"]
            if sev == "info" and not immediate_info:
                for a in card["alerts"]:
                    ann = a.get("annotations") or {}
                    text = str(ann.get("problem") or ann.get("summary") or card["name"])
                    info_queue.append({"alertname": card["name"], "text": text, "at": now.isoformat()})
                continue
            if send_rich(card["html"], card["buttons"], card["text"]):
                sent.append(card)
                rows, note = _enrich_affected(card["name"], card["alerts"])
                labels = (card["alerts"][0].get("labels") or {}) if card["alerts"] else {}
                ann = (card["alerts"][0].get("annotations") or {}) if card["alerts"] else {}
                starts = _common_start(card["alerts"])
                delivered[gkey] = {
                    "alertname": card["name"],
                    "problem": _problem(card["name"], labels, ann),
                    "impact": _impact_for_alerts(card["name"], card["alerts"]),
                    "rows": rows,
                    "note": note,
                    "startsAt": starts.isoformat() if starts else None,
                    "fingerprints": _fingerprints(card["alerts"]),
                    "severity": sev,
                    "delivered_at": now.timestamp(),
                }
                seen[state_key] = now.timestamp()
        # prune old delivery/seen state (>7 days)
        cutoff = now.timestamp() - 7 * 86400
        delivered = {k: v for k, v in delivered.items() if float(v.get("delivered_at", 0)) >= cutoff}
        state["delivered"] = delivered
        state["seen"] = {k: v for k, v in seen.items() if float(v) >= cutoff}
        _save_state(state)
    return sent


def _digest_loop() -> None:
    while True:
        try:
            flush_info_digest()
            flush_daily_summary()
        except Exception as exc:
            print(f"digest loop error: {exc}", flush=True)
        time.sleep(60)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        return

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(n) or b"{}")
            if self.path.rstrip("/") == "/notify":
                process_payload(build_notify_payload(payload), immediate_info=True)
            else:
                process_payload(payload)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
        except Exception as exc:
            print(f"bad alert: {exc}", flush=True)
            self.send_response(400)
            self.end_headers()


def main() -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    threading.Thread(target=_digest_loop, daemon=True).start()
    servers = []
    for addr in LISTEN_ADDRS:
        host, port = addr.rsplit(":", 1)
        srv = HTTPServer((host, int(port)), Handler)
        servers.append(srv)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
    threading.Event().wait()


if __name__ == "__main__":
    main()
