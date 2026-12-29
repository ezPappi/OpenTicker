"""MCP server at /mcp (Streamable HTTP): lets Claude read market data and the user's
watchlists, alerts, layouts and Pine scripts, and change watchlists, alerts and scripts.

Every request needs an OAuth access token from oauth.py; the tools act as that user.
Changing anything needs the `write` scope, which the user grants on the consent page.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Literal
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from fastapi.responses import JSONResponse
from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations
from starlette.requests import Request
from starlette.routing import Route

from . import oauth
from .state import store

log = logging.getLogger("openticker.mcp")

INSTRUCTIONS = """OpenTicker is the user's self-hosted charting app (like TradingView), with data from Yahoo Finance.
Symbols are Yahoo tickers: AAPL, EQNR.OL (Oslo), VOLV-B.ST (Stockholm), ^GSPC (S&P 500), ^NDX, BTC-USD, ES=F (futures), EURUSD=X.
Use search_symbols when unsure of a ticker. Timeframes: 1m 5m 15m 30m 45m 1h 2h 4h 1D 1W 1M (M = month).
Prices are delayed or live depending on the exchange. Times are given in the exchange's time zone.
Watchlists are organized as tabs, each with optional sections; other users can share tabs read-only.
Tools that change anything need the 'write' permission, which the user may not have granted."""

server = MCPServer(name="OpenTicker", title="OpenTicker", instructions=INSTRUCTIONS, version="1.0")

READ = ToolAnnotations(readOnlyHint=True, openWorldHint=False)
WRITE = ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False)
DESTRUCTIVE = ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False)


def _m():
    from . import main  # the data service's caches and helpers (imported late: main imports us)

    return main


def _user(ctx: Context, write: bool = False) -> dict:
    req = ctx.request_context.request
    user = getattr(getattr(req, "state", None), "pc_user", None)
    if not user:
        raise ToolError("Not signed in")
    if write and "write" not in user.get("scopes", ()):
        raise ToolError(
            "This connection only has read access. To allow changes, disconnect OpenTicker in Claude's "
            "connector settings and connect again with 'Change' ticked."
        )
    return user


def _fail(exc: HTTPException) -> ToolError:
    return ToolError(str(exc.detail))


def _iso(ms: int | float, tz: ZoneInfo) -> str:
    return datetime.fromtimestamp(ms / 1000, tz).isoformat(timespec="minutes")


def _round(x: Any, nd: int = 6) -> Any:
    return round(x, nd) if isinstance(x, float) else x


def _clean_symbols(symbols: list[str], cap: int = 50) -> list[str]:
    out = [s.strip() for s in symbols if isinstance(s, str) and s.strip()]
    if not out:
        raise ToolError("Give at least one symbol")
    if len(out) > cap:
        raise ToolError(f"At most {cap} symbols at a time")
    bad = [s for s in out if len(s) > 40 or not re.fullmatch(r"[A-Za-z0-9.^=:_\-/&]+", s)]
    if bad:
        raise ToolError(f"Not a valid symbol: {bad[0]}")
    return list(dict.fromkeys(out))


# ------------------------------------------------------------------ market data


@server.tool(annotations=READ)
async def search_symbols(query: str, ctx: Context) -> dict:
    """Find tickers by company name or symbol (stocks, ETFs, indices, futures, crypto, currencies)."""
    _user(ctx)
    q = query.strip()[:60]
    if not q:
        return {"results": []}
    return {"results": await asyncio.to_thread(_m().source.search, q)}


@server.tool(annotations=READ)
async def get_quotes(symbols: list[str], ctx: Context) -> dict:
    """Latest price, change and change % since the previous close, bid/ask, market state, and
    pre-market / after-hours price for US stocks (or the index future for major indices). Up to 50 symbols."""
    _user(ctx)
    m = _m()
    tickers = _clean_symbols(symbols)
    async with m._quote_lock:
        quotes = await asyncio.to_thread(m.quote_book.get, tickers, m._bar_quote)
    def when(t: float, tz: ZoneInfo) -> str:
        ms = t * (1000 if t < 1e12 else 1)
        if ms % 86_400_000 == 0:  # a daily bar's date, not a time of day
            return datetime.fromtimestamp(ms / 1000, timezone.utc).date().isoformat()
        return _iso(ms, tz)

    out = []
    for q in quotes:
        q = {k: _round(v) for k, v in q.items() if v is not None}
        tz = ZoneInfo(q.get("tz") or "UTC")
        if isinstance(q.get("time"), (int, float)):
            q["time"] = when(q["time"], tz)
        if isinstance(q.get("ext"), dict):
            e = {k: _round(v) for k, v in q["ext"].items() if v is not None}
            if isinstance(e.get("time"), (int, float)):
                e["time"] = when(e["time"], tz)
            if e.get("kind") in ("pre", "post"):
                e["session"] = "pre-market" if e["kind"] == "pre" else "after-hours"
            elif e.get("kind") == "future":
                e["session"] = "index future"
            q["extended"] = e
            del q["ext"]
        out.append(q)
    return {"quotes": out}


@server.tool(annotations=READ)
async def get_price_history(
    symbol: str,
    ctx: Context,
    timeframe: str = "1D",
    bars: int = 100,
    extended_hours: bool = False,
    end: str | None = None,
) -> dict:
    """OHLCV candles for a symbol, newest last. timeframe: 1m 2m 5m 15m 30m 45m 1h 2h 3h 4h 1D 1W 1M (M = month).
    bars: how many (max 1000). extended_hours: include pre-market and after-hours candles (intraday, US stocks).
    end: optional ISO date/time; candles up to then (default now). Intraday history is limited to what Yahoo keeps
    (about 60 days for 5m–30m, 2 years for 1h) plus what OpenTicker has archived."""
    _user(ctx)
    m = _m()
    sym = _clean_symbols([symbol], 1)[0]
    n = max(1, min(int(bars), 1000))
    to = None
    if end:
        try:
            dt = datetime.fromisoformat(end)
        except ValueError:
            raise ToolError("end must be an ISO date like 2026-12-01 or 2026-12-01T15:30")
        to = int((dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp() * 1000)
    try:
        rows = await m.load_bars(sym, timeframe, None, to, n, "extended" if extended_hours else None, charted=False)
        meta = await m.symbol_meta(sym)
    except m.BadTimeframe:
        raise ToolError(f"Unsupported timeframe {timeframe!r}; use e.g. 5m, 1h, 1D, 1W, 1M")
    except HTTPException as exc:
        raise _fail(exc)
    tz = ZoneInfo(meta.get("timezone") or "UTC")
    intraday = m.parse_timeframe(timeframe).is_intraday

    def t(ms: int) -> str:  # daily and longer bars are dated (they're stamped 00:00 UTC)
        return _iso(ms, tz) if intraday else datetime.fromtimestamp(ms / 1000, timezone.utc).date().isoformat()

    return {
        "symbol": sym,
        "description": meta.get("description"),
        "currency": meta.get("currency"),
        "timeframe": timeframe,
        "timezone": str(tz),
        "columns": ["time", "open", "high", "low", "close", "volume"],
        "bars": [[t(b[0]), _round(b[1]), _round(b[2]), _round(b[3]), _round(b[4]), b[5]] for b in rows],
    }


@server.tool(annotations=READ)
async def get_symbol_info(symbol: str, ctx: Context) -> dict:
    """Name, type, exchange time zone, trading session, currency and tick size of a symbol."""
    _user(ctx)
    try:
        return await _m().info(None, _clean_symbols([symbol], 1)[0])
    except HTTPException as exc:
        raise _fail(exc)


@server.tool(annotations=READ)
async def get_fundamentals(
    symbol: str,
    ctx: Context,
    section: Literal["overview", "financials", "analysis", "filings", "events"] = "overview",
    statement: Literal["income", "balance", "cashflow"] = "income",
    period: Literal["annual", "quarterly"] = "annual",
) -> dict:
    """Company fundamentals. section: overview (profile, valuation, key stats), financials (statement + period),
    analysis (analyst estimates, targets, recommendations), filings (recent SEC/company filings),
    events (dividends, splits, earnings dates)."""
    user = _user(ctx)
    from . import fundamentals as f

    sym = _clean_symbols([symbol], 1)[0]
    try:
        if section == "financials":
            out = await f.financials(user, sym, statement, period)
        else:
            out = await getattr(f, section)(user, sym)
    except HTTPException as exc:
        raise _fail(exc)
    text = json.dumps(out, default=str)
    if len(text) > 150_000:
        raise ToolError("The result is too large; ask for a narrower section or the annual period")
    return out


# ------------------------------------------------------------------ watchlists


def _own_items(user: dict) -> list[dict]:
    raw = store.kv_get(f"u:{user['id']}:watchlist")
    if raw:
        try:
            v = json.loads(raw)
            if isinstance(v, list):
                return v
        except ValueError:
            pass
    from . import seed

    return seed.default_watchlist()


def _tabs(items: list[dict]) -> list[dict]:
    """The flat stored list → tabs [{id, title, shared, items}] (sections and symbols in order)."""
    tabs: list[dict] = []
    has_tabs = any(i.get("kind") == "tab" for i in items)
    cur: dict | None = None
    for it in items:
        k = it.get("kind")
        if k == "tab" or (not has_tabs and k == "section"):
            cur = {"id": it.get("id") if k == "tab" else None, "title": it.get("title", ""), "shared": bool(it.get("shared")), "items": []}
            tabs.append(cur)
            continue
        if cur is None:
            cur = {"id": None, "title": "Watchlist", "shared": False, "items": []}
            tabs.append(cur)
        if k in ("section", "symbol"):
            cur["items"].append(it)
    return tabs


def _flatten(tabs: list[dict]) -> list[dict]:
    out: list[dict] = []
    for t in tabs:
        head: dict = {"kind": "tab", "title": t["title"]}
        if not t.get("id"):
            t["id"] = uuid.uuid4().hex[:12]
        head["id"] = t["id"]
        if t.get("shared"):
            head["shared"] = True
        out.append(head)
        out.extend(t["items"])
    return out


def _view(t: dict, owner: str | None = None) -> dict:
    sections: list[dict] = []
    loose: list[str] = []
    for it in t["items"]:
        if it.get("kind") == "section":
            sections.append({"title": it.get("title", ""), "symbols": []})
        elif it.get("kind") == "symbol":
            (sections[-1]["symbols"] if sections else loose).append(it.get("ticker"))
    v: dict = {"tab": t["title"], "id": t.get("id")}
    if owner:
        v["owner"] = owner
        v["readOnly"] = True
    elif t.get("shared"):
        v["sharedWithOthers"] = True
    if loose:
        v["symbols"] = loose
    if sections:
        v["sections"] = sections
    return v


def _find_tab(tabs: list[dict], tab: str) -> dict | None:
    key = tab.strip().lower()
    return next((t for t in tabs if (t.get("id") or "") == tab.strip() or t["title"].strip().lower() == key), None)


async def _save(user: dict, tabs: list[dict]) -> None:
    await _m().watchlist_put(user, _flatten(tabs))


@server.tool(annotations=READ)
async def get_watchlists(ctx: Context, include_shared: bool = True) -> dict:
    """The user's watchlist tabs with their sections and symbols, plus tabs other users share (read-only)."""
    user = _user(ctx)
    out: dict = {"tabs": [_view(t) for t in _tabs(_own_items(user))]}
    if include_shared:
        shared = await _m().watchlist_shared(user)
        out["sharedByOthers"] = [_view({**s, "items": s["items"]}, s["owner"]) for s in shared]
    return out


