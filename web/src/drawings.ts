// Drawings belong to the symbol, as on TradingView: a trend line drawn on AAPL stays on
// AAPL, and switching the chart to MSFT shows MSFT's own drawings.
//
// Vela's default keeps a chart's drawings across symbol changes. With `clearOnSymbolChange`
// it removes them as a switch starts, but stores nothing per symbol, so this module keeps
// one drawings document per symbol for every chart and puts it back once the switch lands.
// The documents are saved in the cell's state, and so in named layouts.
//
// Order matters (Vela 0.11): a symbol switch removes the drawings as it starts (raising
// drawing:replaced, cause 'symbol', if there were any) and raises market:changed once the
// new bars are in. A restored state runs the cell's
// restore() below first, then switches the symbol, then loads its drawings (cause 'load').
// At boot the drawings are loaded before restore() runs.

import { registerStatePersistence } from '@luxalgo/vela/plugin';
import type { CellStateContext } from '@luxalgo/vela/plugin';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';

type Chart = CellStateContext['chart'];
type Doc = ReturnType<Chart['drawings']['toJSON']>;

/** Per chart: symbol → its drawings document (only symbols with drawings). */
const docs = new WeakMap<Chart, Map<string, Doc>>();
const hooked = new WeakSet<Chart>();

/** One key per Yahoo ticker, whatever prefix the chart reports ('yahoo:EQNR.OL', 'OSL:EQNR.OL', 'EQNR.OL'). */
const keyOf = (symbol: string | undefined): string => {
    const s = symbol ?? '';
    const i = s.indexOf(':');
    return i >= 0 ? s.slice(i + 1) : s;
};

function docsOf(chart: Chart): Map<string, Doc> {
    let m = docs.get(chart);
    if (!m) docs.set(chart, (m = new Map()));
    return m;
}

/** Remember what the chart shows now as its current symbol's drawings. */
function remember(chart: Chart): void {
    const sym = keyOf(chart.market.symbol);
    if (!sym) return;
    const doc = chart.drawings.toJSON();
    if (doc.drawings.length) docsOf(chart).set(sym, doc);
    else docsOf(chart).delete(sym);
}

function hookChart(chart: Chart): void {
    if (hooked.has(chart)) return;
    hooked.add(chart);
    chart.drawings.setClearOnSymbolChange(true);
    const save = () => remember(chart);
    for (const ev of ['drawing:created', 'drawing:edited', 'drawing:removed', 'drawing:history', 'drawing:groups'] as const) {
        chart.on(ev, save);
    }
    chart.on('drawing:replaced', ({ cause }) => {
        // 'symbol': the chart is empty and the new symbol's drawings come on market:changed;
        // saving now would wipe the old symbol's document. 'load': a document put in place
        // (a restored state, or ours below) is the symbol's own.
        if (cause !== 'symbol') save();
    });
    chart.on('market:changed', ({ symbol, prev }) => {
        // A timeframe change keeps the drawings. Vela clears on any change of the symbol
        // string, even to another spelling of the same ticker ('yahoo:EQNR.OL' → 'EQNR.OL'),
        // so compare the strings here, not the keys. A restored state that switches the symbol
        // has already put its own drawings on the chart, so only an empty chart is filled.
        // (Vela raises drawing:replaced only when there was something to remove, so that
        // event cannot tell us when a switch happened.)
        if (symbol === prev.symbol || chart.drawings.toJSON().drawings.length) return;
        const doc = docsOf(chart).get(keyOf(symbol));
        if (doc) chart.drawings.fromJSON(doc);
    });
}

/** Watch every chart of the workspace (called once from main). */
export function trackDrawings(ws: VelaWorkspace): void {
    const hookAll = () => {
        for (const cell of ws.cells()) {
            if (hooked.has(cell.chart)) continue;
            hookChart(cell.chart);
            remember(cell.chart); // what it shows now (a state saved before this module has no entry)
        }
    };
    hookAll();
    ws.on('cell:created', () => setTimeout(hookAll, 0));
    ws.on('layout:changed', () => setTimeout(hookAll, 0));
}

/** Forget every chart's per-symbol drawings: a named layout is about to replace them. */
export function forgetDrawings(ws: VelaWorkspace): void {
    for (const cell of ws.cells()) docs.delete(cell.chart);
}

function isDoc(v: unknown): v is Doc {
    return !!v && typeof v === 'object' && Array.isArray((v as { drawings?: unknown }).drawings);
}

registerStatePersistence({
    key: 'openticker.drawings',
    scope: 'cell',
    serialize(ctx) {
        hookChart(ctx.chart);
        // Always present, so restoring a layout replaces what the cell held before.
        return Object.fromEntries(docsOf(ctx.chart));
    },
    restore(payload, ctx) {
        hookChart(ctx.chart);
        const m = new Map<string, Doc>();
        if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
            // keyOf(): documents saved under a prefixed key ('OSL:EQNR.OL') join the ticker's own
            for (const [sym, doc] of Object.entries(payload)) if (isDoc(doc) && doc.drawings.length) m.set(keyOf(sym), doc);
        }
        // Not remember(): during applyState the chart still shows the previous layout's
        // drawings here. The state's own drawings arrive next, as a 'load'.
        docs.set(ctx.chart, m);
    },
});
