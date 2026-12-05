// Vela data provider backed by the OpenTicker data service (Yahoo Finance underneath).

import { DataUnavailableError, type DataProvider, type OHLCV, type SymbolDescriptor, type SymbolInfo } from '@luxalgo/vela';
import { api, HttpError, type RawBar } from './api';

/** Tickers in the chart's symbol index (from /api/symbols at boot). */
export const indexedTickers = new Set<string>();

const toBars = (rows: RawBar[]): OHLCV[] =>
    rows.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }));

const isIntraday = (tf: string): boolean => /^\d+$/.test(tf) || /^\d*[mhH]$/.test(tf);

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
            return toBars(bars);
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

        // Yahoo has no public stream: poll the newest two bars. The data service caches
        // the tail per symbol, so several charts on one symbol cost one upstream request.
        subscribe(ticker, timeframe, onBar) {
            let stopped = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const every = isIntraday(timeframe) ? 5_000 : 20_000;
            const tick = async () => {
                if (stopped) return;
                try {
                    if (document.visibilityState !== 'hidden') {
                        const bars = await getBars(ticker, timeframe, { limit: 2 });
                        if (!stopped) for (const b of bars) onBar(b);
                    }
                } catch {
                    /* transient; try again next tick */
                }
                if (!stopped) timer = setTimeout(tick, every);
            };
            timer = setTimeout(tick, every);
            return () => {
                stopped = true;
                if (timer) clearTimeout(timer);
            };
        },
    };
}
