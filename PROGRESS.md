# Progress

## 2026-12-04 - google_lite answers instead of always falling back

- The environment profile called a Google that answers with the JavaScript
  gate "dead". The gate is not a dead end: the browser render passes it, and
  the render is how this codebase reaches Google. A gated Google is the
  `browser` mode now, and only a Google that does not answer at all is `no`.
- The dead-environment cap (`LITE_GOOGLE_DEAD_MS`) follows that verdict, so a
  working render is no longer cut short after 5s and turned into a fallback
  answer. Before this, `engine=google_lite` answered `bing` with
  `fallback: true` on every single request. Now the Google answer is the
  answer.
- A request that fails fast does not fail fast any more when the browser
  render is still a path: a gated Google with a working browser is an answer
  waiting to be rendered, not a reason to answer `NO_ENGINE_AVAILABLE`.
- The dork cap (`LITE_DORK_ENGINE_MS`) only applies when there is an engine
  left in the chain to leave the room for. With `fallback=0` the browser
  render gets the whole budget, because a cold render takes longer than the
  cap.
- Every query starts on the cheap basic-HTML surface again. The dork path
  used the modern surface, which contradicted the code's own comment and
  upstream, and the cheap surface is the one that survives a datacenter exit.

Verified locally:

- `engine=google_lite` -> `fallback: false`, 4 hits (7s warm, 21s cold)
- `engine=google_lite&fallback=0` -> `fallback: false`
- `engine=google_lite` with a `site:` dork -> bing answers in 0.2s with
  on-target hits. The dork race is at work here: Google cannot honour `site:`
  from a datacenter exit, the operator-aware engines can
- `npm test` 300/300 pass

Touched modules: `api/lib/capability.js`, `api/lib/lite.js`, `api/search.js`.

## 2026-11-22 - Google dork hits land exact and fast

- A display URL of a card is cut short only when it carries an ellipsis. A
  display URL that is complete is the address of the hit itself, so the hit is
  exact now: the extractor marks it (`citeTruncated`), the filter keeps the
  state (`google.js`), and the resolver and the fanout report such a hit as
  `resolved` instead of `pending`. The pool only asks for the links that are
  really open (`isCompleteCite`).
- The inline data of the result page carries the destination of every hit next
  to its title (`[title, null, icon, host, [source], url, ...]`). The extractor
  reads it inside the page (`INLINE_HARVEST_IN_PAGE`, 100-300ms instead of a
  500kB transfer), pairs the title with the destination and replaces the
  encrypted link before the fanout runs. A destination is only used when the
  host matches and the title matches without a tie.
- The proxy race is dork aware now: a render whose every hit is on another host
  does not win the race. The race asks the next exits instead of the request
  spending a whole retry round on a broad SERP. The race gives up after two
  batches and reports the broad answer as "filtered" (`DORK_FILTERED`), so the
  chain does not burn the budget of the other engines.
- The exits that answered a site dork with hits of that site are remembered
  (`api/lib/googleIp.js`, `recordScoped`/`isScoped`) and asked first. The exits
  that answered a broad SERP are not asked first any more.
- An exit renders one query at a time: a second render on the same exit gets a
  broader answer from Google. The request does not line up behind the other
  render any more, it asks another exit (`GOOGLE_LOCK_WAIT_MS`, default 0).
  That removed the 8s lock waits that made a request wait for an exit that was
  already busy.
- The background worker that resolves the redirect links of a hit does not hold
  that render lock any more (`api/lib/googleLock.js` keeps a lock space per
  job). It held the exit for up to two minutes, and the request that came in
  the meantime skipped the exit and fell back to another engine.
- The pages of a request run in parallel now (`GOOGLE_PAGE_PARALLEL`, default
  on) and the width of the race shrinks with the number of pages, because the
  pages and the race share the browser slots.
- The defaults follow the machine: one browser context more than the cores
  (`BROWSER_WORKERS`, `PROXY_RACE`, default `cpus + 1`, capped at 4). Three
  workers measured best on two cores, four workers were slower (CPU contention).
- The foreground fanout waits 700ms (`GOTO_FANOUT_BUDGET_MS`) and is skipped
  when fewer than four links are open. The rest of the links are resolved by the
  background pool.
