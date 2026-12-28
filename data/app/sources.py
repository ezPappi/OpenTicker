"""Market data sources: Yahoo Finance (via yfinance) and an offline demo generator."""

from __future__ import annotations

import hashlib
import logging
import math
import re
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from . import markets
from .timeframes import BASES, Bar

log = logging.getLogger("openticker.sources")


def _day_ms(d: date) -> int:
    return int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp() * 1000)


def _hhmm(epoch_s: int, tz: str) -> str:
    dt = datetime.fromtimestamp(epoch_s, tz=ZoneInfo(tz))
    return f"{dt.hour:02d}{dt.minute:02d}"


class YahooSource:
    name = "yahoo"

    def __init__(self) -> None:
        import yfinance as yf  # imported lazily so demo mode works without network

        self._yf = yf

    def fetch(self, ticker: str, base: str, period: str, prepost: bool = False) -> tuple[list[Bar], dict]:
        """`prepost`: include pre-market and after-hours bars (intraday, US stocks only)."""
        m = re.fullmatch(r"(\d+)d", period)
        if base == "1m" and m and int(m.group(1)) > 7:
            return self._fetch_chunked(ticker, base, int(m.group(1)), prepost)
        t = self._yf.Ticker(ticker)
        try:
            df = t.history(
                period=period,
                interval=base,
                auto_adjust=False,  # split-adjusted, not dividend-adjusted (TradingView default)
                actions=False,
                prepost=prepost,
                raise_errors=True,
                timeout=20,
            )
        except Exception as exc:  # noqa: BLE001 - yfinance raises a zoo of types
            log.warning("yahoo history failed for %s %s %s: %s", ticker, base, period, exc)
            return [], {}
        return self._convert(df, base), self._meta(ticker, dict(getattr(t, "history_metadata", None) or {}))

    def _fetch_chunked(self, ticker: str, base: str, days: int, prepost: bool = False) -> tuple[list[Bar], dict]:
        """Yahoo serves 1-minute bars for the last 30 days, but at most 7 days per request."""
        t = self._yf.Ticker(ticker)
        end = datetime.now(timezone.utc)
        start_all = end - timedelta(days=days)
        merged: dict[int, Bar] = {}
        meta: dict = {}
        while end > start_all:
            start = max(start_all, end - timedelta(days=7))
            try:
                df = t.history(start=start, end=end, interval=base, auto_adjust=False, actions=False, prepost=prepost, raise_errors=True, timeout=20)
                for b in self._convert(df, base):
                    merged[b[0]] = b
                meta = meta or dict(getattr(t, "history_metadata", None) or {})
            except Exception as exc:  # noqa: BLE001
                log.debug("yahoo 1m chunk %s %s..%s: %s", ticker, start, end, exc)
            end = start
        return [merged[k] for k in sorted(merged)], self._meta(ticker, meta) if meta else {}

    def _convert(self, df, base: str) -> list[Bar]:  # noqa: ANN001 - pandas DataFrame
        bars: list[Bar] = []
        intraday = BASES[base]["minutes"] is not None
        for idx, row in zip(df.index, df.itertuples(index=False)):
            o, h, l, c = row.Open, row.High, row.Low, row.Close
            if any(v is None or (isinstance(v, float) and math.isnan(v)) for v in (o, h, l, c)):
                continue
            vol = row.Volume if hasattr(row, "Volume") else 0
            if vol is None or (isinstance(vol, float) and math.isnan(vol)):
                vol = 0
            if intraday:
                ts = int(idx.timestamp() * 1000)
            else:
                ts = _day_ms(idx.date())  # a daily bar opens at 00:00 UTC of its trading day
            bars.append((ts, float(o), float(h), float(l), float(c), float(vol)))
        bars.sort(key=lambda b: b[0])
        dedup: dict[int, Bar] = {}
        for b in bars:
            dedup[b[0]] = b
        return list(dedup.values())

    def _meta(self, ticker: str, m: dict) -> dict:
        prefix, tz_guess, session_guess = markets.venue(ticker)
        tz = m.get("exchangeTimezoneName") or tz_guess
        qtype = markets.QUOTE_TYPES.get(str(m.get("instrumentType", "")).upper()) or markets.classify(ticker)
        session = session_guess
        ctp = m.get("currentTradingPeriod")
        if qtype == "crypto":
            session = "24x7"
        elif isinstance(ctp, dict) and isinstance(ctp.get("regular"), dict):
            reg = ctp["regular"]
            try:
                start, end = _hhmm(int(reg["start"]), tz), _hhmm(int(reg["end"]), tz)
                if start != end:
                    session = f"{start}-{end}"
            except Exception:  # noqa: BLE001
                pass
        if qtype in ("forex", "futures"):
            session = None
        exch = str(m.get("exchangeName") or "")
        return {
            "timezone": tz,
            "currency": m.get("currency"),
            "description": m.get("longName") or m.get("shortName") or ticker,
            "type": qtype,
            "priceHint": m.get("priceHint"),
            "prefix": markets.EXCHANGES.get(exch.upper(), prefix),
            "session": session,
        }

    def search(self, q: str) -> list[dict]:
        try:
            s = self._yf.Search(
                q, max_results=15, news_count=0, lists_count=0, include_cb=False,
                recommended=0, raise_errors=False,
            )
            quotes = s.quotes or []
        except Exception as exc:  # noqa: BLE001
            log.warning("yahoo search failed for %r: %s", q, exc)
            return []
        out = []
        for r in quotes:
            sym = r.get("symbol")
            if not sym:
                continue
            exch = str(r.get("exchange") or "").upper()
            out.append(
                {
                    "ticker": sym,
                    "description": r.get("longname") or r.get("shortname") or sym,
                    "type": markets.QUOTE_TYPES.get(str(r.get("quoteType", "")).upper(), markets.classify(sym)),
                    "prefix": markets.EXCHANGES.get(exch) or markets.venue(sym)[0],
                    "exchange": r.get("exchDisp") or exch,
                }
            )
        return out


