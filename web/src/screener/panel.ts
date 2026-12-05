// Pine Screener: run a Pine script over a list of symbols and filter on its plots and
// alert conditions, like TradingView's Pine Screener. Scans run in Web Workers in the
// browser; the server only serves the bars.

import { registerIcon, registerSidePanel, type WidgetContext } from '@luxalgo/vela/plugin';
import { api, errorText, type SavedScript, type WatchItem } from '../api';
import { alertConditionTitles } from '../panels/alerts';
import { chartSymbol, symbolDescription, tickerOf } from '../panels/watchlist';
import { library } from '../scripts';
import { lsKey } from '../session';
import { AskBar, field, h, Modal } from '../ui';
import { BOOL_OPS, BUILTIN_COLUMNS, filterLabel, isBoolOp, matchesAll, needsTwoValues, NUMBER_OPS } from './filters';
import { ScanPool } from './pool';
import type { ColumnInfo, Filter, InputInfo, InputValue, ListRef, Op, ScanResult, ScreenConfig } from './types';

export const SCREENER_PANEL_ID = 'openticker.screener';
const MAX_SYMBOLS = 1000;
const STATE_KEY = 'screener';

registerIcon(
    'pc-screener',
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16l-6 7.5V18l-4 2v-7.5z"/></svg>',
);

const TIMEFRAMES: [string, string][] = [
    ['5', '5m'],
    ['15', '15m'],
    ['30', '30m'],
    ['60', '1h'],
    ['240', '4h'],
    ['D', '1D'],
    ['W', '1W'],
    ['M', '1M'],
];
const SOURCES = ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4'];

const newId = (): string => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function defaultConfig(): ScreenConfig {
    return {
        id: newId(),
        name: 'Unsaved screen',
        list: { kind: 'watchlist', section: null, name: 'Watchlist — all' },
        scriptId: null,
        inputs: {},
        timeframe: 'D',
        filters: [],
        within: 1,
        confirmed: false,
        bars: 400,
    };
}

function fmtNum(v: number | boolean | null | undefined, digits = 2): string {
    if (typeof v === 'boolean') return v ? '✓' : '';
    if (v == null || !Number.isFinite(v)) return '—';
    const a = Math.abs(v);
    if (a >= 1e6) {
        const [d, s] = a >= 1e12 ? [1e12, 'T'] : a >= 1e9 ? [1e9, 'B'] : [1e6, 'M'];
        return (v / d).toLocaleString('en-US', { maximumFractionDigits: 2 }) + s;
    }
    const dec = a >= 1000 ? 0 : a >= 1 ? digits : a >= 0.01 ? 4 : 6;
    return v.toLocaleString('en-US', { minimumFractionDigits: a >= 1000 ? 0 : Math.min(dec, 2), maximumFractionDigits: dec });
}

type RowData = { symbol: string; description: string; result?: ScanResult; error?: string };

class Screener {
    readonly root = h('div', { class: 'pc-sc' });
    private ask = new AskBar();
    private headEl = h('div', { class: 'pc-sc-head' });
    private toolbar = h('div', { class: 'pc-sc-toolbar' });
    private filtersEl = h('div', { class: 'pc-sc-filters' });
    private statusEl = h('div', { class: 'pc-sc-status' });
    private tableWrap = h('div', { class: 'pc-sc-tablewrap' });
    private pool = new ScanPool();

    private cfg: ScreenConfig = defaultConfig();
    private screens: ScreenConfig[] = [];
    private catalog: { id: string; name: string; group: string; count: number; note?: string }[] = [];
    private watchlist: WatchItem[] = [];
    private script: SavedScript | null = null;
    private inputsInfo: InputInfo[] = [];
    private columns: ColumnInfo[] = [];
    private columnsKey = '';
    private rows = new Map<string, RowData>();
    private order: string[] = [];
    private scanning: AbortController | null = null;
    private stopped = false;
    private scanStarted = 0;
    private scanTook = 0;
    private scannedKey = '';
    private sort: { col: string; dir: 1 | -1 } | null = null;
    private showAll = false;
    private activeTicker = '';
    private renderTimer: ReturnType<typeof setTimeout> | null = null;
    private loaded = false;

    constructor(private ctx: WidgetContext) {
        this.root.append(this.headEl, this.toolbar, this.filtersEl, this.ask.el, this.statusEl, this.tableWrap);
    }

    // ── lifecycle ───────────────────────────────────────────────────────────────────
    async open(): Promise<void> {
        if (this.loaded) return;
        this.loaded = true;
        try {
            const saved = localStorage.getItem(lsKey('screener.current'));
            if (saved) this.cfg = { ...defaultConfig(), ...(JSON.parse(saved) as ScreenConfig) };
        } catch {
            /* ignore */
        }
        this.renderAll();
        const [state, catalog, watchlist] = await Promise.all([
            api.getState(STATE_KEY).catch(() => null),
            api.screenerLists().catch(() => []),
            api.watchlist().catch(() => [] as WatchItem[]),
            library.load().catch(() => []),
        ]);
        this.catalog = catalog;
        this.watchlist = watchlist;
        try {
            this.screens = state ? ((JSON.parse(state) as { screens?: ScreenConfig[] }).screens ?? []) : [];
        } catch {
            this.screens = [];
        }
        if (!this.cfg.scriptId) {
            const example = library.all().find((s) => s.name.startsWith('Screener: Moving averages'));
            if (example) this.cfg.scriptId = example.id;
        }
        await this.loadScript();
        this.renderAll();
    }

