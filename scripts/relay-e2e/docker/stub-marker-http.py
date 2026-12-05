#!/usr/bin/env python3
"""Minimal marker HTTP server with SO_REUSEADDR for e2e RU/foreign stubs."""
from __future__ import annotations

import http.server
import socketserver
import sys


class MarkerHandler(http.server.BaseHTTPRequestHandler):
    marker: str = "OK"

    def do_GET(self) -> None:
        body = self.marker.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        return


class ReuseHTTPServer(socketserver.TCPServer):
    allow_reuse_address = True


def main() -> None:
    if len(sys.argv) < 3:
        print("usage: stub-marker-http.py <marker> <port> [bind-host]", file=sys.stderr)
        raise SystemExit(2)
    marker = sys.argv[1]
    port = int(sys.argv[2])
    bind = sys.argv[3] if len(sys.argv) > 3 else "0.0.0.0"
    MarkerHandler.marker = marker
    with ReuseHTTPServer((bind, port), MarkerHandler) as httpd:
        httpd.serve_forever()


if __name__ == "__main__":
    main()