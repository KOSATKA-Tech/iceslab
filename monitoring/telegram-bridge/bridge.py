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

ALERT_ICONS = {
    "NodeExporterDown": "📡",
    "VpnServiceDown": "🛰️",
    "VpnCoreProcessDown": "⚙️",
    "VpnEndpointProbeFailed": "🧪",
    "PanelHealthDown": "🖥️",
    "BotContainerDown": "🤖",
    "HighCpuSteal": "🔥",
    "HighCpuUsage": "🔥",
    "HighLoadAverage": "📈",
    "LowMemoryAvailable": "🧠",
    "DiskAlmostFull": "💾",
}
SEVERITY_STYLE = {
    "critical": ("🔴", "CRITICAL"),
    "warning": ("🟠", "WARNING"),
    "info": ("🔵", "INFO"),
}
SEVERITY_RANK = {"info": 0, "warning": 1, "critical": 2}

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


def fmt_duration(seconds: float) -> str:
    seconds = max(0, int(round(seconds)))
    if seconds < 60:
        return f"{seconds}с"
    minutes, sec = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes}м" if sec == 0 else f"{minutes}м {sec:02d}с"
    hours, minutes = divmod(minutes, 60)
    if hours < 24:
        return f"{hours}ч {minutes:02d}м"
    days, hours = divmod(hours, 24)
    return f"{days}д {hours:02d}ч"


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


def render_alert(alert: dict, overall_status: str, now: datetime) -> str:
    labels = alert.get("labels") or {}
    ann = alert.get("annotations") or {}
    name = str(labels.get("alertname") or "KOSATKA alert")
    icon = ALERT_ICONS.get(name, "⚠️")
    title = ann.get("summary") or name
    desc = ann.get("description") or ""
    host_label, host_raw = host_display(labels)
    starts = parse_ts(alert.get("startsAt"))
    ends = parse_ts(alert.get("endsAt"))
    resolved = overall_status == "resolved" or alert.get("status") == "resolved"

    lines = [f"{icon} <b>{esc(title)}</b>"]
    node_line = f"📍 Узел: <b>{esc(host_label)}</b>"
    if host_raw and host_raw.lower() not in HOST_LABELS:
        node_line += f" (<code>{esc(host_raw)}</code>)"
    lines.append(node_line)
    if desc:
        lines.append(f"📝 {esc(desc)}")
    if starts:
        finish = ends if resolved and ends else now
        if resolved and not ends:
            finish = now
        lines.append(f"⏱ Длительность: <b>{fmt_duration((finish - starts).total_seconds())}</b>")
        lines.append(f"🕒 Начало: {fmt_time(starts)} ({TZ_NAME})")
        if resolved and ends:
            lines.append(f"🏁 Завершено: {fmt_time(ends)} ({TZ_NAME})")
    lines.append(f"<code>{esc(name)}</code>")
    return "\n".join(lines)


def build_messages(payload: dict) -> list[str]:
    status = str(payload.get("status") or "firing").lower()
    alerts = payload.get("alerts") or []
    if not alerts:
        return []
    now = datetime.now(timezone.utc)
    resolved = status == "resolved"
    if resolved:
        header_icon, level = "✅", "RECOVERED"
        title = "Инцидент закрыт"
    else:
        severity = "warning"
        for a in alerts:
            s = str((a.get("labels") or {}).get("severity") or "warning").lower()
            if SEVERITY_RANK.get(s, 1) > SEVERITY_RANK.get(severity, 1):
                severity = s
        header_icon, level = SEVERITY_STYLE.get(severity, ("🟠", "WARNING"))
        title = "Активный инцидент"

    common = payload.get("commonLabels") or {}
    group_host = common.get("host") or payload.get("groupLabels", {}).get("host")
    group_line = ""
    if group_host and len(alerts) > 1:
        group_line = f"\n📍 Группа: <b>{esc(host_display({'host': group_host})[0])}</b>"

    header = (
        "🛡️ <b>KOSATKA VPN</b>\n"
        f"{header_icon} <b>{level}</b> · {title}"
        f"{group_line}\n"
        f"🕒 {fmt_time(now)} ({TZ_NAME})"
    )
    blocks = [render_alert(a, status, now) for a in alerts]
    footer = f"🧩 Алертов в уведомлении: {len(alerts)}"
    messages: list[str] = []
    current = header
    for block in blocks:
        candidate = current + "\n\n" + block
        if len(candidate) > 3900 and current != header:
            messages.append(current)
            current = header + "\n\n" + block
        else:
            current = candidate
    candidate = current + "\n\n" + footer
    if len(candidate) <= 4096:
        messages.append(candidate)
    else:
        messages.append(current[:3800] + "\n\n…")
    return messages


def send(text: str) -> None:
    url = f"https://api.telegram.org/bot{TOKEN}/sendMessage"
    body = json.dumps({
        "chat_id": CHAT_ID,
        "text": text[:4096],
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
    }).encode()
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=15) as resp:
                resp.read()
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
