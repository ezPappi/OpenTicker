// Closing prices of the bars the charts have loaded, per ticker and timeframe, so the
// legend can show the change from the PREVIOUS bar's close (as TradingView does) rather
// than Vela's open-to-close of the same bar. Fed by the data provider (history pages and
// live bars); read by legend.ts.

interface Series {
    times: number[]; // sorted, unique
    closes: number[];
}

const series = new Map<string, Series>();
/** Regular (RTH) and extended (ETH) charts are different bars: kept apart. */
const key = (ticker: string, tf: string, session = 'regular') => `${ticker}|${tf}|${session === 'regular' ? 'r' : 'x'}`;

/** Index of the first time ≥ t. */
function lowerBound(a: number[], t: number): number {
    let lo = 0;
    let hi = a.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (a[mid] < t) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

export function recordBars(ticker: string, tf: string, bars: readonly { time: number; close: number }[], session?: string): void {
    if (!bars.length) return;
    const k = key(ticker, tf, session);
    let s = series.get(k);
    if (!s) series.set(k, (s = { times: [], closes: [] }));
    const { times, closes } = s;
    for (const b of bars) {
        if (!Number.isFinite(b.time) || !Number.isFinite(b.close)) continue;
        // Live bars arrive in order, at or after the end: the common case is O(1).
        const n = times.length;
        if (!n || b.time > times[n - 1]) {
            times.push(b.time);
            closes.push(b.close);
            continue;
        }
        const i = lowerBound(times, b.time);
        if (times[i] === b.time) closes[i] = b.close;
        else {
            times.splice(i, 0, b.time);
            closes.splice(i, 0, b.close);
        }
    }
}

/** Close of the bar before the one opening at `time`, if loaded. */
export function prevClose(ticker: string, tf: string, time: number, session?: string): number | undefined {
    const s = series.get(key(ticker, tf, session));
    if (!s) return undefined;
    const i = lowerBound(s.times, time);
    return i > 0 ? s.closes[i - 1] : undefined;
}

const dayFmt = new Map<string, Intl.DateTimeFormat>();
/** The calendar day (YYYY-MM-DD) of `ms` in time zone `tz`. */
export function localDay(ms: number, tz: string): string {
    let f = dayFmt.get(tz);
    if (!f) {
        try {
            f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
        } catch {
            f = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
        }
        dayFmt.set(tz, f);
    }
    return f.format(ms);
}

/**
 * On an intraday series: the close of the last bar of the day before the one `time` falls
 * on (in the exchange's time zone) — the "previous close" that day's change is measured from.
 */
export function prevDayClose(ticker: string, tf: string, time: number, tz: string, session?: string): number | undefined {
    const s = series.get(key(ticker, tf, session));
    if (!s) return undefined;
    const day = localDay(time, tz);
    const ext = session != null && session !== 'regular';
    // Walk back from the bar to the first bar of an earlier day (at most a day's worth of bars).
    // On an extended chart, skip that day's after-hours: the day's change counts from the
    // regular close.
    for (let i = lowerBound(s.times, time) - 1; i >= 0; i--) {
        if (localDay(s.times[i], tz) !== day && (!ext || inUsRegular(s.times[i]))) return s.closes[i];
    }
    return undefined;
}

const hmFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** Is a candle opening at `ms` inside the US regular session (09:30–16:00 New York)? Extended hours exist only there. */
export function inUsRegular(ms: number): boolean {
    const [h, m] = hmFmt.format(ms).split(':').map(Number);
    const hm = h * 100 + m;
    return hm >= 930 && hm < 1600;
}