class DemoSource:
    """Deterministic synthetic prices — for trying the UI without network access.

    Prices are a smooth function of time, so every timeframe of a symbol agrees with
    every other one (multi-timeframe scripts behave sensibly).
    """

    name = "demo"

    def __init__(self, symbols: list[tuple[str, str, str, str]]):
        self._symbols = symbols

    @staticmethod
    def _h(*parts: object) -> int:
        return int.from_bytes(hashlib.blake2b("|".join(map(str, parts)).encode(), digest_size=8).digest(), "big")

    def _price(self, ticker: str, t_ms: int) -> float:
        seed = self._h(ticker)
        base = 10 ** (1 + (seed % 300) / 100)  # 10 .. 10_000
        ph = [(seed >> (8 * i)) % 628 / 100 for i in range(4)]
        d = t_ms / 86_400_000
        noise = (self._h(ticker, int(t_ms // 300_000)) % 2001 - 1000) / 1000
        lp = (
            0.0004 * d
            + 0.22 * math.sin(2 * math.pi * d / 410 + ph[0])
            + 0.09 * math.sin(2 * math.pi * d / 47 + ph[1])
            + 0.035 * math.sin(2 * math.pi * d / 6.3 + ph[2])
            + 0.012 * math.sin(2 * math.pi * d / 0.71 + ph[3])
            + 0.0025 * noise
        )
        return base * math.exp(lp - 0.0004 * 20000)

    def _bar(self, ticker: str, t0: int, span_ms: int, gap: bool = False) -> Bar:
        n = 8
        pts = [self._price(ticker, t0 + span_ms * i // n) for i in range(n + 1)]
        vol = 1000 + self._h(ticker, "v", t0) % 500_000
        if gap:
            # Daily bars open with an overnight gap (±1.5 %) from the previous close, like real ones.
            pts[0] = round(pts[0] * (1 + ((self._h(ticker, "gap", t0) % 301) - 150) / 10_000), 4)
        return (t0, pts[0], max(pts), min(pts), pts[-1], float(vol))

    def fetch(self, ticker: str, base: str, period: str, prepost: bool = False) -> tuple[list[Bar], dict]:
        prefix, tz, session = markets.venue(ticker)
        ext = markets.extended_session(ticker) if prepost else None
        if ext and BASES[base]["minutes"] is not None:
            session = ext  # demo: trade the whole extended tape
        kind = markets.classify(ticker)
        zone = ZoneInfo(tz)
        now = int(time.time() * 1000)
        days = {"1d": 1, "5d": 5, "29d": 29, "1mo": 31, "3mo": 92, "1y": 366, "60d": 60, "7d": 7, "730d": 730, "max": 7300}.get(period, 30)
        start_day = (datetime.now(tz=zone) - timedelta(days=days)).date()
        today = datetime.now(tz=zone).date()
        always_open = kind == "crypto"
        bars: list[Bar] = []
        minutes = BASES[base]["minutes"]

        def trading_day(d: date) -> bool:
            return always_open or d.weekday() < 5

        if minutes is None:
            d = start_day
            while d <= today:
                if base == "1d" and trading_day(d):
                    bars.append(self._bar(ticker, _day_ms(d), 86_400_000, gap=True))
                elif base == "1wk" and d.weekday() == 0:
                    bars.append(self._bar(ticker, _day_ms(d), 7 * 86_400_000))
                elif base == "1mo" and d.day == 1:
                    nxt = (d.replace(day=28) + timedelta(days=4)).replace(day=1)
                    bars.append(self._bar(ticker, _day_ms(d), (nxt - d).days * 86_400_000))
                d += timedelta(days=1)
        else:
            span = minutes * 60_000
            if session and session != "24x7" and not always_open:
                s0, s1 = session.split("-")
                open_hm, close_hm = (int(s0[:2]), int(s0[2:])), (int(s1[:2]), int(s1[2:]))
            else:
                open_hm, close_hm = (0, 0), (24, 0)
            d = start_day
            while d <= today:
                if trading_day(d):
                    o = datetime(d.year, d.month, d.day, open_hm[0], open_hm[1], tzinfo=zone)
                    c = (
                        datetime(d.year, d.month, d.day, tzinfo=zone) + timedelta(days=1)
                        if close_hm == (24, 0)
                        else datetime(d.year, d.month, d.day, close_hm[0], close_hm[1], tzinfo=zone)
                    )
                    t = int(o.timestamp() * 1000)
                    end = int(c.timestamp() * 1000)
                    while t < end and t <= now:
                        bars.append(self._bar(ticker, t, span))
                        t += span
                d += timedelta(days=1)
        desc = next((s[1] for s in self._symbols if s[0] == ticker), ticker)
        meta = {
            "timezone": tz,
            "currency": "NOK" if ticker.endswith(".OL") else "USD",
            "description": f"{desc} (demo data)",
            "type": kind,
            "priceHint": 2,
            "prefix": prefix,
            "session": markets.venue(ticker)[2] if kind not in ("forex", "futures") else None,
        }
        return bars, meta

    def search(self, q: str) -> list[dict]:
        ql = q.lower()
        hits = [s for s in self._symbols if ql in s[0].lower() or ql in s[1].lower()]
        return [
            {"ticker": t, "description": d, "type": k, "prefix": p, "exchange": p}
            for t, d, k, p in hits[:15]
        ]
