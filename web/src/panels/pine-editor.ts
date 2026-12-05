// The Pine Editor: a resizable strip under the charts (like TradingView's), with a
// CodeMirror editor, the saved-script library, and Save / Add to chart.

import { EditorView, keymap } from '@codemirror/view';
import { EditorState, Prec } from '@codemirror/state';
import { basicSetup } from 'codemirror';
import { indentWithTab } from '@codemirror/commands';
import { oneDark } from '@codemirror/theme-one-dark';
import {
    registerIcon,
    registerLegendAction,
    registerWidgetAction,
    registerWidgetAttachment,
    type WidgetContext,
} from '@luxalgo/vela/plugin';
import { api, errorText, type SavedScript } from '../api';
import { pineCompletions, pineLanguage } from '../pine-language';
import { declaredTitle, instancesOf, library, newIndicatorId, scriptIdOf, updateEverywhere } from '../scripts';
import { lsKey } from '../session';
import { AskBar, h, ICONS } from '../ui';

const TOGGLE_ID = 'openticker.pine-editor.toggle';
const LS_OPEN = 'editor.open';
const LS_HEIGHT = 'editor.height';
const LS_DRAFT = 'editor.draft';

const TEMPLATE = `//@version=6
indicator("My script", overlay=true)

len = input.int(20, "Length", minval=1)
plot(ta.sma(close, len), "SMA", color=color.orange, linewidth=2)
`;


registerIcon('pc-code', ICONS.code);

interface Current {
    id: string | null;
    name: string;
    saved: string; // last saved source ('' for an unsaved script)
    mine: boolean; // false: someone else's shared script (read-only, Save makes a copy)
    shared: boolean;
}

const fromSaved = (s: SavedScript): Current => ({ id: s.id, name: s.name, saved: s.source, mine: s.mine, shared: s.shared });
const unsaved = (name = 'Untitled script'): Current => ({ id: null, name, saved: '', mine: true, shared: false });

class PineEditor {
    readonly root: HTMLElement;
    private view: EditorView;
    private cur: Current = unsaved();
    private sharedBox = h('input', { type: 'checkbox' });
    private sharedLabel = h('label', { class: 'pc-check', title: 'Let other users see and use this script (read-only)' }, this.sharedBox, ' Shared');
    private select = h('select', { class: 'pc-select', title: 'Saved scripts' });
    private nameEl = h('span', { class: 'pc-editor-name' });
    private primary = h('button', { class: 'pc-btn pc-btn-primary', title: 'Save and add to the active chart (Ctrl+Enter)' }, 'Add to chart');
    private consoleEl = h('div', { class: 'pc-console' });
    private ask = new AskBar();
    private dock: (() => void) & { cover(on: boolean): void };
    private covered = false;
    private open = false;

