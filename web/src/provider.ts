// Vela data provider backed by the OpenTicker data service (Yahoo Finance underneath).

import { DataUnavailableError, type DataProvider, type OHLCV, type SymbolDescriptor, type SymbolInfo } from '@luxalgo/vela';
import { api, HttpError, type RawBar } from './api';
import { live, type Tick } from './live';
import { recordBars } from './closes';

/** Tickers in the chart's symbol index (from /api/symbols at boot). */
export const indexedTickers = new Set<string>();
/** Tickers whose metadata declares pre-/post-market trading (US stocks and ETFs). */
export const extendedTickers = new Set<string>();

const toBars = (rows: RawBar[]): OHLCV[] =>
    rows.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }));

const isIntraday = (tf: string): boolean => /^\d+$/.test(tf) || /^\d*[mhH]$/.test(tf);

/** Candle length in ms for intraday timeframes ('5', '60', '4h'…); 0 for D/W/M. */
function spanMs(tf: string): number {
    const m = /^(\d*)([mhH]?)$/.exec(tf);
    if (!m || (!m[1] && !m[2])) return 0;
    const n = m[1] ? Number(m[1]) : 1;
    return m[2] === 'h' || m[2] === 'H' ? n * 3_600_000 : n * 60_000;
}

const sameUtcDay = (a: number, b: number): boolean => Math.floor(a / 86_400_000) === Math.floor(b / 86_400_000);

/** Does a tick at `t` belong to a later candle than the one opening at `open`? */
function rolledOver(open: number, t: number, tf: string, span: number): boolean {
    if (span) return t >= open + span;
    const a = new Date(open);
    const b = new Date(t);
    const m = /^(\d*)([DWM])$/.exec(tf);
    const n = m?.[1] ? Number(m[1]) : 1;
    const unit = m?.[2] ?? 'D';
    if (unit === 'D') return Math.floor(t / 86_400_000) - Math.floor(open / 86_400_000) >= n;
    if (unit === 'W') return t - open >= n * 7 * 86_400_000;
    return (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth() >= n;
}

async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
    let last: unknown;
    for (let i = 0; i < tries; i++) {
        try {
            return await fn();
        } catch (e) {
            if (e instanceof HttpError && e.status < 500) throw e;
            last = e;
            await new Promise((r) => setTimeout(r, 400 * (i + 1)));
        }
    }
    throw last;
}

