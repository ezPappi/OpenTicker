# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A self-hosted, multi-user, TradingView-style charting app: Vela charts (`@luxalgo/vela`) in the browser, Pine Script run by PineTS (`pinets`, `@luxalgo/vela-pinets`), Yahoo Finance data via `yfinance`, and server-side alerts. Three Docker services, wired together in `docker-compose.yml`:

```
browser ──► web (nginx: built SPA + /api proxy, optional basic auth)
              └─/api──► data   (FastAPI + SQLite: accounts, scripts, layouts, alerts, Yahoo cache, email/webhooks)
                          ▲
                engine ───┘     (Node + PineTS: evaluates active alerts every ENGINE_INTERVAL_SECONDS)
```

README.md is the user-facing spec for features and limitations. DEPLOY.md is the production guide.

## Repo workflow: private tree → public repo

The `origin` remote is the public **OpenTicker** repo. Development happens in a private tree under the app's private name (see `OLD` in `local/sanitize.py`). That tree is copied in here and then cleaned with `python3 local/sanitize.py`, run from the repo root. `local/` is gitignored. The script:
- moves the real deploy files into `local/`
- renames the private name to OpenTicker everywhere, in all three casings
- swaps the real domain, mail server and usernames for `example.com` values
- switches the licence fields to MIT and adds the README screenshots
- **exits non-zero if any private string, any unrenamed name or the literal AGPL "-only" licence id is left** in a file git would publish

So an uncommitted tree full of the private name is normal. Don't hand-rename it. Run the script, check `git diff`, and only then commit. Don't write real hostnames, people's names or personal email addresses into tracked files.

## Commands

There is no test suite and no linter config. The only automated check is the web type-check.

```bash
# Full stack
cp .env.example .env
docker compose up -d --build
docker compose logs -f data        # Yahoo/rate-limit problems show up here

# Local dev: three terminals
cd data && pip install -r requirements.txt
OPENTICKER_DATA_DIR=./.data OPENTICKER_SOURCE=demo uvicorn app.main:app --port 8000 --reload

cd engine && npm install
DATA_URL=http://127.0.0.1:8000 OPENTICKER_INTERNAL_TOKEN_FILE=../data/.data/internal.token npm start

cd web && npm install && npm run dev   # Vite on :5173, proxies /api (incl. WebSockets) to :8000

# Web type-check + production build (tsc --noEmit is strict, with noUnusedLocals)
cd web && npm run build
```

- `OPENTICKER_SOURCE=demo` serves synthetic prices: no Yahoo, no archive, no universe download.
- The OpenAPI docs are at `/api/docs`.
- In the browser console, `window.openticker` is the `VelaWorkspace`.
- Runtimes: Python 3.13 (data) and Node 22 (engine, web build).

## Architecture

### data service (`data/app/`, FastAPI)

