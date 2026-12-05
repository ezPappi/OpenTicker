// Company panel: profile and key statistics, financial statements, analyst data and
// filings for the symbol on the active chart. Follows the chart as you switch symbols.

import { registerIcon, registerSidePanel, type WidgetContext } from '@luxalgo/vela/plugin';
import { api, errorText } from '../api';
import { lsKey } from '../session';
import { h } from '../ui';
import { tickerOf } from './watchlist';

export const COMPANY_PANEL_ID = 'openticker.company';

registerIcon(
    'pc-building',
    '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21V5.5L12 3v18M12 8l8 2.5V21M2.5 21h19M7 8h2M7 11.5h2M7 15h2M15 13h2M15 16.5h2"/></svg>',
);

// ── data shapes (see data/app/fundamentals.py) ──────────────────────────────────────

type Num = number | null;
interface Unsupported {
    unsupported?: string;
}
interface Overview extends Unsupported {
    symbol: string;
    name: string;
    type: string;
    exchange: string | null;
    currency: string | null;
    financialCurrency: string | null;
    profile: {
        sector: string | null;
        industry: string | null;
        country: string | null;
        city: string | null;
        website: string | null;
        irWebsite: string | null;
        employees: number | null;
        summary: string | null;
        officers: { name: string; title: string | null; age: number | null; pay: Num }[];
    };
    stats: Record<string, number>;
    events: { nextEarnings: string[]; exDividend: string | null; dividendDate: string | null; mostRecentQuarter: string | null };
    consensus: Consensus;
}
interface Consensus {
    key: string | null;
    mean: Num;
    analysts: number | null;
    targetMean: Num;
    targetHigh: Num;
    targetLow: Num;
    price: Num;
}
interface Row {
    key: string;
    label: string;
    kind: 'money' | 'perShare' | 'shares' | 'pct';
    values: Num[];
}
interface Statement extends Unsupported {
    statement: string;
    period: string;
    currency: string | null;
    columns: string[];
    rows: Row[];
    more: Row[];
}
interface Est {
    period: string;
    label: string;
    analysts: number | null;
    avg: Num;
    low: Num;
    high: Num;
    yearAgo: Num;
    growth: Num;
}
interface Analysis extends Unsupported {
    currency: string | null;
    financialCurrency: string | null;
    consensus: Consensus | null;
    targets: Record<string, Num> | null;
    recommendations: { period: string; strongBuy: number; buy: number; hold: number; sell: number; strongSell: number }[] | null;
    upgrades: { date: string; firm: string; to: string | null; from: string | null; action: string | null; target: Num; priorTarget: Num }[] | null;
    earningsEstimate: Est[] | null;
    revenueEstimate: Est[] | null;
    epsTrend: { period: string; label: string; current: Num; d7: Num; d30: Num; d60: Num; d90: Num }[] | null;
    epsRevisions: { period: string; label: string; up7: number | null; up30: number | null; down7: number | null; down30: number | null }[] | null;
    earningsHistory: { date: string; estimate: Num; actual: Num; surprise: Num }[] | null;
    growth: { period: string; label: string; stock: Num; index: Num }[] | null;
}
interface Filing {
    form: string;
    category: string;
    date: string | null;
    reportDate: string | null;
    description: string;
    url: string;
    indexUrl: string;
}
interface Filings extends Unsupported {
    source: 'sec' | null;
    cik?: number;
    company?: string;
    secTicker?: string;
    matchedBy?: 'ticker' | 'name';
    companyUrl?: string;
    filings: Filing[];
    links: { label: string; url: string }[];
    note?: string;
}

// ── formatting ──────────────────────────────────────────────────────────────────────

const NA = '—';

function compact(v: Num | undefined, digits = 2): string {
    if (v == null || !Number.isFinite(v)) return NA;
    const a = Math.abs(v);
    const [d, s] = a >= 1e12 ? [1e12, 'T'] : a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : a >= 1e4 ? [1e3, 'K'] : [1, ''];
    return (v / d).toLocaleString('en-US', { minimumFractionDigits: s ? digits : 0, maximumFractionDigits: digits }) + s;
}
const fixed = (v: Num | undefined, digits = 2): string =>
    v == null || !Number.isFinite(v) ? NA : v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pct = (v: Num | undefined, digits = 1): string => (v == null || !Number.isFinite(v) ? NA : `${(v * 100).toFixed(digits)}%`);
