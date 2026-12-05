"""Company information: profile and key statistics, financial statements, analyst data
and regulatory filings.

Fundamentals and analyst data come from Yahoo Finance (through yfinance), the same source
as the prices. Filings come from the SEC's EDGAR system: every US-listed company, plus
foreign companies with a US listing (Equinor, Novo Nordisk, Shopify, the big Canadian
banks…), which file their annual reports there as 20-F / 40-F. Companies with no SEC
filings get links to the official announcement archive of their exchange.

Everything is cached in memory (fundamentals change at most a few times a day), and
EDGAR requests are throttled well under the SEC's 10-requests-per-second limit.
"""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import logging
import math
import os
import re
import threading
import time
import urllib.request
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Query

from . import markets
from .auth import User
from .state import DATA_DIR

log = logging.getLogger("openticker.fundamentals")

SOURCE_NAME = os.environ.get("OPENTICKER_SOURCE", "yahoo").lower()
SYMBOL_RE = re.compile(r"^[A-Za-z0-9^=.\-&]{1,32}$")

router = APIRouter(prefix="/api/fundamentals")

# --------------------------------------------------------------------------- helpers


def _num(v: Any) -> float | None:
    """A finite float, or None (NaN, inf, strings, None…)."""
    if v is None or isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _int(v: Any) -> int | None:
    f = _num(v)
    return int(f) if f is not None else None


def _day(v: Any) -> str | None:
    """Any date-ish value (date, datetime, pandas Timestamp, epoch seconds) → 'YYYY-MM-DD'."""
    if v is None:
        return None
    if isinstance(v, str):
        return v[:10] if re.match(r"^\d{4}-\d{2}-\d{2}", v) else None
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        if not math.isfinite(v) or v <= 0:
            return None
        if v > 1e11:  # milliseconds
            v = v / 1000
        return datetime.fromtimestamp(v, tz=timezone.utc).strftime("%Y-%m-%d")
    if hasattr(v, "strftime"):
        try:
            return v.strftime("%Y-%m-%d")
        except (ValueError, OSError):
            return None
    return None


def _str(v: Any, limit: int = 20000) -> str | None:
    if v is None:
        return None
    s = str(v).strip()
    return s[:limit] if s and s.lower() != "nan" else None


def _humanize(key: str) -> str:
    """'NetIncomeFromContinuingOperations' → 'Net Income From Continuing Operations'."""
    s = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", " ", key)
    return s.replace("P P E", "PP&E").replace(" And ", " and ").replace(" Of ", " of ").replace(" In ", " in ")


def _web_url(v: Any) -> str | None:
    s = _str(v, 300)
    if not s:
        return None
    if not s.startswith(("http://", "https://")):
        s = "https://" + s
    return s if urlparse(s).netloc else None


def _kind(ticker: str) -> str:
    return markets.classify(ticker)


def _suffix(ticker: str) -> str:
    t = ticker.upper()
    dot = t.rfind(".")
    return t[dot:] if dot > 0 else ""


# --------------------------------------------------------------------------- cache


class TTLCache:
    """Async memo with expiry. Concurrent requests for one key share a single fetch; a
    failed refresh serves the stale value when there is one."""

    def __init__(self, max_items: int = 600) -> None:
        self._items: OrderedDict[str, tuple[float, Any]] = OrderedDict()
        self._locks: dict[str, asyncio.Lock] = {}
        self._gate = asyncio.Semaphore(int(os.environ.get("OPENTICKER_FUNDAMENTALS_FETCHES", "3")))
        self._max = max_items

    async def get(self, key: str, ttl: float, fn: Callable[[], Any]) -> Any:
        now = time.time()
        hit = self._items.get(key)
        if hit and hit[0] > now:
            return hit[1]
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            hit = self._items.get(key)
            if hit and hit[0] > time.time():
                return hit[1]
            try:
                async with self._gate:
                    value = await asyncio.to_thread(fn)
            except HTTPException:
                raise
            except Exception as e:  # noqa: BLE001 - any source failure
                log.warning("fundamentals fetch %s failed: %s", key, e)
                if hit:
                    return hit[1]
                raise HTTPException(502, f"the data source did not answer ({type(e).__name__})") from None
            self._items[key] = (time.time() + ttl, value)
            self._items.move_to_end(key)
            while len(self._items) > self._max:
                old, _ = self._items.popitem(last=False)
                self._locks.pop(old, None)
            return value


cache = TTLCache()

# --------------------------------------------------------------------------- statements

