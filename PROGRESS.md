# Progress

## 2026-12-06 - A cooling exit is a last resort, not a veto

- The cooldown had become a veto. One navigation that ran out of time opened the
  circuit of an exit, the exit was then put aside by the pool, and every later
  request died instantly with `exit cooling down` without rendering a page at
  all: the request never asked Google again. The cooldown is now an order. The
  exits that are ready to answer are asked first, an exit that is cooling down
  is asked when no other exit is left, and the exit that answers again clears
  its cooldown as it always did. An exit that was skipped keeps the record it
  had: it was not asked, so it did not fail again.

- Two lines of one bridge were one exit in two places. The browser context and
  the rotation set knew a line only by its address, so ten consented devices
  behind one bridge shared one context and one cooldown slot. The name of the
  line (the operator of the device) is part of both keys now.

- Live: eight searches in a row through the consented bridge, six of them with
  two to ten results in 13.7 s to 37.7 s, one navigation that ran out of time
  and one page without result nodes, both on the single datacenter exit that is
  online. No request was refused by the cooldown.

Touched modules: `api/search.js` (`buildGoogleTries`, `splitCooling`,
`keptPoolProxies`, `attempt`), `api/lib/runner.js` (`allowCooling`),
`api/lib/browserPool.js` (`workerKey`), `api/lib/proxyPool.js`
(`proxyIdentity`).

## 2026-12-05 - Ten lines on one bridge stay ten exits

- The pool was cut down to one exit per host. Ten consented devices all reach
  the renderer through one bridge on `127.0.0.1:8897`, so the pool held one
  line and the other nine devices were idle. The name in front of the proxy
  (the operator of the device) is what tells the lines apart now, so the key
  of an exit is the host and the name together. Two entries without a name of
  their own are still one exit, as before.

- Live: eight searches in a row answered with three to nine results each in
  6.8 s to 28.2 s, every checkout went through the consented bridge and
  none of them went out directly.

Touched modules: `api/lib/proxyPool.js` (`proxyLineKey`, `uniqueHosts`).

## 2026-12-05 - The renderer stays on the consented line, and reads the page when it is done

- The free lists are gone. The pool is built from the collector's line
  report, one line for every consented device that is online, and every
  Google request goes through it. A request that went out on the host's own
  address was the one request Google always refuses, so when the filters
  (reputation, cooldown) left the pool empty the renderer used the host
  address anyway. Now the pool wins: the configured exits are used even
  when the filters would have emptied it, and nothing goes out directly
  while a pool is configured.

- The page was read too early. The first heading appeared while the list was
  still growing, so a search that had eight results on the page was read as
  one or two. The list is now waited for until it stops growing: a minimum
  of results (`GOOGLE_READY_MIN`, 3) has to be there before the page is
  read, and the list is then given a moment to settle
  (`GOOGLE_SETTLE_QUIET_MS`, 800 ms).

- Live, through the deployed collector, the deployed agent and the deployed
  bridge, five searches in a row answered with three to eight results each
  in 4.7 s to 20 s. Every checkout went through the consented bridge and
  none of them went out directly.

Touched endpoints: `GET /api/search` (exit pool).

## 2026-12-05 - The exits that die are now skipped in seconds, and a line comes back by itself

- The free list exits kept dying, and every death cost the whole navigation
  budget: the exit was marked verified, so the renderer skipped the reachability
  probe and waited 45 seconds for a page that never came. The probe now runs
  before every render of an exit that has not answered recently, and it asks
  the port only — a proxy that accepts a connection is alive, a proxy whose
  port is gone is dropped in 2.5 seconds instead of 45. A live search answered
  with 6 hits after the change.

- An exit that keeps failing is now left alone for longer and longer: the
  first failure waits out one cooldown, the next one waits out twice as long,
  up to half an hour. An exit that answers again starts at the first cooldown
  again, so a line that comes back is used right away.

- A line of a device is now kept alive by the device itself. A keeper starts
  the agent and starts it again when it ends, and an installer puts that
  keeper under systemd, so a sleeping phone, a closed laptop lid or a reboot
  no longer takes the exit down for the night. The collector serves the agent,
  the keeper and the installer, so a device is set up with one command. The
  feed already knows the next free operator slot (`op-44`).

- Verified: the resi-fetcher suite — 280 passed; the collector serves the
  keeper and the installer; the renderer suite — 272 passed; a live Google
  search through the pool returned 6 hits.

Touched endpoints: `GET /api/search` (exit pool).

