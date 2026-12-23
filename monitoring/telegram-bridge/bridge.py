#!/usr/bin/env python3
"""Alertmanager webhook -> Telegram admin chat with compact KOSATKA formatting."""
import hashlib
import html
import json
import os
import socket
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
CHAT_ID = os.environ["TELEGRAM_CHAT_ID"]
HOST, PORT = os.environ.get("LISTEN_ADDR", "127.0.0.1:9099").rsplit(":", 1)
DEDUP_TTL = float(os.environ.get("DEDUP_TTL_SECONDS", "30"))

# Novosibirsk has been UTC+7 with no DST since 2016. A fixed offset needs no
# tzdata package in the alpine container and matches the operator's clock.
TZ = timezone(timedelta(hours=7))
TZ_NAME = "Новосибирск"

HOST_LABELS = {
    "frankfurt": "🇩🇪 Frankfurt",
    "netherlands": "🇳🇱 Netherlands",
    "istanbul": "🇹🇷 Istanbul",
    "riga": "🇱🇻 Riga",
    "prague": "🇨🇿 Prague",
    "novosibirsk": "🇷🇺 Novosibirsk",
    "moscow": "🇷🇺 Moscow",
    "panel": "🖥️ Panel",
    "bot": "🤖 Bot",
    "local": "🧪 Local",
    "sub": "🌐 Subscription",
}

ALERT_META = {
    "NodeExporterDown": ("недоступен node_exporter", "потерян сбор метрик сервера", "1 минута"),
    "VpnServiceDown": ("остановлен VPN-сервис", "возможна недоступность части профилей", "2 минуты"),
    "VpnCoreProcessDown": ("остановлен процесс VPN-ядра", "возможна недоступность профилей", "2 минуты"),
    "VpnEndpointProbeFailed": ("не проходит проверка точки входа", "клиенты не могут подключиться через этот маршрут", "3 минуты"),
    "PanelHealthDown": ("недоступна панель управления", "администраторы не могут управлять подписками", "2 минуты"),
    "BotContainerDown": ("остановлен контейнер Telegram-бота", "пользователи не получают ответы и подписки", "2 минуты"),
    "HighCpuSteal": ("высокий CPU steal", "возможные задержки VPN", "10 минут"),
    "HighCpuUsage": ("высокая загрузка CPU", "возможны задержки VPN", "10 минут"),
    "HighLoadAverage": ("высокий load average", "возможна деградация VPN", "10 минут"),
    "LowMemoryAvailable": ("мало свободной RAM", "возможны сбои сервисов VPN", "10 минут"),
    "DiskAlmostFull": ("почти заполнен диск", "возможна остановка сервисов и логов", "10 минут"),
}
SEVERITY_HEADER = {
    "critical": ("🔴", "Критический инцидент"),
    "warning": ("🟠", "Предупреждение"),
    "info": ("🔵", "Информация"),
}
GRAFANA_URL = os.environ.get("GRAFANA_BASE_URL", "https://panel.kosatka.tech/api/monitoring/grafana").rstrip("/")

_orig_getaddrinfo = socket.getaddrinfo


def _ipv4_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    return _orig_getaddrinfo(host, port, socket.AF_INET, type, proto, flags)


socket.getaddrinfo = _ipv4_getaddrinfo

_seen: dict[str, float] = {}


def esc(value: object) -> str:
    return html.escape(str(value or ""), quote=False)


def parse_ts(value: str | None) -> datetime | None:
    if not value or value.startswith("0001-01-01"):
        return None
    try:
        v = value.replace("Z", "+00:00")
        dt = datetime.fromisoformat(v)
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


def fmt_duration_ru(seconds: float) -> str:
    seconds = max(0, int(round(seconds)))
    if seconds < 60:
        return f"{seconds} секунд"
    minutes, sec = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes} минут" if sec == 0 else f"{minutes} мин {sec:02d} сек"
    hours, minutes = divmod(minutes, 60)
    if hours < 24:
        return f"{hours} ч {minutes:02d} мин"
    days, hours = divmod(hours, 24)
    return f"{days} д {hours:02d} ч"


def host_display(labels: dict) -> tuple[str, str]:
    raw = str(labels.get("host") or "").strip()
    key = raw.lower()
    label = HOST_LABELS.get(key)
    if label:
        return label, raw
    probe = labels.get("probe")
    instance = labels.get("instance")
    fallback = raw or str(probe or instance or "—")
    return fallback, raw


def _human_problem(name: str, labels: dict, ann: dict) -> str:
    if ann.get("problem"):
        return str(ann["problem"])
    meta = ALERT_META.get(name)
    if meta:
        return meta[0]
    service = labels.get("service")
    process = labels.get("process")
    if name == "VpnServiceDown" and service:
        return f"остановлен VPN-сервис {service}"
    if name == "VpnCoreProcessDown" and process:
        return f"остановлен процесс {process}"
    if name == "VpnEndpointProbeFailed" and labels.get("probe"):
        return f"не проходит проверка {labels['probe']}"
    return str(ann.get("summary") or name)


def _current_value(ann: dict) -> str | None:
    for key in ("current", "value", "current_value"):
        if ann.get(key):
            return str(ann[key])
    return None


def _threshold(ann: dict, name: str) -> str:
    if ann.get("threshold"):
        return str(ann["threshold"])
    meta = ALERT_META.get(name)
    return meta[2] if meta else ""


def _impact(ann: dict, name: str) -> str:
    if ann.get("impact"):
        return str(ann["impact"])
    meta = ALERT_META.get(name)
    return meta[1] if meta else "требуется проверка"


