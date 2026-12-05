"""Default symbol index, watchlist and example Pine scripts.

Tickers are Yahoo Finance tickers. The `prefix` is the listing venue shown in the chart
(TradingView style); it does not change which data is fetched.
"""

from __future__ import annotations

# (ticker, description, type, prefix)
SYMBOLS: list[tuple[str, str, str, str]] = [
    # --- Indices ---
    ("OSEBX.OL", "Oslo Børs Benchmark Index", "index", "OSL"),
    ("OBX.OL", "OBX Total Return Index", "index", "OSL"),
    ("^OMX", "OMX Stockholm 30", "index", "STO"),
    ("^OMXC25", "OMX Copenhagen 25", "index", "CPH"),
    ("^OMXH25", "OMX Helsinki 25", "index", "HEL"),
    ("^GSPC", "S&P 500", "index", "SP"),
    ("^NDX", "Nasdaq 100", "index", "NASDAQ"),
    ("^IXIC", "Nasdaq Composite", "index", "NASDAQ"),
    ("^DJI", "Dow Jones Industrial Average", "index", "DJ"),
    ("^RUT", "Russell 2000", "index", "RUSSELL"),
    ("^VIX", "CBOE Volatility Index", "index", "CBOE"),
    ("^GSPTSE", "S&P/TSX Composite", "index", "TSX"),
    ("^STOXX50E", "Euro Stoxx 50", "index", "STOXX"),
    ("^GDAXI", "DAX", "index", "XETR"),
    ("^FTSE", "FTSE 100", "index", "LSE"),
    ("^N225", "Nikkei 225", "index", "TSE"),
    # --- Norway ---
    ("EQNR.OL", "Equinor", "stock", "OSL"),
    ("DNB.OL", "DNB Bank", "stock", "OSL"),
    ("NHY.OL", "Norsk Hydro", "stock", "OSL"),
    ("TEL.OL", "Telenor", "stock", "OSL"),
    ("ORK.OL", "Orkla", "stock", "OSL"),
    ("YAR.OL", "Yara International", "stock", "OSL"),
    ("MOWI.OL", "Mowi", "stock", "OSL"),
    ("AKRBP.OL", "Aker BP", "stock", "OSL"),
    ("SALM.OL", "SalMar", "stock", "OSL"),
    ("KOG.OL", "Kongsberg Gruppen", "stock", "OSL"),
    ("AKER.OL", "Aker", "stock", "OSL"),
    ("SUBC.OL", "Subsea 7", "stock", "OSL"),
    ("GJF.OL", "Gjensidige Forsikring", "stock", "OSL"),
    ("STB.OL", "Storebrand", "stock", "OSL"),
    ("FRO.OL", "Frontline", "stock", "OSL"),
    ("VAR.OL", "Vår Energi", "stock", "OSL"),
    ("TOM.OL", "Tomra Systems", "stock", "OSL"),
    ("NOD.OL", "Nordic Semiconductor", "stock", "OSL"),
    ("SCATC.OL", "Scatec", "stock", "OSL"),
    ("NAS.OL", "Norwegian Air Shuttle", "stock", "OSL"),
    ("AUTO.OL", "AutoStore", "stock", "OSL"),
    ("KIT.OL", "Kitron", "stock", "OSL"),
    ("TGS.OL", "TGS", "stock", "OSL"),
    ("BAKKA.OL", "Bakkafrost", "stock", "OSL"),
    # --- Sweden ---
    ("VOLV-B.ST", "Volvo B", "stock", "STO"),
    ("ERIC-B.ST", "Ericsson B", "stock", "STO"),
    ("ATCO-A.ST", "Atlas Copco A", "stock", "STO"),
    ("INVE-B.ST", "Investor B", "stock", "STO"),
    ("SEB-A.ST", "SEB A", "stock", "STO"),
    ("SHB-A.ST", "Handelsbanken A", "stock", "STO"),
    ("SWED-A.ST", "Swedbank A", "stock", "STO"),
    ("HM-B.ST", "H&M B", "stock", "STO"),
    ("ABB.ST", "ABB", "stock", "STO"),
    ("AZN.ST", "AstraZeneca", "stock", "STO"),
    ("ASSA-B.ST", "Assa Abloy B", "stock", "STO"),
    ("SAND.ST", "Sandvik", "stock", "STO"),
    ("HEXA-B.ST", "Hexagon B", "stock", "STO"),
    ("EVO.ST", "Evolution", "stock", "STO"),
    ("SKF-B.ST", "SKF B", "stock", "STO"),
    ("ALFA.ST", "Alfa Laval", "stock", "STO"),
    ("SAAB-B.ST", "Saab B", "stock", "STO"),
    ("TELIA.ST", "Telia Company", "stock", "STO"),
    ("BOL.ST", "Boliden", "stock", "STO"),
    ("EQT.ST", "EQT", "stock", "STO"),
    # --- Denmark ---
    ("NOVO-B.CO", "Novo Nordisk B", "stock", "CPH"),
    ("MAERSK-B.CO", "A.P. Møller-Mærsk B", "stock", "CPH"),
    ("DSV.CO", "DSV", "stock", "CPH"),
    ("ORSTED.CO", "Ørsted", "stock", "CPH"),
    ("CARL-B.CO", "Carlsberg B", "stock", "CPH"),
    ("VWS.CO", "Vestas Wind Systems", "stock", "CPH"),
    ("DANSKE.CO", "Danske Bank", "stock", "CPH"),
    ("COLO-B.CO", "Coloplast B", "stock", "CPH"),
    ("GMAB.CO", "Genmab", "stock", "CPH"),
    ("PNDORA.CO", "Pandora", "stock", "CPH"),
    # --- Finland ---
    ("NOKIA.HE", "Nokia", "stock", "HEL"),
    ("NDA-FI.HE", "Nordea Bank", "stock", "HEL"),
    ("SAMPO.HE", "Sampo", "stock", "HEL"),
    ("KNEBV.HE", "Kone", "stock", "HEL"),
    ("NESTE.HE", "Neste", "stock", "HEL"),
    ("UPM.HE", "UPM-Kymmene", "stock", "HEL"),
    ("FORTUM.HE", "Fortum", "stock", "HEL"),
    ("WRT1V.HE", "Wärtsilä", "stock", "HEL"),
    # --- United States ---
    ("AAPL", "Apple", "stock", "NASDAQ"),
    ("MSFT", "Microsoft", "stock", "NASDAQ"),
    ("NVDA", "NVIDIA", "stock", "NASDAQ"),
    ("AMZN", "Amazon", "stock", "NASDAQ"),
    ("GOOGL", "Alphabet A", "stock", "NASDAQ"),
    ("META", "Meta Platforms", "stock", "NASDAQ"),
    ("TSLA", "Tesla", "stock", "NASDAQ"),
    ("AVGO", "Broadcom", "stock", "NASDAQ"),
    ("COST", "Costco", "stock", "NASDAQ"),
    ("NFLX", "Netflix", "stock", "NASDAQ"),
    ("AMD", "Advanced Micro Devices", "stock", "NASDAQ"),
    ("PLTR", "Palantir", "stock", "NASDAQ"),
    ("INTC", "Intel", "stock", "NASDAQ"),
    ("ADBE", "Adobe", "stock", "NASDAQ"),
    ("PEP", "PepsiCo", "stock", "NASDAQ"),
    ("BRK-B", "Berkshire Hathaway B", "stock", "NYSE"),
    ("JPM", "JPMorgan Chase", "stock", "NYSE"),
    ("V", "Visa", "stock", "NYSE"),
    ("MA", "Mastercard", "stock", "NYSE"),
    ("LLY", "Eli Lilly", "stock", "NYSE"),
    ("UNH", "UnitedHealth", "stock", "NYSE"),
    ("XOM", "Exxon Mobil", "stock", "NYSE"),
    ("ORCL", "Oracle", "stock", "NYSE"),
    ("JNJ", "Johnson & Johnson", "stock", "NYSE"),
    ("PG", "Procter & Gamble", "stock", "NYSE"),
    ("KO", "Coca-Cola", "stock", "NYSE"),
    ("DIS", "Walt Disney", "stock", "NYSE"),
    ("BA", "Boeing", "stock", "NYSE"),
    ("CRM", "Salesforce", "stock", "NYSE"),
    ("SPY", "SPDR S&P 500 ETF", "fund", "AMEX"),
    ("QQQ", "Invesco QQQ", "fund", "NASDAQ"),
    ("IWM", "iShares Russell 2000 ETF", "fund", "AMEX"),
    ("DIA", "SPDR Dow Jones ETF", "fund", "AMEX"),
    ("GLD", "SPDR Gold Shares", "fund", "AMEX"),
    ("TLT", "iShares 20+ Year Treasury ETF", "fund", "NASDAQ"),
    # --- Canada ---
    ("RY.TO", "Royal Bank of Canada", "stock", "TSX"),
    ("TD.TO", "Toronto-Dominion Bank", "stock", "TSX"),
    ("SHOP.TO", "Shopify", "stock", "TSX"),
    ("ENB.TO", "Enbridge", "stock", "TSX"),
    ("CNR.TO", "Canadian National Railway", "stock", "TSX"),
    ("CP.TO", "Canadian Pacific Kansas City", "stock", "TSX"),
    ("BMO.TO", "Bank of Montreal", "stock", "TSX"),
    ("BNS.TO", "Bank of Nova Scotia", "stock", "TSX"),
    ("CNQ.TO", "Canadian Natural Resources", "stock", "TSX"),
    ("SU.TO", "Suncor Energy", "stock", "TSX"),
    ("ATD.TO", "Alimentation Couche-Tard", "stock", "TSX"),
    ("BN.TO", "Brookfield Corporation", "stock", "TSX"),
    ("TRI.TO", "Thomson Reuters", "stock", "TSX"),
    ("CSU.TO", "Constellation Software", "stock", "TSX"),
    ("MFC.TO", "Manulife Financial", "stock", "TSX"),
    ("NTR.TO", "Nutrien", "stock", "TSX"),
    ("XIU.TO", "iShares S&P/TSX 60 ETF", "fund", "TSX"),
    # --- Crypto ---
    ("BTC-USD", "Bitcoin / US Dollar", "crypto", "CRYPTO"),
    ("BTC-EUR", "Bitcoin / Euro", "crypto", "CRYPTO"),
    ("ETH-USD", "Ethereum / US Dollar", "crypto", "CRYPTO"),
    ("SOL-USD", "Solana / US Dollar", "crypto", "CRYPTO"),
    # --- Currencies ---
    ("EURNOK=X", "EUR / NOK", "forex", "FX"),
    ("USDNOK=X", "USD / NOK", "forex", "FX"),
    ("SEKNOK=X", "SEK / NOK", "forex", "FX"),
    ("GBPNOK=X", "GBP / NOK", "forex", "FX"),
    ("EURUSD=X", "EUR / USD", "forex", "FX"),
    ("GBPUSD=X", "GBP / USD", "forex", "FX"),
    ("USDJPY=X", "USD / JPY", "forex", "FX"),
    ("USDCAD=X", "USD / CAD", "forex", "FX"),
    ("USDSEK=X", "USD / SEK", "forex", "FX"),
    ("EURSEK=X", "EUR / SEK", "forex", "FX"),
    ("DX-Y.NYB", "US Dollar Index", "index", "ICE"),
    # --- Commodities (futures) ---
    ("BZ=F", "Brent Crude Oil", "futures", "NYMEX"),
    ("CL=F", "WTI Crude Oil", "futures", "NYMEX"),
    ("NG=F", "Natural Gas", "futures", "NYMEX"),
    ("GC=F", "Gold", "futures", "COMEX"),
    ("SI=F", "Silver", "futures", "COMEX"),
    ("HG=F", "Copper", "futures", "COMEX"),
]


