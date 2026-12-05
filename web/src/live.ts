// Live prices from the data service's /api/stream WebSocket (Yahoo's price stream
// underneath). One connection per page; charts and the watchlist register the symbols they
// show, and get every price update for them. If the stream is off or unreachable, nothing
// breaks: the chart keeps polling as before.

export interface Tick {
    /** Yahoo ticker */
    s: string;
    /** last price */
    p: number;
    /** trade time, ms */
    t: number;
    /** volume so far today */
    v?: number;
    /** change and change % vs previous close */
    c?: number;
    cp?: number;
    pc?: number;
    /** inside the regular session (pre/post-market ticks are false) */
    r: boolean;
    /** outside it: which side */
    x?: 'pre' | 'post';
    /** bid / ask, when Yahoo sends them */
    b?: number;
    a?: number;
    /** minutes of delay (Oslo: 15) */
    dl?: number;
}

type Listener = (t: Tick) => void;
type StatusListener = (live: boolean) => void;

class LiveStream {
    private ws: WebSocket | null = null;
    private listeners = new Map<string, Set<Listener>>();
    private statusListeners = new Set<StatusListener>();
    private last = new Map<string, Tick>();
    private retry = 1000;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private disabled = false;
    private upstreamLive = false;
    private open = false;

    constructor() {
        document.addEventListener('visibilitychange', () => {
            // Phones freeze background tabs and drop the socket; come back at once.
            if (document.visibilityState === 'visible' && !this.ws && !this.disabled) this.connect(0);
        });
        window.addEventListener('online', () => !this.ws && !this.disabled && this.connect(0));
    }

    /** True while prices are streaming (connected and Yahoo is up). */
    get live(): boolean {
        return this.open && this.upstreamLive;
    }

    /** Get every price update for `symbol`. Returns the unsubscribe function. */
    on(symbol: string, fn: Listener): () => void {
        const s = symbol.toUpperCase();
        let set = this.listeners.get(s);
        if (!set) {
            set = new Set();
            this.listeners.set(s, set);
            this.send({ op: 'sub', symbols: [s] });
        }
        set.add(fn);
        const last = this.last.get(s);
        if (last) queueMicrotask(() => fn(last));
        if (!this.ws && !this.disabled) this.connect(0);
        return () => {
            const cur = this.listeners.get(s);
            if (!cur) return;
            cur.delete(fn);
            if (!cur.size) {
                this.listeners.delete(s);
                this.send({ op: 'unsub', symbols: [s] });
            }
        };
    }

    onStatus(fn: StatusListener): () => void {
        this.statusListeners.add(fn);
        fn(this.live);
        return () => this.statusListeners.delete(fn);
    }

    lastTick(symbol: string): Tick | undefined {
        return this.last.get(symbol.toUpperCase());
    }

    private setStatus(): void {
        const v = this.live;
        for (const fn of this.statusListeners) fn(v);
    }

    private send(msg: unknown): void {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    }

    private connect(delay: number): void {
        if (this.timer || this.ws) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            if (document.visibilityState === 'hidden' || !this.listeners.size) return;
            const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/stream`;
            let ws: WebSocket;
            try {
                ws = new WebSocket(url);
            } catch {
                return this.connect(this.backoff());
            }
            this.ws = ws;
            ws.onopen = () => {
                this.open = true;
                this.retry = 1000;
                if (this.listeners.size) this.send({ op: 'sub', symbols: [...this.listeners.keys()] });
            };
            ws.onmessage = (e) => this.onMessage(e.data);
            ws.onclose = (e) => {
                this.ws = null;
                this.open = false;
                this.upstreamLive = false;
                this.setStatus();
                if (e.code === 4403) {
                    this.disabled = true; // switched off on the server, or not for this user
                    return;
                }
                if (e.code === 4401) return; // logged out: the app reloads into the login page
                this.connect(this.backoff());
            };
        }, delay);
    }

    private backoff(): number {
        const d = this.retry;
        this.retry = Math.min(this.retry * 2, 60_000);
        return d + Math.random() * 500;
    }

    private onMessage(raw: unknown): void {
        let m: { type?: string; d?: Tick[]; live?: boolean; enabled?: boolean };
        try {
            m = JSON.parse(String(raw));
        } catch {
            return;
        }
        if (m.type === 'status') {
            this.upstreamLive = !!m.live;
            if (m.enabled === false) this.disabled = true;
            this.setStatus();
        } else if (m.type === 'ticks' && Array.isArray(m.d)) {
            for (const t of m.d) {
                this.last.set(t.s, t);
                for (const fn of this.listeners.get(t.s) ?? []) {
                    try {
                        fn(t);
                    } catch (err) {
                        console.warn('[openticker] live listener', err);
                    }
                }
            }
        }
    }
}

export const live = new LiveStream();

// For debugging from the browser console: opentickerLive.lastTick('AAPL')
(window as unknown as { opentickerLive: LiveStream }).opentickerLive = live;
