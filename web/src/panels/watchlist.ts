// Watchlist side panel: tabs ("My Watchlist", "Norge", "Germany", …), each its own list with
// optional sections; live quotes, Yahoo-backed symbol search, drag to reorder. An Edit mode
// renames, reorders and deletes tabs and moves rows between them — with touch-friendly
// handles, so it works the same on a phone.
//
// Stored as one flat list on the server: {kind:'tab'} items start a tab, and the sections and
// symbols after it belong to it. An old list without tabs is read with each section as a tab.

import { registerIcon, registerSidePanel, type WidgetContext } from '@luxalgo/vela/plugin';
import { api, type Quote, type SharedTab, type SymbolRow, type WatchItem } from '../api';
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

// ── the tab model ─────────────────────────────────────────────────────────────────────

type Row = Exclude<WatchItem, { kind: 'tab' }>;
interface Tab {
    title: string;
    items: Row[];
    /** stable id: how other users refer to a shared tab */
    id?: string;
    /** shared read-only with every user */
    shared?: boolean;
    /** set on another user's shared tab: it's read-only here */
    owner?: string;
}
const newTabId = (): string => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
/** A shared tab's key for the "hidden" list. */
const sharedKey = (t: { owner?: string; id?: string }): string => `${t.owner}/${t.id}`;
const HIDDEN_KEY = 'watchlist.hidden-shared';
const SHARE_ICON = (): HTMLElement => {
    const el = h('span', { class: 'pc-wl-share-ic', 'aria-hidden': 'true' });
    el.innerHTML =
        '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="5.5" cy="5.5" r="2.3"/><path d="M1.5 13.5c.4-2.4 2-3.8 4-3.8s3.6 1.4 4 3.8"/><circle cx="11.3" cy="5" r="1.9"/><path d="M10.6 9.3c1.8-.2 3.4.9 3.9 3.2"/></svg>';
    return el;
};
const DEFAULT_TAB = 'My Watchlist';

/** The stored flat list → tabs. Without tab markers (lists from before tabs), each section becomes a tab. */
export function parseTabs(items: WatchItem[]): Tab[] {
    const tabs: Tab[] = [];
    const hasTabs = items.some((i) => i.kind === 'tab');
    let cur: Tab | null = null;
    for (const it of items) {
        if (it.kind === 'tab' || (!hasTabs && it.kind === 'section')) {
            cur = { title: it.title, items: [], id: (it.kind === 'tab' && it.id) || newTabId() };
            if (it.kind === 'tab' && it.shared) cur.shared = true;
            tabs.push(cur);
            continue;
        }
        if (!cur) {
            cur = { title: DEFAULT_TAB, items: [] };
            tabs.push(cur);
        }
        cur.items.push(it);
    }
    if (!tabs.length) tabs.push({ title: DEFAULT_TAB, items: [], id: newTabId() });
    return tabs;
}

/** Your own tabs → the stored flat list (other users' shared tabs aren't yours to save). */
const flatten = (tabs: Tab[]): WatchItem[] =>
    tabs
        .filter((t) => !t.owner)
        .flatMap((t) => [{ kind: 'tab', title: t.title, id: t.id, ...(t.shared ? { shared: true } : {}) } as WatchItem, ...t.items]);

/** Another user's shared tab as a read-only tab here. */
function fromShared(st: SharedTab): Tab {
    const items = st.items.filter((i): i is Row => i.kind === 'section' || i.kind === 'symbol');
    return { title: st.title, items, id: st.id, owner: st.owner };
}

/** Groups for the screener's list picker: each tab, and each section inside one. */
export function watchGroups(items: WatchItem[]): { title: string; label: string; tickers: string[] }[] {
    const out: { title: string; label: string; tickers: string[] }[] = [];
    for (const tab of parseTabs(items)) {
        const all = tab.items.flatMap((i) => (i.kind === 'symbol' ? [i.ticker] : []));
        out.push({ title: tab.title, label: tab.title, tickers: all });
        let sec: { title: string; label: string; tickers: string[] } | null = null;
        for (const it of tab.items) {
            if (it.kind === 'section') {
                sec = { title: it.title, label: `${tab.title} › ${it.title}`, tickers: [] };
                out.push(sec);
            } else sec?.tickers.push(it.ticker);
        }
    }
    return out;
}

