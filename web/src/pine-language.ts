// Pine Script syntax highlighting and completions for CodeMirror 6.

import { StreamLanguage, type StreamParser } from '@codemirror/language';
import { completeFromList, type Completion } from '@codemirror/autocomplete';

const KEYWORDS = new Set([
    'if', 'else', 'for', 'to', 'by', 'while', 'switch', 'var', 'varip', 'import', 'export',
    'method', 'type', 'enum', 'and', 'or', 'not', 'in', 'continue', 'break', 'as',
]);
const ATOMS = new Set(['true', 'false', 'na']);
const TYPES = new Set([
    'int', 'float', 'bool', 'string', 'color', 'line', 'label', 'box', 'table', 'linefill',
    'polyline', 'array', 'matrix', 'map', 'series', 'simple', 'const', 'chart.point',
]);
const NAMESPACES = new Set([
    'ta', 'math', 'str', 'request', 'strategy', 'input', 'color', 'array', 'matrix', 'map',
    'line', 'label', 'box', 'table', 'shape', 'location', 'size', 'display', 'barmerge',
    'syminfo', 'timeframe', 'session', 'ticker', 'chart', 'linefill', 'polyline', 'extend',
    'xloc', 'yloc', 'position', 'text', 'font', 'format', 'currency', 'dayofweek', 'order',
    'scale', 'adjustment', 'earnings', 'dividends', 'splits', 'runtime', 'log', 'plot', 'hline',
    'alert', 'barstate', 'backadjustment', 'settlement_as_close',
]);
const BUILTIN_VARS = new Set([
    'open', 'high', 'low', 'close', 'volume', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'bar_index',
    'last_bar_index', 'time', 'time_close', 'timenow', 'time_tradingday', 'year', 'month',
    'weekofyear', 'dayofmonth', 'hour', 'minute', 'second', 'last_bar_time',
]);
const BUILTIN_FUNCS = new Set([
    'indicator', 'strategy', 'library', 'plot', 'plotshape', 'plotchar', 'plotarrow',
    'plotcandle', 'plotbar', 'hline', 'fill', 'bgcolor', 'barcolor', 'alert', 'alertcondition',
    'nz', 'na', 'fixnan', 'timestamp', 'max_bars_back', 'int', 'float', 'bool', 'string',
]);

interface State {
    inString: string | null;
}

const parser: StreamParser<State> = {
    name: 'pine',
    startState: () => ({ inString: null }),
    token(stream, state) {
        if (state.inString) {
            const quote = state.inString;
            while (!stream.eol()) {
                const ch = stream.next();
                if (ch === '\\') stream.next();
                else if (ch === quote) {
                    state.inString = null;
                    break;
                }
            }
            return 'string';
        }
        if (stream.eatSpace()) return null;
        if (stream.match('//')) {
            stream.skipToEnd();
            return 'comment';
        }
        const ch = stream.peek();
        if (ch === '"' || ch === "'") {
            stream.next();
            state.inString = ch;
            return 'string';
        }
        if (stream.match(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?\b/)) return 'number';
        if (stream.match(/^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/)) return 'number';
        if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
            const word = stream.current();
            if (KEYWORDS.has(word)) return 'keyword';
            if (ATOMS.has(word)) return 'atom';
            if (TYPES.has(word)) return 'typeName';
            if (stream.peek() === '.' && NAMESPACES.has(word)) return 'namespace';
            if (BUILTIN_VARS.has(word)) return 'variableName.special';
            if (stream.match(/^\s*\(/, false)) {
                return BUILTIN_FUNCS.has(word) ? 'variableName.function.standard' : 'variableName.function';
            }
            return 'variableName';
        }
        if (stream.match(/^(:=|=>|==|!=|<=|>=|\+=|-=|\*=|\/=|%=|[-+*/%<>=?:])/)) return 'operator';
        stream.next();
        return null;
    },
    languageData: { commentTokens: { line: '//' } },
};

