# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

CF-Server-Monitor: a server-monitoring dashboard that runs entirely on Cloudflare — a Worker (`src/index.js`) + D1 (`DB`) + a Durable Object (`METRICS_BROADCASTER`) + static assets (`ASSETS`, the built Vue 3 SPA). Agents on monitored hosts only push metrics one way (no remote command channel). The Go agent lives in a separate repo (`huilang-me/cfsm-agent`); the `public/install*.sh` / `.ps1` scripts here are legacy Shell/PowerShell agents. Code comments, commit messages and docs are mostly Chinese.

## Commands

Requires Node 20+ (Node 22.5+ for the passkey security tests, which use `node:sqlite`; on older Node they are skipped). A `.env` with at least `API_SECRET=...` is needed locally — every request returns 400 without it.

```bash
npm run dev               # wrangler dev → https://localhost:8787 (serves dist/, so build first)
npm run dev:frontend      # vite on https://localhost:5173, proxies /api, /admin/api, /update, /__do… to :8787
npm run build:frontend    # scripts/build.js: vite build → copy public/ → rename dist/index.html to dashboard.html
npm run build:github-page # static frontend for GitHub Pages pointing at remote Worker API(s)
npm test                  # node --test with an explicit file list (see below)
npm run test:all          # npm test + test:agent-config + test:history-query
node --test test/route-type.test.js   # run a single test file
```

`npm test` runs a hard-coded list in `package.json`, **not** a glob. `discord-bot`, `ip-monitor`, `route-type` and `history-query` tests are not in it — run them individually. When adding a new test file, add it to the `test` script if it should run by default. Tests are plain `node:test`; ones touching D1 spin up an in-process `Miniflare` instance.

Local cron triggers: `https://localhost:8787/cdn-cgi/handler/scheduled?cron=*/1+*+*+*+*` (and `0+*+*+*+*`). Mock data: `node test/generate-sql.js && wrangler d1 execute server-monitor-db --file=test/mock-data.sql`. API smoke test: `node test/api-check.js --base-url=... --api-secret=...`.

## Deployment facts that affect code changes

- Production `wrangler.toml` is **generated** by `.github/workflows/deploy.yml`; the committed one is for local dev only. Cron schedules must be kept in sync in three places: `wrangler.toml`, `deploy.yml`, and the `scheduled()` branch logic in `src/index.js`.
- Worker version is `CURRENT_VERSION` in `src/utils/config.js`; `version.json` (fetched from GitHub `main` by `src/utils/version.js`) advertises the latest Worker/agent versions to deployed instances. README badges also carry the version.
- Users deploy via forks with no manual migration step, so schema changes must be self-applying (see below).

## Architecture

**Routing** — `src/index.js` `fetch()` is a flat route table (method + exact path). Everything unmatched falls through to `handlers/frontend.js`, which serves `dashboard.html` with runtime-injected CSP, title, background, API base and optional third-party theme assets (proxied/cached). A global Turnstile gate applies to `/api/*` and `/admin/api` except bypass paths; a valid App Password (`hasAppPasswordAccess`) also bypasses it.

**Admin API** — single endpoint `POST /admin/api` dispatched on `data.action` in `handlers/admin.js`: `PUBLIC_ADMIN_ACTION_HANDLERS` (login, passkey login, logout), then `checkAuth`, then `AUTHENTICATED_ADMIN_ACTION_HANDLERS`, then a legacy `if/else` chain for server CRUD/import/export/save_settings. Auth is JWT cookie (`middleware/auth.js`), password defaults to `API_SECRET`, plus WebAuthn passkeys (`handlers/passkey.js`).

**Ingest path** — Agents report either via `POST /update` (`handlers/update.js`, 512 KB cap, batched samples) or a WSS connection to `GET /update` that terminates inside the Durable Object. Both normalize samples, write history to D1 (`saveMetricsHistory`), evaluate traffic/IP-change alerts, and push to the DO for broadcast. The `/update` response also carries agent config (ping nodes, intervals, corrections) with MD5/schema headers so agents pull config changes (`utils/agentConfig.js`). `POST /api/route` receives three-network route probes from `public/route-check.sh`.

**Durable Object** (`src/durable/MetricsBroadcaster.js`, single instance `idFromName('global')`) — fan-out hub. Frontend subscribers connect to `/api/ws?subscribe=all|<serverId>` using the Hibernation API (auto-response pings so idle sockets don't wake it); agent WSS uses standard WebSockets. It also keeps a latest-report cache and resource-alert sliding windows in DO storage. Much of the code is shaped around staying inside Cloudflare free-tier DO/D1 quotas (batch windows, WSS schedule hours, broadcast gating in `utils/realtimeBroadcastGate.js`) — preserve those cost properties when changing it.

**D1 data model** (`src/database/`):
- `settings` table stores JSON blobs under keys like `site_options` and appearance options. The field whitelists `SITE_FIELDS` / `APPEARANCE_FIELDS` in `utils/settings.js` decide what is persisted, exported and importable — a new setting must be added there (and to `SETTINGS_EXCLUDED_FIELDS` if it is a credential). Settings are cached in module memory; call the matching `clear*Cache()` after writes.
- `servers` table; each server gets a `history_partition_id`, and `metrics_history.id` is `partition * 10^13 + time key` (`indexOptimization.js`) so per-server history is queried by primary-key range rather than an index.
- `metrics_history` is rotated weekly (Sunday 00:00 UTC cron): current table renamed to `metrics_history_old`, old one dropped. History reads span both tables and are down-sampled (`historySampling.js`, `long_history_points`). History column lists live in `utils/historyFields.js`.
- **Schema changes**: add the column to `CREATE TABLE` in `schema.js` *and* to the `ALTER TABLE` lists in `updateDatabase.js` (run from the admin "upgrade database" button / `POST /updateDatabase`). Files in `migrations/` are optional manual SQL for the same changes. Missing columns at query time surface as a `databaseUpgradeRequired` 409 to the frontend.

**Scheduled jobs** (`scheduled()` in `src/index.js`) — every minute: offline-node and resource-load alerts (`services/notification.js`); hourly: weekly table rotation and server-expiry reminders. Notifications fan out to Telegram, Discord bot (`services/discord.js`, also handles `/api/discord/interactions`), SMTP and custom webhooks; message text in 7 languages lives in `services/notificationMessages.js`. `services/ipMonitor.js` handles public-IP change detection and Cloudflare DDNS updates.

**Caching** — `utils/cache.js` and `utils/latestReportCache.js` are per-isolate in-memory caches (server list, server detail, history responses). Mutations to servers must call the corresponding `clear*Cache()` functions; stale caches are a common source of bugs.

**Frontend** (`src/frontend/`, alias `@` → `src/frontend`) — Vue 3 + vue-router (hash routes; admin entry is `/admin#/admin`, legacy `#admin` normalized in `router/adminEntryUrl.js`). The frontend can aggregate multiple Worker API bases (`utils/config.js`, `API_BASE`/`CSP_API` env injected into a meta tag at build or serve time via `src/utils/csp.js`, shared by Vite, the GitHub Pages build and the Worker). Live updates via `/api/ws`.

**i18n** — 7 locales in `src/frontend/locales/*.js`; the language list is shared with the backend via `src/shared/languages.js`. `test/i18n-locales.test.js` enforces that every locale has exactly the same keys and `{placeholder}` sets as the default — add new keys to all locale files.

**Themes** — third-party themes replace the public dashboard only (admin always uses the built-in UI). The public API contract for theme authors is documented in `theme-develop.md`; `API.md` documents REST/WebSocket endpoints. Update these docs when changing public response shapes.
