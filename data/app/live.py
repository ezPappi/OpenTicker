"""Live prices: one streaming connection to Yahoo Finance, shared by every browser and the
alert engine.

Yahoo pushes a price update for each subscribed symbol whenever it trades (real-time for US,
Toronto, Stockholm, Copenhagen, Helsinki, FX and crypto; Oslo arrives 15 minutes delayed).
The hub subscribes upstream only to symbols someone is looking at — open charts, watchlist,
symbols with alerts — and fans each update out to the clients that asked for it.

Clients talk to /api/stream (browsers, with their login cookie) or /api/internal/stream (the
alert engine, with the internal token) over a WebSocket:

    → {"op": "sub", "symbols": ["AAPL", "EQNR.OL"]}      ← {"type": "ticks", "d": [tick, …]}
    → {"op": "unsub", "symbols": ["AAPL"]}               ← {"type": "status", "live": true, …}

A tick is {"s": symbol, "p": price, "t": ms, "v": day volume, "c": change, "cp": change %,
"pc": previous close, "r": regular session?, "x": "pre"/"post" when not, "b"/"a": bid/ask
when Yahoo sends them, "dl": delay in minutes (Oslo)}.
"""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import os
import random
import time
from datetime import datetime
from typing import Any
from zoneinfo import ZoneInfo

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from . import auth, markets
from .state import INTERNAL_TOKEN, store

log = logging.getLogger("openticker.live")

YAHOO_URL = os.environ.get("OPENTICKER_STREAM_URL", "wss://streamer.finance.yahoo.com/?version=2")
# on | off. Demo mode has no Yahoo connection unless a stream URL is given (tests do that).
MODE = os.environ.get(
    "OPENTICKER_STREAM",
    "off" if os.environ.get("OPENTICKER_SOURCE", "").lower() == "demo" and "OPENTICKER_STREAM_URL" not in os.environ else "on",
).lower()
WHO = os.environ.get("OPENTICKER_STREAM_USERS", "all").lower()  # all | admins
MAX_PER_CLIENT = int(os.environ.get("OPENTICKER_STREAM_MAX_SYMBOLS", "400"))
MAX_UPSTREAM = int(os.environ.get("OPENTICKER_STREAM_MAX_UPSTREAM", "1500"))
HEARTBEAT_S = 15  # Yahoo drops symbols that aren't re-subscribed now and then
BATCH_S = 0.2  # coalesce bursts: at most five pushes a second per client
DELAYED = {".OL": 15}  # minutes, per Yahoo's exchange list

# Yahoo's PricingData.quote_type values for instruments with trading sessions.
SESSION_TYPES = {8, 20}  # EQUITY, ETF
MH_REGULAR, MH_PRE, MH_POST, MH_EXTENDED = 1, 0, 2, 3


def _decoder():
    """Yahoo's messages are base64 protobuf; yfinance ships the message definition."""
    from google.protobuf.json_format import MessageToDict  # noqa: PLC0415
    from yfinance.pricing_pb2 import PricingData  # noqa: PLC0415

    def decode(b64: str) -> dict:
        msg = PricingData()
        msg.ParseFromString(base64.b64decode(b64))
        return MessageToDict(msg, preserving_proto_field_name=True)

    return decode


def _num(v: Any) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if f == f and abs(f) != float("inf") else None


def _in_session(ticker: str, ms: int) -> bool:
    """Is `ms` inside the symbol's regular session (weekday, local session hours)?"""
    _prefix, tz, session = markets.venue(ticker)
    if not session or session == "24x7" or "-" not in session:
        return True
    try:
        local = datetime.fromtimestamp(ms / 1000, ZoneInfo(tz))
    except (ValueError, OSError):
        return True
    if local.weekday() >= 5:
        return False
    a, b = session.split("-", 1)
    hhmm = local.hour * 100 + local.minute
    return int(a) <= hhmm < int(b)


