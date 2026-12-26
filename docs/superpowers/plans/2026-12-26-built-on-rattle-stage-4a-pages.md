# Built on Rattle, Stage 4a (the pages) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Charter's website is answered by a Rattle program, and the live TypeScript door has the two changes that the rest of stage 4 starts from.

**Architecture:** A new crate `rattle/door/` on `rattle/base/`, started as `charter-door pages`. It loads the built website into memory at start and answers from there. It runs in a container of its own beside the TypeScript door. Caddy sends it page requests and falls back to the TypeScript door if it does not answer.

**Tech Stack:** Rattle (compiler pinned in `rattle/build.sh`), TypeScript with `node:test`, Express 5.3.0 with `send` 1.2.1 as the behaviour to match, Docker Compose, Caddy 2.11.4 on the server and 2.10.2 in tests.

**Spec:** `docs/superpowers/specs/2026-12-26-rattle-stage-4-door-design.md`: steps 1 and 2 of "Order", "Switch 1", and the lost answer in "A paid hour". Steps 3 to 8 get their own plan, `...-stage-4b-door.md`, written after switch 1. Read `rattle/README.md` too.

## Global Constraints

- **Each needs Drew's yes, each time:** a push, a merge, a deploy, a switch, a change to Caddy's file, spending, a post. No waiting periods: a step starts when the checks before it pass.
- Building and testing on the Rattle server only in `/root/charter-stage3/`, with at most 10 CPUs and 14 GB. Never touch `/srv/rattle`, or a container you did not make. Keep heavy work off the Mac.
- No foreign code and no axioms. The crate is under `#![never_panics]`.
- Every size from outside has a limit, checked before memory is taken for it.
- `charter-door pages` has no key, no secret and no access to the door's data folder.
- An answer may differ from the TypeScript door's only for a request that no real client sends. Each such case is in `rattle/README.md` and pinned by a test.
- The request log never holds a client's IP, a query, a body, or an id (a path segment of 32 or more hex digits is `:id`).
- Tests that need the programs skip through `coreRunsHere()`. A skip is not a pass: each task ends with its tests run on the Rattle server, 0 skipped.
- While stage 4 is built, `src/door` and `src/x402` change only for faults that cost money or safety.
- The repo is public: no server address, no setting's value, no renter's data in it.
- Wording: never "verified", "secure", "guaranteed", "built on Rattle", "all" or "100%". No em dashes.

## Review Focus

1. **The pages program dies or hangs while a visitor loads the site.** Expected: the visitor gets the page from the TypeScript door, and we get an alert. (Task 6)
2. **A renter's payment settles on Base minutes after the facilitator's answer was lost.** Expected: the hour is booked and the lease goes on. (Task 2)
3. **A browser that has the old site cached asks with `If-None-Match` or `If-Modified-Since` after the switch.** Expected: a 304 or the new file, never a mix of old script and new page. (Task 4)
4. **A path that reaches the API under another spelling:** `/V1/offers`, `/mcp/`, `/openapi.json/`. Expected: the TypeScript door answers it, as today. (Task 6)
5. **Hundreds of slow visitors at once.** Expected: a paid tick at the TypeScript door is as fast as before. (Task 5)

## Decisions made here

- **The files are read once, at start.** A new website is a new image, as today. So a request's path only chooses from a table, and no path from outside ever reaches the disk.
- **One lock for the data folder:** `flock` around the program, on `/data/door.lock`, as on the hosts. The pages program does not take it.
- **Falling back is Caddy's work:** two upstreams, the pages program first and the TypeScript door second. (Built otherwise: `handle_errors` asks the door, as `deploy/door/Caddy.snippet` has it. With two upstreams Caddy asks the second again only for a GET once a connection was made, so HEAD and OPTIONS were 502 with the program full or frozen.)
- **A payment whose answer was lost is undecided for a while.** The door asks Base until it knows. Until then that lease's ticks answer 503 `retry_later`.
- **The live source is already main,** but for `src/x402/claims.ts`, whose change is for hosts only (compared by hash on 2026-12-26). So step 1's deploy is main plus Tasks 1 and 2.

## File structure