def default_watchlist() -> list[dict]:
    def section(title: str) -> dict:
        return {"kind": "tab", "title": title}  # each group is a tab of the watchlist

    def sym(t: str) -> dict:
        return {"kind": "symbol", "ticker": t}

    return [
        section("Indices"),
        *map(sym, ["OSEBX.OL", "^OMX", "^OMXC25", "^OMXH25", "^GSPC", "^NDX", "^GSPTSE"]),
        section("Norway"),
        *map(sym, ["EQNR.OL", "DNB.OL", "NHY.OL", "MOWI.OL", "KOG.OL"]),
        section("Sweden / Denmark / Finland"),
        *map(sym, ["VOLV-B.ST", "ERIC-B.ST", "NOVO-B.CO", "NOKIA.HE"]),
        section("US"),
        *map(sym, ["AAPL", "MSFT", "NVDA", "SPY"]),
        section("Canada"),
        *map(sym, ["RY.TO", "SHOP.TO", "ENB.TO"]),
        section("Crypto & FX"),
        *map(sym, ["BTC-USD", "EURNOK=X", "USDNOK=X", "EURUSD=X"]),
    ]


# Example scripts, written for this project. They load into the Pine editor and the
# Indicators picker; none of them are added to a chart automatically.
DEFAULT_SCRIPTS: list[tuple[str, str]] = [
    (
        "EMA Cross (example)",
        """//@version=6
indicator("EMA Cross", overlay=true)

fastLen = input.int(9, "Fast EMA", minval=1)
slowLen = input.int(21, "Slow EMA", minval=1)

fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)

plot(fast, "Fast", color=color.new(color.aqua, 0), linewidth=2)
plot(slow, "Slow", color=color.new(color.orange, 0), linewidth=2)

bull = ta.crossover(fast, slow)
bear = ta.crossunder(fast, slow)
plotshape(bull, "Bullish cross", shape.triangleup, location.belowbar, color.green, size=size.small)
plotshape(bear, "Bearish cross", shape.triangledown, location.abovebar, color.red, size=size.small)

alertcondition(bull, "Bullish EMA cross", "Fast EMA crossed above slow EMA")
alertcondition(bear, "Bearish EMA cross", "Fast EMA crossed below slow EMA")
""",
    ),
    (
        "RSI with bands (example)",
        """//@version=6
indicator("RSI with bands", overlay=false)

len = input.int(14, "Length", minval=1)
src = input.source(close, "Source")
upper = input.int(70, "Overbought")
lower = input.int(30, "Oversold")

r = ta.rsi(src, len)
plot(r, "RSI", color=color.purple, linewidth=2)
h1 = hline(upper, "Overbought", color=color.gray)
h2 = hline(lower, "Oversold", color=color.gray)
fill(h1, h2, color=color.new(color.purple, 92))
bgcolor(r > upper ? color.new(color.red, 85) : r < lower ? color.new(color.green, 85) : na)
""",
    ),
    (
        "SMA Crossover Strategy (example)",
        """//@version=6
strategy("SMA Crossover Strategy", overlay=true, initial_capital=100000, default_qty_type=strategy.percent_of_equity, default_qty_value=100)

fastLen = input.int(20, "Fast SMA")
slowLen = input.int(50, "Slow SMA")

fast = ta.sma(close, fastLen)
slow = ta.sma(close, slowLen)
plot(fast, "Fast", color=color.teal)
plot(slow, "Slow", color=color.maroon)

if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow)
    strategy.close("Long")
""",
    ),
    (
        "Daily EMA on any timeframe (example)",
        """//@version=6
indicator("Daily EMA (MTF)", overlay=true)

len = input.int(20, "Daily EMA length")
dailyEma = request.security(syminfo.tickerid, "D", ta.ema(close, len), lookahead=barmerge.lookahead_off)
plot(dailyEma, "Daily EMA", color=color.yellow, linewidth=2, style=plot.style_stepline)
""",
    ),
]