const signedPct = (v: Num | undefined): string => (v == null || !Number.isFinite(v) ? NA : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
const tone = (v: Num | undefined): string => (v == null ? '' : v > 0 ? 'is-up' : v < 0 ? 'is-down' : '');

function niceDate(iso: string | null | undefined): string {
    if (!iso) return NA;
    const d = new Date(`${iso}T00:00:00Z`);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function periodLabel(col: string, period: string): string {
    if (col === 'TTM') return 'TTM';
    const d = new Date(`${col}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return col;
    if (period === 'annual') {
        // A fiscal year ending in January–March mostly belongs to the previous year (FY2024 ends Jan 2025).
        return d.getUTCMonth() <= 2 ? `FY${d.getUTCFullYear() - 1}` : String(d.getUTCFullYear());
    }
    return `${d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })} '${String(d.getUTCFullYear()).slice(2)}`;
}

function cell(row: Row, v: Num): string {
    if (row.kind === 'pct') return pct(v);
    if (row.kind === 'perShare') return fixed(v);
    return compact(v);
}

const link = (href: string, text: string, cls = 'pc-co-link'): HTMLAnchorElement =>
    h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: cls }, text);

const section = (title: string, ...children: (Node | null)[]): HTMLElement =>
    h('section', { class: 'pc-co-section' }, h('h3', {}, title), ...children);

function statGrid(items: [string, string, string?][]): HTMLElement | null {
    const shown = items.filter(([, v]) => v !== NA);
    if (!shown.length) return null;
    return h(
        'dl',
        { class: 'pc-co-stats' },
        ...shown.flatMap(([k, v, cls]) => [h('dt', {}, k), h('dd', { class: cls ?? '' }, v)]),
    );
}

function table(head: string[], rows: (string | Node)[][], opts: { cls?: string; firstWide?: boolean } = {}): HTMLElement {
    return h(
        'div',
        { class: 'pc-co-tablewrap' },
        h(
            'table',
            { class: `pc-co-table ${opts.cls ?? ''}` },
            h('thead', {}, h('tr', {}, ...head.map((t) => h('th', {}, t)))),
            h('tbody', {}, ...rows.map((r) => h('tr', {}, ...r.map((c) => (typeof c === 'string' ? h('td', {}, c) : h('td', {}, c)))))),
        ),
    );
}

// ── panel ───────────────────────────────────────────────────────────────────────────

type Tab = 'overview' | 'financials' | 'analysis' | 'filings';
const TABS: [Tab, string][] = [
    ['overview', 'Overview'],
    ['financials', 'Financials'],
    ['analysis', 'Analysis'],
    ['filings', 'Filings'],
];
const STATEMENTS: [string, string][] = [
    ['income', 'Income'],
    ['balance', 'Balance sheet'],
    ['cashflow', 'Cash flow'],
];
const CHART_ROWS: Record<string, [string, string]> = {
    income: ['TotalRevenue', 'NetIncome'],
    balance: ['TotalAssets', 'TotalLiabilitiesNetMinorityInterest'],
    cashflow: ['OperatingCashFlow', 'FreeCashFlow'],
};
const FILING_FILTERS: [string, string][] = [
    ['all', 'All'],
    ['annual', 'Annual'],
    ['quarterly', 'Quarterly'],
    ['current', 'Current'],
    ['insider', 'Insider'],
    ['ownership', 'Ownership'],
    ['other', 'Other'],
];

class CompanyPanel {
    readonly root = h('div', { class: 'pc-co' });
    private head = h('div', { class: 'pc-co-head' });
    private tabsEl = h('div', { class: 'pc-co-tabs', role: 'tablist' });
    private body = h('div', { class: 'pc-co-body' });
    private ticker = '';
    private visible = false;
    private stale = true;
    private seq = 0;
    private tab: Tab = (localStorage.getItem(lsKey('co.tab')) as Tab) || 'overview';
    private statement = localStorage.getItem(lsKey('co.statement')) || 'income';
    private period = localStorage.getItem(lsKey('co.period')) || 'annual';
    private filingFilter = 'all';
    private showAllRows = false;
    private cache = new Map<string, { at: number; data: Promise<unknown> }>();

    constructor(private ctx: WidgetContext) {
        for (const [id, label] of TABS) {
            this.tabsEl.append(
                h('button', { class: 'pc-co-tab', role: 'tab', 'data-tab': id, onclick: () => this.setTab(id) }, label),
            );
        }
        this.root.append(this.head, this.tabsEl, this.body);
        if (!TABS.some(([t]) => t === this.tab)) this.tab = 'overview';
        this.markTabs();
    }

    setVisible(v: boolean): void {
        this.visible = v;
        if (v && this.stale) this.render();
    }

    onMarket(): void {
        const t = tickerOf(this.ctx.symbol || '');
        if (t === this.ticker) return;
        this.ticker = t;
        this.filingFilter = 'all';
        this.showAllRows = false;
        this.stale = true;
        if (this.visible) this.render();
    }

    private setTab(tab: Tab): void {
        this.tab = tab;
        localStorage.setItem(lsKey('co.tab'), tab);
        this.markTabs();
        this.render();
    }

