// Alerts: the create/edit dialog (price levels, or a Pine indicator's alertcondition() /
// alert() calls), the Alerts side panel with the alert list and the log, and the poller
// that shows new alert events as toasts and desktop notifications.

import type { IndicatorHandle } from '@luxalgo/vela';
import { registerIcon, registerSidePanel, registerWidgetAction, registerWidgetAttachment, type WidgetContext } from '@luxalgo/vela/plugin';
import { api, errorText, type Alert, type AlertEvent, type AlertSpec, type Frequency, type PriceCondition } from '../api';
import { getMe } from '../session';
import { declaredTitle } from '../scripts';
import { field, h, ICON_SVG, isTouch, Modal } from '../ui';
import { chartSymbol, tickerOf } from './watchlist';

export const ALERTS_PANEL_ID = 'openticker.alerts';
registerIcon('pc-alarm', ICON_SVG.alarm);

const CONDITIONS: Array<[PriceCondition, string]> = [
    ['crossing', 'Crossing'],
    ['crossing_up', 'Crossing up'],
    ['crossing_down', 'Crossing down'],
    ['greater_than', 'Greater than'],
    ['less_than', 'Less than'],
];
const condText = (c: string | null | undefined): string => (CONDITIONS.find(([k]) => k === c)?.[1] ?? c ?? '').toLowerCase();

export function describe(a: AlertSpec): string {
    if (a.kind === 'price') return `${a.symbol} ${condText(a.condition)} ${a.value}`;
    const cond = a.pineCondition === 'alert' ? 'any alert() call' : (a.pineCondition ?? '').slice(3);
    return `${a.symbol} · ${a.timeframe} · ${a.scriptName ?? 'script'}: ${cond}`;
}

// ------------------------------------------------------------------ model + poller

type Listener = () => void;

class AlertsModel {
    alerts: Alert[] = [];
    events: AlertEvent[] = [];
    unseen = 0;
    private lastId = 0;
    private primed = false;
    private listeners = new Set<Listener>();
    emailEnabled = false;

    subscribe(fn: Listener): () => void {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }
    emit(): void {
        for (const fn of this.listeners) fn();
    }

    async loadAlerts(): Promise<void> {
        try {
            this.alerts = await api.alerts();
            this.emit();
        } catch {
            /* keep what we have */
        }
    }

    /** Fetch new events; returns the ones that arrived since the last poll. */
    async poll(): Promise<AlertEvent[]> {
        const res = await api.events(this.primed ? this.lastId : 0);
        this.unseen = res.unseen;
        const fresh = this.primed ? res.events : [];
        if (!this.primed) this.events = res.events;
        else if (fresh.length) this.events = [...fresh, ...this.events].slice(0, 300);
        if (res.events.length) this.lastId = Math.max(this.lastId, ...res.events.map((e) => e.id));
        this.primed = true;
        if (fresh.length) await this.loadAlerts();
        this.emit();
        return fresh;
    }

    async markSeen(): Promise<void> {
        if (!this.unseen) return;
        this.unseen = 0;
        this.emit();
        await api.eventsSeen().catch(() => undefined);
    }
}

export const model = new AlertsModel();

function notifyDesktop(ev: AlertEvent): void {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    try {
        new Notification(`${ev.name}`, { body: ev.message, tag: `openticker-${ev.id}`, icon: '/favicon.svg' });
    } catch {
        /* some browsers only allow notifications from a service worker */
    }
}

registerWidgetAttachment({
    id: 'openticker.alerts-poller',
    mount: (ctx) => {
        // Our server-side alerts replace the chart's browser-only alert bell.
        ctx.topbar.setVisible('alerts', false);
        void api
            .config()
            .then((c) => (model.emailEnabled = c.email))
            .catch(() => undefined);
        void model.loadAlerts();
        const badge = () => ctx.sidebar.setBadge(ALERTS_PANEL_ID, model.unseen || null);
        const off = model.subscribe(badge);
        const tick = async () => {
            try {
                const fresh = await model.poll();
                for (const ev of fresh.slice(0, 3)) {
                    ctx.toast(`🔔 ${ev.name}: ${ev.message}`, ev.message.startsWith('Alert stopped') ? 'error' : 'info');
                    notifyDesktop(ev);
                }
                if (fresh.length > 3) ctx.toast(`${fresh.length - 3} more alerts — see the Alerts panel`, 'info');
            } catch {
                /* offline for a moment */
            }
        };
        void tick();
        const timer = setInterval(() => void tick(), 15_000);
        return () => {
            clearInterval(timer);
            off();
        };
    },
});