- `GOOGLE_TIMING=1` logs the slot wait, the time of an attempt and the phases
  of a render, so a slow request can be read from the log.

Verified locally (live, through the datacenter proxy pool, two dorks in
parallel):

- `num=10` -> 8.8s, 10.9s, 13.9s and 3.1s wall, both dorks answered by Google,
  1-10 on-site hits per dork, nearly all of them exact
- `num=20` -> 5.7s and 19.2s wall, 7-9 on-site hits per dork, nearly all exact
- `npm test` -> 242/242 pass

## 2026-11-22 - Google redirect links keep resolving in the background

- The redirect endpoint answers a plain `GET` with a `302` and the destination
  in the `Location` header. It does not need a browser: `api/lib/proxyHttp.js`
  opens a CONNECT tunnel to the exit and asks the link over plain HTTPS. The
  browser context is only needed for the links that stay open, so the resolver
  tries the plain transport first (`GOTO_PLAIN_BUDGET_MS`, default 6s) and
  hands the rest to the browser (`GOTO_BUDGET_MS`, default 50s).
- The CONNECT request of the pool checker had no `Host` header. The proxies
  answer `400` without it, so working exits were counted as "cannot tunnel"
  and the pool kept the wrong ones. The header is sent now, and the exits are
  classified correctly.
- The round based resolver moved to `api/lib/gotoResolve.js`; the transport is
  pluggable, the browser context and the plain transport share the same
  challenge handling, the same per link delay and the same budget.
- A link that could not be read keeps its redirect (`gotoHref`) next to the
  display URL, and `filterResults` no longer throws that state away. Without it
  the browser resolver never saw the links that the plain transport had left
  open, and the clear-text payload could not repair the display URL either.
- The links that are still open are handed to a background worker
  (`api/lib/gotoPool.js`) that keeps asking for them through the same exit
  while the request is already answered. The background worker waits for the
  long challenges (`GOTO_BG_BUDGET_MS`, default 120s), the request does not.
- The destinations are pooled per query (`GOTO_POOL_TTL_MS`, default 30min).
  The next request for the same query gets the exact URL of the hits that were
  open before (`gotoPool.fill`) and is topped up with the hits the page did
  not deliver (`gotoPool.extra`). The pool only holds exact destinations: a
  display URL that was read from the cite of a card is cut short and never
  enters the pool.
- The state of the pool is visible in `/api/stats` (`goto_pool`).

Verified locally (live, through the datacenter proxy pool):

- `rust async runtime` (`engine=google`) -> 9 hits, every URL with the full
  path, 11-13s once the pool is warm, 45s for the first render
- the count grows with the pool: 5 -> 6 -> 7 -> 9 hits over four requests of
  the same query, the URLs stay exact
- `engine=google_lite` and `engine=chrome` deliver full paths as well
- `npm test` -> 228/228 pass

## 2026-11-22 - Google modern SERP returns exact destination URLs

- The modern Google SERP has no plaintext organic link any more: every `h3`
  anchor points at `/goto?url=CAES...`, and the destination only appears in the
  `Location` header of that redirect. The extractor now keeps the encrypted link
  (`googleRedirectHref`) instead of throwing the card away, and
  `resolveGoogleRedirects` follows it.
- Google answers the first redirect requests with a plain `302`. The next ones
  get a challenge page (`<meta http-equiv="refresh" content="N;url=/goto?url=...">`)
  that carries a fresh token and the number of seconds to wait. The resolver
  works in rounds, honours the delay of **each** link on its own (`readyAt`),
  never asks a link again before its delay has passed and keeps everything
  inside a time budget (`GOTO_BUDGET_MS`, default 30s,
  `GOTO_CHALLENGE_MAX_WAIT`, default 25s). A link that cannot be read keeps its
  display URL, and a `google.com/goto` answer is never accepted as a result.
- Plaintext destinations that do exist in the SERP payload (AI mode, image and
  knowledge blobs) are harvested (`harvestPlainUrls`) and matched to the cards
  (`applyPlainUrls`, `enrichPlainUrls`). The match is deliberately conservative:
  the host has to match when it is known, the winner has to beat the runner-up
  by 0.1, and a title or slug match alone needs a high score.
- `citeToUrl` keeps the visible path segments of a truncated display URL and
  drops only the cut segment, so `https://example.com › a › b-c...` becomes
  `https://example.com/a` instead of the bare host.
