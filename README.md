# OpenTicker

A self-hosted, multi-user, TradingView-style charting app that runs **Pine Script® v5/v6 indicators and strategies** and has **server-side alerts**, in Docker.

![OpenTicker: a monthly INTC chart with a Pine indicator below and the Company panel open](docs/screenshot-chart.png)

![OpenTicker: a daily AEC chart with moving averages and earnings markers, next to the Pine Screener running the Minervini Trend Template over the S&P 500](docs/screenshot-chart-2.png)

![OpenTicker: the saved "US Indices" layout, a 2×2 grid of monthly Dow Jones, S&P 500, Russell 2000 and NASDAQ 100 charts, each with a Pine indicator](docs/screenshot-chart-3.png)

- **Charts:** [Vela](https://github.com/LuxAlgo/Vela) (Apache-2.0). You get candles and the other chart styles, 70+ built-in indicators, drawing tools, multi-chart layouts, bar replay and keyboard shortcuts.
- **Pine Script:** [PineTS](https://github.com/LuxAlgo/PineTS) (AGPL-3.0), in the browser and on the server. Native Pine runs with `request.security()` across timeframes, and strategy fills show on the chart.
- **Data:** Yahoo Finance via [yfinance](https://github.com/ranaroussi/yfinance). That covers Nordic, US and Canadian stocks, indices, FX, crypto and futures. A demo mode with synthetic prices is included.
- **Accounts:** local users with an admin. Each user's layouts, drawings, watchlist, Pine scripts and alerts are private. A script or a watchlist tab can be marked **Shared** so the other users can use it read-only.
- **Company information:** a **Company** panel with the profile and key statistics, income statement, balance sheet and cash flow (annual and quarterly), analyst ratings, price targets and estimates, and regulatory filings from the SEC (US companies, and Nordic/Canadian companies with a US listing).
- **Pine Screener:** run any Pine script over a list of symbols (your watchlist tabs and sections, S&P 500, Nasdaq-100, S&P/TSX 60, OMX 30/25 indices, the largest companies per exchange, or your own list) and filter on its plots and `alertcondition()`s — like TradingView's Pine Screener. Screens can be saved.
- **Corporate events on the chart:** dividends, earnings reports (with EPS estimate vs reported) and splits as markers above the time axis. Hover for the numbers, click for details, switch them on and off per kind.
- **Live prices:** one streaming connection to Yahoo pushes every price change to the charts, the watchlist and the alert engine — the forming candle moves tick by tick and price alerts fire within a second. Real-time for US, Toronto, Stockholm, Copenhagen, Helsinki, FX and crypto; Oslo is 15 minutes delayed (Yahoo's licence).
- **Phones and tablets:** the touch layout switches on automatically on small screens, and OpenTicker can be installed on the home screen as an app (iOS and Android).
- **Alerts:** price levels, or the `alertcondition()` / `alert()` calls of any Pine indicator. They're evaluated on the server around the clock and delivered **in the app** (with desktop notifications), by **email** and by **webhook**.

```
browser ──► web (nginx: app + /api proxy, optional basic auth)
              └─/api──► data   (FastAPI: accounts, scripts, layouts, alerts, Yahoo cache, email/webhooks) ── SQLite
                          ▲
                engine ───┘     (Node + PineTS: evaluates every active alert every 15 s)
```

## Quick start

For a production install behind an existing nginx with HTTPS, follow **[DEPLOY.md](DEPLOY.md)**.


```bash
cp .env.example .env          # set OPENTICKER_BIND=0.0.0.0 to reach it from your LAN; add SMTP for email alerts
docker compose up -d --build
```

Open `http://<host>:8080`. The **first account you create becomes the administrator**, and adds the other users under **Account** (the person icon at the bottom right).

To try it without Yahoo, set `OPENTICKER_SOURCE=demo` in `.env`. Prices are then synthetic, and the footer says so.

**Exposure:** the app has its own logins, rate-limited and with scrypt-hashed passwords. Still, put it behind your reverse proxy with TLS before exposing it to the internet. Session cookies are marked `Secure` automatically when the request came over HTTPS. If you also want a gate in front of the login page, set `BASIC_AUTH_USER`/`BASIC_AUTH_PASSWORD`.

## Using it

| | |
|---|---|
| **Symbol** | Type a letter on the chart, or click the symbol name. The search covers every listed stock and ETF in the US (Nasdaq, NYSE, NYSE American/Arca, Cboe), Canada (TSX, TSX Venture) and on the Oslo, Stockholm, Copenhagen and Helsinki exchanges. The lists are refreshed daily, and **new symbols show up after a page reload**. Anything else on Yahoo can be found with the watchlist's **Add symbol** box, which searches Yahoo live. Tickers are Yahoo's: `EQNR.OL`, `VOLV-B.ST`, `NOVO-B.CO`, `NOKIA.HE`, `SHOP.TO`, `^GSPC`, `EURNOK=X`, `BTC-USD`, `BZ=F`. |
| **Legend** | The change after O/H/L/C is measured from the **previous bar's close**, as on TradingView — on a daily chart that's the day's change. On other timeframes it's followed by **Day ±x.xx%**: the change on the day, from the previous session's close (for a hovered intraday bar, that bar's day, in the exchange's time zone). Hover a bar to see its own figures. |
| **Extended hours** | US stocks and ETFs on intraday charts: switch **RTH → ETH** in the bottom bar (on a phone: **⋮ → Extended hours**) to add pre-market (04:00–09:30 New York) and after-hours (16:00–20:00) candles; pre-market is shaded amber, after-hours blue, at 1 % opacity by default (Vela's own default is 8 %; charts still on that are moved to 1 %). Change or remove the shading in **chart settings (⚙) → Symbol → Trading session → Pre-market / Post-market** (set **Opacity** to 0 % to turn it off; saved per chart). Live pre/post-market trades move the candles. Saved per chart. Daily and longer charts, indices, Oslo/Nordic/Toronto stocks, crypto and futures stay on the regular session (Yahoo has no extended hours for them). |
| **Browser tab** | Shows the active chart's ticker, price and change on the day — `AEC 2.20 ▲ +2.80%` — updated live; it follows whichever chart in a grid you click. |
| **Timeframe** | The timeframe menu has 1, 2, 3, 5, 10, 15, 30, 45 minutes, 1, 2, 3, 4 hours, 1D, 1W, 1M, 3M and 12M. Or type any number on the chart (`5`, `90`, `240`, `D`, `W`, `M`). Intervals Yahoo lacks are built on the server from finer bars, so their history is as long as that finer interval's: 2m/3m about 30 days, 10m/45m 60 days, 2h/3h two years (plus what the archive has collected since you installed it). |
| **Pine Editor** | Top-bar button. **Ctrl+S** saves. **Ctrl+Enter** saves and adds the script to the chart, or updates it if it's already there. Tick **Shared** to share a script. Someone else's shared script is read-only: **Save** makes your own copy. |
| **Watchlist** | The list icon on the right (on a phone: **⋮ → Watchlist**). Organised in **tabs** — e.g. *My Watchlist*, *Norge*, *Germany*, *Sverige*, *IPOs*. The open tab's name (with its number of symbols) is a drop-down: click it for the list of all tabs (yours first, then *Shared with you*), with a **Find a tab…** box once there are more than seven. **+** adds a tab; **Edit** lets you rename the tab (or double-click its name), move it up/down the list (‹ ›), delete it, drag rows by **≡** and move a symbol to another tab with **→**; **Done** finishes. Swipe sideways on a phone to go to the next/previous tab. Each row shows the name with the ticker, and under it **Last, Chg%, Chg** and **Pre/Post**: the pre-market or after-hours price and its change vs the close (US stocks and ETFs), or for US indices and the Nikkei the index future (**ES**, **NQ**, **YM**, **RTY**, **NIY**) — the usual pre-open indicator. **⚙** in the column header adds **Bid/Ask**, hides columns, or switches to compact one-line rows. **+ Section** groups rows inside a tab. When a tab has sections, a picker beside the search box (**→ section**) chooses which section new symbols go into — or click the **+** on a section header to add straight into that section. The choice is remembered per tab. **Sharing:** in **Edit**, the **Share** button shares the open tab read-only with every user. They see it under *Shared with you* in the tab list, in italics with your name, and get your changes within a minute. They can **Copy to my tabs** (an editable copy of their own) or **Hide** it (⚙ → *Show hidden shared tabs* brings it back). **Shared** again turns it private. |
| **Several devices** | Your workspace — the charts and their tickers, timeframes, indicators, Pine scripts, pane layout and the drawings on every symbol — is stored on the server, per user. Open OpenTicker on another computer or the phone and it shows what you left. Devices that are already open catch up when they come back to the foreground and every ~10 seconds while visible; so does the watchlist. A device that was asleep loads the newer copy instead of overwriting it. |
| **Chart layouts** | Keep several setups under their own names — say **US Indices** (two charts, ^GSPC and ^NDX, with RSI) and **Uranium** (CCJ, UEC…). The layout button in the top bar (it shows the open layout's name) opens the list: **Save as new…** stores what's on screen — grid, symbols, timeframes, indicators, Pine scripts, pane order and drawings; **New empty** starts one chart on the current symbol; click a name to switch. The open layout saves itself a couple of seconds after each change, and the last one you used opens after login. ✎ renames, 🗑 deletes (the charts on screen stay). On a phone it's under **⋮**. |
| **Edit a script on the chart** | The **</>** button on its legend row. |
| **Create an alert** | The **Alert** button in the top bar, or right-click the chart or the price scale and choose **Add alert at this price…**. |
| **See alerts** | The alarm-clock icon on the right shows your alerts (pause, edit, delete) and the **Log** of everything that fired. Click **Enable desktop notifications** once per browser. |
| **Company** | The building icon on the right. It follows the active chart: **Overview** (profile, key statistics, upcoming earnings and dividends), **Financials** (statements, annual or quarterly, with TTM; hover a number for the change vs the previous period), **Analysis** (rating, price target, estimates, earnings surprises, upgrades/downgrades) and **Filings** (SEC filings, filterable by type, with links to the documents). For Nordic and Canadian companies without SEC filings it links to the exchange's announcement archive. |
| **Pine Screener** | The funnel icon on the right. Pick a list, a Pine script and a timeframe, press **Scan**. Each plot of the script becomes a column and each `alertcondition()` a ✓ column. **+ Filter** adds conditions: greater/less than, between, crosses (up/down) another column or a value, or an alert condition is true. **⋯** sets how many bars back a cross or condition may be ("within N bars"), whether to ignore the forming bar, and how much history to load. Click a row to open it on the chart; click a column header to sort. **Save as…** keeps the screen. The four *Screener: …* example scripts (moving averages, momentum, volume & volatility, trend template) are made for it, but any indicator works. Scans run in your browser (a few symbols in parallel); the server only serves the bars. The first scan of a list fetches each symbol from Yahoo, so a 500-symbol list takes a few minutes the first time and seconds afterwards. |
| **Events on the chart** | Dividends (**D**), earnings (**E**, orange when upcoming) and splits (**S**) sit on a lane above the time axis. Hover a marker for the amount or EPS vs estimate, click it for details. The calendar icon at the bottom of the right toolbar hides or shows them; chart settings → **Events** switches each kind on or off. |
| **On a phone** | Open the site and log in: below ~640 px (or ~920 px on a touch screen) the chart gets one bottom bar (symbol, timeframe, indicators, drawings, **⋮** and settings). Everything else — Watchlist, Alerts, Company, Pine Screener, Pine Editor, Alert, Account and the events switch — is in the **⋮** menu. Pinch to zoom, drag to pan, long-press to read values, double-tap a pane to maximize it. **Install it as an app:** on iPhone/iPad, Safari → Share → *Add to Home Screen*; on Android, Chrome → ⋮ → *Install app* (or *Add to Home screen*). It then opens full screen without the browser bars and shows an offline page when there's no connection. On an iPad, iPadOS 26 tells an installed web app the screen is a status-bar-sized strip shorter than it is while drawing it from the top; OpenTicker measures that strip and moves the app down by it, so the chart isn't under the status bar's blur and reaches the bottom edge. *Account → About* shows the measurements (screen, page size, correction) on a touch device. The site must be on https (it is behind your certbot setup). |
| **Account** | The person icon: your email for alerts, password, **Connected apps** (Claude), log out. Admins also manage users there. |
| **Claude** | Ask Claude about your charts — see [Connect Claude](#connect-claude-mcp). |

## Alerts

**Price alerts:** crossing, crossing up, crossing down, greater than or less than a level, triggered **only once** or **every time**. They're checked against 1-minute bars (the highs and lows since the last check count, so a quick spike through the level isn't missed). If a symbol has no 1-minute data, daily bars are used.

**Pine alerts:** pick an indicator on the chart as the condition source, then one of its `alertcondition()` titles, or **Any alert() function call**. The alert stores a copy of the script and of the indicator's current input values, like TradingView does. Editing the script later doesn't change existing alerts: edit the alert, or create a new one. Triggers:

- **Only once:** the first time the condition is true, then the alert stops.
- **Once per bar:** at most once per bar, as soon as the condition is true on the forming bar.
- **Once per bar close:** when a bar closes with the condition true.
- For `alert()` calls, the frequency is whatever the script passes (`alert.freq_once_per_bar`, `…_close`, `…_all`).

**Messages** can use `{{ticker}}`, `{{exchange}}`, `{{interval}}`, `{{open}}`, `{{high}}`, `{{low}}`, `{{close}}`, `{{volume}}`, `{{time}}`, `{{timenow}}` and `{{alert_name}}`. For a Pine alert, leave the message empty to use the script's own `alertcondition()` / `alert()` text, whose placeholders are filled in too.

**Delivery:**

- **In the app:** a toast, the Log tab and a badge, plus a desktop notification if enabled. The page checks every 15 seconds.
- **Email:** set `SMTP_*` in `.env`. Each user enters their own address under Account, and **Send test email** checks the setup.
- **Webhook:** the message is POSTed to the URL. If the message is valid JSON it's sent as `application/json`, otherwise as `text/plain`, just like TradingView. The dialog has a **Test** button.

Home Assistant example: create an automation with a *Webhook* trigger (id `openticker`). Use `http://homeassistant.local:8123/api/webhook/openticker` as the URL and this as the message:

```json
{"symbol": "{{ticker}}", "price": "{{close}}", "alert": "{{alert_name}}", "time": "{{time}}"}
```

The automation then reads `trigger.json.symbol` and the other fields.

## Connect Claude (MCP)

OpenTicker has an MCP server at **`https://<your OpenTicker>/mcp`**, so Claude can read prices and your watchlists, alerts, layouts and Pine scripts — and, if you allow it, change them. Every user connects their own account.

1. In Claude (claude.ai or the desktop app): **Settings → Connectors → Add custom connector**. Name: *OpenTicker*. URL: `https://charts.example.com/mcp` (your address; Account → *Connected apps* shows it with a **Copy** button). Leave the OAuth client ID and secret empty.
2. Click **Connect**. A OpenTicker page opens: sign in, then choose whether Claude may also **Change** things (tick it for write access) and click **Allow**.
3. In a chat, enable OpenTicker in the tools menu and ask, e.g. *"Which stocks in my Uranium tab are up more than 5 % today, and how do they look on the daily chart?"*, *"Add CCJ and NXE to a new Uranium tab, section Miners"*, *"Alert me when AAPL closes above 300"*, *"Write a Pine indicator that marks 52-week highs and save it"*.

Once added on claude.ai it also works in the Claude mobile apps. Claude Code: `claude mcp add --transport http openticker https://charts.example.com/mcp`, then `/mcp` to sign in.

| Tools | |
|---|---|
| Read | `search_symbols`, `get_quotes` (last, change on the day, bid/ask, pre-market/after-hours or the index future), `get_price_history` (any timeframe, optional extended hours), `get_symbol_info`, `get_fundamentals` (overview, financials, analysis, filings, events), `get_watchlists` (yours and those shared with you), `list_alerts`, `get_alert_history`, `list_chart_layouts`, `list_pine_scripts`, `get_pine_script` |
| Change (needs *Change*) | `add_to_watchlist` (into a tab and section, created if missing), `remove_from_watchlist`, `manage_watchlist_tab` (create, rename, delete, share, unshare, add/remove section), `create_price_alert`, `update_alert` (pause, resume, delete), `save_pine_script` |

Changes show up in the open app within a minute (watchlist) or at once (alerts, scripts). **Account → Connected apps** lists every connection with what it may do and when it was last used; **Disconnect** cuts it off at once. To switch between read-only and read+change, disconnect and connect again.

How it's secured: OAuth 2.1 with PKCE (S256) and dynamic client registration; codes are sent only to Claude's callback (`https://claude.ai/api/mcp/auth_callback`) or to loopback addresses (Claude Code) — add others with `OPENTICKER_OAUTH_REDIRECTS`. Access tokens last an hour, refresh tokens are rotated on every use (an old one used again disconnects the app), and tokens are stored hashed. Disabling or deleting a user ends their connections. Claude's servers reach yours from `160.79.104.0/21`, so the site must be reachable from the internet on port 443.

## Limitations

- **Yahoo data is unofficial.** It's delayed for most exchanges and rate-limited. If charts or alerts stop updating, `docker compose logs data` shows why, and updating `yfinance` in `data/requirements.txt` is the usual fix. The data service caches per symbol, so many users and alerts on one symbol cost a single upstream request.
- **Alerts aren't tick-accurate.** They're checked every `ENGINE_INTERVAL_SECONDS` (15 by default) against delayed data, so expect delays from seconds to minutes. Don't use them for anything time-critical.
- **"Once per bar close" on daily, weekly or monthly bars** fires when the next bar appears, or 24 hours after the bar opened (UTC). Market close times aren't modelled.
- **Intraday history starts with Yahoo's window and grows from there.** Yahoo keeps 1-minute bars for 30 days, 5–30-minute bars for 60 days and 1-hour bars for 2 years. OpenTicker saves every intraday bar it gets in an **archive** (`var/archive.db`). Once a day it also tops up every symbol that is in someone's watchlist, has an alert, or was charted intraday in the last 30 days. Scrolling back past Yahoo's window reads from the archive, so 15-minute history grows by a day every day from when you install it. It can't recover the past, and symbols nobody follows may have gaps. A Pine alert's script sees the last `ENGINE_BARS` bars (800 by default).
- **Pine compatibility is high but not 100%.** Drawing-heavy scripts are the most likely to differ. A script that fails in an alert stops that alert and logs the error. TradingView library `import`s aren't wired up.
- **Company data comes from Yahoo too.** Coverage is good for US and large Nordic/Canadian companies and thinner for small caps: Yahoo has about 4–5 years of annual and 5–8 quarters of quarterly statements, and many small Nordic companies have no analyst data there. Figures are cached for up to 12 hours. Filings come straight from SEC EDGAR. Oslo, Stockholm, Copenhagen, Helsinki and SEDAR+ have no free public API for announcements, so the panel links to their archives instead.
- **Live prices** come from Yahoo's streaming endpoint (the one its own website uses). It is unofficial: if Yahoo changes it, the stream stops and OpenTicker falls back to polling by itself — nothing else breaks. A **LIVE** badge at the bottom of the watchlist shows when prices are streaming. Pre- and post-market trades are left out of the charts (regular session only) but update the watchlist's **Pre/Post** column. Price alerts use the stream and fire within about a second; Pine alerts still evaluate on bars every 15 seconds.
- **Screener lists:** the S&P 500 and the "largest by market cap" lists update daily. Nasdaq-100, S&P/TSX 60 and the OMX 30/25 lists are snapshots (dates shown in the list picker); tickers that have left an index show "no data". There's no OBX/OSEBX constituent list — use **Oslo Børs — 100 largest** or a watchlist section.
- **Gaps in Yahoo's daily history.** Yahoo sometimes leaves a recent session out of its daily bars (on 23 Dec 2026 it skipped Tuesday 22 Dec for US stocks), which would make the day's change count from two days back. OpenTicker rebuilds recent missing weekdays from Yahoo's hourly bars (logged as `filled 1 day(s) missing from Yahoo's daily history`); Yahoo's own bar replaces it once Yahoo has it.
- **Extended hours: US only.** Pre/post-market candles (ETH) and the watchlist's **Pre/Post** column need Yahoo's extended-hours data, which it has for **US stocks and ETFs only** — not for the Oslo, Stockholm, Copenhagen, Helsinki or Toronto exchanges (their pre-open auctions aren't published there), so those rows show "—". Indices have no extended hours of their own; the US ones and the Nikkei show their future instead. There's no free source for DAX, FTSE or OBX futures on Yahoo. Bid/ask is filled in where Yahoo provides it (mainly US stocks), otherwise "—".

## Configuration (`.env`)

| Variable | Default | |
|---|---|---|
| `OPENTICKER_BIND` / `OPENTICKER_PORT` | `127.0.0.1` / `8080` | Where the web UI listens on the host. |
| `OPENTICKER_PUBLIC_URL` | empty | Your URL (`https://charts.example.com`), used for the link in alert emails and as the MCP connector's address. When empty, the address the request came in on is used. |
| `OPENTICKER_OAUTH_REDIRECTS` | empty | Extra OAuth callback URLs for MCP clients other than Claude, comma-separated. |
| `OPENTICKER_OAUTH_REFRESH_DAYS` | `90` | A connected app (Claude) not used for this long has to connect again. |
| `OPENTICKER_SOURCE` | `yahoo` | `yahoo` or `demo`. |
| `OPENTICKER_ARCHIVE` | `5m,15m,30m,1h` | Intraday intervals to archive. Add `1m` for 1-minute bars (roughly 3× the space). Empty turns the archive off. Rough disk use per stock symbol and year: ~2–3 MB without 1m, ~10 MB with it. Crypto (24/7) uses about 4× more. Status: `/api/archive`. |
| `OPENTICKER_UNIVERSE` | `true` | Fetch the daily symbol lists (Nasdaq Trader, TMX, Yahoo screener) for the symbol search. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | email off | `SMTP_SECURITY` is `starttls` (587), `ssl` (465) or `none`. |
| `OPENTICKER_STREAM` | `on` | `off` stops the live price stream: charts then poll every 5–20 s and alerts check every 15 s. |
| `OPENTICKER_STREAM_USERS` | `all` | `admins` gives live prices to administrators only; other users get the polled prices. |
| `OPENTICKER_SCREENER_LISTS` | `true` | Refresh the screener's lists daily (S&P 500 from the open `datasets/s-and-p-500-companies` dataset on GitHub, largest companies per exchange from Yahoo's screener). |
| `SEC_USER_AGENT` | `OpenTicker <host> <SMTP_FROM address>` | Who OpenTicker says it is when it fetches filings from SEC EDGAR. The SEC requires a name and a contact email, and blocks anonymous requests. |
| `WEBHOOK_ALLOW_PRIVATE` | `true` | `false` refuses webhooks to private/LAN addresses. |
| `WEBHOOK_ALLOWED_HOSTS` | empty | Comma-separated list of the only hosts webhooks may reach. |
| `ENGINE_INTERVAL_SECONDS` | `15` | How often alerts are evaluated. |
| `ENGINE_BARS` | `800` | Bars a Pine alert script runs over. |
| `OPENTICKER_MAX_ALERTS` | `100` | Alerts per user. |
| `OPENTICKER_COOKIE_SECURE` | `auto` | `true` forces `Secure` cookies. |
| `BASIC_AUTH_USER` / `BASIC_AUTH_PASSWORD` | empty | Optional extra gate in nginx. |

## Security notes

- **Passwords:** scrypt hashes. Logins are throttled after repeated failures. Sessions are HttpOnly, SameSite=Lax cookies with a 30-day sliding expiry.
- **Admin changes:** changing your password logs out your other sessions, and resetting or disabling a user logs them out. There is always at least one active admin.
- **Cross-site requests:** state-changing requests must come from the app's own origin. If OpenTicker is reached through a proxy that rewrites the `Host` header, add the public origin to `OPENTICKER_ALLOWED_ORIGINS` (e.g. `https://charts.example.com`).
- **Claude connector:** `/mcp`, `/.well-known/oauth-*` and `/api/oauth/*` are reachable without basic auth (Claude's servers can't send it); OAuth tokens protect them. See [Connect Claude](#connect-claude-mcp).
- **Engine API:** the engine talks to the data service through `/api/internal/*`. nginx doesn't expose those paths, and they need a token that's generated in the data volume on first start.

## Backup

Everything lives in the data folder: `openticker.db` (users, scripts, layouts, alerts) and `archive.db` (the intraday archive, which can't be downloaded again). `deploy/backup.sh` backs up both. By hand:

```bash
docker compose exec data python -c "import sqlite3; s=sqlite3.connect('/data/openticker.db'); d=sqlite3.connect('/data/backup.db'); s.backup(d)"
docker compose cp data:/data/backup.db ./openticker-backup.db
```

**Upgrading from the single-user version:** the first account you create takes over the existing scripts, watchlist and layout, and the bundled examples become shared examples.

## Development

```bash
cd data && pip install -r requirements.txt
OPENTICKER_DATA_DIR=./.data OPENTICKER_SOURCE=demo uvicorn app.main:app --port 8000 --reload

cd engine && npm install
DATA_URL=http://127.0.0.1:8000 OPENTICKER_INTERNAL_TOKEN_FILE=../data/.data/internal.token npm start

cd web && npm install && npm run dev      # proxies /api to :8000
```

The API is documented at `/api/docs`. In the browser console, `window.openticker` is the Vela workspace.

## Licences

The code in this repository is under the [MIT licence](LICENSE).

Two dependencies, `pinets` and `@luxalgo/vela-pinets`, are **AGPL-3.0**. The built web app and engine include them, so as a whole they fall under AGPL-3.0: anyone who runs them for other people must offer those people the source. Private self-hosting for you and people you invite needs nothing more than a link to this repository. Vela is Apache-2.0 and requires its attribution to stay visible, which the chart watermark and the footer cover.

Pine Script® is a trademark of TradingView, Inc. This project is not affiliated with TradingView, LuxAlgo or Yahoo.
