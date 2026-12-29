"""SQLite storage: users and sessions, Pine scripts, per-user documents (workspace,
watchlist), alerts and alert events, and symbols added from search."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import seed

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    email TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created REAL NOT NULL,
    expires REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS scripts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS symbols (
    ticker TEXT PRIMARY KEY,
    data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    data TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    error TEXT,
    state TEXT NOT NULL DEFAULT '{}',
    fire_count INTEGER NOT NULL DEFAULT 0,
    last_fired REAL,
    created REAL NOT NULL,
    updated REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS alerts_user ON alerts(user_id);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_id TEXT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    time REAL NOT NULL,
    name TEXT NOT NULL,
    symbol TEXT NOT NULL,
    message TEXT NOT NULL,
    price REAL,
    delivery TEXT NOT NULL DEFAULT '{}',
    seen INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS events_user ON events(user_id, id);
CREATE TABLE IF NOT EXISTS oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    secret_hash TEXT,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT,
    expires REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_grants (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    resource TEXT,
    created REAL NOT NULL,
    last_used REAL
);
CREATE INDEX IF NOT EXISTS oauth_grants_user ON oauth_grants(user_id);
CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    expires REAL NOT NULL,
    used REAL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens(grant_id);
"""


class Store:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        with self._lock:
            self._db.executescript(SCHEMA)
            self._migrate()
        self._seed()

    # ----- plumbing -----
    # One connection is shared by every thread: execute AND fetch under the lock.
    def _x(self, sql: str, args: tuple = ()) -> sqlite3.Cursor:
        with self._lock:
            return self._db.execute(sql, args)

    def _one(self, sql: str, args: tuple = ()) -> dict | None:
        with self._lock:
            r = self._db.execute(sql, args).fetchone()
        return dict(r) if r else None

    def _all(self, sql: str, args: tuple = ()) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, args).fetchall()]

    def _scalar(self, sql: str, args: tuple = ()) -> int:
        with self._lock:
            return self._db.execute(sql, args).fetchone()[0]

    def _migrate(self) -> None:
        cols = {r["name"] for r in self._db.execute("PRAGMA table_info(scripts)")}
        if "owner_id" not in cols:  # databases from the single-user version
            self._db.execute("ALTER TABLE scripts ADD COLUMN owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE")
        if "shared" not in cols:
            self._db.execute("ALTER TABLE scripts ADD COLUMN shared INTEGER NOT NULL DEFAULT 0")

    def _seed(self) -> None:
        # Examples belong to nobody and are shared read-only with every user.
        def add(scripts: list[tuple[str, str]]) -> None:
            for name, source in scripts:
                if self._scalar("SELECT COUNT(*) FROM scripts WHERE name = ? AND owner_id IS NULL", (name,)):
                    continue
                sid = self.script_create(None, name, source)["id"]
                self._x("UPDATE scripts SET shared = 1 WHERE id = ?", (sid,))

        version = self.kv_get("_seeded")
        if version is None:
            add(seed.DEFAULT_SCRIPTS)
        if version in (None, "1", "2"):  # v1 data is claimed by the first admin at setup
            add(seed.SCREENER_SCRIPTS)
            self.kv_put("_seeded", "3")

    # ----- users -----
    def user_count(self) -> int:
        return self._scalar("SELECT COUNT(*) FROM users")

    def user_create(self, username: str, password_hash: str, is_admin: bool, email: str | None = None) -> dict:
        cur = self._x(
            "INSERT INTO users (username, password_hash, email, is_admin, created) VALUES (?, ?, ?, ?, ?)",
            (username, password_hash, email, int(is_admin), time.time()),
        )
        return self.user_get(cur.lastrowid)  # type: ignore[arg-type,return-value]

    def user_get(self, uid: int) -> dict | None:
        return self._one("SELECT * FROM users WHERE id = ?", (uid,))

    def user_by_name(self, username: str) -> dict | None:
        return self._one("SELECT * FROM users WHERE username = ?", (username,))

    def users_list(self) -> list[dict]:
        return self._all("SELECT * FROM users ORDER BY username COLLATE NOCASE")

    def user_update(self, uid: int, **fields: Any) -> dict | None:
        allowed = {"password_hash", "email", "is_admin", "disabled"}
        sets = [(k, v) for k, v in fields.items() if k in allowed]
        if sets:
            self._x(f"UPDATE users SET {', '.join(f'{k} = ?' for k, _ in sets)} WHERE id = ?", (*[v for _, v in sets], uid))
        return self.user_get(uid)

    def user_delete(self, uid: int) -> None:
        self._x("DELETE FROM users WHERE id = ?", (uid,))
        self._x("DELETE FROM kv WHERE key LIKE ?", (f"u:{uid}:%",))

    def admin_count(self) -> int:
        return self._scalar("SELECT COUNT(*) FROM users WHERE is_admin = 1 AND disabled = 0")

    def claim_orphans(self, uid: int) -> None:
        """Give data from the single-user version to the first admin."""
        self._x("UPDATE scripts SET shared = 1 WHERE owner_id IS NULL AND name LIKE '%(example)'")
        self._x("UPDATE scripts SET owner_id = ? WHERE owner_id IS NULL AND shared = 0", (uid,))
        for old, new in (("watchlist", f"u:{uid}:watchlist"), ("state:workspace", f"u:{uid}:state:workspace")):
            v = self.kv_get(old)
            if v is not None and self.kv_get(new) is None:
                self.kv_put(new, v)
            self.kv_delete(old)

    # ----- sessions -----
    def session_create(self, token_hash: str, uid: int, ttl: float) -> None:
        now = time.time()
        self._x("INSERT INTO sessions (token_hash, user_id, created, expires) VALUES (?, ?, ?, ?)", (token_hash, uid, now, now + ttl))

    def session_user(self, token_hash: str, ttl: float) -> dict | None:
        now = time.time()
        row = self._one(
            "SELECT u.*, s.expires AS s_expires FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
            (token_hash,),
        )
        if not row or row["s_expires"] < now:
            if row:
                self.session_delete(token_hash)
            return None
        if row["s_expires"] - now < ttl - 3600:  # sliding expiry, refreshed at most hourly
            self._x("UPDATE sessions SET expires = ? WHERE token_hash = ?", (now + ttl, token_hash))
        return row

    def session_delete(self, token_hash: str) -> None:
        self._x("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))

    def sessions_delete_user(self, uid: int, keep: str | None = None) -> None:
        self._x("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", (uid, keep or ""))

    def sessions_purge(self) -> None:
        self._x("DELETE FROM sessions WHERE expires < ?", (time.time(),))

    # ----- OAuth (MCP connector) -----
    def oauth_client_create(self, name: str, redirect_uris: list[str], secret_hash: str | None) -> dict:
        cid = "pc_" + uuid.uuid4().hex
        self._x(
            "INSERT INTO oauth_clients (id, name, redirect_uris, secret_hash, created) VALUES (?, ?, ?, ?, ?)",
            (cid, name, json.dumps(redirect_uris), secret_hash, time.time()),
        )
        return self.oauth_client(cid)  # type: ignore[return-value]

    def oauth_client(self, cid: str) -> dict | None:
        r = self._one("SELECT * FROM oauth_clients WHERE id = ?", (cid,))
        if r:
            r["redirect_uris"] = json.loads(r["redirect_uris"])
        return r

    def oauth_code_create(self, code_hash: str, client_id: str, uid: int, redirect_uri: str, challenge: str,
                          scope: str, resource: str | None, ttl: float) -> None:
        self._x(
            "INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, challenge, scope, resource, expires) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (code_hash, client_id, uid, redirect_uri, challenge, scope, resource, time.time() + ttl),
        )

    def oauth_code_take(self, code_hash: str) -> dict | None:
        """A code works once: fetch and delete in one step."""
        with self._lock:
            r = self._one("SELECT * FROM oauth_codes WHERE code_hash = ?", (code_hash,))
            self._x("DELETE FROM oauth_codes WHERE code_hash = ?", (code_hash,))
        return r if r and r["expires"] >= time.time() else None

    def oauth_grant_create(self, client_id: str, uid: int, scope: str, resource: str | None) -> str:
        gid = uuid.uuid4().hex[:16]
        now = time.time()
        self._x(
            "INSERT INTO oauth_grants (id, client_id, user_id, scope, resource, created, last_used) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (gid, client_id, uid, scope, resource, now, now),
        )
        return gid

    def oauth_grants_for(self, uid: int) -> list[dict]:
        return self._all(
            "SELECT g.id, g.scope, g.created, g.last_used, c.name AS client, c.redirect_uris FROM oauth_grants g "
            "JOIN oauth_clients c ON c.id = g.client_id WHERE g.user_id = ? ORDER BY g.created DESC",
            (uid,),
        )

    def oauth_grant_delete(self, gid: str, uid: int | None = None) -> bool:
        if uid is None:
            return self._x("DELETE FROM oauth_grants WHERE id = ?", (gid,)).rowcount > 0
        return self._x("DELETE FROM oauth_grants WHERE id = ? AND user_id = ?", (gid, uid)).rowcount > 0

    def oauth_grant_touch(self, gid: str) -> None:
        self._x("UPDATE oauth_grants SET last_used = ? WHERE id = ?", (time.time(), gid))

    def oauth_token_create(self, token_hash: str, gid: str, kind: str, ttl: float) -> None:
        self._x(
            "INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires) VALUES (?, ?, ?, ?)",
            (token_hash, gid, kind, time.time() + ttl),
        )

    def oauth_token(self, token_hash: str, kind: str) -> dict | None:
        """The token with its grant, client and user; None if unknown or expired."""
        r = self._one(
            "SELECT t.grant_id, t.expires, t.used, g.client_id, g.user_id, g.scope, g.resource, g.last_used, "
            "u.username, u.disabled FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id "
            "JOIN users u ON u.id = g.user_id WHERE t.token_hash = ? AND t.kind = ?",
            (token_hash, kind),
        )
        return r if r and r["expires"] >= time.time() else None

    def oauth_token_use(self, token_hash: str) -> bool:
        """Mark a refresh token used (rotation); False if it already was."""
        return self._x(
            "UPDATE oauth_tokens SET used = ? WHERE token_hash = ? AND used IS NULL", (time.time(), token_hash)
        ).rowcount > 0

    def oauth_token_delete(self, token_hash: str) -> None:
        self._x("DELETE FROM oauth_tokens WHERE token_hash = ?", (token_hash,))

    def oauth_purge(self) -> None:
        now = time.time()
        self._x("DELETE FROM oauth_codes WHERE expires < ?", (now,))
        # Rotated refresh tokens are kept a day, to spot one being replayed.
        self._x("DELETE FROM oauth_tokens WHERE expires < ? OR (used IS NOT NULL AND used < ?)", (now, now - 86400))
        self._x("DELETE FROM oauth_grants WHERE id NOT IN (SELECT grant_id FROM oauth_tokens)")
        # Every new connection registers a client: drop those that never got (or lost) a grant.
        self._x(
            "DELETE FROM oauth_clients WHERE created < ? AND id NOT IN (SELECT client_id FROM oauth_grants)",
            (now - 86400,),
        )

    # ----- scripts -----
    _SCRIPT_COLS = (
        "s.id, s.name, s.source, s.created, s.updated, s.owner_id, s.shared, "
        "COALESCE(u.username, 'Examples') AS owner"
    )

    def scripts_visible(self, uid: int) -> list[dict]:
        return self._all(
            f"SELECT {self._SCRIPT_COLS} FROM scripts s LEFT JOIN users u ON u.id = s.owner_id "
            "WHERE s.owner_id = ? OR s.shared = 1 ORDER BY (s.owner_id = ?) DESC, s.name COLLATE NOCASE",
            (uid, uid),
        )

    def script_get(self, sid: str) -> dict | None:
        return self._one(f"SELECT {self._SCRIPT_COLS} FROM scripts s LEFT JOIN users u ON u.id = s.owner_id WHERE s.id = ?", (sid,))

    def script_create(self, owner: int | None, name: str, source: str, shared: bool = False) -> dict:
        now = time.time()
        sid = uuid.uuid4().hex[:12]
        self._x(
            "INSERT INTO scripts (id, name, source, created, updated, owner_id, shared) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (sid, name, source, now, now, owner, int(shared)),
        )
        return self.script_get(sid)  # type: ignore[return-value]

    def script_update(self, sid: str, name: str, source: str, shared: bool) -> dict | None:
        self._x(
            "UPDATE scripts SET name = ?, source = ?, shared = ?, updated = ? WHERE id = ?",
            (name, source, int(shared), time.time(), sid),
        )
        return self.script_get(sid)

    def script_delete(self, sid: str) -> None:
        self._x("DELETE FROM scripts WHERE id = ?", (sid,))

    # ----- key/value -----
    def kv_get(self, key: str) -> str | None:
        r = self._one("SELECT value FROM kv WHERE key = ?", (key,))
        return r["value"] if r else None

    def kv_get_rev(self, key: str) -> tuple[str, int] | None:
        """Value and revision (the last write's time in ms) — how devices tell a newer copy."""
        r = self._one("SELECT value, updated FROM kv WHERE key = ?", (key,))
        return (r["value"], int(r["updated"] * 1000)) if r else None

    def kv_rev(self, key: str) -> int | None:
        r = self._one("SELECT updated FROM kv WHERE key = ?", (key,))
        return int(r["updated"] * 1000) if r else None

    def kv_put(self, key: str, value: str) -> None:
        self._x(
            "INSERT INTO kv (key, value, updated) VALUES (?, ?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated",
            (key, value, time.time()),
        )

    def kv_delete(self, key: str) -> None:
        self._x("DELETE FROM kv WHERE key = ?", (key,))

    # ----- user-added symbols (shared index) -----
    def symbols_added(self) -> list[dict]:
        return [json.loads(r["data"]) for r in self._all("SELECT data FROM symbols")]

    def symbol_add(self, desc: dict) -> None:
        self._x(
            "INSERT INTO symbols (ticker, data) VALUES (?, ?) ON CONFLICT(ticker) DO UPDATE SET data = excluded.data",
            (desc["ticker"], json.dumps(desc)),
        )

    # ----- alerts -----
    @staticmethod
    def _alert_row(r: dict) -> dict:
        out = json.loads(r.pop("data"))
        out.update(r)
        out["state"] = json.loads(out.get("state") or "{}")
        return out

    def alerts_for(self, uid: int) -> list[dict]:
        return [self._alert_row(r) for r in self._all("SELECT * FROM alerts WHERE user_id = ? ORDER BY created DESC", (uid,))]

    def alerts_active(self) -> list[dict]:
        rows = self._all(
            "SELECT a.* FROM alerts a JOIN users u ON u.id = a.user_id WHERE a.status = 'active' AND u.disabled = 0"
        )
        return [self._alert_row(r) for r in rows]

    def alert_get(self, aid: str) -> dict | None:
        r = self._one("SELECT * FROM alerts WHERE id = ?", (aid,))
        return self._alert_row(r) if r else None

    def alert_save(self, uid: int, aid: str | None, data: dict, status: str = "active") -> dict:
        now = time.time()
        if aid is None:
            aid = uuid.uuid4().hex[:12]
            self._x(
                "INSERT INTO alerts (id, user_id, data, status, state, created, updated) VALUES (?, ?, ?, ?, '{}', ?, ?)",
                (aid, uid, json.dumps(data), status, now, now),
            )
        else:
            # An edited alert starts over: new conditions, fresh engine state.
            self._x(
                "UPDATE alerts SET data = ?, status = ?, error = NULL, state = '{}', created = ?, updated = ? WHERE id = ?",
                (json.dumps(data), status, now, now, aid),
            )
        return self.alert_get(aid)  # type: ignore[return-value]

    def alert_set_status(self, aid: str, status: str, error: str | None = None) -> None:
        self._x("UPDATE alerts SET status = ?, error = ?, updated = ? WHERE id = ?", (status, error, time.time(), aid))

    def alert_set_state(self, aid: str, state: dict) -> None:
        self._x("UPDATE alerts SET state = ? WHERE id = ?", (json.dumps(state), aid))

    def alert_fired(self, aid: str, state: dict | None) -> None:
        self._x(
            "UPDATE alerts SET fire_count = fire_count + 1, last_fired = ?, state = COALESCE(?, state) WHERE id = ?",
            (time.time(), json.dumps(state) if state is not None else None, aid),
        )

    def alert_delete(self, aid: str) -> None:
        self._x("DELETE FROM alerts WHERE id = ?", (aid,))

    # ----- events -----
    def event_add(self, uid: int, alert_id: str | None, name: str, symbol: str, message: str, price: float | None) -> int:
        cur = self._x(
            "INSERT INTO events (alert_id, user_id, time, name, symbol, message, price) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (alert_id, uid, time.time(), name, symbol, message, price),
        )
        return cur.lastrowid  # type: ignore[return-value]

    def event_delivery(self, eid: int, delivery: dict) -> None:
        self._x("UPDATE events SET delivery = ? WHERE id = ?", (json.dumps(delivery), eid))

    def events_for(self, uid: int, after: int = 0, limit: int = 200) -> list[dict]:
        rows = self._all(
            "SELECT * FROM events WHERE user_id = ? AND id > ? ORDER BY id DESC LIMIT ?", (uid, after, limit)
        )
        for r in rows:
            r["delivery"] = json.loads(r["delivery"] or "{}")
        return rows

    def events_mark_seen(self, uid: int) -> None:
        self._x("UPDATE events SET seen = 1 WHERE user_id = ?", (uid,))

    def events_clear(self, uid: int) -> None:
        self._x("DELETE FROM events WHERE user_id = ?", (uid,))

    def events_unseen(self, uid: int) -> int:
        return self._scalar("SELECT COUNT(*) FROM events WHERE user_id = ? AND seen = 0", (uid,))

    def events_trim(self, keep: int = 1000) -> None:
        self._x(
            "DELETE FROM events WHERE id IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER "
            "(PARTITION BY user_id ORDER BY id DESC) AS rn FROM events) WHERE rn > ?)",
            (keep,),
        )
