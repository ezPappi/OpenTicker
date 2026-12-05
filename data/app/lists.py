"""Symbol lists for the Pine Screener.

- Indices: constituent snapshots (indices.py). The S&P 500 is refreshed daily from an
  open dataset, so it follows index changes without a new release.
- Largest by market cap: per exchange, from Yahoo's screener, refreshed daily. These are
  always current, so they're the best "index-like" lists for the Nordic exchanges.
- All stocks on an exchange: the symbol universe (Nordic exchanges only; the US and
  Canadian ones have thousands of symbols).

The user's own watchlist sections are added by the browser.
"""

from __future__ import annotations

import csv
import io
import json
import logging
import os
import threading
import time
import urllib.request
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, HTTPException

from . import indices, seed
from .auth import User

log = logging.getLogger("openticker.lists")

SP500_URL = "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv"
MAX_ITEMS = 1000

INDEX_LISTS = [
    # id, name, tickers, as-of note
    ("sp500", "S&P 500", indices.SP500, "updated daily"),
    ("ndx", "Nasdaq-100", indices.NASDAQ100, "as of Jun 2026"),
    ("tsx60", "S&P/TSX 60", indices.TSX60, "as of Jan 2026"),
    ("omxs30", "OMX Stockholm 30", indices.OMXS30, "as of Jul 2025"),
    ("omxc25", "OMX Copenhagen 25", indices.OMXC25, "as of Jul 2026"),
    ("omxh25", "OMX Helsinki 25", indices.OMXH25, "as of Jul 2025"),
]
# id, name, Yahoo screener filter (field, values), how many
LEADERS = [
    ("top-osl", "Oslo Børs — 100 largest", ["OSL"], 100),
    ("top-sto", "Stockholm — 100 largest", ["STO"], 100),
    ("top-cph", "Copenhagen — 50 largest", ["CPH"], 50),
    ("top-hel", "Helsinki — 50 largest", ["HEL"], 50),
    ("top-tsx", "Toronto (TSX) — 100 largest", ["TOR"], 100),
    ("top-us", "US — 250 largest", ["NMS", "NYQ", "NGM", "NCM", "ASE"], 250),
]
EXCHANGES = [
    ("all-osl", "Oslo Børs — all stocks", "OSL"),
    ("all-sto", "Stockholm — all stocks", "STO"),
    ("all-cph", "Copenhagen — all stocks", "CPH"),
    ("all-hel", "Helsinki — all stocks", "HEL"),
]
SUFFIX_OF = {"OSL": ".OL", "STO": ".ST", "CPH": ".CO", "HEL": ".HE", "TOR": ".TO"}


