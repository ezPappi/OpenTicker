"""Watchlist quotes: last price, change, bid/ask and extended hours (pre- and post-market).

Yahoo's quote endpoint (the one behind its own quote pages) answers many symbols in one
request and carries the pre/post-market fields that the price history leaves out. Yahoo
has extended-hours prices only for US stocks and ETFs; the Nordic exchanges have none
there. Indices have no extended hours of their own, so an index shows its future
(^GSPC → ES=F …), which trades nearly around the clock — the usual pre-open indicator.
"""

from __future__ import annotations

import logging
import math
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from . import markets

log = logging.getLogger("openticker.quotes")

QUOTE_URL = "https://query1.finance.yahoo.com/v7/finance/quote"
CHUNK = 50
TTL_S = 20

# Index → the future that stands in for its pre-open/after-hours (Yahoo tickers).
FUTURES: dict[str, tuple[str, str]] = {
    "^GSPC": ("ES=F", "S&P 500 E-mini futures"),
    "^SPX": ("ES=F", "S&P 500 E-mini futures"),
    "^NDX": ("NQ=F", "Nasdaq-100 E-mini futures"),
    "^IXIC": ("NQ=F", "Nasdaq-100 E-mini futures"),
    "^DJI": ("YM=F", "Dow E-mini futures"),
    "^RUT": ("RTY=F", "Russell 2000 E-mini futures"),
    "^N225": ("NIY=F", "Nikkei 225 futures (yen)"),
}


def _num(v: Any) -> float | None:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _ms(v: Any) -> int | None:
    f = _num(v)
    if f is None or f <= 0:
        return None
    return int(f * 1000) if f < 100_000_000_000 else int(f)


def _move(price: float | None, ref: float | None) -> tuple[float | None, float | None]:
    if price is None or ref is None:
        return None, None
    ch = price - ref
    return ch, (ch / ref * 100 if ref else None)


def normalize(r: dict) -> dict:
    """One row of Yahoo's quoteResponse → our quote."""
    sym = str(r.get("symbol") or "")
    last = _num(r.get("regularMarketPrice"))
    prev = _num(r.get("regularMarketPreviousClose"))
    change, pct = _move(last, prev)
    if change is None:
        change, pct = _num(r.get("regularMarketChange")), _num(r.get("regularMarketChangePercent"))
    q: dict[str, Any] = {
        "ticker": sym,
        "last": last,
        "change": change,
        "changePct": pct,
        "prevClose": prev,
        "time": _ms(r.get("regularMarketTime")),
        "currency": r.get("currency"),
        "description": r.get("longName") or r.get("shortName"),
        "state": r.get("marketState"),
        "tz": r.get("exchangeTimezoneName"),  # the exchange's time zone: where its "day" starts
    }
    for k in ("bid", "ask"):
        v = _num(r.get(k))
        if v and v > 0:
            q[k] = v
    delay = _num(r.get("exchangeDataDelayedBy"))
    if delay:
        q["delay"] = int(delay)
    # The newer of pre/post-market, if it's newer than the regular session's last trade.
    best: dict | None = None
    for kind in ("pre", "post"):
        p = _num(r.get(f"{kind}MarketPrice"))
        t = _ms(r.get(f"{kind}MarketTime"))
        if p is None or p <= 0 or t is None or (q["time"] and t <= q["time"]):
            continue
        if best is None or t > best["time"]:
            ch, cp = _move(p, last)
            best = {"kind": kind, "price": p, "change": ch, "changePct": cp, "time": t}
    if best:
        q["ext"] = best
    return {k: v for k, v in q.items() if v is not None}


def future_of(ticker: str) -> tuple[str, str] | None:
    return FUTURES.get(ticker.upper())


def attach_future(q: dict, fut: dict | None, name: str) -> None:
    if not fut or fut.get("last") is None:
        return
    q["fut"] = {
        "symbol": fut["ticker"],
        "name": name,
        "price": fut["last"],
        "change": fut.get("change"),
        "changePct": fut.get("changePct"),
        "prevClose": fut.get("prevClose"),
        "time": fut.get("time"),
    }


