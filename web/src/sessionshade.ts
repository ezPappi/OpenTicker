// Pre-/post-market shading at 1 % opacity by default (Vela's own default is 8 %).
//
// The colours live in each chart's renderer config and are saved with the chart, so a
// chart that still has Vela's default (saved before, or just created) is moved to the 1 %
// version of the same colour. A colour you picked yourself in chart settings → Symbol →
// Trading session is left alone.

import type { VelaWorkspace } from '@luxalgo/vela/workspace';

const OPACITY = 0.01;
// Vela's defaults (withAlpha(colour, 0.08)) → the same colours at OPACITY.
const DEFAULTS: Record<string, string> = {
    'rgba(255,152,0,0.08)': `rgba(255,152,0,${OPACITY})`, // pre-market (amber)
    'rgba(41,98,255,0.08)': `rgba(41,98,255,${OPACITY})`, // post-market / extended (blue)
    'rgba(147,51,234,0.08)': `rgba(147,51,234,${OPACITY})`, // overnight (purple)
};
const KEYS = ['premarketColor', 'postmarketColor', 'extendedColor', 'overnightColor'] as const;

interface ConfigurableRenderer {
    getConfig?(): { sessions?: Record<string, unknown> } | undefined;
    applyConfig?(patch: { sessions: Record<string, string> }): void;
}

function soften(renderer: ConfigurableRenderer): void {
    const sessions = renderer.getConfig?.()?.sessions;
    if (!sessions || !renderer.applyConfig) return;
    const patch: Record<string, string> = {};
    for (const k of KEYS) {
        const v = sessions[k];
        if (typeof v === 'string' && DEFAULTS[v.replace(/\s+/g, '')]) patch[k] = DEFAULTS[v.replace(/\s+/g, '')];
    }
    if (Object.keys(patch).length) renderer.applyConfig({ sessions: patch });
}

/** Apply to every chart, now and whenever charts are built or a layout is loaded (called once from main). */
export function trackSessionShade(ws: VelaWorkspace): void {
    const all = () => {
        for (const cell of ws.cells()) soften(cell.chart.renderer as unknown as ConfigurableRenderer);
    };
    all();
    ws.on('cell:created', () => setTimeout(all, 0));
    ws.on('layout:changed', () => setTimeout(all, 0));
    // applyState (sync from another device, opening a named layout) rebuilds configs.
    ws.on('state:changed', () => setTimeout(all, 0));
}
