#!/usr/bin/env python3
"""E2E sink: records HTTP GETs on a marker port (entry foreign-egress leak detection)."""
from __future__ import annotations

import json
import http.server
import socketserver
import sys
import threading

_hits: list[str] = []
_lock = threading.Lock()


class SinkHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path.rstrip("/") in ("", "/"):
            with _lock:
                payload = {"count": len(_hits), "paths": list(_hits)}
            body = json.dumps(payload).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path.startswith("/reset"):
            with _lock:
                _hits.clear()
            self.send_response(204)
            self.end_headers()
            return
        with _lock:
            _hits.append(self.path or "/")
        body = b"ENTRY_FOREIGN_LEAK"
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
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 19981
    bind = sys.argv[2] if len(sys.argv) > 2 else "0.0.0.0"
    with ReuseHTTPServer((bind, port), SinkHandler) as httpd:
        httpd.serve_forever()


if __name__ == "__main__":
    main()