# (Yahoo key, label, kind). kind: money | perShare | shares | pct (derived ratio)
INCOME_ROWS = [
    ("TotalRevenue", "Total revenue", "money"),
    ("CostOfRevenue", "Cost of revenue", "money"),
    ("GrossProfit", "Gross profit", "money"),
    ("OperatingExpense", "Operating expenses", "money"),
    ("ResearchAndDevelopment", "Research & development", "money"),
    ("SellingGeneralAndAdministration", "Selling, general & admin.", "money"),
    ("OperatingIncome", "Operating income", "money"),
    ("EBITDA", "EBITDA", "money"),
    ("EBIT", "EBIT", "money"),
    ("InterestExpense", "Interest expense", "money"),
    ("PretaxIncome", "Pretax income", "money"),
    ("TaxProvision", "Income tax", "money"),
    ("NetIncome", "Net income", "money"),
    ("NetIncomeCommonStockholders", "Net income to common", "money"),
    ("BasicEPS", "EPS (basic)", "perShare"),
    ("DilutedEPS", "EPS (diluted)", "perShare"),
    ("DilutedAverageShares", "Diluted shares outstanding", "shares"),
]
INCOME_DERIVED = [
    ("_GrossMargin", "Gross margin", "GrossProfit"),
    ("_OperatingMargin", "Operating margin", "OperatingIncome"),
    ("_NetMargin", "Net margin", "NetIncome"),
]
BALANCE_ROWS = [
    ("TotalAssets", "Total assets", "money"),
    ("CurrentAssets", "Current assets", "money"),
    ("CashCashEquivalentsAndShortTermInvestments", "Cash & short-term investments", "money"),
    ("CashAndCashEquivalents", "Cash & equivalents", "money"),
    ("Receivables", "Receivables", "money"),
    ("Inventory", "Inventory", "money"),
    ("TotalNonCurrentAssets", "Non-current assets", "money"),
    ("NetPPE", "Property, plant & equipment", "money"),
    ("GoodwillAndOtherIntangibleAssets", "Goodwill & intangibles", "money"),
    ("TotalLiabilitiesNetMinorityInterest", "Total liabilities", "money"),
    ("CurrentLiabilities", "Current liabilities", "money"),
    ("TotalDebt", "Total debt", "money"),
    ("LongTermDebt", "Long-term debt", "money"),
    ("NetDebt", "Net debt", "money"),
    ("StockholdersEquity", "Shareholders' equity", "money"),
    ("TotalEquityGrossMinorityInterest", "Total equity", "money"),
    ("RetainedEarnings", "Retained earnings", "money"),
    ("WorkingCapital", "Working capital", "money"),
    ("TangibleBookValue", "Tangible book value", "money"),
    ("OrdinarySharesNumber", "Shares outstanding", "shares"),
]
CASHFLOW_ROWS = [
    ("OperatingCashFlow", "Operating cash flow", "money"),
    ("CapitalExpenditure", "Capital expenditure", "money"),
    ("FreeCashFlow", "Free cash flow", "money"),
    ("InvestingCashFlow", "Investing cash flow", "money"),
    ("FinancingCashFlow", "Financing cash flow", "money"),
    ("CashDividendsPaid", "Dividends paid", "money"),
    ("RepurchaseOfCapitalStock", "Share buybacks", "money"),
    ("IssuanceOfDebt", "Debt issued", "money"),
    ("RepaymentOfDebt", "Debt repaid", "money"),
    ("StockBasedCompensation", "Stock-based compensation", "money"),
    ("DepreciationAndAmortization", "Depreciation & amortization", "money"),
    ("ChangeInWorkingCapital", "Change in working capital", "money"),
    ("ChangesInCash", "Change in cash", "money"),
    ("EndCashPosition", "Cash at end of period", "money"),
]
STATEMENTS = {"income": INCOME_ROWS, "balance": BALANCE_ROWS, "cashflow": CASHFLOW_ROWS}
PERIODS = ("annual", "quarterly")
MAX_COLUMNS = {"annual": 6, "quarterly": 8}
_SHARE_KEYS = re.compile(r"(EPS|Shares|SharesNumber|PerShare)")


def build_statement(statement: str, period: str, columns: list[tuple[str, dict[str, float | None]]],
                    ttm: dict[str, float | None] | None, currency: str | None) -> dict:
    """Assemble the statement payload from columns of {key: value} (oldest → newest)."""
    columns = columns[-MAX_COLUMNS[period]:]
    labels = [c[0] for c in columns]
    data = [c[1] for c in columns]
    if ttm:
        labels.append("TTM")
        data.append(ttm)

    def series(key: str) -> list[float | None]:
        return [d.get(key) for d in data]

    rows: list[dict] = []
    curated = STATEMENTS[statement]
    for key, label, kind in curated:
        vals = series(key)
        if any(v is not None for v in vals):
            rows.append({"key": key, "label": label, "kind": kind, "values": vals})
    if statement == "income":
        rev = series("TotalRevenue")
        for key, label, num_key in INCOME_DERIVED:
            num = series(num_key)
            vals = [n / r if n is not None and r not in (None, 0) else None for n, r in zip(num, rev)]
            if any(v is not None for v in vals):
                rows.append({"key": key, "label": label, "kind": "pct", "values": vals})
    known = {k for k, _, _ in curated}
    others = sorted({k for d in data for k, v in d.items() if v is not None} - known)
    more = []
    for key in others:
        vals = series(key)
        more.append({
            "key": key,
            "label": _humanize(key),
            "kind": "perShare" if "EPS" in key or "PerShare" in key else "shares" if _SHARE_KEYS.search(key) else "money",
            "values": vals,
        })
    return {"statement": statement, "period": period, "currency": currency, "columns": labels, "rows": rows, "more": more}


# --------------------------------------------------------------------------- Yahoo

INFO_STATS = [
    "marketCap", "enterpriseValue", "trailingPE", "forwardPE", "trailingPegRatio", "priceToSalesTrailing12Months",
    "priceToBook", "enterpriseToRevenue", "enterpriseToEbitda", "profitMargins", "grossMargins", "operatingMargins",
    "ebitdaMargins", "returnOnEquity", "returnOnAssets", "revenueGrowth", "earningsGrowth", "earningsQuarterlyGrowth",
    "totalRevenue", "revenuePerShare", "ebitda", "netIncomeToCommon", "grossProfits", "totalCash", "totalCashPerShare",
    "totalDebt", "debtToEquity", "currentRatio", "quickRatio", "freeCashflow", "operatingCashflow", "trailingEps",
    "forwardEps", "bookValue", "dividendRate", "trailingAnnualDividendRate", "trailingAnnualDividendYield",
    "payoutRatio", "fiveYearAvgDividendYield", "beta", "fiftyTwoWeekHigh", "fiftyTwoWeekLow", "fiftyDayAverage",
    "twoHundredDayAverage", "sharesOutstanding", "floatShares", "heldPercentInsiders", "heldPercentInstitutions",
    "shortPercentOfFloat", "shortRatio", "averageVolume", "currentPrice", "regularMarketPrice", "previousClose",
    "lastDividendValue",
]
TYPE_NAMES = {"EQUITY": "stock", "ETF": "fund", "MUTUALFUND": "fund", "INDEX": "index", "CURRENCY": "forex",
              "CRYPTOCURRENCY": "crypto", "FUTURE": "futures"}


