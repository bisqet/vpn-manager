#!/usr/bin/env python3
"""Synthetic 3x-ui sqlite for adopted-subscriber-lifecycle import probe."""
from __future__ import annotations

import json
import os
import sqlite3

DB_PATH = os.environ.get("ADOPTED_PANEL_DB", "/root/3x-ui/db/x-ui.db")

VISION_SETTINGS = {
    "clients": [
        {
            "id": "11111111-1111-4111-8111-111111111111",
            "flow": "xtls-rprx-vision",
            "email": "test@example.com",
            "limitIp": 2,
            "totalGB": 0,
            "expiryTime": 0,
            "enable": True,
            "tgId": "",
            "subId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "comment": "live-imported",
            "reset": 0,
            "created_at": 1700000000000,
            "updated_at": 1700000100000,
            "resetDay": 0,
            "resetMax": 0,
            "resetWeekday": 0,
        },
        {
            "id": "11111111-1111-4111-8111-111111111112",
            "flow": "xtls-rprx-vision",
            "email": "test-vision2@example.com",
            "limitIp": 2,
            "totalGB": 0,
            "expiryTime": 0,
            "enable": True,
            "tgId": "",
            "subId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "comment": "live-imported-2",
            "reset": 0,
        },
    ],
    "decryption": "none",
    "fallbacks": [],
}

XHTTP_SETTINGS = {
    "clients": [
        {
            "id": "22222222-3333-4444-5555-666666666666",
            "email": "foreign-xhttp@example.com",
            "limitIp": 0,
            "totalGB": 0,
            "expiryTime": 0,
            "enable": True,
            "tgId": "",
            "subId": "cccccccccccccccccccccccccccccccc",
            "comment": "foreign",
            "reset": 0,
        }
    ],
    "decryption": "none",
    "fallbacks": [{"dest": "880", "xver": 0}],
}

VISION_STREAM = {
    "network": "tcp",
    "security": "reality",
    "realitySettings": {
        "show": False,
        "dest": "yahoo.com:443",
        "xver": 0,
        "serverNames": ["yahoo.com"],
        "privateKey": "syntheticPrivateKeyBase64==",
        "shortIds": ["abcd1234"],
    },
}

XHTTP_STREAM = {
    "network": "xhttp",
    "security": "tls",
    "tlsSettings": {"serverName": "exit.example", "alpn": ["h2", "http/1.1"]},
    "xhttpSettings": {"path": "/xhttp-adopted", "mode": "auto"},
}


def main() -> None:
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    if os.path.isfile(DB_PATH):
        os.remove(DB_PATH)
    con = sqlite3.connect(DB_PATH)
    cur = con.cursor()
    cur.execute(
        """CREATE TABLE inbounds (
        id INTEGER PRIMARY KEY,
        user_id INTEGER,
        up INTEGER,
        down INTEGER,
        total INTEGER,
        remark TEXT,
        enable INTEGER,
        expiry_time INTEGER,
        listen TEXT,
        port INTEGER,
        protocol TEXT,
        settings TEXT,
        stream_settings TEXT,
        tag TEXT,
        sniffing TEXT,
        allocate TEXT
    )"""
    )
    cur.execute(
        """CREATE TABLE clients (
        id INTEGER PRIMARY KEY,
        inbound_id INTEGER,
        enable INTEGER,
        email TEXT,
        uuid TEXT,
        sub_id TEXT,
        up INTEGER,
        down INTEGER,
        expiry_time INTEGER,
        total INTEGER,
        reset INTEGER,
        flow TEXT
    )"""
    )
    cur.execute(
        """CREATE TABLE client_inbounds (
        id INTEGER PRIMARY KEY,
        client_id INTEGER,
        inbound_id INTEGER
    )"""
    )
    cur.executemany(
        "INSERT INTO inbounds (id, user_id, up, down, total, remark, enable, expiry_time, listen, port, protocol, settings, stream_settings, tag, sniffing, allocate) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (
                1,
                1,
                0,
                0,
                0,
                "vpnmgr-vision",
                1,
                0,
                "",
                9443,
                "vless",
                json.dumps(VISION_SETTINGS),
                json.dumps(VISION_STREAM),
                "live-vision",
                "{}",
                "{}",
            ),
            (
                2,
                1,
                0,
                0,
                0,
                "vpnmgr-xhttp",
                1,
                0,
                "",
                8443,
                "vless",
                json.dumps(XHTTP_SETTINGS),
                json.dumps(XHTTP_STREAM),
                "live-xhttp",
                "{}",
                "{}",
            ),
        ],
    )
    cur.executemany(
        "INSERT INTO clients (id, inbound_id, enable, email, uuid, sub_id, up, down, expiry_time, total, reset, flow) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            (10, 1, 1, "test@example.com", "11111111-1111-4111-8111-111111111111", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 0, 0, 0, 0, 0, "xtls-rprx-vision"),
            (11, 1, 1, "test-vision2@example.com", "11111111-1111-4111-8111-111111111112", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 0, 0, 0, 0, 0, "xtls-rprx-vision"),
        ],
    )
    cur.executemany(
        "INSERT INTO client_inbounds (id, client_id, inbound_id) VALUES (?,?,?)",
        [(1, 10, 1), (2, 11, 1)],
    )
    con.commit()
    con.close()
    print("seed-adopted-panel-db ok:", DB_PATH)


if __name__ == "__main__":
    main()