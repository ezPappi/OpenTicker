// Watchlist side panel: sections, live quotes, Yahoo-backed symbol search, drag to reorder.

import { registerIcon, registerSidePanel, type WidgetContext } from '@luxalgo/vela/plugin';
import { api, type Quote, type SymbolRow, type WatchItem } from '../api';
import { indexedTickers } from '../provider';
import { lsKey } from '../session';
import { h, ICONS, isTouch } from '../ui';
import { live, type Tick } from '../live';

export const WATCHLIST_PANEL_ID = 'openticker.watchlist';

registerIcon('pc-list', ICONS.list);

const descriptions = new Map<string, string>();

/** A symbol's name, as far as the symbol lists know it. */
export const symbolDescription = (ticker: string): string => descriptions.get(ticker) ?? '';

export function noteSymbols(rows: SymbolRow[]): void {
    for (const r of rows) {
        indexedTickers.add(r.ticker);
        if (r.description) descriptions.set(r.ticker, r.description);
    }
}

/** The symbol string to hand the chart: bare when indexed, provider-pinned otherwise. */
export const chartSymbol = (ticker: string): string => (indexedTickers.has(ticker) ? ticker : `yahoo:${ticker}`);

/** The Yahoo ticker inside whatever the chart reports ('OSL:EQNR.OL', 'yahoo:EQNR.OL'). */
export const tickerOf = (symbol: string): string => {
    const i = symbol.indexOf(':');
    return i >= 0 ? symbol.slice(i + 1) : symbol;
};

const fmtPrice = (v: number): string => {
    const abs = Math.abs(v);
    const digits = abs >= 1000 ? 2 : abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
};

class Watchlist {
    readonly root: HTMLElement;
    private items: WatchItem[] = [];
    private quotes = new Map<string, Quote>();
    private collapsed = new Set<string>(JSON.parse(localStorage.getItem(lsKey('wl.collapsed')) || '[]') as string[]);
    private listEl = h('div', { class: 'pc-wl-list' });
    private searchInput = h('input', { class: 'pc-input pc-wl-search', type: 'search', placeholder: 'Add symbol — search Yahoo…', spellcheck: 'false' });
    private results = h('div', { class: 'pc-wl-results', hidden: true });
    private timer: ReturnType<typeof setInterval> | undefined;
    private searchSeq = 0;
    private dragIndex: number | null = null;
    private visible = false;
    private activeTicker = '';
    private liveOff = new Map<string, () => void>();
    private liveDot = h('span', { class: 'pc-wl-live', title: '' });
    private offStatus: (() => void) | null = null;

    constructor(private ctx: WidgetContext) {
        this.root = h(
            'div',
            { class: 'pc-wl' },
            h('div', { class: 'pc-wl-searchbox' }, this.searchInput, this.results),
            h(
                'div',
                { class: 'pc-wl-head' },
                h('span', { class: 'pc-wl-col-sym' }, 'Symbol', this.liveDot),
                h('span', { class: 'pc-wl-col-num' }, 'Last'),
                h('span', { class: 'pc-wl-col-num' }, 'Chg%'),
            ),
            this.listEl,
            h(
                'div',
                { class: 'pc-wl-foot' },
                h('button', { class: 'pc-btn', onclick: () => this.addSection() }, '+ Section'),
                h('span', { class: 'pc-wl-hint' }, isTouch() ? 'Double-tap a section to rename' : 'Drag rows to reorder · double-click a section to rename'),
            ),
        );
        this.wireSearch();
        void api.watchlist().then((items) => {
            this.items = items;
            this.render();
            void this.refreshQuotes();
            this.syncLive(this.visible);
        });
        this.timer = setInterval(() => {
            if (this.visible && document.visibilityState === 'visible') void this.refreshQuotes();
        }, 30_000);
    }

    destroy(): void {
        if (this.timer) clearInterval(this.timer);
        this.syncLive(false);
        this.offStatus?.();
    }

    setVisible(v: boolean): void {
        this.visible = v;
        if (v) void this.refreshQuotes();
        this.syncLive(v);
    }

    // ------------------------------------------------------------ live prices