def overview_from_info(ticker: str, info: dict, calendar: dict | None) -> dict:
    stats = {k: _num(info.get(k)) for k in INFO_STATS}
    price = stats.get("currentPrice") or stats.get("regularMarketPrice") or stats.get("previousClose")
    # Yahoo's own dividendYield field changed units in 2025 (percent vs fraction); derive it.
    rate = stats.get("dividendRate") or stats.get("trailingAnnualDividendRate")
    stats["dividendYield"] = rate / price if rate and price else stats.get("trailingAnnualDividendYield")
    if stats.get("fiveYearAvgDividendYield") is not None:  # reported in percent
        stats["fiveYearAvgDividendYield"] = stats["fiveYearAvgDividendYield"] / 100
    if stats.get("debtToEquity") is not None:  # reported in percent
        stats["debtToEquity"] = stats["debtToEquity"] / 100
    stats = {k: v for k, v in stats.items() if v is not None}

    officers = []
    for o in (info.get("companyOfficers") or [])[:8]:
        if isinstance(o, dict) and o.get("name"):
            officers.append({"name": _str(o.get("name"), 200), "title": _str(o.get("title"), 200),
                             "age": _int(o.get("age")), "pay": _num(o.get("totalPay"))})

    cal = calendar or {}
    earnings = cal.get("Earnings Date")
    if not isinstance(earnings, (list, tuple)):
        earnings = [earnings] if earnings else []
    next_earnings = [d for d in (_day(e) for e in earnings) if d]
    if not next_earnings:
        start, end = _day(info.get("earningsTimestampStart")), _day(info.get("earningsTimestampEnd"))
        next_earnings = [d for d in (start, end if end != start else None) if d] or \
            [d for d in [_day(info.get("earningsTimestamp"))] if d]

    qt = _str(info.get("quoteType"), 30) or ""
    return {
        "symbol": ticker,
        "name": _str(info.get("longName"), 300) or _str(info.get("shortName"), 300) or ticker,
        "type": TYPE_NAMES.get(qt.upper(), _kind(ticker)),
        "exchange": _str(info.get("fullExchangeName"), 100) or _str(info.get("exchange"), 50),
        "currency": _str(info.get("currency"), 10),
        "financialCurrency": _str(info.get("financialCurrency"), 10) or _str(info.get("currency"), 10),
        "profile": {
            "sector": _str(info.get("sector") or info.get("category"), 200),
            "industry": _str(info.get("industry") or info.get("fundFamily"), 200),
            "country": _str(info.get("country"), 100),
            "city": _str(info.get("city"), 100),
            "website": _web_url(info.get("website")),
            "irWebsite": _web_url(info.get("irWebsite")),
            "employees": _int(info.get("fullTimeEmployees")),
            "summary": _str(info.get("longBusinessSummary")),
            "officers": officers,
        },
        "stats": stats,
        "events": {
            "nextEarnings": next_earnings[:2],
            "exDividend": _day(cal.get("Ex-Dividend Date")) or _day(info.get("exDividendDate")),
            "dividendDate": _day(cal.get("Dividend Date")) or _day(info.get("dividendDate")),
            "lastFiscalYearEnd": _day(info.get("lastFiscalYearEnd")),
            "mostRecentQuarter": _day(info.get("mostRecentQuarter")),
        },
        "consensus": {
            "key": _str(info.get("recommendationKey"), 30),
            "mean": _num(info.get("recommendationMean")),
            "analysts": _int(info.get("numberOfAnalystOpinions")),
            "targetMean": _num(info.get("targetMeanPrice")),
            "targetHigh": _num(info.get("targetHighPrice")),
            "targetLow": _num(info.get("targetLowPrice")),
            "price": price,
        },
    }


def _frame_columns(df: Any) -> list[tuple[str, dict[str, float | None]]]:
    """A yfinance statement DataFrame (rows = line items, columns = period ends) → columns
    oldest first, each {key: value}; empty columns dropped."""
    if df is None or getattr(df, "empty", True):
        return []
    out = []
    for col in df.columns:
        values = {str(k): _num(v) for k, v in df[col].items()}
        if any(v is not None for v in values.values()):
            out.append((_day(col) or str(col), values))
    out.sort(key=lambda c: c[0])
    return out


def _records(df: Any) -> list[tuple[Any, dict]]:
    if df is None or getattr(df, "empty", True):
        return []
    return [(idx, row.to_dict()) for idx, row in df.iterrows()]


PERIOD_LABELS = {"0q": "Current quarter", "+1q": "Next quarter", "0y": "Current year", "+1y": "Next year",
                 "+5y": "Next 5 years (per year)", "-5y": "Past 5 years (per year)"}