def _get(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "OpenTicker/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed URLs
        return r.read()


def parse_sp500(text: str) -> list[str]:
    out = []
    for row in csv.DictReader(io.StringIO(text)):
        sym = (row.get("Symbol") or "").strip().upper()
        if sym:
            out.append(sym.replace(".", "-"))
    return out


def fetch_leaders(exchanges: list[str], size: int) -> list[dict]:
    import yfinance as yf  # noqa: PLC0415
    from yfinance import EquityQuery  # noqa: PLC0415

    q = EquityQuery("eq", ["exchange", exchanges[0]]) if len(exchanges) == 1 else EquityQuery("is-in", ["exchange", *exchanges])
    res = yf.screen(q, offset=0, size=min(size, 250), sortField="intradaymarketcap", sortAsc=False)
    out = []
    for qd in res.get("quotes") or []:
        sym = qd.get("symbol")
        if sym and qd.get("quoteType", "EQUITY") == "EQUITY":
            out.append({"ticker": sym, "description": qd.get("longName") or qd.get("shortName") or sym})
    return out[:size]


class Lists:
    def __init__(self, path: Path, universe_symbols: Callable[[], list[dict]], demo: bool) -> None:
        self._path = path
        self._universe = universe_symbols
        self._demo = demo
        self._data: dict = {}
        self._lock = threading.Lock()
        try:
            self._data = json.loads(path.read_text())
        except (OSError, ValueError):
            self._data = {}

    # ----- refresh -----
    def refresh(self) -> None:
        if self._demo:
            return
        data = dict(self._data)
        try:
            sp = parse_sp500(_get(SP500_URL).decode("utf-8", "replace"))
            if len(sp) >= 480:  # sanity check: a broken download must not shrink the list
                data["sp500"] = {"tickers": sp, "at": time.time()}
        except Exception as e:  # noqa: BLE001
            log.warning("S&P 500 list refresh failed: %s", e)
        for lid, _name, exch, size in LEADERS:
            try:
                items = fetch_leaders(exch, size)
                if len(items) >= min(10, size):
                    data[lid] = {"items": items, "at": time.time()}
            except Exception as e:  # noqa: BLE001
                log.warning("screener list %s failed: %s", lid, e)
            time.sleep(1)
        with self._lock:
            self._data = data
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, separators=(",", ":")))
        tmp.replace(self._path)
        log.info("screener lists refreshed")

    def start(self) -> None:
        def loop() -> None:
            time.sleep(30)  # let startup traffic settle
            while True:
                age = time.time() - min((v.get("at", 0) for v in self._data.values()), default=0)
                if not self._data or age > 86400:
                    try:
                        self.refresh()
                    except Exception as e:  # noqa: BLE001
                        log.warning("screener list refresh failed: %s", e)
                time.sleep(3600)

        threading.Thread(target=loop, name="screener-lists", daemon=True).start()

    # ----- queries -----
    def _descriptions(self) -> dict[str, str]:
        d = {t: desc for t, desc, _k, _p in seed.SYMBOLS}
        for s in self._universe():
            if s.get("description"):
                d.setdefault(s["ticker"], s["description"])
        return d

    def _demo_exchange(self, exchange: str) -> list[dict]:
        """Demo mode: the built-in symbols of one exchange code (US codes → plain tickers)."""
        suffix = SUFFIX_OF.get(exchange)
        out = []
        for t, d, k, _p in seed.SYMBOLS:
            if k != "stock":
                continue
            if (suffix and t.endswith(suffix)) or (suffix is None and "." not in t):
                out.append({"ticker": t, "description": d})
        return out

    def catalog(self) -> list[dict]:
        out = []
        for lid, name, tickers, note in INDEX_LISTS:
            n = len(self._data.get(lid, {}).get("tickers") or tickers)
            out.append({"id": lid, "name": name, "group": "Indices", "count": n, "note": note})
        for lid, name, exch, size in LEADERS:
            if self._demo:
                n = len(self._demo_exchange(exch[0]))
                if n:
                    out.append({"id": lid, "name": name, "group": "Largest by market cap", "count": n, "note": "demo"})
                continue
            got = self._data.get(lid)
            out.append({"id": lid, "name": name, "group": "Largest by market cap",
                        "count": len(got["items"]) if got else size, "note": "updated daily" if got else "loading…"})
        uni = self._universe()
        for lid, name, prefix in EXCHANGES:
            n = sum(1 for s in uni if s.get("prefix") == prefix and s.get("type") == "stock")
            if self._demo:
                n = len(self._demo_exchange(prefix))
            if n:
                out.append({"id": lid, "name": name, "group": "All stocks on an exchange", "count": min(n, MAX_ITEMS)})
        return out

    def items(self, lid: str) -> dict:
        desc = self._descriptions()
        for i, name, tickers, note in INDEX_LISTS:
            if i == lid:
                live = self._data.get(lid, {}).get("tickers")
                return {"id": lid, "name": name, "note": note,
                        "items": [{"ticker": t, "description": desc.get(t, "")} for t in (live or tickers)]}
        for i, name, exch, _size in LEADERS:
            if i == lid:
                got = self._data.get(lid)
                if got:
                    return {"id": lid, "name": name, "items": got["items"]}
                if self._demo:
                    return {"id": lid, "name": name, "items": self._demo_exchange(exch[0])}
                raise HTTPException(503, "this list hasn't been loaded from Yahoo yet — try again in a few minutes")
        for i, name, prefix in EXCHANGES:
            if i == lid:
                if self._demo:
                    items = self._demo_exchange(prefix)
                else:
                    items = [{"ticker": s["ticker"], "description": s.get("description") or ""}
                             for s in self._universe() if s.get("prefix") == prefix and s.get("type") == "stock"]
                return {"id": lid, "name": name, "items": sorted(items, key=lambda x: x["ticker"])[:MAX_ITEMS]}
        raise HTTPException(404, "no such list")


router = APIRouter(prefix="/api/screener")
_lists: Lists | None = None


def init(path: Path, universe_symbols: Callable[[], list[dict]], demo: bool) -> Lists:
    global _lists
    _lists = Lists(path, universe_symbols, demo)
    if not demo and os.environ.get("OPENTICKER_SCREENER_LISTS", "true").lower() not in ("0", "false", "no"):
        _lists.start()
    return _lists


@router.get("/lists")
async def list_catalog(_: User) -> list[dict]:
    assert _lists is not None
    return _lists.catalog()


@router.get("/lists/{lid}")
async def list_items(_: User, lid: str) -> dict:
    assert _lists is not None
    return _lists.items(lid)
