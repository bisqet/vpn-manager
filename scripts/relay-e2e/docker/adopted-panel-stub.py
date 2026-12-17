#!/usr/bin/env python3
"""Faithful minimal 3x-ui HTTP API stub for adopted-subscriber-lifecycle e2e."""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

STATE_PATH = os.environ.get("ADOPTED_PANEL_STATE", "/root/adopted-panel-http-state.json")
BIND = os.environ.get("ADOPTED_PANEL_BIND", "0.0.0.0")
PORT = int(os.environ.get("ADOPTED_PANEL_PORT", "2053"))
ADMIN_USER = os.environ.get("ADOPTED_PANEL_USER", "admin")
ADMIN_PASS = os.environ.get("ADOPTED_PANEL_PASS", "admin")
PANEL_CLIENT_API = os.environ.get("PANEL_CLIENT_API", "both").lower()


def load_state() -> dict[str, Any]:
    with open(STATE_PATH, encoding="utf-8") as f:
        return json.load(f)


def save_state(state: dict[str, Any]) -> None:
    tmp = f"{STATE_PATH}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
        f.write("\n")
    os.replace(tmp, STATE_PATH)


def init_state_from_db() -> None:
    if os.path.isfile(STATE_PATH):
        return
    import sqlite3

    db = os.environ.get("ADOPTED_PANEL_DB", "/root/3x-ui/db/x-ui.db")
    con = sqlite3.connect(db)
    cur = con.cursor()
    rows = cur.execute("SELECT * FROM inbounds").fetchall()
    cols = [d[0] for d in cur.description]
    inbounds = []
    for row in rows:
        rec = dict(zip(cols, row))
        for key in ("settings", "stream_settings", "sniffing", "allocate"):
            raw = rec.get(key)
            if isinstance(raw, str) and raw.strip().startswith("{"):
                try:
                    rec[key] = raw
                except json.JSONDecodeError:
                    pass
        inbounds.append(rec)
    con.close()
    save_state({"inbounds": inbounds})


