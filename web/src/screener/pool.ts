// A small pool of screener workers. Scans run a few symbols in parallel (the data service
// limits upstream fetches on its own), and a stop terminates the workers outright.

import type { InputInfo, ScanResult, WorkerRequest, WorkerResponse } from './types';

type Pending = { resolve: (r: WorkerResponse) => void };
type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;

class Slot {
    worker: Worker;
    busy = false;
    private pending = new Map<number, Pending>();

    constructor() {
        this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
        this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
            const p = this.pending.get(e.data.id);
            this.pending.delete(e.data.id);
            p?.resolve(e.data);
        };
        this.worker.onerror = (e) => {
            for (const [id, p] of this.pending) p.resolve({ id, ok: false, error: e.message || 'worker crashed' });
            this.pending.clear();
        };
    }

    call(req: WorkerRequest): Promise<WorkerResponse> {
        return new Promise((resolve) => {
            this.pending.set(req.id, { resolve });
            this.worker.postMessage(req);
        });
    }

    kill(): void {
        this.worker.terminate();
        for (const [id, p] of this.pending) p.resolve({ id, ok: false, error: 'stopped' });
        this.pending.clear();
    }
}

let nextId = 1;

export class ScanPool {
    private slots: Slot[] = [];
    private readonly size = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));

    private slot(): Slot {
        if (!this.slots.length) this.slots.push(new Slot());
        return this.slots[0];
    }

    async inputs(source: string): Promise<{ inputs: InputInfo[]; title: string }> {
        const r = await this.slot().call({ type: 'inputs', id: nextId++, source });
        if (!r.ok) throw new Error(r.error);
        if (!('inputs' in r)) throw new Error('unexpected answer');
        return { inputs: r.inputs, title: r.title };
    }

    /**
     * Scan `symbols` and report each result as it lands. Resolves when every symbol is
     * done or `signal` aborts (the workers are then replaced, so in-flight runs stop).
     */
    async scan(
        symbols: string[],
        job: DistributiveOmit<Extract<WorkerRequest, { type: 'scan' }>, 'id' | 'symbol' | 'type'>,
        onResult: (symbol: string, r: ScanResult | { error: string }) => void,
        signal: AbortSignal,
    ): Promise<void> {
        while (this.slots.length < this.size) this.slots.push(new Slot());
        let i = 0;
        // Most of a symbol's time is spent waiting for bars, so each worker runs a few
        // symbols at once (PineTS runs are independent; the Indicator is shared safely).
        const lanes = this.slots.slice(0, this.size).flatMap((s) => [s, s, s]);
        const runOne = async (slot: Slot): Promise<void> => {
            while (i < symbols.length && !signal.aborted) {
                const symbol = symbols[i++];
                const r = await slot.call({ ...job, type: 'scan', id: nextId++, symbol });
                if (signal.aborted) return;
                if (!r.ok) onResult(symbol, { error: r.error });
                else if ('symbol' in r) onResult(symbol, r);
            }
        };
        const onAbort = () => {
            for (const s of this.slots) s.kill();
            this.slots = [];
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
            await Promise.all(lanes.map(runOne));
        } finally {
            signal.removeEventListener('abort', onAbort);
        }
    }

    dispose(): void {
        for (const s of this.slots) s.kill();
        this.slots = [];
    }
}