class YahooFundamentals:
    def __init__(self) -> None:
        import yfinance as yf  # noqa: PLC0415 - lazy, like the price source

        self._yf = yf

    def _ticker(self, ticker: str) -> Any:
        return self._yf.Ticker(ticker)

    def overview(self, ticker: str) -> dict:
        t = self._ticker(ticker)
        info = t.info or {}
        if not info or (len(info) <= 3 and "quoteType" not in info):
            raise HTTPException(404, f"no company information for {ticker}")
        calendar = None
        if (info.get("quoteType") or "").upper() == "EQUITY":
            try:
                calendar = t.calendar
            except Exception as e:  # noqa: BLE001
                log.debug("calendar %s: %s", ticker, e)
        return overview_from_info(ticker, info, calendar if isinstance(calendar, dict) else None)

    def statement(self, ticker: str, statement: str, period: str, currency: str | None) -> dict:
        t = self._ticker(ticker)
        freq = "yearly" if period == "annual" else "quarterly"
        get = {"income": t.get_income_stmt, "balance": t.get_balance_sheet, "cashflow": t.get_cashflow}[statement]
        columns = _frame_columns(get(freq=freq))
        ttm = None
        if period == "annual" and statement in ("income", "cashflow"):
            try:
                trailing = _frame_columns(get(freq="trailing"))
                ttm = trailing[-1][1] if trailing else None
            except Exception as e:  # noqa: BLE001 - TTM is a bonus
                log.debug("ttm %s: %s", ticker, e)
        return build_statement(statement, period, columns, ttm, currency)

    def events(self, ticker: str) -> dict:
        return _events_from_yahoo(self._ticker(ticker))

    def analysis(self, ticker: str) -> dict:
        t = self._ticker(ticker)
        out: dict[str, Any] = {}

        def part(name: str, fn: Callable[[], Any]) -> None:
            try:
                out[name] = fn()
            except Exception as e:  # noqa: BLE001 - every part is optional
                log.debug("analysis %s %s: %s", ticker, name, e)
                out[name] = None

        part("targets", lambda: {k: _num(v) for k, v in (t.analyst_price_targets or {}).items()} or None)
        part("recommendations", lambda: [
            {"period": _str(r.get("period"), 10), **{k: _int(r.get(k)) or 0 for k in ("strongBuy", "buy", "hold", "sell", "strongSell")}}
            for _, r in _records(t.recommendations)
        ])

        def upgrades() -> list[dict]:
            rows = []
            for idx, r in _records(t.upgrades_downgrades)[:60]:
                rows.append({
                    "date": _day(idx), "firm": _str(r.get("Firm"), 120), "to": _str(r.get("ToGrade"), 60),
                    "from": _str(r.get("FromGrade"), 60), "action": _str(r.get("Action"), 20),
                    "target": _num(r.get("currentPriceTarget")) or None, "priorTarget": _num(r.get("priorPriceTarget")) or None,
                })
            rows.sort(key=lambda x: x["date"] or "", reverse=True)
            return rows[:40]

        part("upgrades", upgrades)
        part("earningsEstimate", lambda: [
            {"period": str(i), "label": PERIOD_LABELS.get(str(i), str(i)), "analysts": _int(r.get("numberOfAnalysts")),
             "avg": _num(r.get("avg")), "low": _num(r.get("low")), "high": _num(r.get("high")),
             "yearAgo": _num(r.get("yearAgoEps")), "growth": _num(r.get("growth"))}
            for i, r in _records(t.earnings_estimate)
        ])
        part("revenueEstimate", lambda: [
            {"period": str(i), "label": PERIOD_LABELS.get(str(i), str(i)), "analysts": _int(r.get("numberOfAnalysts")),
             "avg": _num(r.get("avg")), "low": _num(r.get("low")), "high": _num(r.get("high")),
             "yearAgo": _num(r.get("yearAgoRevenue")), "growth": _num(r.get("growth"))}
            for i, r in _records(t.revenue_estimate)
        ])
        part("epsTrend", lambda: [
            {"period": str(i), "label": PERIOD_LABELS.get(str(i), str(i)), "current": _num(r.get("current")),
             "d7": _num(r.get("7daysAgo")), "d30": _num(r.get("30daysAgo")), "d60": _num(r.get("60daysAgo")),
             "d90": _num(r.get("90daysAgo"))}
            for i, r in _records(t.eps_trend)
        ])
        part("epsRevisions", lambda: [
            {"period": str(i), "label": PERIOD_LABELS.get(str(i), str(i)), "up7": _int(r.get("upLast7days")),
             "up30": _int(r.get("upLast30days")), "down7": _int(r.get("downLast7days")),
             "down30": _int(r.get("downLast30days"))}
            for i, r in _records(t.eps_revisions)
        ])
        part("earningsHistory", lambda: sorted([
            {"date": _day(i), "estimate": _num(r.get("epsEstimate")), "actual": _num(r.get("epsActual")),
             "surprise": _num(r.get("surprisePercent"))}
            for i, r in _records(t.earnings_history)
        ], key=lambda x: x["date"] or ""))
        part("growth", lambda: [
            {"period": str(i), "label": PERIOD_LABELS.get(str(i), str(i)), "stock": _num(r.get("stock")),
             "index": _num(r.get("index"))}
            for i, r in _records(t.growth_estimates)
        ])
        return out


def _ms(ts: Any) -> int | None:
    """A pandas Timestamp / datetime / date → epoch ms (naive values are taken as UTC)."""
    try:
        if hasattr(ts, "to_pydatetime"):
            ts = ts.to_pydatetime()
        if isinstance(ts, datetime):
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=timezone.utc)
            return int(ts.timestamp() * 1000)
        if isinstance(ts, date):
            return int(datetime(ts.year, ts.month, ts.day, tzinfo=timezone.utc).timestamp() * 1000)
    except (ValueError, OverflowError, OSError):
        return None
    return None


def _date_ms(ts: Any) -> int | None:
    """A date-only event (ex-dividend, split) → midnight UTC of its own calendar date, so it
    lands on that day's bar whatever the exchange's time zone."""
    try:
        d = ts.date() if hasattr(ts, "date") and callable(ts.date) else ts
        return int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp() * 1000)
    except (AttributeError, ValueError, TypeError):
        return None


