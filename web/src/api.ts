import type { Me } from './session';

// Thin client for the data service (served under /api by the same origin).

export type RawBar = [number, number, number, number, number, number];

export interface SymbolRow {
    ticker: string;
    description?: string;
    type?: string;
    prefix?: string;
    exchange?: string;
}

/** Pre- or post-market trading (US stocks and ETFs), vs the regular session's last price. */
export interface ExtQuote {
    kind: 'pre' | 'post';
    price: number;
    change?: number;
    changePct?: number;
    time: number;
}

/** An index's future, standing in for the index outside its session. */
export interface FutQuote {
    symbol: string;
    name: string;
    price: number;
    change?: number;
    changePct?: number;
    prevClose?: number;
    time?: number;
}

export interface Quote {
    ticker: string;
    last?: number;
    change?: number;
    changePct?: number | null;
    prevClose?: number;
    time?: number;
    currency?: string;
    description?: string;
    /** the exchange's time zone, e.g. America/New_York */
    tz?: string;
    /** Yahoo's market state: PRE, REGULAR, POST, POSTPOST, PREPRE, CLOSED */
    state?: string;
    bid?: number;
    ask?: number;
    /** minutes the exchange's data is delayed */
    delay?: number;
    ext?: ExtQuote;
    fut?: FutQuote;
}

export interface SavedScript {
    id: string;
    name: string;
    source: string;
    created: number;
    updated: number;
    owner: string;
    mine: boolean;
    shared: boolean;
}

export type PriceCondition = 'crossing' | 'crossing_up' | 'crossing_down' | 'greater_than' | 'less_than';
export type Frequency = 'once' | 'every_time' | 'once_per_bar' | 'once_per_bar_close';

export interface AlertSpec {
    name: string;
    symbol: string;
    kind: 'price' | 'pine';
    condition?: PriceCondition | null;
    value?: number | null;
    timeframe?: string | null;
    scriptName?: string | null;
    source?: string | null;
    inputs?: Record<string, unknown>;
    pineCondition?: string | null;
    frequency: Frequency;
    message: string;
    notifyEmail: boolean;
    notifyWebhook: boolean;
    webhookUrl: string;
    expires?: number | null;
}

export interface Alert extends AlertSpec {
    id: string;
    status: 'active' | 'paused' | 'triggered' | 'expired' | 'error';
    error?: string | null;
    fire_count: number;
    last_fired?: number | null;
    created: number;
    updated: number;
}

export interface AlertEvent {
    id: number;
    alert_id: string | null;
    time: number;
    name: string;
    symbol: string;
    message: string;
    price: number | null;
    delivery: Record<string, string>;
    seen: number;
}

export type WatchItem =
    | { kind: 'tab'; title: string; id?: string; shared?: boolean }
    | { kind: 'section'; title: string }
    | { kind: 'symbol'; ticker: string };

/** A watchlist tab another user shares read-only. */
export interface SharedTab {
    id: string;
    title: string;
    owner: string;
    items: WatchItem[];
}

export class HttpError extends Error {
    constructor(
        public status: number,
        public body: unknown,
    ) {
        super(`HTTP ${status}`);
    }
}

/** The message the data service put in `detail`, else a generic one. */
export const errorText = (e: unknown): string => {
    if (e instanceof HttpError) {
        const d = (e.body as { detail?: unknown } | null)?.detail;
        if (typeof d === 'string') return d;
        if (Array.isArray(d) && d[0]?.msg) return String(d[0].msg);
        return `Request failed (HTTP ${e.status})`;
    }
    return (e as Error)?.message ?? String(e);
};

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (fn: () => void): void => {
    onUnauthorized = fn;
};