    /** Stream prices for every symbol in the list while the panel is open. */
    private syncLive(on: boolean): void {
        if (!this.offStatus) {
            this.offStatus = live.onStatus((isLive) => {
                this.liveDot.classList.toggle('is-live', isLive);
                this.liveDot.textContent = isLive ? 'LIVE' : '';
                this.liveDot.title = isLive
                    ? 'Prices stream in real time (Oslo Børs: 15 minutes delayed)'
                    : '';
            });
        }
        const want = new Set(on ? this.tickers().slice(0, 400) : []);
        for (const [t, off] of this.liveOff) {
            if (!want.has(t)) {
                off();
                this.liveOff.delete(t);
            }
        }
        for (const t of want) {
            if (!this.liveOff.has(t)) this.liveOff.set(t, live.on(t, (tick) => this.onTick(tick)));
        }
    }

    private onTick(t: Tick): void {
        if (!t.r) return; // regular session only, like the chart
        const q = this.quotes.get(t.s) ?? { ticker: t.s };
        const prev = q.last;
        q.last = t.p;
        if (t.c != null) q.change = t.c;
        if (t.cp != null) q.changePct = t.cp;
        q.time = t.t;
        this.quotes.set(t.s, q);
        const row = this.listEl.querySelector<HTMLElement>(`.pc-wl-row[data-ticker="${CSS.escape(t.s)}"]`);
        if (!row) return;
        const [, lastEl, pctEl] = row.children as unknown as HTMLElement[];
        lastEl.textContent = fmtPrice(t.p);
        if (q.changePct != null) {
            const pct = q.changePct;
            pctEl.textContent = `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%`;
            pctEl.className = `pc-wl-col-num ${pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : ''}`;
        }
        if (prev != null && prev !== t.p) {
            lastEl.classList.remove('pc-flash-up', 'pc-flash-down');
            void lastEl.offsetWidth; // restart the animation
            lastEl.classList.add(t.p > prev ? 'pc-flash-up' : 'pc-flash-down');
        }
    }

    onMarket(): void {
        this.activeTicker = tickerOf(this.ctx.symbol || '');
        for (const row of this.listEl.querySelectorAll<HTMLElement>('.pc-wl-row')) {
            row.classList.toggle('is-active', row.dataset.ticker === this.activeTicker);
        }
    }

    // ------------------------------------------------------------ data

    private save(): void {
        this.syncLive(this.visible);
        void api.saveWatchlist(this.items).catch(() => this.ctx.toast('Could not save the watchlist', 'error'));
    }

    private tickers(): string[] {
        return this.items.filter((i): i is Extract<WatchItem, { kind: 'symbol' }> => i.kind === 'symbol').map((i) => i.ticker);
    }

    private async refreshQuotes(): Promise<void> {
        const t = this.tickers();
        if (!t.length) return;
        try {
            for (let i = 0; i < t.length; i += 40) {
                const qs = await api.quotes(t.slice(i, i + 40));
                for (const q of qs) this.quotes.set(q.ticker, q);
            }
            this.render();
        } catch {
            /* keep the previous quotes */
        }
    }

    private add(row: SymbolRow): void {
        if (!this.tickers().includes(row.ticker)) {
            this.items.push({ kind: 'symbol', ticker: row.ticker });
            if (row.description) descriptions.set(row.ticker, row.description);
            this.save();
            this.render();
            void this.refreshQuotes();
        }
        if (!indexedTickers.has(row.ticker)) {
            // Remember it for the chart's symbol search on the next load.
            void api.addSymbol({ ticker: row.ticker, description: row.description, type: row.type, prefix: row.prefix }).catch(() => undefined);
        }
        this.ctx.setSymbol(chartSymbol(row.ticker));
    }

    private addSection(): void {
        this.items.push({ kind: 'section', title: 'New section' });
        this.save();
        this.render();
        const titles = this.listEl.querySelectorAll<HTMLElement>('.pc-wl-section-title');
        titles[titles.length - 1]?.dispatchEvent(new MouseEvent('dblclick'));
    }

    // ------------------------------------------------------------ search

