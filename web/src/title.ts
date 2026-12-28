// The browser tab's title: the active chart's ticker, its price and the change on the day,
// like a broker's tab — "AEC 2.20 ▲ +2.80%". Follows the active chart (click another cell
// in a grid), symbol changes, live ticks and the minute-by-minute quote.

import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { getDay, trackDay } from './daychange';

const APP = 'OpenTicker';

const tickerOf = (symbol: string): string => {
    const i = symbol.indexOf(':');
    return i >= 0 ? symbol.slice(i + 1) : symbol;
};

function fmtPrice(v: number): string {
    const abs = Math.abs(v);
    const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function trackTitle(ws: VelaWorkspace): void {
    let ticker = '';
    let undo: (() => void) | null = null;
    const hooked = new WeakSet<object>();

    const render = () => {
        if (!ticker) return void (document.title = APP);
        const d = getDay(ticker);
        if (!d) return void (document.title = `${ticker} · ${APP}`);
        const arrow = d.change > 0 ? '▲' : d.change < 0 ? '▼' : '';
        const pct = `${d.pct >= 0 ? '+' : '-'}${Math.abs(d.pct).toFixed(2)}%`;
        document.title = `${ticker} ${fmtPrice(d.last)} ${arrow} ${pct}`.replace('  ', ' ');
    };

    const follow = () => {
        const sym = (ws.active?.chart.market as { symbol?: string } | null)?.symbol;
        const t = sym ? tickerOf(sym) : '';
        if (t === ticker) return render();
        undo?.();
        ticker = t;
        undo = t ? trackDay(t, render) : null;
        render();
    };

    const hookAll = () => {
        for (const cell of ws.cells()) {
            if (hooked.has(cell.chart)) continue;
            hooked.add(cell.chart);
            cell.chart.on('market:changed', () => setTimeout(follow, 0));
        }
        follow();
    };
    hookAll();
    ws.on('cell:active', () => follow());
    ws.on('cell:created', () => setTimeout(hookAll, 0));
    ws.on('layout:changed', () => setTimeout(hookAll, 0));
}
