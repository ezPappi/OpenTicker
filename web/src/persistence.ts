// What OpenTicker adds to the workspace's saved state, per chart:
//
// 1. 'openticker.scripts' — indicators added from the Pine editor. The workspace persists
//    its own built-in (native) and Indicators-dialog (manifest) indicators, but not these:
//    we store a reference (script id + inputs) and on restore re-add each one with the
//    script's latest saved source, the way TradingView shows the saved version everywhere.
//
// 2. 'openticker.layout' — which pane every indicator sits in, the pane order, heights and
//    collapsed state. The workspace saves its indicators only as a list and re-adds each
//    one at its default spot (oscillators each get a new pane at the bottom, in the order
//    natives → dialog indicators → editor scripts), so any pane you moved or merged would
//    otherwise come back somewhere else after a reload.

import { registerStatePersistence, registerWidgetAttachment, type CellStateContext } from '@luxalgo/vela/plugin';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { getWorkspace, library, scriptIdOf } from './scripts';

type Chart = CellStateContext['chart'];
type Handle = ReturnType<Chart['indicators']>[number];

// ── save scheduling ─────────────────────────────────────────────────────────────────
// The workspace saves on indicator adds/removals but not on pane moves; we ask for a save
// through the public WidgetContext.stateChanged() whenever the pane layout changes.

let requestSave: (() => void) | null = null;
registerWidgetAttachment({
    id: 'openticker.layout-save',
    mount: (ctx) => {
        requestSave = () => ctx.stateChanged();
        return () => {
            requestSave = null;
        };
    },
});

const hooked = new WeakSet<Chart>();
function hookChart(chart: Chart): void {
    if (hooked.has(chart)) return;
    hooked.add(chart);
    const changed = () => {
        if (!applying.has(chart)) requestSave?.();
    };
    chart.on('pane:changed', changed);
    chart.on('indicator:moved', changed);
}

/** Watch every chart of the workspace (called once from main). */
export function trackPaneLayout(ws: VelaWorkspace): void {
    const hookAll = () => {
        for (const cell of ws.cells()) hookChart(cell.chart);
    };
    hookAll();
    ws.on('cell:created', () => setTimeout(hookAll, 0));
    ws.on('layout:changed', () => setTimeout(hookAll, 0));
}

// ── 1. editor scripts ───────────────────────────────────────────────────────────────

interface ScriptEntry {
    id: string;
    scriptId: string;
    name: string;
    source: string; // fallback if the script was deleted
    inputs?: Record<string, unknown>;
    hidden?: boolean;
}

// Entries still being re-added (their source is being fetched). Until they are on the
// chart, a save must keep them — otherwise an early save would drop them for good.
const pendingScripts = new WeakMap<Chart, Map<string, ScriptEntry>>();

registerStatePersistence({
    key: 'openticker.scripts',
    scope: 'cell',
    serialize(ctx) {
        hookChart(ctx.chart);
        const out: ScriptEntry[] = [];
        const seen = new Set<string>();
        for (const h of ctx.chart.indicators()) {
            const sid = scriptIdOf(h.id);
            if (!sid || !h.source) continue;
            let inputs: Record<string, unknown> | undefined;
            try {
                inputs = h.inputValues();
            } catch {
                inputs = undefined;
            }
            seen.add(h.id);
            out.push({ id: h.id, scriptId: sid, name: h.title, source: h.source, inputs, hidden: !h.visible || undefined });
        }
        for (const e of pendingScripts.get(ctx.chart)?.values() ?? []) if (!seen.has(e.id)) out.push(e);
        return out.length ? out : undefined;
    },
    restore(payload, ctx) {
        hookChart(ctx.chart);
        if (!Array.isArray(payload)) return;
        const entries: ScriptEntry[] = [];
        for (const raw of payload) {
            if (!raw || typeof raw !== 'object') continue;
            const e = raw as Partial<ScriptEntry>;
            if (typeof e.id !== 'string' || typeof e.scriptId !== 'string' || typeof e.source !== 'string') continue;
            entries.push(e as ScriptEntry);
        }
        if (!entries.length) return;
        const pending = new Map(entries.map((e) => [e.id, e]));
        pendingScripts.set(ctx.chart, pending);
        // Fetch all sources in parallel, then add in the saved order.
        void Promise.all(entries.map((e) => library.fetch(e.scriptId).catch(() => null))).then((saved) => {
            entries.forEach((entry, i) => {
                pending.delete(entry.id);
                if (ctx.chart.indicators().some((h) => h.id === entry.id)) return;
                const src = saved[i];
                const inputs =
                    entry.inputs && typeof entry.inputs === 'object' ? (entry.inputs as Record<string, never>) : undefined;
                ctx.addIndicator({
                    name: src?.name ?? entry.name ?? 'Script',
                    script: src?.source ?? entry.source,
                    id: entry.id,
                    language: 'pine',
                    inputs,
                });
                if (entry.hidden) ctx.chart.indicators().find((x) => x.id === entry.id)?.setVisible(false);
            });
            pendingScripts.delete(ctx.chart);
        });
    },
});