    onMarket(): void {
        this.activeTicker = tickerOf(this.ctx.symbol || '');
        for (const tr of this.tableWrap.querySelectorAll<HTMLElement>('tr[data-symbol]')) {
            tr.classList.toggle('is-active', tr.dataset.symbol === this.activeTicker);
        }
    }

    destroy(): void {
        this.scanning?.abort();
        this.pool.dispose();
    }

    private persist(): void {
        localStorage.setItem(lsKey('screener.current'), JSON.stringify(this.cfg));
    }

    private async saveScreens(): Promise<void> {
        await api.putState(STATE_KEY, JSON.stringify({ screens: this.screens }));
    }

    // ── script & inputs ─────────────────────────────────────────────────────────────
    private async loadScript(): Promise<void> {
        this.script = null;
        this.inputsInfo = [];
        if (!this.cfg.scriptId) return;
        this.script = library.get(this.cfg.scriptId) ?? (await library.fetch(this.cfg.scriptId).catch(() => null));
        if (!this.script) return;
        try {
            this.inputsInfo = (await this.pool.inputs(this.script.source)).inputs;
        } catch (e) {
            this.flash(`The script doesn't compile: ${(e as Error).message}`);
        }
    }

    private inputsFor(): Record<string, InputValue> {
        const out: Record<string, InputValue> = {};
        for (const i of this.inputsInfo) {
            const v = this.cfg.inputs[i.key];
            if (v !== undefined && v !== i.defval) out[i.key] = v;
        }
        return out;
    }

    private jobKey(): string {
        return JSON.stringify([this.cfg.scriptId, this.script?.updated, this.inputsFor(), this.cfg.timeframe, this.cfg.bars, this.cfg.confirmed]);
    }

    /** Make sure the column list is known (for the filter editor) — probe one symbol if needed. */
    private async ensureColumns(): Promise<void> {
        if (this.columnsKey === this.jobKey() && this.columns.length) return;
        if (!this.script) return;
        const probe = this.activeTicker || tickerOf(this.ctx.symbol || '') || 'AAPL';
        const ctrl = new AbortController();
        let got: ScanResult | null = null;
        await this.pool.scan(
            [probe],
            this.job(),
            (_s, r) => {
                if ('columns' in r) got = r;
            },
            ctrl.signal,
        );
        if (got) {
            this.columns = (got as ScanResult).columns;
            this.columnsKey = this.jobKey();
        }
    }

    private job() {
        const source = this.script?.source ?? '';
        return {
            source,
            inputs: this.inputsFor(),
            alertTitles: alertConditionTitles(source),
            timeframe: this.cfg.timeframe,
            bars: this.cfg.bars,
            keep: 51, // enough for every "within N bars" setting (max 50), so changing it needs no rescan
            confirmed: this.cfg.confirmed,
        };
    }

    private allColumns(): ColumnInfo[] {
        return [...BUILTIN_COLUMNS, ...this.columns];
    }

    private colTitle = (id: string): string => this.allColumns().find((c) => c.id === id)?.title ?? id.replace(/^[pa]:/, '');

    // ── lists ───────────────────────────────────────────────────────────────────────
    private watchSections(): { title: string; tickers: string[] }[] {
        const out: { title: string; tickers: string[] }[] = [];
        let cur: { title: string; tickers: string[] } | null = null;
        for (const it of this.watchlist) {
            if (it.kind === 'section') {
                cur = { title: it.title, tickers: [] };
                out.push(cur);
            } else {
                if (!cur) {
                    cur = { title: 'Unsorted', tickers: [] };
                    out.push(cur);
                }
                cur.tickers.push(it.ticker);
            }
        }
        return out;
    }

    private async resolveList(): Promise<{ ticker: string; description: string }[]> {
        const l = this.cfg.list;
        let items: { ticker: string; description: string }[];
        if (l.kind === 'server') {
            items = (await api.screenerList(l.id)).items;
        } else if (l.kind === 'watchlist') {
            this.watchlist = await api.watchlist().catch(() => this.watchlist);
            const secs = this.watchSections();
            const tickers = l.section == null ? secs.flatMap((s) => s.tickers) : (secs.find((s) => s.title === l.section)?.tickers ?? []);
            items = tickers.map((t) => ({ ticker: t, description: symbolDescription(t) }));
        } else {
            items = l.tickers.map((t) => ({ ticker: t, description: symbolDescription(t) }));
        }
        const seen = new Set<string>();
        return items.filter((i) => i.ticker && !seen.has(i.ticker) && seen.add(i.ticker)).slice(0, MAX_SYMBOLS);
    }