@server.tool(annotations=WRITE)
async def add_to_watchlist(
    symbols: list[str],
    tab: str,
    ctx: Context,
    section: str | None = None,
    create_if_missing: bool = True,
) -> dict:
    """Add symbols to a watchlist tab (by name or id), optionally under a section within the tab.
    Missing tabs/sections are created when create_if_missing is true. Symbols already in the tab are skipped."""
    user = _user(ctx, write=True)
    syms = _clean_symbols(symbols)
    tabs = _tabs(_own_items(user))
    t = _find_tab(tabs, tab)
    if not t:
        if not create_if_missing:
            raise ToolError(f"No tab named {tab!r}. Tabs: {', '.join(x['title'] for x in tabs)}")
        if len(tabs) >= 100:
            raise ToolError("Too many tabs")
        t = {"id": uuid.uuid4().hex[:12], "title": tab.strip()[:80] or "Watchlist", "shared": False, "items": []}
        tabs.append(t)
    have = {i.get("ticker") for i in t["items"] if i.get("kind") == "symbol"}
    new = [s for s in syms if s not in have]
    at = len(t["items"])
    if section:
        idx = next(
            (i for i, it in enumerate(t["items"]) if it.get("kind") == "section" and it.get("title", "").strip().lower() == section.strip().lower()),
            None,
        )
        if idx is None:
            if not create_if_missing:
                titles = [it.get("title") for it in t["items"] if it.get("kind") == "section"]
                raise ToolError(f"No section {section!r} in {t['title']!r}. Sections: {', '.join(titles) or 'none'}")
            t["items"].append({"kind": "section", "title": section.strip()[:80]})
            at = len(t["items"])
        else:
            at = next((i for i in range(idx + 1, len(t["items"])) if t["items"][i].get("kind") == "section"), len(t["items"]))
    elif any(it.get("kind") == "section" for it in t["items"]):
        # No section asked for: put them before the first section, with the tab's loose symbols.
        at = next(i for i, it in enumerate(t["items"]) if it.get("kind") == "section")
    t["items"][at:at] = [{"kind": "symbol", "ticker": s} for s in new]
    if sum(1 for x in t["items"] if x.get("kind") == "symbol") > 1000:
        raise ToolError("A tab can hold at most 1000 symbols")
    await _save(user, tabs)
    return {"added": new, "alreadyThere": [s for s in syms if s in have], "tab": _view(t)}