- `state.py` holds the process singletons: `DATA_DIR`, the `Store`, and `INTERNAL_TOKEN`. The token comes from the env, or is generated once into `/data/internal.token`. The engine mounts that volume read-only to read it.
- `store.py` is a single SQLite file (`openticker.db`, WAL). There are no migration files: schema changes are `CREATE TABLE IF NOT EXISTS` plus ad-hoc `ALTER`s in `_migrate()`, and seed versions are tracked in `kv['_seeded']`. Per-user documents (workspace state, watchlist, layouts) live in the generic `kv` table under keys `u:{uid}:…`. Example scripts are rows with `owner_id IS NULL, shared=1`.
- `main.py` holds the bars/symbols/search/quotes/scripts/state/watchlist endpoints. It includes the routers from `auth`, `alerts` (public and `internal`), `fundamentals`, `lists` and `live`.
- **Bar pipeline:** `SeriesCache` in `main.py` keeps one cached *base* series per (ticker, Yahoo interval). The first request pulls the full history; later ones re-pull only the tail, at most once per TTL. `timeframes.py` defines the base intervals (`BASES`) and aggregates any other timeframe (2m, 45m, 3h, 3M, 12M…) from the nearest finer base. Vela timeframe strings are used throughout: a bare number means minutes, and `D/W/M` take an optional multiplier.
- **Fetches:** `sources.py` has `YahooSource`/`DemoSource`. Their calls are synchronous and are always wrapped in `asyncio.to_thread`, behind the `fetch_gate` semaphore.
- **Archive:** `archive.py` writes every fetched intraday bar to a separate `archive.db`. A daily `Collector` tops up watched, alerted and recently charted symbols. Charts page into the archive when they scroll past Yahoo's window.
- **Live prices:** `live.py` keeps one upstream Yahoo streaming connection and fans ticks out over `/api/stream` (browser cookie) and `/api/internal/stream` (engine token). The tick shape is documented in the module docstring and mirrored in `web/src/live.ts`. If the stream fails, clients fall back to polling.
- **Auth:** `auth.py` provides cookie sessions (scrypt hashes, throttled logins) and an Origin check on state-changing requests (`OPENTICKER_ALLOWED_ORIGINS`). The dependencies `current_user`, `admin_user`, `user_or_internal` and `internal_only` gate the routes. `/api/internal/*` needs the `X-Internal-Token` header, and nginx returns 404 for it from outside.
- **Other modules:**
  - `alerts.py`: CRUD, plus the internal endpoints the engine reports fire/state/error to
  - `notify.py`: SMTP and webhooks
  - `fundamentals.py`: the Company panel (Yahoo and SEC EDGAR)
  - `universe.py`: the daily exchange symbol lists for search
  - `lists.py` and `indices.py`: the screener lists
  - `quotes.py`: watchlist quotes and pre/post-market prices

### engine (`engine/src/main.js`, a single file)

The engine loops over `/api/internal/alerts`.
- **Price alerts** check 1-minute bars, plus live ticks from the internal stream.
- **Pine alerts** re-run the alert's *stored copy* of the script with PineTS, only when the symbol's newest bars have changed. They pick up `alertcondition()`/`alert()` events on the last bars.

Results go back via `/api/internal/alerts/{id}/fire|state|error`. The data service records each event and does the delivery.

### web (`web/src/`, Vite + TypeScript, no framework)

- `main.ts` boots the app in this order: auth check → login screen if needed → preload server storage → build the `VelaWorkspace` with the Yahoo provider and the `PineWorkerEngine`.
- **Feature modules extend Vela through its plugin registry** (`registerWidgetAttachment`, `registerStatePersistence`, … from `@luxalgo/vela/plugin`), and **they register as an import side effect**. Their imports therefore have to stay before the workspace is constructed in `main.ts`. A new panel follows the same pattern as `panels/*.ts`.
- `provider.ts` is the Vela `DataProvider`: it fetches `/api/bars` and merges live ticks into the forming candle. `api.ts` is the typed fetch client. `storage.ts` is the `VelaStorage` backed by `/api/state/{key}`: it is preloaded, then written back with debounce and `sendBeacon`, with a localStorage backup keyed per user via `session.lsKey`.
- `persistence.ts` saves what Vela itself doesn't: Pine-editor scripts by reference (id + inputs, re-added with their latest source) and the pane layout. `layouts.ts` handles named chart layouts. `events.ts` draws the dividend/earnings/split markers.
- `screener/` runs Pine scans **in the browser**, in a pool of Web Workers (`pool.ts`, `worker.ts`). The server only serves bars.
- `public/sw.js` and `manifest.webmanifest` make it an installable PWA. `ipad.ts` corrects the iPadOS standalone viewport.

### nginx (`web/docker/`)

`default.conf.template` is rendered with envsubst. It handles the `/api` and `/api/stream` (WebSocket) proxying, blocks `/api/internal/`, and forwards `X-Forwarded-Proto`, which decides whether cookies are `Secure`. `15-basic-auth.sh` writes the optional basic-auth include.

## Conventions

- Tickers are always Yahoo tickers (`EQNR.OL`, `^GSPC`, `EURNOK=X`). The exchange prefix shown in the UI is cosmetic.
- Bars travel as arrays `[time_ms, open, high, low, close, volume]` and are converted to objects at the edges, in `provider.ts` and in the engine's `getBars`.
- Keep the `docker-compose.yml` environment list, `.env.example` and the README configuration table in sync when adding a setting.
- Comments explain *why*, often referring to TradingView behaviour being matched. Keep that style.