    // ── scanning ────────────────────────────────────────────────────────────────────
    private async scan(): Promise<void> {
        if (this.scanning) {
            this.scanning.abort();
            return;
        }
        if (!this.script) {
            this.flash('Choose a Pine script first.');
            return;
        }
        let items: { ticker: string; description: string }[];
        try {
            items = await this.resolveList();
        } catch (e) {
            this.flash(`Couldn't load the list: ${errorText(e)}`);
            return;
        }
        if (!items.length) {
            this.flash('The list is empty.');
            return;
        }
        this.rows.clear();
        this.order = items.map((i) => i.ticker);
        for (const i of items) this.rows.set(i.ticker, { symbol: i.ticker, description: i.description || symbolDescription(i.ticker) });
        const ctrl = new AbortController();
        this.scanning = ctrl;
        this.stopped = false;
        this.scanStarted = Date.now();
        this.renderToolbar();
        this.renderStatus();
        this.renderTable();
        let firstColumns = false;
        await this.pool.scan(
            this.order,
            this.job(),
            (symbol, r) => {
                const row = this.rows.get(symbol);
                if (!row) return;
                if ('error' in r) row.error = r.error;
                else {
                    row.result = r;
                    if (!firstColumns) {
                        firstColumns = true;
                        this.columns = r.columns;
                        this.columnsKey = this.jobKey();
                    }
                }
                this.scheduleRender();
            },
            ctrl.signal,
        );
        this.scanTook = Date.now() - this.scanStarted;
        this.stopped = ctrl.signal.aborted;
        this.scanning = null;
        this.scannedKey = this.jobKey();
        this.renderToolbar();
        this.renderStatus();
        this.renderTable();
    }

    private scheduleRender(): void {
        if (this.renderTimer) return;
        this.renderTimer = setTimeout(() => {
            this.renderTimer = null;
            this.renderStatus();
            this.renderTable();
        }, 300);
    }

    // ── rendering ───────────────────────────────────────────────────────────────────
    private renderAll(): void {
        this.renderHead();
        this.renderToolbar();
        this.renderFilters();
        this.renderStatus();
        this.renderTable();
    }

    private renderHead(): void {
        const sel = h('select', { class: 'pc-select pc-sc-screens', title: 'Saved screens' });
        const isSaved = this.screens.some((s) => s.id === this.cfg.id);
        if (!isSaved) sel.append(h('option', { value: '' }, this.cfg.name === 'Unsaved screen' ? 'Unsaved screen' : `${this.cfg.name} (unsaved)`));
        for (const s of this.screens) sel.append(h('option', { value: s.id, selected: s.id === this.cfg.id }, s.name));
        sel.addEventListener('change', async () => {
            const s = this.screens.find((x) => x.id === sel.value);
            if (!s) return;
            this.cfg = { ...defaultConfig(), ...structuredClone(s) };
            this.persist();
            await this.loadScript();
            this.columns = [];
            this.rows.clear();
            this.order = [];
            this.renderAll();
        });
        const save = async () => {
            const i = this.screens.findIndex((s) => s.id === this.cfg.id);
            if (i < 0) return saveAs();
            this.screens[i] = structuredClone(this.cfg);
            await this.saveScreens();
            this.flash(`Saved “${this.cfg.name}”.`, false);
            this.renderHead();
        };
        const saveAs = async () => {
            const name = await this.ask.prompt('Name of the screen', this.cfg.name === 'Unsaved screen' ? '' : this.cfg.name, 'Save');
            if (!name) return;
            const same = this.screens.findIndex((s) => s.name.toLowerCase() === name.toLowerCase());
            if (same >= 0 && !(await this.ask.confirm(`Replace the saved screen “${this.screens[same].name}”?`, 'Replace'))) return;
            this.cfg = { ...structuredClone(this.cfg), id: same >= 0 ? this.screens[same].id : newId(), name };
            if (same >= 0) this.screens[same] = structuredClone(this.cfg);
            else this.screens.push(structuredClone(this.cfg));
            this.persist();
            await this.saveScreens();
            this.renderHead();
        };
        const del = async () => {
            if (!isSaved || !(await this.ask.confirm(`Delete the screen “${this.cfg.name}”?`, 'Delete'))) return;
            this.screens = this.screens.filter((s) => s.id !== this.cfg.id);
            await this.saveScreens();
            this.cfg = { ...this.cfg, id: newId(), name: 'Unsaved screen' };
            this.persist();
            this.renderHead();
        };
        this.headEl.replaceChildren(
            sel,
            h('button', { class: 'pc-btn', onclick: save, title: 'Save this screen' }, 'Save'),
            h('button', { class: 'pc-btn', onclick: saveAs, title: 'Save as a new screen' }, 'Save as…'),
            ...(isSaved ? [h('button', { class: 'pc-btn', onclick: del, title: 'Delete this screen' }, 'Delete')] : []),
        );
    }