| File | Responsibility |
|---|---|
| `deploy/door/Dockerfile` | The lock around the TypeScript door |
| `src/door/late-settle.ts` | Whether a payment with a lost answer went through |
| `rattle/base/src/hmac.rt` | HMAC-SHA256 |
| `rattle/door/src/main.rt` | The commands `pages` and `health` |
| `rattle/door/src/files.rt` | The table of files: reading them, their types and headers |
| `rattle/door/src/pages.rt` | Which answer a request for a page gets. Pure |
| `rattle/door/src/reqlog.rt` | The request log |
| `src/rattle-door/{programs,compare}.ts` | Starting both programs; comparing their answers |
| `deploy/pages/{Dockerfile,docker-compose.yml}` | The container |
| `deploy/ops/charter-pages-check.sh` | The alert |

---

### Task 1: One door for one data folder

Ships in one pull request with Task 2, from a branch `fix/door-before-stage-4` cut from `origin/main`, then merged into `feat/rattle-stage-4`.

**Files:** Modify `deploy/door/Dockerfile`, `docs/ops.md` ("What runs where"). Test: create `deploy/door/lock.test.mjs`.

**Interfaces:** Produces: the lock file `/data/door.lock`, held for as long as a door runs; exit code 75 when it is held already.

- [ ] **Step 1: Write the failing test** `the image starts the door under the lock`: it reads the last `CMD` of `deploy/door/Dockerfile` as JSON and asserts that it equals
  `["flock","--verbose","--no-fork","--nonblock","--conflict-exit-code","75","/data/door.lock","node","dist/door/main.js"]`.
- [ ] **Step 2: Run** `node --test deploy/door/lock.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Change the `CMD`.** `--no-fork` leaves node as process 1, so it still gets SIGTERM and its 140 s to stop. `charter-social` and the operator's commands name their own command and take no lock.
- [ ] **Step 4: Run again. Expected: PASS.** Then, on the Rattle server, build the image and start two containers with `flock` in front of `sleep 60` on one folder. Expected: the second exits with 75, and `docker stop` ends the first within a second.
- [ ] **Step 5: Commit.**

### Task 2: A payment whose answer was lost

**Files:** Create `src/door/late-settle.ts`, `src/door/late-settle.test.ts`. Modify `src/door/server.ts` (`booked`, `tickGuard`, `DoorDeps`), `src/door/main.ts`, `src/x402/seller.ts` (the USDC read), `docs/ops.md`. Test also in `src/door/server.test.ts`.

**Interfaces:**
- `export interface LateQuestion { payment: ExactPaymentId }`: with `validBefore` and `value`, the amount that the authorization signs, read from the payment header.
- `export type Went = 'paid' | 'not_paid' | 'unknown'`
- `export interface LateAnswer { went: Went; tx?: string; why?: string }`: `tx` is the transaction of a payment that arrived; `why` is the last failed read, by `errorReason`, for the log line of an `unknown`.
- `export type Arrival = { state: 'arrived'; tx: string } | { state: 'gone' } | { state: 'none' }`
- `export function lateSettle(d: { arrived: (from: string, nonce: string, value: bigint) => Promise<Arrival>; now: () => number; wait: (ms: number) => Promise<void> }): (q: LateQuestion) => Promise<LateAnswer>`
- `DoorDeps.lateSettle?: (q: LateQuestion) => Promise<LateAnswer>`. Without it the door does as today.
- `seller.ts`: `export function usdcArrival(chain: UsdcLogs, payTo: string): (from: string, nonce: string, value: bigint) => Promise<Arrival>`, where `UsdcLogs` is the small part of a viem client that it reads by, so that a test can stand in for it.

What `usdcArrival` says:

- `none`: `authorizationState(from, nonce)` of `BASE_USDC` is false at the latest block.
- `arrived`: it is true, and in the block where it turned true there is an `AuthorizationUsed` log of this `from` and nonce, and the log directly after it in the same transaction is a `Transfer` from `from` to `payTo` of exactly `value`.
- `gone`: it is true, and anything else: the nonce was cancelled, or used for another payment, or was used already 600 blocks before.

**It does not use `eth_getLogs`:** the door's default endpoint, `https://mainnet.base.org`, refuses that call (429 at each of more than ten tries from two addresses, 2026-12-26). It answers `eth_call` at a block up to 600 back, and `eth_getBlockReceipts` (both tried the same day). So: read the latest block's number, ask the state at that block, and if it is true, find by halving the first of the last 600 blocks at which it is true, then read that block's receipts. Each read names its block by number. A used nonce by itself says nothing of where the money went, so it alone never gives `arrived`.