    private markTabs(): void {
        for (const b of this.tabsEl.querySelectorAll<HTMLElement>('.pc-co-tab')) {
            const on = b.dataset.tab === this.tab;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-selected', String(on));
        }
    }

    /** Fetch with a 15-minute client cache (the server caches for hours). */
    private get<T>(what: 'overview' | 'financials' | 'analysis' | 'filings', params: Record<string, string> = {}): Promise<T> {
        const key = `${what}|${this.ticker}|${JSON.stringify(params)}`;
        const hit = this.cache.get(key);
        if (hit && Date.now() - hit.at < 15 * 60_000) return hit.data as Promise<T>;
        const data = api.fundamentals<T>(what, { symbol: this.ticker, ...params });
        data.catch(() => this.cache.delete(key));
        this.cache.set(key, { at: Date.now(), data });
        if (this.cache.size > 80) this.cache.delete(this.cache.keys().next().value as string);
        return data;
    }

    private async render(): Promise<void> {
        this.stale = false;
        const seq = ++this.seq;
        const ticker = this.ticker;
        if (!ticker) {
            this.head.replaceChildren();
            this.body.replaceChildren(h('div', { class: 'pc-co-empty' }, 'Open a chart to see company information.'));
            return;
        }
        this.head.replaceChildren(h('div', { class: 'pc-co-name' }, ticker));
        this.body.replaceChildren(h('div', { class: 'pc-co-loading' }, 'Loading…'));
        try {
            const ov = await this.get<Overview>('overview');
            if (seq !== this.seq) return;
            this.renderHead(ov);
            if (ov.unsupported) {
                this.body.replaceChildren(h('div', { class: 'pc-co-empty' }, ov.unsupported));
                return;
            }
            let content: HTMLElement;
            if (this.tab === 'overview') content = this.overview(ov);
            else if (this.tab === 'financials') content = await this.financials(ov);
            else if (this.tab === 'analysis') content = this.analysis(ov, await this.get<Analysis>('analysis'));
            else content = this.filings(ov, await this.get<Filings>('filings'));
            if (seq !== this.seq) return;
            this.body.replaceChildren(content);
        } catch (e) {
            if (seq !== this.seq) return;
            this.body.replaceChildren(
                h('div', { class: 'pc-co-empty' }, `Couldn't load company data for ${ticker}: ${errorText(e)}`),
                h('button', { class: 'pc-btn', onclick: () => this.render() }, 'Try again'),
            );
        }
    }

    private renderHead(ov: Overview): void {
        const sub = [ov.symbol, ov.exchange, ov.currency].filter(Boolean).join(' · ');
        const sector = [ov.profile?.sector, ov.profile?.industry].filter(Boolean).join(' · ');
        this.head.replaceChildren(
            h('div', { class: 'pc-co-name', title: ov.name }, ov.name || ov.symbol),
            h('div', { class: 'pc-co-sub' }, sub),
            ...(sector ? [h('div', { class: 'pc-co-sub' }, sector)] : []),
        );
    }

