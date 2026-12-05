// Workspace persistence on the server, so layouts, drawings and indicators follow you
// between browsers. The document is preloaded before the workspace is built, then served
// synchronously (no flash of the default layout); writes go back to the server.

import type { VelaStorage } from '@luxalgo/vela/widget';
import { api } from './api';
import { lsKey } from './session';

export async function createServerStorage(key: string): Promise<{ storage: VelaStorage; hadState: boolean }> {
    let cached: string | null = null;
    try {
        cached = await api.getState(key);
    } catch {
        cached = localStorage.getItem(lsKey(`backup.${key}`));
    }
    const hadState = cached != null;
    let pending: string | null = null;

    const flush = (beacon: boolean) => {
        if (pending == null) return;
        const value = pending;
        if (beacon) {
            api.beaconState(key, value);
            pending = null;
            return;
        }
        void api
            .putState(key, value)
            .then((r) => {
                if (r.ok && pending === value) pending = null;
            })
            .catch(() => undefined);
    };

    window.addEventListener('pagehide', () => flush(true));

    const storage: VelaStorage = {
        get: (k) => (k === key ? cached : localStorage.getItem(k)),
        set: (k, v) => {
            if (k !== key) {
                localStorage.setItem(k, v);
                return;
            }
            cached = v;
            pending = v;
            try {
                localStorage.setItem(lsKey(`backup.${key}`), v);
            } catch {
                /* quota */
            }
            flush(false);
        },
        remove: (k) => {
            if (k !== key) return localStorage.removeItem(k);
            cached = null;
            void fetch(`/api/state/${encodeURIComponent(key)}`, { method: 'DELETE' });
        },
    };
    return { storage, hadState };
}
