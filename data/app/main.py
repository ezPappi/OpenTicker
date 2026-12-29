"""OpenTicker data service.

Serves OHLCV bars, symbol metadata, search and quotes from Yahoo Finance (or synthetic
demo data); stores each user's Pine scripts, watchlist and chart workspace; manages
accounts and alerts. Everything except /api/health and /api/auth/* needs a session.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Annotated

from fastapi import Body, Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from . import alerts, auth, fundamentals, lists, live, markets, mcptools, oauth, seed
from . import quotes as quotes_mod
from .auth import User, user_or_internal
from .sources import DemoSource, YahooSource
from .archive import Archive, Collector, archived_bases, watched_symbols
from .dailyfix import DailyRepair
from .state import DATA_DIR, store
from .universe import Universe
from .timeframes import BASES, Bar, Timeframe, aggregate, parse_timeframe, slice_bars

log = logging.getLogger("openticker")

SOURCE_NAME = os.environ.get("OPENTICKER_SOURCE", "yahoo").lower()
MAX_CONCURRENT_FETCHES = int(os.environ.get("OPENTICKER_MAX_FETCHES", "4"))
MAX_STATE_BYTES = 8 * 1024 * 1024

source = DemoSource(seed.SYMBOLS) if SOURCE_NAME == "demo" else YahooSource()

# Intraday archive: keeps intraday bars beyond Yahoo's rolling window (not for demo data).
_bases = archived_bases() if (SOURCE_NAME != "demo" or os.environ.get("OPENTICKER_ARCHIVE_DEMO") == "true") else set()
archive = Archive(DATA_DIR / "archive.db", _bases) if _bases else None
if archive:
    def _collect_symbols() -> set[str]:
        default = {i["ticker"] for i in seed.default_watchlist() if i["kind"] == "symbol"}
        return watched_symbols(store) | default | set(archive.recently_charted())

    Collector(archive, source.fetch, _collect_symbols).start()

# Every listed US, Canadian and Nordic stock, for the chart's symbol search (refreshed daily).
universe = Universe(DATA_DIR / "universe.json")
if SOURCE_NAME != "demo" and os.environ.get("OPENTICKER_UNIVERSE", "true").lower() not in ("0", "false", "no"):
    universe.start()
fetch_gate = asyncio.Semaphore(MAX_CONCURRENT_FETCHES)

app = FastAPI(
    title="OpenTicker data service", docs_url="/api/docs", openapi_url="/api/openapi.json", lifespan=mcptools.lifespan
)
app.include_router(auth.router)
app.include_router(alerts.router)
app.include_router(alerts.internal)
app.include_router(fundamentals.router)
app.include_router(lists.router)
app.include_router(live.router)
app.include_router(oauth.router)  # OAuth for the MCP connector (/.well-known/..., /api/oauth/...)
app.router.routes.append(mcptools.route)  # /mcp
lists.init(DATA_DIR / "screener_lists.json", universe.symbols, SOURCE_NAME == "demo")

Reader = Annotated[dict | None, Depends(user_or_internal)]


def _bootstrap_admin() -> None:
    """Create the first admin from OPENTICKER_ADMIN_USER / OPENTICKER_ADMIN_PASSWORD, so a
    public install never shows the 'create the first account' screen to strangers."""
    user = os.environ.get("OPENTICKER_ADMIN_USER", "").strip()
    pw = os.environ.get("OPENTICKER_ADMIN_PASSWORD", "")
    if not user or not pw or store.user_count() > 0:
        return
    if len(pw) < auth.MIN_PASSWORD or not auth.USERNAME_RE.match(user):
        log.error("OPENTICKER_ADMIN_USER/PASSWORD invalid (username 2-32 chars, password 8+); not creating admin")
        return
    u = store.user_create(user, auth.hash_password(pw), is_admin=True)
    store.claim_orphans(u["id"])
    log.info("created admin account %r from the environment", user)


_bootstrap_admin()


# --------------------------------------------------------------------------- cache


@dataclass
class Series:
    bars: list[Bar] = field(default_factory=list)
    meta: dict = field(default_factory=dict)
    full_at: float = 0.0
    tail_at: float = 0.0
    version: int = 0
    saved_upto: int = 0  # newest bar time written to the archive


class SeriesCache:
    """One cached base series per (ticker, Yahoo interval). The first request pulls the
    whole history Yahoo offers for that interval; later requests near "now" re-pull only
    the tail, at most once per interval TTL, so charts and alerts polling for live candles
    cost Yahoo one small request every few seconds per symbol, however many users watch it."""

    def __init__(self, max_entries: int = 600):
        self._entries: OrderedDict[tuple[str, str], Series] = OrderedDict()
        self._locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._agg: dict[tuple[str, str], tuple[int, list[Bar]]] = {}
        self._max = max_entries

    async def get(self, ticker: str, base: str, fresh: bool, ext: bool = False) -> Series:
        """`ext`: the extended tape (pre- + post-market) — a series of its own, not archived."""
        key = (ticker, base + "+ext" if ext else base)
        archived = bool(archive and archive.enabled_for(base) and not ext)
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            now = time.time()
            entry = self._entries.get(key)
            cfg = BASES[base]
            if entry is None or (not entry.bars and now - entry.full_at > 60):
                async with fetch_gate:
                    bars, meta = await asyncio.to_thread(source.fetch, ticker, base, cfg["full"], ext)
                if archived:
                    if bars:
                        await asyncio.to_thread(archive.save, ticker, base, bars)
                    else:  # Yahoo unavailable: serve what the archive has
                        bars = await asyncio.to_thread(archive.latest, ticker, base, 5000)
                if base == "1d":
                    bars = await asyncio.to_thread(self._fix_daily, ticker, bars, meta)
                entry = Series(bars=bars, meta=meta, full_at=now, tail_at=now, version=1)
                entry.saved_upto = bars[-1][0] if bars else 0
                self._entries[key] = entry
            elif fresh and entry.bars and now - entry.tail_at > cfg["ttl"]:
                entry.tail_at = now
                async with fetch_gate:
                    tail, meta = await asyncio.to_thread(source.fetch, ticker, base, cfg["tail"], ext)
                if tail:
                    first = tail[0][0]
                    entry.bars = [b for b in entry.bars if b[0] < first] + tail
                    entry.version += 1
                    if meta:
                        entry.meta = meta
                    if base == "1d":
                        entry.bars = await asyncio.to_thread(self._fix_daily, ticker, entry.bars, entry.meta)
                    if archived:
                        archive.save(ticker, base, [b for b in tail if b[0] >= entry.saved_upto])
                        entry.saved_upto = tail[-1][0]
            self._entries.move_to_end(key)
            while len(self._entries) > self._max:
                old, _ = self._entries.popitem(last=False)
                self._agg.pop(old, None)
            return entry

    @staticmethod
    def _fix_daily(ticker: str, bars: list[Bar], meta: dict) -> list[Bar]:
        """Fill recent sessions Yahoo's daily history left out (see dailyfix.py)."""
        tz = meta.get("timezone") or markets.venue(ticker)[1]
        try:
            return daily_repair.repair(ticker, bars, tz, always_open=markets.classify(ticker) == "crypto")
        except Exception as exc:  # noqa: BLE001 - a repair must never break the chart
            log.warning("daily repair failed for %s: %s", ticker, exc)
            return bars

    async def extend_back(self, ticker: str, base: str, entry: Series, count: int, ext: bool = False) -> bool:
        """Prepend up to `count` older bars from the archive; False when there are none."""
        if ext or not archive or not archive.enabled_for(base) or not entry.bars or len(entry.bars) > 500_000:
            return False
        older = await asyncio.to_thread(archive.before, ticker, base, entry.bars[0][0], count)
        if not older:
            return False
        entry.bars = older + entry.bars
        entry.version += 1
        return True

    def aggregated(self, ticker: str, tf_key: str, entry: Series, tf: Timeframe) -> list[Bar]:
        if tf.factor <= 1:
            return entry.bars
        key = (ticker, tf_key)
        cached = self._agg.get(key)
        if cached and cached[0] == entry.version:
            return cached[1]
        tz = entry.meta.get("timezone") or markets.venue(ticker)[1]
        bars = aggregate(entry.bars, tf, tz)
        self._agg[key] = (entry.version, bars)
        return bars


