// Corporate events on the chart: dividends, earnings reports and splits as timeline marks
// (small tokens on a lane above the time axis). Hover a token for the numbers, click it for
// the details. Each kind has a checkbox under chart settings → Events, and the calendar
// button in the left toolbar shows or hides them all.

import { registerIcon, registerWidgetAction } from '@luxalgo/vela/plugin';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { api } from './api';
import { tickerOf } from './panels/watchlist';

type Chart = ReturnType<VelaWorkspace['cells']>[number]['chart'];

interface Dividend {
    time: number;
    amount: number | null;
    payDate?: number | null;
    upcoming?: boolean;
}
interface Earnings {
    time: number;
    estimate: number | null;
    actual: number | null;
    surprise: number | null;
    upcoming?: boolean;
    dateOnly?: boolean;
}
interface EventsResponse {
    unsupported?: string;
    currency?: string | null;
    financialCurrency?: string | null;
    dividends?: Dividend[];
    earnings?: Earnings[];
    splits?: { time: number; ratio: number }[];
}

const COLORS = { dividends: '#089981', earnings: '#2962ff', upcoming: '#ff9800', splits: '#9c27b0' };

const day = (ms: number): string =>
    new Date(ms).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const dayTime = (ms: number, dateOnly?: boolean): string => {
    const d = new Date(ms);
    if (dateOnly || (d.getUTCHours() === 0 && d.getUTCMinutes() === 0)) return day(ms);
    return d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const num = (v: number | null | undefined): string =>
    v == null ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(v) < 1 ? 3 : 2 });
