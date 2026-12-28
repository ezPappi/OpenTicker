// The chart legend's change ("+0.06 (+2.80%)") measured from the PREVIOUS bar's close, as
// TradingView does, instead of Vela's close − open of the same bar. On a daily chart that's
// the day's change; on intraday charts, the change since the previous candle.
//
// Vela draws the legend itself and has no option for this, so after each of its updates we
// rewrite that one element (a MutationObserver on it), using the hovered bar — or the latest
// one — and the previous close from the bars the data provider has loaded (closes.ts).
// Where the previous bar isn't known (the very first bar loaded), Vela's figure stays.
//
// Next to it, on charts other than daily, "Day +2.80%": the change on the day, from the
// previous session's close — for the latest bar from the quote and live ticks, for a hovered
// intraday bar from the previous day's last bar (its day in the exchange's time zone).

import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { inUsRegular, prevClose, prevDayClose } from './closes';
import { getDay, trackDay } from './daychange';

type Chart = ReturnType<VelaWorkspace['cells']>[number]['chart'];
interface BarLike {
    time: number;
    close: number;
}

const hooked = new WeakSet<Chart>();
/** 1D/D: the bar's change already is the day's change. */
const isDaily = (tf: string) => /^1?D$/i.test(tf);
/** Minutes/hours/seconds: Vela's intraday timeframes ('5', '60', '1S'…). */
const isIntraday = (tf: string) => /^\d+[SH]?$/i.test(tf);
const pctText = (pct: number) => `${pct >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(2)}%`;

function tickerOf(symbol: string): string {
    const i = symbol.indexOf(':');
    return i >= 0 ? symbol.slice(i + 1) : symbol;
}

/** Decimals Vela used for the change ("-9.68" → 2), so ours reads the same. */
function decimalsIn(text: string): number | null {
    const m = /[-+−]?[\d,]*\.(\d+)/.exec(text);
    if (m) return m[1].length;
    return /\d/.test(text) ? 0 : null;
}

type Cell = ReturnType<VelaWorkspace['cells']>[number];

function hook(cell: Cell): void {
    const { chart, host } = cell;
    /** RTH or ETH (pre-/post-market candles on the chart). */
    const session = (): string => (cell as unknown as { shownSession?: string }).shownSession ?? 'regular';
    if (hooked.has(chart)) return;
    hooked.add(chart);
    let hover: BarLike | null = null;
    let last: BarLike | null = null;
    let observed: Element | null = null;
    let decimals = 2;
    let dayTicker = '';
    let undoDay: (() => void) | null = null;
    const dayEl = document.createElement('span');
    dayEl.className = 'pc-sl-day';

    const apply = () => {
        const el = host.querySelector('.vela-statusline .vela-sl-change');
        if (!el) return;
        if (el !== observed) {
            observed = el;
            mo.disconnect();
            mo.observe(el, { childList: true, characterData: true, subtree: true });
        }
        const m = chart.market as { symbol?: string; timeframe?: string } | null;
        if (!m?.symbol || !m.timeframe) return;
        const ticker = tickerOf(m.symbol);
        if (ticker !== dayTicker) {
            undoDay?.();
            dayTicker = ticker;
            undoDay = trackDay(ticker, () => queueMicrotask(apply));
        }
        applyDay(el, ticker, m.timeframe);
        applyChange(el, ticker, m.timeframe);
    };

    const applyDay = (el: Element, ticker: string, tf: string) => {
        if (dayEl.parentElement !== el.parentElement || dayEl.previousElementSibling !== el) el.after(dayEl);
        const bar = hover ?? last;
        const latest = !hover || (last != null && hover.time >= last.time);
        let pc: number | undefined;
        const day = getDay(ticker);
        const ses = session();
        const extBar = ses !== 'regular' && bar != null && isIntraday(tf) && !inUsRegular(bar.time);
        if (!isDaily(tf) && bar) {
            // A pre-market / after-hours candle: vs the last regular close before its day
            // (the quote's "previous close" is a day older than that before the open).
            if (latest && !extBar) pc = day?.prevClose;
            else if (isIntraday(tf)) pc = prevDayClose(ticker, tf, bar.time, day?.tz ?? 'UTC', ses);
        }
        if (pc == null || !pc || !bar) {
            if (!dayEl.hidden) dayEl.hidden = true;
            return;
        }
        const pct = ((bar.close - pc) / pc) * 100;
        const text = `Day ${pctText(pct)}`;
        if (dayEl.hidden) dayEl.hidden = false;
        if (dayEl.textContent !== text) dayEl.textContent = text;
        dayEl.dataset.dir = pct >= 0 ? 'up' : 'down';
        dayEl.style.color = pct >= 0 ? 'var(--vela-up)' : 'var(--vela-down)';
        dayEl.title = `Change on the day, from the previous close ${pc.toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
    };

    const applyChange = (el: Element, ticker: string, tf: string) => {
        const bar = hover ?? last;
        const current = el.textContent ?? '';
        if (!bar || !current) return;
        const pc = prevClose(ticker, tf, bar.time, session());
        if (pc == null || !pc) return; // unknown: leave Vela's open → close
        const minimal = !current.includes('('); // Vela's narrowest legend shows only the %
        if (!minimal) decimals = decimalsIn(current.split('(')[0]) ?? decimals;
        const diff = bar.close - pc;
        const pct = (diff / pc) * 100;
        const up = diff >= 0;
        const abs = Math.abs(diff).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
        const text = minimal ? pctText(pct) : `${up ? '+' : '-'}${abs} (${pctText(pct)})`;
        if (current !== text) el.textContent = text;
        const dir = up ? 'up' : 'down';
        const html = el as HTMLElement;
        if (html.dataset.dir !== dir) html.dataset.dir = dir;
        const ink = up ? 'var(--vela-up)' : 'var(--vela-down)';
        if (html.style.color !== ink) html.style.color = ink;
    };
    // Vela rewrites the element on every crosshair move / new tick: put ours back.
    const mo = new MutationObserver(() => apply());

    chart.renderer.onCrosshairMove((e) => {
        hover = e.ohlc ? { time: e.ohlc.time, close: e.ohlc.close } : null;
        queueMicrotask(apply);
    });
    chart.on('bar', (b: BarLike) => {
        last = { time: b.time, close: b.close };
        queueMicrotask(apply);
    });
    chart.on('market:changed', () => {
        last = null;
        hover = null;
    });
    apply();
}

/** Correct the legend's change on every chart of the workspace (called once from main). */
export function trackLegendChange(ws: VelaWorkspace): void {
    const all = () => {
        for (const cell of ws.cells()) hook(cell);
    };
    all();
    ws.on('cell:created', () => setTimeout(all, 0));
    ws.on('layout:changed', () => setTimeout(all, 0));
}
