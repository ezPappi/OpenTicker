// The saved Pine script library and the bookkeeping that ties chart indicators back to
// the saved scripts they came from.

import type { IndicatorHandle, Vela } from '@luxalgo/vela';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { api, type SavedScript } from './api';

/** Indicator ids we mint for scripts added from the editor: `pine:<scriptId>:<nonce>`. */
export const ID_PREFIX = 'pine:';

export const scriptIdOf = (indicatorId: string): string | null =>
    indicatorId.startsWith(ID_PREFIX) ? indicatorId.slice(ID_PREFIX.length).split(':')[0] || null : null;

export const newIndicatorId = (scriptId: string): string =>
    `${ID_PREFIX}${scriptId}:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

let workspace: VelaWorkspace | null = null;
export const setWorkspace = (ws: VelaWorkspace): void => {
    workspace = ws;
};
export const getWorkspace = (): VelaWorkspace | null => workspace;

type Listener = (list: SavedScript[]) => void;

class ScriptLibrary {
    private list: SavedScript[] = [];
    private loaded: Promise<SavedScript[]> | null = null;
    private listeners = new Set<Listener>();

    all(): SavedScript[] {
        return this.list;
    }

    load(force = false): Promise<SavedScript[]> {
        if (!this.loaded || force) {
            this.loaded = api.scripts().then((l) => {
                this.list = l;
                this.emit();
                return l;
            });
        }
        return this.loaded;
    }

    get(id: string): SavedScript | undefined {
        return this.list.find((s) => s.id === id);
    }

    async fetch(id: string): Promise<SavedScript | null> {
        try {
            const s = await api.script(id);
            this.upsert(s);
            return s;
        } catch {
            return null;
        }
    }

    upsert(s: SavedScript): void {
        const i = this.list.findIndex((x) => x.id === s.id);
        if (i >= 0) this.list[i] = s;
        else this.list.push(s);
        this.list.sort((a, b) => a.name.localeCompare(b.name));
        this.emit();
    }

    remove(id: string): void {
        this.list = this.list.filter((s) => s.id !== id);
        this.emit();
    }

    subscribe(fn: Listener): () => void {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    private emit(): void {
        for (const fn of this.listeners) fn(this.list);
    }
}

export const library = new ScriptLibrary();

/** Every live chart of the workspace (all cells, not only the active one). */
export function allCharts(): Vela[] {
    const ws = workspace;
    if (!ws) return [];
    return ws.cells().map((c) => c.chart);
}

/** The indicators on `chart` that run the saved script `scriptId` (or, for picker-added
 *  instances, run exactly `previousSource`). */
export function instancesOf(chart: Vela, scriptId: string, previousSource?: string): IndicatorHandle[] {
    return chart.indicators().filter((h) => {
        if (h.nativeType) return false;
        if (scriptIdOf(h.id) === scriptId) return true;
        return previousSource != null && h.source === previousSource;
    });
}

/** Push a saved script's new source to every chart that runs it. */
export async function updateEverywhere(script: SavedScript, previousSource?: string): Promise<{ updated: number; error: Error | null }> {
    let updated = 0;
    let error: Error | null = null;
    for (const chart of allCharts()) {
        for (const h of instancesOf(chart, script.id, previousSource)) {
            const res = await h.updateCode(script.source);
            if (res.ok) updated++;
            else error = res.error ?? new Error('update failed');
        }
    }
    return { updated, error };
}

/** The title in a script's indicator()/strategy()/library() declaration. */
export const declaredTitle = (src: string): string | null => {
    const m = src.match(/\b(?:indicator|strategy|library)\s*\(\s*(?:title\s*=\s*)?["']([^"'\n]+)["']/);
    return m ? m[1].trim() : null;
};
