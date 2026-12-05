"""Intraday bar archive.

Yahoo keeps only a rolling window of intraday bars (1-minute: 30 days, 2–30-minute: 60
days, 1-hour: 2 years). Everything OpenTicker fetches at those resolutions is saved here,
and a daily collector tops up every symbol that is in a watchlist, has an alert, or was
charted recently, so intraday history keeps growing past Yahoo's window. Charts page into
the archive when they scroll back beyond what Yahoo still has.

Its own SQLite file (archive.db) next to the main database.
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Callable

from .timeframes import Bar

log = logging.getLogger("openticker.archive")

# How much each collector run fetches per symbol: comfortably more than the gap between
# runs, so a server that was down for a while still closes the hole (within Yahoo's window).
COLLECT_PERIOD = {"1m": "7d", "5m": "1mo", "15m": "1mo", "30m": "1mo", "1h": "3mo"}


def archived_bases() -> set[str]:
    raw = os.environ.get("OPENTICKER_ARCHIVE", "5m,15m,30m,1h")
    return {b.strip() for b in raw.split(",") if b.strip() in COLLECT_PERIOD}


class Archive:
    def __init__(self, path: Path, bases: set[str]):
        self.bases = bases
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._lock = threading.RLock()
        self._touched: dict[str, float] = {}
        with self._lock:
            self._db.executescript(
                """
                PRAGMA journal_mode=WAL;
                PRAGMA synchronous=NORMAL;
                CREATE TABLE IF NOT EXISTS bars (
                    ticker TEXT NOT NULL, base TEXT NOT NULL, t INTEGER NOT NULL,
                    o REAL, h REAL, l REAL, c REAL, v REAL,
                    PRIMARY KEY (ticker, base, t)
                ) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS tracked (ticker TEXT PRIMARY KEY, last_seen REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS collected (
                    ticker TEXT NOT NULL, base TEXT NOT NULL, at REAL NOT NULL,
                    PRIMARY KEY (ticker, base)
                );
                """
            )

    def enabled_for(self, base: str) -> bool:
        return base in self.bases

    # ------------------------------------------------------------ bars

    def save(self, ticker: str, base: str, bars: list[Bar]) -> None:
        if not bars or base not in self.bases:
            return
        with self._lock:
            self._db.execute("BEGIN")
            self._db.executemany(
                "INSERT INTO bars (ticker, base, t, o, h, l, c, v) VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(ticker, base, t) DO UPDATE SET o=excluded.o, h=excluded.h, l=excluded.l, c=excluded.c, v=excluded.v",
                [(ticker, base, *b) for b in bars],
            )
            self._db.execute("COMMIT")

    def before(self, ticker: str, base: str, t: int, limit: int) -> list[Bar]:
        """Up to `limit` archived bars opening before `t`, ascending."""
        with self._lock:
            rows = self._db.execute(
                "SELECT t, o, h, l, c, v FROM bars WHERE ticker = ? AND base = ? AND t < ? ORDER BY t DESC LIMIT ?",
                (ticker, base, t, limit),
            ).fetchall()
        return [tuple(r) for r in reversed(rows)]  # type: ignore[misc]

    def latest(self, ticker: str, base: str, limit: int) -> list[Bar]:
        return self.before(ticker, base, 2**62, limit)

    def has_before(self, ticker: str, base: str, t: int) -> bool:
        with self._lock:
            return (
                self._db.execute("SELECT 1 FROM bars WHERE ticker = ? AND base = ? AND t < ? LIMIT 1", (ticker, base, t)).fetchone()
                is not None
            )

    # ------------------------------------------------------------ what to collect

    def touch(self, ticker: str) -> None:
        """Remember that someone charted this symbol (at most one write per hour)."""
        now = time.time()
        if now - self._touched.get(ticker, 0) < 3600:
            return
        self._touched[ticker] = now
        with self._lock:
            self._db.execute(
                "INSERT INTO tracked (ticker, last_seen) VALUES (?, ?) ON CONFLICT(ticker) DO UPDATE SET last_seen = excluded.last_seen",
                (ticker, now),
            )

    def recently_charted(self, days: int = 30) -> list[str]:
        with self._lock:
            rows = self._db.execute("SELECT ticker FROM tracked WHERE last_seen > ?", (time.time() - days * 86400,)).fetchall()
        return [r[0] for r in rows]

    def last_collected(self, ticker: str, base: str) -> float:
        with self._lock:
            r = self._db.execute("SELECT at FROM collected WHERE ticker = ? AND base = ?", (ticker, base)).fetchone()
        return r[0] if r else 0.0

    def mark_collected(self, ticker: str, base: str) -> None:
        with self._lock:
            self._db.execute(
                "INSERT INTO collected (ticker, base, at) VALUES (?, ?, ?) ON CONFLICT(ticker, base) DO UPDATE SET at = excluded.at",
                (ticker, base, time.time()),
            )

    def stats(self) -> dict:
        with self._lock:
            rows = self._db.execute("SELECT base, COUNT(*), COUNT(DISTINCT ticker), MIN(t) FROM bars GROUP BY base").fetchall()
        return {
            b: {"bars": n, "symbols": s, "since": time.strftime("%Y-%m-%d", time.gmtime(t0 / 1000)) if t0 else None}
            for b, n, s, t0 in rows
        }

    def backup_to(self, dest: str) -> None:
        with self._lock:
            out = sqlite3.connect(dest)
            self._db.backup(out)
            out.close()


class Collector:
    """Once a day, fetch the recent intraday bars of every watched symbol into the archive."""

    def __init__(self, archive: Archive, fetch: Callable[[str, str, str], tuple[list[Bar], dict]], symbols: Callable[[], set[str]]):
        self.archive = archive
        self.fetch = fetch
        self.symbols = symbols

    def run_once(self, max_age: float = 20 * 3600, pause: float = 1.5) -> int:
        done = 0
        for ticker in sorted(self.symbols()):
            for base in sorted(self.archive.bases):
                if time.time() - self.archive.last_collected(ticker, base) < max_age:
                    continue
                try:
                    bars, _ = self.fetch(ticker, base, COLLECT_PERIOD[base])
                    if bars:
                        self.archive.save(ticker, base, bars)
                    self.archive.mark_collected(ticker, base)
                    done += 1
                except Exception as exc:  # noqa: BLE001
                    log.warning("archive collect %s %s failed: %s", ticker, base, exc)
                time.sleep(pause)
        if done:
            log.info("archive collector: refreshed %d symbol/interval series", done)
        return done

    def start(self) -> None:
        def loop() -> None:
            time.sleep(120)  # let the service settle after start-up
            while True:
                try:
                    self.run_once()
                except Exception as exc:  # noqa: BLE001
                    log.warning("archive collector failed: %s", exc)
                time.sleep(3 * 3600)  # checks every 3 h; each series is refreshed about daily

        threading.Thread(target=loop, name="archive-collector", daemon=True).start()


def watched_symbols(store) -> set[str]:  # noqa: ANN001 - Store, avoiding an import cycle
    """Tickers in anyone's watchlist or active alerts."""
    out: set[str] = set()
    for row in store._all("SELECT value FROM kv WHERE key LIKE 'u:%:watchlist'"):  # noqa: SLF001
        try:
            for it in json.loads(row["value"]):
                if isinstance(it, dict) and it.get("kind") == "symbol" and it.get("ticker"):
                    out.add(it["ticker"])
        except ValueError:
            pass
    for a in store.alerts_active():
        out.add(a["symbol"])
    return out
