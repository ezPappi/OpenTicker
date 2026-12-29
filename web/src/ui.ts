// Small DOM helpers shared by the panels.

export function h<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Partial<Record<string, string | boolean | number | EventListener>> = {},
    ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k.startsWith('on') && typeof v === 'function') {
            el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
        } else if (k === 'class') {
            el.className = String(v);
        } else if (v === true) {
            el.setAttribute(k, '');
        } else {
            el.setAttribute(k, String(v));
        }
    }
    for (const c of children) {
        if (c == null || c === false) continue;
        el.append(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
}

/** An inline question bar (instead of window.prompt / confirm, which block the page). */
export class AskBar {
    readonly el = h('div', { class: 'pc-askbar', hidden: true });
    private resolve: ((v: string | null) => void) | null = null;

    private finish(v: string | null): void {
        const r = this.resolve;
        this.resolve = null;
        this.el.hidden = true;
        this.el.replaceChildren();
        r?.(v);
    }

    prompt(label: string, value = '', okLabel = 'OK'): Promise<string | null> {
        this.finish(null);
        return new Promise((resolve) => {
            this.resolve = resolve;
            const input = h('input', { type: 'text', class: 'pc-input', value, spellcheck: 'false' });
            const ok = () => {
                const v = input.value.trim();
                if (v) this.finish(v);
            };
            input.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') ok();
                if (e.key === 'Escape') this.finish(null);
                e.stopPropagation();
            });
            this.el.replaceChildren(
                h('span', { class: 'pc-askbar-label' }, label),
                input,
                h('button', { class: 'pc-btn pc-btn-primary', onclick: ok }, okLabel),
                h('button', { class: 'pc-btn', onclick: () => this.finish(null) }, 'Cancel'),
            );
            this.el.hidden = false;
            input.focus();
            input.select();
        });
    }

    async confirm(label: string, okLabel = 'Yes'): Promise<boolean> {
        this.finish(null);
        const v = await new Promise<string | null>((resolve) => {
            this.resolve = resolve;
            this.el.replaceChildren(
                h('span', { class: 'pc-askbar-label' }, label),
                h('button', { class: 'pc-btn pc-btn-danger', onclick: () => this.finish('yes') }, okLabel),
                h('button', { class: 'pc-btn', onclick: () => this.finish(null) }, 'Cancel'),
            );
            this.el.hidden = false;
            this.el.scrollIntoView({ block: 'nearest' });
        });
        return v === 'yes';
    }
}

export const ICONS = {
    code: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 4.5l-3 15"/></svg>',
    list: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/></svg>',
};

/** A modal dialog over the whole app. Keys typed inside never reach the chart. */
export class Modal {
    readonly el: HTMLElement;
    readonly body: HTMLElement;
    readonly footer: HTMLElement;
    private readonly error = h('div', { class: 'pc-modal-error', hidden: true });
    private closed = false;
    onClose: (() => void) | null = null;

    constructor(title: string, opts: { width?: number; closable?: boolean } = {}) {
        const closable = opts.closable ?? true;
        this.body = h('div', { class: 'pc-modal-body' });
        this.footer = h('div', { class: 'pc-modal-footer' });
        const card = h(
            'div',
            { class: 'pc-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
            h(
                'div',
                { class: 'pc-modal-head' },
                h('span', {}, title),
                closable ? h('button', { class: 'pc-btn pc-icon-btn', title: 'Close', onclick: () => this.close() }, '✕') : null,
            ),
            this.error,
            this.body,
            this.footer,
        );
        if (opts.width) card.style.width = `${opts.width}px`;
        this.el = h('div', { class: 'pc-modal-backdrop' }, card);
        this.el.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape' && closable) this.close();
        });
        this.el.addEventListener('mousedown', (e) => {
            if (e.target === this.el && closable) this.close();
        });
        document.body.appendChild(this.el);
        requestAnimationFrame(() => (this.el.querySelector('input, select, textarea, button') as HTMLElement | null)?.focus());
    }

    showError(msg: string | null): void {
        this.error.textContent = msg ?? '';
        this.error.hidden = !msg;
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        this.el.remove();
        this.onClose?.();
    }
}

/** A labelled form row. */
export const field = (label: string, control: HTMLElement, hint?: string): HTMLElement =>
    h('label', { class: 'pc-field' }, h('span', { class: 'pc-field-label' }, label), control, hint ? h('span', { class: 'pc-field-hint' }, hint) : null);

export const ICON_SVG = {
    alarm: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M5 4.5 3 6.5M19 4.5l2 2"/></svg>',
    user: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 19.5c1.2-3.3 3.8-5 7-5s5.8 1.7 7 5"/></svg>',
};

/** A touch screen without a mouse (phones, tablets): no hover, no right-click. */
export const isTouch = (): boolean => typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;