- The modern Google UI ignores `as_sitesearch`: a dork that was moved out of the
  query text came back unfiltered. `site:` and `filetype:` now stay in `q` **and**
  are sent as `as_sitesearch` / `as_filetype`, which filters correctly in the
  modern interface and in the basic HTML interface.
- The search budget for the Google engines grew to 60s (`GOOGLE_SEARCH_BUDGET_MS`)
  so the render and the redirect resolution fit together, and the browser/proxy
  concurrency defaults now follow the number of CPUs (`min(4, cpus)`) instead of
  a fixed 4, which removes the `QUEUE_TIMEOUT` failures on small hosts.
- The API handler used the short budget of the plain HTTP engines for every
  request, so the Google engines were cut off after 18s and the redirect
  resolution never finished. The deadline now follows the requested engine.
- The redirect resolution has its own deadline inside the browser fetch, so a
  slow render no longer makes the whole page fail with `TIMEOUT`: the links that
  are still unresolved keep their display URL and the results are returned.
- A link whose redirect could not be read and whose card has no display URL is
  no longer dropped before the clear-text payload is read: the payload can still
  hold the destination, and only a link that stays unknown is dropped.
- The resolution budget grew to 50s (`GOTO_BUDGET_MS`, `GOTO_CHALLENGE_MAX_WAIT`
  45s) and the search budget of the Google engines to 75s
  (`GOOGLE_SEARCH_BUDGET_MS`): Google's own limit is four to seven redirects
  per page and exit, every further link needs the delay the challenge asks for,
  and those delays run into the tens of seconds.
- The lite path does not waste a round on the plain HTTP transport when the
  pool holds no residential exit: the browser goes first instead.
- A fallback answer is no longer cached under the requested engine name.
- A display URL with an elided segment (`host › … › tail`) is the tail of the
  path, not its beginning, so it is no longer turned into a wrong deep link.

Verified locally (live, through the 275-entry datacenter proxy pool):

- `rust async runtime` (`engine=google`) -> 9/9 exact URLs in 28s, e.g.
  `https://users.rust-lang.org/t/can-someone-explain-how-runtimes-for-async-and-await-work-on-an-assembly-level/130413`
- `site:github.com rust async runtime` (`engine=google`) -> 9/9 results, all on
  `github.com`, 26s
- `filetype:pdf rust async runtime` (`engine=google`) -> 10/10 results, all PDF
  files, 25s
- `site:github.com rust async runtime` (`engine=google_lite`) -> 10/10 results,
  all on `github.com`, 27s
- `GET /api/search?engine=google_lite` -> 10/10 exact URLs, no fallback
- `GET /api/search?engine=google` and `?engine=chrome` -> exact URLs
- `npm test` 228/228 pass
Touched endpoints: `GET /api/search` (`engine=google`, `engine=google_lite`,
`engine=chrome`), `GET /api/stats` (`goto_pool`).

Touched modules: `api/lib/googleExtract.js`, `api/lib/engines.js`,
`api/lib/chromeFetch.js`, `api/lib/runner.js`, `api/lib/google.js`,
`api/lib/googleLite.js`, `api/lib/lite.js`, `api/lib/proxyRace.js`,
`api/lib/browserPool.js`, `api/lib/gotoResolve.js`, `api/lib/gotoPool.js`,
`api/lib/proxyHttp.js`, `api/lib/proxyFetch.js`, `api/lib/googleLock.js`,
`api/search.js`, `api/stats.js`, `test/googleRedirect.test.js`,
`test/google.test.js`, `test/proxyRace.test.js`, `test/gotoPool.test.js`.

## 2026-11-22 - google_lite works from datacenter proxies

- Root cause of the "DC proxy returns garbage" bug: Google answers with
  `Content-Encoding: br` **and** `Transfer-Encoding: chunked` on the same
  response. The old code de-chunked on a decoded string, which corrupted the
  payload, so brotli decompression failed and every page looked like noise.
  `decodeChunked` now works on raw `Buffer` bytes and `decodeBody` undoes
  several encodings in reverse order.