// ── 2. pane layout ──────────────────────────────────────────────────────────────────

interface PaneEntry {
    kind: 'price' | 'study';
    keys: string[];
    h?: number; // height weight
    c?: true; // collapsed
}
interface Layout {
    v: 1;
    panes: PaneEntry[];
}

/**
 * A key per indicator that survives a reload. Editor scripts keep their id. Built-in and
 * Indicators-dialog indicators get new ids on every load, so they are keyed by type (or
 * library name) plus their occurrence number — the workspace re-adds them in the same
 * relative order.
 */
function keyed(chart: Chart, cellId: string): Map<string, Handle> {
    const names = new Map<string, string>();
    const cell = getWorkspace()?.cells().find((c) => c.id === cellId);
    for (const inst of cell?.instances ?? []) {
        const id = inst.handle?.id ?? inst.id;
        if (id && inst.entry?.name) names.set(id, inst.entry.name);
    }
    const out = new Map<string, Handle>();
    const count = new Map<string, number>();
    for (const h of chart.indicators()) {
        let base: string;
        if (scriptIdOf(h.id)) base = `id:${h.id}`;
        else if (h.nativeType) base = `n:${h.nativeType}`;
        else base = `m:${names.get(h.id) ?? h.title}`;
        const n = count.get(base) ?? 0;
        count.set(base, n + 1);
        out.set(scriptIdOf(h.id) ? base : `${base}#${n}`, h);
    }
    return out;
}

function snapshot(chart: Chart, cellId: string): Layout | undefined {
    const panes = chart.panes.list();
    if (!panes.length) return undefined;
    const keyOf = new Map<string, string>();
    for (const [k, h] of keyed(chart, cellId)) keyOf.set(h.id, k);
    const out: PaneEntry[] = [...panes]
        .sort((a, b) => a.order - b.order)
        .map((p) => {
            const e: PaneEntry = {
                kind: p.kind,
                keys: p.indicators.map((i) => keyOf.get(i.id)).filter((k): k is string => !!k),
            };
            if (typeof p.heightWeight === 'number' && p.heightWeight > 0) e.h = Math.round(p.heightWeight * 1000) / 1000;
            if (p.collapsed) e.c = true;
            return e;
        });
    return { v: 1, panes: out };
}

function parse(payload: unknown): Layout | null {
    if (!payload || typeof payload !== 'object') return null;
    const p = payload as Partial<Layout>;
    if (p.v !== 1 || !Array.isArray(p.panes)) return null;
    const panes: PaneEntry[] = [];
    for (const raw of p.panes) {
        if (!raw || typeof raw !== 'object') continue;
        const e = raw as Partial<PaneEntry>;
        if (e.kind !== 'price' && e.kind !== 'study') continue;
        const keys = Array.isArray(e.keys) ? e.keys.filter((k): k is string => typeof k === 'string') : [];
        panes.push({
            kind: e.kind,
            keys,
            h: typeof e.h === 'number' && e.h > 0 ? e.h : undefined,
            c: e.c === true ? true : undefined,
        });
    }
    return { v: 1, panes };
}

const sameLayout = (a: Layout | undefined, b: Layout): boolean =>
    !!a &&
    a.panes.length === b.panes.length &&
    a.panes.every((p, i) => p.kind === b.panes[i].kind && p.keys.join('|') === b.panes[i].keys.join('|'));

