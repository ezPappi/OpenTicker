// "Extended hours" in the phone's ⋮ menu: Vela's RTH/ETH switch lives in the bottom bar,
// which phones don't have. Shown only for a chart whose symbol has pre-/post-market trading
// (US stocks and ETFs); switches the active chart between regular and extended hours.

import { registerIcon, registerWidgetAction } from '@luxalgo/vela/plugin';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { getWorkspace } from './scripts';
import { extendedTickers } from './provider';

const MOBILE = '(max-width: 640px), (pointer: coarse) and (max-width: 920px)';

registerIcon(
    'pc-exthours',
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/><path d="M3 12h1.5M19.5 12H21"/></svg>',
);

interface SessionCell {
    shownSession: string;
    setSession(s: 'regular' | 'extended'): void;
    chart: { market?: { symbol?: string } | null };
}
const activeCell = (): SessionCell | null => (getWorkspace()?.active as unknown as SessionCell | undefined) ?? null;
const tickerOf = (symbol: string): string => symbol.slice(symbol.indexOf(':') + 1);
/** Does the active chart's symbol trade pre-/post-market? (declared in its metadata) */
const hasExtended = (c: SessionCell | null): boolean => !!c && extendedTickers.has(tickerOf(c.chart.market?.symbol ?? ''));
const isOn = () => activeCell()?.shownSession === 'extended';

/** (Re)register: the phone's menu shows the label only, so the state goes into it. */
function register(): void {
    registerWidgetAction({
        id: 'openticker.exthours',
        target: 'topbar',
        align: 'right',
        order: 40,
        label: isOn() ? 'Extended hours: on (pre/after-market)' : 'Extended hours: off (regular session)',
        icon: 'pc-exthours',
        mobile: 'menu',
        when: () => window.matchMedia(MOBILE).matches && hasExtended(activeCell()),
        active: isOn,
        run: () => {
            const c = activeCell();
            if (!c) return;
            c.setSession(isOn() ? 'regular' : 'extended');
            setTimeout(sync, 50);
        },
    });
}
function sync(): void {
    register();
    getWorkspace()?.refreshActions();
}
register();

/** Keep the menu item in step with the active chart (called once from main). */
export function trackExtendedHours(ws: VelaWorkspace): void {
    const refresh = () => setTimeout(sync, 0);
    ws.on('cell:active', refresh);
    const hooked = new WeakSet<object>();
    const hookAll = () => {
        for (const cell of ws.cells()) {
            if (hooked.has(cell.chart)) continue;
            hooked.add(cell.chart);
            cell.chart.on('market:changed', () => setTimeout(refresh, 500)); // the metadata lands a moment later
        }
        refresh();
    };
    hookAll();
    ws.on('cell:created', () => setTimeout(hookAll, 0));
}
