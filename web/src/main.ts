import './styles.css';
import { fixIpadStandalone } from './ipad';
// Plugins register at import time, before the workspace is built.
import { trackPaneLayout } from './persistence';
import { trackEvents } from './events';
import { beforeRemoteWorkspace, trackLayouts } from './layouts';
import { trackDrawings } from './drawings';
import { trackLegendChange } from './legend';
import { trackTitle } from './title';
import { trackExtendedHours } from './exthours';
import { trackSessionShade } from './sessionshade';
import './panels/pine-editor';
import './panels/alerts';
import './panels/account';
import './panels/company';
import './screener/panel';
import { noteSymbols, WATCHLIST_PANEL_ID } from './panels/watchlist';

import { registerWidgetAttachment } from '@luxalgo/vela/plugin';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { PineWorkerEngine } from '@luxalgo/vela-pinets';
import { api, setUnauthorizedHandler } from './api';
import { showAuthScreen } from './login';
import { setMe } from './session';
import { createYahooProvider } from './provider';
import { library, setWorkspace } from './scripts';
import { createServerStorage } from './storage';

fixIpadStandalone();

async function boot(): Promise<void> {
    const app = document.getElementById('app') as HTMLElement;
    const status = await api.authStatus();
    setMe(status.user ?? (await showAuthScreen(status.setupRequired)));
    // A session that expires (or a user an admin disabled) lands back on the login screen.
    setUnauthorizedHandler(() => window.location.reload());

    const [server, symbols, health] = await Promise.all([
        createServerStorage('workspace'),
        api.symbols().catch(() => []),
        fetch('/api/health')
            .then((r) => r.json() as Promise<{ source: string }>)
            .catch(() => ({ source: 'unknown' })),
    ]);
    const { storage, hadState } = server;
    noteSymbols(symbols);
    void library.load().catch(() => undefined);

    if (!hadState) {
        // First visit: open the watchlist once. Afterwards the workspace remembers it.
        registerWidgetAttachment({
            id: 'openticker.first-run',
            mount: (ctx) => {
                setTimeout(() => ctx.togglePanel(WATCHLIST_PANEL_ID, true), 0);
                return () => undefined;
            },
        });
    }

    const provider = createYahooProvider();
    const ws = new VelaWorkspace(app, {
        layout: '1', // one chart to start; the layout menu splits it into a grid
        symbol: 'OSEBX.OL',
        timeframe: 'D',
        // The timeframe menu. Vela's default stops at 1/5/15/30/60/240; Yahoo's bars are
        // aggregated on the server, so any multiple of 1m/5m/15m/30m/1h works (and you can
        // still type any other number on the chart).
        timeframes: ['1', '2', '3', '5', '10', '15', '30', '45', '60', '120', '180', '240', 'D', 'W', 'M', '3M', '12M'],
        theme: 'dark',
        live: true,
        timezone: 'exchange', // each chart in its own market's time, like TradingView
        providers: { yahoo: () => provider },
        engines: { pine: () => new PineWorkerEngine() },
        // Saved scripts show up in the Indicators dialog.
        indicators: () => api.manifest().catch(() => []),
        persist: 'workspace',
        storage,
        sidebar: true,
        autofocus: true,
    });
    setWorkspace(ws);
    trackPaneLayout(ws);
    trackEvents(ws);
    trackLayouts(ws);
    trackDrawings(ws);
    trackLegendChange(ws);
    trackTitle(ws);
    trackExtendedHours(ws);
    trackSessionShade(ws);
    (window as unknown as { openticker: unknown }).openticker = ws; // handy in the browser console

    // Same account on several devices: pick up the tickers, drawings and indicators changed
    // elsewhere — when this one comes back to the foreground, and every few seconds while open.
    server.follow(async (doc) => {
        await beforeRemoteWorkspace(4_000);
        ws.applyState(JSON.parse(doc));
    }, 4_000);

    if (health.source === 'demo') {
        document.body.classList.add('is-demo');
        ws.toast('Demo mode: prices are synthetic. Set OPENTICKER_SOURCE=yahoo for real data.', 'info', 8000);
    }
}

boot().catch((e) => {
    console.error(e);
    document.body.textContent = `OpenTicker failed to start: ${(e as Error).message}`;
});

// Installable app: the service worker shows an offline page and lets phones add OpenTicker
// to the home screen. Only in production builds and on https (or localhost).
if (import.meta.env.PROD && 'serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('[openticker] service worker:', e));
    });
}
