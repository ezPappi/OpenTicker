// Shapes shared by the screener panel, its scan pool and the worker.

export type InputValue = number | string | boolean;

export interface InputInfo {
    key: string;
    title: string;
    type: string;
    defval: InputValue;
    options?: string[];
    min?: number;
    max?: number;
    step?: number;
}

export interface ColumnInfo {
    /** 'price' | 'chg' | 'vol' | 'p:<plot>' | 'a:<alert condition>' */
    id: string;
    title: string;
    type: 'number' | 'bool' | 'alert';
}

export type WorkerRequest =
    | { type: 'inputs'; id: number; source: string }
    | {
          type: 'scan';
          id: number;
          source: string;
          inputs: Record<string, InputValue>;
          alertTitles: string[];
          symbol: string;
          timeframe: string;
          bars: number;
          keep: number;
          confirmed: boolean;
      };

export type WorkerResponse =
    | { id: number; ok: false; error: string }
    | { id: number; ok: true; inputs: InputInfo[]; title: string }
    | {
          id: number;
          ok: true;
          symbol: string;
          time: number;
          columns: ColumnInfo[];
          /** Oldest → newest, the last `keep + 1` bars; keys are column ids. */
          values: Record<string, (number | boolean | null)[]>;
      };

export type ScanResult = Extract<WorkerResponse, { symbol: string }>;

export type Op =
    | 'gt'
    | 'gte'
    | 'lt'
    | 'lte'
    | 'eq'
    | 'between'
    | 'outside'
    | 'crosses'
    | 'crosses_up'
    | 'crosses_down'
    | 'is_true'
    | 'is_false';

export interface Filter {
    col: string;
    op: Op;
    /** Compare to a number, or to another column (`other`). */
    value?: number;
    value2?: number;
    other?: string;
}

export type ListRef =
    | { kind: 'server'; id: string; name: string }
    | { kind: 'watchlist'; section: string | null; name: string }
    | { kind: 'custom'; name: string; tickers: string[] };

export interface ScreenConfig {
    id: string;
    name: string;
    list: ListRef;
    scriptId: string | null;
    inputs: Record<string, InputValue>;
    timeframe: string;
    filters: Filter[];
    /** Crosses and true/false conditions count when they happened in the last N bars. */
    within: number;
    /** Ignore the bar that is still forming. */
    confirmed: boolean;
    bars: number;
}
