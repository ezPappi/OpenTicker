// OpenTicker alert engine.
//
// Every few seconds: read the active alerts from the data service, evaluate them, and
// report fires (the data service records them and sends email / webhooks). Price alerts
// compare the newest 1-minute bars with the level; Pine alerts re-run the script with
// PineTS — only when the symbol's newest bars have changed — and pick up the
// alertcondition() / alert() events on the last bars.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Indicator, PineTS } from 'pinets';

const DATA_URL = (process.env.DATA_URL ?? 'http://data:8000').replace(/\/$/, '');
const INTERVAL_MS = Number(process.env.ENGINE_INTERVAL_SECONDS ?? 15) * 1000;
const BARS = Number(process.env.ENGINE_BARS ?? 800);
const RUN_TIMEOUT_MS = Number(process.env.ENGINE_RUN_TIMEOUT_SECONDS ?? 60) * 1000;
const TOKEN_FILE = process.env.OPENTICKER_INTERNAL_TOKEN_FILE ?? '/data/internal.token';
const HEARTBEAT = process.env.ENGINE_HEARTBEAT_FILE ?? '/tmp/heartbeat';
const DEBUG = (process.env.LOG_LEVEL ?? 'INFO').toUpperCase() === 'DEBUG';

const log = (...a) => console.log(new Date().toISOString(), ...a);
const debug = (...a) => DEBUG && log('[debug]', ...a);

// ---------------------------------------------------------------- data service

let token = process.env.OPENTICKER_INTERNAL_TOKEN ?? '';

async function waitForToken() {
    while (!token) {
        if (existsSync(TOKEN_FILE)) token = readFileSync(TOKEN_FILE, 'utf8').trim();
        if (!token) {
            log(`waiting for ${TOKEN_FILE} …`);
            await sleep(3000);
        }
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
    const res = await fetch(`${DATA_URL}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', 'X-Internal-Token': token, ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path}: HTTP ${res.status}`);
    return res.json();
}

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });

async function getBars(symbol, tf, range = {}) {
    const p = new URLSearchParams({ symbol, tf: String(tf) });
    for (const k of ['from', 'to', 'limit']) if (range[k] != null) p.set(k, String(Math.floor(range[k])));
    const { bars } = await api(`/api/bars?${p}`);
    return bars.map(([time, open, high, low, close, volume]) => ({ time, open, high, low, close, volume }));
}

const strip = (tickerId) => {
    const s = String(tickerId);
    return s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
};

// PineTS market-data provider backed by the data service (request.security included).
const provider = {
    configure() {},
    async getMarketData(tickerId, timeframe, limit, sDate, eDate) {
        const bars = await getBars(strip(tickerId), timeframe, { limit, from: sDate, to: eDate });
        const span = tfMs(timeframe);
        return bars.map((b, i) => ({
            openTime: b.time,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
            closeTime: (bars[i + 1]?.time ?? b.time + span) - 1,
            quoteAssetVolume: 0,
            numberOfTrades: 0,
            takerBuyBaseAssetVolume: 0,
            takerBuyQuoteAssetVolume: 0,
            ignore: 0,
        }));
    },
    async getSymbolInfo(tickerId) {
        const t = strip(tickerId);
        const i = await api(`/api/info?symbol=${encodeURIComponent(t)}`);
        const tid = `${i.prefix || 'yahoo'}:${t}`;
        return { ...i, ticker: t, root: t, tickerid: tid, main_tickerid: tid };
    },
};

function tfMs(tf) {
    const m = /^(\d*)([a-zA-Z]?)$/.exec(String(tf).trim());
    if (!m) return 60_000;
    const n = m[1] ? Number(m[1]) : 1;
    switch (m[2]) {
        case '':
        case 'm':
            return n * 60_000;
        case 'h':
        case 'H':
            return n * 3_600_000;
        case 'D':
        case 'd':
            return n * 86_400_000;
        case 'W':
        case 'w':
            return n * 7 * 86_400_000;
        case 'M':
            return n * 30 * 86_400_000;
        default:
            return 60_000;
    }
}