class Quotes:
    """Batched, cached quote lookups; `fallback(ticker)` covers symbols Yahoo's quote endpoint misses."""

    def __init__(self, source_name: str) -> None:
        self.demo = source_name == "demo"
        self._cache: dict[str, tuple[float, dict]] = {}
        self._yf = None

    # -- Yahoo ---------------------------------------------------------------------------

    def _fetch_yahoo(self, symbols: list[str]) -> dict[str, dict]:
        if self._yf is None:
            from yfinance.data import YfData  # noqa: PLC0415 - lazy: demo mode needs no network

            self._yf = YfData()
        out: dict[str, dict] = {}
        for i in range(0, len(symbols), CHUNK):
            chunk = symbols[i : i + CHUNK]
            try:
                js = self._yf.get_raw_json(QUOTE_URL, params={"symbols": ",".join(chunk), "formatted": "false", "lang": "en-US", "region": "US"}, timeout=15)
            except Exception as exc:  # noqa: BLE001
                log.warning("yahoo quote failed for %d symbols: %s", len(chunk), exc)
                continue
            for r in (js or {}).get("quoteResponse", {}).get("result") or []:
                q = normalize(r)
                if q.get("ticker") and q.get("last") is not None:
                    out[q["ticker"]] = q
        return out

    # -- demo ----------------------------------------------------------------------------

    def _fetch_demo(self, symbols: list[str], fallback) -> dict[str, dict]:  # noqa: ANN001
        """Bar-based quotes plus made-up extended hours for US stocks, so the UI can be tried offline."""
        out: dict[str, dict] = {}
        now = int(time.time() * 1000)
        for s in symbols:
            q = dict(fallback(s))
            if q.get("last") is None:
                continue
            q.setdefault("time", now - 3_600_000)
            if markets.classify(s) in ("stock", "fund") and "." not in s:
                drift = ((sum(map(ord, s)) * 7919 + now // 60_000) % 401 - 200) / 10_000  # ±2 %, changes each minute
                p = round(q["last"] * (1 + drift), 2)
                ch, cp = _move(p, q["last"])
                q["ext"] = {"kind": "post" if (now // 3_600_000) % 2 else "pre", "price": p, "change": ch, "changePct": cp, "time": max(now, q["time"] + 1)}
                q["bid"], q["ask"] = round(q["last"] * 0.9995, 2), round(q["last"] * 1.0005, 2)
            out[s] = q
        return out

    # -- API -----------------------------------------------------------------------------

    def get(self, tickers: list[str], fallback) -> list[dict]:  # noqa: ANN001
        """Quotes for `tickers` (blocking — run in a thread). `fallback(t)` → bar-based quote."""
        now = time.time()
        futs = {t: f for t in tickers if (f := future_of(t))}
        want = list(dict.fromkeys([*tickers, *(f[0] for f in futs.values())]))
        stale = [t for t in want if not (hit := self._cache.get(t)) or now - hit[0] > TTL_S]
        if stale:
            got = self._fetch_demo(stale, fallback) if self.demo else self._fetch_yahoo(stale)
            missing = [t for t in stale if t not in got]  # e.g. symbols the quote endpoint doesn't know

            def safe(t: str) -> dict:
                try:
                    return fallback(t)
                except Exception as exc:  # noqa: BLE001
                    log.warning("fallback quote failed for %s: %s", t, exc)
                    return {"ticker": t}

            if missing:
                with ThreadPoolExecutor(max_workers=4) as pool:
                    got.update(zip(missing, pool.map(safe, missing)))
            for t in stale:
                self._cache[t] = (now, got[t])
        out = []
        for t in tickers:
            q = dict(self._cache.get(t, (0, {"ticker": t}))[1])
            q["ticker"] = t
            if not q.get("tz"):
                q["tz"] = markets.venue(t)[1]
            if t in futs:
                sym, name = futs[t]
                attach_future(q, self._cache.get(sym, (0, None))[1], name)
            out.append(q)
        if len(self._cache) > 5000:  # forget the oldest half
            for k, _ in sorted(self._cache.items(), key=lambda kv: kv[1][0])[:2500]:
                self._cache.pop(k, None)
        return out
