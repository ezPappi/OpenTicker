// Screener worker: runs a Pine script over one symbol at a time with PineTS and returns
// the last few values of every plot and alert condition. Bars come from the data service
// (same origin, the session cookie goes along), so request.security() works too.

import { Indicator, PineTS } from 'pinets';
import type { ColumnInfo, InputInfo, WorkerRequest, WorkerResponse } from './types';

const RUN_TIMEOUT_MS = 30_000;
const post = (m: WorkerResponse) => (self as unknown as { postMessage(m: unknown): void }).postMessage(m);

const strip = (tickerId: string): string => {
    const s = String(tickerId);
    return s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
};

function tfMs(tf: string): number {
    const m = /^(\d*)([a-zA-Z]?)$/.exec(String(tf).trim());
    if (!m) return 60_000;
    const n = m[1] ? Number(m[1]) : 1;
    switch (m[2]) {
        case '':
        case 'm':
            return n * 60_000;
        case 'h':
        case 'H':
            return n * 3_600_000;
        case 'D':
        case 'd':
            return n * 86_400_000;
        case 'W':
        case 'w':
            return n * 7 * 86_400_000;
        case 'M':
            return n * 30 * 86_400_000;
        default:
            return 60_000;
    }
}

async function getJSON<T>(url: string): Promise<T> {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
            const body = (await res.json()) as { detail?: unknown };
            if (typeof body?.detail === 'string') detail = body.detail;
        } catch {
            /* not JSON */
        }
        throw new Error(res.status === 401 ? 'logged out' : detail);
    }
    return (await res.json()) as T;
}

const infoCache = new Map<string, Promise<Record<string, unknown>>>();

const provider = {
    configure() {},
    async getMarketData(tickerId: string, timeframe: string, limit?: number, sDate?: number, eDate?: number) {
        const p = new URLSearchParams({ symbol: strip(tickerId), tf: String(timeframe) });
        if (limit) p.set('limit', String(limit));
        if (sDate) p.set('from', String(Math.floor(sDate)));
        if (eDate) p.set('to', String(Math.floor(eDate)));
        const { bars } = await getJSON<{ bars: [number, number, number, number, number, number][] }>(`/api/bars?${p}`);
        const span = tfMs(timeframe);
        return bars.map(([time, open, high, low, close, volume], i) => ({
            openTime: time,
            open,
            high,
            low,
            close,
            volume,
            closeTime: (bars[i + 1]?.[0] ?? time + span) - 1,
            quoteAssetVolume: 0,
            numberOfTrades: 0,
            takerBuyBaseAssetVolume: 0,
            takerBuyQuoteAssetVolume: 0,
            ignore: 0,
        }));
    },
    async getSymbolInfo(tickerId: string) {
        const t = strip(tickerId);
        let info = infoCache.get(t);
        if (!info) {
            info = getJSON<Record<string, unknown>>(`/api/info?symbol=${encodeURIComponent(t)}`);
            info.catch(() => infoCache.delete(t));
            infoCache.set(t, info);
        }
        const i = await info;
        const tid = `${(i.prefix as string) || 'yahoo'}:${t}`;
        return { ...i, ticker: t, root: t, tickerid: tid, main_tickerid: tid };
    },
};

// Transpiling is the slow part of a first run: keep one Indicator per script + inputs.
const indicators = new Map<string, Indicator>();
function indicatorFor(source: string, inputs: Record<string, unknown>): Indicator {
    const key = JSON.stringify([source, inputs]);
    let ind = indicators.get(key);
    if (!ind) {
        if (indicators.size > 8) indicators.clear();
        ind = new Indicator(source, inputs);
        indicators.set(key, ind);
    }
    return ind;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    let t: ReturnType<typeof setTimeout>;
    return Promise.race([
        p,
        new Promise<T>((_, rej) => {
            t = setTimeout(() => rej(new Error(`the script took longer than ${ms / 1000}s`)), ms);
        }),
    ]).finally(() => clearTimeout(t));
}

interface PlotEntry {
    title?: string;
    data?: { time: number; value: unknown }[];
    options?: { style?: string; display?: string };
}

