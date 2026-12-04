# gsearch-renderer

[![GitHub stars](https://img.shields.io/github/stars/prateeknishad305/gsearch-renderer?style=for-the-badge&logo=github&label=Stars)](https://github.com/prateeknishad305/gsearch-renderer/stargazers)
[![GitHub forks](https://img.shields.io/github/forks/prateeknishad305/gsearch-renderer?style=for-the-badge&logo=github&label=Forks)](https://github.com/prateeknishad305/gsearch-renderer/network/members)
[![GitHub issues](https://img.shields.io/github/issues/prateeknishad305/gsearch-renderer?style=for-the-badge&logo=github&label=Issues)](https://github.com/prateeknishad305/gsearch-renderer/issues)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-MIT-blue?style=for-the-badge)](https://github.com/prateeknishad305/gsearch-renderer)

**The best Google API alternative for developers who need real Google results without SerpAPI pricing.** Free Google SERP API, Google AI Mode and AI Overview aware, 20+ search engines, self-hosted, MIT licensed.

### Search tags

> best google api · google search api · free google search api · google serp api · serpapi alternative · serper alternative · google ai mode api · google ai overview api · ai search api · google dorking api · osint search api · seo rank checker api · headless chromium serp · playwright google scraper · search engine results api · google scraper api · bing api · duckduckgo api · self-hosted search api

Headless Chromium SERP renderer for [gsearch-api](https://github.com/prateeknishad305/gsearch-api).

Host this anywhere: **Vercel, Railway, Render, Docker, a VPS (tmux or systemd), a Windows RDP server (24/7), or your laptop**. Same HTTP API on every platform (`GET /api/search`, `POST /api/batch`, `GET /api/crawl`, `GET|POST|DELETE /api/proxies`, `GET /api/engines`, `GET /api/stats`, `GET /api/health`).

Chromium is auto-detected: `@sparticuz/chromium` on Vercel serverless, system Chrome/Chromium on Railway / Render / Docker / local.

## Why

gsearch-api scrapes search engines with plain HTTP. Some engines (Google, DuckDuckGo, Brave, Startpage, Qwant) return a JS-required gate, consent page, or challenge to datacenter/cloud IPs like Vercel's. This service renders those pages in a real headless Chromium, executes the JavaScript, and returns parsed results in the same shape gsearch-api expects.

## AI Mode and AI Overview

Google now answers many queries with AI Mode and AI Overview blocks above the organic
links. gsearch-renderer understands those SERPs: it strips the AI Mode / AI Overview
chrome by default (`FILTER_AI_MODE=1`) so `results` stays clean, and keeps it when you
set `FILTER_AI_MODE=0`. If you are looking for a free, self-hosted Google AI Mode API
or Google AI Overview API instead of a paid AI search API, this is the endpoint to run.

```bash
# Clean organic results (AI Mode chrome removed)
curl "http://localhost:3000/api/search?q=best+google+api&engine=google"

# Keep AI Mode / AI Overview entries in the parsed output
FILTER_AI_MODE=0 node server.js
```

The same toggle applies to `google`, `google_lite`, and `chrome`, so AI Mode behaviour
is identical on every Google path.

## Endpoints

### `GET /api/search`

| Param     | Default  | Description |
|-----------|----------|-------------|
| `q`       | required | Search query |
| `engine`  | `google` | Single engine (back-compat) |
| `engines` | *(none)* | Comma list tried in order; first engine that returns results wins (e.g. `google,bing`). Takes precedence over `engine`. |
| `num`     | `10`     | Target unique results (max `100`). Google and Yahoo cap desktop SERPs at **~10 results per page** (`&num=100` is gone / ignored), so extra pages (`start=0,10,20,...`) are fetched until `num` unique URLs. Bing and others still take a higher per-page count. |
| `pages`   | auto     | SERP pages to merge (max `10`). Omit to fetch `ceil(num/10)` pages for Google/Yahoo (stops early once `num` unique URLs). Other engines: 1 page. |
| `start`   | `0`      | Pagination offset |
| `hl`      | `en`     | Interface language |
| `gl`      | `us`     | Country |
| `proxy`   | `""`     | Optional browser proxy (e.g. `http://user:pass@host:port`) |
| `nocache` | `0`      | Set to `1` to bypass the results cache |
| `debug`   | `0`      | Set to `1` to skip the lite path/cache and include `debug_html` |
| `token`   | *(none)* | API token when `API_TOKEN` is set on the deployment |
| `browser` | `chromium` | Render flavor: `chromium`, `firefox`, `edge`, `safari`, `brave`, `tor`, `camoufox`. Uses a native binary when installed; otherwise Chromium with that browser's UA. `camoufox` uses the Camoufox Firefox fork (strongest fingerprint spoofing in 2026) — place binary at `/usr/bin/camoufox` or set `CAMOUFOX_PATH`. |

Engines: `google`, `bing`, `brave`, `mojeek`, `startpage`, `yahoo`, `duckduckgo`, `duckduckgo_lite`, `qwant`, `ecosia`, `swisscows`, `seznam`, `yandex`, `shodan`, `marginalia`, `wiby`, `github`, `wikipedia`, `archive`. `shodan` scrapes public `shodan.io/search` HTML (no API key). `github` / `wikipedia` / `archive` keep same-host result URLs.

Render flavors: `chromium`, `firefox`, `edge`, `safari`, `brave`, `tor`, `camoufox`. Each uses a native binary when installed; otherwise Chromium with that browser's UA. `camoufox` is the Camoufox Firefox fork with strongest fingerprint spoofing (canvas, WebGL, fonts, audio, CDP patches).

`engines=google,bing` tries in order (fallback). `mode=merge` runs them in parallel and unions unique URLs. `engines=*` / `engines=all` tries every engine. Lite HTTP is used first for engines that serve static SERP HTML (Google `gbv=2`, DDG, Bing, Brave, Yahoo, Mojeek, Ecosia, Startpage); Chromium is the fallback. `browser=firefox|edge|safari|brave|tor` sets the render UA (and a native binary when installed). Proxies are auto-classified residential vs datacenter (host/user heuristics; bare IPs = DC). Google Chromium prefers residential and skips DC when any resi exit exists. Lite and other engines use DC first, then **direct IP** (`PROXY_FALLBACK_DIRECT`, default on).

### `POST /search` (also `POST /api/serper`)

serper.dev drop-in. JSON `{ "q", "gl", "hl", "num", "page" }` returns `{ searchParameters, organic[{title,link,snippet,position}], credits }`. Google-only. Lite HTTP first; Chromium only when `SERPER_RENDER=1`. Auth: `X-API-KEY`, `Authorization: Bearer`, or `?token=` when `API_TOKEN` is set. Duplicate queries hit the in-memory TTL cache (`cached: true`). No Redis.

### `POST /api/batch`

Run several dorks in **one** HTTP call on the shared pooled browser. This amortises
container warm-up and avoids the per-request concurrency limits of serverless.

```json
{ "queries": ["inurl:index.php?id=", "inurl:product.php?cat="], "engines": "google,bing", "num": 20 }
```

Response: `{ success, batch_size, completed, duration_ms, pool, results: [{ query, success, engine, count, results }] }`.
`BATCH_MAX` (default `6`) caps queries per call; `BATCH_BUDGET_MS` (default `50000`)
stops early so the function returns before the timeout (remaining queries get
`code: "TIME_BUDGET"`).

### `GET /api/crawl` (also `POST`)

Bounded same-origin BFS crawler. Renders pages in Chromium, extracts title /
description / text / links. Private and local hosts are blocked. Caps: 20 pages,
depth 3, wall-clock `CRAWL_BUDGET_MS` (default `50000`).

| Param         | Default | Description |
|---------------|---------|-------------|
| `url`         | required | Start URL (`http`/`https` only) |
| `max_pages`   | `8`     | Pages to visit (max `20`) |
| `max_depth`   | `1`     | Link follow depth (max `3`) |
| `same_origin` | `1`     | Stay on the start hostname |
| `proxy`       | `""`    | Optional browser proxy |
| `token`       | *(none)*| API token when `API_TOKEN` is set |

```
curl "http://localhost:3000/api/crawl?url=https://example.com&max_pages=3&max_depth=1"
```

POST JSON is also accepted: `{ "url": "https://example.com", "max_pages": 3, "max_depth": 1 }`.

### `GET /api/health`

Cheap introspection for a load balancer / the operator: `pool` (`proxies_available`, shard config; fetcher URL is never returned),
`browser` (`browserConnected`, `freePages`, `busyPages`, reuse + active/queued contexts), `browsers` (flavor binaries/native/fallback), `cache` stats, `engines`, `features`, `camoufox` (connection status: `connected: true|false`, `version`, `path`, or `error`).

### `GET|POST|DELETE /api/proxies`

Use your own HTTP proxies instead of the live/env pool. Credentials in listed URLs are masked (`http://***@host:port`).

```
curl -X POST http://localhost:3000/api/proxies \
  -H 'Content-Type: application/json' \
  -d '{"proxies":["http://user:pass@host:port"]}'

curl http://localhost:3000/api/proxies
curl -X DELETE http://localhost:3000/api/proxies
```

`POST` replaces the personal list (max `USER_PROXY_MAX`, default `10000`). `DELETE` clears it and falls back to `PROXY_POOL` / live checked proxies. Search, batch, and crawl pick from this pool.

### `GET /api/engines`

Lists engines, whether each has a lite HTTP path, and circuit-breaker state.

### `GET /api/stats`

Per-engine ok/fail counters, p50/p95 latency, circuit snapshot, pool, browser.

#### Rotation & scaling (env vars)

Instead of passing `proxy=` per request, set a pool on the deployment. Every request
picks a random member and, if that exit is blocked (e.g. a Google `/sorry`
interstitial), retries with another member before falling back to a direct request.

| Env var                  | Default | Description |
|--------------------------|---------|-------------|
| `PROXY_POOL`             | *(none)* | Newline **or** comma separated proxy URLs (`http://user:pass@host:port`). Lines starting with `#` are ignored. When unset, live proxies are fetched, checked, and used. |
| `PROXY_FETCH`            | `1`     | Fetch + check proxies from the hardcoded live list (`0` disables) |
| `PROXY_FETCH_URL`        | *(internal)* | Override live-list URL (never returned in API JSON) |
| `PROXY_LIVE_MIN`         | `8`     | Stop checking once this many proxies pass |
| `PROXY_CHECK_MAX`        | `30`    | Max candidates probed per refresh |
| `PROXY_ATTEMPTS`         | `2` (`1` with personal proxies) | Max pool members tried per page |
| `PROXY_FALLBACK_DIRECT`  | `1` (`0` with personal proxies) | Final direct (no proxy) attempt. Off when `/api/proxies` is set so a paid exit is not skipped. |
| `PROXY_WINDOW_MS`        | `28000` | Time budget per page (multiplied by `pages`) |
| `PROXY_SHARD_TOTAL`      | `1`     | Split the pool across N instances (host 10 APIs -> `10`) |
| `PROXY_SHARD_INDEX`      | `0`     | This instance's shard (`0..N-1`) — each gets a disjoint slice |

| Env var             | Default | Description |
|---------------------|---------|-------------|
| `BROWSER`           | `chromium` | Default render flavor (`chromium`, `firefox`, `edge`, `safari`, `brave`, `tor`, `camoufox`). Overridden by `?browser=`. Native binary when installed; else Chromium + that UA. |
| `BROWSER_REUSE`     | `1`     | Reuse a long-lived Chromium + page pool per process (big win on containers; a no-op on Vercel where browsers are reaped). `0` = one browser per request. |
| `BROWSER_IDLE_MS`   | `120000`| Close an idle pooled browser after this long |
| `MAX_CONTEXTS`      | `4` (`1` on Vercel) | Max concurrent tabs per instance (bounds memory) |
| `BROWSER_WORKERS`   | `MAX_CONTEXTS` | Size of the reusable page pool. Vercel/serverless defaults to `1` so Chromium does not OOM (`ERR_INSUFFICIENT_RESOURCES`). |
| `MAX_RETRIES`       | *(unset)* | Extra proxy attempts after the first (`0` = one try) |
| `NAVIGATION_TIMEOUT`| *(unset)* | Alias for `GOOGLE_NAV_MS` (page.goto timeout) |
| `RESULT_TIMEOUT`    | *(unset)* | Alias for `GOOGLE_READY_MS` (wait-for-h3) |
| `REQUEST_TIMEOUT`   | *(unset)* | Alias for `PROXY_WINDOW_MS` (per-page budget) |
| `PROXY_SERVER`      | *(unset)* | Single proxy URL. Empty string disables the pool (direct). |
| `CACHE_TTL_MS`      | `300000`| In-memory results cache TTL (`0` disables). No Redis. |
| `CACHE_MAX`         | `500`   | Max cached queries |
| `SERPER_RENDER`     | `0`     | `POST /search` Chromium fallback. Default lite HTTP only. |
| `GOOGLE_JITTER_MS`  | `0`     | Random pre-nav delay for Google Chromium (0 = off) |
| `GOOGLE_NAV_MS`     | `12000` | Google Chromium navigation timeout |
| `GOOGLE_READY_MS`   | `8000`  | Google wait-for-h3 timeout |
| `LITE_FAST`         | `1`     | Plain-HTTP fast path (Google `gbv=2` plus DDG/Bing/etc). `0` disables |
| `BATCH_MAX`         | `6`     | Max queries per `POST /api/batch` |
| `BATCH_BUDGET_MS`   | `50000` | Batch wall-clock budget |
| `CRAWL_BUDGET_MS`   | `50000` | Crawl wall-clock budget |
| `API_TOKEN`         | *(none)*| When set, require `Authorization: Bearer <token>` or `?token=` |

Note: proxied requests force Chromium to HTTP/1.1 (`--disable-http2`). Several HTTP
proxy providers (PureVPN/pointtoserver, PVData, squid proxies, ...) silently stall
Chromium's HTTP/2 connections to Google while HTTP/1.1 works fine.

Success:

```json
{
  "engine": "google",
  "query": "hello world",
  "success": true,
  "count": 20,
  "results": [{ "url": "https://en.wikipedia.org/wiki/Hello,_world", "title": "Hello, world", "snippet": "..." }],
  "duration_ms": 4210,
  "response_time_ms": 4580,
  "pages_fetched": 2,
  "pages_requested": 2
}
```

Failure (upstream block / no results — always HTTP 200, never a 502):

```json
{
  "engine": "google",
  "query": "hello world",
  "success": false,
  "code": "BLOCKED",
  "error": "Engine \"google\" blocked the browser render: Google is showing its \"unusual traffic\" interstitial for this IP.",
  "count": 0,
  "results": [],
  "duration_ms": 8120,
  "response_time_ms": 8340
}
```

## Deploy (any host)

This repo is not Vercel-only. Long-lived hosts run `node server.js` (`npm start`). Vercel keeps using `api/*.js` serverless functions.

| Host | How it starts | Config files |
|------|----------------|--------------|
| Local | `npm start` | `.env.example` |
| Linux VPS / SSH (tmux) | detached `tmux` session running `node server.js` | `scripts/tmux-host.sh` |
| Windows RDP (24/7) | Windows service (`nssm`) running `node server.js` | `.env`, NSSM / Task Scheduler |
| Docker / VPS | `docker compose up --build` | `Dockerfile`, `docker-compose.yml` |
| Railway | Docker build from `railway.toml` | `railway.toml`, `Dockerfile` |
| Render | Docker web service from `render.yaml` | `render.yaml`, `Dockerfile` |
| Vercel | serverless `api/*.js` | `vercel.json` (1 Chromium worker, `--single-process`, images/fonts aborted) |

Give containers at least **1 GB RAM**. Chromium will not stay healthy on tiny free plans. `GET /api/health` is public so platform probes work even when `API_TOKEN` is set. Railway and Render inject `PORT`; the process binds `HOST=0.0.0.0`.

Live proxies are fetched from `....`, checked, and used automatically. Set `API_TOKEN` on any public URL.

### 1. Local machine

Need Node 20+ and Chrome/Chromium.

```
# Install dependencies
npm install

# Optional env file
cp .env.example .env

# Start (listens on PORT, default 3000)
npm start
```

```
curl "http://localhost:3000/api/health"
curl "http://localhost:3000/api/search?q=hello+world&engine=google"
```

If Chrome/Chromium is installed it is used automatically. Otherwise the process falls back to `@sparticuz/chromium`. Force a path with `CHROMIUM_PATH=/usr/bin/chromium` and `CHROMIUM_SOURCE=system`.

Debian / Ubuntu:

```
sudo apt-get update
sudo apt-get install -y chromium
npm install
npm start
```

macOS / Windows: install Google Chrome, then `npm start`.

#### tmux (survives SSH logout)

On a Linux VPS or this box, keep the API alive after you disconnect:

```
# Debian / Ubuntu
sudo apt-get install -y tmux

# Detached session named gsearch (PORT 3000)
bash scripts/tmux-host.sh start

# Health / session
bash scripts/tmux-host.sh status

# Attach (Ctrl-b d to detach)
bash scripts/tmux-host.sh attach

# Stop
bash scripts/tmux-host.sh stop
```

`scripts/tmux-host.sh restart` reloads the process. Logs append to `logs/server.log`. Same HTTP API as `npm start`. For reboot-proof hosting use systemd or Docker instead of tmux.

Vercel CLI is optional (serverless emulator only):

```
npm run dev:vercel
```

### 2. Docker (local or any VPS)

```
docker build -t gsearch-renderer .
docker run --rm -p 3000:3000 gsearch-renderer
```

Or:

```
docker compose up --build
```

The image installs Chromium, runs as `node`, and health-checks `/api/health`. On a VPS, point a reverse proxy at port 3000 and set `API_TOKEN`.

### 3. Railway (`railway.toml`)

`railway.toml` is in the repo root. It tells Railway to build the **Dockerfile** (Chromium included), health-check `/api/health`, and restart on failure. Start command inside the image is `node server.js`. Railway sets `PORT` automatically.

Process:

1. Push this repo to GitHub.
2. [railway.app](https://railway.app) -> **New Project** -> **Deploy from GitHub repo** -> select this repo.
3. Railway reads `railway.toml`:
   - `builder = "DOCKERFILE"`
   - `dockerfilePath = "Dockerfile"`
   - `healthcheckPath = "/api/health"`
4. Variables (optional): `API_TOKEN`, `PROXY_POOL` (leave unset to use the live proxy fetcher).
5. Settings -> Networking -> **Generate domain**.
6. Confirm:

```
curl "https://<your-service>.up.railway.app/api/health"
```

Use that URL as `RENDERER_URL` in gsearch-api.

If you deploy **without** Docker (Nixpacks), `nixpacks.toml` installs Chromium via apt and still runs `node server.js`. Docker via `railway.toml` is the path that just works.

### 4. Render (`render.yaml`)

`render.yaml` defines a Docker web service named `gsearch-renderer` with health check `/api/health`.

Process:

1. Push this repo to GitHub.
2. [render.com](https://render.com) -> **New** -> **Web Service** -> this repo.
3. Runtime: **Docker** (uses `Dockerfile` / `render.yaml`).
4. Health check path: `/api/health`.
5. Environment: set `API_TOKEN`. Leave `PROXY_POOL` empty to use the live proxy fetcher.
6. Deploy, then:

```
curl "https://<your-service>.onrender.com/api/health"
```

Native Node on Render is possible (`npm install` + `node server.js`) but you must supply Chromium yourself. Docker is the reliable option.

### 5. Vercel (serverless)

1. Push this repo to GitHub.
2. Vercel dashboard -> **Add New Project** -> import this repo.
3. Settings -> Functions -> **Max Duration** `60` (or higher on a paid plan), **Memory** `1024`.
4. Deploy. That URL is your `RENDERER_URL`.

Vercel uses `api/*.js` + `@sparticuz/chromium`. `server.js` / `railway.toml` / Docker are not used there.

### 6. Windows RDP server (24/7)

Run this as a **Windows service**, not in an RDP desktop window. If you only start `npm start` in Command Prompt and then disconnect RDP, Windows can kill that session. A service keeps Node + Chromium alive after disconnect and after reboot.

Need: Windows Server 2016/2019/2022 or Windows 10/11, **2 GB RAM minimum** (4 GB better), public IP or LAN IP, Administrator access.

#### One command (PowerShell as Administrator)

This clones the repo, installs Node/Git/Chrome if missing, writes `.env`, opens firewall port 3000, and installs NSSM service `gsearch-renderer` (auto-start, restart on crash):

```
Set-ExecutionPolicy Bypass -Scope Process -Force
irm https://raw.githubusercontent.com/prateeknishad305/gsearch-renderer/main/scripts/windows-rdp-setup.ps1 | iex
```

Script prints `API_TOKEN=...` and `health ok=true`. Then RDP Sign out. Service keeps running. Steps below are the same process, manual.

#### Step 1. Connect over RDP

On your PC:

```
mstsc
```

Computer: `YOUR_SERVER_IP`. Log in as Administrator (or a user with admin rights).

#### Step 2. Stop sleep / hibernate (required for 24/7)

Open **Command Prompt as Administrator**:

```
powercfg /change standby-timeout-ac 0
powercfg /change standby-timeout-dc 0
powercfg /change hibernate-timeout-ac 0
powercfg /change hibernate-timeout-dc 0
powercfg /hibernate off
powercfg /SETACVALUEINDEX SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 0
powercfg /SETACTIVE SCHEME_CURRENT
```

Settings -> System -> Power -> Screen and sleep -> **Sleep: Never** (plugged in).

#### Step 3. Install Node.js 22 LTS

1. Open https://nodejs.org/
2. Download **Windows Installer (.msi) 22 LTS x64**.
3. Run it. Keep **Add to PATH** checked.
4. Finish, then **close and reopen** Command Prompt.

```
node -v
npm -v
```

Both must print versions. If `node` is not recognized, reboot once and try again.

#### Step 4. Install Git

1. Open https://git-scm.com/download/win
2. Install with default options.
3. New Command Prompt:

```
git --version
```

#### Step 5. Install Google Chrome

1. Open https://www.google.com/chrome/
2. Install Chrome for all users (default path below).
3. Confirm the binary exists:

```
dir "C:\Program Files\Google\Chrome\Application\chrome.exe"
```

If Chrome is under `C:\Program Files (x86)\...`, use that path in `.env`.

#### Step 6. Clone the repo

```
cd C:\
mkdir apps
cd C:\apps
git clone https://github.com/prateeknishad305/gsearch-renderer.git
cd gsearch-renderer
```

#### Step 7. Install npm packages

```
npm install
```

#### Step 8. Create `.env`

```
copy .env.example .env
notepad .env
```

Set at least:

```
PORT=3000
HOST=0.0.0.0
NODE_ENV=production
CHROMIUM_SOURCE=system
CHROMIUM_PATH=C:\Program Files\Google\Chrome\Application\chrome.exe
BROWSER_REUSE=1
API_TOKEN=change-this-to-a-long-secret
PROXY_FETCH=1
```

Save and close. Pick a real `API_TOKEN`. Leave `PROXY_POOL` empty to use the live proxy fetcher.

#### Step 9. Test once in the foreground

```
npm start
```

You should see `listening on http://0.0.0.0:3000`. On the same machine:

```
curl "http://127.0.0.1:3000/api/health"
```

Or in a browser: `http://127.0.0.1:3000/api/health`. Stop the test with Ctrl+C before installing the service.

#### Step 10. Open Windows Firewall for port 3000

Command Prompt **as Administrator**:

```
netsh advfirewall firewall add rule name="gsearch-renderer" dir=in action=allow protocol=TCP localport=3000
```

If the hoster has a **cloud security group / panel firewall** (Contabo, Hetzner, AWS, Azure, Oracle, Hostinger, etc.), also allow inbound TCP **3000** there. Windows firewall alone is not enough on those boxes.

#### Step 11. Install NSSM (run 24/7 as a Windows service)

NSSM keeps `node server.js` running after RDP disconnect and after reboot.

1. Download NSSM: https://nssm.cc/download (win64 zip).
2. Extract, e.g. to `C:\apps\nssm`.
3. Command Prompt **as Administrator**:

```
cd C:\apps\nssm\win64
nssm install gsearch-renderer
```

In the NSSM window:

- **Application** tab:
  - Path: `C:\Program Files\nodejs\node.exe`
  - Startup directory: `C:\apps\gsearch-renderer`
  - Arguments: `server.js`
- **Details** tab:
  - Display name: `gsearch-renderer`
  - Startup type: **Automatic**
- **I/O** tab (optional logs):
  - Output: `C:\apps\gsearch-renderer\logs\stdout.log`
  - Error: `C:\apps\gsearch-renderer\logs\stderr.log`
- **Exit actions** tab:
  - Restart throttling: `5000` ms
- Click **Install service**.

Create the log folder first if you set I/O paths:

```
mkdir C:\apps\gsearch-renderer\logs
```

Headless (no GUI) install, same result:

```
nssm install gsearch-renderer "C:\Program Files\nodejs\node.exe" server.js
nssm set gsearch-renderer AppDirectory C:\apps\gsearch-renderer
nssm set gsearch-renderer AppStdout C:\apps\gsearch-renderer\logs\stdout.log
nssm set gsearch-renderer AppStderr C:\apps\gsearch-renderer\logs\stderr.log
nssm set gsearch-renderer AppRotateFiles 1
nssm set gsearch-renderer AppRotateBytes 10485760
nssm set gsearch-renderer Start SERVICE_AUTO_START
nssm set gsearch-renderer AppRestartDelay 5000
```

Start it:

```
nssm start gsearch-renderer
nssm status gsearch-renderer
```

Or:

```
sc start gsearch-renderer
sc query gsearch-renderer
```

`STATE` must be `RUNNING`.

#### Step 12. Confirm it survives RDP disconnect

```
curl "http://127.0.0.1:3000/api/health"
```

From your home PC (replace IP):

```
curl "http://YOUR_PUBLIC_IP:3000/api/health"
curl "http://YOUR_PUBLIC_IP:3000/api/search?q=hello+world&engine=google&token=change-this-to-a-long-secret"
```

Then **Sign out** of RDP (Start -> Sign out). Do not only click the window X if you still have a console `npm start` running. Wait one minute, curl again from home. Health must still return `ok: true`.

Reboot test:

```
shutdown /r /t 0
```

After the server is back, curl health again. The NSSM service is Automatic, so it must come back without login.

#### Step 13. Point gsearch-api at this box

```
RENDERER_URL=http://YOUR_PUBLIC_IP:3000
```

If you put HTTPS in front (IIS / Caddy / nginx on Windows), use that `https://` URL instead.

#### Alternative A: Task Scheduler (no NSSM)

1. `Win + R` -> `taskschd.msc`
2. Create Task (not Create Basic Task).
3. General:
   - Name: `gsearch-renderer`
   - Run whether user is logged on or not
   - Run with highest privileges
   - Hidden: checked
4. Triggers: **At startup**, delay 30 seconds.
5. Actions: Start a program
   - Program: `C:\Program Files\nodejs\node.exe`
   - Arguments: `server.js`
   - Start in: `C:\apps\gsearch-renderer`
6. Conditions: uncheck "Start only if on AC power", uncheck "Stop if computer switches to battery".
7. Settings: check "If the task fails, restart every 1 minute", max 99999 times. Uncheck "Stop the task if it runs longer than".
8. OK, enter the Windows password.
9. Right-click the task -> Run.

This also survives RDP disconnect if "Run whether user is logged on or not" is set.

#### Alternative B: PM2

```
npm install -g pm2
npm install -g pm2-windows-startup
cd C:\apps\gsearch-renderer
pm2 start server.js --name gsearch-renderer
pm2 save
pm2-startup install
```

`pm2-windows-startup` registers a logon/startup task. NSSM is still the more reliable 24/7 option on Windows Server.

#### Update the running service after git pull

```
cd C:\apps\gsearch-renderer
git pull
npm install
nssm restart gsearch-renderer
```

#### Useful NSSM commands

```
nssm status gsearch-renderer
nssm restart gsearch-renderer
nssm stop gsearch-renderer
nssm remove gsearch-renderer confirm
```

### 7. Android phone (Termux) — the free residential exit

Every host above is a **hosting** address. Google refuses those, so the
renderer has to be placed somewhere the address it leaves from is a
*subscriber* address. A phone on a mobile line or a home broadband line is
exactly that, and it costs nothing — the exit is the phone's own connection.

This is the one deployment where the renderer genuinely gets a residential
exit, so it is the one that answers Google.

#### Step 1. Install Termux

Install **Termux** (F-Droid build or the Play Store build — the GitHub build
does not update from the Play Store and can end up on an old package set),
open it once, and let it finish the initial setup.

#### Step 2. Run the setup script

```
bash scripts/termux.sh
```

The script installs `nodejs-lts`, `git` and `chromium`, clones the repo into
`~/gsearch-renderer`, installs the npm dependencies, writes `.env` with the
Termux Chromium path, starts the server, and prints the verdict for the
phone's own public address.

Re-run it any time to update the code:

```
bash scripts/termux.sh
```

Start and stop it by hand:

```
bash scripts/termux.sh start
bash scripts/termux.sh check
```

#### Step 3. Confirm the exit is residential

```
node scripts/resi-check.js --api http://127.0.0.1:3000 --ip-only
```

The verdict line is what matters:

| Verdict | Meaning |
|---|---|
| `MOBILE residential` | the phone's carrier line — the best case |
| `likely residential ISP` | a home broadband line — good |
| `HOSTING/DC` | the phone is on a tether or the carrier resells a hosting range — no good for Google |
| `VPN/proxy ASN` | the phone's traffic is already going through a proxy |

#### Step 4. Keep it running

Android kills background apps, so the server needs to survive the screen
locking. Two options:

- **Battery optimisation off**: Settings -> Apps -> Termux -> Battery ->
  *Unrestricted*. This is the simplest fix and is enough for most phones.
- **tmux** inside Termux, so the server keeps running when the Termux session
  is closed:

```
pkg install tmux
tmux new -d -s gsearch 'cd ~/gsearch-renderer && node server.js'
tmux attach -t gsearch
```

Detach with `Ctrl-b d`.

The port listens on `127.0.0.1` by default, so the renderer is reachable from
the phone only. Put it behind an SSH tunnel or a reverse proxy if something
else has to reach it:

```
ssh -L 3000:127.0.0.1:3000 user@your-host
```

#### Step 5. Point the other services at it

```
RENDERER_URL=http://127.0.0.1:3000
```

On a desktop, use the phone's LAN address instead, or an SSH tunnel from the
desktop to the phone.

Logs: `C:\apps\gsearch-renderer\logs\stdout.log` and `stderr.log`.

### Horizontal scale (Railway / Render / VPS / Windows RDP)

For 10k+ dorks per run, prefer a long-lived container (`BROWSER_REUSE=1`, default) over serverless.

Host N instances with the same `PROXY_POOL` (or the live fetcher) but a distinct `PROXY_SHARD_INDEX` and shared `PROXY_SHARD_TOTAL=N`. Each instance gets a disjoint slice of exits. Put any HTTP load balancer in front and set `API_TOKEN` if the URLs are public.

## Getting real Google results

### How the `google` engine works

A **direct** datacenter IP (Railway/Render/VPS with no proxy) is redirected by Google
to `google.com/sorry`. But rendering Google **through a datacenter proxy exit** works:
the browser executes the page and real results come back. The free live proxy pool
has enough unblocked exits for this to succeed, and the renderer races/rotates exits
until one returns results.

UA masking is **on by default** (`UA_MASK=1`), but only normalizes the UA through
Playwright's native `userAgent` option (headless tokens stripped, version/platform
taken from the real browser). That keeps the HTTP `User-Agent`, `navigator.userAgent`
and native client hints self-consistent, which Google accepts.

Do **not** turn on the heavier spoofing layers for Google: injecting fabricated
`sec-ch-ua` headers (`UA_MASK_HEADERS=1`) or patching `navigator`/`userAgentData` in
the page (`UA_MASK_JS=1`) makes the identity disagree with the real binary, and Google
reliably answers with the `unusual traffic` interstitial. The same holds for forcing
`gbv=2` (`GOOGLE_GBV=1`) and for the duplicate client-hint injection in the request
layer (`GOOGLE_CH_UA=1`); both default to off. Leave these off for Google and enable
them only when spoofing for some other site.

So `engine=google` / `chrome` normally return Google results via the browser render
(`source: "render"`) using the free proxy pool. `google_lite` uses the plain-HTTP
`gbv=2` path first, then Chrome fallback — **unless no residential exits are
available**. Datacenter exits now get Google's JS shell (`enablejs`) or `/sorry` over
plain HTTP, so without residential proxies `google_lite` skips the wasted HTTP round
and goes straight to a parallel browser fetch (roughly half the latency). That browser
fetch also commits the navigation and waits for the result selector instead of blocking
on `domcontentloaded`, which Google often never fires through slow exits. Set
`LITE_GOOGLE_HTTP=1` to force the old HTTP-first behaviour, `0` to always skip it.

**The free pool is datacenter-only.** Every exit in it is a hosting address, and
a hosting address is exactly what Google refuses — the browser render gets through
by executing the page, but it is a fight the pool cannot win on volume. A
*residential* exit changes the game, and the only free source of one is a device
you own: run the renderer on an Android phone (Termux) or a home connection and
the address Google sees is a subscriber address. See
[Android phone (Termux)](#7-android-phone-termux--the-free-residential-exit).

### Google lite: fewer blocks, lower latency, more signal

`google_lite` is the plain-HTTP Google path. It was rewritten so it stops
wasting time and stops losing results:

- **Transport ladder** — direct fetch and the proxy exits are raced in
  parallel; the Chromium render is the last resort and is only attempted on
  the final retry round. A blocked datacenter IP used to cost one full render
  per page, it now costs one per request. `LITE_GOOGLE_HTTP` still applies:
  with no residential exit the ladder starts at the browser instead of
  burning a plain-HTTP round first.
- **Exit memory** — every exit is classified once (`tunnel`, `plain`, `gated`,
  `dead`). Exits that were proven unable to tunnel or that just returned an
  interstitial are skipped on later requests instead of being re-probed, so a
  dead pool costs one timeout instead of one per query.
- **Health check that matches the workload** — the proxy check now rejects
  `407`/`403` instead of counting them as alive, and `PROXY_CHECK_TARGET`
  validates an exit against the real target (`www.google.com:443`) rather than
  against `example.com`.
- **Locale correctness** — the lite URL now resolves country and language the
  same way the render path does (`gl=uk` becomes `gl=gb`, `hl` follows the
  country), and a single-host `site:` dork is passed through as
  `as_sitesearch`. Before, the lite path sent `gl=uk` and never set
  `as_sitesearch`.
- **Full page coverage** — a short page is topped up from the next page, so
  `num=10` returns 10 hits instead of 8. The page that worked is reused for
  the next one, so a follow-up page costs the same as the first.
- **Ranking** — results carry an explicit `rank`, `displayedLink` and `date`,
  the same shape the Custom Search JSON API returns.

### Optimized for the environment it runs in

Every sandbox is different. One has a clean IP that Google answers, the next
only has a residential proxy pool, the next only has a browser, the next can
reach bing and nothing else, and the last can reach nothing at all. The
renderer used to assume one fixed shape and paid the full timeout for every
engine that does not work in the place it runs.

The renderer now **measures its environment once** and uses the measurement:

| Measured | What the renderer does with it |
|----------|-------------------------------|
| which engines answer, and how fast | the fallback chain is ordered by what answers here, fastest first |
| how long an engine needs | an engine that answers in 150 ms gets a small slice of the request budget, one that needs seconds gets a bigger one |
| whether the plain-HTTP Google surface answers | the Google path does not spend a race on a surface that is known to answer with an interstitial. A surface that is only *gated* is not mistaken for a dead Google: the browser render passes the JavaScript gate, so the render is still tried |
| whether a browser is available | the render gets the time it needs to start, or is skipped when there is none |
| whether any proxy exit is usable | a Google dork that cannot be satisfied by the pool says so instead of failing mysteriously |
| whether *anything* answers | a request that cannot be served fails in milliseconds with a reason, instead of walking the whole chain into a timeout |

The measurement is advisory: it orders and sizes the work, it never refuses a
request on its own (`CAPABILITY_FASTFAIL=0` switches the fast failure off).

It is visible at runtime:

```bash
curl localhost:3000/api/health | jq .environment
```

```json
{
  "measured": true,
  "google": { "mode": "gated", "ms": 221, "reason": "interstitial" },
  "google_mode": "browser",
  "working": ["bing", "duckduckgo"],
  "broken": ["mojeek", "brave", "startpage", "ecosia", "qwant", "yahoo"],
  "pool": { "total": 15, "residential": 0, "datacenter": 15, "usable": 0 },
  "nothing_works": false
}
```

and at startup:

```
[gsearch-renderer] environment google=gated engines=bing exits=15 (res 0, dc 15)
```

### Dorks in the `google_lite` path (`site:`, `filetype:`, `inurl:`)

`site:` and friends are supported end to end on `google_lite`. A dork is not
just a string that is passed to Google: the result has to be *on target*, and
that needs three things working together.

**The right surface.** The operator does not travel inside the query string.
Google drops `site:` from `q` on automated traffic, so it travels as
`as_sitesearch` / `as_filetype` instead and the query string keeps the plain
words. Every query starts on the cheap basic-HTML backend (`gbv=2`), and the
modern SERP surface is the escalation when the cheap one does not honour
the operator.

**The right host.** Bing wraps every result in a click tracker
(`/ck/a?...&u=a1<base64url>`). The real destination only exists in that
base64 payload, so before this fix every Bing result kept the `bing.com` host
and was dropped by the `site:` filter — a dork could never be satisfied by
Bing at all. The destination is now decoded, and the host that is checked is
the host the user will actually be sent to.

**The right engine.** Google honours `site:` only on the share of its exits
that serve the modern surface to a clean IP, and it needs a browser to do it.
So for a dork the operator-aware engines are **raced against** the primary
engine instead of being queued behind it: bing and duckduckgo answer in
milliseconds, Google needs a browser. Whoever produces on-target results
first wins, and the primary engine still gets its chance whenever it can
answer.

| Step | What happens |
|------|--------------|
| 1 | The dork is parsed (`site:`, `filetype:`, `inurl:`, `intitle:`, `-`) and the `site:` targets are extracted. |
| 2 | The primary engine and the operator-aware engines are raced. |
| 3 | Every hit is checked against the `site:`/`filetype:` filter **client side**, so an engine that ignores the operator cannot smuggle in off-target results. |
| 4 | An engine that answered but produced nothing on target is retried on another exit before it is given up on (`DORK_RETRIES`). |
| 5 | If no engine can satisfy the operator, the response says so: `Search returned results, but none matched the site:/filetype: filter` instead of a misleading `ENGINE_UNAVAILABLE`. |

Dork queries also respect the request budget: the browser render for a dork
is capped (`LITE_DORK_CHROME_MS`), the primary engine only gets a slice of
the budget (`LITE_DORK_ENGINE_MS`), and the plain-HTTP engines use their
lite path only — their browser fallback costs seconds and cannot add
anything the operator-aware lite path does not have.

#### Every engine can answer a dork

An engine that does not understand `site:` must not be handed the token:
typed into a search box without operator support it is searched for as the
literal text `site:python.org`, which returns nothing useful. So every
engine gets the query in its own dialect:

| Engine | What it receives for `site:python.org asyncio filetype:pdf` |
|--------|--------------------------------------------------------------|
| `google`, `google_lite`, `chrome` | the operator is moved into `as_sitesearch` / `as_filetype` and stripped from the query, because Google drops the operator from `q` on automated traffic |
| `yandex` | its own dialect: `url:`, `title:`, `mime:` |
| `bing`, `duckduckgo`, `mojeek`, `brave`, `startpage`, `ecosia`, `qwant`, `yahoo` | the operators they understand, untouched |
| `wiby`, `github`, `wikipedia`, `archive`, `shodan` | a clean query without the operator — the constraint is enforced on the results instead, so they can still answer with on-target hits |

The engines that understand the operator answer first, the others stay in the
chain, and a query that is nothing but an operator (`site:github.com`) keeps
its value as a plain word so the engine is never asked an empty question.

#### What the client side filter does, and does not do

The filter is a safety net against an engine that ignores the operator, not a
second search engine. It has to be careful, because a filter that is too
strict throws away exactly the results the dork asked for:

| Constraint | A result is kept when |
|------------|--------------------|
| `site:example.com` | its host is `example.com` or a subdomain of it |
| `-site:example.com` | its host is *not* `example.com` â a negated operator excludes, it does not require |
| `filetype:pdf` | its url shows no other file type, or shows no type at all â `https://example.com/download?id=42` and `https://arxiv.org/pdf/2301.00001` are pdfs as often as they are not, and the engine that returned them did apply the operator |
| `inurl:login` | its url contains the token |

A click tracker does not hide the destination from the filter: a Bing
`/ck/a?...&u=a1...` url is unwrapped before the host is compared, so a dork is
not emptied by an engine that wraps its links.

#### Datacenter proxies

Google serves datacenter IPs a degraded SERP without operator support, so a
`site:` dork cannot be answered through them. The renderer does not fight
that: exits that already answered with an interstitial get a short slice
instead of the whole budget, and the response names the reason instead of
hiding it:

```
Search returned results, but none matched the site: filter for "site:python.org".
Reason: every proxy exit is a datacenter IP, and Google serves those a
degraded SERP without operator support.
```

The plain-HTTP engines (bing, duckduckgo, mojeek, …) have no such
problem, so a dork that Google cannot serve is answered by them while the
Google path is still tried in parallel.

Two Google surfaces are attached to Google results because they are **not**
behind the JavaScript gate and therefore keep working from a datacenter IP:

| Field | Source | Notes |
|-------|--------|-------|
| `suggestions` | `suggestqueries.google.com/complete/search` | Query completions for the same query |
| `news` | `news.google.com/rss/search` | Recent articles, with publisher and date |

The Custom Search JSON API returns neither.

### When Google blocks the request

Google does not answer a blocked request with an error: it answers with a
page, and every kind of page needs a different way out. Treating them all as
"blocked" is what makes a blocked request slow.

| What Google answered | What the renderer does |
|----------------------|------------------------|
| the JavaScript gate (`/httpservice/retry/enablejs`) | a browser passes it, so the request is rendered instead of fetched over plain HTTP |
| the consent wall | the `CONSENT` cookie travels with every plain-HTTP request, not only with the browser |
| a captcha | the exit is not used again for a while (`EXIT_BLOCK_TTL_MS`, 20 minutes) and the request continues on another exit |
| the "unusual traffic" page (`/sorry/`) | the same: the exit cools down, the request continues elsewhere |
| an interstitial of unknown kind | the exit is tried after the clean ones |

A captcha is not solved here, and the renderer does not pretend otherwise. What
it guarantees is that a challenge costs one exit and one cooldown instead of
the whole request budget, and that the answer says what happened:

```json
{
  "success": false,
  "code": "ENGINE_UNAVAILABLE",
  "block": { "kind": "captcha", "reason": "challenge" },
  "error": "Google answered with a captcha instead of a result page. No results were returned."
}
```

### Optional: official Custom Search JSON API (most reliable)

For guaranteed, quota-based Google (no proxies, no browser), use the official Custom
Search JSON API. Set two env vars and `engine=google`, `google_lite`, and `chrome`
return Google results via the API (`source: "google_cse"`):

| Env | Description |
|-----|-------------|
| `GOOGLE_CSE_KEY` | API key from [console.cloud.google.com](https://console.cloud.google.com) (enable "Custom Search API") |
| `GOOGLE_CSE_CX` | Programmable Search Engine ID from [programmablesearchengine.google.com](https://programmablesearchengine.google.com) (set it to search the entire web) |
| `GOOGLE_CSE_SAFE` | `off` (default) or `active` |
| `GOOGLE_CSE_MS` | Per-request timeout, default `8000` |

Free tier is **100 queries/day** (10 results each); higher quotas require billing on
the Google side. When these vars are unset the renderer uses the browser render path
above, then falls back to DuckDuckGo/Bing via the normal `auto_fallback` chain.
`GET /api/health` reports `features.google_cse: true|false`.

#### Renderer vs. Custom Search JSON API

| | Custom Search JSON API | `google_lite` / `google` / `chrome` |
|---|---|---|
| Free quota | 100 queries/day | No Google-side quota |
| Results per page | 10, hard max | 10 per page, pages on demand |
| Result ceiling | 100 results, then unreachable | Paginates past 100 |
| Web coverage | A Programmable Search Engine only searches the sites you configure | Full web by default |
| `date` per result | no | yes |
| Sitelinks | no | yes |
| Knowledge graph / answer box | no | yes |
| People also ask / related searches | no | yes |
| Query suggestions | no | yes (`suggestions`) |
| News results | no | yes (`news`) |
| API key required | yes | no |
| Datacenter-IP friendly | yes | no — needs a residential exit, exactly like the CSE alternative it replaces |

Tuning for the best-effort free-proxy path (only used when CSE is not configured):

| Env | Default | Description |
|-----|---------|-------------|
| `LITE_GOOGLE_RACE` | `10` | Proxies raced in parallel per Google lite attempt |
| `LITE_GOOGLE_ROUNDS` | `3` | Retry rounds for the Google lite path. The Chromium fallback is only used on the last round, so a blocked IP costs one render instead of one per round. |
| `LITE_GOOGLE_TIMEOUT_MS` | `3500` | Per-exit timeout (too low kills slow-but-working exits) |
| `LITE_GOOGLE_HTTP` | `auto` | `google_lite` plain-HTTP attempt: `auto` skips it when no residential exits, `1` forces it, `0` always skips |
| `LITE_TOPUP` | `1` | Fetch the next page when a page returns fewer hits than requested, so `num=10` really returns 10 |
| `LITE_TOPUP_SLACK` | `1` | Extra pages allowed while topping up |
| `LITE_POOL_WARM_MS` | `2500` | On a cold start, how long to wait for the live proxy list before falling back to the bundled (usually dead) one |
| `GOOGLE_ENRICH` | `1` | Attach Google Suggest and Google News to Google results |
| `GOOGLE_SUGGEST` / `GOOGLE_NEWS` | `1` | Enable each surface separately |
| `GOOGLE_SUGGEST_MS` / `GOOGLE_NEWS_MS` | `2500` / `4000` | Per-request timeouts |
| `GOOGLE_SUGGEST_LIMIT` / `GOOGLE_NEWS_LIMIT` | `10` | How many items to return per surface |
| `PROXY_CHECK_TARGET` | *(unset)* | Only keep exits that can `CONNECT` to this `host:port` (e.g. `www.google.com:443`). The default check only proves a proxy is up, not that it can reach Google. |
| `CHROME_FETCH_WORKERS` | `3` | Exits raced in parallel for the browser fetch (first usable page wins) |
| `CHROME_FETCH_MS` | `12000` | Per-exit browser fetch budget; also the browser checkout timeout |
| `UA_MASK` | `1` | Native UA normalization (headless tokens stripped, real version/platform). Keep `1` for Google |
| `UA_MASK_HEADERS` | `0` | Inject `sec-ch-ua*` headers. `1` makes Google flag the mismatch |
| `UA_MASK_JS` | `0` | Patch `navigator`/`userAgentData` in-page. `1` makes Google flag the mismatch |
| `GOOGLE_GBV` | `0` | Append `gbv=2` to Google URLs (legacy basic HTML) |
| `GOOGLE_CH_UA` | `0` | Duplicate client-hint injection in the request layer |

If you have **residential proxies**, put them in `PROXY_POOL`; hostnames containing
`resi`, `residential`, `isp`, `mobile`, `rotat`, `sticky`, `country=`, or `city=` are
auto-classified and preferred for Google.

## Chromium selection

| Env | Default | Description |
|-----|---------|-------------|
| `CHROMIUM_SOURCE` | `auto` | `auto` (Vercel -> sparticuz, else system if found), `system`, or `sparticuz` |
| `CHROMIUM_PATH` | *(detected)* | Explicit Chrome/Chromium binary path |
| `CHROMIUM_ARGS` | *(none)* | Extra Chromium flags, space-separated |
| `PORT` | `3000` | HTTP port (`HOST` default `0.0.0.0`) |
| `HOST` | `0.0.0.0` | Bind address for `server.js` |

`GET /api/health` includes `runtime.platform` and `runtime.chromium_source` so you can confirm which binary an instance is using.

### Camoufox (strongest fingerprint spoofing)

Camoufox is a Firefox fork with built-in fingerprint spoofing (canvas, WebGL, fonts, audio, CDP patches). It passes bot checks that plain Playwright Chromium fails.

**Install:**
```bash
# Download latest from https://github.com/daijro/camoufox/releases
curl -L "https://github.com/daijro/camoufox/releases/download/v158.0.1-beta.41/camoufox-158.0.1-beta.41-lin.x86_64.zip" -o camoufox.zip
unzip camoufox.zip -d camoufox
sudo cp camoufox/camoufox-bin /usr/bin/camoufox
sudo chmod +x /usr/bin/camoufox
# Also copy libs (omni.ja, *.so files) to same directory
```

**Use:**
```bash
# Default flavor (if binary found)
BROWSER=camoufox node server.js

# Or explicit path
CAMOUFOX_PATH=/opt/camoufox/camoufox-bin BROWSER=camoufox node server.js

# Per-request override
curl "http://localhost:3000/api/search?q=test&engine=chrome&browser=camoufox"
```

**Note:** Camoufox uses Gecko engine and beats most JS fingerprint checks, but Google still blocks datacenter IPs at the network layer regardless of fingerprint. Use `GOOGLE_CSE_KEY` + `GOOGLE_CSE_CX` (see "Reliable Google results"), residential proxies via `PROXY_POOL`, or run on a residential IP for Google. Camoufox is still valuable for non-Google engines and for sites that fingerprint the browser.

## Use from gsearch-api

Set the env var on the gsearch-api project to whatever host you deployed:

```
RENDERER_URL=https://gsearch-renderer.vercel.app
```

Examples: `https://<service>.up.railway.app`, `https://<service>.onrender.com`, `http://YOUR_PUBLIC_IP:3000` (Windows RDP), `http://localhost:3000`.

When set, gsearch-api automatically retries any engine that fails its native
scrape (blocked / rate-limited / empty) through this renderer service.

## Star it, break it, report it

This project grows when developers find it. If gsearch-renderer saved you a SerpAPI,
Serper, or ScrapingBee bill, help the next developer find it too:

- Star the repo: https://github.com/prateeknishad305/gsearch-renderer
- Share it with one person who scrapes Google
- Open an issue for every broken engine, block page, or wrong result:
  https://github.com/prateeknishad305/gsearch-renderer/issues
- Put the engine, the exact query, and the output of `?explain=1` in the issue so
  the fix ships in one pass
- Send a PR: every engine fix pushes the repo higher in search and helps everyone

Popular issues get pinned and fixed first. When Google changes its markup, an issue
with a sample SERP is the fastest way to get that engine working again.

### Popular searches that lead here

`best google api` · `free google search api` · `google serp api without serpapi` ·
`serper alternative` · `google ai mode api` · `google ai overview api` ·
`google dorking api` · `osint google search api` · `self hosted serp api` ·
`google search api no api key` · `google scraper api nodejs` ·
`bing duckduckgo brave search api` · `headless chromium google search`