    // ── Overview ──
    private overview(ov: Overview): HTMLElement {
        const s = ov.stats;
        const qc = ov.currency ? ` ${ov.currency}` : '';
        const fc = ov.financialCurrency ? ` ${ov.financialCurrency}` : '';
        const money = (k: string, cur: string) => (s[k] != null ? compact(s[k]) + cur : NA);
        const out = h('div', { class: 'pc-co-page' });

        const ev = ov.events;
        const events = statGrid([
            ['Next earnings', ev.nextEarnings.length ? ev.nextEarnings.map(niceDate).join(' – ') : NA],
            ['Ex-dividend date', ev.exDividend ? niceDate(ev.exDividend) : NA],
            ['Dividend paid', ev.dividendDate ? niceDate(ev.dividendDate) : NA],
            ['Latest quarter', ev.mostRecentQuarter ? niceDate(ev.mostRecentQuarter) : NA],
        ]);
        if (events) out.append(section('Upcoming & recent', events));

        const groups: [string, [string, string, string?][]][] = [
            ['Valuation', [
                ['Market cap', money('marketCap', qc)],
                ['Enterprise value', money('enterpriseValue', qc)],
                ['P/E (TTM)', fixed(s.trailingPE)],
                ['Forward P/E', fixed(s.forwardPE)],
                ['PEG ratio', fixed(s.trailingPegRatio)],
                ['Price / sales', fixed(s.priceToSalesTrailing12Months)],
                ['Price / book', fixed(s.priceToBook)],
                ['EV / EBITDA', fixed(s.enterpriseToEbitda)],
            ]],
            ['Profitability', [
                ['Gross margin', pct(s.grossMargins)],
                ['Operating margin', pct(s.operatingMargins)],
                ['Net margin', pct(s.profitMargins)],
                ['Return on equity', pct(s.returnOnEquity)],
                ['Return on assets', pct(s.returnOnAssets)],
            ]],
            ['Growth (latest quarter, y/y)', [
                ['Revenue', signedPct(s.revenueGrowth), tone(s.revenueGrowth)],
                ['Earnings', signedPct(s.earningsGrowth ?? s.earningsQuarterlyGrowth), tone(s.earningsGrowth ?? s.earningsQuarterlyGrowth)],
            ]],
            ['Income & cash (TTM)', [
                ['Revenue', money('totalRevenue', fc)],
                ['EBITDA', money('ebitda', fc)],
                ['Net income', money('netIncomeToCommon', fc)],
                ['Operating cash flow', money('operatingCashflow', fc)],
                ['Free cash flow', money('freeCashflow', fc)],
            ]],
            ['Balance sheet', [
                ['Total cash', money('totalCash', fc)],
                ['Total debt', money('totalDebt', fc)],
                ['Debt / equity', fixed(s.debtToEquity)],
                ['Current ratio', fixed(s.currentRatio)],
                ['Quick ratio', fixed(s.quickRatio)],
                ['Book value / share', s.bookValue != null ? fixed(s.bookValue) + fc : NA],
            ]],
            ['Per share', [
                ['EPS (TTM)', s.trailingEps != null ? fixed(s.trailingEps) + fc : NA],
                ['Forward EPS', s.forwardEps != null ? fixed(s.forwardEps) + fc : NA],
                ['Revenue / share', s.revenuePerShare != null ? fixed(s.revenuePerShare) + fc : NA],
            ]],
            ['Dividends', [
                ['Annual dividend', s.dividendRate != null ? fixed(s.dividendRate) + qc : s.trailingAnnualDividendRate != null ? fixed(s.trailingAnnualDividendRate) + qc : NA],
                ['Dividend yield', pct(s.dividendYield, 2)],
                ['5-year avg. yield', pct(s.fiveYearAvgDividendYield, 2)],
                ['Payout ratio', pct(s.payoutRatio)],
            ]],
            ['Trading', [
                ['52-week high', s.fiftyTwoWeekHigh != null ? fixed(s.fiftyTwoWeekHigh) : NA],
                ['52-week low', s.fiftyTwoWeekLow != null ? fixed(s.fiftyTwoWeekLow) : NA],
                ['50-day average', s.fiftyDayAverage != null ? fixed(s.fiftyDayAverage) : NA],
                ['200-day average', s.twoHundredDayAverage != null ? fixed(s.twoHundredDayAverage) : NA],
                ['Beta (5y)', fixed(s.beta)],
                ['Avg. volume', compact(s.averageVolume)],
                ['Shares outstanding', compact(s.sharesOutstanding)],
                ['Float', compact(s.floatShares)],
                ['Held by insiders', pct(s.heldPercentInsiders)],
                ['Held by institutions', pct(s.heldPercentInstitutions)],
                ['Short % of float', pct(s.shortPercentOfFloat)],
            ]],
        ];
        for (const [title, items] of groups) {
            const grid = statGrid(items);
            if (grid) out.append(section(title, grid));
        }

        const p = ov.profile;
        const about = h('div', { class: 'pc-co-about' });
        if (p?.summary) {
            const text = h('p', { class: 'pc-co-summary is-clamped' }, p.summary);
            about.append(text);
            if (p.summary.length > 320) {
                const more = h('button', { class: 'pc-co-more' }, 'Show more');
                more.addEventListener('click', () => {
                    const clamped = text.classList.toggle('is-clamped');
                    more.textContent = clamped ? 'Show more' : 'Show less';
                });
                about.append(more);
            }
        }
        const facts = statGrid([
            ['Sector', p?.sector ?? NA],
            ['Industry', p?.industry ?? NA],
            ['Headquarters', [p?.city, p?.country].filter(Boolean).join(', ') || NA],
            ['Employees', p?.employees != null ? p.employees.toLocaleString('en-US') : NA],
        ]);
        if (facts) about.append(facts);
        const links = h('div', { class: 'pc-co-links' });
        if (p?.website) links.append(link(p.website, new URL(p.website).hostname.replace(/^www\./, '')));
        if (p?.irWebsite) links.append(link(p.irWebsite, 'Investor relations'));
        if (links.childElementCount) about.append(links);
        if (about.childElementCount) out.append(section('About', about));

        if (p?.officers?.length) {
            out.append(
                section(
                    'Key people',
                    h(
                        'ul',
                        { class: 'pc-co-people' },
                        ...p.officers.map((o) =>
                            h('li', {}, h('span', { class: 'pc-co-person' }, o.name), h('span', { class: 'pc-co-muted' }, o.title ?? '')),
                        ),
                    ),
                ),
            );
        }
        out.append(h('div', { class: 'pc-co-source' }, 'Source: Yahoo Finance. Figures may be delayed or incomplete.'));
        return out;
    }

