"""Static knowledge about venues: listing prefixes, time zones and regular sessions.

Used to label symbols found through search, and as a fallback when the data source
returns no session metadata.
"""

from __future__ import annotations

# Yahoo ticker suffix -> (prefix, IANA time zone, regular session HHMM-HHMM)
SUFFIXES: dict[str, tuple[str, str, str]] = {
    ".OL": ("OSL", "Europe/Oslo", "0900-1620"),
    ".ST": ("STO", "Europe/Stockholm", "0900-1730"),
    ".CO": ("CPH", "Europe/Copenhagen", "0900-1700"),
    ".HE": ("HEL", "Europe/Helsinki", "1000-1830"),
    ".IC": ("ICE", "Atlantic/Reykjavik", "0930-1530"),
    ".TO": ("TSX", "America/Toronto", "0930-1600"),
    ".V": ("TSXV", "America/Toronto", "0930-1600"),
    ".NE": ("CBOE_CA", "America/Toronto", "0930-1600"),
    ".CN": ("CSE", "America/Toronto", "0930-1600"),
    ".DE": ("XETR", "Europe/Berlin", "0900-1730"),
    ".F": ("FWB", "Europe/Berlin", "0800-2200"),
    ".L": ("LSE", "Europe/London", "0800-1630"),
    ".PA": ("EURONEXT", "Europe/Paris", "0900-1730"),
    ".AS": ("EURONEXT", "Europe/Amsterdam", "0900-1730"),
    ".SW": ("SIX", "Europe/Zurich", "0900-1730"),
}

# Yahoo exchange codes (search results / metadata) -> listing prefix
EXCHANGES: dict[str, str] = {
    "NMS": "NASDAQ", "NGM": "NASDAQ", "NCM": "NASDAQ", "NAS": "NASDAQ",
    "NYQ": "NYSE", "NYS": "NYSE",
    "ASE": "AMEX", "PCX": "AMEX", "BTS": "CBOE", "CBO": "CBOE",
    "OSL": "OSL", "OSE": "OSL", "STO": "STO", "CPH": "CPH", "HEL": "HEL",
    "TOR": "TSX", "VAN": "TSXV", "NEO": "CBOE_CA", "CNQ": "CSE",
    "CCC": "CRYPTO", "CCY": "FX",
    "GER": "XETR", "FRA": "FWB", "LSE": "LSE", "PAR": "EURONEXT", "AMS": "EURONEXT",
    "NYM": "NYMEX", "CMX": "COMEX", "CBT": "CBOT", "CME": "CME", "NYB": "ICE",
    "SNP": "SP", "DJI": "DJ", "WCB": "CBOE",
}

# Index tickers whose venue is not obvious from the ticker
INDEX_VENUES: dict[str, str] = {
    "^OMX": ".ST", "^OMXS30": ".ST", "^OMXSPI": ".ST",
    "^OMXC25": ".CO", "^OMXC20": ".CO",
    "^OMXH25": ".HE",
    "^GSPTSE": ".TO",
    "^GDAXI": ".DE", "^FTSE": ".L", "^FCHI": ".PA",
}

QUOTE_TYPES: dict[str, str] = {
    "EQUITY": "stock",
    "ETF": "fund",
    "MUTUALFUND": "fund",
    "INDEX": "index",
    "CURRENCY": "forex",
    "CRYPTOCURRENCY": "crypto",
    "FUTURE": "futures",
    "OPTION": "option",
}


def classify(ticker: str) -> str:
    t = ticker.upper()
    if t.endswith("=X"):
        return "forex"
    if t.endswith("=F"):
        return "futures"
    if t.startswith("^"):
        return "index"
    if t.endswith("-USD") or t.endswith("-EUR") or t.endswith("-USDT"):
        return "crypto"
    return "stock"


US_EXTENDED = "0400-2000"  # pre-market 04:00–09:30, after-hours 16:00–20:00 (New York)


def extended_session(ticker: str) -> str | None:
    """The extended tape (pre- + post-market) where Yahoo has one: US-listed stocks and ETFs."""
    if classify(ticker) != "stock":
        return None
    prefix, tz, _session = venue(ticker)
    return US_EXTENDED if prefix == "US" and tz == "America/New_York" else None


def venue(ticker: str) -> tuple[str, str, str | None]:
    """(prefix, time zone, regular session) guessed from the ticker alone."""
    t = ticker.upper()
    kind = classify(t)
    if kind == "crypto":
        return ("CRYPTO", "Etc/UTC", "24x7")
    if kind == "forex":
        return ("FX", "Europe/London", None)
    if kind == "futures":
        return ("FUT", "America/New_York", None)
    suffix = INDEX_VENUES.get(t)
    if suffix is None:
        dot = t.rfind(".")
        suffix = t[dot:] if dot > 0 else ""
    if suffix in SUFFIXES:
        return SUFFIXES[suffix]
    return ("INDEX" if kind == "index" else "US", "America/New_York", "0930-1600")
