"""Timeframe parsing and bar aggregation.

Vela timeframes: a bare number is minutes ('1', '60', '240'); '15m' / '1h' are minutes /
hours; 'D', 'W', 'M' (optionally with a multiplier: '2D', '3M', '12M') are days, weeks
and MONTHS. Yahoo only serves a fixed set of intervals, so anything else is aggregated
here from the nearest finer base interval.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

# (time_ms, open, high, low, close, volume)
Bar = tuple[int, float, float, float, float, float]

# Yahoo base intervals we cache, with how much history to pull on the first fetch and
# how much to re-pull when refreshing the tail.
BASES: dict[str, dict] = {
    "1m": {"minutes": 1, "full": "29d", "tail": "1d", "ttl": 15},  # fetched in 7-day pieces
    "5m": {"minutes": 5, "full": "60d", "tail": "5d", "ttl": 20},
    "15m": {"minutes": 15, "full": "60d", "tail": "5d", "ttl": 30},
    "30m": {"minutes": 30, "full": "60d", "tail": "5d", "ttl": 30},
    "1h": {"minutes": 60, "full": "730d", "tail": "5d", "ttl": 60},
    "1d": {"minutes": None, "full": "max", "tail": "1mo", "ttl": 60},
    "1wk": {"minutes": None, "full": "max", "tail": "3mo", "ttl": 300},
    "1mo": {"minutes": None, "full": "max", "tail": "1y", "ttl": 600},
}

INTRADAY_BASES = [("1h", 60), ("30m", 30), ("15m", 15), ("5m", 5), ("1m", 1)]


@dataclass(frozen=True)
class Timeframe:
    unit: str  # 'min' | 'D' | 'W' | 'M'
    n: int

    @property
    def base(self) -> str:
        if self.unit == "D":
            return "1d"
        if self.unit == "W":
            return "1wk"
        if self.unit == "M":
            return "1mo"
        for name, minutes in INTRADAY_BASES:
            if self.n % minutes == 0:
                return name
        return "1m"

    @property
    def factor(self) -> int:
        """How many base bars make one bar of this timeframe."""
        if self.unit == "min":
            return self.n // BASES[self.base]["minutes"]
        return self.n

    @property
    def is_intraday(self) -> bool:
        return self.unit == "min"


_TF_RE = re.compile(r"^(\d*)([a-zA-Z]?)$")


def parse_timeframe(raw: str) -> Timeframe:
    s = (raw or "").strip()
    m = _TF_RE.match(s)
    if not m:
        raise ValueError(f"unsupported timeframe {raw!r}")
    num = int(m.group(1)) if m.group(1) else 1
    unit = m.group(2)
    if num <= 0:
        raise ValueError(f"unsupported timeframe {raw!r}")
    if unit == "":
        return Timeframe("min", num)
    if unit == "m":  # lowercase m = minutes (Vela/TradingView convention)
        return Timeframe("min", num)
    if unit in ("h", "H"):
        return Timeframe("min", num * 60)
    if unit in ("d", "D"):
        return Timeframe("D", num)
    if unit in ("w", "W"):
        return Timeframe("W", num)
    if unit == "M":
        return Timeframe("M", num)
    raise ValueError(f"unsupported timeframe {raw!r}")


def _merge(group: list[Bar], t: int) -> Bar:
    return (
        t,
        group[0][1],
        max(b[2] for b in group),
        min(b[3] for b in group),
        group[-1][4],
        sum(b[5] for b in group),
    )


def aggregate(bars: list[Bar], tf: Timeframe, tz: str) -> list[Bar]:
    """Aggregate base bars (ascending) into `tf` bars."""
    factor = tf.factor
    if factor <= 1 or not bars:
        return bars

    out: list[Bar] = []
    if tf.unit == "min":
        # Anchor buckets to the first bar of each local trading day, the way TradingView
        # anchors intraday bars to the session open (a 4h bar on Oslo starts at 09:00).
        zone = ZoneInfo(tz or "Etc/UTC")
        span = tf.n * 60_000
        cur_key = None
        group: list[Bar] = []
        day_start = 0
        cur_day = None
        for b in bars:
            day = datetime.fromtimestamp(b[0] / 1000, tz=zone).date()
            if day != cur_day:
                cur_day = day
                day_start = b[0]
            key = (day, (b[0] - day_start) // span)
            if key != cur_key:
                if group:
                    out.append(_merge(group, group_t))
                group = []
                cur_key = key
                group_t = day_start + key[1] * span
            group.append(b)
        if group:
            out.append(_merge(group, group_t))
        return out

    if tf.unit == "M":
        cur_key = None
        group = []
        for b in bars:
            d = datetime.fromtimestamp(b[0] / 1000, tz=timezone.utc)
            idx = (d.year * 12 + d.month - 1) // factor
            if idx != cur_key:
                if group:
                    out.append(_merge(group, group[0][0]))
                group = []
                cur_key = idx
            group.append(b)
        if group:
            out.append(_merge(group, group[0][0]))
        return out

    # Days / weeks: consecutive chunks counted from the start of the series, so the
    # buckets stay stable however the history is paged.
    for i in range(0, len(bars), factor):
        chunk = bars[i : i + factor]
        out.append(_merge(chunk, chunk[0][0]))
    return out


def slice_bars(bars: list[Bar], frm: int | None, to: int | None, limit: int | None) -> list[Bar]:
    """Answer Vela's window: open times in [from, to], newest `limit` of them."""
    import bisect

    times = [b[0] for b in bars]
    hi = len(bars) if to is None else bisect.bisect_right(times, to)
    lo = 0 if frm is None else bisect.bisect_left(times, frm)
    if limit is not None and limit > 0 and frm is None:
        lo = max(lo, hi - limit)
    return bars[lo:hi]