/** Put every known indicator back into its saved pane, in the saved pane order. */
function applyLayout(chart: Chart, cellId: string, layout: Layout): void {
    const handles = keyed(chart, cellId);
    const paneOf = (id: string) => chart.panes.list().find((p) => p.indicators.some((i) => i.id === id));
    // Only what exists now: indicators removed elsewhere just drop out.
    const target: Layout = {
        v: 1,
        panes: layout.panes
            .map((p) => ({ ...p, keys: p.keys.filter((k) => handles.has(k)) }))
            .filter((p) => p.kind === 'price' || p.keys.length > 0),
    };
    const current = snapshot(chart, cellId);
    const tail = current ? current.panes.length - target.panes.length : 0;
    // Compare against the current layout minus any unknown (newer) panes at the bottom.
    const currentKnown = current && tail >= 0 ? { v: 1 as const, panes: current.panes.slice(0, target.panes.length) } : current;
    if (!sameLayout(currentKnown, target)) {
        for (const pane of target.panes.filter((p) => p.kind === 'price')) {
            for (const k of pane.keys) {
                const h = handles.get(k)!;
                if (paneOf(h.id)?.kind !== 'price') h.moveTo('price');
            }
        }
        let prev = chart.panes.list().find((p) => p.kind === 'price')?.id;
        for (const pane of target.panes.filter((p) => p.kind === 'study')) {
            const hs = pane.keys.map((k) => handles.get(k)!);
            const first = hs[0];
            first.moveTo({ newPane: prev ? { after: prev } : true });
            const pid = paneOf(first.id)?.id;
            if (!pid) continue;
            for (const h of hs.slice(1)) h.moveTo({ pane: pid });
            prev = pid;
        }
    }
    // Heights and collapsed state, matched by position.
    const now = [...chart.panes.list()].sort((a, b) => a.order - b.order);
    target.panes.forEach((p, i) => {
        const live = now[i];
        if (!live) return;
        if (p.h && Math.abs((live.heightWeight ?? 0) - p.h) > 1e-3) chart.panes.setHeightWeight(live.id, p.h);
        if (!!p.c !== live.collapsed) chart.panes.collapse(live.id, !!p.c);
    });
}

// Layouts waiting for their indicators to arrive (dialog indicators and editor scripts
// are added asynchronously after the workspace restores). Until applied, a save keeps the
// saved layout instead of the half-restored default one.
const pendingLayout = new WeakMap<Chart, Layout>();
const applying = new WeakSet<Chart>();

registerStatePersistence({
    key: 'openticker.layout',
    scope: 'cell',
    serialize(ctx) {
        hookChart(ctx.chart);
        return pendingLayout.get(ctx.chart) ?? snapshot(ctx.chart, ctx.cellId);
    },
    restore(payload, ctx) {
        const chart = ctx.chart;
        hookChart(chart);
        const layout = parse(payload);
        if (!layout) return;
        const wanted = layout.panes.flatMap((p) => p.keys);
        if (!wanted.length) return;
        pendingLayout.set(chart, layout);

        const started = Date.now();
        let lastChange = started;
        let lastPlaced = -1;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const offs: Array<() => void> = [];
        const finish = () => {
            if (timer) clearTimeout(timer);
            offs.forEach((off) => off());
            if (pendingLayout.get(chart) !== layout) return; // superseded by a newer restore
            applying.add(chart);
            try {
                applyLayout(chart, ctx.cellId, layout);
            } catch (e) {
                console.warn('[openticker] pane layout restore failed', e);
            } finally {
                pendingLayout.delete(chart);
                // Let the moves' own events settle before saves resume.
                setTimeout(() => {
                    applying.delete(chart);
                    requestSave?.();
                }, 0);
            }
        };
        const check = () => {
            if (timer) clearTimeout(timer);
            // An indicator counts once it sits in a pane: a script is only placed after it
            // compiles (its overlay= decides where), and a move before that would be undone.
            const placed = new Set(chart.panes.list().flatMap((p) => p.indicators.map((i) => i.id)));
            const have = keyed(chart, ctx.cellId);
            const found = wanted.filter((k) => placed.has(have.get(k)?.id ?? '')).length;
            const now = Date.now();
            if (found !== lastPlaced) {
                lastPlaced = found;
                lastChange = now;
            }
            // All back → apply on the next tick. Otherwise keep waiting while indicators are
            // still arriving; something that never comes (a deleted script) stops the wait
            // after 3 s of no progress, and nothing waits longer than 20 s.
            if (found === wanted.length) timer = setTimeout(finish, 50);
            else if (now - lastChange > 3000 || now - started > 20000) finish();
            else timer = setTimeout(check, 250);
        };
        offs.push(chart.on('indicator:added', check));
        check();
    },
});