// ------------------------------------------------------------------ Pine helpers

/** Top-level argument texts of every `name(...)` call in a Pine source. */
function callArgs(src: string, name: string): string[][] {
    const out: string[][] = [];
    const re = new RegExp(`\\b${name}\\s*\\(`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
        let i = m.index + m[0].length;
        let depth = 0;
        let quote: string | null = null;
        let cur = '';
        const args: string[] = [];
        for (; i < src.length; i++) {
            const c = src[i];
            if (quote) {
                cur += c;
                if (c === '\\') cur += src[++i] ?? '';
                else if (c === quote) quote = null;
                continue;
            }
            if (c === '"' || c === "'") quote = c;
            if (c === '(' || c === '[') depth++;
            if (c === ')' || c === ']') {
                if (depth === 0) break;
                depth--;
            }
            if (c === ',' && depth === 0) {
                args.push(cur.trim());
                cur = '';
                continue;
            }
            cur += c;
        }
        args.push(cur.trim());
        out.push(args);
    }
    return out;
}

const unquote = (s: string): string | null => {
    const m = /^(["'])(.*)\1$/s.exec(s.trim());
    return m ? m[2] : null;
};

export function alertConditionTitles(src: string): string[] {
    const titles: string[] = [];
    for (const args of callArgs(src.replace(/\/\/.*$/gm, ''), 'alertcondition')) {
        const named = args.find((a) => /^title\s*=/.test(a));
        const t = unquote(named ? named.replace(/^title\s*=\s*/, '') : (args[1] ?? ''));
        if (t && !titles.includes(t)) titles.push(t);
    }
    return titles;
}

const usesAlertCalls = (src: string): boolean => /(^|[^.\w])alert\s*\(/m.test(src.replace(/\/\/.*$/gm, ''));

function titleKeyedInputs(hnd: IndicatorHandle): Record<string, unknown> {
    const values = hnd.inputValues();
    const out: Record<string, unknown> = {};
    for (const inp of hnd.inputs) {
        if (inp.key in values) out[inp.title || inp.key] = values[inp.key];
    }
    return out;
}

// ------------------------------------------------------------------ dialog

interface DialogOpts {
    existing?: Alert;
    price?: number | null;
}

export async function openAlertDialog(ctx: WidgetContext, opts: DialogOpts = {}): Promise<void> {
    const ex = opts.existing;
    const me = getMe();
    const m = new Modal(ex ? 'Edit alert' : 'Create alert', { width: 560 });

    const scripts = ctx.chart
        .indicators()
        .filter((x) => !x.nativeType && x.language === 'pine' && !!x.source)
        .map((x) => ({ handle: x, id: x.id, source: x.source!, title: declaredTitle(x.source!) ?? x.title }));

    // --- condition source
    const symbol = h('input', { class: 'pc-input', value: ex?.symbol ?? tickerOf(ctx.symbol || ''), spellcheck: 'false' });
    const sourceSel = h('select', { class: 'pc-select' });
    sourceSel.append(h('option', { value: 'price' }, 'Price'));
    if (ex?.kind === 'pine') sourceSel.append(h('option', { value: 'existing' }, `${ex.scriptName ?? 'Script'} (as saved with this alert)`));
    for (const s of scripts) {
        const n = alertConditionTitles(s.source).length + (usesAlertCalls(s.source) ? 1 : 0);
        sourceSel.append(h('option', { value: s.id }, `${s.title}${n ? '' : ' — no alert conditions'}`));
    }
    sourceSel.value = ex?.kind === 'pine' ? 'existing' : 'price';

    // --- price controls
    const cond = h('select', { class: 'pc-select' }, ...CONDITIONS.map(([k, label]) => h('option', { value: k }, label)));
    cond.value = ex?.condition ?? 'crossing';
    const value = h('input', { class: 'pc-input', type: 'number', step: 'any', value: ex?.value != null ? String(ex.value) : '' });
    if (!ex && opts.price != null) value.value = String(Number(opts.price.toPrecision(7)));
    if (!ex && opts.price == null) {
        void api
            .quotes([symbol.value])
            .then((q) => {
                if (!value.value && q[0]?.last != null) value.value = String(Number(q[0].last.toPrecision(7)));
                updateName();
            })
            .catch(() => undefined);
    }
    const priceBox = h('div', { class: 'pc-grid2' }, field('Condition', cond), field('Value', value));

    // --- pine controls
    const pineCond = h('select', { class: 'pc-select' });
    const timeframe = h('input', { class: 'pc-input', value: ex?.timeframe ?? ctx.timeframe ?? 'D', spellcheck: 'false' });
    const pineHint = h('div', { class: 'pc-field-hint' });
    const pineBox = h('div', {}, h('div', { class: 'pc-grid2' }, field('Alert on', pineCond), field('Timeframe', timeframe, '1, 5, 60, 240, D, W …')), pineHint);

    const freq = h('select', { class: 'pc-select' });
    const name = h('input', { class: 'pc-input', value: ex?.name ?? '' });
    let nameTouched = !!ex;
    name.addEventListener('input', () => (nameTouched = true));
    const message = h('textarea', { class: 'pc-input pc-textarea', rows: 3, spellcheck: 'false' });
    message.value = ex?.message ?? '';

    const expiresSel = h(
        'select',
        { class: 'pc-select' },
        h('option', { value: '' }, 'Never'),
        h('option', { value: '1' }, 'In 1 day'),
        h('option', { value: '7' }, 'In 1 week'),
        h('option', { value: '30' }, 'In 1 month'),
        h('option', { value: '90' }, 'In 3 months'),
        h('option', { value: 'keep' }, 'Keep current'),
    );
    expiresSel.value = ex?.expires ? 'keep' : '';
    if (!ex?.expires) expiresSel.querySelector('option[value="keep"]')?.remove();

    // --- notifications
    const emailBox = h('input', { type: 'checkbox', checked: ex?.notifyEmail ?? false });
    const emailOk = model.emailEnabled && !!me.email;
    if (!emailOk) (emailBox as HTMLInputElement).disabled = true;
    const hookBox = h('input', { type: 'checkbox', checked: ex?.notifyWebhook ?? false });
    const hookUrl = h('input', { class: 'pc-input', value: ex?.webhookUrl ?? '', placeholder: 'https://homeassistant.local:8123/api/webhook/…', spellcheck: 'false' });
    const hookTest = h('button', { class: 'pc-btn', type: 'button' }, 'Test');
    const hookMsg = h('span', { class: 'pc-field-hint' });
    hookTest.addEventListener('click', async () => {
        hookMsg.textContent = 'Sending…';
        try {
            const r = await api.testNotification('webhook', hookUrl.value);
            hookMsg.textContent = `Delivered (${r.detail ?? 'ok'})`;
        } catch (e) {
            hookMsg.textContent = errorText(e);
        }
    });
    const syncHook = () => {
        hookUrl.disabled = !hookBox.checked;
        hookTest.disabled = !hookBox.checked;
    };
    hookBox.addEventListener('change', syncHook);
    syncHook();

    const selectedScript = (): { title: string; source: string; inputs: Record<string, unknown> } | null => {
        if (sourceSel.value === 'existing' && ex?.source) return { title: ex.scriptName ?? 'Script', source: ex.source, inputs: ex.inputs ?? {} };
        const s = scripts.find((x) => x.id === sourceSel.value);
        return s ? { title: s.title, source: s.source, inputs: titleKeyedInputs(s.handle) } : null;
    };

    const setFreqOptions = (opts2: Array<[Frequency, string]>, want?: Frequency) => {
        const prev = want ?? (freq.value as Frequency);
        freq.replaceChildren(...opts2.map(([k, l]) => h('option', { value: k }, l)));
        freq.value = opts2.some(([k]) => k === prev) ? prev : opts2[0][0];
    };

    const updateName = () => {
        if (nameTouched) return;
        if (sourceSel.value === 'price') name.value = `${symbol.value} ${condText(cond.value)} ${value.value}`;
        else {
            const s = selectedScript();
            const c = pineCond.value === 'alert' ? 'alert()' : pineCond.value.slice(3);
            name.value = `${symbol.value} ${s?.title ?? ''}: ${c}`;
        }
    };

    const updateKind = () => {
        const isPrice = sourceSel.value === 'price';
        priceBox.hidden = !isPrice;
        pineBox.hidden = isPrice;
        if (isPrice) {
            setFreqOptions(
                [
                    ['once', 'Only once'],
                    ['every_time', 'Every time'],
                ],
                ex?.kind === 'price' ? ex.frequency : undefined,
            );
            message.placeholder = 'Default: “EQNR.OL crossing 300 — price 301.2”. Placeholders: {{ticker}} {{close}} {{time}} {{alert_name}}';
        } else {
            const s = selectedScript();
            const titles = s ? alertConditionTitles(s.source) : [];
            const any = s ? usesAlertCalls(s.source) : false;
            const items = [...titles.map((t) => h('option', { value: `ac:${t}` }, t)), ...(any ? [h('option', { value: 'alert' }, 'Any alert() function call')] : [])];
            pineCond.replaceChildren(...items);
            if (ex?.pineCondition && sourceSel.value === 'existing') pineCond.value = ex.pineCondition;
            pineHint.textContent = items.length
                ? `Runs on the server with the script's current inputs${Object.keys(s?.inputs ?? {}).length ? ` (${Object.entries(s!.inputs).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}.`
                : 'This script has no alertcondition() or alert() calls. Add one in the Pine Editor first.';
            updatePineFreq();
            message.placeholder = 'Leave empty to use the message from the script. Placeholders: {{ticker}} {{close}} {{interval}} {{time}}';
        }
        updateName();
    };
    const updatePineFreq = () => {
        if (pineCond.value === 'alert') {
            setFreqOptions(
                [
                    ['once_per_bar', 'As set in the script (alert.freq_*)'],
                    ['once', 'Only once'],
                ],
                ex?.frequency,
            );
        } else {
            setFreqOptions(
                [
                    ['once', 'Only once'],
                    ['once_per_bar', 'Once per bar'],
                    ['once_per_bar_close', 'Once per bar close'],
                ],
                ex?.frequency,
            );
        }
    };
    sourceSel.addEventListener('change', updateKind);
    pineCond.addEventListener('change', () => (updatePineFreq(), updateName()));
    for (const el of [symbol, cond, value]) el.addEventListener('input', updateName);
    cond.addEventListener('change', updateName);
    updateKind();

    m.body.append(
        h('div', { class: 'pc-grid2' }, field('Symbol', symbol, 'Yahoo ticker'), field('Condition source', sourceSel)),
        priceBox,
        pineBox,
        h('div', { class: 'pc-grid2' }, field('Trigger', freq), field('Expires', expiresSel)),
        field('Alert name', name),
        field('Message', message),
        h('h3', { class: 'pc-section' }, 'Notify me'),
        h('label', { class: 'pc-check' }, h('input', { type: 'checkbox', checked: true, disabled: true }), ' In the app (and as a desktop notification when enabled)'),
        h(
            'label',
            { class: 'pc-check' },
            emailBox,
            ` Email${me.email ? ` to ${me.email}` : ''}`,
            !model.emailEnabled
                ? h('span', { class: 'pc-field-hint' }, ' — not configured on this server')
                : !me.email
                  ? h('span', { class: 'pc-field-hint' }, ' — add your address under Account')
                  : null,
        ),
        h('label', { class: 'pc-check' }, hookBox, ' Webhook (POST; JSON messages are sent as application/json)'),
        h('div', { class: 'pc-row' }, hookUrl, hookTest),
        hookMsg,
    );

    const save = h('button', { class: 'pc-btn pc-btn-primary' }, ex ? 'Save' : 'Create');
    m.footer.append(h('span', { class: 'pc-spacer' }), h('button', { class: 'pc-btn', onclick: () => m.close() }, 'Cancel'), save);

    save.addEventListener('click', async () => {
        const isPrice = sourceSel.value === 'price';
        const s = isPrice ? null : selectedScript();
        let expires: number | null = null;
        if (expiresSel.value === 'keep') expires = ex?.expires ?? null;
        else if (expiresSel.value) expires = Date.now() / 1000 + Number(expiresSel.value) * 86400;
        const spec: AlertSpec = {
            name: name.value.trim() || describe({ kind: isPrice ? 'price' : 'pine', symbol: symbol.value } as AlertSpec),
            symbol: symbol.value.trim(),
            kind: isPrice ? 'price' : 'pine',
            condition: isPrice ? (cond.value as PriceCondition) : null,
            value: isPrice ? Number(value.value) : null,
            timeframe: isPrice ? null : timeframe.value.trim(),
            scriptName: s?.title ?? null,
            source: s?.source ?? null,
            inputs: s?.inputs ?? {},
            pineCondition: isPrice ? null : pineCond.value || null,
            frequency: freq.value as Frequency,
            message: message.value,
            notifyEmail: emailBox.checked,
            notifyWebhook: hookBox.checked,
            webhookUrl: hookUrl.value.trim(),
            expires,
        };
        if (isPrice && !Number.isFinite(spec.value)) return m.showError('Enter a price');
        if (!isPrice && !spec.pineCondition) return m.showError('Pick a script with an alertcondition() or alert() call');
        save.disabled = true;
        try {
            if (ex) await api.updateAlert(ex.id, spec);
            else await api.createAlert(spec);
            await model.loadAlerts();
            ctx.toast(ex ? 'Alert updated' : `Alert created: ${spec.name}`, 'success');
            m.close();
        } catch (e) {
            m.showError(errorText(e));
        } finally {
            save.disabled = false;
        }
    });
}

// ------------------------------------------------------------------ panel

const STATUS: Record<Alert['status'], string> = {
    active: 'Active',
    paused: 'Paused',
    triggered: 'Triggered',
    expired: 'Expired',
    error: 'Stopped',
};

const when = (t: number): string => {
    const d = new Date(t * 1000);
    const today = new Date().toDateString() === d.toDateString();
    return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
};

class AlertsPanel {
    readonly root: HTMLElement;
    private tab: 'alerts' | 'log' = 'alerts';
    private list = h('div', { class: 'pc-al-list' });
    private tabs: Record<string, HTMLButtonElement>;

    constructor(private ctx: WidgetContext) {
        this.tabs = {
            alerts: h('button', { class: 'pc-tab', onclick: () => this.show('alerts') }, 'Alerts'),
            log: h('button', { class: 'pc-tab', onclick: () => this.show('log') }, 'Log'),
        };
        this.root = h('div', { class: 'pc-al' }, h('div', { class: 'pc-tabs' }, this.tabs.alerts, this.tabs.log), this.list);
        model.subscribe(() => this.render());
        this.render();
    }

    setVisible(v: boolean): void {
        if (v) {
            void model.loadAlerts();
            if (this.tab === 'log') void model.markSeen();
        }
    }

    show(tab: 'alerts' | 'log'): void {
        this.tab = tab;
        if (tab === 'log') void model.markSeen();
        this.render();
    }

    private render(): void {
        for (const [k, b] of Object.entries(this.tabs)) b.classList.toggle('is-on', k === this.tab);
        this.tabs.log.textContent = model.unseen ? `Log (${model.unseen})` : 'Log';
        if (this.tab === 'alerts') this.renderAlerts();
        else this.renderLog();
    }

    private renderAlerts(): void {
        const perm = 'Notification' in window ? Notification.permission : 'denied';
        const top = h(
            'div',
            { class: 'pc-al-tools' },
            h('button', { class: 'pc-btn pc-btn-primary', onclick: () => void openAlertDialog(this.ctx) }, '+ Create alert'),
            perm === 'default'
                ? h(
                      'button',
                      {
                          class: 'pc-btn',
                          title: 'Show alerts as desktop notifications while OpenTicker is open',
                          onclick: async () => {
                              await Notification.requestPermission();
                              this.render();
                          },
                      },
                      'Enable desktop notifications',
                  )
                : null,
        );
        if (!model.alerts.length) {
            this.list.replaceChildren(
                top,
                h('div', { class: 'pc-empty' }, isTouch() ? 'No alerts yet. Tap + Create alert, or Alert in the ⋮ menu.' : 'No alerts yet. Right-click the price scale for “Add alert at this price”, or use the Alert button in the top bar.'),
            );
            return;
        }
        this.list.replaceChildren(
            top,
            ...model.alerts.map((a) => {
                const paused = a.status !== 'active';
                return h(
                    'div',
                    {
                        class: `pc-al-row is-${a.status}`,
                        title: a.error ?? '',
                        onclick: () => {
                            this.ctx.setSymbol(chartSymbol(a.symbol));
                            if (a.kind === 'pine' && a.timeframe) this.ctx.setTimeframe(a.timeframe);
                        },
                    },
                    h(
                        'div',
                        { class: 'pc-al-main' },
                        h('div', { class: 'pc-al-name' }, a.name, h('span', { class: `pc-pill pc-pill-${a.status}` }, STATUS[a.status])),
                        h('div', { class: 'pc-al-desc' }, describe(a)),
                        h(
                            'div',
                            { class: 'pc-al-meta' },
                            [
                                a.fire_count ? `Fired ${a.fire_count}×, last ${when(a.last_fired!)}` : 'Not fired yet',
                                a.notifyEmail ? '✉ email' : '',
                                a.notifyWebhook ? '⇢ webhook' : '',
                                a.expires ? `expires ${when(a.expires)}` : '',
                            ]
                                .filter(Boolean)
                                .join(' · '),
                        ),
                        a.status === 'error' && a.error ? h('div', { class: 'pc-al-error' }, a.error) : null,
                    ),
                    h(
                        'div',
                        { class: 'pc-al-actions' },
                        h('button', { class: 'pc-btn pc-icon-btn', title: paused ? 'Restart' : 'Pause', onclick: (e: Event) => (e.stopPropagation(), void this.toggle(a)) }, paused ? '▶' : '⏸'),
                        h('button', { class: 'pc-btn pc-icon-btn', title: 'Edit', onclick: (e: Event) => (e.stopPropagation(), void openAlertDialog(this.ctx, { existing: a })) }, '✎'),
                        h('button', { class: 'pc-btn pc-icon-btn', title: 'Delete', onclick: (e: Event) => (e.stopPropagation(), void this.remove(a)) }, '✕'),
                    ),
                );
            }),
        );
    }

    private renderLog(): void {
        const tools = h(
            'div',
            { class: 'pc-al-tools' },
            h(
                'button',
                {
                    class: 'pc-btn',
                    onclick: async () => {
                        await api.clearEvents().catch(() => undefined);
                        model.events = [];
                        model.unseen = 0;
                        model.emit();
                    },
                },
                'Clear log',
            ),
        );
        if (!model.events.length) {
            this.list.replaceChildren(tools, h('div', { class: 'pc-empty' }, 'Nothing has fired yet.'));
            return;
        }
        this.list.replaceChildren(
            tools,
            ...model.events.map((ev) =>
                h(
                    'div',
                    { class: `pc-log-row${ev.seen ? '' : ' is-new'}` },
                    h('div', { class: 'pc-al-name' }, ev.name, h('span', { class: 'pc-al-time' }, when(ev.time))),
                    h('div', { class: 'pc-al-desc' }, ev.message),
                    Object.keys(ev.delivery).length
                        ? h(
                              'div',
                              { class: 'pc-al-meta' },
                              Object.entries(ev.delivery)
                                  .filter(([k]) => k !== 'app')
                                  .map(([k, v]) => `${k}: ${v}`)
                                  .join(' · '),
                          )
                        : null,
                ),
            ),
        );
    }

    private async toggle(a: Alert): Promise<void> {
        try {
            if (a.status === 'active') await api.pauseAlert(a.id);
            else await api.resumeAlert(a.id);
            await model.loadAlerts();
        } catch (e) {
            this.ctx.toast(errorText(e), 'error');
        }
    }

    private async remove(a: Alert): Promise<void> {
        try {
            await api.deleteAlert(a.id);
            await model.loadAlerts();
            this.ctx.toast(`Deleted “${a.name}”`, 'info');
        } catch (e) {
            this.ctx.toast(errorText(e), 'error');
        }
    }
}

registerSidePanel({
    id: ALERTS_PANEL_ID,
    title: 'Alerts',
    icon: 'pc-alarm',
    order: 2,
    width: 340,
    resizable: true,
    minWidth: 260,
    maxWidth: 600,
    placement: 'column',
    mount: (ctx, body) => {
        const p = new AlertsPanel(ctx);
        body.appendChild(p.root);
        const off = ctx.panels.onDidChange(() => p.setVisible(ctx.panels.openId() === ALERTS_PANEL_ID));
        return { onOpen: () => p.setVisible(true), destroy: off };
    },
});

// ------------------------------------------------------------------ entry points

registerWidgetAction({
    id: 'openticker.alert.create',
    target: 'topbar',
    align: 'left',
    order: 6,
    label: 'Alert',
    icon: 'pc-alarm',
    mobile: 'menu',
    run: (ctx) => void openAlertDialog(ctx),
});

for (const target of ['context:price-axis', 'context:body'] as const) {
    registerWidgetAction({
        id: `openticker.alert.at-price.${target.split(':')[1]}`,
        target,
        label: 'Add alert at this price…',
        icon: 'pc-alarm',
        order: 1,
        when: (ctx) => ctx.pointer?.price != null && ctx.pointer.paneKind === 'price',
        run: (ctx) => void openAlertDialog(ctx, { price: ctx.pointer?.price ?? null }),
    });
}