const fmtPrice = (v: number): string => {
    const abs = Math.abs(v);
    const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
    return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
};
const fmtChange = (v: number, ref?: number): string => {
    const abs = Math.abs(ref ?? v);
    const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
    return `${v > 0 ? '+' : ''}${v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
};
const fmtPct = (v: number): string => `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
const dir = (v: number | null | undefined): string => (v == null ? '' : v > 0 ? 'is-up' : v < 0 ? 'is-down' : '');
const fmtTime = (ms: number): string =>
    new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

// ── columns and row style ──────────────────────────────────────────────────────────────

type ColId = 'bid' | 'ask' | 'last' | 'pct' | 'chg' | 'ext';
interface ColDef {
    id: ColId;
    label: string;
    menu: string;
    /** grid width: two-line rows share the panel width; one-line rows sit beside the symbol */
    two: string;
    one: string;
}
const COLUMNS: ColDef[] = [
    { id: 'bid', label: 'Bid', menu: 'Bid', two: '1fr', one: '68px' },
    { id: 'ask', label: 'Ask', menu: 'Ask', two: '1fr', one: '68px' },
    { id: 'last', label: 'Last', menu: 'Last price', two: '1fr', one: '74px' },
    { id: 'pct', label: 'Chg%', menu: 'Change %', two: '0.9fr', one: '58px' },
    { id: 'chg', label: 'Chg', menu: 'Change', two: '0.9fr', one: '58px' },
    { id: 'ext', label: 'Pre/Post', menu: 'Pre-market / after-hours', two: '1.25fr', one: '78px' },
];
interface View {
    cols: ColId[];
    rows: 'two' | 'one';
}
const DEFAULT_VIEW: View = { cols: ['last', 'pct', 'chg', 'ext'], rows: 'two' };

function loadView(): View {
    try {
        const v = JSON.parse(localStorage.getItem(lsKey('wl.view')) || 'null') as Partial<View> | null;
        const cols = (v?.cols ?? []).filter((c): c is ColId => COLUMNS.some((d) => d.id === c));
        return { cols: cols.length ? cols : DEFAULT_VIEW.cols, rows: v?.rows === 'one' ? 'one' : 'two' };
    } catch {
        return { ...DEFAULT_VIEW };
    }
}

/** Extended-hours text for a quote: the stock's own pre/post-market, or an index's future. */
function extOf(q: Quote | undefined): { tag: string; price: number; pct?: number; change?: number; title: string } | null {
    if (!q) return null;
    const ext = q.ext;
    // Only while it's newer than the regular session's last trade (it goes stale at the open).
    if (ext && (!q.time || ext.time > q.time)) {
        const label = ext.kind === 'pre' ? 'Pre-market' : 'After-hours';
        return {
            tag: ext.kind === 'pre' ? 'Pre' : 'Post',
            price: ext.price,
            pct: ext.changePct,
            change: ext.change,
            title: `${label} ${fmtPrice(ext.price)}${ext.change != null ? ` (${fmtChange(ext.change, ext.price)}, ${fmtPct(ext.changePct ?? 0)})` : ''} vs the close${q.last != null ? ` ${fmtPrice(q.last)}` : ''} · ${fmtTime(ext.time)}`,
        };
    }
    const f = q.fut;
    if (f) {
        return {
            tag: f.symbol.replace(/=F$/, ''),
            price: f.price,
            pct: f.changePct,
            change: f.change,
            title: `${f.name} (${f.symbol}) ${fmtPrice(f.price)}${f.change != null ? ` (${fmtChange(f.change, f.price)}, ${fmtPct(f.changePct ?? 0)})` : ''} vs the previous settlement${f.time ? ` · ${fmtTime(f.time)}` : ''}. The future trades almost around the clock, so it shows where the index is heading before the open and after the close.`,
        };
    }
    return null;
}

class Watchlist {
    readonly root: HTMLElement;
    private tabs: Tab[] = [{ title: DEFAULT_TAB, items: [] }];
    private active = Number(localStorage.getItem(lsKey('wl.tab')) || 0) || 0;
    private editing = false;
    private quotes = new Map<string, Quote>();
    private collapsed = new Set<string>(JSON.parse(localStorage.getItem(lsKey('wl.collapsed')) || '[]') as string[]);
    /** the open tab's name; a click opens the list of tabs */
    private tabsEl = h('div', { class: 'pc-wl-tabs' });
    /** + and Edit stay put at the end of the tab bar while the tabs scroll */
    private tabActsEl = h('div', { class: 'pc-wl-tabacts' });
    private tabToolsEl = h('div', { class: 'pc-wl-tabtools' });
    private listEl = h('div', { class: 'pc-wl-list' });
    private footEl = h('div', { class: 'pc-wl-foot' });
    private searchInput = h('input', { class: 'pc-input pc-wl-search', type: 'search', placeholder: 'Add symbol — search Yahoo…', spellcheck: 'false' });
    private results = h('div', { class: 'pc-wl-results', hidden: true });
    /** Which section of the open tab a new symbol goes into (shown when the tab has sections). */
    private targetSel = h('select', { class: 'pc-input pc-wl-target', title: 'Section new symbols are added to', 'aria-label': 'Add to section' }) as HTMLSelectElement;
    /** per tab id: the section new symbols go into ('' = top, above the first section) */
    private targets: Record<string, string> = JSON.parse(localStorage.getItem(lsKey('wl.target')) || '{}') as Record<string, string>;
    private timer: ReturnType<typeof setInterval> | undefined;
    private searchSeq = 0;
    private drag: { from: number; tab: number } | null = null;
    private visible = false;
    private activeTicker = '';
    private liveOff = new Map<string, () => void>();
    private liveDot = h('span', { class: 'pc-wl-live', title: '' });
    private headEl = h('div', { class: 'pc-wl-head' });
    private view: View = loadView();
    /** future symbol → the index tickers it stands in for */
    private futOf = new Map<string, Set<string>>();
    /** other users' shared tabs this user has hidden ("owner/id") */
    private hidden = new Set<string>();
    private sharedAll: SharedTab[] = [];
    private sharedTick = 0;
    private offStatus: (() => void) | null = null;
    private menu: HTMLElement | null = null;

    constructor(private ctx: WidgetContext) {
        this.root = h(
            'div',
            { class: 'pc-wl' },
            h('div', { class: 'pc-wl-searchbox' }, this.searchInput, this.targetSel, this.results),
            h('div', { class: 'pc-wl-tabbar' }, this.tabsEl, this.tabActsEl),
            this.tabToolsEl,
            this.headEl,
            this.listEl,
            this.footEl,
        );
        this.wireSearch();
        this.targetSel.addEventListener('change', () => this.setTarget(this.targetSel.value));
        this.wireSwipe();
        void Promise.all([
            api.watchlist(),
            api.sharedWatchlists().catch(() => [] as SharedTab[]),
            api.getState(HIDDEN_KEY).catch(() => null),
        ]).then(([items, shared, hidden]) => {
            try {
                for (const k of JSON.parse(hidden || '[]') as string[]) this.hidden.add(k);
            } catch {
                /* ignore */
            }
            this.sharedAll = shared;
            this.tabs = [...parseTabs(items), ...this.visibleShared()];
            this.active = Math.min(Math.max(0, this.active), this.tabs.length - 1);
            this.render();
            void this.refreshQuotes();
            this.syncLive(this.visible);
        });
        // Back from the background (phone app resumed, tab re-focused): catch up at once.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState !== 'visible' || !this.visible) return;
            void this.refreshOwn();
            void this.refreshShared();
        });
        this.timer = setInterval(() => {
            if (!this.visible || document.visibilityState !== 'visible') return;
            void this.refreshQuotes();
            if (++this.sharedTick % 2 === 0) {
                void this.refreshShared(); // owners' edits show up within a minute
                void this.refreshOwn(); // and your own, made on another device
            }
        }, 30_000);
    }

    destroy(): void {
        if (this.timer) clearInterval(this.timer);
        this.syncLive(false);
        this.offStatus?.();
        this.closeMenu();
    }

    setVisible(v: boolean): void {
        this.visible = v;
        if (v) {
            void this.refreshQuotes();
            void this.refreshShared();
            void this.refreshOwn();
        }
        this.syncLive(v);
    }

    private get tab(): Tab {
        return this.tabs[this.active] ?? this.tabs[0];
    }

    /** Edit mode on one of your own tabs. */
    private get canEdit(): boolean {
        return this.editing && !this.readOnly;
    }

    /** The open tab is another user's: no adding, removing or reordering here. */
    private get readOnly(): boolean {
        return !!this.tab.owner;
    }

    /** How many of the tabs are this user's own (they come first; shared ones follow). */
    private get ownCount(): number {
        return this.tabs.filter((t) => !t.owner).length;
    }

    private visibleShared(): Tab[] {
        return this.sharedAll.filter((t) => !this.hidden.has(sharedKey(t))).map(fromShared);
    }

    /** Re-read other users' shared tabs, keeping the open tab open. */
    private async refreshShared(): Promise<void> {
        let shared: SharedTab[];
        try {
            shared = await api.sharedWatchlists();
        } catch {
            return;
        }
        const was = this.tab;
        const key = was.owner ? sharedKey(was) : null;
        if (JSON.stringify(shared) === JSON.stringify(this.sharedAll)) return;
        this.sharedAll = shared;
        const own = this.tabs.filter((t) => !t.owner);
        this.tabs = [...own, ...this.visibleShared()];
        const i = key ? this.tabs.findIndex((t) => t.owner && sharedKey(t) === key) : this.tabs.indexOf(was);
        this.active = i >= 0 ? i : Math.min(this.active, own.length - 1);
        if (this.editing && this.tab.owner) this.editing = false;
        this.render();
        this.syncLive(this.visible);
        void this.refreshQuotes();
    }

    /** Your own tabs as changed on another device: reload them, keeping the open tab open. */
    private async refreshOwn(): Promise<void> {
        if (this.editing || this.menu || this.searchInput.value) return; // don't pull the rug mid-edit
        let items: WatchItem[];
        try {
            items = await api.watchlist();
        } catch {
            return;
        }
        if (this.editing || this.menu) return;
        const mine = flatten(this.tabs);
        if (JSON.stringify(items) === JSON.stringify(mine)) return;
        const was = this.tab;
        const fresh = parseTabs(items);
        // parseTabs() gives tabs saved without an id a new one: keep ours for those.
        if (fresh.length === mine.filter((i) => i.kind === 'tab').length)
            fresh.forEach((t, i) => (t.id = items.some((x) => x.kind === 'tab' && x.id === t.id) ? t.id : (this.tabs[i]?.id ?? t.id)));
        const shared = this.tabs.filter((t) => t.owner);
        this.tabs = [...fresh, ...shared];
        const i = was.owner ? this.tabs.findIndex((t) => t.owner && sharedKey(t) === sharedKey(was)) : this.tabs.findIndex((t) => !t.owner && t.id === was.id);
        this.active = i >= 0 ? i : Math.min(this.active, this.tabs.length - 1);
        this.render();
        this.syncLive(this.visible);
        void this.refreshQuotes();
    }

    private saveHidden(): void {
        void api.putState(HIDDEN_KEY, JSON.stringify([...this.hidden])).catch(() => undefined);
    }

    /** Copy a shared tab into your own tabs, to edit it. */
    private copyShared(): void {
        const src = this.tab;
        const own = this.ownCount;
        this.tabs.splice(own, 0, { title: this.uniqueTitle(src.title), items: src.items.map((i) => ({ ...i })), id: newTabId() });
        this.save();
        this.selectTab(own);
        this.ctx.toast(`Copied “${src.title}” to your tabs`);
    }

    private hideShared(): void {
        const t = this.tab;
        if (!t.owner) return;
        this.hidden.add(sharedKey(t));
        this.saveHidden();
        this.tabs.splice(this.active, 1);
        this.selectTab(Math.min(this.active, this.tabs.length - 1));
        this.ctx.toast(`Hid “${t.title}” from ${t.owner}. ⚙ → Show hidden shared tabs brings it back.`);
    }

    private showHidden(): void {
        this.hidden.clear();
        this.saveHidden();
        const own = this.tabs.filter((t) => !t.owner);
        this.tabs = [...own, ...this.visibleShared()];
        this.render();
    }

    // ------------------------------------------------------------ live prices

    /** Stream prices for the open tab's symbols while the panel is open. */
    private syncLive(on: boolean): void {
        if (!this.offStatus) {
            this.offStatus = live.onStatus((isLive) => {
                this.liveDot.classList.toggle('is-live', isLive);
                this.liveDot.textContent = isLive ? 'LIVE' : '';
                this.liveDot.title = isLive ? 'Prices stream in real time (Oslo Børs: 15 minutes delayed)' : '';
            });
        }
        const mine = this.tickers();
        const futs = mine.flatMap((t) => {
            const f = this.quotes.get(t)?.fut?.symbol;
            return f ? [f] : [];
        });
        this.futOf.clear();
        for (const t of mine) {
            const f = this.quotes.get(t)?.fut?.symbol;
            if (f) this.futOf.set(f, (this.futOf.get(f) ?? new Set()).add(t));
        }
        const want = new Set(on ? [...mine, ...futs].slice(0, 400) : []);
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
        // A future that stands in for indices in this tab.
        const idx = this.futOf.get(t.s);
        if (idx) {
            for (const ticker of idx) {
                const q = this.quotes.get(ticker);
                if (!q?.fut) continue;
                const f = q.fut;
                f.price = t.p;
                f.time = t.t;
                if (t.c != null && t.cp != null) [f.change, f.changePct] = [t.c, t.cp];
                else if (f.prevClose) [f.change, f.changePct] = [t.p - f.prevClose, ((t.p - f.prevClose) / f.prevClose) * 100];
                this.paint(ticker, null);
            }
            if (!this.tickers().includes(t.s)) return;
        }
        const q = this.quotes.get(t.s) ?? { ticker: t.s };
        if (t.b != null) q.bid = t.b;
        if (t.a != null) q.ask = t.a;
        if (!t.r) {
            // Pre-market / after-hours trade (US stocks): measured against the regular close.
            if (!t.x || q.last == null) return void this.quotes.set(t.s, q);
            const prev = q.ext?.price;
            const change = t.p - q.last;
            q.ext = { kind: t.x, price: t.p, change, changePct: q.last ? (change / q.last) * 100 : undefined, time: t.t };
            this.quotes.set(t.s, q);
            this.paint(t.s, prev != null && prev !== t.p ? { col: 'ext', up: t.p > prev } : null);
            return;
        }
        const prev = q.last;
        q.last = t.p;
        if (t.c != null) q.change = t.c;
        if (t.cp != null) q.changePct = t.cp;
        q.time = t.t;
        this.quotes.set(t.s, q);
        this.paint(t.s, prev != null && prev !== t.p ? { col: 'last', up: t.p > prev } : null);
    }

    /** Redraw one symbol's numbers in place (all its rows), optionally flashing a cell. */
    private paint(ticker: string, flash: { col: ColId; up: boolean } | null): void {
        const q = this.quotes.get(ticker);
        for (const row of this.listEl.querySelectorAll<HTMLElement>(`.pc-wl-row[data-ticker="${CSS.escape(ticker)}"]`)) {
            const nums = row.querySelector<HTMLElement>('.pc-wl-nums');
            if (!nums) continue;
            nums.replaceChildren(...this.cells(q));
            if (flash) {
                const cell = nums.querySelector<HTMLElement>(`.pc-wl-c-${flash.col} .pc-wl-v`) ?? nums.querySelector<HTMLElement>(`.pc-wl-c-${flash.col}`);
                cell?.classList.add(flash.up ? 'pc-flash-up' : 'pc-flash-down');
            }
        }
    }

    /** The number cells of a row, in the chosen columns. */
    private cells(q: Quote | undefined): HTMLElement[] {
        return this.view.cols.map((id) => {
            const cls = `pc-wl-num pc-wl-c-${id}`;
            switch (id) {
                case 'bid':
                case 'ask': {
                    const v = q?.[id];
                    return h('span', { class: cls }, v != null ? fmtPrice(v) : '—');
                }
                case 'last':
                    return h('span', { class: cls }, q?.last != null ? fmtPrice(q.last) : '—');
                case 'pct':
                    return h('span', { class: `${cls} ${dir(q?.changePct)}` }, q?.changePct != null ? fmtPct(q.changePct) : '—');
                case 'chg':
                    return h('span', { class: `${cls} ${dir(q?.change)}` }, q?.change != null ? fmtChange(q.change, q.last) : '—');
                case 'ext': {
                    const e = extOf(q);
                    if (!e) return h('span', { class: `${cls} is-none`, title: 'No pre-market or after-hours trading for this symbol' }, '—');
                    return h(
                        'span',
                        { class: `${cls} is-ext`, title: e.title },
                        h('span', { class: 'pc-wl-v' }, fmtPrice(e.price)),
                        h('span', { class: `pc-wl-ext-sub ${dir(e.pct)}` }, h('b', {}, e.tag), ' ', e.pct != null ? fmtPct(e.pct) : ''),
                    );
                }
            }
        });
    }

    /** After a change the header is redrawn: open the menu again under the new ⚙. */
    private reopenViewMenu(): void {
        this.closeMenu();
        this.viewMenu(this.headEl.querySelector<HTMLElement>('.pc-wl-cfg')!);
    }

    private setView(v: View): void {
        this.view = v;
        localStorage.setItem(lsKey('wl.view'), JSON.stringify(v));
        this.render();
    }

    /** ⚙ in the column header: which columns, and one- or two-line rows. */
    private viewMenu(btn: HTMLElement): void {
        if (this.menu?.dataset.index === 'view') return this.closeMenu();
        this.closeMenu();
        const check = (c: ColDef) => {
            const on = this.view.cols.includes(c.id);
            return h(
                'button',
                {
                    class: `pc-wl-menu-check ${on ? 'is-on' : ''}`,
                    role: 'menuitemcheckbox',
                    'aria-checked': String(on),
                    onclick: (e: Event) => {
                        e.stopPropagation();
                        const cols = on ? this.view.cols.filter((x) => x !== c.id) : COLUMNS.map((d) => d.id).filter((x) => x === c.id || this.view.cols.includes(x));
                        if (!cols.length) return;
                        this.setView({ ...this.view, cols });
                        this.reopenViewMenu();
                    },
                },
                h('span', { class: 'pc-wl-menu-box' }, on ? '✓' : ''),
                c.menu,
            );
        };
        const radio = (rows: View['rows'], label: string) =>
            h(
                'button',
                {
                    class: `pc-wl-menu-check ${this.view.rows === rows ? 'is-on' : ''}`,
                    role: 'menuitemradio',
                    'aria-checked': String(this.view.rows === rows),
                    onclick: (e: Event) => {
                        e.stopPropagation();
                        this.setView({ ...this.view, rows });
                        this.reopenViewMenu();
                    },
                },
                h('span', { class: 'pc-wl-menu-box is-radio' }, this.view.rows === rows ? '●' : ''),
                label,
            );
        const menu = h(
            'div',
            { class: 'pc-wl-menu', 'data-index': 'view', role: 'menu' },
            h('div', { class: 'pc-wl-menu-head' }, 'Columns'),
            ...COLUMNS.map(check),
            h('div', { class: 'pc-wl-menu-head' }, 'Rows'),
            radio('two', 'Name above the numbers'),
            radio('one', 'Compact, one line'),
            h('button', { onclick: () => (this.closeMenu(), this.setView({ ...DEFAULT_VIEW })) }, 'Reset to default'),
            ...(() => {
                const n = this.sharedAll.filter((t) => this.hidden.has(sharedKey(t))).length;
                return n
                    ? [
                          h('div', { class: 'pc-wl-menu-head' }, 'Shared tabs'),
                          h('button', { onclick: () => (this.closeMenu(), this.showHidden()) }, `Show hidden shared tabs (${n})`),
                      ]
                    : [];
            })(),
        );
        this.root.appendChild(menu);
        const rr = this.root.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        menu.style.right = `${Math.max(4, rr.right - br.right)}px`;
        menu.style.top = `${br.bottom - rr.top + 2}px`;
        this.menu = menu;
        setTimeout(() => document.addEventListener('pointerdown', (ev) => !menu.contains(ev.target as Node) && ev.target !== btn && this.closeMenu(), { once: true }));
    }

    private renderHead(): void {
        const two = this.view.rows === 'two';
        const defs = this.view.cols.map((id) => COLUMNS.find((c) => c.id === id)!);
        // One-line rows: fixed widths that give way (down to 38px) before the symbol does.
        this.root.style.setProperty('--pc-wl-cols', defs.map((c) => (two ? `minmax(0, ${c.two})` : `minmax(38px, ${c.one})`)).join(' '));
        this.root.classList.toggle('is-two', two);
        this.headEl.replaceChildren(
            ...(two ? [] : [h('span', { class: 'pc-wl-col-sym' }, 'Symbol')]),
            h(
                'div',
                { class: 'pc-wl-nums' },
                ...defs.map((c) =>
                    h(
                        'span',
                        {
                            class: `pc-wl-num pc-wl-c-${c.id}`,
                            title:
                                c.id === 'ext'
                                    ? 'Pre-market or after-hours price and change vs the close (US stocks and ETFs). For US indices and the Nikkei: the index future.'
                                    : c.menu,
                        },
                        c.label,
                    ),
                ),
            ),
            h('button', { class: 'pc-wl-cfg', title: 'Columns and row style', 'aria-haspopup': 'menu', onclick: (e: Event) => this.viewMenu(e.currentTarget as HTMLElement) }, '⚙'),
        );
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
        void api.saveWatchlist(flatten(this.tabs)).catch(() => this.ctx.toast('Could not save the watchlist', 'error'));
    }

    /** The open tab's tickers. */
    private tickers(): string[] {
        return this.tab.items.flatMap((i) => (i.kind === 'symbol' ? [i.ticker] : []));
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
            this.syncLive(this.visible); // index futures are known once the quotes are in
        } catch {
            /* keep the previous quotes */
        }
    }

    private add(row: SymbolRow): void {
        if (this.readOnly) {
            this.ctx.toast(`“${this.tab.title}” is shared by ${this.tab.owner} and read-only — copy it to your tabs to add symbols`);
            this.ctx.setSymbol(chartSymbol(row.ticker));
            return;
        }
        if (!this.tickers().includes(row.ticker)) {
            const target = this.target();
            this.tab.items.splice(this.insertIndex(target), 0, { kind: 'symbol', ticker: row.ticker });
            if (target) {
                // Make sure it's visible: open the section if it was collapsed.
                this.collapsed.delete(this.collapseKey(target));
                localStorage.setItem(lsKey('wl.collapsed'), JSON.stringify([...this.collapsed]));
            }
            if (row.description) descriptions.set(row.ticker, row.description);
            this.save();
            this.render();
            void this.refreshQuotes();
            requestAnimationFrame(() => this.listEl.querySelector(`.pc-wl-row[data-ticker="${CSS.escape(row.ticker)}"]`)?.scrollIntoView({ block: 'nearest' }));
        } else {
            this.ctx.toast(`${row.ticker} is already in “${this.tab.title}”`);
            requestAnimationFrame(() => this.listEl.querySelector(`.pc-wl-row[data-ticker="${CSS.escape(row.ticker)}"]`)?.scrollIntoView({ block: 'nearest' }));
        }
        if (!indexedTickers.has(row.ticker)) {
            // Remember it for the chart's symbol search on the next load.
            void api.addSymbol({ ticker: row.ticker, description: row.description, type: row.type, prefix: row.prefix }).catch(() => undefined);
        }
        this.ctx.setSymbol(chartSymbol(row.ticker));
    }

    /** The open tab's sections, in order. */
    private sections(): string[] {
        return this.tab.items.flatMap((i) => (i.kind === 'section' ? [i.title] : []));
    }

    /** The section new symbols go into: the one picked for this tab, else the last (the end of the tab). '' = top. */
    private target(): string {
        const secs = this.sections();
        if (!secs.length) return '';
        const t = this.targets[this.tab.id ?? ''];
        return t === '' || (t != null && secs.includes(t)) ? t : secs[secs.length - 1];
    }

    private setTarget(section: string): void {
        if (this.tab.id) this.targets[this.tab.id] = section;
        localStorage.setItem(lsKey('wl.target'), JSON.stringify(this.targets));
        this.renderTarget();
    }

    /** Where a symbol added to `section` goes: after that section's last row ('' = above the first section). */
    private insertIndex(section: string): number {
        const items = this.tab.items;
        if (!section) {
            const first = items.findIndex((i) => i.kind === 'section');
            return first < 0 ? items.length : first;
        }
        const at = items.findIndex((i) => i.kind === 'section' && i.title === section);
        if (at < 0) return items.length;
        let j = at + 1;
        while (j < items.length && items[j].kind !== 'section') j++;
        return j;
    }

    /** The section picker beside the search box: only for your own tabs that have sections. */
    private renderTarget(): void {
        const secs = this.sections();
        const show = !this.readOnly && secs.length > 0;
        this.targetSel.hidden = !show;
        this.root.classList.toggle('has-target', show);
        if (!show) return;
        const cur = this.target();
        const hasTop = this.tab.items.length > 0 && this.tab.items[0].kind !== 'section';
        const opts: [string, string][] = [...(hasTop || cur === '' ? [['', 'Top (no section)'] as [string, string]] : []), ...[...new Set(secs)].map((t) => [t, t] as [string, string])];
        this.targetSel.replaceChildren(...opts.map(([v, label]) => h('option', { value: v, selected: v === cur }, `→ ${label}`)));
        this.targetSel.value = cur;
        this.searchInput.placeholder = `Add symbol to ${cur ? `“${cur}”` : 'the top'}…`;
    }

    private selectTab(i: number): void {
        if (i < 0 || i >= this.tabs.length) return;
        this.active = i;
        localStorage.setItem(lsKey('wl.tab'), String(i));
        this.closeMenu();
        this.render();
        this.listEl.scrollTop = 0;
        this.syncLive(this.visible);
        void this.refreshQuotes();
    }

    private uniqueTitle(base: string, except = -1): string {
        const taken = (t: string) => this.tabs.some((x, i) => !x.owner && i !== except && x.title.toLowerCase() === t.toLowerCase());
        if (!taken(base)) return base;
        for (let n = 2; ; n++) if (!taken(`${base} ${n}`)) return `${base} ${n}`;
    }

    private addTab(): void {
        const at = this.ownCount;
        this.tabs.splice(at, 0, { title: this.uniqueTitle('New tab'), items: [], id: newTabId() });
        this.save();
        this.selectTab(at);
        this.renameTab(at);
    }

    /** Rename = Edit mode's name box for that tab, focused and selected. */
    private renameTab(i: number): void {
        if (this.tabs[i]?.owner) return;
        if (i !== this.active) this.selectTab(i);
        this.editing = true;
        this.render();
        const input = this.tabToolsEl.querySelector<HTMLInputElement>('.pc-wl-tabname');
        input?.focus();
        input?.select();
    }

    private moveTab(i: number, to: number): void {
        if (to < 0 || to >= this.ownCount || i >= this.ownCount || to === i) return;
        const [t] = this.tabs.splice(i, 1);
        this.tabs.splice(to, 0, t);
        this.save();
        this.selectTab(to);
    }

    private deleteTab(i: number): void {
        if (this.ownCount <= 1 || this.tabs[i]?.owner) return;
        this.tabs.splice(i, 1);
        this.save();
        this.selectTab(Math.min(i, this.tabs.length - 1));
    }

    private addSection(): void {
        if (this.readOnly) return;
        this.tab.items.push({ kind: 'section', title: 'New section' });
        this.save();
        this.render();
        const titles = this.listEl.querySelectorAll<HTMLElement>('.pc-wl-section-title');
        titles[titles.length - 1]?.dispatchEvent(new MouseEvent('dblclick'));
    }

    /** Move a row of the open tab to another tab (at its end). */
    private moveToTab(index: number, tab: number): void {
        if (tab === this.active || !this.tabs[tab] || this.tabs[tab].owner || this.readOnly) return;
        const [row] = this.tab.items.splice(index, 1);
        if (!row) return;
        const dest = this.tabs[tab];
        if (row.kind === 'symbol' && dest.items.some((i) => i.kind === 'symbol' && i.ticker === row.ticker)) {
            this.ctx.toast(`${row.ticker} was already in “${dest.title}”`);
        } else dest.items.push(row);
        this.save();
        this.render();
        if (row.kind === 'symbol') this.ctx.toast(`Moved ${row.ticker} to “${dest.title}”`);
    }

    private reorder(from: number, to: number): void {
        if (from === to || this.readOnly) return;
        const [moved] = this.tab.items.splice(from, 1);
        this.tab.items.splice(from < to ? to - 1 : to, 0, moved);
        this.save();
        this.render();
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
                h('div', { class: 'pc-wl-result-empty' }, this.readOnly
                        ? `“${this.tab.title}” is read-only — picking opens the chart`
                        : `Adds to “${this.tab.title}”${this.sections().length ? ` › ${this.target() || 'top'}` : ''}`),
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

    /** Swipe left/right on the list to change tab (touch, outside Edit mode). */
    private wireSwipe(): void {
        let x0 = 0;
        let y0 = 0;
        let t0 = 0;
        this.listEl.addEventListener(
            'touchstart',
            (e) => {
                const t = e.touches[0];
                [x0, y0, t0] = [t.clientX, t.clientY, Date.now()];
            },
            { passive: true },
        );
        this.listEl.addEventListener(
            'touchend',
            (e) => {
                if (this.editing || e.changedTouches.length !== 1) return;
                const t = e.changedTouches[0];
                const dx = t.clientX - x0;
                const dy = t.clientY - y0;
                if (Math.abs(dx) > 70 && Math.abs(dy) < 40 && Date.now() - t0 < 600) this.selectTab(this.active + (dx < 0 ? 1 : -1));
            },
            { passive: true },
        );
    }

    // ------------------------------------------------------------ render

    private render(): void {
        this.root.classList.toggle('is-editing', this.editing && !this.readOnly);
        this.root.classList.toggle('is-readonly', this.readOnly);
        this.renderTabs();
        this.renderTabTools();
        this.renderHead();
        this.renderTarget();
        if (this.readOnly || !this.sections().length) this.searchInput.placeholder = 'Add symbol — search Yahoo…';
        const rows: HTMLElement[] = [];
        let section = '';
        this.tab.items.forEach((it, index) => {
            if (it.kind === 'section') {
                section = it.title;
                rows.push(this.renderSection(it.title, index));
                return;
            }
            if (!this.editing && this.collapsed.has(this.collapseKey(section))) return;
            rows.push(this.renderSymbol(it.ticker, index));
        });
        if (!rows.length) {
            rows.push(
                h(
                    'div',
                    { class: 'pc-wl-empty' },
                    this.readOnly
                        ? `${this.tab.owner} hasn't put any symbols in “${this.tab.title}” yet.`
                        : `“${this.tab.title}” is empty. Search above to add symbols${this.ownCount > 1 ? ', or move them here from another tab with → in Edit mode' : ''}.`,
                ),
            );
        }
        this.listEl.replaceChildren(...rows);
        this.renderFoot();
        this.onMarket();
    }

    private collapseKey = (section: string): string => `${this.tab.title}\u0000${section}`;

    private tabBadge(t: Tab): HTMLElement | string {
        return t.owner ? h('span', { class: 'pc-wl-tab-owner' }, t.owner) : t.shared ? h('span', { class: 'pc-wl-tab-shared', 'aria-label': 'shared' }, SHARE_ICON()) : '';
    }

    /** The tab picker: the open tab's name; a click lists every tab. */
    private renderTabs(): void {
        const t = this.tab;
        const n = t.items.filter((x) => x.kind === 'symbol').length;
        this.tabsEl.replaceChildren(
            h(
                'button',
                {
                    class: `pc-wl-tabpick ${t.owner ? 'is-foreign' : ''}`,
                    'aria-haspopup': 'listbox',
                    title: `${t.title} · ${n} symbol${n === 1 ? '' : 's'}${t.owner ? ` · shared by ${t.owner} (read-only)` : ''} — click to switch tab${this.tabs.length > 1 ? ` (${this.tabs.length} tabs)` : ''}`,
                    onclick: (e: Event) => this.tabMenu(e.currentTarget as HTMLElement),
                    ondblclick: () => this.renameTab(this.active),
                },
                h('span', { class: 'pc-wl-tabpick-name' }, t.title),
                this.tabBadge(t),
                h('span', { class: 'pc-wl-tabpick-count' }, String(n)),
                h('span', { class: 'pc-wl-tabpick-caret', 'aria-hidden': 'true' }, '▾'),
            ),
        );
        this.tabActsEl.replaceChildren(
            h('button', { class: 'pc-wl-tab-add', title: 'New tab', onclick: () => this.addTab() }, '+'),
            h(
                'button',
                {
                    class: `pc-wl-edit ${this.editing ? 'is-on' : ''}`,
                    title: this.editing ? 'Done editing' : 'Edit tabs and symbols',
                    onclick: () => {
                        this.editing = !this.editing;
                        this.closeMenu();
                        this.render();
                    },
                },
                this.editing ? 'Done' : 'Edit',
            ),
        );
    }

    /** The list of tabs under the picker: your own, then other users' shared ones; a filter when there are many. */
    private tabMenu(btn: HTMLElement): void {
        if (this.menu?.dataset.index === 'tabs') return this.closeMenu();
        this.closeMenu();
        const list = h('div', { class: 'pc-wl-tablist', role: 'listbox' });
        const filter = h('input', { class: 'pc-input pc-wl-tabfilter', type: 'search', placeholder: 'Find a tab…', spellcheck: 'false' }) as HTMLInputElement;
        const many = this.tabs.length > 7;
        const item = (t: Tab, i: number) => {
            const n = t.items.filter((x) => x.kind === 'symbol').length;
            return h(
                'button',
                {
                    class: `pc-wl-tab ${i === this.active ? 'is-active' : ''} ${t.owner ? 'is-foreign' : ''}`,
                    role: 'option',
                    'aria-selected': String(i === this.active),
                    'data-tab': i,
                    title: t.owner ? `Shared by ${t.owner} (read-only)` : t.shared ? 'Shared with all users' : '',
                    onclick: (e: Event) => {
                        e.stopPropagation();
                        this.closeMenu();
                        this.selectTab(i);
                    },
                },
                h('span', { class: 'pc-wl-tab-check' }, i === this.active ? '✓' : ''),
                h('span', { class: 'pc-wl-tab-name' }, t.title),
                this.tabBadge(t),
                h('span', { class: 'pc-wl-tab-count' }, String(n)),
            );
        };
        const fill = () => {
            const q = filter.value.trim().toLowerCase();
            const own: HTMLElement[] = [];
            const shared: HTMLElement[] = [];
            this.tabs.forEach((t, i) => {
                if (q && !t.title.toLowerCase().includes(q) && !(t.owner ?? '').toLowerCase().includes(q)) return;
                (t.owner ? shared : own).push(item(t, i));
            });
            list.replaceChildren(
                ...own,
                ...(shared.length ? [h('div', { class: 'pc-wl-menu-head' }, 'Shared with you'), ...shared] : []),
                ...(!own.length && !shared.length ? [h('div', { class: 'pc-wl-menu-head' }, 'No tab matches')] : []),
            );
        };
        filter.addEventListener('input', fill);
        filter.addEventListener('keydown', (e) => {
            e.stopPropagation(); // typing must not open the chart's symbol search
            if (e.key === 'Escape') this.closeMenu();
            if (e.key === 'Enter') list.querySelector<HTMLElement>('.pc-wl-tab')?.click();
        });
        fill();
        const menu = h(
            'div',
            { class: 'pc-wl-menu pc-wl-tabmenu', 'data-index': 'tabs' },
            ...(many ? [filter] : []),
            list,
            h(
                'button',
                {
                    class: 'pc-wl-tabmenu-new',
                    onclick: (e: Event) => {
                        e.stopPropagation();
                        this.closeMenu();
                        this.addTab();
                    },
                },
                '+ New tab',
            ),
        );
        this.root.appendChild(menu);
        const rr = this.root.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        menu.style.left = `${Math.max(4, br.left - rr.left)}px`;
        menu.style.top = `${br.bottom - rr.top + 2}px`;
        menu.style.maxHeight = `${Math.max(160, rr.bottom - br.bottom - 12)}px`;
        this.menu = menu;
        requestAnimationFrame(() => {
            if (many && !isTouch()) filter.focus();
            list.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' });
        });
        // Close on a press outside (presses inside — the filter, scrolling — keep it open).
        const outside = (ev: Event) => {
            if (menu.isConnected && (menu.contains(ev.target as Node) || btn.contains(ev.target as Node))) return;
            document.removeEventListener('pointerdown', outside, true);
            if (menu.isConnected) this.closeMenu();
        };
        setTimeout(() => document.addEventListener('pointerdown', outside, true));
    }

    /** Edit mode: a strip for the open tab — rename, move left/right, delete. */
    private renderTabTools(): void {
        // Another user's tab: who shares it, and copy / hide — shown whether or not editing.
        if (this.readOnly) {
            this.tabToolsEl.hidden = false;
            this.tabToolsEl.classList.add('is-foreign');
            this.tabToolsEl.replaceChildren(
                h('span', { class: 'pc-wl-tabtools-label pc-wl-foreign-note' }, SHARE_ICON(), ` Shared by ${this.tab.owner} · read-only`),
                h('button', { class: 'pc-btn', title: 'Make your own copy of this tab, to edit', onclick: () => this.copyShared() }, 'Copy to my tabs'),
                h('button', { class: 'pc-btn', title: 'Hide this tab (⚙ → Show hidden shared tabs brings it back)', onclick: () => this.hideShared() }, 'Hide'),
            );
            return;
        }
        this.tabToolsEl.classList.remove('is-foreign');
        this.tabToolsEl.hidden = !this.editing;
        if (!this.editing) return this.tabToolsEl.replaceChildren();
        const i = this.active;
        const name = h('input', { class: 'pc-input pc-wl-tabname', value: this.tab.title, maxlength: 40, 'aria-label': 'Tab name' });
        const commit = () => {
            const v = name.value.trim().slice(0, 40);
            if (v && v !== this.tabs[i]?.title) {
                this.tabs[i].title = this.uniqueTitle(v, i);
                this.save();
                this.renderTabs();
            }
        };
        name.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') name.blur();
            if (e.key === 'Escape') {
                name.value = this.tab.title;
                name.blur();
            }
        });
        name.addEventListener('change', commit);
        name.addEventListener('blur', commit);
        let armed = false;
        const del = h(
            'button',
            {
                class: 'pc-btn pc-wl-tabdel',
                title: this.ownCount > 1 ? 'Delete this tab and its symbols' : 'The last tab can’t be deleted',
                disabled: this.ownCount <= 1,
                onclick: () => {
                    const n = this.tickers().length;
                    if (!armed && n) {
                        armed = true;
                        del.textContent = `Delete ${n} symbol${n === 1 ? '' : 's'}?`;
                        del.classList.add('is-armed');
                        setTimeout(() => {
                            armed = false;
                            del.textContent = '🗑';
                            del.classList.remove('is-armed');
                        }, 3_000);
                        return;
                    }
                    this.deleteTab(i);
                },
            },
            '🗑',
        );
        this.tabToolsEl.replaceChildren(
            h('span', { class: 'pc-wl-tabtools-label' }, 'Tab'),
            name,
            h('button', { class: 'pc-btn pc-icon-btn', title: 'Move tab left', disabled: i === 0, onclick: () => this.moveTab(i, i - 1) }, '‹'),
            h('button', { class: 'pc-btn pc-icon-btn', title: 'Move tab right', disabled: i >= this.ownCount - 1, onclick: () => this.moveTab(i, i + 1) }, '›'),
            h(
                'button',
                {
                    class: `pc-btn pc-wl-share ${this.tab.shared ? 'is-on' : ''}`,
                    'aria-pressed': String(!!this.tab.shared),
                    title: this.tab.shared
                        ? 'Shared: every user sees this tab read-only and gets your changes. Click to stop sharing.'
                        : 'Share this tab read-only with every user; they get your changes as you make them',
                    onclick: () => {
                        const t = this.tab;
                        t.shared = !t.shared;
                        t.id ??= newTabId();
                        this.save();
                        this.render();
                        this.ctx.toast(t.shared ? `“${t.title}” is shared with all users (read-only)` : `“${t.title}” is private again`);
                    },
                },
                SHARE_ICON(),
                this.tab.shared ? ' Shared' : ' Share',
            ),
            del,
        );
    }

    private renderFoot(): void {
        this.footEl.replaceChildren(
            this.readOnly ? '' : h('button', { class: 'pc-btn', onclick: () => this.addSection() }, '+ Section'),
            this.liveDot,
            h(
                'span',
                { class: 'pc-wl-hint' },
                this.readOnly
                    ? `Changes ${this.tab.owner} makes show up here`
                    : this.editing
                    ? 'Drag ≡ to reorder · → moves to another tab'
                    : isTouch()
                      ? 'Swipe to change tab · Edit to rearrange'
                      : 'Drag rows to reorder · Edit → moves rows to another tab',
            ),
        );
    }

    /** Desktop HTML5 drag between rows (outside Edit mode). */
    private dnd(el: HTMLElement, index: number): void {
        if (isTouch() || this.editing || this.readOnly) return;
        el.draggable = true;
        el.addEventListener('dragstart', (e) => {
            this.drag = { from: index, tab: this.active };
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
            const d = this.drag;
            this.drag = null;
            if (!d || d.tab !== this.active) return;
            this.reorder(d.from, index);
        });
    }

    /** Edit mode: a ≡ handle that drags with any pointer (mouse, finger, pen). */
    private handle(row: HTMLElement, index: number): HTMLElement {
        const grip = h('span', { class: 'pc-wl-grip', title: 'Drag to reorder', 'aria-hidden': 'true' }, '≡');
        grip.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            grip.setPointerCapture(e.pointerId);
            row.classList.add('is-dragging');
            let target: { kind: 'row'; index: number; after: boolean; el: HTMLElement } | { kind: 'tab'; index: number; el: HTMLElement } | null = null;
            let scroll = 0;
            const clear = () => {
                for (const el of this.root.querySelectorAll('.is-dropzone, .is-dropzone-after')) el.classList.remove('is-dropzone', 'is-dropzone-after');
            };
            const scroller = setInterval(() => scroll && (this.listEl.scrollTop += scroll), 16);
            const move = (ev: PointerEvent) => {
                clear();
                const lr = this.listEl.getBoundingClientRect();
                scroll = ev.clientY < lr.top + 30 ? -8 : ev.clientY > lr.bottom - 30 ? 8 : 0;
                const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.pc-wl-row, .pc-wl-section, .pc-wl-tab');
                if (!el || el === row) {
                    target = null;
                    return;
                }
                if (el.classList.contains('pc-wl-tab')) {
                    const ti = Number(el.dataset.tab);
                    target = ti === this.active || this.tabs[ti]?.owner ? null : { kind: 'tab', index: ti, el };
                    target?.el.classList.add('is-dropzone');
                    return;
                }
                const r = el.getBoundingClientRect();
                const after = ev.clientY > r.top + r.height / 2;
                target = { kind: 'row', index: Number(el.dataset.index), after, el };
                el.classList.add(after ? 'is-dropzone-after' : 'is-dropzone');
            };
            const up = () => {
                clearInterval(scroller);
                grip.removeEventListener('pointermove', move);
                grip.removeEventListener('pointerup', up);
                grip.removeEventListener('pointercancel', up);
                clear();
                row.classList.remove('is-dragging');
                const t = target as typeof target;
                if (!t) return;
                if (t.kind === 'tab') this.moveToTab(index, t.index);
                else this.reorder(index, t.index + (t.after ? 1 : 0));
            };
            grip.addEventListener('pointermove', move);
            grip.addEventListener('pointerup', up);
            grip.addEventListener('pointercancel', up);
        });
        return grip;
    }

    private closeMenu(): void {
        this.menu?.remove();
        this.menu = null;
    }

    /** Edit mode: → opens a list of the other tabs to move the row to. */
    private moveButton(index: number): HTMLElement | null {
        if (this.ownCount < 2 || this.readOnly) return null;
        return h(
            'button',
            {
                class: 'pc-wl-move',
                title: 'Move to another tab',
                onclick: (e: Event) => {
                    e.stopPropagation();
                    const btn = e.currentTarget as HTMLElement;
                    const open = this.menu?.dataset.index === String(index);
                    this.closeMenu();
                    if (open) return;
                    const menu = h(
                        'div',
                        { class: 'pc-wl-menu', 'data-index': index },
                        h('div', { class: 'pc-wl-menu-head' }, 'Move to'),
                        ...this.tabs.flatMap((t, ti) =>
                            ti === this.active || t.owner
                                ? []
                                : [
                                      h(
                                          'button',
                                          {
                                              onclick: (ev: Event) => {
                                                  ev.stopPropagation();
                                                  this.closeMenu();
                                                  this.moveToTab(index, ti);
                                              },
                                          },
                                          t.title,
                                      ),
                                  ],
                        ),
                    );
                    this.root.appendChild(menu);
                    const rr = this.root.getBoundingClientRect();
                    const br = btn.getBoundingClientRect();
                    menu.style.right = `${rr.right - br.right}px`;
                    const below = br.bottom - rr.top + 2;
                    menu.style.top = `${below}px`;
                    if (below + menu.offsetHeight > rr.height) menu.style.top = `${Math.max(0, br.top - rr.top - menu.offsetHeight - 2)}px`;
                    this.menu = menu;
                    setTimeout(() => document.addEventListener('pointerdown', (ev) => !menu.contains(ev.target as Node) && this.closeMenu(), { once: true }));
                },
            },
            '→',
        );
    }

    private removeButton(index: number, title: string): HTMLElement {
        return h(
            'button',
            {
                class: 'pc-wl-x',
                title,
                onclick: (e: Event) => {
                    e.stopPropagation();
                    this.tab.items.splice(index, 1);
                    this.save();
                    this.render();
                },
            },
            '✕',
        );
    }

    private renderSection(title: string, index: number): HTMLElement {
        const collapsed = !this.canEdit && this.collapsed.has(this.collapseKey(title));
        const titleEl = h('span', { class: 'pc-wl-section-title' }, title);
        const el = h('div', { class: 'pc-wl-section', 'data-index': index });
        el.append(
            this.canEdit
                ? this.handle(el, index)
                : h(
                      'button',
                      {
                          class: 'pc-wl-caret',
                          title: collapsed ? 'Expand' : 'Collapse',
                          onclick: () => {
                              const k = this.collapseKey(title);
                              if (collapsed) this.collapsed.delete(k);
                              else this.collapsed.add(k);
                              localStorage.setItem(lsKey('wl.collapsed'), JSON.stringify([...this.collapsed]));
                              this.render();
                          },
                      },
                      collapsed ? '▸' : '▾',
                  ),
            titleEl,
            this.readOnly || this.canEdit
                ? ''
                : h(
                      'button',
                      {
                          class: `pc-wl-sec-add ${this.target() === title ? 'is-target' : ''}`,
                          title: `Add symbols to “${title}”`,
                          onclick: (e: Event) => {
                              e.stopPropagation();
                              this.setTarget(title);
                              this.render();
                              this.searchInput.focus();
                          },
                      },
                      '+',
                  ),
            ...(this.canEdit ? [this.moveButton(index) ?? ""] : []),
            this.readOnly ? '' : this.removeButton(index, 'Remove section (keeps its symbols)'),
        );
        const rename = () => {
            const input = h('input', { class: 'pc-input pc-wl-rename', value: title, maxlength: 80 });
            let finished = false;
            const done = (commit: boolean) => {
                if (finished) return;
                finished = true;
                const v = input.value.trim();
                if (commit && v && v !== title) {
                    (this.tab.items[index] as { title: string }).title = v;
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
        };
        titleEl.addEventListener('dblclick', rename);
        if (this.canEdit) titleEl.addEventListener('click', rename);
        this.dnd(el, index);
        return el;
    }

    private renderSymbol(ticker: string, index: number): HTMLElement {
        const q = this.quotes.get(ticker);
        const desc = descriptions.get(ticker) ?? q?.description?.replace(/ \(demo data\)$/, '') ?? '';
        const two = this.view.rows === 'two';
        const el = h('div', {
            class: `pc-wl-row ${two ? 'is-two' : ''}`,
            'data-ticker': ticker,
            'data-index': index,
            title: desc ? `${ticker} — ${desc}` : ticker,
            onclick: () => !this.canEdit && this.ctx.setSymbol(chartSymbol(ticker)),
        });
        const nums = h('div', { class: 'pc-wl-nums' }, ...this.cells(q));
        const delay = q?.delay ? h('span', { class: 'pc-wl-delay', title: `Prices from this exchange are ${q.delay} minutes delayed` }, `${q.delay}m`) : '';
        el.append(
            ...(this.canEdit ? [this.handle(el, index)] : []),
            two
                ? h(
                      'div',
                      { class: 'pc-wl-body' },
                      h('div', { class: 'pc-wl-name' }, h('span', { class: 'pc-wl-title' }, desc || ticker), desc ? h('span', { class: 'pc-wl-ticker-sub' }, ticker) : '', delay),
                      nums,
                  )
                : h('span', { class: 'pc-wl-col-sym' }, h('span', { class: 'pc-wl-ticker' }, ticker, delay), h('span', { class: 'pc-wl-desc' }, desc)),
            ...(two ? [] : [nums]),
            ...(this.canEdit ? [this.moveButton(index) ?? ""] : []),
            this.readOnly ? '' : this.removeButton(index, `Remove from “${this.tab.title}”`),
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
    width: 380,
    resizable: true,
    minWidth: 280,
    maxWidth: 640,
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