/** Which plots become columns: real series only (no hlines, no drawing buckets). */
function plotColumns(plots: Record<string, PlotEntry>): [string, PlotEntry][] {
    return Object.entries(plots ?? {}).filter(([key, p]) => !key.startsWith('__') && p.options?.style !== 'hline' && Array.isArray(p.data));
}
const plotTitle = (key: string): string => (/^#\d+$/.test(key) ? `Plot ${key.slice(1)}` : key);

function inputInfo(source: string): InputInfo[] {
    const meta = Indicator.from(source).getInputsMeta() as unknown as Array<Record<string, unknown>>;
    return meta.map((m, i) => ({
        key: String(m.varId ?? m.title ?? `input${i}`),
        title: String(m.title ?? m.name ?? `Input ${i + 1}`),
        type: String(m.type ?? 'float'),
        defval: m.defval as InputInfo['defval'],
        options: Array.isArray(m.options) ? (m.options as unknown[]).map(String) : undefined,
        min: typeof m.minval === 'number' ? m.minval : undefined,
        max: typeof m.maxval === 'number' ? m.maxval : undefined,
        step: typeof m.step === 'number' ? m.step : undefined,
    }));
}

async function scan(req: Extract<WorkerRequest, { type: 'scan' }>): Promise<WorkerResponse> {
    const pine = new PineTS(provider as never, `yahoo:${req.symbol}`, req.timeframe, req.bars);
    pine.setAlertMode('all');
    const ctx = (await withTimeout(pine.run(indicatorFor(req.source, req.inputs)), RUN_TIMEOUT_MS)) as unknown as {
        plots: Record<string, PlotEntry>;
        alerts?: { type: string; title?: string; time: number }[];
        marketData?: { openTime: number; close: number; volume: number }[];
    };
    const md = ctx.marketData ?? [];
    let end = md.length;
    if (end && req.confirmed && md[end - 1].openTime + tfMs(req.timeframe) > Date.now()) end -= 1; // drop the forming bar
    if (end < 2) throw new Error('not enough data');
    const from = Math.max(0, end - req.keep - 1);
    const times = md.slice(from, end).map((b) => b.openTime);

    const columns: ColumnInfo[] = [];
    const values: Record<string, (number | boolean | null)[]> = {};
    for (const [key, p] of plotColumns(ctx.plots)) {
        const byTime = new Map<number, unknown>();
        for (const d of p.data ?? []) byTime.set(d.time, d.value);
        const series = times.map((t) => {
            const v = byTime.get(t);
            if (typeof v === 'boolean') return v;
            return typeof v === 'number' && Number.isFinite(v) ? v : null;
        });
        const isBool = series.some((v) => typeof v === 'boolean') || p.options?.style === 'shape' || p.options?.style === 'char';
        const id = `p:${key}`;
        columns.push({ id, title: plotTitle(key), type: isBool ? 'bool' : 'number' });
        values[id] = isBool ? series.map((v) => v === true) : series;
    }
    // Alert conditions (and alert() calls): true on the bars where they fired.
    const fired = new Map<string, Set<number>>();
    for (const a of ctx.alerts ?? []) {
        const title = a.type === 'alertcondition' ? (a.title ?? 'Alert') : 'alert() call';
        if (!fired.has(title)) fired.set(title, new Set());
        fired.get(title)!.add(a.time);
    }
    for (const title of req.alertTitles) if (!fired.has(title)) fired.set(title, new Set());
    for (const [title, set] of fired) {
        const id = `a:${title}`;
        columns.push({ id, title, type: 'alert' });
        values[id] = times.map((t) => set.has(t));
    }
    const bars = md.slice(from, end);
    values.price = bars.map((b) => b.close);
    values.chg = bars.map((b, i) => (i === 0 && from === 0 ? null : (b.close / (i === 0 ? md[from - 1].close : bars[i - 1].close) - 1) * 100));
    values.vol = bars.map((b) => b.volume);
    return { id: req.id, ok: true, symbol: req.symbol, time: times[times.length - 1], columns, values };
}

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
    const req = e.data;
    try {
        if (req.type === 'inputs') {
            const title = /^\s*(?:indicator|strategy)\s*\(\s*(?:title\s*=\s*)?(["'])((?:\\.|(?!\1).)*)\1/m.exec(req.source)?.[2] ?? 'Script';
            post({ id: req.id, ok: true, inputs: inputInfo(req.source), title });
        } else {
            post(await scan(req));
        }
    } catch (err) {
        post({ id: req.id, ok: false, error: (err as Error)?.message ?? String(err) });
    }
};