# Screener-ready examples (added to existing installs too, see Store._seed): each plot is a
# column in the Pine Screener and each alertcondition() a filter.
SCREENER_SCRIPTS: list[tuple[str, str]] = [
    (
        "Screener: Moving averages (example)",
        """//@version=6
indicator("Screener: Moving averages", overlay=true)
shortLen = input.int(20, "Short MA length", minval=1)
longLen = input.int(50, "Long MA length", minval=1)
maType = input.string("SMA", "MA type", options=["SMA", "EMA"])
shortMA = maType == "EMA" ? ta.ema(close, shortLen) : ta.sma(close, shortLen)
longMA = maType == "EMA" ? ta.ema(close, longLen) : ta.sma(close, longLen)
sma200 = ta.sma(close, 200)
plot(shortMA, "Short MA", color=color.orange)
plot(longMA, "Long MA", color=color.blue)
plot(sma200, "SMA 200", color=color.gray)
plot((close / sma200 - 1) * 100, "% from SMA 200", display=display.data_window)
alertcondition(ta.crossover(shortMA, longMA), "Golden cross", "{{ticker}}: short MA crossed above long MA")
alertcondition(ta.crossunder(shortMA, longMA), "Death cross", "{{ticker}}: short MA crossed below long MA")
""",
    ),
    (
        "Screener: Momentum (example)",
        """//@version=6
indicator("Screener: Momentum")
rsiLen = input.int(14, "RSI length", minval=2)
rsi = ta.rsi(close, rsiLen)
[macdLine, signalLine, hist] = ta.macd(close, 12, 26, 9)
hi52 = ta.highest(high, 252)
lo52 = ta.lowest(low, 252)
plot(rsi, "RSI", color=color.purple)
plot(hist, "MACD histogram", color=color.teal, style=plot.style_columns)
plot((close / close[21] - 1) * 100, "Perf 1M %", display=display.data_window)
plot((close / close[63] - 1) * 100, "Perf 3M %", display=display.data_window)
plot((close / close[126] - 1) * 100, "Perf 6M %", display=display.data_window)
plot((close / hi52 - 1) * 100, "From 52w high %", display=display.data_window)
plot((close / lo52 - 1) * 100, "From 52w low %", display=display.data_window)
hline(70, "Overbought")
hline(30, "Oversold")
alertcondition(ta.crossover(rsi, 30), "RSI leaves oversold", "{{ticker}}: RSI crossed above 30")
alertcondition(ta.crossunder(rsi, 70), "RSI leaves overbought", "{{ticker}}: RSI crossed below 70")
""",
    ),
    (
        "Screener: Volume & volatility (example)",
        """//@version=6
indicator("Screener: Volume & volatility")
len = input.int(20, "Average length", minval=2)
relVol = volume / ta.sma(volume, len)
atrPct = ta.atr(14) / close * 100
annVol = ta.stdev(math.log(close / close[1]), len) * math.sqrt(252) * 100
plot(relVol, "Relative volume", color=color.blue, style=plot.style_columns)
plot(atrPct, "ATR %", display=display.data_window)
plot(annVol, "Volatility (annual) %", display=display.data_window)
plot(ta.sma(volume * close, len), "Avg turnover", display=display.data_window)
hline(1, "Average")
plotshape(relVol > 2 and close > open, "Volume surge up", shape.triangleup, location.bottom, color.green)
alertcondition(relVol > 2, "Volume above 2x average", "{{ticker}}: volume is more than twice the average")
""",
    ),
    (
        "Screener: Trend template (example)",
        """//@version=6
indicator("Screener: Trend template", overlay=true)
sma50 = ta.sma(close, 50)
sma150 = ta.sma(close, 150)
sma200 = ta.sma(close, 200)
hi52 = ta.highest(high, 252)
lo52 = ta.lowest(low, 252)
c1 = close > sma150 and close > sma200
c2 = sma150 > sma200
c3 = sma200 > sma200[21]
c4 = sma50 > sma150 and sma50 > sma200
c5 = close > sma50
c6 = close >= lo52 * 1.3
c7 = close >= hi52 * 0.75
score = (c1 ? 1 : 0) + (c2 ? 1 : 0) + (c3 ? 1 : 0) + (c4 ? 1 : 0) + (c5 ? 1 : 0) + (c6 ? 1 : 0) + (c7 ? 1 : 0)
plot(sma50, "SMA 50", color=color.orange)
plot(sma150, "SMA 150", color=color.blue)
plot(sma200, "SMA 200", color=color.gray)
plot(score, "Criteria met (of 7)", display=display.data_window)
plotshape(score == 7, "All criteria met", shape.circle, location.belowbar, color.green)
alertcondition(score == 7 and score[1] < 7, "Trend template met", "{{ticker}}: all 7 trend template criteria are met")
""",
    ),
]
