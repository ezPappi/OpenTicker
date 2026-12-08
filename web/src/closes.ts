// Closing prices of the bars the charts have loaded, per ticker and timeframe, so the
// legend can show the change from the PREVIOUS bar's close (as TradingView does) rather
// than Vela's open-to-close of the same bar. Fed by the data provider (history pages and
// live bars); read by legend.ts.

interface Series {
    times: number[]; // sorted, unique
    closes: number[];
}

const series = new Map<string, Series>();
const key = (ticker: string, tf: string) => `${ticker}|${tf}`;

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

export function recordBars(ticker: string, tf: string, bars: readonly { time: number; close: number }[]): void {
    if (!bars.length) return;
    let s = series.get(key(ticker, tf));
    if (!s) series.set(key(ticker, tf), (s = { times: [], closes: [] }));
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
export function prevClose(ticker: string, tf: string, time: number): number | undefined {
    const s = series.get(key(ticker, tf));
    if (!s) return undefined;
    const i = lowerBound(s.times, time);
    return i > 0 ? s.closes[i - 1] : undefined;
}