def _pick_severity(alerts: list[dict]) -> str:
    severity = "warning"
    for a in alerts:
        s = str((a.get("labels") or {}).get("severity") or "warning").lower()
        if s == "critical":
            return "critical"
        if s == "info" and severity == "warning":
            severity = "info"
    return severity


def render_firing_alert(alert: dict, now: datetime) -> str:
    labels = alert.get("labels") or {}
    ann = alert.get("annotations") or {}
    name = str(labels.get("alertname") or "KOSATKA alert")
    host_label, _ = host_display(labels)
    starts = parse_ts(alert.get("startsAt"))
    problem = _human_problem(name, labels, ann)
    current = _current_value(ann)
    threshold = _threshold(ann, name)
    impact = _impact(ann, name)
    lines = [
        f"{host_label.split(' ', 1)[0]} <b>Сервер:</b> {esc(host_label.split(' ', 1)[1] if ' ' in host_label else host_label)}",
        f"<b>Проблема:</b> {esc(problem)}",
    ]
    if current:
        lines.append(f"<b>Текущее значение:</b> {esc(current)}")
    if threshold:
        lines.append(f"<b>Порог:</b> {esc(threshold)}")
    if starts:
        lines.append(f"<b>Продолжительность:</b> {esc(fmt_duration_ru((now - starts).total_seconds()))}")
    lines.append(f"<b>Влияние:</b> {esc(impact)}")
    if starts:
        lines.append("")
        lines.append(f"<b>Начало:</b> {esc(fmt_start(starts, now))}")
    return "\n".join(lines)


def render_resolved_alert(alert: dict, now: datetime) -> str:
    labels = alert.get("labels") or {}
    ann = alert.get("annotations") or {}
    name = str(labels.get("alertname") or "KOSATKA alert")
    host_label, _ = host_display(labels)
    starts = parse_ts(alert.get("startsAt"))
    ends = parse_ts(alert.get("endsAt")) or now
    problem = _human_problem(name, labels, ann)
    duration = fmt_duration_ru((ends - starts).total_seconds()) if starts else "—"
    parts = host_label.split(" ", 1)
    flag = parts[0]
    host_name = parts[1] if len(parts) > 1 else host_label
    lines = [
        f"{flag} <b>Сервер:</b> {esc(host_name)}",
        f"<b>Инцидент:</b> {esc(problem)}",
        f"<b>Продолжительность:</b> {esc(duration)}",
        "<b>Текущее состояние:</b> норма",
    ]
    return "\n".join(lines)


def build_messages(payload: dict) -> list[str]:
    status = str(payload.get("status") or "firing").lower()
    alerts = payload.get("alerts") or []
    if not alerts:
        return []
    now = datetime.now(timezone.utc)
    if status == "resolved":
        title = "🟢 <b>KOSATKA · Восстановлено</b>"
        blocks = [render_resolved_alert(a, now) for a in alerts]
    else:
        severity = _pick_severity(alerts)
        icon, header_text = SEVERITY_HEADER.get(severity, SEVERITY_HEADER["warning"])
        title = f"{icon} <b>KOSATKA · {esc(header_text)}</b>"
        blocks = [render_firing_alert(a, now) for a in alerts]
    messages: list[str] = []
    current = title
    for block in blocks:
        candidate = current + "\n\n" + block
        if len(candidate) > 3900 and current != title:
            messages.append(current)
            current = title + "\n\n" + block
        else:
            current = candidate
    messages.append(current[:4096])
    return messages


def grafana_markup() -> dict:
    return {"inline_keyboard": [[{"text": "📊 Открыть Grafana", "url": f"{GRAFANA_URL}/d/kosatka-overview"}] ]}


def send(text: str) -> None:
    url = f"https://api.telegram.org/bot{TOKEN}/sendMessage"
    body = json.dumps({
        "chat_id": CHAT_ID,
        "text": text[:4096],
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
        "reply_markup": grafana_markup(),
    }).encode()
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                raw = resp.read().decode("utf-8", "replace")
                print("telegram send ok:", raw[:120], flush=True)
            return
        except Exception as e:
            print(f"telegram send attempt {attempt + 1} failed: {e}", flush=True)
            time.sleep(2 * (attempt + 1))


def dedup_key(payload: dict) -> str:
    alerts = payload.get("alerts") or []
    parts = []
    for a in alerts:
        parts.append(str(a.get("fingerprint") or (
            ((a.get("labels") or {}).get("alertname", "")) + "|" +
            ((a.get("labels") or {}).get("host", "")) + "|" +
            str(a.get("startsAt", ""))
        )))
    raw = f"{payload.get('status', 'firing')}|{','.join(sorted(parts))}"
    return hashlib.sha256(raw.encode()).hexdigest()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        return

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(n) or b"{}")
            key = dedup_key(payload)
            now = time.monotonic()
            with_key = _seen.get(key)
            if with_key is not None and now - with_key < DEDUP_TTL:
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                return
            _seen[key] = now
            if len(_seen) > 1000:
                cutoff = now - max(DEDUP_TTL, 300)
                for k, ts in list(_seen.items()):
                    if ts < cutoff:
                        _seen.pop(k, None)
            for msg in build_messages(payload):
                send(msg)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"ok")
        except Exception as e:
            print("bad alert:", e, flush=True)
            self.send_response(400)
            self.end_headers()


if __name__ == "__main__":
    HTTPServer((HOST, int(PORT)), Handler).serve_forever()