    constructor(private ctx: WidgetContext) {
        const grip = h('div', { class: 'pc-grip', title: 'Drag to resize' });
        const maxBtn = h('button', { class: 'pc-btn pc-icon-btn', title: 'Maximize' }, '⤢');
        const closeBtn = h('button', { class: 'pc-btn pc-icon-btn', title: 'Close' }, '✕');

        this.root = h(
            'div',
            { class: 'pc-editor', hidden: true },
            grip,
            h(
                'div',
                { class: 'pc-toolbar' },
                h('span', { class: 'pc-editor-title' }, 'Pine Editor'),
                this.select,
                this.nameEl,
                this.sharedLabel,
                h('button', { class: 'pc-btn', onclick: () => void this.newScript() }, 'New'),
                h('button', { class: 'pc-btn', title: 'Ctrl+S', onclick: () => void this.save() }, 'Save'),
                h('button', { class: 'pc-btn', onclick: () => void this.saveAs() }, 'Save as…'),
                h('button', { class: 'pc-btn', onclick: () => void this.rename() }, 'Rename'),
                h('button', { class: 'pc-btn', onclick: () => void this.remove() }, 'Delete'),
                h('span', { class: 'pc-spacer' }),
                this.primary,
                maxBtn,
                closeBtn,
            ),
            this.ask.el,
            h('div', { class: 'pc-cm' }),
            this.consoleEl,
        );

        this.view = new EditorView({
            parent: this.root.querySelector('.pc-cm') as HTMLElement,
            state: this.makeState(TEMPLATE),
        });

        this.primary.addEventListener('click', () => void this.addToChart());
        this.primary.addEventListener('mouseenter', () => this.refreshPrimary());
        closeBtn.addEventListener('click', () => this.setOpen(false));
        maxBtn.addEventListener('click', () => {
            this.covered = !this.covered;
            this.dock.cover(this.covered);
            maxBtn.textContent = this.covered ? '⤡' : '⤢';
            maxBtn.title = this.covered ? 'Restore' : 'Maximize';
        });
        this.select.addEventListener('change', () => void this.loadById(this.select.value));
        this.sharedBox.addEventListener('change', () => void this.setShared(this.sharedBox.checked));
        this.root.addEventListener('keydown', (e) => e.stopPropagation()); // keep chart shortcuts out of the editor

        const height = Number(localStorage.getItem(lsKey(LS_HEIGHT))) || 340;
        this.root.style.height = `${Math.max(160, height)}px`;
        this.wireResize(grip);

        this.dock = ctx.dockStrip(this.root, { position: 'above-bottombar' });
        library.subscribe(() => this.renderSelect());
        void library.load().then(() => this.restoreDraft());

        const off = ctx.fullscreen.onDidChange((on) => {
            this.root.style.display = on ? 'none' : '';
        });
        this.dispose = () => {
            off();
            this.saveDraft();
            this.view.destroy();
            this.dock();
        };
        window.addEventListener('beforeunload', () => this.saveDraft());
        this.setOpen(localStorage.getItem(lsKey(LS_OPEN)) === '1');
    }

    dispose: () => void;

    // ---------------------------------------------------------------- editor state

    private makeState(doc: string): EditorState {
        return EditorState.create({
            doc,
            extensions: [
                basicSetup,
                keymap.of([indentWithTab]),
                Prec.highest(
                    keymap.of([
                        { key: 'Mod-s', preventDefault: true, run: () => (void this.save(), true) },
                        { key: 'Mod-Enter', preventDefault: true, run: () => (void this.addToChart(), true) },
                    ]),
                ),
                pineLanguage,
                pineCompletions,
                oneDark,
                EditorState.tabSize.of(4),
                EditorView.updateListener.of((u) => {
                    if (u.docChanged) this.renderName();
                }),
            ],
        });
    }

    private get source(): string {
        return this.view.state.doc.toString();
    }

    private get dirty(): boolean {
        return this.cur.id === null || (this.cur.mine && this.source !== this.cur.saved);
    }

    private load(cur: Current, source: string): void {
        this.cur = cur;
        this.view.setState(this.makeState(source));
        this.renderSelect();
        this.renderName();
        this.refreshPrimary();
    }

    private renderSelect(): void {
        const list = library.all();
        const nodes: HTMLElement[] = [];
        if (this.cur.id === null) nodes.push(h('option', { value: '' }, `${this.cur.name} (unsaved)`));
        const mine = list.filter((s) => s.mine);
        const others = list.filter((s) => !s.mine);
        if (mine.length) nodes.push(h('optgroup', { label: 'My scripts' }, ...mine.map((s) => h('option', { value: s.id }, s.name + (s.shared ? ' (shared)' : '')))));
        if (others.length) nodes.push(h('optgroup', { label: 'Shared with me' }, ...others.map((s) => h('option', { value: s.id }, `${s.name} — ${s.owner}`))));
        this.select.replaceChildren(...nodes);
        this.select.value = this.cur.id ?? '';
        this.sharedLabel.hidden = !(this.cur.id && this.cur.mine);
        this.sharedBox.checked = this.cur.shared;
    }