    // ── Financials ──
    private async financials(ov: Overview): Promise<HTMLElement> {
        if (ov.type === 'fund') return h('div', { class: 'pc-co-empty' }, 'Funds don’t publish company financial statements.');
        const st = await this.get<Statement>('financials', { statement: this.statement, period: this.period });
        const out = h('div', { class: 'pc-co-page' });
        const seg = (items: [string, string][], current: string, pick: (v: string) => void) =>
            h(
                'div',
                { class: 'pc-co-seg' },
                ...items.map(([v, label]) =>
                    h('button', { class: v === current ? 'is-active' : '', onclick: () => pick(v) }, label),
                ),
            );
        out.append(
            h(
                'div',
                { class: 'pc-co-controls' },
                seg(STATEMENTS, this.statement, (v) => {
                    this.statement = v;
                    localStorage.setItem(lsKey('co.statement'), v);
                    this.render();
                }),
                seg([['annual', 'Annual'], ['quarterly', 'Quarterly']], this.period, (v) => {
                    this.period = v;
                    localStorage.setItem(lsKey('co.period'), v);
                    this.render();
                }),
            ),
        );
        if (st.unsupported) {
            out.append(h('div', { class: 'pc-co-empty' }, st.unsupported));
            return out;
        }
        if (!st.rows.length && !st.more.length) {
            out.append(h('div', { class: 'pc-co-empty' }, 'No statement data published for this company.'));
            return out;
        }
        const cols = st.columns.map((c) => periodLabel(c, st.period));
        const chart = this.barChart(st, cols);
        if (chart) out.append(chart);

        const rows = this.showAllRows ? [...st.rows, ...st.more] : st.rows;
        const body = rows.map((r) => {
            const tr = h('tr', { class: r.kind === 'pct' ? 'is-derived' : '' }, h('th', { scope: 'row', title: r.label }, r.label));
            r.values.forEach((v, i) => {
                // Change vs the previous column, as a tooltip (not for the TTM column).
                const prev = i > 0 && st.columns[i] !== 'TTM' ? r.values[i - 1] : null;
                const chg = v != null && prev != null && prev !== 0 && r.kind !== 'pct' ? (v - prev) / Math.abs(prev) : null;
                tr.append(
                    h(
                        'td',
                        { class: `${v != null && v < 0 ? 'is-down' : ''} ${st.columns[i] === 'TTM' ? 'is-ttm' : ''}`, title: chg != null ? `${signedPct(chg)} vs previous` : '' },
                        cell(r, v),
                    ),
                );
            });
            return tr;
        });
        out.append(
            h(
                'div',
                { class: 'pc-co-tablewrap' },
                h(
                    'table',
                    { class: 'pc-co-table pc-co-fin' },
                    h('thead', {}, h('tr', {}, h('th', {}, ''), ...cols.map((c) => h('th', {}, c)))),
                    h('tbody', {}, ...body),
                ),
            ),
        );
        if (st.more.length) {
            const btn = h('button', { class: 'pc-co-more' }, this.showAllRows ? 'Show key lines only' : `Show all line items (${st.rows.length + st.more.length})`);
            btn.addEventListener('click', () => {
                this.showAllRows = !this.showAllRows;
                this.render();
            });
            out.append(btn);
        }
        out.append(
            h(
                'div',
                { class: 'pc-co-source' },
                `Figures in ${st.currency ?? 'reporting currency'}${st.columns.includes('TTM') ? ' · TTM = trailing twelve months' : ''} · Hover a value for the change vs the previous period · Source: Yahoo Finance`,
            ),
        );
        return out;
    }