export const pineLanguage = StreamLanguage.define(parser);

const COMPLETIONS: Completion[] = [
    ...[...KEYWORDS].map((label) => ({ label, type: 'keyword' })),
    ...[...BUILTIN_VARS].map((label) => ({ label, type: 'variable' })),
    ...[...BUILTIN_FUNCS].map((label) => ({ label, type: 'function' })),
    ...[
        'ta.sma', 'ta.ema', 'ta.wma', 'ta.rma', 'ta.vwma', 'ta.hma', 'ta.rsi', 'ta.macd', 'ta.stoch',
        'ta.atr', 'ta.tr', 'ta.bb', 'ta.bbw', 'ta.cci', 'ta.mfi', 'ta.obv', 'ta.vwap', 'ta.supertrend',
        'ta.crossover', 'ta.crossunder', 'ta.cross', 'ta.highest', 'ta.lowest', 'ta.highestbars',
        'ta.lowestbars', 'ta.change', 'ta.mom', 'ta.roc', 'ta.stdev', 'ta.variance', 'ta.pivothigh',
        'ta.pivotlow', 'ta.valuewhen', 'ta.barssince', 'ta.cum', 'ta.dmi', 'ta.linreg', 'ta.percentrank',
        'ta.rising', 'ta.falling', 'ta.median', 'ta.sar', 'ta.kc', 'ta.wpr',
        'math.abs', 'math.max', 'math.min', 'math.round', 'math.floor', 'math.ceil', 'math.sqrt',
        'math.pow', 'math.log', 'math.exp', 'math.avg', 'math.sum', 'math.sign',
        'input.int', 'input.float', 'input.bool', 'input.string', 'input.color', 'input.source',
        'input.timeframe', 'input.symbol', 'input.session', 'input.price', 'input.time',
        'request.security', 'request.security_lower_tf',
        'strategy.entry', 'strategy.exit', 'strategy.close', 'strategy.close_all', 'strategy.order',
        'strategy.cancel', 'strategy.long', 'strategy.short', 'strategy.position_size',
        'strategy.percent_of_equity', 'strategy.fixed', 'strategy.cash',
        'color.new', 'color.rgb', 'color.red', 'color.green', 'color.blue', 'color.orange',
        'color.yellow', 'color.purple', 'color.aqua', 'color.teal', 'color.gray', 'color.white',
        'color.black', 'color.lime', 'color.maroon', 'color.navy', 'color.olive', 'color.silver',
        'color.fuchsia',
        'str.tostring', 'str.format', 'str.length', 'str.contains',
        'array.new_float', 'array.new_int', 'array.push', 'array.get', 'array.set', 'array.size',
        'array.shift', 'array.pop', 'array.sum', 'array.avg',
        'line.new', 'label.new', 'box.new', 'table.new', 'table.cell',
        'shape.triangleup', 'shape.triangledown', 'shape.circle', 'shape.cross', 'shape.labelup',
        'shape.labeldown', 'shape.arrowup', 'shape.arrowdown', 'location.abovebar',
        'location.belowbar', 'location.top', 'location.bottom', 'size.tiny', 'size.small',
        'size.normal', 'size.large', 'plot.style_line', 'plot.style_stepline', 'plot.style_histogram',
        'plot.style_columns', 'plot.style_circles', 'plot.style_area', 'barmerge.lookahead_off',
        'barmerge.lookahead_on', 'barmerge.gaps_off', 'barmerge.gaps_on', 'syminfo.tickerid',
        'syminfo.ticker', 'syminfo.currency', 'syminfo.mintick', 'timeframe.period',
        'timeframe.isintraday', 'timeframe.isdaily', 'barstate.islast', 'barstate.isconfirmed',
        'barstate.isfirst', 'barstate.isrealtime', 'display.all', 'display.none',
    ].map((label) => ({ label, type: 'function' })),
];

export const pineCompletions = pineLanguage.data.of({
    autocomplete: completeFromList(COMPLETIONS),
});