    private renderName(): void {
        if (this.cur.id && !this.cur.mine) {
            this.nameEl.textContent = this.source !== this.cur.saved ? '● edited copy — Save as to keep it' : 'read-only';
            return;
        }
        this.nameEl.textContent = this.dirty ? '● unsaved changes' : '';
    }

    private async setShared(shared: boolean): Promise<void> {
        if (!this.cur.id || !this.cur.mine) return;
        try {
            const s = await api.updateScript(this.cur.id, this.cur.name, this.cur.saved, shared);
            library.upsert(s);
            this.cur.shared = s.shared;
            this.renderSelect();
            this.log(shared ? `"${s.name}" is now shared with the other users` : `"${s.name}" is private again`, 'ok');
        } catch (e) {
            this.sharedBox.checked = !shared;
            this.log(`Could not change sharing: ${errorText(e)}`, 'error');
        }
    }

    private refreshPrimary(): void {
        const onChart = this.cur.id ? instancesOf(this.ctx.chart, this.cur.id, this.cur.saved || undefined).length > 0 : false;
        this.primary.textContent = onChart ? 'Update on chart' : 'Add to chart';
    }

    private log(msg: string, kind: 'info' | 'error' | 'ok' = 'info'): void {
        const time = new Date().toLocaleTimeString();
        const line = h('div', { class: `pc-log pc-log-${kind}` }, h('span', { class: 'pc-log-time' }, time), ' ', msg);
        const m = kind === 'error' ? (msg.match(/line\s*:?\s*(\d+)/i) ?? msg.match(/\bat (\d+):\d+/)) : null;
        if (m) {
            const ln = Number(m[1]);
            line.append(' ', h('a', { href: '#', onclick: (e: Event) => (e.preventDefault(), this.gotoLine(ln)) }, `Go to line ${ln}`));
        }
        this.consoleEl.append(line);
        while (this.consoleEl.childElementCount > 200) this.consoleEl.firstElementChild?.remove();
        this.consoleEl.scrollTop = this.consoleEl.scrollHeight;
    }

    private gotoLine(n: number): void {
        const doc = this.view.state.doc;
        if (n < 1 || n > doc.lines) return;
        const line = doc.line(n);
        this.view.dispatch({ selection: { anchor: line.from, head: line.to }, scrollIntoView: true });
        this.view.focus();
    }

    // ---------------------------------------------------------------- drafts

    private saveDraft(): void {
        try {
            localStorage.setItem(lsKey(LS_DRAFT), JSON.stringify({ id: this.cur.id, name: this.cur.name, source: this.source }));
        } catch {
            /* storage full or disabled */
        }
    }

    private restoreDraft(): void {
        try {
            const d = JSON.parse(localStorage.getItem(lsKey(LS_DRAFT)) || 'null') as { id: string | null; name: string; source: string } | null;
            if (d && typeof d.source === 'string') {
                const saved = d.id ? library.get(d.id) : undefined;
                if (saved) return this.load(fromSaved(saved), d.source);
                return this.load(unsaved(d.name || 'Untitled script'), d.source);
            }
        } catch {
            /* ignore a corrupt draft */
        }
        const first = library.all()[0];
        if (first) this.load(fromSaved(first), first.source);
        else this.load(unsaved(), TEMPLATE);
    }

    // ---------------------------------------------------------------- actions

    async loadById(id: string): Promise<void> {
        if (!id || id === this.cur.id) return;
        if (this.dirty && !(await this.ask.confirm('Discard unsaved changes?', 'Discard'))) {
            this.renderSelect();
            return;
        }
        const s = library.get(id) ?? (await library.fetch(id));
        if (s) this.load(fromSaved(s), s.source);
    }

