// Filter evaluation and labels. Comparisons use the latest bar; crosses and true/false
// conditions count if they happened within the last `within` bars.

import type { ColumnInfo, Filter, Op, ScanResult } from './types';

export const BUILTIN_COLUMNS: ColumnInfo[] = [
    { id: 'price', title: 'Price', type: 'number' },
    { id: 'chg', title: 'Change %', type: 'number' },
    { id: 'vol', title: 'Volume', type: 'number' },
];

export const NUMBER_OPS: [Op, string][] = [
    ['gt', 'greater than'],
    ['gte', 'greater than or equal'],
    ['lt', 'less than'],
    ['lte', 'less than or equal'],
    ['eq', 'equal to'],
    ['between', 'between'],
    ['outside', 'outside'],
    ['crosses', 'crosses'],
    ['crosses_up', 'crosses up'],
    ['crosses_down', 'crosses down'],
];
export const BOOL_OPS: [Op, string][] = [
    ['is_true', 'is true'],
    ['is_false', 'is false'],
];
const SYMBOL: Partial<Record<Op, string>> = { gt: '>', gte: '≥', lt: '<', lte: '≤', eq: '=' };

export const needsTwoValues = (op: Op): boolean => op === 'between' || op === 'outside';
export const isBoolOp = (op: Op): boolean => op === 'is_true' || op === 'is_false';

const fmt = (v: number | undefined): string =>
    v == null ? '?' : v.toLocaleString('en-US', { maximumFractionDigits: 6 });

export function filterLabel(f: Filter, title: (id: string) => string): string {
    const left = title(f.col);
    if (isBoolOp(f.op)) return `${left} ${f.op === 'is_true' ? 'is true' : 'is false'}`;
    if (needsTwoValues(f.op)) return `${left} ${f.op} ${fmt(f.value)}–${fmt(f.value2)}`;
    const right = f.other ? title(f.other) : fmt(f.value);
    const op = SYMBOL[f.op] ?? (NUMBER_OPS.find(([o]) => o === f.op)?.[1] ?? f.op);
    return `${left} ${op} ${right}`;
}

type Series = (number | boolean | null)[];
const num = (v: number | boolean | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The value series a filter's right-hand side compares against (a constant or a column). */
function rhs(r: ScanResult, f: Filter, len: number): (number | null)[] {
    if (f.other) {
        const s = r.values[f.other] ?? [];
        return Array.from({ length: len }, (_, i) => num(s[s.length - len + i]));
    }
    return Array.from({ length: len }, () => (f.value != null && Number.isFinite(f.value) ? f.value : null));
}

export function matches(r: ScanResult, f: Filter, within: number): boolean {
    const s: Series = r.values[f.col] ?? [];
    if (!s.length) return false;
    const n = Math.max(1, Math.min(within, s.length));
    if (isBoolOp(f.op)) {
        const recent = s.slice(-n);
        return f.op === 'is_true' ? recent.some((v) => v === true) : s[s.length - 1] !== true;
    }
    const a = num(s[s.length - 1]);
    if (f.op.startsWith('crosses')) {
        const len = Math.min(s.length, n + 1);
        const left = s.slice(-len).map(num);
        const right = rhs(r, f, len);
        for (let i = 1; i < len; i++) {
            const [a0, a1, b0, b1] = [left[i - 1], left[i], right[i - 1], right[i]];
            if (a0 == null || a1 == null || b0 == null || b1 == null) continue;
            const up = a1 > b1 && a0 <= b0;
            const down = a1 < b1 && a0 >= b0;
            if ((f.op === 'crosses' && (up || down)) || (f.op === 'crosses_up' && up) || (f.op === 'crosses_down' && down)) return true;
        }
        return false;
    }
    if (a == null) return false;
    if (needsTwoValues(f.op)) {
        if (f.value == null || f.value2 == null) return false;
        const [lo, hi] = f.value <= f.value2 ? [f.value, f.value2] : [f.value2, f.value];
        const inside = a >= lo && a <= hi;
        return f.op === 'between' ? inside : !inside;
    }
    const b = rhs(r, f, 1)[0];
    if (b == null) return false;
    switch (f.op) {
        case 'gt':
            return a > b;
        case 'gte':
            return a >= b;
        case 'lt':
            return a < b;
        case 'lte':
            return a <= b;
        case 'eq':
            return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
        default:
            return false;
    }
}

export const matchesAll = (r: ScanResult, filters: Filter[], within: number): boolean =>
    filters.every((f) => matches(r, f, within));
