#!/usr/bin/env python3
"""KOSATKA monitoring front on :80.
- requests with path /probe... are reverse-proxied to the local blackbox exporter
  (127.0.0.1:9116) so Prometheus can use a single firewall-friendly port;
- everything else is a minimal HTTP forward proxy (absolute-form GET / CONNECT)
  used as Prometheus `proxy_url` for remote node_exporter scrapes.
"""
import socket
import socketserver
import sys
import threading
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

# On exit3 the DNAT rules for these relay entry ports live in PREROUTING and
# do not match locally-originated connections. Rewrite the blackbox target to
# the same backend the relay forwards to, so the probe measures the real path
# while Prometheus keeps the original instance label.
SELF_RELAY_TARGETS = {
    'exit3.kosatka.tech:32043': '62.133.63.41:2443',
    'exit3.kosatka.tech:32053': '62.133.63.41:2053',
    'exit3.kosatka.tech:32063': '132.243.160.174:443',
    'exit3.kosatka.tech:32064': '62.133.61.239:443',
    'exit3.kosatka.tech:32065': '132.243.160.174:2053',
    '31.57.28.250:32043': '62.133.63.41:2443',
    '31.57.28.250:32053': '62.133.63.41:2053',
    '31.57.28.250:32063': '132.243.160.174:443',
    '31.57.28.250:32064': '62.133.61.239:443',
    '31.57.28.250:32065': '132.243.160.174:2053',
}


def pipe(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def read_head(rfile):
    req = rfile.readline(65536)
    if not req:
        return None, []
    headers = []
    while True:
        line = rfile.readline(65536)
        if not line or line in (b'\r\n', b'\n'):
            break
        headers.append(line)
    return req, headers


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        req, headers = read_head(self.rfile)
        if req is None:
            return
        try:
            method, target, version = req.decode('latin1').split('\r\n', 1)[0].split(' ', 2)
        except ValueError:
            return

        if target.startswith('/probe'):
            target = self.rewrite_probe(target)
            self.reverse('127.0.0.1', 9116, method, target, version, headers)
            return

        if method.upper() == 'CONNECT':
            host, _, port = target.partition(':')
            self.tunnel(host, int(port or 443))
            return

        if target.startswith('http://'):
            hostport, _, path = target[7:].partition('/')
            path = '/' + path
        else:
            host = ''
            for h in headers:
                if h.lower().startswith(b'host:'):
                    host = h.split(b':', 1)[1].strip().decode('latin1')
            hostport = host
            path = target
        host, _, port = hostport.partition(':')
        self.forward(host, int(port or 80), method, path, version, headers)

    def rewrite_probe(self, path):
        try:
            u = urlsplit(path)
            pairs = parse_qsl(u.query, keep_blank_values=True)
            changed = False
            out = []
            for k, v in pairs:
                if k == 'target' and v in SELF_RELAY_TARGETS:
                    v = SELF_RELAY_TARGETS[v]
                    changed = True
                out.append((k, v))
            if changed:
                return urlunsplit((u.scheme, u.netloc, u.path, urlencode(out), u.fragment))
        except Exception:
            pass
        return path

    def reverse(self, host, port, method, path, version, headers):
        try:
            upstream = socket.create_connection((host, port), timeout=10)
        except OSError:
            self.wfile.write(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
            return
        out = [f'{method} {path} {version}\r\n'.encode('latin1')]
        out += headers
        out.append(b'Connection: close\r\n\r\n')
        upstream.sendall(b''.join(out))
        self.stream(upstream)

    def forward(self, host, port, method, path, version, headers):
        try:
            upstream = socket.create_connection((host, port), timeout=10)
        except OSError:
            self.wfile.write(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
            return
        out = [f'{method} {path} {version}\r\n'.encode('latin1')]
        out += [h for h in headers if not h.lower().startswith(b'connection:') and not h.lower().startswith(b'proxy-connection:')]
        out.append(b'Connection: close\r\n\r\n')
        upstream.sendall(b''.join(out))
        self.stream(upstream)

    def stream(self, upstream):
        try:
            while True:
                data = upstream.recv(65536)
                if not data:
                    break
                self.wfile.write(data)
                self.wfile.flush()
        except OSError:
            pass
        finally:
            upstream.close()

    def tunnel(self, host, port):
        try:
            upstream = socket.create_connection((host, port), timeout=10)
        except OSError:
            self.wfile.write(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
            return
        self.wfile.write(b'HTTP/1.1 200 Connection Established\r\n\r\n')
        self.wfile.flush()
        t = threading.Thread(target=pipe, args=(self.connection, upstream), daemon=True)
        t.start()
        pipe(upstream, self.connection)
        upstream.close()


class Server(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 80
    with Server(('0.0.0.0', port), Handler) as srv:
        srv.serve_forever()