- Second cause: Google no longer serves its basic HTML (`gbv=2`) to datacenter
  exits. It answers with the JS shell (`enablejs`), the "browser isn't
  supported anymore" page or a 403. Verified across Chrome/Firefox/Lynx/old-IE
  user agents and with `gbv=2`, `igu=1`, `udm=14`: no static surface survives.
  `google_lite` therefore skips the HTTP race when no residential exit is in the
  pool and renders with a real browser instead.
- Camoufox (patched Firefox 128) is now the default render flavour for the lite
  Google path (`pickRenderBrowser`: explicit request > `LITE_GOOGLE_BROWSER` >
  auto-detect `/opt/camoufox/camoufox-bin`). Chromium gets Google's interstitial
  from DC IPs far more often.
- Browser rendering now rotates exits in chunks (`CHROME_FETCH_WORKERS` default
  3, `LITE_CHROME_CHUNKS` default 3) instead of using only the first exits, and
  a render that yields an interstitial or zero organic results is rejected
  instead of being returned as a result set.
- Block detection also reads the page body (`unusual traffic`, `g-recaptcha`,
  `enable javascript`) and not only the `/sorry/` URL; `lite.js` clears the
  transport pin on `BLOCKED` so the next round rotates onto another exit.
- Dork fidelity on the lite URL: a single `site:` target becomes
  `as_sitesearch`, a single `filetype:` becomes `as_filetype`, every other
  operator (`intitle:`, `inurl:`, `allintext:`, `-site:`) stays in `q`, multiple
  `site:` targets stay in `q` (Google ORs them), and the retired `cache:`
  operator is dropped.
- `dork.js` no longer mangles negated operators: `-site:reddit.com` used to
  become `- reddit.com`. The strip patterns use a `(?<!-)` lookbehind and
  `stripOperator` only removes the occurrence that matches the target value.

Verified locally (live, through the 275-entry datacenter proxy pool):

- `site:github.com rust async runtime` -> 10/10 results, all on `github.com`,
  18.3s, transport `chrome`
- `filetype:pdf rust language` -> 10 results including `capra.cs.cornell.edu/paper/1.pdf`,
  2.1s
- `intitle:"rust book" inurl:docs` -> 7 on-topic results, 3.6s
- `npm test` 206/206 pass (new cases: dork operator stripping, lite URL dork
  mapping, byte-accurate chunked/brotli decoding, render browser selection)

Touched endpoints: `GET /api/search` (`engine=google_lite`, `engine=google`,
`?browser=camoufox|chromium|firefox`).

Touched modules: `api/lib/googleLite.js`, `api/lib/lite.js`, `api/lib/dork.js`,
`api/lib/chromeFetch.js`, `api/lib/browser.js`, `api/lib/browserPool.js`,
`api/search.js`, `test/dork.test.js`, `test/googleLite.test.js`.

## 2026-11-20 - Dork filters stop dropping real hits

- `filetype:` no longer requires a literal extension. Extensionless document
  routes (`/pdf/2301.00001`, `/download?id=42`, `/view?format=pdf`) are kept;
  only a different alphabetic extension (`.html`, `.php`) is rejected.
- Negated operators (`-site:reddit.com`) are parsed as exclusions instead of
  positive `site:` targets, and `enforceDork` now drops explicitly excluded
  hosts.
- Added `unwrapTrackingUrl` for Google `/url?q=`, Bing `ck/a?u=a1`, DuckDuckGo
  `uddg` and Yahoo `RU=` wrappers. Site/filetype/domain filters now inspect the
  real destination, so `site:reddit.com` survives the social-host filter even
  when the SERP returns a click-tracker link.
- `canonicalUrl` unwraps trackers before de-duplication.

Verified locally: `npm test` 202/202 pass, including new tracker, negation and
extensionless-document cases.

Touched modules: `api/lib/dork.js`, `api/lib/resultFilter.js`,
`test/dork.test.js`, `test/domainFilter.test.js`.

## 2026-11-20 - README discovery and AI Mode positioning

- Added badge row (stars, forks, issues, Node, MIT) to the top of `README.md`.
- Added a search-tag block and a closing "Popular searches that lead here" block
  targeting `best google api`, `free google search api`, `serpapi alternative`,
  `serper alternative`, `google ai mode api`, and related queries.
- Added an "AI Mode and AI Overview" section documenting `FILTER_AI_MODE` for
  `google`, `google_lite`, and `chrome`.