    /** Two headline lines as grouped bars (negative values hang below the axis). */
    private barChart(st: Statement, cols: string[]): HTMLElement | null {
        const [ka, kb] = CHART_ROWS[st.statement] ?? [];
        const all = [...st.rows, ...st.more];
        const a = all.find((r) => r.key === ka);
        const b = all.find((r) => r.key === kb);
        if (!a) return null;
        const series = [a, b].filter((r): r is Row => !!r);
        const values = series.flatMap((r) => r.values).filter((v): v is number => v != null);
        if (!values.length) return null;
        const max = Math.max(0, ...values);
        const min = Math.min(0, ...values);
        const span = max - min || 1;
        const W = 360;
        const H = 120;
        const pad = 14;
        const n = cols.length;
        const slot = W / n;
        const bw = Math.min(22, (slot - 10) / series.length);
        const y = (v: number) => pad + ((max - v) / span) * (H - 2 * pad);
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('viewBox', `0 0 ${W} ${H + 16}`);
        svg.setAttribute('class', 'pc-co-chart');
        const add = (tag: string, attrs: Record<string, string | number>, text?: string) => {
            const el = document.createElementNS(svgNS, tag);
            for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
            if (text) el.textContent = text;
            svg.appendChild(el);
            return el;
        };
        add('line', { x1: 0, x2: W, y1: y(0), y2: y(0), class: 'pc-co-axis' });
        cols.forEach((label, i) => {
            const x0 = i * slot + (slot - bw * series.length) / 2;
            series.forEach((r, j) => {
                const v = r.values[i];
                if (v == null) return;
                const top = Math.min(y(v), y(0));
                const rect = add('rect', {
                    x: x0 + j * bw,
                    y: top,
                    width: Math.max(1, bw - 2),
                    height: Math.max(1, Math.abs(y(v) - y(0))),
                    rx: 1.5,
                    class: `pc-co-bar pc-co-bar-${j}${v < 0 ? ' is-neg' : ''}`,
                });
                const t = document.createElementNS(svgNS, 'title');
                t.textContent = `${r.label} ${label}: ${cell(r, v)}`;
                rect.appendChild(t);
            });
            add('text', { x: i * slot + slot / 2, y: H + 12, 'text-anchor': 'middle', class: 'pc-co-tick' }, label);
        });
        const legend = h(
            'div',
            { class: 'pc-co-legend' },
            ...series.map((r, j) => h('span', {}, h('i', { class: `pc-co-swatch pc-co-bar-${j}` }), r.label)),
        );
        return h('div', { class: 'pc-co-chartbox' }, legend, svg as unknown as HTMLElement);
    }

    // ── Analysis ──
    private analysis(ov: Overview, an: Analysis): HTMLElement {
        const out = h('div', { class: 'pc-co-page' });
        if (an.unsupported) return h('div', { class: 'pc-co-empty' }, an.unsupported);
        const cur = an.currency ? ` ${an.currency}` : '';
        const eps = an.financialCurrency ? ` ${an.financialCurrency}` : '';
        const c = an.consensus ?? ov.consensus;

        // Rating
        const latest = an.recommendations?.find((r) => r.period === '0m') ?? an.recommendations?.[0];
        const total = latest ? latest.strongBuy + latest.buy + latest.hold + latest.sell + latest.strongSell : 0;
        if (c?.key || total) {
            const label = (c?.key ?? '').replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()) || NA;
            const box = h(
                'div',
                { class: 'pc-co-rating' },
                h('div', { class: `pc-co-rating-label is-${(c?.key ?? 'none').replace(/_/g, '-')}` }, label),
                h(
                    'div',
                    { class: 'pc-co-muted' },
                    [c?.mean != null ? `score ${c.mean.toFixed(2)} (1 = strong buy, 5 = sell)` : '', c?.analysts ? `${c.analysts} analysts` : '']
                        .filter(Boolean)
                        .join(' · '),
                ),
            );
            const parts = h('div', {});
            if (latest && total) {
                parts.append(this.recBar(latest, total));
                const trend = (an.recommendations ?? []).slice().reverse();
                if (trend.length > 1) {
                    parts.append(
                        table(
                            ['Month', 'Strong buy', 'Buy', 'Hold', 'Sell', 'Strong sell'],
                            trend.map((r) => [
                                r.period === '0m' ? 'This month' : `${r.period.replace('-', '').replace('m', '')} mo ago`,
                                String(r.strongBuy),
                                String(r.buy),
                                String(r.hold),
                                String(r.sell),
                                String(r.strongSell),
                            ]),
                            { cls: 'is-compact' },
                        ),
                    );
                }
            }
            out.append(section('Analyst rating', box, parts));
        }

        // Price target
        const t = an.targets ?? {};
        const lo = t.low ?? c?.targetLow;
        const hi = t.high ?? c?.targetHigh;
        const mean = t.mean ?? c?.targetMean;
        const price = t.current ?? c?.price;
        if (mean != null && lo != null && hi != null) {
            const range = h('div', { class: 'pc-co-range' });
            const minV = Math.min(lo, price ?? lo);
            const maxV = Math.max(hi, price ?? hi);
            const at = (v: number) => `${((v - minV) / (maxV - minV || 1)) * 100}%`;
            range.append(
                h('div', { class: 'pc-co-range-track', style: `left:${at(lo)};right:${100 - parseFloat(at(hi))}%` }),
                h('div', { class: 'pc-co-range-mark is-mean', style: `left:${at(mean)}`, title: `Average target ${fixed(mean)}` }),
            );
            if (price != null) range.append(h('div', { class: 'pc-co-range-mark is-price', style: `left:${at(price)}`, title: `Price ${fixed(price)}` }));
            const upside = price ? mean / price - 1 : null;
            out.append(
                section(
                    '12-month price target',
                    range,
                    h('div', { class: 'pc-co-range-legend' }, h('span', {}, `Low ${fixed(lo)}`), h('span', {}, `High ${fixed(hi)}`)),
                    statGrid([
                        ['Average target', fixed(mean) + cur],
                        ['Median target', t.median != null ? fixed(t.median) + cur : NA],
                        ['Current price', price != null ? fixed(price) + cur : NA],
                        ['Upside to average', signedPct(upside), tone(upside)],
                    ]),
                ),
            );
        }