def _ext_kind(ticker: str, ms: int, mh: int) -> str:
    """'pre' or 'post' for a trade outside the regular session."""
    if mh == MH_POST:
        return "post"
    _prefix, tz, session = markets.venue(ticker)
    try:
        local = datetime.fromtimestamp(ms / 1000, ZoneInfo(tz))
        opens = int(session.split("-", 1)[0]) if session and "-" in session else 930
    except (ValueError, OSError):
        return "post"
    return "pre" if local.weekday() < 5 and local.hour * 100 + local.minute < opens else "post"


def to_tick(d: dict) -> dict | None:
    """A decoded Yahoo message → our compact tick (None if it carries no price)."""
    sym = d.get("id")
    price = _num(d.get("price"))
    if not sym or price is None or price <= 0:
        return None
    t = int(_num(d.get("time")) or time.time() * 1000)
    if t < 100_000_000_000:  # seconds → ms
        t *= 1000
    hint = d.get("price_hint")
    try:
        price = round(price, max(0, min(8, int(hint)))) if hint is not None else float(f"{price:.6g}")
    except (TypeError, ValueError):
        pass
    qt = int(_num(d.get("quote_type")) or 0)
    mh = int(_num(d.get("market_hours")) or 0)
    if qt in SESSION_TYPES:
        # 0 is also protobuf's "not set", so decide that case by the clock.
        regular = mh == MH_REGULAR or (mh == MH_PRE and _in_session(sym, t))
    else:
        regular = True
    tick: dict[str, Any] = {"s": sym, "p": price, "t": t, "r": regular}
    if not regular:
        tick["x"] = _ext_kind(sym, t, mh)
    for src, dst in (("bid", "b"), ("ask", "a")):
        v = _num(d.get(src))
        if v is not None and v > 0:
            tick[dst] = v
    vol = _num(d.get("day_volume"))
    if vol is not None:
        tick["v"] = int(vol)
    for src, dst in (("change", "c"), ("change_percent", "cp"), ("previous_close", "pc")):
        v = _num(d.get(src))
        if v is not None:
            tick[dst] = round(v, 6)
    dot = sym.rfind(".")
    if dot > 0 and sym[dot:].upper() in DELAYED:
        tick["dl"] = DELAYED[sym[dot:].upper()]
    return tick


class Client:
    def __init__(self, name: str) -> None:
        self.name = name
        self.symbols: set[str] = set()
        self.pending: dict[str, dict] = {}
        self.wake = asyncio.Event()