Touched modules: `resi-fetcher/resi-agent-keeper.py`,
`resi-fetcher/install-agent-service.py`, `resi-fetcher/resi-agent.service`,
`resi-fetcher/resi-collector.py`, `resi-fetcher/deploy/Dockerfile`
(outside this repository).

## 2026-12-05 - Ten residential exits, verified one by one

- The screened pool held twenty-five clean addresses, but only six of them
  answered Google with real hits. The rest of the screened pool was asked
  again, one at a time, with a patient budget (a slow proxy that needs forty
  seconds is slow, not dead) and the answers were written down. Ten exits
  now answer Google with hits: two of them are our own lines, the home line
  and the group line, the other eight are consumer addresses that no
  reputation database knows as a proxy.

- Two exits that were the fastest earlier stopped answering within the hour.
  They are open proxies on consumer networks, so the port is known as a proxy
  and Google closes them after a few searches. The handover now takes the
  newest answer for each exit instead of the best answer it ever had, so an
  exit that died sinks instead of pretending to be alive.

- The pool builder read the screened list as one JSON document while the
  screen writes one record per line, so the clean filter never matched and
  the clean winners were never put in front. The reader now takes both
  shapes, and the clean winners are the first entries of the pool again.

- Verified: a live Google search through the pool returned 5 hits; every exit
  of the delivered list was asked for Google itself — the eight clean
  addresses answered with 6 to 9 hits each, the home line with 8.

- The class filter fell back to the whole pool when no exit of the wanted
  class was known yet, so the renderer tried addresses that were never
  screened. It now falls back to the exits it has not looked at yet, and a
  known shared or hosting address is never used as a fallback.

- The clean exits need forty to seventy seconds to load a Google page, and
  the renderer gave them fifteen. The navigation budget is now forty-five
  seconds, and the pool keeps only the addresses of the wanted classes: the
  live search answered with 4 hits after the change, and the suite is green
  at 270 tests.

Touched endpoints: `GET /api/search` (exit pool).

Touched modules: `resi-fetcher` (outside this repository, unchanged),
`/tmp/opencode/build_resi_pool.js`, `/tmp/opencode/write_handover2.js`.

## 2026-12-05 - A line that stopped answering is opened again, and the feed kept its whole setting

- The agent that carries a home line waited on a tunnel that the collector had
  already dropped: a half open connection does not raise, it only stops
  answering, so the line stayed dark for seventeen minutes. A watch now runs
  beside the tunnel — when the collector has been quiet for two and a half
  minutes and no session is running, the tunnel is closed and the line is
  opened again. A busy session is never mistaken for a dead line.

- The fix had to travel to the devices: the agent is downloaded from the
  collector, so the collector was deployed again with the new commit and the
  agent a device downloads now carries the watch.

- The environment of the feed on Render is written by an endpoint that
  replaces the set, so writing one variable took the other forty-two with
  it. The device endpoints were gone, the source fell back to the default one
  and the feed published no lines at all. The whole set now lives in one list
  and is written in one call, so a change can never leave the feed half
  configured.

- Verified: the resi-fetcher suite — 280 passed before the watch, the agent
  tests — 32 passed after it; the collector came back with both lines
  (`"lines": ["op-42", "op-43"]`); the feed published the exit api of the home
  line again (`GET /exits.txt` → the op-43 line); a Google render through the
  pool returned 4 hits in 15.7s.

Touched endpoints: `GET /exits.txt` (feed), `GET /ips` (feed),
`GET /api/search` (exit pool).

Touched modules: `resi-fetcher/resi-agent.py` (outside this repository).

## 2026-12-05 - The home line stays up, and the feed tells the lines apart

- The agent that carries the home line died the first time a session ended:
  it asked the websocket stream to shut down, which a stream cannot do, and
  the exception took the whole line down. The close is now asked of whatever
  the object knows how to do, so a session that ends leaves the line alive.
  Without this the home line would drop every few minutes.

- The feed held the exit api of the collector under one name, so the lines of
  the operators collapsed into a single entry and only one exit address was
  published. The operator is part of the name of an exit api now: every line
  is published on its own, with the address it leaves from. The home line is
  published with `223.188.46.137`, the address of the home connection.

- The deployed feed was still speaking to the collector as if it were a
  proxy, so the probe of the device line failed and no device line was ever
  published. It speaks the exit api now, and the probe answers in under a
  second.