        // Earnings surprises
        const hist = (an.earningsHistory ?? []).filter((r) => r.actual != null || r.estimate != null);
        if (hist.length) {
            out.append(
                section(
                    'Earnings: reported vs. expected EPS',
                    table(
                        ['Quarter', 'Estimate', 'Reported', 'Surprise'],
                        hist
                            .slice()
                            .reverse()
                            .map((r) => [
                                niceDate(r.date),
                                fixed(r.estimate),
                                fixed(r.actual),
                                h('span', { class: tone(r.surprise) }, signedPct(r.surprise)),
                            ]),
                    ),
                ),
            );
        }

        const estTable = (rows: Est[], money: boolean) =>
            table(
                ['Period', 'Average', 'Low', 'High', 'Year ago', 'Growth', 'Analysts'],
                rows.map((r) => [
                    r.label,
                    money ? compact(r.avg) : fixed(r.avg),
                    money ? compact(r.low) : fixed(r.low),
                    money ? compact(r.high) : fixed(r.high),
                    money ? compact(r.yearAgo) : fixed(r.yearAgo),
                    h('span', { class: tone(r.growth) }, signedPct(r.growth)),
                    r.analysts != null ? String(r.analysts) : NA,
                ]),
            );
        if (an.earningsEstimate?.length) out.append(section(`EPS estimates${eps}`, estTable(an.earningsEstimate, false)));
        if (an.revenueEstimate?.length) out.append(section(`Revenue estimates${eps}`, estTable(an.revenueEstimate, true)));