const pct = (v: number | null | undefined): string => (v == null ? '—' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
const ratio = (r: number): string => (r >= 1 ? `${+r.toFixed(3)}:1` : `1:${+(1 / r).toFixed(3)}`);

function toMarks(ev: EventsResponse): unknown[] {
    const cur = ev.currency ? ` ${ev.currency}` : '';
    const fcur = ev.financialCurrency ? ` ${ev.financialCurrency}` : '';
    const marks: unknown[] = [];
    const divs = ev.dividends ?? [];
    divs.forEach((d, i) => {
        const prev = divs[i - 1]?.amount;
        const change = d.amount != null && prev ? d.amount / prev - 1 : null;
        const items = [
            { type: 'field', label: 'Ex-dividend date', value: day(d.time) },
            { type: 'field', label: 'Amount', value: d.amount != null ? `${num(d.amount)}${cur}` : 'not announced yet' },
        ];
        if (d.payDate) items.push({ type: 'field', label: 'Payment date', value: day(d.payDate) });
        if (change != null && Math.abs(change) > 0.0005) items.push({ type: 'field', label: 'Change vs previous', value: pct(change) });
        marks.push({
            id: `div-${d.time}`,
            time: d.time,
            group: 'dividends',
            title: d.upcoming ? 'Upcoming dividend' : 'Dividend',
            glyph: { shape: 'circle', color: d.upcoming ? COLORS.upcoming : COLORS.dividends, letter: 'D' },
            tooltip: d.amount != null ? `Dividend ${num(d.amount)}${cur} · ex-date ${day(d.time)}` : `Upcoming ex-dividend date ${day(d.time)}`,
            content: { panel: { items } },
        });
    });
    for (const e of ev.earnings ?? []) {
        const items = [{ type: 'field', label: e.upcoming ? 'Expected' : 'Reported', value: dayTime(e.time, e.dateOnly) }];
        items.push({ type: 'field', label: 'EPS estimate', value: e.estimate != null ? `${num(e.estimate)}${fcur}` : '—' });
        if (!e.upcoming) {
            items.push({ type: 'field', label: 'EPS reported', value: e.actual != null ? `${num(e.actual)}${fcur}` : '—' });
            items.push({ type: 'field', label: 'Surprise', value: pct(e.surprise) });
        }
        marks.push({
            id: `earn-${e.time}`,
            time: e.time,
            group: 'earnings',
            title: e.upcoming ? 'Upcoming earnings report' : 'Earnings report',
            glyph: { shape: 'circle', color: e.upcoming ? COLORS.upcoming : COLORS.earnings, letter: 'E' },
            tooltip: e.upcoming
                ? `Earnings expected ${dayTime(e.time, e.dateOnly)}${e.estimate != null ? ` · EPS est. ${num(e.estimate)}` : ''}`
                : `Earnings · EPS ${num(e.actual)} vs est. ${num(e.estimate)} (${pct(e.surprise)})`,
            content: { panel: { items } },
        });
    }
    for (const s of ev.splits ?? []) {
        marks.push({
            id: `split-${s.time}`,
            time: s.time,
            group: 'splits',
            title: 'Stock split',
            glyph: { shape: 'circle', color: COLORS.splits, letter: 'S' },
            tooltip: `Split ${ratio(s.ratio)} · ${day(s.time)}`,
            content: { panel: { items: [{ type: 'field', label: 'Date', value: day(s.time) }, { type: 'field', label: 'Ratio', value: ratio(s.ratio) }] } },
        });
    }
    return marks;
}

// One fetch per symbol per session (the server caches for hours too).
const cache = new Map<string, Promise<EventsResponse>>();
function eventsFor(ticker: string): Promise<EventsResponse> {
    let p = cache.get(ticker);
    if (!p) {
        p = api.fundamentals<EventsResponse>('events', { symbol: ticker });
        p.catch(() => cache.delete(ticker));
        cache.set(ticker, p);
    }
    return p;
}

const hooked = new WeakSet<Chart>();
const current = new WeakMap<Chart, string>();

function defineGroups(chart: Chart): void {
    chart.marks
        .defineGroup({ id: 'earnings', label: 'Earnings reports' })
        .defineGroup({ id: 'dividends', label: 'Dividends' })
        .defineGroup({ id: 'splits', label: 'Splits' });
}

async function refresh(chart: Chart): Promise<void> {
    const ticker = tickerOf(chart.market?.symbol ?? '');
    current.set(chart, ticker);
    if (!ticker) {
        chart.marks.clear();
        return;
    }
    try {
        const ev = await eventsFor(ticker);
        if (current.get(chart) !== ticker) return; // the symbol changed meanwhile
        chart.marks.set((ev.unsupported ? [] : toMarks(ev)) as never);
    } catch {
        if (current.get(chart) === ticker) chart.marks.clear();
    }
}

function hook(chart: Chart): void {
    if (hooked.has(chart)) return;
    hooked.add(chart);
    defineGroups(chart);
    chart.on('market:changed', () => void refresh(chart));
    void chart.ready().then(() => refresh(chart));
}

/** Put events on every chart of the workspace, including charts a layout switch adds. */
export function trackEvents(ws: VelaWorkspace): void {
    const all = () => {
        for (const cell of ws.cells()) hook(cell.chart);
    };
    all();
    ws.on('cell:created', () => setTimeout(all, 0));
    ws.on('layout:changed', () => setTimeout(all, 0));
}

// ── left-toolbar switch for the whole lane ──────────────────────────────────────────

registerIcon(
    'pc-events',
    '<svg viewBox="0 0 28 28" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="7" width="17" height="15" rx="2"/><path d="M5.5 11.5h17M10 5v4M18 5v4"/><circle cx="11" cy="16.5" r="1.6"/><path d="M15.5 16.5h3"/></svg>',
);

const lanesVisible = (chart: Chart): boolean => {
    const m = (chart.renderer.getConfig() as { marks?: { visible?: boolean } }).marks;
    return m?.visible !== false;
};

registerWidgetAction({
    id: 'openticker.events.toggle',
    target: 'sidebar',
    label: 'Show earnings, dividends & splits',
    icon: 'pc-events',
    order: 900,
    active: (ctx) => lanesVisible(ctx.chart as Chart),
    run: (ctx) => {
        const show = !lanesVisible(ctx.chart as Chart);
        (ctx.chart as Chart).renderer.set('marks', { visible: show } as never);
        ctx.sidebar.refresh();
        ctx.stateChanged();
        ctx.toast(show ? 'Events shown — choose which kinds under chart settings → Events' : 'Events hidden', 'info');
    },
});