    private renderToolbar(): void {
        // List
        const list = h('select', { class: 'pc-select pc-sc-list', title: 'Symbols to scan' });
        const opt = (value: string, label: string, selected: boolean) => h('option', { value, selected }, label);
        const cur = this.cfg.list;
        const wl = h('optgroup', { label: 'Your watchlist' });
        wl.append(opt('wl:*', 'Watchlist — all', cur.kind === 'watchlist' && cur.section == null));
        for (const s of this.watchSections()) {
            wl.append(opt(`wl:${s.title}`, `Watchlist — ${s.title} (${s.tickers.length})`, cur.kind === 'watchlist' && cur.section === s.title));
        }
        list.append(wl);
        const groups = new Map<string, HTMLOptGroupElement>();
        for (const c of this.catalog) {
            let g = groups.get(c.group);
            if (!g) {
                g = h('optgroup', { label: c.group });
                groups.set(c.group, g);
                list.append(g);
            }
            const note = c.note ? ` · ${c.note}` : '';
            g.append(opt(`srv:${c.id}`, `${c.name} (${c.count}${note})`, cur.kind === 'server' && cur.id === c.id));
        }
        if (cur.kind === 'server' && !this.catalog.some((c) => c.id === cur.id)) list.append(opt(`srv:${cur.id}`, cur.name, true));
        const custom = h('optgroup', { label: 'Custom' });
        custom.append(opt('custom', cur.kind === 'custom' ? `${cur.name} (${cur.tickers.length})` : 'Custom list…', cur.kind === 'custom'));
        if (cur.kind === 'custom') custom.append(opt('custom-edit', 'Edit custom list…', false));
        list.append(custom);
        list.addEventListener('change', () => {
            const v = list.value;
            if (v === 'custom' || v === 'custom-edit') {
                if (v === 'custom' && cur.kind === 'custom') return;
                this.editCustomList();
                return;
            }
            let ref: ListRef;
            if (v.startsWith('wl:')) {
                const section = v === 'wl:*' ? null : v.slice(3);
                ref = { kind: 'watchlist', section, name: section ? `Watchlist — ${section}` : 'Watchlist — all' };
            } else {
                const c = this.catalog.find((x) => `srv:${x.id}` === v);
                ref = { kind: 'server', id: v.slice(4), name: c?.name ?? v.slice(4) };
            }
            this.cfg.list = ref;
            this.persist();
            this.renderToolbar();
        });

        // Script
        const scriptBtn = h(
            'button',
            { class: 'pc-btn pc-sc-script', title: 'Pine script to run', onclick: () => this.pickScript() },
            this.script ? this.script.name.replace(/\s*\(example\)$/, '') : 'Choose script…',
            h('span', { class: 'pc-sc-caret' }, '▾'),
        );
        const tf = h('select', { class: 'pc-select pc-sc-tf', title: 'Timeframe' }, ...TIMEFRAMES.map(([v, l]) => opt(v, l, v === this.cfg.timeframe)));
        tf.addEventListener('change', () => {
            this.cfg.timeframe = tf.value;
            this.persist();
            this.renderStatus();
        });
        const gear = h('button', { class: 'pc-btn pc-icon-btn', title: 'Script inputs', disabled: !this.inputsInfo.length, onclick: () => this.editInputs() }, '⚙');
        const more = h('button', { class: 'pc-btn pc-icon-btn', title: 'Scan options', onclick: () => this.editOptions() }, '⋯');
        const scan = h(
            'button',
            { class: `pc-btn ${this.scanning ? 'pc-btn-danger' : 'pc-btn-primary'} pc-sc-scan`, onclick: () => this.scan() },
            this.scanning ? 'Stop' : 'Scan',
        );
        this.toolbar.replaceChildren(list, scriptBtn, tf, gear, more, h('span', { class: 'pc-sc-spacer' }), scan);
    }

    private renderFilters(): void {
        const chips = this.cfg.filters.map((f, i) =>
            h(
                'span',
                { class: 'pc-sc-chip' },
                h('button', { class: 'pc-sc-chip-label', title: 'Edit filter', onclick: () => this.editFilter(i) }, filterLabel(f, this.colTitle)),
                h(
                    'button',
                    {
                        class: 'pc-sc-chip-x',
                        title: 'Remove filter',
                        onclick: () => {
                            this.cfg.filters.splice(i, 1);
                            this.persist();
                            this.renderFilters();
                            this.renderStatus();
                            this.renderTable();
                        },
                    },
                    '×',
                ),
            ),
        );
        this.filtersEl.replaceChildren(
            ...chips,
            h('button', { class: 'pc-btn pc-sc-addfilter', onclick: () => this.editFilter(-1) }, '+ Filter'),
            ...(this.cfg.within > 1 ? [h('span', { class: 'pc-sc-muted' }, `crosses/conditions within ${this.cfg.within} bars`)] : []),
        );
    }