Rules: an `exact` payment is asked about at once and then every 5 seconds. `arrived` gives `paid` with its `tx`, and `gone` gives `not_paid`, both at once. `none` gives `not_paid` only when it was read at least 30 seconds after `validBefore`. Reads that fail are tried again. **Every question ends 10 minutes after it began,** with `unknown` if nothing else came, whatever `validBefore` says. **Only an `exact` payment is asked about.** A channel's voucher or deposit is booked at once as today: the record is charged only by a settle that succeeded, so it can't tell a lost answer from no payment.

**The day's cap counts what is undecided:** `overCap()` adds the amounts of the open questions to `unpaidToday`, until each is booked as an hour or a loss.

- [ ] **Step 1: Write the failing tests** in `late-settle.test.ts`, with a clock of their own:
  - `arrived on the first read: paid with its tx, after one read`.
  - `arrived on the third read: paid, 10 seconds later`. (Review Focus 2)
  - `gone: not_paid at once`.
  - `none: not_paid, and no earlier than 30 seconds after validBefore`.
  - `reads that throw are tried again`; `no read answers for 10 minutes: unknown`; `a validBefore years away: unknown after 10 minutes`.
  - `usdcArrival` in `src/x402/seller.test.ts`: the right pair of logs is `arrived`; a cancelled nonce, a transfer to another address, one of another value, one by another payer, a right transfer that is not directly after, a right one in another transaction, and a nonce used before the 600 blocks are each `gone`; an unused nonce is `none`, after one state read; the block is found when it is the first, the last and any one between; a read that fails, or a block without the log that its state promises, rejects; and never `eth_getLogs`.
  - `the last read's error is in the answer's `why` when it ends unknown`.
- [ ] **Step 2: Write the failing tests** in `server.test.ts`, with the stub gate's `settle` throwing `facilitator_timeout` and a `lateSettle` that the test answers:
  - `paid: the hour is booked, no loss is, and the lease is not stopped`: `ticksPaidByRenter` 1, `losses` 0n, the tx is in `tick-txs.jsonl`, and tick 1 is accepted.
  - `not_paid: a loss of kind settle_failed_transient, and the lease is stopped`, as today.
  - `unknown: the same as not_paid, and an error is logged with the words "payment undecided"`.
  - `while undecided, a tick for that lease is 503 retry_later, and one for another lease is served`.
  - `a channel's voucher or deposit asks nobody, and is booked as today`.
  - `undecided hours count toward the day's cap`: with every settle lost and no answer yet, as many hosts are paid as without `lateSettle`, and the next is 503 `capacity`; after `paid` the room is back, after `not_paid` it is counted once.
  - `a refusal that is the payer's fault asks nobody`: `invalid_exact_evm_signature` books `settle_failed` at once.
  - `the referral's share and the resident's count follow a late yes once`.
- [ ] **Step 3: Run** `node --test --import tsx src/door/late-settle.test.ts src/door/server.test.ts`. Expected: FAIL, no module `late-settle.js`.
- [ ] **Step 4: Implement.** In `booked`, take what follows a settled payment into a function `bookHour(paid, payer, tx)`, and call it from both places. The renter's answer is not changed: it was sent before the question is asked. `undecided`, a `Set` of lease ids, is read by `tickGuard` beside `ticking`.
- [ ] **Step 5: Run again,** then `npm run typecheck` and `npm test`. Expected: PASS.
- [ ] **Step 6: Commit.** Show Drew the diff, since it changes payments, and ask for the push and the pull request.

### Task 3: The live door goes to main

**Files:** none in the repo but `docs/ops.md`, if a step there turns out wrong.

