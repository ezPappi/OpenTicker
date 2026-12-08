// The chart legend's change ("+0.06 (+2.80%)") measured from the PREVIOUS bar's close, as
// TradingView does, instead of Vela's close − open of the same bar. On a daily chart that's
// the day's change; on intraday charts, the change since the previous candle.
//
// Vela draws the legend itself and has no option for this, so after each of its updates we
// rewrite that one element (a MutationObserver on it), using the hovered bar — or the latest
// one — and the previous close from the bars the data provider has loaded (closes.ts).
// Where the previous bar isn't known (the very first bar loaded), Vela's figure stays.

import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { prevClose } from './closes';

type Chart = ReturnType<VelaWorkspace['cells']>[number]['chart'];
interface BarLike {
    time: number;
    close: number;
}

const hooked = new WeakSet<Chart>();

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

function hook(chart: Chart, host: HTMLElement): void {
    if (hooked.has(chart)) return;
    hooked.add(chart);
    let hover: BarLike | null = null;
    let last: BarLike | null = null;
    let observed: Element | null = null;
    let decimals = 2;

    const apply = () => {
        const el = host.querySelector('.vela-statusline .vela-sl-change');
        if (!el) return;
        if (el !== observed) {
            observed = el;
            mo.disconnect();
            mo.observe(el, { childList: true, characterData: true, subtree: true });
        }
        const bar = hover ?? last;
        const current = el.textContent ?? '';
        if (!bar || !current) return;
        const m = chart.market as { symbol?: string; timeframe?: string } | null;
        if (!m?.symbol || !m.timeframe) return;
        const pc = prevClose(tickerOf(m.symbol), m.timeframe, bar.time);
        if (pc == null || !pc) return; // unknown: leave Vela's open → close
        const minimal = !current.includes('('); // Vela's narrowest legend shows only the %
        if (!minimal) decimals = decimalsIn(current.split('(')[0]) ?? decimals;
        const diff = bar.close - pc;
        const pct = (diff / pc) * 100;
        const up = diff >= 0;
        const pctText = `${pct >= 0 ? '+' : '-'}${Math.abs(pct).toFixed(2)}%`;
        const abs = Math.abs(diff).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
        const text = minimal ? pctText : `${up ? '+' : '-'}${abs} (${pctText})`;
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
        for (const cell of ws.cells()) hook(cell.chart, cell.host);
    };
    all();
    ws.on('cell:created', () => setTimeout(all, 0));
    ws.on('layout:changed', () => setTimeout(all, 0));
}
