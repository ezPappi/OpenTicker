// Named chart layouts ("US Indices", "Uranium", …), like TradingView's layouts: each one is
// a complete workspace — the grid, every chart's symbol and timeframe, indicators, Pine
// scripts, drawings, pane order and sync switches. The open layout saves itself as you
// work; switching loads another one in place. Stored per user on the server.

import { registerIcon, registerWidgetAction } from '@luxalgo/vela/plugin';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { api } from './api';
import { forgetDrawings } from './drawings';
import { getWorkspace } from './scripts';
import { lastUserInput } from './storage';
import { AskBar, h, Modal } from './ui';

interface LayoutMeta {
    id: string;
    name: string;
    updated: number;
    /** symbols on its charts, for the list */
    symbols?: string[];
    /** grid, e.g. "2h" */
    grid?: string;
}
interface LayoutIndex {
    current: string | null;
    items: LayoutMeta[];
}

const INDEX_KEY = 'layouts';
const docKey = (id: string) => `layout.${id}`;
const AUTOSAVE_MS = 2_000;

registerIcon(
    'pc-layouts',
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3.5" y="4.5" width="7" height="6.5" rx="1"/><rect x="13.5" y="4.5" width="7" height="6.5" rx="1"/><rect x="3.5" y="13.5" width="17" height="6.5" rx="1"/></svg>',
);

let index: LayoutIndex = { current: null, items: [] };
let loaded: Promise<void> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let switching = false;
// A copy from another device was just applied: hold autosave back while it settles, unless
// you've touched this device since (see beforeRemoteWorkspace).
let remoteAt = 0;
let remoteUntil = 0;