- [ ] **Step 1: Compare again** what the server has in `/opt/charter` with `origin/main`, by `sha256sum` of `src`, `core/bin`, `web` and `deploy/door`. Expected: only `src/x402/claims.ts` and the files of Tasks 1 and 2 differ. Anything else: stop, and tell Drew.
- [ ] **Step 2: Build a candidate image** `charter-door:cand-<commit>` from a clean copy of main on toonbox. Start it with no network on a copy of the live records in a folder of its own, and read them with `charter-door hosts`, `referrals list` and `bounties list`. Expected: the same lists as the live door's.
- [ ] **Step 3: Ask Drew** for the deploy.
- [ ] **Step 4: Deploy** between ticks: back up `/opt/charter`, the data folder and the image as `*-20261226-prestage4` (the date of the day), then recreate `charter-door` with `--no-build`. Expected within 2 minutes: `/v1/door` 200, both hosts listed, `flock` in the log, and a second start refused with 75.
- [ ] **Step 5: Watch the next three real payments.** Expected: each 200, `charter-core` with 0 different, and no loss booked. If not, go back to the image from step 4.

### Task 4: The program, and the pages

**Files:** Create `rattle/door/{src,specs,proofs}` with `main.rt`, `files.rt`, `pages.rt`; `src/rattle-door/{programs,compare}.ts`, `src/rattle-door/pages.test.ts`. Modify `rattle/build.sh` (the list `programs`, and `charter-door` in `built.json`), `src/rattle-base/built.test.ts`, `rattle/README.md`.

**Interfaces:**
- `charter-door pages`, with these settings and no others: `CHARTER_PAGES_ADDRESS` (such as `0.0.0.0:3702`), `CHARTER_PAGES_DIR` (`web/dist`), `CHARTER_RATTLE_PAGE`, `CHARTER_REQUEST_LOG`, `CHARTER_PAGES_LOG_DIR`. Any other `CHARTER_*` name stops it at start, by name.
- `charter-door health <port>`: exits 0 if `GET /robots.txt` on 127.0.0.1 gives 200 within 3 seconds, else 1.
- `files::load(dir: &str) -> Result<Files, String>`; at most 2,000 files, 16 MiB each and 64 MiB in all.
- `struct File { body: Vec<u8>, kind: &'static str, etag: String, modified: u64 }`
- `pages::answer(files: &Files, rattle_page: bool, request: &Request) -> Answer`
- TypeScript: `startPages(t, env)` and `startDoor(t, env)` in `programs.ts`, each giving `{ port, stop() }`, the second being `doorApp` with stand-ins and the same `webDir`. `compare(a: string, b: string, requests: Asked[]): Promise<Difference[]>` in `compare.ts`, over raw sockets, with `interface Asked { method: string; target: string; headers?: [string, string][]; body?: string }`.

What the TypeScript door does today, to be matched (read `node_modules/send/index.js` and `serve-static/index.js`):

- `Cache-Control: public, max-age=0`, `Accept-Ranges: bytes`, `Last-Modified`, and `ETag` as `W/"<size in hex>-<mtime in ms, in hex>"`.
- `/x` gives `x`, else `x.html`; `/` gives `index.html`; `/fonts` is a 301 to `/fonts/` with its small HTML body, and `/fonts/` is a 404. Dot files are a 404.
- The three files of `/.well-known/` and `/v1/rattle-checks` come by name, with their own types and no `Last-Modified`, and an ETag of the kind that Express makes from the body.
- What is not found is 404 `{"error":"not_found"}`. So is a path with bad percent encoding. A range past the end is 416 and a failed precondition 412, each with the body `{"error":"bad_request"}` (all tried on 2026-12-26).
- With `CHARTER_RATTLE_PAGE` not `on`, `/rattle`, `/rattle.html`, `/rattle-checks.json` and `/v1/rattle-checks` are 404 in every spelling that `server.ts` hides.

- [ ] **Step 1: Write the failing tests** in `pages.test.ts`. Each compares status, body and headers of both programs, leaving out `Date`, `Connection` and `Keep-Alive`:
  - `every file of web/dist`, by GET and by HEAD, and each `.html` also without its ending.
  - `not modified`: `If-None-Match` with the right tag, a wrong one, a list, `*`, and a strong form; `If-Modified-Since` the same second, a second before, and a bad date; both together. A 304 has no body and none of the headers that `send` removes. (Review Focus 3)
  - `ranges`: `bytes=0-0`, `bytes=-5`, `bytes=5-`, past the end (416 with `Content-Range`), two ranges, a bad unit, and `If-Range` with a right and a wrong value; and `If-Match` and `If-Unmodified-Since` that fail (412).
  - `400 hostile paths`: `..`, `%2e%2e`, `%2f`, `%5c`, `%00`, `%`, `%ff`, `//`, `/./`, dot files, other cases, a trailing slash after a file, 8,000 characters, and a query on each.
  - `the page /rattle is hidden unless CHARTER_RATTLE_PAGE is on`, in 12 spellings.
  - `OPTIONS /v1/rattle-checks` is 204 with today's three CORS headers.
  - `refused at start, by name`: an unknown `CHARTER_*`, no `CHARTER_PAGES_DIR`, a folder with no `index.html`, and a key file's name in the environment.