class Hub:
    def __init__(self) -> None:
        self.clients: set[Client] = set()
        self.refs: dict[str, int] = {}
        self.last: dict[str, dict] = {}
        self.connected = False
        self.since = 0.0
        self.error: str | None = None
        self._ws: Any = None
        self._task: asyncio.Task | None = None
        self._decode = None
        self._loop: asyncio.AbstractEventLoop | None = None

    # ----- subscriptions -----
    def attach(self, c: Client) -> None:
        self._loop = asyncio.get_running_loop()
        self.clients.add(c)

    def alerts_changed(self) -> None:
        """Tell the alert engine to reload its alerts now (callable from any thread)."""
        loop = self._loop
        if loop is None or loop.is_closed():
            return

        def notify() -> None:
            for c in self.clients:
                if c.name == "engine":
                    c.pending["__alerts__"] = {"type": "alerts"}
                    c.wake.set()

        loop.call_soon_threadsafe(notify)

    def detach(self, c: Client) -> None:
        self.clients.discard(c)
        self.unsubscribe(c, list(c.symbols))

    def subscribe(self, c: Client, symbols: list[str]) -> list[str]:
        new_upstream: list[str] = []
        for s in symbols:
            if s in c.symbols or len(c.symbols) >= MAX_PER_CLIENT:
                continue
            if s not in self.refs and len(self.refs) >= MAX_UPSTREAM:
                continue
            c.symbols.add(s)
            self.refs[s] = self.refs.get(s, 0) + 1
            if self.refs[s] == 1:
                new_upstream.append(s)
            if s in self.last:  # a fresh subscriber gets the latest price right away
                c.pending[s] = self.last[s]
                c.wake.set()
        if new_upstream:
            self._send({"subscribe": new_upstream})
        return new_upstream

    def unsubscribe(self, c: Client, symbols: list[str]) -> None:
        gone: list[str] = []
        for s in symbols:
            if s not in c.symbols:
                continue
            c.symbols.discard(s)
            n = self.refs.get(s, 0) - 1
            if n <= 0:
                self.refs.pop(s, None)
                gone.append(s)
            else:
                self.refs[s] = n
        if gone:
            self._send({"unsubscribe": gone})

    def status(self) -> dict:
        return {"type": "status", "live": self.connected, "enabled": MODE != "off", "symbols": len(self.refs),
                "since": int(self.since * 1000) if self.connected else None, "error": self.error}

    # ----- upstream -----
    def _send(self, msg: dict) -> None:
        ws = self._ws
        if ws is not None and self.connected:
            asyncio.create_task(self._safe_send(ws, msg))

    @staticmethod
    async def _safe_send(ws: Any, msg: dict) -> None:
        try:
            await ws.send(json.dumps(msg))
        except Exception as e:  # noqa: BLE001 - the read loop notices and reconnects
            log.debug("send failed: %s", e)

    def _broadcast_status(self) -> None:
        for c in self.clients:
            c.pending["__status__"] = self.status()
            c.wake.set()

    def on_message(self, raw: str | bytes) -> None:
        try:
            outer = json.loads(raw)
            payload = outer.get("message") if isinstance(outer, dict) else None
            if not payload:
                return
            tick = to_tick(self._decode(payload))
        except Exception as e:  # noqa: BLE001 - one bad message must not stop the stream
            log.debug("bad message: %s", e)
            return
        if not tick:
            return
        self.last[tick["s"]] = tick
        if len(self.last) > 5000:
            for k in [k for k in self.last if k not in self.refs][:1000]:
                self.last.pop(k, None)
        for c in self.clients:
            if tick["s"] in c.symbols:
                c.pending[tick["s"]] = tick
                c.wake.set()

    async def run(self) -> None:
        import websockets  # noqa: PLC0415

        self._decode = _decoder()
        backoff = 2.0
        while True:
            if not self.refs:
                await asyncio.sleep(1)  # nothing to watch: don't hold a connection open
                continue
            try:
                async with websockets.connect(YAHOO_URL, open_timeout=20, ping_interval=20, ping_timeout=20,
                                              max_size=2**20, user_agent_header="Mozilla/5.0 OpenTicker") as ws:
                    self._ws = ws
                    self.connected, self.since, self.error = True, time.time(), None
                    log.info("connected to the Yahoo price stream (%d symbols)", len(self.refs))
                    self._broadcast_status()
                    await ws.send(json.dumps({"subscribe": sorted(self.refs)}))
                    beat = asyncio.create_task(self._heartbeat(ws))
                    try:
                        async for raw in ws:
                            self.on_message(raw)
                            backoff = 2.0
                    finally:
                        beat.cancel()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                self.error = f"{type(e).__name__}: {e}"[:200]
                log.warning("price stream: %s", self.error)
            was = self.connected
            self.connected, self._ws = False, None
            if was:
                self._broadcast_status()
            await asyncio.sleep(backoff + random.random())
            backoff = min(backoff * 2, 60.0)

    async def _heartbeat(self, ws: Any) -> None:
        while True:
            await asyncio.sleep(HEARTBEAT_S)
            if self.refs:
                await ws.send(json.dumps({"subscribe": sorted(self.refs)}))

    def start(self) -> None:
        if MODE == "off" or self._task:
            return
        self._task = asyncio.get_running_loop().create_task(self.run(), name="yahoo-stream")