    /** Open the code behind a chart indicator (the legend's "</>" button). */
    async openIndicator(ind: { id: string; title: string; source?: string }): Promise<void> {
        this.setOpen(true);
        const sid = scriptIdOf(ind.id);
        await library.load();
        const saved = (sid && (library.get(sid) ?? (await library.fetch(sid)))) || library.all().find((s) => s.source === ind.source);
        if (saved && saved.id === this.cur.id) return;
        if (this.dirty && !(await this.ask.confirm('Discard unsaved changes?', 'Discard'))) return;
        if (saved) this.load(fromSaved(saved), saved.source);
        else if (ind.source) this.load(unsaved(ind.title || 'Untitled script'), ind.source);
    }

    async newScript(): Promise<void> {
        if (this.dirty && !(await this.ask.confirm('Discard unsaved changes?', 'Discard'))) return;
        this.load(unsaved(), TEMPLATE);
        this.view.focus();
    }

    /** Save; resolves to the saved script, or null if cancelled or failed. */
    async save(): Promise<SavedScript | null> {
        const source = this.source;
        try {
            if (this.cur.id !== null && !this.cur.mine) {
                if (source === this.cur.saved) return library.get(this.cur.id) ?? null; // using it as is
                this.log(`"${this.cur.name}" belongs to ${library.get(this.cur.id)?.owner ?? 'another user'}: saving your own copy.`);
                const name = await this.ask.prompt('Save your copy as', `${this.cur.name} (my copy)`, 'Save');
                if (!name) return null;
                const s = await api.createScript(name, source);
                library.upsert(s);
                this.load(fromSaved(s), source);
                this.log(`Saved "${s.name}"`, 'ok');
                return s;
            }
            if (this.cur.id === null) {
                const name = await this.ask.prompt('Script name', declaredTitle(source) ?? this.cur.name, 'Save');
                if (!name) return null;
                const s = await api.createScript(name, source);
                library.upsert(s);
                this.load(fromSaved(s), source);
                this.log(`Saved "${s.name}"`, 'ok');
                return s;
            }
            if (!this.dirty) return library.get(this.cur.id) ?? null;
            const previous = this.cur.saved;
            const s = await api.updateScript(this.cur.id, this.cur.name, source, this.cur.shared);
            library.upsert(s);
            this.cur = fromSaved(s);
            this.renderName();
            const { updated, error } = await updateEverywhere(s, previous);
            if (error) this.log(`Saved, but the chart kept the previous version: ${error.message}`, 'error');
            else this.log(`Saved "${s.name}"${updated ? `, updated ${updated} indicator${updated > 1 ? 's' : ''} on the charts` : ''}`, 'ok');
            this.ctx.stateChanged();
            return s;
        } catch (e) {
            this.log(`Could not save: ${errorText(e)}`, 'error');
            return null;
        }
    }

    async saveAs(): Promise<void> {
        const name = await this.ask.prompt('Save as', `${this.cur.name} copy`, 'Save');
        if (!name) return;
        try {
            const s = await api.createScript(name, this.source);
            library.upsert(s);
            this.load(fromSaved(s), s.source);
            this.log(`Saved as "${s.name}"`, 'ok');
        } catch (e) {
            this.log(`Could not save: ${errorText(e)}`, 'error');
        }
    }

    async rename(): Promise<void> {
        if (this.cur.id === null) {
            const name = await this.ask.prompt('Name', this.cur.name, 'Rename');
            if (name) {
                this.cur.name = name;
                this.renderSelect();
            }
            return;
        }
        if (!this.cur.mine) return this.log('Only the owner can rename this script. Save as makes your own copy.', 'error');
        const name = await this.ask.prompt('New name', this.cur.name, 'Rename');
        if (!name) return;
        try {
            const s = await api.updateScript(this.cur.id, name, this.cur.saved, this.cur.shared);
            library.upsert(s);
            this.cur.name = s.name;
            this.renderSelect();
            this.log(`Renamed to "${s.name}"`, 'ok');
        } catch (e) {
            this.log(`Could not rename: ${errorText(e)}`, 'error');
        }
    }