// ---------------------------------------------------------------- state

// Engine memory per alert revision ("<id>:<updated>"): an edited alert starts fresh.
const memory = new Map();
const keyOf = (a) => `${a.id}:${a.updated}`;

function stateFor(a) {
    const k = keyOf(a);
    if (!memory.has(k)) memory.set(k, { ...(a.state ?? {}), savedAt: Date.now() });
    return memory.get(k);
}

async function saveState(a, st, force = false) {
    if (!force && Date.now() - (st.savedAt ?? 0) < 5 * 60_000) return;
    st.savedAt = Date.now();
    const { savedAt, fp, ...persist } = st;
    await post(`/api/internal/alerts/${a.id}/state`, { state: persist }).catch((e) => log('state save failed', a.id, e.message));
}

async function fire(a, st, { message, price, bar }) {
    const { savedAt, fp, ...persist } = st;
    st.savedAt = Date.now();
    const res = await post(`/api/internal/alerts/${a.id}/fire`, { message, price, bar, state: persist });
    log(`fired ${a.id} "${a.name}" ${a.symbol}${message ? `: ${message}` : ''}`);
    return res;
}

async function fail(a, error) {
    log(`error ${a.id} "${a.name}": ${error}`);
    await post(`/api/internal/alerts/${a.id}/error`, { error: String(error).slice(0, 1900) }).catch(() => undefined);
}

// ---------------------------------------------------------------- price alerts

async function priceBars(symbol) {
    let bars = await getBars(symbol, '1', { limit: 30 });
    if (!bars.length) bars = await getBars(symbol, 'D', { limit: 3 });
    return bars;
}

async function evalPrice(a, bars) {
    const st = stateFor(a);
    const last = bars.at(-1);
    const price = last.close;
    const L = Number(a.value);
    const level = (p) => (a.condition === 'greater_than' ? p > L : p < L);

    if (a.condition === 'greater_than' || a.condition === 'less_than') {
        const now = level(price);
        const was = st.wasTrue ?? false;
        st.wasTrue = now;
        st.lastPrice = price;
        st.lastTime = last.time;
        if (now && (!was || a.frequency === 'once')) return fire(a, st, { price, bar: last });
        return saveState(a, st);
    }

    if (st.lastPrice == null) {
        // First look at this alert: remember where the price is. A cross needs two sides.
        st.lastPrice = price;
        st.lastTime = last.time;
        return saveState(a, st, true);
    }
    const newer = bars.filter((b) => b.time > st.lastTime);
    const hi = Math.max(price, ...newer.map((b) => b.high));
    const lo = Math.min(price, ...newer.map((b) => b.low));
    const up = st.lastPrice < L && hi >= L;
    const down = st.lastPrice > L && lo <= L;
    st.lastPrice = price;
    st.lastTime = last.time;
    const hit = a.condition === 'crossing_up' ? up : a.condition === 'crossing_down' ? down : up || down;
    if (hit) return fire(a, st, { price, bar: last });
    return saveState(a, st);
}

// ---------------------------------------------------------------- Pine alerts

const indicators = new Map(); // "<id>:<updated>" -> Indicator (transpiled once)

function withTimeout(promise, ms) {
    let t;
    return Promise.race([promise, new Promise((_, rej) => (t = setTimeout(() => rej(new Error(`script took longer than ${ms / 1000}s`)), ms)))]).finally(
        () => clearTimeout(t),
    );
}