        if (an.epsTrend?.length) {
            const rev = new Map((an.epsRevisions ?? []).map((r) => [r.period, r]));
            out.append(
                section(
                    'EPS estimate trend & revisions',
                    table(
                        ['Period', 'Now', '7 d ago', '30 d ago', '90 d ago', 'Up / down (30 d)'],
                        an.epsTrend.map((r) => {
                            const v = rev.get(r.period);
                            return [
                                r.label,
                                fixed(r.current),
                                fixed(r.d7),
                                fixed(r.d30),
                                fixed(r.d90),
                                v ? `${v.up30 ?? 0} / ${v.down30 ?? 0}` : NA,
                            ];
                        }),
                    ),
                ),
            );
        }
        if (an.growth?.some((g) => g.stock != null)) {
            out.append(
                section(
                    'Growth estimates',
                    table(
                        ['Period', ov.symbol, 'S&P 500'],
                        an.growth.filter((g) => g.stock != null || g.index != null).map((g) => [g.label, signedPct(g.stock), signedPct(g.index)]),
                    ),
                ),
            );
        }
        if (an.upgrades?.length) {
            const ACTION: Record<string, string> = { up: 'Upgrade', down: 'Downgrade', init: 'Initiated', main: 'Maintained', reit: 'Reiterated' };
            out.append(
                section(
                    'Upgrades & downgrades',
                    table(
                        ['Date', 'Firm', 'Action', 'Rating', 'Target'],
                        an.upgrades.map((u) => [
                            niceDate(u.date),
                            u.firm,
                            h('span', { class: u.action === 'up' ? 'is-up' : u.action === 'down' ? 'is-down' : '' }, ACTION[u.action ?? ''] ?? u.action ?? ''),
                            u.from && u.from !== u.to ? `${u.from} → ${u.to ?? ''}` : u.to ?? '',
                            u.target != null ? (u.priorTarget && u.priorTarget !== u.target ? `${fixed(u.priorTarget)} → ${fixed(u.target)}` : fixed(u.target)) : NA,
                        ]),
                    ),
                ),
            );
        }
        if (!out.childElementCount) return h('div', { class: 'pc-co-empty' }, `No analyst coverage found for ${ov.symbol}.`);
        out.append(
            h('div', { class: 'pc-co-source' }, 'Source: Yahoo Finance (consensus of the analysts it tracks). Not investment advice.'),
        );
        return out;
    }

    private recBar(r: { strongBuy: number; buy: number; hold: number; sell: number; strongSell: number }, total: number): HTMLElement {
        const parts: [string, number, string][] = [
            ['Strong buy', r.strongBuy, 'sb'],
            ['Buy', r.buy, 'b'],
            ['Hold', r.hold, 'h'],
            ['Sell', r.sell, 's'],
            ['Strong sell', r.strongSell, 'ss'],
        ];
        return h(
            'div',
            { class: 'pc-co-recs' },
            h(
                'div',
                { class: 'pc-co-recbar' },
                ...parts.filter(([, n]) => n > 0).map(([label, n, k]) => h('span', { class: `is-${k}`, style: `flex:${n}`, title: `${label}: ${n}` }, String(n))),
            ),
            h(
                'div',
                { class: 'pc-co-reclegend' },
                ...parts.map(([label, n, k]) => h('span', {}, h('i', { class: `pc-co-swatch is-${k}` }), `${label} ${n}`)),
            ),
            h('div', { class: 'pc-co-muted' }, `${total} ratings this month`),
        );
    }

    // ── Filings ──
    private filings(ov: Overview, f: Filings): HTMLElement {
        const out = h('div', { class: 'pc-co-page' });
        if (f.unsupported) return h('div', { class: 'pc-co-empty' }, f.unsupported);
        if (f.source === 'sec' && f.filings.length) {
            const head = h(
                'div',
                { class: 'pc-co-muted pc-co-filings-head' },
                'SEC EDGAR · ',
                f.companyUrl ? link(f.companyUrl, f.company ?? 'company page') : f.company ?? '',
                f.matchedBy === 'name' ? ` — the company's US listing (${f.secTicker})` : '',
            );
            const chips = h(
                'div',
                { class: 'pc-co-chips' },
                ...FILING_FILTERS.map(([v, label]) => {
                    const n = v === 'all' ? f.filings.length : f.filings.filter((x) => this.filingGroup(x) === v).length;
                    if (v !== 'all' && !n) return null;
                    return h(
                        'button',
                        {
                            class: v === this.filingFilter ? 'is-active' : '',
                            onclick: () => {
                                this.filingFilter = v;
                                this.render();
                            },
                        },
                        `${label} ${n}`,
                    );
                }),
            );
            const list = f.filings.filter((x) => this.filingFilter === 'all' || this.filingGroup(x) === this.filingFilter);
            const ul = h('ul', { class: 'pc-co-filings' });
            const show = (from: number) => {
                for (const x of list.slice(from, from + 60)) {
                    ul.append(
                        h(
                            'li',
                            {},
                            h('span', { class: 'pc-co-filing-date' }, niceDate(x.date)),
                            h('span', { class: `pc-co-form is-${x.category}` }, x.form),
                            h(
                                'span',
                                { class: 'pc-co-filing-desc' },
                                link(x.url, x.description || x.form),
                                x.reportDate ? h('span', { class: 'pc-co-muted' }, ` · period ${niceDate(x.reportDate)}`) : null,
                            ),
                        ),
                    );
                }
            };
            show(0);
            out.append(section('Filings', head, chips, ul));
            if (list.length > 60) {
                const more = h('button', { class: 'pc-co-more' }, `Show more (${list.length - 60})`);
                let shown = 60;
                more.addEventListener('click', () => {
                    show(shown);
                    shown += 60;
                    if (shown >= list.length) more.remove();
                    else more.textContent = `Show more (${list.length - shown})`;
                });
                out.append(more);
            }
        } else {
            out.append(
                section(
                    'Filings',
                    h(
                        'p',
                        { class: 'pc-co-muted' },
                        f.note ??
                            `${ov.name} has no filings with the US SEC. Companies listed in the Nordics and Canada publish their reports and stock exchange announcements through their exchange:`,
                    ),
                ),
            );
        }
        const links = [...f.links];
        if (ov.profile?.irWebsite) links.unshift({ label: `${ov.name} — investor relations`, url: ov.profile.irWebsite });
        else if (ov.profile?.website) links.unshift({ label: `${ov.name} — company website`, url: ov.profile.website });
        if (links.length) {
            out.append(
                section(
                    f.source === 'sec' ? 'Also see' : 'Official sources',
                    h('ul', { class: 'pc-co-linklist' }, ...links.map((l) => h('li', {}, link(l.url, l.label)))),
                ),
            );
        }
        return out;
    }

    private filingGroup(f: Filing): string {
        return ['annual', 'quarterly', 'current', 'insider', 'ownership'].includes(f.category) ? f.category : 'other';
    }
}

registerSidePanel({
    id: COMPANY_PANEL_ID,
    title: 'Company',
    icon: 'pc-building',
    order: 2,
    width: 420,
    resizable: true,
    minWidth: 320,
    maxWidth: 820,
    placement: 'column',
    mount: (ctx, body) => {
        const panel = new CompanyPanel(ctx);
        body.appendChild(panel.root);
        let off: (() => void) | undefined;
        const offPanels = ctx.panels.onDidChange(() => panel.setVisible(ctx.panels.openId() === COMPANY_PANEL_ID));
        return {
            onChart: (chart) => {
                off?.();
                off = chart.on('market:changed', () => panel.onMarket());
                panel.onMarket();
            },
            onOpen: () => panel.setVisible(true),
            destroy: () => {
                off?.();
                offPanels();
            },
        };
    },
});