- Verified: the resi-fetcher suite — **280 passed**; a Google render pinned
  to the home line returned 10 hits in 19.6s; the probe of the line answered
  with the exit address in 0.9s.

Touched endpoints: `GET /exits.txt` (feed), `GET /api/search` (exit pool).

Touched modules: `resi-fetcher/resi-agent.py`, `resi-fetcher/resi/storage.py`
(outside this repository).

## 2026-12-05 - The pool holds only the addresses a home line has

- The home address (`223.188.46.137`, Airtel mobile, clean) is what a
  residential exit is supposed to look like: an address of a consumer or a
  mobile network that no database knows as a proxy. The pool was full of the
  other kind: a public list of open proxies on consumer networks, and every
  database knows those addresses as proxies. So the whole pool was screened
  the same way the home address was screened: every exit was asked for the
  address it leaves from, and the address was looked up in one batch per
  hundred addresses.

- The screen found 59 exits of the first 60 it looked at: 22 clean, 7 mobile,
  27 shared, 3 hosting. `EXIT_REPUTATION_CLASS=clean,mobile` now keeps only
  the addresses that are worth the same as the home address, and the filter
  is dropped when no such exit is known, so the renderer is never left
  without an exit.

- The exits that survived the screen were rendered against a real Google
  result page: 11 of 25 answered with organic hits the first time, 5 of them
  the second time. The free list burns out in minutes even when the address
  is clean, because the port is known as a proxy. The home line does not burn
  out, because nothing else uses it.

- The supervisor keeps its own files for the check it runs every five
  minutes, so a manual check does not throw its result away, and the pool
  file is rebuilt after every pass: the two pinned lines first (home, server),
  then the clean exits that answered, then the rest.

- Verified: `npm test` — **269 passed**; a live Google search returned 9 hits
  in 37s through the screened pool; `GET /api/stats` shows
  `exit_reputation` with 22 clean, 7 mobile, 27 shared and 3 hosting
  addresses, and `exit_order` with 25 exits.

Touched endpoints: `GET /api/search` (exit pool), `GET /api/stats`
(`exit_reputation`, `exit_order`).

Touched modules: `api/lib/exitReputation.js`, `api/lib/exitOrder.js`.

## 2026-12-05 - The home line has its own slot, and the lines are told apart

- The operator line `op-42` was running on this server, so the exit it
  carried was the server address (`8.215.5.47`, a hosting address that
  Google blocks). The home line now has its own slot, `op-43`: the device
  list of the deployed feed carries it, the digest registry the collector
  reads carries its digests, and the collector answers with both lines in
  `lines`. A check of the home address (`223.188.46.137`, Airtel mobile)
  says it is a clean address: not a proxy, not a hosting address, mobile
  network, risk score 0.

- The local bridge can now be asked for one line by name. A request that
  carries the operator id and the password of a line is carried by that
  line, so the home line and the server line are two separate exits instead
  of one pool that is spread over both at random. The pool file starts with
  the two pinned lines:
  `http://op-43:...@127.0.0.1:8897` (home) and `http://op-42:...@127.0.0.1:8897`
  (server).

- Two lines of one relay are two exits everywhere now. The key of an exit
  carries the user of the proxy URL as well as the host, so a failure of the
  home line is not remembered as a failure of the server line, and the
  reputation of the address behind one line does not decide the order of
  the other.

- Verified: `npm test` — **267 passed**; the collector answers with
  `lines: ["op-42", "op-43"]`; a Google render through the pinned relay
  line returned 5 hits in 29.8s and a render through a free exit returned
  8 hits in 19.2s.

Touched endpoints: `GET /api/search` (exit pool).

Touched modules: `api/lib/exitState.js`, `api/lib/google.js`,
`resi-fetcher/resi-proxy-client.py` (bridge, outside this repository).

## 2026-12-05 - The exits are screened by the reputation of their address

- The kind of an exit was taken from the name of the pool it came from. A
  list of "residential" proxies is a list of addresses that the reputation
  databases already know as proxies, and a check of the addresses of the
  pool showed it: of 24 exits, 16 were known proxies, 3 hosting addresses
  and only 5 were clean or mobile addresses. `api/lib/exitReputation.js`
  asks every exit for the address it leaves from, looks that address up in a
  reputation database (one batch request for all of them) and remembers the
  verdict for hours.