    async remove(): Promise<void> {
        if (this.cur.id === null) return this.newScript();
        if (!this.cur.mine) return this.log('Only the owner can delete this script.', 'error');
        if (!(await this.ask.confirm(`Delete "${this.cur.name}" from your saved scripts?`, 'Delete'))) return;
        try {
            await api.deleteScript(this.cur.id);
            library.remove(this.cur.id);
            this.log(`Deleted "${this.cur.name}". Charts that use it keep their copy.`, 'ok');
            this.cur = unsaved(this.cur.name);
            this.renderSelect();
            this.renderName();
        } catch (e) {
            this.log(`Could not delete: ${errorText(e)}`, 'error');
        }
    }

    async addToChart(): Promise<void> {
        const s = await this.save();
        if (!s) return;
        const chart = this.ctx.chart;
        if (instancesOf(chart, s.id).length > 0) {
            this.refreshPrimary();
            return; // save() already pushed the new code to every chart running it
        }
        this.log(`Adding "${s.name}" to ${this.ctx.symbol}…`);
        const res = await chart.runIndicator(s.source, { id: newIndicatorId(s.id), language: 'pine' });
        if (res.ok) {
            this.log(`Added "${s.name}" to the chart`, 'ok');
            this.ctx.stateChanged();
        } else {
            this.log(`Error: ${res.error?.message ?? 'the script failed to run'}`, 'error');
        }
        this.refreshPrimary();
    }

    // ---------------------------------------------------------------- layout

    get isOpen(): boolean {
        return this.open;
    }

    setOpen(open: boolean): void {
        this.open = open;
        this.root.hidden = !open;
        if (!open && this.covered) {
            this.covered = false;
            this.dock.cover(false);
        }
        localStorage.setItem(lsKey(LS_OPEN), open ? '1' : '0');
        if (open) {
            this.refreshPrimary();
            requestAnimationFrame(() => this.view.requestMeasure());
        }
        this.ctx.sidebar.refresh();
        for (const b of this.ctx.host.querySelectorAll(`[data-action-id="${TOGGLE_ID}"]`)) b.classList.toggle('pc-on', open);
        window.dispatchEvent(new Event('resize'));
    }

    private wireResize(grip: HTMLElement): void {
        grip.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            grip.setPointerCapture(e.pointerId);
            const startY = e.clientY;
            const startH = this.root.getBoundingClientRect().height;
            const move = (ev: PointerEvent) => {
                const hgt = Math.max(140, Math.min(window.innerHeight - 160, startH + (startY - ev.clientY)));
                this.root.style.height = `${hgt}px`;
            };
            const up = () => {
                grip.removeEventListener('pointermove', move);
                grip.removeEventListener('pointerup', up);
                localStorage.setItem(lsKey(LS_HEIGHT), String(Math.round(this.root.getBoundingClientRect().height)));
                window.dispatchEvent(new Event('resize'));
            };
            grip.addEventListener('pointermove', move);
            grip.addEventListener('pointerup', up);
        });
    }
}

const editors = new WeakMap<HTMLElement, PineEditor>();

registerWidgetAttachment({
    id: 'openticker.pine-editor',
    mount: (ctx) => {
        const ed = new PineEditor(ctx);
        editors.set(ctx.host, ed);
        return () => {
            editors.delete(ctx.host);
            ed.dispose();
        };
    },
});

registerWidgetAction({
    id: TOGGLE_ID,
    target: 'topbar',
    align: 'left',
    order: 5,
    label: 'Pine Editor',
    icon: 'pc-code',
    mobile: 'menu',
    run: (ctx) => {
        const ed = editors.get(ctx.host);
        ed?.setOpen(!ed.isOpen);
    },
});

registerLegendAction({
    id: 'openticker.open-source',
    icon: 'pc-code',
    tooltip: 'Open in Pine Editor',
    when: (ind) => ind.language === 'pine' && !!ind.source,
    run: (ctx, ind) => void editors.get(ctx.host)?.openIndicator(ind),
});