const newId = () => `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const current = (): LayoutMeta | undefined => index.items.find((i) => i.id === index.current);

function load(): Promise<void> {
    loaded ??= api
        .getState(INDEX_KEY)
        .then((raw) => {
            if (!raw) return;
            const v = JSON.parse(raw) as Partial<LayoutIndex>;
            index = {
                current: typeof v.current === 'string' ? v.current : null,
                items: Array.isArray(v.items) ? v.items.filter((i) => i && typeof i.id === 'string' && typeof i.name === 'string') : [],
            };
            if (index.current && !current()) index.current = null;
        })
        .catch(() => undefined);
    return loaded;
}

async function saveIndex(): Promise<void> {
    const res = await api.putState(INDEX_KEY, JSON.stringify(index));
    if (!res.ok) throw new Error(`could not save the layout list (HTTP ${res.status})`);
}

function describe(ws: VelaWorkspace): Pick<LayoutMeta, 'symbols' | 'grid'> {
    const state = ws.getState() as unknown as { layout?: unknown; charts?: { symbol?: string }[] };
    const grid = typeof state.layout === 'string' ? state.layout : (state.layout as { id?: string } | undefined)?.id;
    const symbols = (state.charts ?? [])
        .slice(0, ws.cells().length || 1)
        .map((c) => String(c.symbol ?? '').replace(/^[^:]*:/, ''))
        .filter(Boolean);
    return { grid, symbols: [...new Set(symbols)].slice(0, 8) };
}

/** Write the open workspace into the current layout. */
async function saveCurrent(ws: VelaWorkspace): Promise<void> {
    const meta = current();
    if (!meta) return;
    const res = await api.putState(docKey(meta.id), JSON.stringify(ws.getState()));
    if (!res.ok) throw new Error(res.status === 413 ? 'the layout is too large to save' : `saving failed (HTTP ${res.status})`);
    Object.assign(meta, { updated: Date.now() }, describe(ws));
    await saveIndex();
}

function scheduleSave(ws: VelaWorkspace): void {
    if (switching || !current()) return;
    if (Date.now() < remoteUntil && lastUserInput() <= remoteAt) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void saveCurrent(ws).catch((e) => console.warn('[openticker] layout autosave:', e));
    }, AUTOSAVE_MS);
}

async function flushSave(ws: VelaWorkspace): Promise<void> {
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    await saveCurrent(ws);
}

/** Open another layout in place of the current one. */
async function open(ws: VelaWorkspace, id: string): Promise<void> {
    if (id === index.current) return;
    const raw = await api.getState(docKey(id));
    if (!raw) throw new Error('this layout has no saved content');
    const doc = JSON.parse(raw) as unknown;
    await flushSave(ws).catch(() => undefined); // keep the last changes to the one we leave
    switching = true;
    try {
        index.current = id;
        forgetDrawings(ws);
        ws.applyState(doc);
        await saveIndex();
    } finally {
        // applyState settles over a moment (scripts re-add asynchronously); don't let that
        // churn overwrite the document we just opened.
        setTimeout(() => {
            switching = false;
        }, 3_000);
    }
    refreshButton();
}

async function saveAs(ws: VelaWorkspace, name: string): Promise<void> {
    await flushSave(ws).catch(() => undefined);
    const meta: LayoutMeta = { id: newId(), name, updated: Date.now(), ...describe(ws) };
    const res = await api.putState(docKey(meta.id), JSON.stringify(ws.getState()));
    if (!res.ok) throw new Error(res.status === 413 ? 'the layout is too large to save' : `saving failed (HTTP ${res.status})`);
    index.items.push(meta);
    index.current = meta.id;
    await saveIndex();
    refreshButton();
}

/** A fresh layout: one chart on the active chart's symbol and timeframe, nothing on it. */
async function createEmpty(ws: VelaWorkspace, name: string): Promise<void> {
    const state = ws.getState() as unknown as { charts?: Record<string, unknown>[]; activeCellId?: string } & Record<string, unknown>;
    const active = ws.active;
    const base = (state.charts ?? []).find((c) => c.id === active?.id) ?? state.charts?.[0] ?? {};
    const chart: Record<string, unknown> = {
        id: 'c1',
        symbol: base.symbol,
        provider: base.provider,
        timeframe: base.timeframe,
        priceStyle: base.priceStyle,
        rendererConfig: base.rendererConfig,
        indicators: { manifest: [], natives: ['volume'] },
    };
    const doc = { ...state, layout: '1', activeCellId: 'c1', trackSizes: undefined, charts: [chart], ext: state.ext };
    await flushSave(ws).catch(() => undefined);
    const meta: LayoutMeta = { id: newId(), name, updated: Date.now() };
    switching = true;
    try {
        index.current = meta.id;
        index.items.push(meta);
        forgetDrawings(ws);
        ws.applyState(doc);
        const res = await api.putState(docKey(meta.id), JSON.stringify(ws.getState()));
        if (!res.ok) throw new Error(`saving failed (HTTP ${res.status})`);
        Object.assign(meta, describe(ws));
        await saveIndex();
    } finally {
        setTimeout(() => {
            switching = false;
        }, 3_000);
    }
    refreshButton();
}

async function remove(id: string): Promise<void> {
    index.items = index.items.filter((i) => i.id !== id);
    if (index.current === id) index.current = null; // the open charts stay; they're just not a named layout now
    await api.deleteState(docKey(id));
    await saveIndex();
    refreshButton();
}

async function rename(id: string, name: string): Promise<void> {
    const meta = index.items.find((i) => i.id === id);
    if (!meta) return;
    meta.name = name;
    await saveIndex();
    refreshButton();
}

// ── UI ──────────────────────────────────────────────────────────────────────────────

const ago = (ms: number): string => {
    const s = (Date.now() - ms) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};

async function openDialog(): Promise<void> {
    const ws = getWorkspace();
    if (!ws) return;
    await load();
    const m = new Modal('Chart layouts', { width: 520 });
    const ask = new AskBar();
    const list = h('div', { class: 'pc-lay-list' });
    const err = (e: unknown) => m.showError((e as Error)?.message ?? String(e));
    const unique = (name: string, except?: string) =>
        !index.items.some((i) => i.id !== except && i.name.trim().toLowerCase() === name.trim().toLowerCase());

    const askName = async (title: string, value: string, ok: string, except?: string): Promise<string | null> => {
        for (;;) {
            const name = (await ask.prompt(title, value, ok))?.trim();
            keepFocus();
            if (!name) return null;
            if (name.length > 60) {
                m.showError('Keep the name under 60 characters.');
                value = name.slice(0, 60);
                continue;
            }
            if (!unique(name, except)) {
                m.showError(`There is already a layout called “${name}”.`);
                value = name;
                continue;
            }
            return name;
        }
    };

    // keep focus inside the dialog (re-rendering or a closed prompt would drop it), so Esc still closes it
    const keepFocus = () => {
        const card = list.closest('.pc-modal');
        if (card && !card.contains(document.activeElement)) (card.querySelector('.pc-lay-open, button') as HTMLElement | null)?.focus();
    };
    const render = () => {
        const items = [...index.items].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
        list.replaceChildren(
            ...items.map((it) => {
                const isCur = it.id === index.current;
                return h(
                    'div',
                    { class: `pc-lay-row ${isCur ? 'is-current' : ''}` },
                    h(
                        'button',
                        {
                            class: 'pc-lay-open',
                            title: isCur ? 'This layout is open' : `Open “${it.name}”`,
                            onclick: async () => {
                                if (isCur) return m.close();
                                try {
                                    await open(ws, it.id);
                                    m.close();
                                } catch (e) {
                                    err(e);
                                }
                            },
                        },
                        h('span', { class: 'pc-lay-name' }, it.name, isCur ? h('span', { class: 'pc-lay-badge' }, 'open') : ''),
                        h(
                            'span',
                            { class: 'pc-lay-meta' },
                            [it.symbols?.join(', '), it.grid && it.grid !== '1' ? `${it.grid} grid` : '', `saved ${ago(it.updated)}`].filter(Boolean).join(' · '),
                        ),
                    ),
                    h(
                        'button',
                        {
                            class: 'pc-btn pc-icon-btn',
                            title: 'Rename',
                            onclick: async () => {
                                const name = await askName('New name', it.name, 'Rename', it.id);
                                if (name) await rename(it.id, name).then(render, err);
                            },
                        },
                        '✎',
                    ),
                    h(
                        'button',
                        {
                            class: 'pc-btn pc-icon-btn',
                            title: 'Delete',
                            onclick: async () => {
                                if (await ask.confirm(`Delete the layout “${it.name}”? This can't be undone.`, 'Delete')) {
                                    await remove(it.id).then(render, err);
                                }
                            },
                        },
                        '🗑',
                    ),
                );
            }),
        );
        queueMicrotask(keepFocus);
        if (!items.length) {
            list.append(
                h(
                    'p',
                    { class: 'pc-lay-empty' },
                    'No saved layouts yet. “Save as new” keeps what you have on screen now — the grid, symbols, timeframes, indicators, Pine scripts and drawings — under a name, so you can switch between setups like “US Indices” and “Uranium”. The open layout then saves itself as you work.',
                ),
            );
        }
    };

    m.body.append(ask.el, list);
    m.footer.append(
        h(
            'button',
            {
                class: 'pc-btn',
                title: 'A new layout with one empty chart',
                onclick: async () => {
                    const name = await askName('Name of the new layout', '', 'Create');
                    if (!name) return;
                    try {
                        await createEmpty(ws, name);
                        m.close();
                    } catch (e) {
                        err(e);
                    }
                },
            },
            'New empty',
        ),
        h('span', { class: 'pc-spacer' }),
        h(
            'button',
            {
                class: 'pc-btn pc-btn-primary',
                title: 'Save what is on screen now as a new layout',
                onclick: async () => {
                    const name = await askName('Name of the layout', current() ? `${current()!.name} (copy)` : '', 'Save');
                    if (!name) return;
                    try {
                        await saveAs(ws, name);
                        render();
                    } catch (e) {
                        err(e);
                    }
                },
            },
            'Save as new…',
        ),
    );
    render();
}