hub = Hub()
router = APIRouter()


def _origin_ok(ws: WebSocket) -> bool:
    origin = ws.headers.get("origin")
    if not origin:
        return True  # not a browser; the cookie still has to be valid

    def host(h: str) -> str:
        h = h.split("://", 1)[-1].split("/", 1)[0].lower()
        return h[1:].split("]", 1)[0] if h.startswith("[") else h.rsplit(":", 1)[0]

    hosts = {host(h) for h in (ws.headers.get("x-forwarded-host"), ws.headers.get("host")) if h}
    return host(origin) in hosts or origin.rstrip("/") in auth.EXTRA_ORIGINS


def _user(ws: WebSocket) -> dict | None:
    token = ws.cookies.get(auth.COOKIE)
    if not token:
        return None
    u = store.session_user(auth._token_hash(token), auth.SESSION_TTL)  # noqa: SLF001
    return u if u and not u["disabled"] else None


def _clean(symbols: Any) -> list[str]:
    if not isinstance(symbols, list):
        return []
    out = []
    for s in symbols[:MAX_PER_CLIENT]:
        if isinstance(s, str) and 0 < len(s) <= 32 and all(ch.isalnum() or ch in "^=.-&" for ch in s):
            out.append(s.upper())
    return out


async def _serve(ws: WebSocket, client: Client) -> None:
    hub.attach(client)
    client.pending["__status__"] = hub.status()
    client.wake.set()

    async def reader() -> None:
        while True:
            msg = await ws.receive_json()
            op = msg.get("op") if isinstance(msg, dict) else None
            if op == "sub":
                hub.subscribe(client, _clean(msg.get("symbols")))
            elif op == "unsub":
                hub.unsubscribe(client, _clean(msg.get("symbols")))
            elif op == "ping":
                client.pending["__pong__"] = {"type": "pong"}
                client.wake.set()

    async def writer() -> None:
        while True:
            await client.wake.wait()
            await asyncio.sleep(BATCH_S)
            client.wake.clear()
            pending, client.pending = client.pending, {}
            extra = [pending.pop(k) for k in ("__status__", "__pong__", "__alerts__") if k in pending]
            for m in extra:
                await ws.send_json(m)
            if pending:
                await ws.send_json({"type": "ticks", "d": list(pending.values())})

    tasks = [asyncio.create_task(reader()), asyncio.create_task(writer())]
    try:
        done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for t in done:
            exc = t.exception()
            if exc and not isinstance(exc, (WebSocketDisconnect, RuntimeError)):
                log.debug("stream client %s: %s", client.name, exc)
    finally:
        for t in tasks:
            t.cancel()
        hub.detach(client)


@router.websocket("/api/stream")
async def stream(ws: WebSocket) -> None:
    """Live prices for the browser (login cookie)."""
    user = _user(ws) if _origin_ok(ws) else None
    if not user:
        await ws.close(code=4401)
        return
    if MODE == "off" or (WHO == "admins" and not user["is_admin"]):
        await ws.accept()
        await ws.send_json({"type": "status", "live": False, "enabled": False})
        await ws.close(code=4403)
        return
    await ws.accept()
    hub.start()
    await _serve(ws, Client(f"user:{user['username']}"))


@router.websocket("/api/internal/stream")
async def internal_stream(ws: WebSocket) -> None:
    """Live prices for the alert engine (internal token in the query string)."""
    tok = ws.query_params.get("token", "")
    if not tok or not hmac.compare_digest(tok, INTERNAL_TOKEN):
        await ws.close(code=4401)
        return
    await ws.accept()
    if MODE == "off":
        await ws.send_json({"type": "status", "live": False, "enabled": False})
        await ws.close(code=4403)
        return
    hub.start()
    await _serve(ws, Client("engine"))