async function req<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(path, {
        ...init,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized?.();
    if (!res.ok) {
        let body: unknown = null;
        try {
            body = await res.json();
        } catch {
            /* not JSON */
        }
        throw new HttpError(res.status, body);
    }
    return (await res.json()) as T;
}

const q = encodeURIComponent;

export const api = {
    /** Company data: overview | financials | analysis | filings. */
    fundamentals: <T>(what: 'overview' | 'financials' | 'analysis' | 'filings' | 'events', params: Record<string, string>) =>
        req<T>(`/api/fundamentals/${what}?${new URLSearchParams(params)}`),
    bars: (symbol: string, tf: string, range: { from?: number; to?: number; limit?: number; session?: string }) => {
        const p = new URLSearchParams({ symbol, tf });
        if (range.session && range.session !== 'regular') p.set('session', range.session);
        if (range.from != null) p.set('from', String(Math.floor(range.from)));
        if (range.to != null) p.set('to', String(Math.floor(range.to)));
        if (range.limit != null) p.set('limit', String(range.limit));
        return req<{ bars: RawBar[] }>(`/api/bars?${p}`);
    },
    info: (symbol: string) => req<Record<string, unknown>>(`/api/info?symbol=${q(symbol)}`),
    symbols: () => req<SymbolRow[]>('/api/symbols'),
    addSymbol: (s: SymbolRow) => req<SymbolRow>('/api/symbols', { method: 'POST', body: JSON.stringify(s) }),
    search: (text: string) => req<SymbolRow[]>(`/api/search?q=${q(text)}`),
    sharedWatchlists: () => req<SharedTab[]>('/api/watchlist/shared'),
    connections: () =>
        req<{ id: string; client: string; host: string; scopes: string[]; created: number; lastUsed: number | null }[]>('/api/oauth/connections'),
    disconnect: (id: string) => req<{ ok: boolean }>(`/api/oauth/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    quotes: (tickers: string[]) => req<Quote[]>(`/api/quotes?symbols=${tickers.map(q).join(',')}`),

    scripts: () => req<SavedScript[]>('/api/scripts'),
    script: (id: string) => req<SavedScript>(`/api/scripts/${q(id)}`),
    createScript: (name: string, source: string, shared = false) =>
        req<SavedScript>('/api/scripts', { method: 'POST', body: JSON.stringify({ name, source, shared }) }),
    updateScript: (id: string, name: string, source: string, shared: boolean) =>
        req<SavedScript>(`/api/scripts/${q(id)}`, { method: 'PUT', body: JSON.stringify({ name, source, shared }) }),
    deleteScript: (id: string) => req<{ ok: boolean }>(`/api/scripts/${q(id)}`, { method: 'DELETE' }),

    manifest: () => req<Array<{ name: string; script: string; language?: string; enabled?: boolean }>>('/api/manifest'),

    watchlist: () => req<WatchItem[]>('/api/watchlist'),
    saveWatchlist: (items: WatchItem[]) => req<{ ok: boolean }>('/api/watchlist', { method: 'PUT', body: JSON.stringify(items) }),

    // accounts
    authStatus: () => req<{ setupRequired: boolean; user: Me | null }>('/api/auth/status'),
    setup: (username: string, password: string) =>
        req<{ user: Me }>('/api/auth/setup', { method: 'POST', body: JSON.stringify({ username, password }) }),
    login: (username: string, password: string) =>
        req<{ user: Me }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
    logout: () => req<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
    updateMe: (patch: { email?: string; currentPassword?: string; newPassword?: string }) =>
        req<Me>('/api/me', { method: 'PUT', body: JSON.stringify(patch) }),
    users: () => req<Me[]>('/api/users'),
    createUser: (u: { username: string; password: string; isAdmin: boolean; email?: string }) =>
        req<Me>('/api/users', { method: 'POST', body: JSON.stringify(u) }),
    updateUser: (id: number, patch: { password?: string; isAdmin?: boolean; disabled?: boolean; email?: string }) =>
        req<Me>(`/api/users/${id}`, { method: 'PUT', body: JSON.stringify(patch) }),
    deleteUser: (id: number) => req<{ ok: boolean }>(`/api/users/${id}`, { method: 'DELETE' }),
    config: () => req<{ email: boolean; maxAlerts: number }>('/api/config'),

    // alerts
    alerts: () => req<Alert[]>('/api/alerts'),
    createAlert: (a: AlertSpec) => req<Alert>('/api/alerts', { method: 'POST', body: JSON.stringify(a) }),
    updateAlert: (id: string, a: AlertSpec) => req<Alert>(`/api/alerts/${q(id)}`, { method: 'PUT', body: JSON.stringify(a) }),
    pauseAlert: (id: string) => req<Alert>(`/api/alerts/${q(id)}/pause`, { method: 'POST' }),
    resumeAlert: (id: string) => req<Alert>(`/api/alerts/${q(id)}/resume`, { method: 'POST' }),
    deleteAlert: (id: string) => req<{ ok: boolean }>(`/api/alerts/${q(id)}`, { method: 'DELETE' }),
    events: (after = 0) => req<{ events: AlertEvent[]; unseen: number }>(`/api/alerts/events?after=${after}`),
    eventsSeen: () => req<{ ok: boolean }>('/api/alerts/events/seen', { method: 'POST' }),
    clearEvents: () => req<{ ok: boolean }>('/api/alerts/events', { method: 'DELETE' }),
    testNotification: (channel: 'email' | 'webhook', webhookUrl = '') =>
        req<{ ok: boolean; detail?: string }>('/api/alerts/test', { method: 'POST', body: JSON.stringify({ channel, webhookUrl }) }),

    screenerLists: () =>
        req<{ id: string; name: string; group: string; count: number; note?: string }[]>('/api/screener/lists'),
    screenerList: (id: string) =>
        req<{ id: string; name: string; note?: string; items: { ticker: string; description: string }[] }>(`/api/screener/lists/${q(id)}`),
    getState: async (key: string): Promise<string | null> => {
        const res = await fetch(`/api/state/${q(key)}`, { cache: 'no-store' });
        if (res.status === 404) return null;
        if (!res.ok) throw new HttpError(res.status, null);
        return res.text();
    },
    /** The document and its revision (time of the last write, ms), or null if there is none. */
    getStateRev: async (key: string): Promise<{ value: string; rev: number } | null> => {
        const res = await fetch(`/api/state/${q(key)}`, { cache: 'no-store' });
        if (res.status === 404) return null;
        if (!res.ok) throw new HttpError(res.status, null);
        return { value: await res.text(), rev: Number(res.headers.get('X-State-Rev')) || 0 };
    },
    /** Just the revision: cheap enough to poll. */
    stateRev: async (key: string): Promise<number | null> => {
        const res = await fetch(`/api/state/${q(key)}/rev`, { cache: 'no-store' });
        if (!res.ok) throw new HttpError(res.status, null);
        return ((await res.json()) as { rev: number | null }).rev;
    },
    /** `base`: the revision this copy started from — the server answers 409 if it has a newer one. */
    putState: (key: string, value: string, base?: number) =>
        fetch(`/api/state/${q(key)}${base ? `?base=${base}` : ''}`, { method: 'PUT', body: value, headers: { 'Content-Type': 'application/json' } }),
    deleteState: (key: string) => fetch(`/api/state/${q(key)}`, { method: 'DELETE' }),
    beaconState: (key: string, value: string, base?: number) =>
        navigator.sendBeacon(`/api/state/${q(key)}${base ? `?base=${base}` : ''}`, new Blob([value], { type: 'application/json' })),
};
