#!/usr/bin/env python3
"""Minimal DNS logger (UDP) + HTTP /dns-probe for entry DNS leak detection in e2e."""
from __future__ import annotations

import http.server
import socket
import socketserver
import struct
import sys
import threading

_queries: list[str] = []
_lock = threading.Lock()
_DNS_PORT = 5353
_HTTP_PORT = 19982


def _read_name(data: bytes, offset: int) -> tuple[str, int]:
    labels: list[str] = []
    while True:
        if offset >= len(data):
            break
        length = data[offset]
        if length == 0:
            offset += 1
            break
        if length & 0xC0:
            offset += 2
            break
        offset += 1
        labels.append(data[offset : offset + length].decode(errors="replace"))
        offset += length
    return ".".join(labels), offset


def dns_loop() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("0.0.0.0", _DNS_PORT))
    while True:
        data, _addr = sock.recvfrom(4096)
        if len(data) < 12:
            continue
        try:
            qname, _ = _read_name(data, 12)
        except Exception:
            qname = "?"
        with _lock:
            _queries.append(qname)


class ProbeHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path.startswith("/dns-probe/reset") or self.path.startswith("/dns-probe?reset"):
            with _lock:
                _queries.clear()
            self.send_response(204)
            self.end_headers()
            return
        if self.path.rstrip("/") != "/dns-probe":
            self.send_error(404)
            return
        with _lock:
            payload = {"count": len(_queries), "queries": list(_queries)}
        body = json_bytes(payload)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        return


def json_bytes(obj: object) -> bytes:
    import json

    return json.dumps(obj).encode()


class ReuseHTTPServer(socketserver.TCPServer):
    allow_reuse_address = True


def main() -> None:
    if len(sys.argv) >= 2:
        global _DNS_PORT, _HTTP_PORT
        _DNS_PORT = int(sys.argv[1])
        if len(sys.argv) >= 3:
            _HTTP_PORT = int(sys.argv[2])
    t = threading.Thread(target=dns_loop, daemon=True)
    t.start()
    with ReuseHTTPServer(("0.0.0.0", _HTTP_PORT), ProbeHandler) as httpd:
        httpd.serve_forever()


if __name__ == "__main__":
    main()