- [ ] **Step 2: Run them** on the Rattle server. Expected: FAIL, no program `charter-door`.
- [ ] **Step 3: Implement.** Names in the table are what a request may say after decoding. A symbolic link in the folder stops the program. `modified()` of the library gives a file's change time, as in `rattle/host/src/channels.rt`.
- [ ] **Step 4: Build twice, run.** Expected: `proved: door`, `two builds are the same: door`, and the tests PASS, or a difference is in `rattle/README.md` with its reason and its test.
- [ ] **Step 5: Commit.**

### Task 5: The request log, and many visitors

**Files:** Create `rattle/base/src/hmac.rt`, `rattle/door/src/reqlog.rt`, `src/rattle-door/{reqlog,visitors}.test.ts`. Modify `rattle/base/src/base.rt`, `rattle/check/src/main.rt`, `main.rt`, `docs/ops.md` ("Who reaches the door").

**Interfaces:**
- `hmac::hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32]`; `base-check` operation `h` for `[key in hex, message in hex]`.
- `reqlog::entry(request: &Request, status: u16, started: u64, ended: u64, visitor: Option<&str>) -> Json`: the fields of `RequestEntry` in `src/door/reqlog.ts`, in its order.
- The file is `<CHARTER_PAGES_LOG_DIR>/requests-pages.jsonl`, and past 5 MiB it becomes `requests-pages.jsonl.1`.

- [ ] **Step 1: Write the failing tests:**
  - `HMAC-SHA256`: the cases of RFC 4231, and 5,000 random ones against `node:crypto`, with keys of 0 to 200 bytes.
  - `the same 300 requests give the same lines in both logs`, but for `t`, `ms` and `v`: long and odd user agents, referrers that do not parse, ids in the path plain and percent-encoded.
  - `no line has the client's address, the query or an id`.
  - `v`: the same for one address within a day, another for another address, and another the next day. The address is the last one in `X-Forwarded-For`.
  - `the file rolls once past 5 MiB, and one old file is kept`; `a full disk or a folder that can't be written does not change an answer`; `CHARTER_REQUEST_LOG=off writes nothing`.
- [ ] **Step 2: Run, see them fail. Step 3: Implement.** The secret for `v` is 32 bytes of `/dev/urandom`, drawn anew each UTC day and never written. If they can't be read, a line has no `v`. The log does not wait for the disk.
- [ ] **Step 4: Write** `500 slow connections, and a page still comes within 2 seconds`, and `after them the program has no more threads and open files than before`. The connection limits are the program's own, found by measuring in 64 MiB of memory. (Review Focus 5)
- [ ] **Step 5: Run 20 minutes of load** with one request in ten hostile, in 1 CPU and 64 MiB. Expected: 0 wrong, and memory within the rule of stage 3 (the highest of the last third at most 10% above that of the middle third).
- [ ] **Step 6: Change the `jq` commands** in `docs/ops.md` to read both logs, and say that a visitor's code can't be matched between them.
- [ ] **Step 7: Build, run all, commit.**

### Task 6: The container, Caddy, and the alert

**Files:** Create `deploy/pages/Dockerfile`, `deploy/pages/docker-compose.yml`, `deploy/ops/charter-pages-check.sh`, `deploy/ops/charter-pages-check.test.sh`, `scripts/compare-pages.ts`, `src/rattle-door/caddy.test.ts`. Modify `deploy/door/Caddy.snippet`, `docs/ops.md`.

**Interfaces:**
- The container `charter-pages`: `debian:bookworm-slim` with the program and `web/dist`, user 1000, read-only, no capabilities, 64 MiB and half a CPU, on `relay_deploy_net`, port 3702 exposed and not published. Its one volume is `/root/charter-pages/log`. Its health check is `charter-door health 3702`.
- `scripts/compare-pages.ts <address A> <address B>`: every file and every hostile path of Task 4, and exits with 1 at a difference.
- In `Caddy.snippet`, in place of the one `reverse_proxy` (what was built has `handle_errors` in place of the second upstream, for the reason given under "Falling back is Caddy's work": `deploy/door/Caddy.snippet` is what holds):

