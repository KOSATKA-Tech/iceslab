#!/usr/bin/env python3
"""Alertmanager webhook -> Telegram admin chat relay."""
import json
import os
import socket
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

TOKEN = os.environ["TELEGRAM_BOT_TOKEN"]
CHAT_ID = os.environ["TELEGRAM_CHAT_ID"]
HOST, PORT = os.environ.get("LISTEN_ADDR", "127.0.0.1:9099").rsplit(":", 1)

_orig_getaddrinfo = socket.getaddrinfo


def _ipv4_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    return _orig_getaddrinfo(host, port, socket.AF_INET, type, proto, flags)


socket.getaddrinfo = _ipv4_getaddrinfo


def send(text: str) -> None:
    url = f"https://api.telegram.org/bot{TOKEN}/sendMessage"
    body = json.dumps({"chat_id": CHAT_ID, "text": text[:3900], "disable_web_page_preview": True}).encode()
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
            urllib.request.urlopen(req, timeout=15).read()
            return
        except Exception as e:
            print(f"telegram send attempt {attempt + 1} failed: {e}", flush=True)
            time.sleep(2 * (attempt + 1))


def format_alert(a: dict, status: str) -> str:
    labels = a.get("labels") or {}
    ann = a.get("annotations") or {}
    icon = "RESOLVED" if status == "resolved" else labels.get("severity", "alert").upper()
    title = ann.get("summary") or labels.get("alertname", "KOSATKA alert")
    desc = ann.get("description", "")
    text = f"[{icon}] {title}"
    if desc:
        text += f"\n{desc}"
    return text


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        return

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(n) or b"{}")
            status = payload.get("status", "firing")
            alerts = payload.get("alerts") or []
            if alerts:
                msg = "\n\n".join(format_alert(a, status) for a in alerts[:10])
                if len(alerts) > 10:
                    msg += f"\n\n... and {len(alerts) - 10} more"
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