- The exit that serves a Google search is now chosen by the state of the
  exit, the reputation of its address and the order of the pool. The exits
  whose address is clean or a mobile network are tried first, the known
  proxies come after them, the hosting addresses come last. `api/lib/exitOrder.js`
  holds that order so the request path and `GET /api/stats` read the same
  one; the stats endpoint answers with `exit_order` (the order the exits are
  tried in) and `exit_reputation` (the verdict of every address that was
  checked).

- A client can now pin one exit for a whole walk through Google with
  `?session=<id>`. Every query that carries the same session id is served
  from the same address, the way a residential network keeps one address for
  one session, and the exit is released the moment it fails. Without a
  session id the exit is still remembered per query.

- Verified: `npm test` — **266 passed**; live: the pool of 67 exits was
  screened, the order put the mobile and clean addresses in front, and a
  search was served by the first exit of that order (6 hits in 12s).

Touched endpoints: `GET /api/search` (`session`), `GET /api/stats`
(`exit_order`, `exit_reputation`).

Touched modules: `api/lib/exitReputation.js` (new), `api/lib/exitOrder.js`
(new), `api/search.js`, `api/stats.js`.

## 2026-12-05 - The ten fastest exits that really answer Google

- A residential exit is only worth having when a browser can read a real
  result page through it. `RESIDENTIAL_EXITS.md` now carries the ten fastest
  exits that were measured rendering a live Google result page, each with its
  country, ISP, bare proxy handshake time, full Google round trip and the
  number of hits it returned. `RESIDENTIAL_EXITS.txt` and
  `residential_top10.txt` carry the same list in plain form for scripts.

- The measurement is a headless browser render, not a `curl`. Every one of
  these exits answers plain `curl` with Google's JavaScript shell (about
  94 kB, no result links), so a bare HTTP probe cannot tell a working exit
  from a dead one. The check renders `https://www.google.com/search` and
  counts the result links.

- The full residential pool was checked end to end: 123 candidates, 15 of
  them answered a real Google result page in the same pass, and those 15 are
  the pool. `residential_google_pool.txt` holds the merged list of every exit
  that answered, newest first, so a short pass can never shrink it.
  `residential_mixed_pool.txt` puts the operator relay line in front of the
  checked exits and is what the renderer reads.

- The renderer is live on port 3011 against that pool and returns hits
  through it: `GET /api/search?q=weather+forecast+today&engine=google` gave
  9 results with `source: render`, `browser: chromium` and the exit that
  served them.

- The truth about these exits: their ASN is a consumer ISP (Turk Telekom,
  Globe Telecom, AT&T, Airtel, Bharti, T-Mobile, Vodafone, Cox, Charter),
  but the address is a shared public proxy, so Google blocks it after a few
  searches and the pool has to be re-checked. The supervisor does that every
  few minutes and the renderer rotates exits. A home line that only we use is
  the only exit that does not die; `HOME_EXIT.md` has the one command that
  joins one.

Touched endpoints: `GET /api/search` (exit pool), `GET /api/stats`
(`exit_state`).

## 2026-12-04 - The residential exits serve Google, and the pool is checked for it

- The probe of an exit no longer throws away a slow residential exit. A probe
  that timed out is remembered as `slow`, not as `dead` (`api/lib/proxyFetch.js`:
  `checkConnect`, `checkHttpGet` and `checkSocks5` answer `ok`, `timeout` or
  `refused` instead of a boolean). The exit stays in the pool, and the second,
  slower probe of the Google path (`api/lib/google.js`: `probeOnce` and
  `probeProxy`) only runs when the first one timed out.
- The exit memory now has a scope per transport (`api/lib/exitState.js`):
  `default` holds the facts about the exit itself (no CONNECT support),
  `http` holds the verdict of the plain-HTTP transport and `browser` holds the
  verdict of the render. An exit that refuses a plain request can still serve a
  browser render, and an exit that Google served an interstitial to still
  answers the plain endpoint. Before this, one refused HTTP request removed
  the exit from the browser pool as well, which emptied the pool after a
  single request.
- A timeout is not a dead exit any more. The plain transport notes `slow`
  (`api/lib/googleLite.js`: `classifyFailure`), the render notes `slow` when
  the navigation timed out (`api/lib/runner.js`) and only a real interstitial
  is noted as `gated`. The exits are ordered by what they can do: tunnel first,
  then slow, then gated, and the unknown exits in between.
- A block belongs to the exit that got it. The race used to throw the whole
  pool away after the first "unusual traffic" interstitial, so a request with
  six residential exits tried one and gave up. Now only a block without an
  exit (the address of the machine itself) ends the race
  (`api/search.js`: the error carries the candidate it came from).