```caddyfile
	# Pages come from the Rattle program, and from the TypeScript door if that does not answer. The API and the campaign link stay with the door.
	@pages {
		method GET HEAD
		not path /v1 /v1/* /mcp /mcp/* /openapi.json /openapi.json/* /moltbook /moltbook/*
	}
	@checks {
		method GET HEAD OPTIONS
		path /v1/rattle-checks
	}
	handle @pages {
		import charter_pages
	}
	handle @checks {
		import charter_pages
	}
	handle {
		reverse_proxy charter-door:3701
	}
```

```caddyfile
(charter_pages) {
	reverse_proxy charter-pages:3702 charter-door:3701 {
		lb_policy first
		lb_try_duration 3s
		fail_duration 10s
		transport http {
			dial_timeout 1s
			response_header_timeout 2s
		}
	}
}
```

- [ ] **Step 1: Write the failing tests** in `caddy.test.ts`, with the real snippet, Caddy from `$CADDY`, the pages program, and a stand-in for the door that says its name:
  - `pages come from the Rattle program`: `/` on both sites, `/agents`, `/app.js`, `/v1/rattle-checks`.
  - `the API stays with the door`: `/v1/offers`, `/V1/offers`, `/v1`, `/mcp`, `/mcp/`, `/MCP`, `/openapi.json/`, `/moltbook`, and a POST, PUT, DELETE and OPTIONS to `/`. (Review Focus 4)
  - `the pages program is stopped: every page still comes, from the door`; `it is frozen with SIGSTOP: a page comes within 4 seconds`, and after `SIGCONT` it is used again within 15 seconds. (Review Focus 1)
  - `the headers that Caddy adds are on pages and API as before`, with the three content security policies.
- [ ] **Step 2: Run, see them fail. Step 3: Write the snippet and the container.** If Caddy does not go on to the second upstream after `response_header_timeout`, use an active health check on `/robots.txt` each 5 seconds, and change the test's 4 seconds to 10.
- [ ] **Step 4: Write the check and its test:** it fails when the container is not healthy, when it restarted since the last run, or when `/agents` from it differs from the door's. It alerts by the way that `charter-core-check.sh` does, once per fault and once when it is over.
- [ ] **Step 5: Run all, commit.** Ask Drew for the push and the pull request, and then for the merge.

### Task 7: Switch 1

**Files:** Modify `docs/rattle-checks.json`, `web/rattle.html`, `web/home.html`, `web/llms.txt`, `README.md`.

- [ ] **Step 1: Ask Drew** for the switch, with the text of step 6.
- [ ] **Step 2: Start `charter-pages`** on toonbox from the merged commit. It has no visitors yet. Run `scripts/compare-pages.ts` between it and the live door from inside their network. Expected: no difference but ETag and `Last-Modified`, which follow each image's file times.
- [ ] **Step 3: Install the check** and stop the container once. Expected: the alert reaches Telegram, and so does the all-clear. No alert of stage 3's watch has been seen live, so this is the first.
- [ ] **Step 4: Change Caddy's file:** back it up, write it in place, run `caddy validate`, then reload, as the head of `Caddy.snippet` says. Another service's sites are in the same file: compare the rest of it with the backup.
- [ ] **Step 5: Check** within 5 minutes: each page in a browser on both names with no error in the console, the storefront's offers, `/mcp` by a remote client, `charter-pages` in `requests-pages.jsonl`, and the next two real payments. To go back: the backup of Caddy's file, and a reload.
- [ ] **Step 6: The public list** gets a row under what is Rattle without a proof: "The website's files are served by a Rattle program." The sentences that say what is still TypeScript say "the door's API" where they said "the door". Drew sees the text before it is merged.
- [ ] **Step 7: Write down for plan 4b,** in `docs/superpowers/plans/2026-12-26-built-on-rattle-stage-4a-notes.md`, from both logs: the methods, paths, user agents and kinds of error that the public sends, with counts and no codes of visitors; and what the comparison could not cover. Then write plan 4b with superpowers:writing-plans.
