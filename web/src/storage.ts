// Workspace persistence on the server, so layouts, drawings and indicators follow you
// between browsers and devices. The document is preloaded before the workspace is built,
// then served synchronously (no flash of the default layout); writes go back to the server.
//
// Several devices: every saved copy has a revision (the server's time of the write). An
// open device checks for a newer revision when it comes back to the foreground and every
// few seconds while visible, and loads it — so the ticker you opened on the desktop is the
// one the phone shows. Each write says which revision it's based on; a device that slept
// through changes made elsewhere gets "409" instead of overwriting them, and loads the
// newer copy.
//
// Only your own actions count as news: Vela also re-saves on its own (after loading, after
// a copy from elsewhere is applied), and such re-saves are sent lazily — with the next real
// change, or when the app goes to the background — so they can't overtake work done on the
// other device. A device in use doesn't load another device's copy mid-action, and when two
// writes still collide, the device you're using keeps your change, while one that slept
// takes the newer copy.

import type { VelaStorage } from '@luxalgo/vela/widget';
import { api } from './api';
import { lsKey } from './session';

const POLL_MS = 10_000;
/** A change this soon after a tap/click/key/scroll on this device is yours, not Vela re-saving. */
const INTENT_MS = 8_000;
/** Last check/write this recent: the device was awake and in sync (not woken from sleep). */
const IN_SYNC_MS = 25_000;

let lastInput = 0;
for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) {
    window.addEventListener(ev, () => (lastInput = Date.now()), { capture: true, passive: true });
}
const userActive = (ms = INTENT_MS) => Date.now() - lastInput < ms;
/** Time of the last tap/click/key/scroll on this device. */
export const lastUserInput = (): number => lastInput;

export interface ServerStorage {
    storage: VelaStorage;
    hadState: boolean;
    /**
     * Start following changes made on other devices. `apply` gets the newer document;
     * while it runs (and for `settleMs` after), the workspace's own re-saves are held back
     * so applying a copy doesn't write it straight back.
     */
    follow(apply: (doc: string) => void | Promise<void>, settleMs?: number): void;
    /** Look for a newer copy now (e.g. before an action that should see the latest). */
    check(): Promise<void>;
}

export async function createServerStorage(key: string): Promise<ServerStorage> {
    let cached: string | null = null;
    let rev = 0; // revision our copy is based on
    try {
        const got = await api.getStateRev(key);
        if (got) [cached, rev] = [got.value, got.rev];
    } catch {
        cached = localStorage.getItem(lsKey(`backup.${key}`));
    }
    const hadState = cached != null;

    let pending: string | null = null; // newest local change not yet confirmed by the server
    let inFlight = false;
    let quietUntil = 0; // after applying a remote copy: don't echo the workspace's re-save
    let applying = false;
    let applyRemote: ((doc: string) => void | Promise<void>) | null = null;
    let settle = 3_000;
    let lastSync = Date.now(); // last time we knew we had the server's latest
    let appliedAt = 0; // when the last copy from another device was applied
    const inSync = () => Date.now() - lastSync < IN_SYNC_MS;

    const loadRemote = async (): Promise<void> => {
        if (!applyRemote || applying) return;
        let got: { value: string; rev: number } | null;
        try {
            got = await api.getStateRev(key);
        } catch {
            return;
        }
        lastSync = Date.now();
        if (!got || got.rev <= rev) return;
        rev = got.rev;
        if (got.value === cached) return; // our own write (e.g. a beacon we never heard back from)
        applying = true;
        appliedAt = Date.now();
        pending = null; // the newer copy wins over a change based on an old one
        cached = got.value;
        quietUntil = Date.now() + settle;
        try {
            await applyRemote(got.value);
        } catch (e) {
            console.warn('[openticker] applying the workspace from another device failed:', e);
        } finally {
            quietUntil = Date.now() + settle;
            applying = false;
        }
    };

    // One write at a time, each based on the revision the previous one produced.
    const flush = async (force = false): Promise<void> => {
        if (inFlight || pending == null) return;
        inFlight = true;
        const value = pending;
        const wasInSync = inSync();
        try {
            const r = await api.putState(key, value, force ? undefined : rev || undefined);
            if (r.ok) {
                const j = (await r.json().catch(() => ({}))) as { rev?: number };
                if (typeof j.rev === 'number') rev = j.rev;
                lastSync = Date.now();
                if (pending === value) pending = null;
            } else if (r.status === 409) {
                inFlight = false;
                if (wasInSync && userActive()) {
                    // Both devices changed within seconds, and you're working on this one:
                    // your latest action wins.
                    await flush(true);
                    return;
                }
                // This device slept through changes made elsewhere: take theirs.
                pending = null;
                await loadRemote();
                return;
            }
        } catch {
            /* offline: the backup in localStorage and the next change will carry it */
        } finally {
            inFlight = false;
        }
        if (pending != null && pending !== value) void flush();
    };

    const beacon = () => {
        if (pending == null) return;
        api.beaconState(key, pending, rev || undefined);
        pending = null;
    };
    window.addEventListener('pagehide', beacon);
    // iOS often suspends a home-screen app without a pagehide: save on hide too.
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && beacon());

    const check = async (): Promise<void> => {
        if (!applyRemote || document.visibilityState !== 'visible') return;
        if (inFlight) return;
        if (pending != null && userActive()) return void flush(); // your change goes first (or meets a 409)
        // (A lazy re-save waits: if a newer copy exists, loading it drops the re-save.)
        // Mid-action on a device that's in sync: Vela hands us the change ~½ s later; don't
        // load another copy over it in the meantime. (Just woken: load first, always.)
        if (inSync() && userActive(2_500)) return;
        let server: number | null;
        try {
            server = await api.stateRev(key);
        } catch {
            return;
        }
        if (server == null || server <= rev) {
            lastSync = Date.now();
            return;
        }
        await loadRemote();
    };

    const storage: VelaStorage = {
        get: (k) => (k === key ? cached : localStorage.getItem(k)),
        set: (k, v) => {
            if (k !== key) {
                localStorage.setItem(k, v);
                return;
            }
            cached = v;
            try {
                localStorage.setItem(lsKey(`backup.${key}`), v);
            } catch {
                /* quota */
            }
            // Re-saves while a remote copy settles are that copy, re-serialized: not news —
            // unless you've touched this device since it arrived.
            if (applying || (Date.now() < quietUntil && lastInput <= appliedAt)) return;
            pending = v;
            // Your action: save now. Vela re-saving on its own: wait for the next real change
            // or for the app to go to the background.
            if (userActive()) void flush();
        },
        remove: (k) => {
            if (k !== key) return localStorage.removeItem(k);
            cached = null;
            void fetch(`/api/state/${encodeURIComponent(key)}`, { method: 'DELETE' });
        },
    };

    return {
        storage,
        hadState,
        check,
        follow(apply, settleMs = 3_000) {
            applyRemote = apply;
            settle = settleMs;
            const soon = () => setTimeout(() => void check(), 50);
            document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && soon());
            window.addEventListener('focus', soon);
            window.addEventListener('pageshow', soon);
            window.addEventListener('online', soon);
            setInterval(() => void check(), POLL_MS);
        },
    };
}