daily_repair = DailyRepair(source)
cache = SeriesCache()


async def symbol_meta(ticker: str) -> dict:
    entry = await cache.get(ticker, "1d", fresh=False)
    prefix, tz, session = markets.venue(ticker)
    meta = {"timezone": tz, "session": session, "prefix": prefix, "type": markets.classify(ticker), "description": ticker}
    meta.update({k: v for k, v in entry.meta.items() if v is not None})
    if entry.meta.get("session") is None and "session" in entry.meta:
        meta["session"] = None
    return meta


# --------------------------------------------------------------------------- market data


@app.get("/api/health")
async def health() -> dict:
    return {"ok": True, "source": source.name, "symbols": universe.status()}


class BadTimeframe(ValueError):
    pass


async def load_bars(
    symbol: str, tf: str, frm: int | None = None, to: int | None = None, limit: int | None = None,
    session: str | None = None, charted: bool = True,
) -> list:
    """Bars [time ms, open, high, low, close, volume] for a symbol and timeframe (shared by /api/bars and MCP)."""
    try:
        timeframe = parse_timeframe(tf)
    except ValueError as exc:
        raise BadTimeframe(tf) from exc
    now_ms = int(time.time() * 1000)
    fresh = to is None or to >= now_ms - 3 * 86_400_000
    # Pre-/post-market candles: intraday charts of US stocks set to ETH (Vela's session switch).
    ext = session in ("extended", "all") and timeframe.is_intraday and markets.extended_session(symbol) is not None
    entry = await cache.get(symbol, timeframe.base, fresh=fresh, ext=ext)
    agg_key = tf + "+ext" if ext else tf
    if archive and timeframe.is_intraday and charted:
        archive.touch(symbol)  # charted by a user: keep collecting its intraday bars
    if limit is not None:
        limit = max(1, min(limit, 20_000))
    series = cache.aggregated(symbol, agg_key, entry, timeframe)
    out = slice_bars(series, frm, to, limit)
    # Scrolling back past what Yahoo still has: page older bars in from the archive.
    for _round in range(8):
        # Short when fewer than `limit` bars exist before `to`, or the loaded series starts after `from`.
        short = (limit is not None and len(out) < limit) or (frm is not None and (not series or series[0][0] > frm))
        if not short:
            break
        want = max(2000, (limit or 500) * timeframe.factor + timeframe.factor)
        if not await cache.extend_back(symbol, timeframe.base, entry, want, ext):
            break
        series = cache.aggregated(symbol, agg_key, entry, timeframe)
        out = slice_bars(series, frm, to, limit)
    return out