    private visibleRows(): RowData[] {
        let rows = this.order.map((s) => this.rows.get(s)!).filter(Boolean);
        const filtering = this.cfg.filters.length > 0 && !this.showAll;
        if (filtering) rows = rows.filter((r) => r.result && matchesAll(r.result, this.cfg.filters, this.cfg.within));
        else if (!this.showAll) rows = rows.filter((r) => r.result || r.error);
        if (this.sort) {
            const { col, dir } = this.sort;
            const key = (r: RowData): number | string | null => {
                if (col === 'symbol') return r.symbol;
                const v = r.result?.values[col]?.at(-1);
                return typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null);
            };
            rows = [...rows].sort((a, b) => {
                const ka = key(a);
                const kb = key(b);
                if (ka == null && kb == null) return 0;
                if (ka == null) return 1;
                if (kb == null) return -1;
                return (typeof ka === 'string' ? ka.localeCompare(String(kb)) : ka - (kb as number)) * dir;
            });
        }
        return rows;
    }

    private renderStatus(): void {
        const total = this.order.length;
        const done = [...this.rows.values()].filter((r) => r.result || r.error).length;
        const errors = [...this.rows.values()].filter((r) => r.error);
        const matched = [...this.rows.values()].filter((r) => r.result && matchesAll(r.result, this.cfg.filters, this.cfg.within)).length;
        const parts: (HTMLElement | string)[] = [];
        if (!total) {
            parts.push(this.script ? 'Choose a list and press Scan.' : 'Choose a Pine script, a list and press Scan.');
        } else if (this.scanning) {
            const secs = (Date.now() - this.scanStarted) / 1000;
            const eta = done > 3 ? Math.round((secs / done) * (total - done)) : null;
            parts.push(
                h('span', { class: 'pc-sc-progress' }, h('span', { style: `width:${(done / total) * 100}%` })),
                `Scanning ${done} of ${total}${eta != null ? ` · about ${eta}s left` : ''}`,
            );
        } else {
            parts.push(
                this.stopped
                    ? `Stopped after ${done} of ${total} symbols`
                    : `${total} symbols scanned in ${(this.scanTook / 1000).toFixed(1)}s`,
            );
            if (this.cfg.filters.length) parts.push(h('b', {}, ` · ${matched} match`));
            if (this.scannedKey && this.scannedKey !== this.jobKey()) parts.push(h('span', { class: 'pc-sc-warn' }, ' · settings changed, scan again'));
        }
        if (errors.length) {
            parts.push(h('span', { class: 'pc-sc-muted', title: errors.slice(0, 15).map((e) => `${e.symbol}: ${e.error}`).join('\n') }, ` · ${errors.length} without data`));
        }
        const right = h('span', { class: 'pc-sc-status-right' });
        if (total && this.cfg.filters.length) {
            const tog = h('button', { class: 'pc-sc-link' }, this.showAll ? 'Show matches only' : 'Show all');
            tog.addEventListener('click', () => {
                this.showAll = !this.showAll;
                this.renderStatus();
                this.renderTable();
            });
            right.append(tog);
        }
        if (done && !this.scanning) {
            right.append(
                h('button', { class: 'pc-sc-link', onclick: () => this.copyTickers() }, 'Copy tickers'),
                h('button', { class: 'pc-sc-link', onclick: () => this.exportCsv() }, 'CSV'),
            );
        }
        this.statusEl.replaceChildren(h('span', {}, ...parts), right);
    }

    private shownColumns(): ColumnInfo[] {
        return [...BUILTIN_COLUMNS, ...this.columns];
    }

    private renderTable(): void {
        if (!this.order.length) {
            this.tableWrap.replaceChildren(this.emptyHelp());
            return;
        }
        const cols = this.shownColumns();
        const th = (id: string, label: string, cls = '') => {
            const sorted = this.sort?.col === id ? (this.sort.dir > 0 ? ' ▲' : ' ▼') : '';
            return h(
                'th',
                {
                    class: cls,
                    title: 'Sort',
                    onclick: () => {
                        this.sort = this.sort?.col === id ? (this.sort.dir > 0 ? { col: id, dir: -1 } : null) : { col: id, dir: id === 'symbol' ? 1 : -1 };
                        this.renderTable();
                    },
                },
                label + sorted,
            );
        };
        const head = h('tr', {}, th('symbol', `Symbol`, 'pc-sc-symcol'), ...cols.map((c) => th(c.id, c.title)));
        const filtering = this.cfg.filters.length > 0;
        const body = this.visibleRows().map((r) => {
            const match = r.result && filtering && matchesAll(r.result, this.cfg.filters, this.cfg.within);
            const tr = h('tr', {
                'data-symbol': r.symbol,
                class: `${r.symbol === this.activeTicker ? 'is-active' : ''} ${this.showAll && match ? 'is-match' : ''} ${r.error ? 'is-error' : ''}`,
                onclick: () => {
                    this.activeTicker = r.symbol;
                    this.ctx.setSymbol(chartSymbol(r.symbol));
                    this.onMarket();
                },
            });
            tr.append(
                h(
                    'td',
                    { class: 'pc-sc-symcol' },
                    h('span', { class: 'pc-sc-ticker' }, r.symbol),
                    h('span', { class: 'pc-sc-desc', title: r.description }, r.description),
                ),
            );
            if (r.error) {
                tr.append(h('td', { class: 'pc-sc-err', colspan: String(cols.length) }, r.error));
                return tr;
            }
            for (const c of cols) {
                const v = r.result?.values[c.id];
                let last = v?.at(-1);
                if (c.type === 'alert' && v) last = v.slice(-Math.max(1, this.cfg.within)).some((x) => x === true);
                const cls = c.id === 'chg' && typeof last === 'number' ? (last > 0 ? 'is-up' : last < 0 ? 'is-down' : '') : '';
                const text = !r.result ? '' : c.id === 'chg' && typeof last === 'number' ? `${last > 0 ? '+' : ''}${last.toFixed(2)}%` : fmtNum(last);
                tr.append(h('td', { class: `${cls} ${c.type !== 'number' ? 'pc-sc-bool' : ''}` }, text));
            }
            return tr;
        });
        this.tableWrap.replaceChildren(h('table', { class: 'pc-sc-table' }, h('thead', {}, head), h('tbody', {}, ...body)));
    }

    private emptyHelp(): HTMLElement {
        return h(
            'div',
            { class: 'pc-sc-help' },
            h('p', {}, 'The screener runs a Pine script on every symbol in a list and shows the latest value of each plot. Add filters on those values — or on the script’s alertcondition()s — to find the symbols that match.'),
            h(
                'ol',
                {},
                h('li', {}, 'Pick a list: a section of your watchlist, an index, the largest companies on an exchange, or your own tickers.'),
                h('li', {}, 'Pick a Pine script. The “Screener: …” examples are made for this; any of your own indicators works too.'),
                h('li', {}, 'Choose the timeframe, press Scan, then add filters. Click a row to open it on the chart.'),
            ),
        );
    }

    private flash(msg: string, isError = true): void {
        const el = h('div', { class: `pc-sc-flash ${isError ? 'is-error' : ''}` }, msg);
        this.statusEl.before(el);
        setTimeout(() => el.remove(), 5000);
    }

    // ── dialogs ─────────────────────────────────────────────────────────────────────
    private async pickScript(): Promise<void> {
        const scripts = await library.load().catch(() => library.all());
        const m = new Modal('Choose a Pine script', { width: 520 });
        const search = h('input', { class: 'pc-input', type: 'search', placeholder: 'Search scripts…', spellcheck: 'false' });
        const listEl = h('div', { class: 'pc-sc-picker' });
        const render = () => {
            const q = search.value.trim().toLowerCase();
            const pick = scripts.filter((s) => !q || s.name.toLowerCase().includes(q));
            const groups: [string, SavedScript[]][] = [
                ['Screener examples', pick.filter((s) => s.name.startsWith('Screener:'))],
                ['My scripts', pick.filter((s) => s.mine && !s.name.startsWith('Screener:'))],
                ['Shared with me', pick.filter((s) => !s.mine && !s.name.startsWith('Screener:'))],
            ];
            listEl.replaceChildren(
                ...groups
                    .filter(([, l]) => l.length)
                    .flatMap(([title, l]) => [
                        h('div', { class: 'pc-sc-picker-group' }, title),
                        ...l.map((s) =>
                            h(
                                'button',
                                {
                                    class: `pc-sc-picker-row ${s.id === this.cfg.scriptId ? 'is-active' : ''}`,
                                    onclick: async () => {
                                        m.close();
                                        if (s.id !== this.cfg.scriptId) {
                                            this.cfg.scriptId = s.id;
                                            this.cfg.inputs = {};
                                            this.cfg.filters = [];
                                            this.columns = [];
                                            this.persist();
                                            await this.loadScript();
                                            this.renderAll();
                                        }
                                    },
                                },
                                h('span', {}, s.name),
                                h('span', { class: 'pc-sc-muted' }, s.mine ? '' : s.owner || ''),
                            ),
                        ),
                    ]),
            );
            if (!listEl.childElementCount) listEl.append(h('div', { class: 'pc-sc-muted' }, 'No scripts match.'));
        };
        search.addEventListener('input', render);
        render();
        m.body.append(search, listEl);
        m.footer.append(h('span', { class: 'pc-sc-muted' }, 'Write new scripts in the Pine Editor; saved scripts appear here.'));
    }

    private editInputs(): void {
        const m = new Modal(`Inputs — ${this.script?.name ?? ''}`, { width: 420 });
        const getters: [InputInfo, () => InputValue][] = [];
        for (const inp of this.inputsInfo) {
            const cur = this.cfg.inputs[inp.key] ?? inp.defval;
            let control: HTMLElement;
            let get: () => InputValue;
            if (inp.type === 'bool') {
                const cb = h('input', { type: 'checkbox', checked: cur === true });
                control = cb;
                get = () => cb.checked;
            } else if (inp.options?.length || inp.type === 'source') {
                const opts = inp.options?.length ? inp.options : SOURCES;
                const sel = h('select', { class: 'pc-select' }, ...opts.map((o) => h('option', { value: o, selected: String(cur) === o }, o)));
                control = sel;
                get = () => sel.value;
            } else if (inp.type === 'int' || inp.type === 'float' || inp.type === 'price') {
                const inEl = h('input', {
                    class: 'pc-input',
                    type: 'number',
                    value: String(cur),
                    step: String(inp.step ?? (inp.type === 'int' ? 1 : 'any')),
                    min: inp.min != null ? String(inp.min) : false,
                    max: inp.max != null ? String(inp.max) : false,
                });
                control = inEl;
                get = () => {
                    const n = Number(inEl.value);
                    return Number.isFinite(n) ? (inp.type === 'int' ? Math.round(n) : n) : inp.defval;
                };
            } else {
                const inEl = h('input', { class: 'pc-input', type: 'text', value: String(cur) });
                control = inEl;
                get = () => inEl.value;
            }
            getters.push([inp, get]);
            m.body.append(field(inp.title, control));
        }
        m.footer.append(
            h(
                'button',
                {
                    class: 'pc-btn',
                    onclick: () => {
                        this.cfg.inputs = {};
                        this.persist();
                        m.close();
                        this.renderStatus();
                    },
                },
                'Defaults',
            ),
            h(
                'button',
                {
                    class: 'pc-btn pc-btn-primary',
                    onclick: () => {
                        const vals: Record<string, InputValue> = {};
                        for (const [inp, get] of getters) vals[inp.key] = get();
                        this.cfg.inputs = vals;
                        this.persist();
                        m.close();
                        this.renderStatus();
                    },
                },
                'OK',
            ),
        );
    }

    private editOptions(): void {
        const m = new Modal('Scan options', { width: 420 });
        const within = h('input', { class: 'pc-input', type: 'number', min: '1', max: '50', step: '1', value: String(this.cfg.within) });
        const confirmed = h('input', { type: 'checkbox', checked: this.cfg.confirmed });
        const bars = h('select', { class: 'pc-select' }, ...[200, 400, 750, 1000, 2000].map((n) => h('option', { value: String(n), selected: n === this.cfg.bars }, `${n} bars`)));
        m.body.append(
            field('Crosses and conditions count within the last', within, 'bars. 1 = only the latest bar, like TradingView. Comparisons (>, <, between…) always use the latest bar.'),
            field('Ignore the bar that is still forming', confirmed, 'Use only closed bars (during market hours the last bar is still moving).'),
            field('History to load per symbol', bars, 'Scripts with long lookbacks (e.g. 200-day averages, 52-week highs) need enough bars to warm up. More bars = slower scans.'),
        );
        m.footer.append(
            h(
                'button',
                {
                    class: 'pc-btn pc-btn-primary',
                    onclick: () => {
                        this.cfg.within = Math.max(1, Math.min(50, Math.round(Number(within.value) || 1)));
                        this.cfg.confirmed = confirmed.checked;
                        this.cfg.bars = Number(bars.value);
                        this.persist();
                        m.close();
                        this.renderFilters();
                        this.renderStatus();
                        this.renderTable();
                    },
                },
                'OK',
            ),
        );
    }

    private editCustomList(): void {
        const cur = this.cfg.list.kind === 'custom' ? this.cfg.list : null;
        const m = new Modal('Custom list', { width: 460 });
        const name = h('input', { class: 'pc-input', type: 'text', value: cur?.name ?? 'My list' });
        const area = h('textarea', { class: 'pc-input pc-sc-textarea', rows: '8', spellcheck: 'false', placeholder: 'EQNR.OL, DNB.OL, AAPL, SHOP.TO …' });
        area.value = cur?.tickers.join(', ') ?? '';
        m.body.append(field('Name', name), field('Yahoo tickers', area, 'Separated by commas, spaces or new lines. Up to 1000.'));
        m.footer.append(
            h('button', { class: 'pc-btn', onclick: () => (m.close(), this.renderToolbar()) }, 'Cancel'),
            h(
                'button',
                {
                    class: 'pc-btn pc-btn-primary',
                    onclick: () => {
                        const tickers = [...new Set(area.value.toUpperCase().split(/[\s,;]+/).map((t) => t.trim()).filter((t) => /^[A-Z0-9^=.\-&]{1,32}$/.test(t)))];
                        if (!tickers.length) return m.showError('Enter at least one ticker.');
                        this.cfg.list = { kind: 'custom', name: name.value.trim() || 'My list', tickers: tickers.slice(0, MAX_SYMBOLS) };
                        this.persist();
                        m.close();
                        this.renderToolbar();
                    },
                },
                'Use list',
            ),
        );
        m.onClose = () => this.renderToolbar();
    }

    private async editFilter(index: number): Promise<void> {
        if (!this.script) return this.flash('Choose a Pine script first.');
        const m = new Modal(index < 0 ? 'Add filter' : 'Edit filter', { width: 460 });
        m.body.append(h('div', { class: 'pc-sc-muted' }, 'Reading the script’s plots…'));
        try {
            await this.ensureColumns();
        } catch (e) {
            m.showError(`The script failed: ${(e as Error).message}`);
        }
        m.body.replaceChildren();
        const cols = this.allColumns();
        const existing: Filter | undefined = index >= 0 ? this.cfg.filters[index] : undefined;
        const colSel = h('select', { class: 'pc-select' });
        const groups: [string, ColumnInfo[]][] = [
            ['Plots', cols.filter((c) => c.id.startsWith('p:'))],
            ['Alert conditions', cols.filter((c) => c.type === 'alert')],
            ['Price & volume', BUILTIN_COLUMNS],
        ];
        for (const [label, list] of groups) {
            if (!list.length) continue;
            colSel.append(h('optgroup', { label }, ...list.map((c) => h('option', { value: c.id, selected: existing?.col === c.id }, c.title))));
        }
        const opSel = h('select', { class: 'pc-select' });
        const mode = h('select', { class: 'pc-select' }, h('option', { value: 'value' }, 'a value'), h('option', { value: 'column' }, 'another column'));
        const v1 = h('input', { class: 'pc-input', type: 'number', step: 'any', value: existing?.value != null ? String(existing.value) : '' });
        const v2 = h('input', { class: 'pc-input', type: 'number', step: 'any', value: existing?.value2 != null ? String(existing.value2) : '' });
        const other = h('select', { class: 'pc-select' }, ...cols.filter((c) => c.type === 'number').map((c) => h('option', { value: c.id, selected: existing?.other === c.id }, c.title)));
        if (existing?.other) mode.value = 'column';
        const rowOp = field('Condition', opSel);
        const rowMode = field('Compare with', mode);
        const rowV1 = field('Value', v1);
        const rowV2 = field('and', v2);
        const rowOther = field('Column', other);
        const sync = (resetOp: boolean) => {
            const col = cols.find((c) => c.id === colSel.value);
            const bool = col?.type !== 'number';
            if (resetOp || !opSel.options.length) {
                const ops = bool ? BOOL_OPS : NUMBER_OPS;
                const keep = existing && ops.some(([o]) => o === existing.op) ? existing.op : ops[0][0];
                opSel.replaceChildren(...ops.map(([o, l]) => h('option', { value: o, selected: o === keep }, l)));
            }
            const op = opSel.value as Op;
            const two = needsTwoValues(op);
            rowMode.hidden = bool || two;
            rowV1.hidden = bool || (!two && mode.value === 'column');
            rowV2.hidden = bool || !two;
            rowOther.hidden = bool || two || mode.value !== 'column';
            (rowV1.querySelector('.pc-field-label') as HTMLElement).textContent = two ? 'From' : 'Value';
        };
        colSel.addEventListener('change', () => sync(true));
        opSel.addEventListener('change', () => sync(false));
        mode.addEventListener('change', () => sync(false));
        sync(true);
        m.body.append(field('Column', colSel), rowOp, rowMode, rowV1, rowV2, rowOther);
        if (!cols.some((c) => c.id.startsWith('p:') || c.type === 'alert')) {
            m.body.append(h('div', { class: 'pc-sc-muted' }, 'This script has no plots or alert conditions, so only price and volume can be filtered.'));
        }
        m.footer.append(
            h('button', { class: 'pc-btn', onclick: () => m.close() }, 'Cancel'),
            h(
                'button',
                {
                    class: 'pc-btn pc-btn-primary',
                    onclick: () => {
                        const op = opSel.value as Op;
                        const f: Filter = { col: colSel.value, op };
                        if (!isBoolOp(op)) {
                            if (needsTwoValues(op)) {
                                if (v1.value === '' || v2.value === '') return m.showError('Enter both values.');
                                f.value = Number(v1.value);
                                f.value2 = Number(v2.value);
                            } else if (mode.value === 'column') {
                                if (other.value === colSel.value) return m.showError('Pick a different column to compare with.');
                                f.other = other.value;
                            } else {
                                if (v1.value === '') return m.showError('Enter a value.');
                                f.value = Number(v1.value);
                            }
                        }
                        if (index >= 0) this.cfg.filters[index] = f;
                        else this.cfg.filters.push(f);
                        this.showAll = false;
                        this.persist();
                        m.close();
                        this.renderFilters();
                        this.renderStatus();
                        this.renderTable();
                    },
                },
                index < 0 ? 'Add' : 'Save',
            ),
        );
    }

    // ── export ──────────────────────────────────────────────────────────────────────
    private shownSymbols(): string[] {
        return this.visibleRows()
            .filter((r) => r.result)
            .map((r) => r.symbol);
    }

    private async copyTickers(): Promise<void> {
        const list = this.shownSymbols().join(', ');
        try {
            await navigator.clipboard.writeText(list);
            this.flash(`Copied ${this.shownSymbols().length} tickers.`, false);
        } catch {
            void this.ask.prompt('Tickers', list, 'Close');
        }
    }

    private exportCsv(): void {
        const cols = this.shownColumns();
        const esc = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
        const lines = [['Symbol', 'Description', ...cols.map((c) => c.title)].map(esc).join(',')];
        for (const r of this.visibleRows()) {
            if (!r.result) continue;
            const vals = cols.map((c) => {
                const v = r.result!.values[c.id]?.at(-1);
                return v == null ? '' : String(v);
            });
            lines.push([r.symbol, r.description, ...vals].map(esc).join(','));
        }
        const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
        const a = h('a', { href: URL.createObjectURL(blob), download: `${this.cfg.name.replace(/[^\w\- ]+/g, '') || 'screen'}.csv` });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }
}

registerSidePanel({
    id: SCREENER_PANEL_ID,
    title: 'Pine Screener',
    icon: 'pc-screener',
    order: 3,
    width: 900,
    resizable: true,
    minWidth: 520,
    maxWidth: 2400,
    overlay: true,
    maximizable: true,
    mount: (ctx, body) => {
        const sc = new Screener(ctx);
        body.appendChild(sc.root);
        let off: (() => void) | undefined;
        if (ctx.panels.openId() === SCREENER_PANEL_ID) void sc.open();
        const offPanels = ctx.panels.onDidChange(() => {
            if (ctx.panels.openId() === SCREENER_PANEL_ID) void sc.open();
        });
        return {
            onChart: (chart) => {
                off?.();
                off = chart.on('market:changed', () => sc.onMarket());
                sc.onMarket();
            },
            onOpen: () => void sc.open(),
            destroy: () => {
                off?.();
                offPanels();
                sc.destroy();
            },
        };
    },
});
