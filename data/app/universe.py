"""The full symbol universe for the chart's symbol search.

The chart searches one symbol index, loaded when the page opens, so every listed stock
must be in it to be findable. Rebuilt daily from free sources and cached in the data
volume:

- US:      Nasdaq Trader symbol directory (Nasdaq, NYSE, NYSE American/Arca, Cboe)
- Canada:  TMX company directory (TSX and TSX Venture)
- Nordics: Yahoo's equity screener (Oslo, Stockholm, Copenhagen, Helsinki)

A source that fails keeps its last good list; the curated seed list always stays.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.request
from pathlib import Path

log = logging.getLogger("openticker.universe")

REFRESH_SECONDS = 24 * 3600
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) OpenTicker symbol index"}

US_EXCHANGES = {"N": "NYSE", "A": "AMEX", "P": "AMEX", "Z": "CBOE", "V": "IEX"}
NORDIC = [("OSL", ".OL"), ("STO", ".ST"), ("CPH", ".CO"), ("HEL", ".HE")]
# TSX instrument suffixes that are not shares/units: preferreds, warrants, debentures, notes, rights
CA_SKIP = re.compile(r"\.(PR\.|WT|DB|NT|RT|WS|SB|NO|IR)|\.PF\.")


def _get(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - fixed https URLs
        return r.read()


def _clean_name(name: str) -> str:
    # "Apple Inc. - Common Stock" -> "Apple Inc."
    name = name.split(" - ")[0].strip()
    return re.sub(r"\s+(New |Class [A-Z] )?(Common Stock|Ordinary Shares)$", "", name, flags=re.I).strip() or name


# ------------------------------------------------------------------ sources


def parse_nasdaq_listed(text: str) -> list[dict]:
    out = []
    for line in text.splitlines()[1:]:
        f = line.split("|")
        if len(f) < 8 or line.startswith("File Creation Time"):
            continue
        sym, name, _cat, test, _fin, _lot, etf = f[:7]
        if test == "Y" or not sym or "$" in sym:
            continue
        out.append({"ticker": sym.replace(".", "-"), "description": _clean_name(name), "type": "fund" if etf == "Y" else "stock", "prefix": "NASDAQ"})
    return out


def parse_other_listed(text: str) -> list[dict]:
    out = []
    for line in text.splitlines()[1:]:
        f = line.split("|")
        if len(f) < 8 or line.startswith("File Creation Time"):
            continue
        sym, name, exch, _cqs, etf, _lot, test = f[:7]
        if test == "Y" or not sym or "$" in sym or "=" in sym:
            continue
        out.append(
            {
                "ticker": sym.replace(".", "-"),  # BRK.B -> BRK-B (Yahoo)
                "description": _clean_name(name),
                "type": "fund" if etf == "Y" else "stock",
                "prefix": US_EXCHANGES.get(exch, "US"),
            }
        )
    return out


def fetch_us() -> list[dict]:
    base = "https://www.nasdaqtrader.com/dynamic/SymDir/"
    return parse_nasdaq_listed(_get(base + "nasdaqlisted.txt").decode("utf-8", "replace")) + parse_other_listed(
        _get(base + "otherlisted.txt").decode("utf-8", "replace")
    )


def parse_tmx(data: dict, suffix: str, prefix: str) -> list[dict]:
    out = []
    for listing in data.get("results", []):
        for ins in listing.get("instruments") or [{"symbol": listing.get("symbol"), "name": listing.get("name")}]:
            sym = (ins.get("symbol") or "").strip()
            if not sym or CA_SKIP.search(sym + "."):
                continue
            name = (ins.get("name") or listing.get("name") or sym).strip()
            out.append(
                {
                    "ticker": sym.replace(".", "-") + suffix,  # BBD.B -> BBD-B.TO, REI.UN -> REI-UN.TO
                    "description": name,
                    "type": "fund" if re.search(r"\bETF\b", name) else "stock",
                    "prefix": prefix,
                }
            )
    return out


def fetch_canada() -> list[dict]:
    base = "https://www.tsx.com/json/company-directory/search/{}/%5E*"
    tsx = json.loads(_get(base.format("tsx")))
    tsxv = json.loads(_get(base.format("tsxv")))
    return parse_tmx(tsx, ".TO", "TSX") + parse_tmx(tsxv, ".V", "TSXV")


def fetch_nordics() -> list[dict]:
    import yfinance as yf
    from yfinance import EquityQuery

    out = []
    for exch, _suffix in NORDIC:
        offset = 0
        for _ in range(20):  # 20 x 250 is far more than any Nordic exchange lists
            res = yf.screen(EquityQuery("eq", ["exchange", exch]), offset=offset, size=250, sortField="ticker", sortAsc=True)
            quotes = res.get("quotes") or []
            for q in quotes:
                sym = q.get("symbol")
                if not sym:
                    continue
                out.append(
                    {
                        "ticker": sym,
                        "description": q.get("longName") or q.get("shortName") or sym,
                        "type": "fund" if q.get("quoteType") == "ETF" else "stock",
                        "prefix": exch,
                    }
                )
            offset += len(quotes)
            if len(quotes) < 250 or offset >= int(res.get("total") or 0):
                break
            time.sleep(1)
    return out


SOURCES = {"us": fetch_us, "canada": fetch_canada, "nordics": fetch_nordics}


# ------------------------------------------------------------------ cache


class Universe:
    def __init__(self, path: Path):
        self._path = path
        self._lock = threading.Lock()
        self._data: dict = {"sources": {}}
        try:
            self._data = json.loads(path.read_text())
        except (OSError, ValueError):
            pass

    def symbols(self) -> list[dict]:
        with self._lock:
            return [s for src in self._data.get("sources", {}).values() for s in src.get("symbols", [])]

    def status(self) -> dict:
        with self._lock:
            return {k: {"count": len(v.get("symbols", [])), "updated": v.get("updated")} for k, v in self._data.get("sources", {}).items()}

    def refresh(self, force: bool = False) -> None:
        for name, fn in SOURCES.items():
            cur = self._data.get("sources", {}).get(name, {})
            if not force and time.time() - (cur.get("updated") or 0) < REFRESH_SECONDS - 600:
                continue
            try:
                syms = fn()
                if len(syms) < 20:
                    raise RuntimeError(f"only {len(syms)} symbols")
                seen: set[str] = set()
                syms = [s for s in syms if not (s["ticker"] in seen or seen.add(s["ticker"]))]
                with self._lock:
                    self._data.setdefault("sources", {})[name] = {"updated": time.time(), "symbols": syms}
                log.info("symbol universe: %s -> %d symbols", name, len(syms))
            except Exception as exc:  # noqa: BLE001
                log.warning("symbol universe: %s failed (%s); keeping %d cached", name, exc, len(cur.get("symbols", [])))
        with self._lock:
            tmp = self._path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self._data, separators=(",", ":")))
            os.replace(tmp, self._path)

    def start(self) -> None:
        def loop() -> None:
            while True:
                try:
                    self.refresh()
                except Exception as exc:  # noqa: BLE001
                    log.warning("symbol universe refresh failed: %s", exc)
                time.sleep(3600)  # checks hourly; each source refreshes once a day

        threading.Thread(target=loop, name="universe", daemon=True).start()