async function evalPine(a, fingerprint) {
    const st = stateFor(a);
    if (st.fp === fingerprint) return; // nothing new since the last run
    const k = keyOf(a);
    let ind = indicators.get(k);
    if (!ind) {
        ind = new Indicator(a.source, a.inputs ?? {});
        indicators.set(k, ind);
    }
    const pine = new PineTS(provider, `yahoo:${a.symbol}`, a.timeframe, BARS);
    pine.setAlertMode('all');
    let ctx;
    try {
        ctx = await withTimeout(pine.run(ind), RUN_TIMEOUT_MS);
    } catch (e) {
        return fail(a, `Script error: ${e?.message ?? e}`);
    }
    st.fp = fingerprint;
    const bars = ctx.marketData ?? [];
    if (bars.length < 2) return;
    const lastT = bars.at(-1).openTime;
    const prevT = bars.at(-2).openTime;
    const span = tfMs(a.timeframe);
    const lastClosed = lastT + span <= Date.now();
    const closedT = lastClosed ? lastT : prevT;
    const formingT = lastClosed ? null : lastT;

    if (st.armedBar == null) {
        // Created now: only bars from here on count (the one forming now included).
        st.armedBar = formingT ?? lastT + 1;
        await saveState(a, st, true);
    }

    const wanted =
        a.pineCondition === 'alert'
            ? (ev) => ev.type === 'alert'
            : (ev) => ev.type === 'alertcondition' && ev.title === a.pineCondition.slice(3);
    const events = (ctx.alerts ?? []).filter(wanted).filter((ev) => ev.time >= st.armedBar);
    const barAt = (t) => bars.find((b) => b.openTime === t);

    st.fired = (st.fired ?? []).filter((x) => Number(x.split('|')[0]) >= prevT);
    for (const ev of events) {
        // alert() calls carry their own frequency; alertcondition() uses the alert's.
        const freq = a.pineCondition === 'alert' ? ev.freq || 'once_per_bar' : a.frequency;
        const target = freq === 'once_per_bar_close' ? closedT : (formingT ?? lastT);
        if (ev.time !== target) continue;
        const firedKey = `${ev.time}|${ev.id}|${freq === 'all' ? ev.message : ''}`;
        if (st.fired.includes(firedKey)) continue; // once per bar (per alert() call site)
        st.fired.push(firedKey);
        const b = barAt(ev.time);
        const bar = b ? { time: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume } : {};
        await fire(a, st, { message: ev.message, price: b?.close, bar });
        if (a.frequency === 'once') return;
    }
    await saveState(a, st);
}

// ---------------------------------------------------------------- loop

function groupBy(list, key) {
    const m = new Map();
    for (const x of list) {
        const k = key(x);
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(x);
    }
    return m;
}

async function cycle() {
    const alerts = await api('/api/internal/alerts');
    const live = new Set(alerts.map(keyOf));
    for (const k of memory.keys()) if (!live.has(k)) memory.delete(k);
    for (const k of indicators.keys()) if (!live.has(k)) indicators.delete(k);

    const price = alerts.filter((a) => a.kind === 'price');
    for (const [symbol, group] of groupBy(price, (a) => a.symbol)) {
        try {
            const bars = await priceBars(symbol);
            if (!bars.length) continue;
            for (const a of group) await evalPrice(a, bars).catch((e) => log('price alert failed', a.id, e.message));
        } catch (e) {
            log(`price data for ${symbol} failed: ${e.message}`);
        }
    }

    const pine = alerts.filter((a) => a.kind === 'pine');
    for (const [key, group] of groupBy(pine, (a) => `${a.symbol}|${a.timeframe}`)) {
        const [symbol, tf] = key.split('|');
        let fingerprint;
        try {
            const last2 = await getBars(symbol, tf, { limit: 2 });
            if (!last2.length) continue;
            fingerprint = JSON.stringify(last2);
        } catch (e) {
            log(`data for ${key} failed: ${e.message}`);
            continue;
        }
        for (const a of group) await evalPine(a, fingerprint).catch((e) => log('pine alert failed', a.id, e.message));
    }
    debug(`cycle: ${price.length} price, ${pine.length} pine alerts`);
}

async function main() {
    await waitForToken();
    log(`alert engine: ${DATA_URL}, every ${INTERVAL_MS / 1000}s, ${BARS} bars per Pine run`);
    for (;;) {
        const t0 = Date.now();
        try {
            await cycle();
            writeFileSync(HEARTBEAT, String(Date.now()));
        } catch (e) {
            log(`cycle failed: ${e.message}`);
        }
        await sleep(Math.max(1000, INTERVAL_MS - (Date.now() - t0)));
    }
}

main();