// The topbar button shows the open layout's name.
function refreshButton(): void {
    registerWidgetAction({
        id: 'openticker.layouts',
        target: 'topbar',
        align: 'left',
        order: 1,
        label: current()?.name ?? 'Layouts',
        icon: 'pc-layouts',
        mobile: 'menu',
        run: () => void openDialog(),
    });
    getWorkspace()?.refreshActions(); // the topbar only re-reads contributed actions on request
}
refreshButton();

/**
 * The workspace is about to be replaced by a newer copy from another device (storage.ts).
 * That device may have switched layouts, so re-read which one is open, and hold this
 * device's autosave back until the copy has settled — otherwise it would be written into
 * the layout this device *thought* was open.
 */
export async function beforeRemoteWorkspace(settleMs = 3_000): Promise<void> {
    remoteAt = Date.now();
    remoteUntil = remoteAt + settleMs;
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    loaded = null;
    await load();
    remoteUntil = Date.now() + settleMs; // counted from when the copy is actually applied
    refreshButton();
}

/** Start autosaving the open layout (called once from main). */
export function trackLayouts(ws: VelaWorkspace): void {
    void load().then(refreshButton);
    ws.on('state:changed', () => scheduleSave(ws));
    // Leaving the page: write any pending change at once.
    window.addEventListener('pagehide', () => {
        const meta = current();
        if (saveTimer && meta) {
            clearTimeout(saveTimer);
            saveTimer = null;
            api.beaconState(docKey(meta.id), JSON.stringify(ws.getState()));
        }
    });
}