@server.tool(annotations=DESTRUCTIVE)
async def remove_from_watchlist(symbols: list[str], ctx: Context, tab: str | None = None) -> dict:
    """Remove symbols from one watchlist tab (by name or id), or from all of the user's tabs when tab is omitted."""
    user = _user(ctx, write=True)
    syms = set(_clean_symbols(symbols))
    tabs = _tabs(_own_items(user))
    targets = tabs
    if tab:
        t = _find_tab(tabs, tab)
        if not t:
            raise ToolError(f"No tab named {tab!r}. Tabs: {', '.join(x['title'] for x in tabs)}")
        targets = [t]
    removed: list[dict] = []
    for t in targets:
        gone = [i["ticker"] for i in t["items"] if i.get("kind") == "symbol" and i.get("ticker") in syms]
        if gone:
            t["items"] = [i for i in t["items"] if not (i.get("kind") == "symbol" and i.get("ticker") in syms)]
            removed.append({"tab": t["title"], "symbols": gone})
    if removed:
        await _save(user, tabs)
    return {"removed": removed, "notFound": sorted(syms - {s for r in removed for s in r["symbols"]})}


@server.tool(annotations=DESTRUCTIVE)
async def manage_watchlist_tab(
    action: Literal["create", "rename", "delete", "share", "unshare", "add_section", "remove_section"],
    tab: str,
    ctx: Context,
    new_name: str | None = None,
    section: str | None = None,
) -> dict:
    """Create, rename (new_name), delete, share read-only with all users / stop sharing a watchlist tab,
    or add / remove a section (section) in it. Removing a section keeps its symbols in the tab."""
    user = _user(ctx, write=True)
    tabs = _tabs(_own_items(user))
    t = _find_tab(tabs, tab)
    if action == "create":
        if t:
            raise ToolError(f"There is already a tab named {t['title']!r}")
        t = {"id": uuid.uuid4().hex[:12], "title": tab.strip()[:80], "shared": False, "items": []}
        tabs.append(t)
    elif not t:
        raise ToolError(f"No tab named {tab!r}. Tabs: {', '.join(x['title'] for x in tabs)}")
    elif action == "rename":
        if not new_name or not new_name.strip():
            raise ToolError("Give new_name")
        t["title"] = new_name.strip()[:80]
    elif action == "delete":
        if len(tabs) == 1:
            raise ToolError("You can't delete the last tab")
        tabs.remove(t)
    elif action in ("share", "unshare"):
        t["shared"] = action == "share"
        if not t.get("id"):
            t["id"] = uuid.uuid4().hex[:12]
    elif action in ("add_section", "remove_section"):
        if not section or not section.strip():
            raise ToolError("Give section")
        key = section.strip().lower()
        hit = [i for i, it in enumerate(t["items"]) if it.get("kind") == "section" and it.get("title", "").strip().lower() == key]
        if action == "add_section":
            if hit:
                raise ToolError(f"{t['title']!r} already has a section {section!r}")
            t["items"].append({"kind": "section", "title": section.strip()[:80]})
        else:
            if not hit:
                raise ToolError(f"No section {section!r} in {t['title']!r}")
            del t["items"][hit[0]]
    await _save(user, tabs)
    return {"ok": True, "tabs": [x["title"] for x in tabs], **({"tab": _view(t)} if action != "delete" else {})}