class PanelHandler(BaseHTTPRequestHandler):
    server_version = "AdoptedPanelStub/1.0"

    def _read_json(self) -> Any:
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except json.JSONDecodeError:
            return None

    def _send_json(self, code: int, body: dict[str, Any], cookies: list[str] | None = None) -> None:
        payload = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        if cookies:
            for c in cookies:
                self.send_header("Set-Cookie", c)
        self.end_headers()
        self.wfile.write(payload)

    def _require_session(self) -> bool:
        cookie = self.headers.get("Cookie") or ""
        return "3x-ui=" in cookie

    def do_POST(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        if path.endswith("/login"):
            body = self._read_form_or_json()
            user = str(body.get("username") or "")
            passwd = str(body.get("password") or "")
            if user == ADMIN_USER and passwd == ADMIN_PASS:
                self._send_json(200, {"success": True, "msg": "ok"}, ["3x-ui=adopted-e2e-session; Path=/"])
            else:
                self._send_json(200, {"success": False, "msg": "bad credentials"})
            return

        if not self._require_session():
            self._send_json(401, {"success": False, "msg": "unauthorized"})
            return

        if path.endswith("/panel/api/clients/add"):
            if PANEL_CLIENT_API == "legacy":
                self._send_json(404, {"success": False, "msg": "v3 clients API disabled"})
                return
            payload = self._read_json() or {}
            inbound_ids = payload.get("inboundIds")
            if not isinstance(inbound_ids, list) or len(inbound_ids) < 1:
                self._send_json(200, {"success": False, "msg": "inboundIds required"})
                return
            if any(k in payload for k in ("id", "email")):
                self._send_json(200, {"success": False, "msg": "client object required"})
                return
            client = payload.get("client")
            if not isinstance(client, dict) or not client.get("id") or not client.get("email"):
                self._send_json(200, {"success": False, "msg": "client email is required"})
                return
            email = str(client.get("email"))
            err = self._email_conflict_error(email)
            if err:
                self._send_json(200, {"success": False, "msg": err})
                return
            for inbound_id in inbound_ids:
                self._mutate_clients(int(inbound_id), "add", client)
            self._send_json(200, {"success": True, "msg": "ok"})
            return

        m = re.match(r"^.*/panel/api/clients/update/([^/]+)$", path)
        if m:
            if PANEL_CLIENT_API == "legacy":
                self._send_json(404, {"success": False, "msg": "v3 clients API disabled"})
                return
            payload = self._read_json() or {}
            if not payload.get("id"):
                self._send_json(200, {"success": False, "msg": "client id required"})
                return
            email = urllib.parse.unquote(m.group(1))
            self._mutate_all_inbounds_by_email(email, "update", payload)
            self._send_json(200, {"success": True, "msg": "ok"})
            return

        m = re.match(r"^.*/panel/api/clients/del/([^/]+)$", path)
        if m:
            if PANEL_CLIENT_API == "legacy":
                self._send_json(404, {"success": False, "msg": "v3 clients API disabled"})
                return
            email = urllib.parse.unquote(m.group(1))
            self._mutate_all_inbounds_by_email(email, "del", {})
            self._send_json(200, {"success": True, "msg": "ok"})
            return

        if path.endswith("/panel/api/inbounds/addClient"):
            if PANEL_CLIENT_API == "v3":
                self._send_json(404, {"success": False, "msg": "legacy addClient disabled"})
                return
            payload = self._read_json() or {}
            inbound_id = int(payload.get("id"))
            settings_raw = payload.get("settings")
            if not isinstance(settings_raw, str):
                self._send_json(200, {"success": False, "msg": "legacy settings must be JSON string"})
                return
            settings = json.loads(settings_raw)
            if not isinstance(settings.get("clients"), list) or not settings["clients"]:
                self._send_json(200, {"success": False, "msg": "legacy settings.clients required"})
                return
            client = settings["clients"][0]
            email = str(client.get("email") or "")
            err = self._email_conflict_error(email)
            if err:
                self._send_json(200, {"success": False, "msg": err})
                return
            self._mutate_clients(inbound_id, "add", client)
            self._send_json(200, {"success": True, "msg": "ok"})
            return

        m = re.match(r"^.*/panel/api/inbounds/updateClient/([^/]+)$", path)
        if m:
            if PANEL_CLIENT_API == "v3":
                self._send_json(404, {"success": False, "msg": "legacy updateClient disabled"})
                return
            payload = self._read_json() or {}
            inbound_id = int(payload.get("id"))
            settings_raw = payload.get("settings")
            if not isinstance(settings_raw, str):
                self._send_json(200, {"success": False, "msg": "legacy settings must be JSON string"})
                return
            settings = json.loads(settings_raw)
            clients = settings.get("clients") if isinstance(settings, dict) else None
            client_obj = clients[0] if isinstance(clients, list) and clients else settings
            self._mutate_clients(inbound_id, "update", client_obj, client_key=m.group(1))
            self._send_json(200, {"success": True, "msg": "ok"})
            return

        m = re.match(r"^.*/panel/api/inbounds/delClient/([^/]+)$", path)
        if m:
            if PANEL_CLIENT_API == "v3":
                self._send_json(404, {"success": False, "msg": "legacy delClient disabled"})
                return
            payload = self._read_json() or {}
            inbound_id = int(payload.get("id"))
            self._mutate_clients(inbound_id, "del", {}, client_key=m.group(1))
            self._send_json(200, {"success": True, "msg": "ok"})
            return

        if path.endswith("/panel/api/server/restartXrayService"):
            with open("/tmp/adopted-panel-xray-restarted", "w", encoding="utf-8") as f:
                f.write("1\n")
            self._send_json(200, {"success": True, "msg": "restarted"})
            return

        self._send_json(404, {"success": False, "msg": f"unknown POST {path}"})

    def do_GET(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        if not self._require_session():
            self._send_json(401, {"success": False, "msg": "unauthorized"})
            return
        if path.endswith("/panel/api/inbounds/list"):
            state = load_state()
            self._send_json(200, {"success": True, "obj": state["inbounds"]})
            return
        self._send_json(404, {"success": False, "msg": f"unknown GET {path}"})

    def _read_form_or_json(self) -> dict[str, Any]:
        ctype = self.headers.get("Content-Type") or ""
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length) if length else b""
        if "application/json" in ctype:
            try:
                val = json.loads(raw.decode("utf-8"))
                return val if isinstance(val, dict) else {}
            except json.JSONDecodeError:
                return {}
        parsed = urllib.parse.parse_qs(raw.decode("utf-8"))
        return {k: (v[0] if v else "") for k, v in parsed.items()}

    def _email_conflict_error(self, email: str) -> str | None:
        if not email:
            return "email required"
        state = load_state()
        for inbound in state["inbounds"]:
            settings_raw = inbound.get("settings") or "{}"
            settings = json.loads(settings_raw) if isinstance(settings_raw, str) else dict(settings_raw)
            clients = settings.get("clients")
            if not isinstance(clients, list):
                continue
            for row in clients:
                if str(row.get("email") or "").lower() == email.lower():
                    return "email already in use"
        return None

    def _mutate_all_inbounds_by_email(self, email: str, op: str, client: dict[str, Any]) -> None:
        state = load_state()
        for inbound in state["inbounds"]:
            inbound_id = int(inbound.get("id") or 0)
            if not inbound_id:
                continue
            settings_raw = inbound.get("settings") or "{}"
            settings = json.loads(settings_raw) if isinstance(settings_raw, str) else dict(settings_raw)
            clients = settings.get("clients")
            if not isinstance(clients, list):
                continue
            if not any(str(row.get("email") or "") == email for row in clients):
                continue
            self._mutate_clients(inbound_id, op, client if op != "del" else {}, client_key=email)

    def _mutate_clients(
        self,
        inbound_id: int,
        op: str,
        client: dict[str, Any],
        client_key: str | None = None,
    ) -> None:
        state = load_state()
        for inbound in state["inbounds"]:
            if int(inbound.get("id") or 0) != inbound_id:
                continue
            settings_raw = inbound.get("settings") or "{}"
            settings = json.loads(settings_raw) if isinstance(settings_raw, str) else dict(settings_raw)
            clients = settings.get("clients")
            if not isinstance(clients, list):
                clients = []
            if op == "add":
                clients.append(client)
            elif op == "update":
                key = client_key or str(client.get("id") or client.get("email") or "")
                for i, row in enumerate(clients):
                    rid = str(row.get("id") or row.get("email") or "")
                    if rid == key or str(row.get("email") or "") == key:
                        clients[i] = {**row, **client}
                        break
            elif op == "del":
                key = client_key or ""
                clients = [
                    row
                    for row in clients
                    if str(row.get("id") or "") != key and str(row.get("email") or "") != key
                ]
            settings["clients"] = clients
            inbound["settings"] = json.dumps(settings, separators=(",", ":"))
            break
        save_state(state)

    def log_message(self, format: str, *args: object) -> None:
        return


def main() -> None:
    init_state_from_db()
    httpd = HTTPServer((BIND, PORT), PanelHandler)
    print(f"adopted-panel-stub listening on {BIND}:{PORT}", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()