export function createYahooProvider(): DataProvider {
    const infoCache = new Map<string, Promise<SymbolInfo | undefined>>();

    const getBars: DataProvider['getBars'] = async (ticker, timeframe, range) => {
        try {
            const { bars } = await withRetry(() => api.bars(ticker, timeframe, range));
            const out = toBars(bars);
            recordBars(ticker, timeframe, out, range.session);
            return out;
        } catch (e) {
            if (e instanceof HttpError && e.status === 422) {
                throw new DataUnavailableError({ reason: 'timeframe', finest: '1', default: '1D' });
            }
            throw e;
        }
    };

    return {
        info: () => ({
            name: 'yahoo',
            displayName: 'Yahoo Finance',
            capabilities: { enumerate: true, stream: true, symbolInfo: true },
        }),

        getBars,

        async listSymbols(): Promise<SymbolDescriptor[]> {
            const rows = await withRetry(() => api.symbols(), 5);
            for (const r of rows) indexedTickers.add(r.ticker);
            return rows.map((r) => ({
                ticker: r.ticker,
                description: r.description,
                type: r.type,
                prefix: r.prefix,
            }));
        },

        getSymbolInfo(ticker: string) {
            let p = infoCache.get(ticker);
            if (!p) {
                p = api
                    .info(ticker)
                    .then((i) => {
                        // PineTS reads syminfo.tickerid from here; request.security(syminfo.tickerid, …)
                        // must get a symbol the chart can resolve.
                        if (i.session_extended) extendedTickers.add(ticker);
                        const prefix = typeof i.prefix === 'string' ? i.prefix : '';
                        const tickerid = prefix && indexedTickers.has(ticker) ? `${prefix}:${ticker}` : `yahoo:${ticker}`;
                        return { ...i, tickerid, main_tickerid: tickerid, root: ticker } as unknown as SymbolInfo;
                    })
                    .catch(() => {
                        infoCache.delete(ticker);
                        return undefined;
                    });
                infoCache.set(ticker, p);
            }
            return p;
        },

        // Live: price updates from the stream move the forming candle tick by tick. The
        // newest two bars are still fetched from the data service — at the start, whenever a
        // tick belongs to a candle we don't have yet, and every minute to settle volume and
        // anything missed — and that polling takes over completely if the stream is down.
        subscribe(ticker, timeframe, emit, opts) {
            // RTH/ETH switch: on an extended (ETH) intraday chart, pre-market and after-hours
            // trades move the candles too.
            const session = opts?.session;
            // Every bar handed to the chart also goes into the previous-close index.
            const onBar = (b: OHLCV) => {
                recordBars(ticker, timeframe, [b], session);
                emit(b);
            };
            let stopped = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            let bar: OHLCV | null = null;
            let dayVol: number | null = null;
            let refreshing: Promise<void> | null = null;
            let lastRefresh = 0;
            let pushTimer: ReturnType<typeof setTimeout> | null = null;
            const intraday = isIntraday(timeframe);
            const span = spanMs(timeframe);
            const extended = intraday && (session === 'extended' || session === 'all');

            const push = () => {
                if (pushTimer || !bar) return;
                pushTimer = setTimeout(() => {
                    pushTimer = null;
                    if (!stopped && bar) onBar({ ...bar });
                }, 120);
            };
            const refresh = (): Promise<void> => {
                if (refreshing) return refreshing;
                lastRefresh = Date.now();
                refreshing = getBars(ticker, timeframe, { limit: 2, session })
                    .then((bars) => {
                        if (stopped || !bars.length) return;
                        for (const b of bars) onBar(b);
                        const newest = bars[bars.length - 1];
                        if (!bar || newest.time >= bar.time) bar = { ...newest };
                    })
                    .catch(() => undefined)
                    .finally(() => {
                        refreshing = null;
                    });
                return refreshing;
            };

            const onTick = (t: Tick) => {
                if ((window as unknown as { pcDebugLive?: boolean }).pcDebugLive) console.log('[live]', ticker, timeframe, t, bar);
                // RTH charts (and daily ones) show the regular session only.
                if (stopped || !bar || (!t.r && !(extended && t.x))) return;
                const vol = t.v ?? null;
                if (t.t < bar.time) return; // older than the candle we have
                if (rolledOver(bar.time, t.t, timeframe, span)) {
                    // A new candle. Within the trading day, intraday candles follow on from the
                    // last one; otherwise (new day, week, month) ask the server where it starts.
                    const steps = intraday && span ? Math.floor((t.t - bar.time) / span) : 0;
                    if (intraday && span && steps > 0 && sameUtcDay(bar.time, t.t)) {
                        bar = { time: bar.time + steps * span, open: t.p, high: t.p, low: t.p, close: t.p, volume: 0 };
                        if (vol != null && dayVol != null && vol >= dayVol) bar.volume = vol - dayVol;
                        dayVol = vol;
                        push();
                        if (Date.now() - lastRefresh > 5_000) setTimeout(() => void refresh(), 3_000);
                    } else if (Date.now() - lastRefresh > 5_000) {
                        dayVol = vol;
                        void refresh();
                    }
                    return;
                }
                bar.close = t.p;
                if (t.p > bar.high) bar.high = t.p;
                if (t.p < bar.low) bar.low = t.p;
                if (vol != null) {
                    if (timeframe === 'D' || timeframe === '1D') bar.volume = Math.max(bar.volume ?? 0, vol);
                    else if (dayVol != null && vol >= dayVol) bar.volume = (bar.volume ?? 0) + (vol - dayVol);
                    dayVol = vol;
                }
                push();
            };

            const off = live.on(ticker, onTick);
            void refresh();
            const poll = async () => {
                if (stopped) return;
                if (document.visibilityState !== 'hidden') await refresh();
                if (!stopped) timer = setTimeout(poll, live.live ? 60_000 : intraday ? 5_000 : 20_000);
            };
            timer = setTimeout(poll, live.live ? 60_000 : intraday ? 5_000 : 20_000);
            return () => {
                stopped = true;
                off();
                if (timer) clearTimeout(timer);
                if (pushTimer) clearTimeout(pushTimer);
            };
        },
    };
}