# ------------------------------------------------------------------ alerts


def _alert_view(a: dict) -> dict:
    from . import alerts as al

    out = {
        "id": a["id"],
        "name": a.get("name"),
        "description": al.describe(a),
        "symbol": a.get("symbol"),
        "kind": a.get("kind"),
        "status": a.get("status"),
        "frequency": a.get("frequency"),
        "fireCount": a.get("fire_count"),
        "notifyEmail": bool(a.get("notifyEmail")),
    }
    if a.get("kind") == "price":
        out.update(condition=a.get("condition"), price=a.get("value"))
    else:
        out.update(timeframe=a.get("timeframe"), script=a.get("scriptName"), pineCondition=a.get("pineCondition"))
    for k, src in (("lastFired", "last_fired"), ("expires", "expires"), ("created", "created")):
        if a.get(src):
            out[k] = datetime.fromtimestamp(a[src], timezone.utc).isoformat(timespec="minutes")
    if a.get("message"):
        out["message"] = a["message"]
    if a.get("error"):
        out["error"] = a["error"]
    return out


@server.tool(annotations=READ)
async def list_alerts(ctx: Context) -> dict:
    """The user's alerts (price and Pine script alerts) with status: active, paused, triggered, expired or error."""
    user = _user(ctx)
    from . import alerts as al

    return {"alerts": [_alert_view(a) for a in al._expire(store.alerts_for(user["id"]))]}


