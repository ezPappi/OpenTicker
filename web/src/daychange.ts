// The day's change of a ticker — last price vs the previous session's close — kept current
// from the quote endpoint (every minute) and live ticks. Used by the chart legend's "Day"
// figure and the browser tab's title.

import { api, type Quote } from './api';
import { live, type Tick } from './live';

export interface Day {
    last: number;
    prevClose: number;
    change: number;
    pct: number;
    /** the exchange's time zone (where its day starts) */
    tz: string;
}

interface Entry {
    quote?: Quote;
    tick?: Tick;
    listeners: Set<() => void>;
    unlive?: () => void;
    timer?: ReturnType<typeof setInterval>;
}

const entries = new Map<string, Entry>();
const REFRESH_MS = 60_000;

async function refresh(ticker: string): Promise<void> {
    const e = entries.get(ticker);
    if (!e) return;
    try {
        const [q] = await api.quotes([ticker]);
        if (q && entries.get(ticker) === e) {
            e.quote = q;
            for (const fn of e.listeners) fn();
        }
    } catch {
        /* keep what we have */
    }
}

/** The day's change for `ticker`, if known. */
export function getDay(ticker: string): Day | undefined {
    const e = entries.get(ticker);
    const q = e?.quote;
    const t = e?.tick;
    // A regular-session tick newer than the quote has the latest price (and its own prev close).
    const useTick = t && t.r && (!q?.time || t.t >= q.time);
    const last = useTick ? t.p : q?.last;
    const prevClose = (useTick && t.pc) || q?.prevClose;
    if (last == null || !prevClose) return undefined;
    const change = last - prevClose;
    return { last, prevClose, change, pct: (change / prevClose) * 100, tz: q?.tz || 'UTC' };
}

/** Follow `ticker`'s day change; `fn` runs on every update. Returns the unsubscribe. */
export function trackDay(ticker: string, fn: () => void): () => void {
    let e = entries.get(ticker);
    if (!e) {
        e = { listeners: new Set() };
        entries.set(ticker, e);
        const entry = e;
        entry.unlive = live.on(ticker, (t) => {
            if (!t.r) return; // pre/post-market isn't the day's change
            entry.tick = t;
            for (const l of entry.listeners) l();
        });
        entry.timer = setInterval(() => document.visibilityState === 'visible' && void refresh(ticker), REFRESH_MS);
        void refresh(ticker);
    }
    e.listeners.add(fn);
    if (e.quote) queueMicrotask(fn);
    return () => {
        const cur = entries.get(ticker);
        if (!cur) return;
        cur.listeners.delete(fn);
        if (!cur.listeners.size) {
            cur.unlive?.();
            clearInterval(cur.timer);
            entries.delete(ticker);
        }
    };
}
