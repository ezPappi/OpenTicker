"""Fill trading days missing from Yahoo's daily history.

Yahoo's daily series sometimes leaves out a recent session: on 23 Dec 2026 its 1d history
for ALOY and UUUU went straight from Monday 21 Dec to Wednesday 23 Dec, while the same
symbols' hourly bars had Tuesday in full. The chart then measured "today's change" from
Monday's close. Here, recent weekdays missing from the daily series are rebuilt from the
hourly bars (open of the first hour, high/low over the day, close of the last hour,
summed volume), in the exchange's own time zone. When Yahoo later serves the real bar, it
replaces ours (same timestamp).

Cost: one small hourly request, and only when a recent weekday is missing. A weekday the
hourly data has nothing for either is a holiday on that exchange; it is remembered per
time zone, so the other symbols of that market don't ask again.
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

log = logging.getLogger("openticker.dailyfix")

LOOKBACK_DAYS = 14  # how far back to look for holes (Yahoo's slips are recent)
RECHECK_S = 15 * 60  # per symbol: at most one hourly request this often


def _day_ms(d: date) -> int:
    return int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp() * 1000)


class DailyRepair:
    def __init__(self, source) -> None:  # noqa: ANN001 - YahooSource / DemoSource
        self.source = source
        self._lock = threading.Lock()
        self._closed: set[tuple[str, date]] = set()  # (time zone, day) with no trading
        self._checked: dict[str, float] = {}  # ticker → last hourly fetch
        self._filled: dict[str, dict[int, tuple]] = {}  # ticker → day bars built earlier

    def repair(self, ticker: str, bars: list[tuple], tz: str, always_open: bool = False) -> list[tuple]:
        """`bars`: daily bars (00:00 UTC of each trading day), sorted. Returns them with holes filled."""
        if not bars or always_open:
            return bars
        try:
            zone = ZoneInfo(tz)
        except Exception:  # noqa: BLE001
            zone, tz = ZoneInfo("UTC"), "UTC"
        today = datetime.now(zone).date()
        have = {datetime.fromtimestamp(b[0] / 1000, timezone.utc).date() for b in bars[-LOOKBACK_DAYS * 2 :]}
        start = today - timedelta(days=LOOKBACK_DAYS)
        missing = [
            start + timedelta(days=i)
            for i in range(LOOKBACK_DAYS)  # up to yesterday: before the open, today has no bar yet
            if (start + timedelta(days=i)).weekday() < 5
            and (start + timedelta(days=i)) not in have
            and (tz, start + timedelta(days=i)) not in self._closed
        ]
        if not missing:
            return bars
        filled = self._filled.get(ticker, {})
        now = time.time()
        with self._lock:
            due = now - self._checked.get(ticker, 0) > RECHECK_S
            if due:
                self._checked[ticker] = now
        if due:
            filled = self._from_hourly(ticker, zone, tz, missing, today)
            self._filled[ticker] = filled
            if len(self._filled) > 2000:
                self._filled.pop(next(iter(self._filled)))
        add = [filled[_day_ms(d)] for d in missing if _day_ms(d) in filled]
        if not add:
            return bars
        log.info("%s: filled %d day(s) missing from Yahoo's daily history: %s", ticker, len(add),
                 ", ".join(datetime.fromtimestamp(b[0] / 1000, timezone.utc).date().isoformat() for b in add))
        merged = {b[0]: b for b in add}
        merged.update({b[0]: b for b in bars})  # a real daily bar always wins
        return [merged[k] for k in sorted(merged)]

    def _from_hourly(self, ticker: str, zone: ZoneInfo, tz: str, missing: list[date], today: date) -> dict[int, tuple]:
        try:
            hourly, _meta = self.source.fetch(ticker, "1h", "1mo")
        except Exception as exc:  # noqa: BLE001
            log.warning("%s: hourly bars for the daily repair failed: %s", ticker, exc)
            return {}
        if not hourly:
            return {}
        days: dict[date, list] = {}
        for t, o, h, l, c, v in hourly:
            d = datetime.fromtimestamp(t / 1000, zone).date()
            cur = days.get(d)
            if cur is None:
                days[d] = [o, h, l, c, v]
            else:
                cur[1] = max(cur[1], h)
                cur[2] = min(cur[2], l)
                cur[3] = c
                cur[4] += v
        first = min(days)
        out: dict[int, tuple] = {}
        for d in missing:
            if d in days:
                o, h, l, c, v = days[d]
                out[_day_ms(d)] = (_day_ms(d), float(o), float(h), float(l), float(c), float(v))
            elif first <= d < today:
                self._closed.add((tz, d))  # no hourly bars either: the market was closed
        return out