@app.get("/api/bars")
async def bars(
    request: Request, _: Reader, symbol: str, tf: str, to: int | None = None, limit: int | None = None, session: str | None = None
) -> Response:
    frm: int | None = None
    if "from" in request.query_params:  # `from` is a Python keyword
        try:
            frm = int(request.query_params["from"])
        except ValueError:
            raise HTTPException(400, "bad 'from'")
    try:
        out = await load_bars(symbol, tf, frm, to, limit, session, charted=_ is not None)
    except BadTimeframe:
        return JSONResponse({"unavailable": {"reason": "timeframe", "finest": "1", "default": "1D"}}, status_code=422)
    body = json.dumps({"bars": [[b[0], b[1], b[2], b[3], b[4], b[5]] for b in out]}, separators=(",", ":"))
    return Response(body, media_type="application/json", headers={"Cache-Control": "no-store"})


@app.get("/api/info")
async def info(_: Reader, symbol: str) -> dict:
    meta = await symbol_meta(symbol)
    hint = meta.get("priceHint")
    mintick = 10 ** -int(hint) if isinstance(hint, (int, float)) and 0 <= hint <= 8 else 0.01
    out = {
        "ticker": symbol,
        "description": meta.get("description") or symbol,
        "type": meta.get("type"),
        "currency": meta.get("currency"),
        "timezone": meta.get("timezone") or "Etc/UTC",
        "mintick": mintick,
        "prefix": meta.get("prefix"),
        "timeframes": {"finest": "1", "default": "1D"},
    }
    if meta.get("session"):
        out["session"] = meta["session"]
        ext = markets.extended_session(symbol)
        if ext:
            out["session_extended"] = ext  # Vela's RTH/ETH switch then offers pre-/post-market
    if meta.get("type") in ("index", "forex"):
        out["volume"] = False
    return out


@app.get("/api/archive")
async def archive_status(user: User) -> dict:
    """How much intraday history the archive holds, per interval."""
    if not archive:
        return {"enabled": False}
    return {"enabled": True, "intervals": sorted(archive.bases), "stats": await asyncio.to_thread(archive.stats)}


@app.get("/api/symbols")
async def symbols(_: User) -> list[dict]:
    seen: set[str] = set()
    out: list[dict] = []
    for t, d, k, p in seed.SYMBOLS:
        seen.add(t)
        out.append({"ticker": t, "description": d, "type": k, "prefix": p})
    for s in [*store.symbols_added(), *universe.symbols()]:
        if s.get("ticker") not in seen:
            seen.add(s["ticker"])
            out.append(s)
    return out