def _events_from_yahoo(t: Any) -> dict:
    out: dict[str, Any] = {"dividends": [], "splits": [], "earnings": []}
    try:
        for idx, v in t.dividends.items():
            amt, ms = _num(v), _date_ms(idx)
            if amt and ms:
                out["dividends"].append({"time": ms, "amount": amt})
    except Exception as e:  # noqa: BLE001
        log.debug("dividends: %s", e)
    try:
        for idx, v in t.splits.items():
            r, ms = _num(v), _date_ms(idx)
            if r and ms:
                out["splits"].append({"time": ms, "ratio": r})
    except Exception as e:  # noqa: BLE001
        log.debug("splits: %s", e)
    try:
        df = t.get_earnings_dates(limit=60)
        for idx, row in _records(df):
            ms = _ms(idx)
            if not ms:
                continue
            surprise = _num(row.get("Surprise(%)"))
            out["earnings"].append({
                "time": ms,
                "estimate": _num(row.get("EPS Estimate")),
                "actual": _num(row.get("Reported EPS")),
                "surprise": surprise / 100 if surprise is not None else None,
            })
    except Exception as e:  # noqa: BLE001 - the earnings calendar is scraped; fall back below
        log.debug("earnings dates: %s", e)
    if not out["earnings"]:
        try:  # the last four quarters, at least
            for idx, row in _records(t.earnings_history):
                ms = _date_ms(idx)
                if ms:
                    out["earnings"].append({"time": ms, "estimate": _num(row.get("epsEstimate")),
                                            "actual": _num(row.get("epsActual")), "surprise": _num(row.get("surprisePercent"))})
        except Exception as e:  # noqa: BLE001
            log.debug("earnings history: %s", e)
    try:
        cal = t.calendar or {}
        dates = cal.get("Earnings Date") or []
        if not isinstance(dates, (list, tuple)):
            dates = [dates]
        known = {e["time"] // 86_400_000 for e in out["earnings"]}
        for d in dates[:1]:
            ms = _date_ms(d)
            if ms and ms // 86_400_000 not in known and ms > time.time() * 1000 - 86_400_000:
                out["earnings"].append({"time": ms, "estimate": _num(cal.get("Earnings Average")), "actual": None,
                                        "surprise": None, "dateOnly": True})
        ex, pay = _date_ms(cal.get("Ex-Dividend Date")), _date_ms(cal.get("Dividend Date"))
        if ex and ex > time.time() * 1000 - 86_400_000 and not any(abs(d["time"] - ex) < 86_400_000 for d in out["dividends"]):
            out["dividends"].append({"time": ex, "amount": None, "payDate": pay, "upcoming": True})
        elif pay:
            for d in out["dividends"]:
                if ex and abs(d["time"] - ex) < 86_400_000:
                    d["payDate"] = pay
    except Exception as e:  # noqa: BLE001
        log.debug("calendar: %s", e)
    now = time.time() * 1000
    for e in out["earnings"]:
        e["upcoming"] = e["time"] > now and e.get("actual") is None
    for k in out:
        out[k].sort(key=lambda x: x["time"])
    return out


# --------------------------------------------------------------------------- demo


class DemoFundamentals:
    """Deterministic made-up fundamentals, so the panel can be tried without network."""

    @staticmethod
    def _r(*parts: object) -> float:
        h = hashlib.blake2b("|".join(map(str, parts)).encode(), digest_size=8).digest()
        return int.from_bytes(h, "big") / 2**64

    def overview(self, ticker: str) -> dict:
        r = lambda k: self._r(ticker, k)  # noqa: E731
        rev = 1e9 * (2 + 200 * r("rev"))
        margin = 0.05 + 0.25 * r("margin")
        price = 20 + 400 * r("price")
        shares = rev * (1 + 4 * r("ps")) / price
        info = {
            "longName": f"{ticker.split('.')[0]} Demo Holdings", "quoteType": "EQUITY", "currency": "USD",
            "financialCurrency": "USD", "fullExchangeName": "Demo Exchange", "sector": "Technology",
            "industry": "Software—Application", "country": "Norway", "city": "Oslo", "website": "https://example.com",
            "fullTimeEmployees": int(500 + 20000 * r("emp")),
            "longBusinessSummary": "Synthetic company used in demo mode. Every number on this page is made up.",
            "companyOfficers": [{"name": "Kari Nordmann", "title": "Chief Executive Officer", "age": 52, "totalPay": 1.2e6},
                                {"name": "Ola Nordmann", "title": "Chief Financial Officer", "age": 47, "totalPay": 8.1e5}],
            "marketCap": price * shares, "enterpriseValue": price * shares * 1.1, "trailingPE": price / (rev * margin / shares),
            "forwardPE": price / (rev * margin * 1.1 / shares), "priceToSalesTrailing12Months": price * shares / rev,
            "priceToBook": 1 + 6 * r("pb"), "enterpriseToEbitda": 6 + 14 * r("eve"), "profitMargins": margin,
            "grossMargins": margin + 0.3, "operatingMargins": margin + 0.05, "returnOnEquity": 0.05 + 0.3 * r("roe"),
            "returnOnAssets": 0.02 + 0.1 * r("roa"), "revenueGrowth": -0.05 + 0.3 * r("g"), "totalRevenue": rev,
            "netIncomeToCommon": rev * margin, "totalCash": rev * 0.2, "totalDebt": rev * 0.3, "debtToEquity": 40 + 80 * r("de"),
            "currentRatio": 0.8 + 2 * r("cr"), "freeCashflow": rev * margin * 0.8, "trailingEps": rev * margin / shares,
            "forwardEps": rev * margin * 1.1 / shares, "dividendRate": price * 0.03 * r("div"), "payoutRatio": 0.4 * r("div"),
            "beta": 0.6 + r("beta"), "fiftyTwoWeekHigh": price * 1.25, "fiftyTwoWeekLow": price * 0.7, "sharesOutstanding": shares,
            "currentPrice": price, "recommendationKey": "buy", "recommendationMean": 1.8 + r("rm"),
            "numberOfAnalystOpinions": int(5 + 25 * r("na")), "targetMeanPrice": price * 1.12,
            "targetHighPrice": price * 1.45, "targetLowPrice": price * 0.8,
        }
        today = date.today()
        cal = {"Earnings Date": [today + timedelta(days=int(10 + 60 * r("ed")))],
               "Ex-Dividend Date": today + timedelta(days=int(5 + 40 * r("xd")))}
        return overview_from_info(ticker, info, cal)

    def statement(self, ticker: str, statement: str, period: str, currency: str | None) -> dict:
        n = 5 if period == "annual" else 8
        today = date.today()
        columns = []
        for i in range(n):
            back = n - 1 - i
            if period == "annual":
                end = date(today.year - 1 - back, 12, 31)
            else:  # quarter ends, the latest one completed first
                q = (today.year * 4 + (today.month - 1) // 3) - 1 - back
                y, m = divmod(q, 4)
                end = date(y, m * 3 + 3, 1) + timedelta(days=31)
                end = end.replace(day=1) - timedelta(days=1)
            scale = (1 if period == "annual" else 0.25) * (1 + 0.08 * i)
            rev = 1e9 * (2 + 200 * self._r(ticker, "rev")) * scale * (0.9 + 0.2 * self._r(ticker, end))
            gp, oi = rev * 0.55, rev * 0.2
            ni = oi * 0.78
            shares = 1e8 * (1 + 10 * self._r(ticker, "sh"))
            v = {
                "TotalRevenue": rev, "CostOfRevenue": rev - gp, "GrossProfit": gp, "OperatingExpense": gp - oi,
                "ResearchAndDevelopment": rev * 0.12, "SellingGeneralAndAdministration": gp - oi - rev * 0.12,
                "OperatingIncome": oi, "EBITDA": oi * 1.2, "EBIT": oi, "PretaxIncome": oi * 0.97, "TaxProvision": oi * 0.19,
                "NetIncome": ni, "NetIncomeCommonStockholders": ni, "DilutedEPS": ni / shares, "BasicEPS": ni / shares * 1.01,
                "DilutedAverageShares": shares, "TotalAssets": rev * 2.1, "CurrentAssets": rev * 0.8,
                "CashAndCashEquivalents": rev * 0.25, "TotalLiabilitiesNetMinorityInterest": rev * 1.1, "TotalDebt": rev * 0.4,
                "StockholdersEquity": rev, "OrdinarySharesNumber": shares, "OperatingCashFlow": ni * 1.3,
                "CapitalExpenditure": -rev * 0.06, "FreeCashFlow": ni * 1.3 - rev * 0.06, "CashDividendsPaid": -ni * 0.4,
                "OtherNonCashItems": rev * 0.01,
            }
            columns.append((end.isoformat(), v))
        ttm = columns[-1][1] if period == "annual" and statement != "balance" else None
        return build_statement(statement, period, columns, ttm, currency or "USD")

    def events(self, ticker: str) -> dict:
        today = date.today()
        out: dict[str, Any] = {"dividends": [], "splits": [], "earnings": []}
        base = 0.5 + 3 * self._r(ticker, "div")
        for q in range(-24, 2):  # six years of quarters, plus the next one
            y, m = divmod(today.year * 12 + today.month - 1 + q * 3, 12)
            day = date(y, m + 1, 1)
            ms = _ms(day + timedelta(days=int(5 + 15 * self._r(ticker, "e", q))))
            upcoming = q > 0
            est = (0.8 + 0.4 * self._r(ticker, "est")) * (1 + q * 0.01)
            act = None if upcoming else est * (0.9 + 0.2 * self._r(ticker, "act", q))
            out["earnings"].append({"time": ms, "estimate": est, "actual": act,
                                    "surprise": None if act is None else act / est - 1, "upcoming": upcoming})
            if q % 2 == 0:
                out["dividends"].append({"time": _ms(day + timedelta(days=int(20 + 5 * self._r(ticker, "d", q)))),
                                         "amount": round(base * (1 + 0.02 * (q + 24) / 2), 2), "upcoming": upcoming})
        out["splits"].append({"time": _ms(today - timedelta(days=900)), "ratio": 4.0})
        return out

    def analysis(self, ticker: str) -> dict:
        r = lambda k: self._r(ticker, k)  # noqa: E731
        price = 20 + 400 * r("price")
        today = date.today()
        eps = 1 + 10 * r("eps")
        return {
            "targets": {"current": price, "low": price * 0.8, "high": price * 1.45, "mean": price * 1.12, "median": price * 1.1},
            "recommendations": [{"period": p, "strongBuy": int(2 + 8 * r(p + "sb")), "buy": int(3 + 10 * r(p + "b")),
                                 "hold": int(2 + 8 * r(p + "h")), "sell": int(2 * r(p + "s")), "strongSell": 0}
                                for p in ("0m", "-1m", "-2m", "-3m")],
            "upgrades": [{"date": (today - timedelta(days=9 * i + 2)).isoformat(), "firm": f"Demo Securities {i + 1}",
                          "to": ["Buy", "Overweight", "Hold", "Outperform"][i % 4], "from": ["Hold", "Neutral", "Buy", ""][i % 4],
                          "action": ["up", "init", "down", "main"][i % 4], "target": price * (1 + 0.05 * (i % 5)),
                          "priorTarget": price} for i in range(8)],
            "earningsEstimate": [{"period": p, "label": PERIOD_LABELS[p], "analysts": 12, "avg": eps * m, "low": eps * m * 0.9,
                                  "high": eps * m * 1.1, "yearAgo": eps * m * 0.92, "growth": 0.087}
                                 for p, m in (("0q", 0.25), ("+1q", 0.26), ("0y", 1), ("+1y", 1.1))],
            "revenueEstimate": [{"period": p, "label": PERIOD_LABELS[p], "analysts": 10, "avg": 1e9 * m, "low": 0.95e9 * m,
                                 "high": 1.05e9 * m, "yearAgo": 0.93e9 * m, "growth": 0.075}
                                for p, m in (("0q", 2.5), ("+1q", 2.6), ("0y", 10), ("+1y", 11))],
            "epsTrend": [{"period": p, "label": PERIOD_LABELS[p], "current": eps * m, "d7": eps * m, "d30": eps * m * 0.98,
                          "d60": eps * m * 0.97, "d90": eps * m * 0.95} for p, m in (("0q", 0.25), ("0y", 1), ("+1y", 1.1))],
            "epsRevisions": [{"period": p, "label": PERIOD_LABELS[p], "up7": 1, "up30": 4, "down7": 0, "down30": 1}
                             for p in ("0q", "0y")],
            "earningsHistory": [{"date": (today - timedelta(days=91 * (4 - i))).isoformat(), "estimate": eps * 0.25,
                                 "actual": eps * 0.25 * (0.95 + 0.12 * r(f"a{i}")), "surprise": -0.05 + 0.12 * r(f"a{i}")}
                                for i in range(4)],
            "growth": [{"period": p, "label": PERIOD_LABELS[p], "stock": g, "index": g * 0.6}
                       for p, g in (("0q", 0.08), ("0y", 0.1), ("+1y", 0.12), ("+5y", 0.11))],
        }


# --------------------------------------------------------------------------- SEC EDGAR

FORM_CATEGORIES = [
    ("annual", re.compile(r"^(10-K|10-KT|20-F|40-F|ARS)(/A)?$")),
    ("quarterly", re.compile(r"^10-Q(/A)?$")),
    ("current", re.compile(r"^(8-K|6-K)(/A)?$")),
    ("insider", re.compile(r"^(3|4|5|144)(/A)?$")),
    ("ownership", re.compile(r"^(SC |SCHEDULE )?13[DG]|^13F")),
    ("proxy", re.compile(r"^(DEF|DEFA|PRE|DEFM|PREM)\s?14[AC]")),
    ("registration", re.compile(r"^(S-\d|F-\d+|424B\d|FWP|POS AM|S-\d+/A|F-\d+/A)")),
]
ITEMS_8K = {
    "1.01": "Material agreement", "1.02": "Agreement terminated", "1.03": "Bankruptcy", "1.05": "Cybersecurity incident",
    "2.01": "Acquisition or disposal", "2.02": "Results of operations", "2.03": "New financial obligation",
    "2.05": "Exit or restructuring costs", "2.06": "Impairment", "3.01": "Listing notice", "3.02": "Unregistered equity sale",
    "3.03": "Change to shareholder rights", "4.01": "Auditor change", "4.02": "Non-reliance on prior statements",
    "5.01": "Change in control", "5.02": "Officers or directors change", "5.03": "Charter or bylaws amended",
    "5.07": "Shareholder vote", "7.01": "Regulation FD disclosure", "8.01": "Other events", "9.01": "Financial statements and exhibits",
}
FORM_NAMES = {
    "10-K": "Annual report", "10-Q": "Quarterly report", "8-K": "Current report", "20-F": "Annual report (foreign issuer)",
    "40-F": "Annual report (Canadian issuer)", "6-K": "Report of foreign issuer", "DEF 14A": "Proxy statement",
    "4": "Insider transaction", "3": "Insider initial holding", "5": "Insider annual statement", "144": "Planned insider sale",
    "SC 13G": "Passive >5% ownership", "SC 13D": "Active >5% ownership", "S-8": "Employee share plan registration",
}
LEGAL_WORDS = {"inc", "incorporated", "corp", "corporation", "co", "company", "ltd", "limited", "plc", "asa", "as", "ab",
               "publ", "oyj", "abp", "a", "s", "sa", "nv", "se", "ag", "the", "adr", "ads", "llc", "lp", "holding", "holdings"}


def norm_name(name: str) -> str:
    words = re.sub(r"[^a-z0-9 ]+", " ", name.lower().replace("&", " and ")).split()
    while words and words[-1] in LEGAL_WORDS:
        words.pop()
    while words and words[0] == "the":
        words.pop(0)
    return " ".join(words)


def category_of(form: str) -> str:
    f = form.upper().strip()
    for cat, rx in FORM_CATEGORIES:
        if rx.match(f):
            return cat
    return "other"


def describe(form: str, items: str, doc_description: str) -> str:
    base = form.upper().replace("/A", "")
    if base == "8-K" and items:
        names = [ITEMS_8K[i.strip()] for i in items.split(",") if i.strip() in ITEMS_8K and i.strip() != "9.01"]
        if names:
            return "; ".join(names)
    name = FORM_NAMES.get(base)
    if name:
        return name + (" (amended)" if form.upper().endswith("/A") else "")
    return doc_description or ""


def parse_submissions(doc: dict, limit: int = 400) -> list[dict]:
    """data.sec.gov/submissions JSON → filing rows, newest first."""
    cik = int(doc.get("cik") or 0)
    recent = (doc.get("filings") or {}).get("recent") or {}
    acc = recent.get("accessionNumber") or []
    out = []
    for i, a in enumerate(acc[:limit]):
        def col(name: str) -> str:
            v = recent.get(name) or []
            return str(v[i]) if i < len(v) and v[i] is not None else ""

        form, primary = col("form"), col("primaryDocument")
        folder = f"https://www.sec.gov/Archives/edgar/data/{cik}/{a.replace('-', '')}"
        out.append({
            "form": form,
            "category": category_of(form),
            "date": col("filingDate") or None,
            "reportDate": col("reportDate") or None,
            "description": describe(form, col("items"), col("primaryDocDescription")),
            "url": f"{folder}/{primary}" if primary else f"{folder}/{a}-index.htm",
            "indexUrl": f"{folder}/{a}-index.htm",
        })
    return out


def official_links(ticker: str) -> list[dict]:
    suffix = _suffix(ticker)
    links: list[dict] = []
    if suffix == ".OL":
        links.append({"label": "Oslo Børs NewsWeb — company announcements", "url": "https://newsweb.oslobors.no/"})
        links.append({"label": "Euronext Oslo — company news", "url": "https://live.euronext.com/en/markets/oslo/company-news"})
    elif suffix in (".ST", ".CO", ".HE", ".IC"):
        links.append({"label": "Nasdaq Nordic — company news", "url": "https://www.nasdaq.com/european-market-activity/news/company-news"})
    elif suffix in (".TO", ".V", ".CN", ".NE"):
        links.append({"label": "SEDAR+ — Canadian filings", "url": "https://www.sedarplus.ca/landingpage/"})
    return links


class Edgar:
    TICKERS_URL = "https://www.sec.gov/files/company_tickers.json"
    SUBMISSIONS_URL = "https://data.sec.gov/submissions/CIK{cik:010d}.json"

    def __init__(self, path: Path, user_agent: str) -> None:
        self._path = path
        self._ua = user_agent
        self._lock = threading.Lock()
        self._last = 0.0
        self._loaded_at = 0.0
        self._by_ticker: dict[str, tuple[int, str]] = {}
        self._by_name: dict[str, tuple[int, str, str]] = {}

    def _get(self, url: str) -> Any:
        with self._lock:  # ≤ 5 requests/second, under the SEC's 10/s fair-access limit
            wait = self._last + 0.2 - time.time()
            if wait > 0:
                time.sleep(wait)
            self._last = time.time()
        req = urllib.request.Request(url, headers={"User-Agent": self._ua, "Accept-Encoding": "gzip, deflate",
                                                   "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=20) as resp:  # noqa: S310 - fixed sec.gov URLs
            body = resp.read()
            if resp.headers.get("Content-Encoding") == "gzip":
                body = gzip.decompress(body)
        return json.loads(body)

    def _index(self, raw: dict) -> None:
        by_ticker: dict[str, tuple[int, str]] = {}
        by_name: dict[str, tuple[int, str, str]] = {}
        for row in raw.values() if isinstance(raw, dict) else []:
            try:
                cik, tick, title = int(row["cik_str"]), str(row["ticker"]).upper(), str(row["title"])
            except (KeyError, TypeError, ValueError):
                continue
            by_ticker.setdefault(tick, (cik, title))
            by_name.setdefault(norm_name(title), (cik, title, tick))
        self._by_ticker, self._by_name = by_ticker, by_name

    def _ensure_index(self) -> None:
        if self._by_ticker and time.time() - self._loaded_at < 86400:
            return
        raw = None
        try:
            if self._path.exists() and time.time() - self._path.stat().st_mtime < 86400:
                raw = json.loads(self._path.read_text())
        except (OSError, ValueError):
            raw = None
        if raw is None:
            try:
                raw = self._get(self.TICKERS_URL)
                tmp = self._path.with_suffix(".tmp")
                tmp.write_text(json.dumps(raw))
                tmp.replace(self._path)
            except Exception as e:  # noqa: BLE001
                log.warning("SEC ticker list download failed: %s", e)
                if self._path.exists():  # an old copy beats nothing
                    raw = json.loads(self._path.read_text())
                else:
                    raise
        self._index(raw)
        self._loaded_at = time.time()

    def resolve(self, ticker: str, name: str | None) -> tuple[int, str, str, str] | None:
        """(cik, SEC company name, SEC ticker, how) for a Yahoo ticker, or None."""
        self._ensure_index()
        t = ticker.upper()
        if not _suffix(t) and _kind(t) == "stock":
            hit = self._by_ticker.get(t) or self._by_ticker.get(t.replace("-", "."))
            if hit:
                return hit[0], hit[1], t, "ticker"
        if name:
            key = norm_name(name)
            hit2 = self._by_name.get(key) if key else None
            if hit2:
                return hit2[0], hit2[1], hit2[2], "name"
        return None

    def filings(self, cik: int) -> list[dict]:
        return parse_submissions(self._get(self.SUBMISSIONS_URL.format(cik=cik)))


def _sec_user_agent() -> str:
    ua = os.environ.get("SEC_USER_AGENT", "").strip()
    if ua:
        return ua
    contact = os.environ.get("SMTP_FROM", "").strip() or os.environ.get("SMTP_USER", "").strip()
    m = re.search(r"[\w.+-]+@[\w-]+(\.[\w-]+)+", contact)
    host = urlparse(os.environ.get("OPENTICKER_PUBLIC_URL", "")).hostname or "localhost"
    return f"OpenTicker {host} {m.group(0) if m else 'admin@' + host}"


# --------------------------------------------------------------------------- wiring

provider: YahooFundamentals | DemoFundamentals = DemoFundamentals() if SOURCE_NAME == "demo" else YahooFundamentals()
edgar = Edgar(DATA_DIR / "sec_tickers.json", _sec_user_agent())
NO_FUNDAMENTALS = {"index": "an index", "forex": "a currency pair", "crypto": "a cryptocurrency", "futures": "a futures contract"}


def _check(symbol: str) -> str:
    if not SYMBOL_RE.match(symbol):
        raise HTTPException(400, "bad symbol")
    return symbol.upper()


def _unsupported(ticker: str) -> dict | None:
    kind = _kind(ticker)
    if kind in NO_FUNDAMENTALS:
        return {"symbol": ticker, "unsupported": f"{ticker} is {NO_FUNDAMENTALS[kind]} — there is no company data for it."}
    return None


async def _overview(ticker: str) -> dict:
    return await cache.get(f"ov:{ticker}", 6 * 3600, lambda: provider.overview(ticker))


@router.get("/overview")
async def overview(_: User, symbol: str) -> dict:
    ticker = _check(symbol)
    return _unsupported(ticker) or await _overview(ticker)


@router.get("/financials")
async def financials(_: User, symbol: str, statement: str = Query("income"), period: str = Query("annual")) -> dict:
    ticker = _check(symbol)
    if statement not in STATEMENTS or period not in PERIODS:
        raise HTTPException(400, "statement must be income|balance|cashflow and period annual|quarterly")
    if (u := _unsupported(ticker)) is not None:
        return u
    ov = await _overview(ticker)
    if ov.get("type") == "fund":
        return {"symbol": ticker, "unsupported": "Funds don't publish company financial statements."}
    currency = ov.get("financialCurrency")
    return await cache.get(f"fin:{ticker}:{statement}:{period}", 12 * 3600,
                           lambda: provider.statement(ticker, statement, period, currency))


@router.get("/analysis")
async def analysis(_: User, symbol: str) -> dict:
    ticker = _check(symbol)
    if (u := _unsupported(ticker)) is not None:
        return u
    ov = await _overview(ticker)
    data = await cache.get(f"an:{ticker}", 3 * 3600, lambda: provider.analysis(ticker))
    return {"symbol": ticker, "currency": ov.get("currency"), "financialCurrency": ov.get("financialCurrency"),
            "consensus": ov.get("consensus"), **data}


@router.get("/filings")
async def filings(_: User, symbol: str) -> dict:
    ticker = _check(symbol)
    if (u := _unsupported(ticker)) is not None:
        return u
    links = official_links(ticker)
    if SOURCE_NAME == "demo":
        return {"symbol": ticker, "source": None, "filings": [], "links": links,
                "note": "Demo mode: filings are fetched from SEC EDGAR only with OPENTICKER_SOURCE=yahoo."}
    try:
        name = (await _overview(ticker)).get("name")
    except HTTPException:
        name = None

    def load() -> dict:
        hit = edgar.resolve(ticker, name)
        if not hit:
            return {"source": None, "filings": []}
        cik, title, sec_ticker, how = hit
        return {"source": "sec", "cik": cik, "company": title, "secTicker": sec_ticker, "matchedBy": how,
                "companyUrl": f"https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK={cik:010d}&owner=include&count=40",
                "filings": edgar.filings(cik)}

    data = await cache.get(f"sec:{ticker}", 1800, load)
    return {"symbol": ticker, **data, "links": links}


@router.get("/events")
async def events(_: User, symbol: str) -> dict:
    """Dividends, splits and earnings dates, for the chart's event markers."""
    ticker = _check(symbol)
    if (u := _unsupported(ticker)) is not None:
        return u
    try:
        ov = await _overview(ticker)
    except HTTPException:
        ov = {}
    if ov.get("type") not in (None, "stock", "fund"):
        return {"symbol": ticker, "unsupported": "no corporate events for this instrument"}
    data = await cache.get(f"ev:{ticker}", 6 * 3600, lambda: provider.events(ticker))
    return {"symbol": ticker, "currency": ov.get("currency"), "financialCurrency": ov.get("financialCurrency"), **data}