    private wireSearch(): void {
        let debounce: ReturnType<typeof setTimeout> | undefined;
        const run = async () => {
            const q = this.searchInput.value.trim();
            const seq = ++this.searchSeq;
            if (!q) {
                this.results.hidden = true;
                return;
            }
            this.results.replaceChildren(h('div', { class: 'pc-wl-result-empty' }, 'Searching…'));
            this.results.hidden = false;
            let rows: SymbolRow[] = [];
            try {
                rows = await api.search(q);
            } catch {
                rows = [];
            }
            if (seq !== this.searchSeq) return;
            if (!rows.length) {
                this.results.replaceChildren(h('div', { class: 'pc-wl-result-empty' }, 'No matches'));
                return;
            }
            this.results.replaceChildren(
                ...rows.map((r, i) =>
                    h(
                        'div',
                        {
                            class: `pc-wl-result${i === 0 ? ' is-hot' : ''}`,
                            'data-index': i,
                            onmousedown: (e: Event) => {
                                e.preventDefault();
                                this.pick(r);
                            },
                        },
                        h('span', { class: 'pc-wl-result-ticker' }, r.ticker),
                        h('span', { class: 'pc-wl-result-desc' }, r.description ?? ''),
                        h('span', { class: 'pc-wl-result-exch' }, [r.type, r.exchange].filter(Boolean).join(' · ')),
                    ),
                ),
            );
            (this.results as HTMLElement & { rows?: SymbolRow[] }).rows = rows;
        };
        this.searchInput.addEventListener('input', () => {
            clearTimeout(debounce);
            debounce = setTimeout(() => void run(), 250);
        });
        this.searchInput.addEventListener('keydown', (e) => {
            e.stopPropagation(); // typing letters must not open the chart's own symbol search
            const rows = (this.results as HTMLElement & { rows?: SymbolRow[] }).rows ?? [];
            const els = [...this.results.querySelectorAll<HTMLElement>('.pc-wl-result')];
            const hot = els.findIndex((el) => el.classList.contains('is-hot'));
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!els.length) return;
                const next = (hot + (e.key === 'ArrowDown' ? 1 : els.length - 1)) % els.length;
                els.forEach((el, i) => el.classList.toggle('is-hot', i === next));
                els[next].scrollIntoView({ block: 'nearest' });
            } else if (e.key === 'Enter') {
                e.preventDefault();
                const r = rows[hot >= 0 ? hot : 0];
                if (r && !this.results.hidden) this.pick(r);
            } else if (e.key === 'Escape') {
                this.clearSearch();
            }
        });
        this.searchInput.addEventListener('blur', () => setTimeout(() => (this.results.hidden = true), 150));
    }

    private pick(r: SymbolRow): void {
        this.clearSearch();
        this.add(r);
    }

    private clearSearch(): void {
        this.searchSeq++;
        this.searchInput.value = '';
        this.results.hidden = true;
        (this.results as HTMLElement & { rows?: SymbolRow[] }).rows = [];
    }

    // ------------------------------------------------------------ render

    private render(): void {
        const rows: HTMLElement[] = [];
        let section = '';
        this.items.forEach((it, index) => {
            if (it.kind === 'section') {
                section = it.title;
                rows.push(this.renderSection(it.title, index));
                return;
            }
            if (this.collapsed.has(section)) return;
            rows.push(this.renderSymbol(it.ticker, index));
        });
        this.listEl.replaceChildren(...rows);
        this.onMarket();
    }

    private dnd(el: HTMLElement, index: number): void {
        el.draggable = true;
        el.addEventListener('dragstart', (e) => {
            this.dragIndex = index;
            e.dataTransfer?.setData('text/plain', String(index));
            el.classList.add('is-dragging');
        });
        el.addEventListener('dragend', () => el.classList.remove('is-dragging'));
        el.addEventListener('dragover', (e) => {
            e.preventDefault();
            el.classList.add('is-dropzone');
        });
        el.addEventListener('dragleave', () => el.classList.remove('is-dropzone'));
        el.addEventListener('drop', (e) => {
            e.preventDefault();
            el.classList.remove('is-dropzone');
            const from = this.dragIndex;
            this.dragIndex = null;
            if (from == null || from === index) return;
            const [moved] = this.items.splice(from, 1);
            this.items.splice(from < index ? index - 1 : index, 0, moved);
            this.save();
            this.render();
        });
    }

    private renderSection(title: string, index: number): HTMLElement {
        const collapsed = this.collapsed.has(title);
        const titleEl = h('span', { class: 'pc-wl-section-title' }, title);
        const el = h(
            'div',
            { class: 'pc-wl-section' },
            h(
                'button',
                {
                    class: 'pc-wl-caret',
                    title: collapsed ? 'Expand' : 'Collapse',
                    onclick: () => {
                        if (collapsed) this.collapsed.delete(title);
                        else this.collapsed.add(title);
                        localStorage.setItem(lsKey('wl.collapsed'), JSON.stringify([...this.collapsed]));
                        this.render();
                    },
                },
                collapsed ? '▸' : '▾',
            ),
            titleEl,
            h(
                'button',
                {
                    class: 'pc-wl-x',
                    title: 'Remove section (keeps its symbols)',
                    onclick: () => {
                        this.items.splice(index, 1);
                        this.save();
                        this.render();
                    },
                },
                '✕',
            ),
        );
        titleEl.addEventListener('dblclick', () => {
            const input = h('input', { class: 'pc-input pc-wl-rename', value: title });
            const done = (commit: boolean) => {
                const v = input.value.trim();
                if (commit && v && v !== title) {
                    (this.items[index] as { title: string }).title = v;
                    this.save();
                }
                this.render();
            };
            input.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Enter') done(true);
                if (e.key === 'Escape') done(false);
            });
            input.addEventListener('blur', () => done(true));
            titleEl.replaceWith(input);
            input.focus();
            input.select();
        });
        this.dnd(el, index);
        return el;
    }

    private renderSymbol(ticker: string, index: number): HTMLElement {
        const q = this.quotes.get(ticker);
        const pct = q?.changePct;
        const cls = pct == null ? '' : pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : '';
        const desc = descriptions.get(ticker) ?? q?.description ?? '';
        const el = h(
            'div',
            {
                class: 'pc-wl-row',
                'data-ticker': ticker,
                title: desc ? `${ticker} — ${desc}` : ticker,
                onclick: () => this.ctx.setSymbol(chartSymbol(ticker)),
            },
            h('span', { class: 'pc-wl-col-sym' }, h('span', { class: 'pc-wl-ticker' }, ticker), h('span', { class: 'pc-wl-desc' }, desc)),
            h('span', { class: 'pc-wl-col-num' }, q?.last != null ? fmtPrice(q.last) : '—'),
            h('span', { class: `pc-wl-col-num ${cls}` }, pct != null ? `${pct > 0 ? '+' : ''}${pct.toFixed(2)}%` : '—'),
            h(
                'button',
                {
                    class: 'pc-wl-x',
                    title: 'Remove from watchlist',
                    onclick: (e: Event) => {
                        e.stopPropagation();
                        this.items.splice(index, 1);
                        this.save();
                        this.render();
                    },
                },
                '✕',
            ),
        );
        this.dnd(el, index);
        return el;
    }
}

registerSidePanel({
    id: WATCHLIST_PANEL_ID,
    title: 'Watchlist',
    icon: 'pc-list',
    order: 1,
    width: 320,
    resizable: true,
    minWidth: 240,
    maxWidth: 560,
    placement: 'column',
    mount: (ctx, body) => {
        const wl = new Watchlist(ctx);
        body.appendChild(wl.root);
        let off: (() => void) | undefined;
        const offPanels = ctx.panels.onDidChange(() => wl.setVisible(ctx.panels.openId() === WATCHLIST_PANEL_ID));
        return {
            onChart: (chart) => {
                off?.();
                off = chart.on('market:changed', () => wl.onMarket());
                wl.onMarket();
            },
            onOpen: () => wl.setVisible(true),
            destroy: () => {
                off?.();
                offPanels();
                wl.destroy();
            },
        };
    },
});