@server.tool(annotations=READ)
async def get_alert_history(ctx: Context, limit: int = 50) -> dict:
    """Recent alert notifications (what fired, when, at what price), newest first."""
    user = _user(ctx)
    events = store.events_for(user["id"], 0, max(1, min(int(limit), 500)))  # newest first
    return {"events": [
        {
            "time": datetime.fromtimestamp(e["time"], timezone.utc).isoformat(timespec="seconds"),
            "alert": e["name"],
            "symbol": e["symbol"],
            "message": e["message"],
            "price": e.get("price"),
            "alertId": e.get("alert_id"),
        }
        for e in events
    ]}


@server.tool(annotations=WRITE)
async def create_price_alert(
    symbol: str,
    condition: Literal["crossing", "crossing_up", "crossing_down", "greater_than", "less_than"],
    price: float,
    ctx: Context,
    name: str | None = None,
    frequency: Literal["once", "every_time"] = "once",
    message: str = "",
    notify_email: bool = False,
    expires: str | None = None,
) -> dict:
    """Create a price alert. It shows in OpenTicker (and by email if notify_email and the user has an email address).
    expires: optional ISO date/time after which the alert stops."""
    user = _user(ctx, write=True)
    from . import alerts as al
    from . import live

    sym = _clean_symbols([symbol], 1)[0]
    exp = None
    if expires:
        try:
            dt = datetime.fromisoformat(expires)
        except ValueError:
            raise ToolError("expires must be an ISO date like 2027-01-31")
        exp = (dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)).timestamp()
    if len(store.alerts_for(user["id"])) >= al.MAX_ALERTS:
        raise ToolError(f"You can have at most {al.MAX_ALERTS} alerts")
    body = al.AlertIn(
        name=(name or f"{sym} {al.CONDITION_TEXT[condition]} {price:g}")[:120],
        symbol=sym,
        kind="price",
        condition=condition,
        value=price,
        frequency=frequency,
        message=message[:4000],
        notifyEmail=notify_email,
        expires=exp,
    )
    try:
        saved = store.alert_save(user["id"], None, al._validate(body, user))
    except HTTPException as exc:
        raise _fail(exc)
    live.hub.alerts_changed()
    return _alert_view(saved)


@server.tool(annotations=DESTRUCTIVE)
async def update_alert(alert_id: str, action: Literal["pause", "resume", "delete"], ctx: Context) -> dict:
    """Pause, resume or delete one of the user's alerts (ids from list_alerts)."""
    user = _user(ctx, write=True)
    from . import alerts as al

    try:
        if action == "pause":
            return _alert_view(al.alerts_pause(alert_id, user))
        if action == "resume":
            return _alert_view(al.alerts_resume(alert_id, user))
        al.alerts_delete(alert_id, user)
        return {"deleted": alert_id}
    except HTTPException as exc:
        raise _fail(exc)


# ------------------------------------------------------------------ layouts and scripts