class SymbolIn(BaseModel):
    ticker: str = Field(min_length=1, max_length=40)
    description: str | None = Field(default=None, max_length=200)
    type: str | None = Field(default=None, max_length=20)
    prefix: str | None = Field(default=None, max_length=20)


@app.post("/api/symbols")
async def add_symbol(s: SymbolIn, _: User) -> dict:
    desc = {
        "ticker": s.ticker.strip(),
        "description": s.description or s.ticker,
        "type": s.type or markets.classify(s.ticker),
        "prefix": s.prefix or markets.venue(s.ticker)[0],
    }
    store.symbol_add(desc)
    return desc


@app.get("/api/search")
async def search(_: User, q: str) -> list[dict]:
    q = q.strip()
    if not q:
        return []
    return await asyncio.to_thread(source.search, q[:60])


def _bar_quote(ticker: str) -> dict:
    """A quote from the last two daily bars (blocking) — the fallback when Yahoo's quote endpoint has nothing."""
    bars_, meta = source.fetch(ticker, "1d", "1mo")
    if bars_:
        bars_ = SeriesCache._fix_daily(ticker, bars_, meta)  # Yahoo may have left out yesterday
    q: dict = {"ticker": ticker}
    if bars_:
        last = bars_[-1]
        prev = bars_[-2][4] if len(bars_) > 1 else last[1]
        q.update(
            last=last[4],
            change=last[4] - prev,
            changePct=((last[4] - prev) / prev * 100) if prev else None,
            prevClose=prev,
            time=last[0],
            currency=meta.get("currency"),
            description=meta.get("description"),
        )
    return q


quote_book = quotes_mod.Quotes(SOURCE_NAME)
_quote_lock = asyncio.Lock()  # one batch at a time; concurrent callers mostly hit the cache after it


@app.get("/api/quotes")
async def quotes(_: User, symbols: str) -> list[dict]:
    tickers = [s for s in dict.fromkeys(x.strip() for x in symbols.split(",")) if s][:100]
    async with _quote_lock:
        return await asyncio.to_thread(quote_book.get, tickers, _bar_quote)


# --------------------------------------------------------------------------- scripts


class ScriptIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    source: str = Field(max_length=500_000)
    shared: bool = False


def _script_out(s: dict, uid: int) -> dict:
    return {
        "id": s["id"],
        "name": s["name"],
        "source": s["source"],
        "created": s["created"],
        "updated": s["updated"],
        "owner": s["owner"],
        "mine": s["owner_id"] == uid,
        "shared": bool(s["shared"]),
    }


def _visible(sid: str, user: dict) -> dict:
    s = store.script_get(sid)
    if not s or (s["owner_id"] != user["id"] and not s["shared"]):
        raise HTTPException(404, "no such script")
    return s


def _mine(sid: str, user: dict) -> dict:
    s = _visible(sid, user)
    if s["owner_id"] != user["id"]:
        raise HTTPException(403, "This script belongs to someone else. Use Save as to make your own copy.")
    return s


@app.get("/api/scripts")
async def scripts_list(user: User) -> list[dict]:
    return [_script_out(s, user["id"]) for s in store.scripts_visible(user["id"])]


@app.post("/api/scripts")
async def scripts_create(s: ScriptIn, user: User) -> dict:
    return _script_out(store.script_create(user["id"], s.name.strip(), s.source, s.shared), user["id"])


@app.get("/api/scripts/{sid}")
async def scripts_get(sid: str, user: User) -> dict:
    return _script_out(_visible(sid, user), user["id"])


@app.put("/api/scripts/{sid}")
async def scripts_update(sid: str, s: ScriptIn, user: User) -> dict:
    _mine(sid, user)
    return _script_out(store.script_update(sid, s.name.strip(), s.source, s.shared), user["id"])  # type: ignore[arg-type]


@app.delete("/api/scripts/{sid}")
async def scripts_delete(sid: str, user: User) -> dict:
    _mine(sid, user)
    store.script_delete(sid)
    return {"ok": True}


@app.get("/api/manifest")
async def manifest(user: User) -> list[dict]:
    """The user's scripts (and ones shared with them) as a Vela indicator manifest, so they
    appear in the Indicators picker."""
    seen: dict[str, int] = {}
    out = []
    for s in store.scripts_visible(user["id"]):
        name = s["name"] if s["owner_id"] == user["id"] else f"{s['name']} · {s['owner']}"
        seen[name] = seen.get(name, 0) + 1
        if seen[name] > 1:
            name = f"{name} ({seen[name]})"
        out.append({"name": name, "script": s["source"], "language": "pine", "enabled": False})
    return out