- Added a "Star it, break it, report it" call to action that routes bug reports to
  GitHub issues with engine, query, and `?explain=1` output.
- No endpoint or runtime behaviour changed; proxyless work left untouched.

Touched modules: `README.md`.

## 2026-11-20 - Google dorks return real results

- `site:` and `filetype:` are now sent as Google advanced parameters
  (`as_sitesearch` / `as_filetype`) and stripped from `q`, so Google no longer
  ignores the operator on automated traffic.
- `google_lite` runs under a deadline (9s for dork queries, engine deadline
  otherwise) so a soft-blocked Google attempt cannot starve DDG/Bing.
- Dropped the redundant `chrome` fallback: `google_lite` already renders with
  Chromium internally.
- Fallback budget reserve lowered from 8s to 4s per remaining engine.
- Dork failure messages now name the operators actually used.

Verified locally:

- `site:openai.com` 2.1s / 5 results
- `site:github.com rust` 1.8s / 5 results
- `filetype:pdf rust language` 2.2s / 1 PDF
- `intitle:"rust book" site:doc.rust-lang.org` 1.7s (warm) / 5 results
- plain `openai` 5.0s / 3 results
- `npm test` 192/192 pass

Touched endpoints: `GET /api/search` (`engine=google_lite`, `engine=google`).

Touched modules: `api/lib/dork.js`, `api/lib/googleLite.js`, `api/lib/google.js`,
`api/search.js`.

## 2026-11-29 - The free residential exit: the renderer on an Android phone

Every exit in the live proxy pool is a **hosting** address. The geo database
flags 207 of the 269 pool entries as `hosting`, 58 of the remaining 62 as
`proxy`, and the last four are VPS resellers — so the pool is datacenter
only, and a datacenter address is exactly what Google refuses. The browser
render gets through by executing the page, but it cannot win on volume.

The free source of a residential exit is a device you own. An Android phone
on a mobile line or a home broadband line leaves from a **subscriber**
address, and that is the address Google accepts.

`scripts/resi-check.js` already told the user to run `bash scripts/termux.sh`
— **the script did not exist**. It does now.

### What the script does

`scripts/termux.sh [setup|start|check]`:

- installs `nodejs-lts`, `git` and `chromium` through Termux's package
  manager;
- clones the repo into `~/gsearch-renderer` and installs the npm
  dependencies;
- writes `.env` with the Termux Chromium path, `CHROMIUM_SOURCE=system`;
- starts the server and checks `/api/health`;
- prints the verdict for the phone's own public address.

Re-running it updates the code in place.

### Chromium on Termux

Termux keeps its packages under its own prefix, so the Android build has no
`/usr/bin/chromium`. `api/lib/chromium.js` now:

- reads the prefix from `PREFIX` and looks for `$PREFIX/bin/chromium` when
  no system binary is found;
- adds `--single-process --no-zygote` on Termux, because Chromium there runs
  without the Linux namespaces it expects and the default process model does
  not come up;
- reports `platform: "termux"` in `/api/health`.

### Verified

- `npm test` — **242 passed** (246 with the new Termux cases);
- `node --test test/chromium.test.js` — 12/12 pass;
- `bash -n scripts/termux.sh` — clean.

Touched modules: `api/lib/chromium.js`, `scripts/termux.sh`.

Touched endpoints: `GET /api/health` (`runtime.platform`).

### An exit that is known to be gated is not a plain-HTTP exit

An exit that answered with Google's JS shell is remembered as gated, but the
renderer still counted it as a residential exit when it chose the transport
ladder. Every request then paid for a plain-HTTP race that could not work
before the browser was reached.

`httpIsUseful` now ignores exits that are already known to be gated, and a
request that pinned the proxy transport no longer keeps the pin when the exit
behind it turned out to be gated. The browser goes first in that case, and
the exit is not raced again for a result it has already refused.

`exitState.isGated` is the new reader for that state.

### Verified

- `npm test` — **246 passed**;
- `node --test test/googleLite.test.js` — 19/19 pass;
- live: with one gated exit in the pool, the new renderer spends no plain-HTTP
  race on it, the old one does.

Touched modules: `api/lib/exitState.js`, `api/lib/googleLite.js`.