@server.tool(annotations=READ)
async def list_chart_layouts(ctx: Context) -> dict:
    """The user's saved chart layouts (name, grid and the symbols shown), and which one is open."""
    user = _user(ctx)
    raw = store.kv_get(f"u:{user['id']}:state:layouts")
    try:
        idx = json.loads(raw) if raw else {}
    except ValueError:
        idx = {}
    cur = idx.get("current")
    return {"layouts": [
        {
            "name": it.get("name"),
            "symbols": it.get("symbols"),
            "grid": it.get("grid"),
            "open": it.get("id") == cur,
            "updated": datetime.fromtimestamp(it["updated"] / 1000, timezone.utc).isoformat(timespec="minutes")
            if isinstance(it.get("updated"), (int, float))
            else None,
        }
        for it in idx.get("items", [])
        if isinstance(it, dict)
    ]}


@server.tool(annotations=READ)
async def list_pine_scripts(ctx: Context) -> dict:
    """Pine scripts the user can use: their own, and those shared by others or bundled as examples (no source)."""
    user = _user(ctx)
    return {"scripts": [
        {"id": s["id"], "name": s["name"], "owner": s["owner"], "mine": s["owner_id"] == user["id"], "shared": bool(s["shared"]),
         "updated": datetime.fromtimestamp(s["updated"], timezone.utc).isoformat(timespec="minutes")}
        for s in store.scripts_visible(user["id"])
    ]}


@server.tool(annotations=READ)
async def get_pine_script(script_id: str, ctx: Context) -> dict:
    """The Pine Script source of a script (ids from list_pine_scripts)."""
    user = _user(ctx)
    try:
        s = _m()._visible(script_id, user)
    except HTTPException as exc:
        raise _fail(exc)
    return {"id": s["id"], "name": s["name"], "owner": s["owner"], "source": s["source"]}


@server.tool(annotations=WRITE)
async def save_pine_script(name: str, source: str, ctx: Context, script_id: str | None = None, shared: bool = False) -> dict:
    """Save a Pine Script (v5/v6) indicator or strategy to the user's scripts, where they can add it to a chart.
    Give script_id to overwrite one of the user's own scripts; otherwise a new script is created.
    shared: let all users see (read-only) and use it."""
    user = _user(ctx, write=True)
    m = _m()
    name = name.strip()[:120]
    if not name:
        raise ToolError("Give the script a name")
    if len(source) > 500_000:
        raise ToolError("The script is too long")
    try:
        if script_id:
            m._mine(script_id, user)
            s = store.script_update(script_id, name, source, shared)
        else:
            s = store.script_create(user["id"], name, source, shared)
    except HTTPException as exc:
        raise _fail(exc)
    return {"id": s["id"], "name": s["name"], "shared": bool(s["shared"]), "created": not script_id}  # type: ignore[index]


# ------------------------------------------------------------------ HTTP plumbing

_app = server.streamable_http_app(
    streamable_http_path=oauth.MCP_PATH,
    stateless_http=True,  # each request stands alone: nothing to lose when the service restarts
    json_response=True,
    # The bearer token is what protects this endpoint; the Host check would only get in the way of proxies.
    transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
)
_handler = next(r for r in _app.routes if getattr(r, "path", None) == oauth.MCP_PATH).endpoint


class _Guarded:
    """/mcp: 401 with a pointer to the OAuth metadata unless the request carries a valid token."""

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        request = Request(scope)
        if request.method == "OPTIONS":
            await JSONResponse({}, headers=_cors())(scope, receive, send)
            return
        hdr = request.headers.get("authorization", "")
        token = hdr[7:].strip() if hdr[:7].lower() == "bearer " else ""
        user = await asyncio.to_thread(oauth.verify, token, request) if token else None
        if not user:
            resp = JSONResponse(
                {"error": "invalid_token" if token else "unauthorized",
                 "error_description": "Connect OpenTicker in Claude to sign in"},
                status_code=401,
                headers={**oauth.challenge_headers(request, "invalid_token" if token else None), **_cors()},
            )
            await resp(scope, receive, send)
            return
        scope.setdefault("state", {})["pc_user"] = user
        t0 = time.monotonic()
        await _handler(scope, receive, send)
        log.debug("mcp %s by %s in %.0f ms", request.method, user["username"], (time.monotonic() - t0) * 1000)


def _cors() -> dict:
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Last-Event-ID",
        "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    }


route = Route(oauth.MCP_PATH, endpoint=_Guarded(), methods=["GET", "POST", "DELETE", "OPTIONS"])


@contextlib.asynccontextmanager
async def lifespan(_app_: Any):
    async with server.session_manager.run():
        yield