# --------------------------------------------------------------------------- documents


def _ukey(user: dict, key: str) -> str:
    return f"u:{user['id']}:{key}"


# Workspace documents carry a revision (the time of the last write, in ms): devices poll it
# to pick up changes made elsewhere, and send the revision their copy is based on (`base`)
# so a device that was asleep can't overwrite newer work with its old copy (409 instead).


@app.get("/api/state/{key}/rev")
async def state_rev(key: str, user: User) -> dict:
    return {"rev": store.kv_rev(_ukey(user, f"state:{key}"))}


@app.get("/api/state/{key}")
async def state_get(key: str, user: User) -> Response:
    got = store.kv_get_rev(_ukey(user, f"state:{key}"))
    if got is None:
        return Response(status_code=404)
    return PlainTextResponse(got[0], headers={"Cache-Control": "no-store", "X-State-Rev": str(got[1])})


async def _state_put(key: str, request: Request, user: dict, base: int | None) -> Response:
    body = await request.body()
    if len(body) > MAX_STATE_BYTES:
        raise HTTPException(413, "state too large")
    text = body.decode("utf-8")
    try:
        json.loads(text)
    except ValueError:
        raise HTTPException(400, "state must be JSON")
    k = _ukey(user, f"state:{key}")
    with _state_lock:
        cur = store.kv_rev(k)
        if base is not None and cur is not None and cur > base:
            return JSONResponse({"detail": "changed on another device", "rev": cur}, status_code=409)
        store.kv_put(k, text)
        rev = store.kv_rev(k)
    return JSONResponse({"ok": True, "rev": rev})


_state_lock = threading.Lock()  # check-then-write of a revision is one step


@app.put("/api/state/{key}")
async def state_put(key: str, request: Request, user: User, base: int | None = None) -> Response:
    return await _state_put(key, request, user, base)


@app.post("/api/state/{key}")  # navigator.sendBeacon only does POST
async def state_post(key: str, request: Request, user: User, base: int | None = None) -> Response:
    return await _state_put(key, request, user, base)


@app.delete("/api/state/{key}")
async def state_delete(key: str, user: User) -> dict:
    store.kv_delete(_ukey(user, f"state:{key}"))
    return {"ok": True}


@app.get("/api/watchlist")
async def watchlist_get(user: User) -> list:
    v = store.kv_get(_ukey(user, "watchlist"))
    return json.loads(v) if v else seed.default_watchlist()


_TAB_ID = re.compile(r"[A-Za-z0-9_-]{1,40}")


@app.get("/api/watchlist/shared")
async def watchlist_shared(user: User) -> list:
    """Tabs other users have shared (read-only), with their sections and symbols."""
    out: list[dict] = []
    for u in store.users_list():
        if u["id"] == user.get("id") or u.get("disabled"):
            continue
        raw = store.kv_get(_ukey(u, "watchlist"))
        if not raw:
            continue
        try:
            items = json.loads(raw)
        except ValueError:
            continue
        cur: dict | None = None
        for it in items if isinstance(items, list) else []:
            if not isinstance(it, dict):
                continue
            if it.get("kind") == "tab":
                cur = None
                if it.get("shared") and it.get("id"):
                    cur = {"id": it["id"], "title": it.get("title", ""), "owner": u["username"], "items": []}
                    out.append(cur)
            elif cur is not None and it.get("kind") in ("section", "symbol"):
                cur["items"].append(it)
    return out


@app.put("/api/watchlist")
async def watchlist_put(user: User, items: list = Body(...)) -> dict:
    clean = []
    for it in items[:2000]:
        if not isinstance(it, dict):
            continue
        if it.get("kind") == "tab" and isinstance(it.get("title"), str):
            tab: dict = {"kind": "tab", "title": it["title"][:80]}
            if isinstance(it.get("id"), str) and _TAB_ID.fullmatch(it["id"]):
                tab["id"] = it["id"]
                if it.get("shared") is True:
                    tab["shared"] = True  # sharing needs a stable id: it's how others refer to the tab
            clean.append(tab)
        elif it.get("kind") == "section" and isinstance(it.get("title"), str):
            clean.append({"kind": "section", "title": it["title"][:80]})
        elif it.get("kind") == "symbol" and isinstance(it.get("ticker"), str):
            clean.append({"kind": "symbol", "ticker": it["ticker"][:40]})
    store.kv_put(_ukey(user, "watchlist"), json.dumps(clean))
    return {"ok": True}