- The lite path renders the page the browser can read. The basic-HTML surface
  (`gbv=2`) carries no markup the extractor understands, and Google answers it
  with an interstitial on residential exits anyway, so the browser renders the
  normal SERP (`api/lib/googleLite.js`: `browserUrlFor`). The link resolution
  of the lite path gets its own small budget (`LITE_GOTO_BUDGET_MS`, 8s) and a
  render that starts after the request is out of time is not started at all.
- A residential pool goes straight to the browser. The plain-HTTP race is the
  cheap path for datacenter exits, but on residential exits it is refused
  every time, so the lite path pins the browser transport
  (`api/lib/lite.js`: `googleLiteSearch`).
- The render budget follows the machine. One browser render per core is the
  speed that works (`BROWSER_WORKERS`, default `cpus`), the navigation gets
  12s and the ready wait 6s (`GOOGLE_NAV_MS`, `GOOGLE_READY_MS`), because a
  render that runs next to three others misses its timeout on a page that
  would have answered in 8s.
- The pool can be a file that the operator checked (`PROXY_POOL_FILE`). The
  file wins over the live feed (`api/lib/proxyPool.js`), so a list of exits
  that were rendered against a real Google result page can be served as the
  pool. The file is read again on every request, so a fresh list is picked up
  without a restart.
- The exits of a checked pool file are known to work, so the renderer does not
  spend a probe on them again (`PROXY_POOL_VERIFIED=1`, `api/lib/proxyPool.js`:
  `setFilePoolVerified`, `isVerifiedProxy`). Without it every request paid a
  reachability probe per exit and the short probe budget threw away the slow
  residential lines that answer in 10-20s.
- The exit memory is visible (`GET /api/stats`, `exit_state`).

### Verified

- `npm test` — **257 passed**;
- live, pool of 20 residential exits, every exit rendered against a real
  Google result page: 5 exits answered with organic hits, the rest answered
  with the interstitial or a timeout;
- live, renderer with the checked pool: four queries, four answers, 2.7s,
  10.3s, 2.7s and 2.9s, 4-5 hits each;
- live, renderer with the raw feed: the same queries ended between 12s and
  79s with no hits, because most of the exits are the ones Google blocks.

Touched modules: `api/lib/exitState.js`, `api/lib/proxyFetch.js`,
`api/lib/proxyPool.js`, `api/lib/google.js`, `api/lib/googleLite.js`,
`api/lib/lite.js`, `api/lib/runner.js`, `api/lib/browserPool.js`,
`api/lib/chromeFetch.js`, `api/search.js`, `api/stats.js`.

Touched endpoints: `GET /api/stats` (`exit_state`).

## 2026-12-04 - The checked pool is the whole pool, and it keeps itself fresh

- The checked pool file is not thrown away by a short check. The Google check
  writes the exits that answered first, the exits that answered in the last
  pass behind them and the exits that were only checked at the end, so a pass
  with few candidates cannot shrink the pool the renderer falls back to
  (`/tmp/opencode/verify_google_exits.js`: the pool file is merged, the fresh
  winners are written to the handover list).
- The candidate source of the check was wrong. The harvested pool file holds
  JSON rows, not bare addresses, so 47 of 100 candidates were checked as text
  and failed in 1-10ms. Reading the `proxy` field of the row raised the yield
  from 3 of 80 to 12 of 100 checked exits.
- The renderer runs three renders next to each other on this machine
  (`BROWSER_WORKERS=3`, `PROXY_RACE=3`), asks 16 exits per request
  (`PROXY_ATTEMPTS=16`) and keeps the queue longer (`SLOT_WAIT_MS=30000`),
  because the exits are blocked one after the other and a request that tries
  four exits gives up long before it reaches the tenth.
- The renderer picks up a rotated pool file without a restart: the file is read
  on every request, and the supervisor rewrites it every cycle.

### Verified

- `npm test` — **257 passed**;
- live, 40 candidates rendered against a real Google result page: 10 exits
  answered with 6-9 organic hits, 11-32s per exit;
- live, renderer with the fresh pool: six queries, four answers, 17s, 23s,
  27s and 103s, 4-8 hits each; the two that failed spent the whole budget on
  exits Google had blocked in the meantime;
- live, the handover list in `/tmp/opencode/RESIDENTIAL_EXITS.md` holds the
  exits with country and ISP, and the renderer start line that uses them.

Touched modules: `api/lib/proxyPool.js`.

Touched endpoints: none.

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
