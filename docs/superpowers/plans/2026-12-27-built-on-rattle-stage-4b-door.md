# Built on Rattle, Stage 4b (the rest of the door) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every public address of Charter's door is answered by a Rattle program, payments included, and the TypeScript door is off and one command away.

**Architecture:** `rattle/door/` gets a second command, `charter-door door`, which holds the API, the records and the timers, and no key. A TypeScript program, `charter-door keys`, runs today's payment code unchanged behind a Unix socket: it says what to send to a host, the Rattle door sends it. A Caddy beside the door makes the HTTPS calls out. Both doors read the same files, so `switch-door.sh` can go either way.

**Tech Stack:** Rattle (compiler pinned in `rattle/build.sh`), TypeScript with `node:test`, `@x402/*` 2.28.0 as the behaviour to match, Express 5.3.0, Docker Compose, Caddy 2.10.2 in tests and as the way out.

**Spec:** `docs/superpowers/specs/2026-12-26-rattle-stage-4-door-design.md`: steps 3 to 8 of "Order". Read `2026-12-26-built-on-rattle-stage-4a-notes.md` and `rattle/README.md` too.

## Global Constraints

- **Each needs Drew's yes, each time:** a push, a merge, a deploy, the rehearsal, the switch, a change to Caddy's file, a post. No waiting periods: a step starts when the checks before it pass.
- **There are private requirements.** They are in `.superpowers/sdd/stage-4b-private-requirements.md` of the main checkout, which git ignores. Each names its task. Read them before a task starts, and never copy from them into the repo, a commit message, a PR or an issue.
- Building and testing on the Rattle server only in `/root/charter-stage3/`, with at most 10 CPUs and 14 GB. Never touch `/srv/rattle`, or a container you did not make. Keep heavy work off the Mac. Ask the other sessions before a build there and before a merge to main.
- No foreign code and no axioms. The crate is under `#![never_panics]`. Every size from outside has a limit, checked before memory is taken for it.
- The Rattle door never opens a key file. The key program never calls a host and never answers the public.
- An answer may differ from the TypeScript door's only for a request that no real client sends. Each such case is in `rattle/README.md` and pinned by a test. Error codes and their names stay the same.
- One writer for each file, as the spec's "One writer for each file" has it. Files keep their names and formats. A member that the Rattle door does not know is written back as it was read.
- A lock on records is never held during a call to a host, a facilitator, the key program or the RPC. What was read before is read again after.
- A record that says money has moved is on the disk before the renter is answered.
- Until switch 2, `src/door` and `src/x402` change only for faults that cost money or safety, and for Tasks 2 and 3. Each such change merged meanwhile is also made in Rattle, with its test.
- Tests that need the programs skip through `coreRunsHere()`. A skip is not a pass: each task ends with its tests run on the Rattle server, 0 skipped.
- The door may use 256 MiB. Paid ticks are no slower than today's.
- The repo is public: no server address, no setting's value, no renter's data in it.
- Wording: say "Rattle checked this rule". Never "verified", "secure", "guaranteed", "built on Rattle", "all" or "100%". No em dashes.

## Review Focus

1. **A renter's page is told `retry_later` for minutes**, because the key program is down or a payment is undecided. `web/ticker.ts` gives up after three tries of 2 s. Expected: nothing is charged, and the next try, by hand or on a reload, pays that hour once. (Task 8)
2. **The disk fills up in the middle of a paid hour.** Expected: the renter is not charged for an hour that can't be written down, and the pages and free reads go on. (Task 8)
3. **The server restarts, and the programs come up in any order.** Expected: the door serves pages and free reads without the key program or the way out, answers 503 to payments, and pays again by itself once they are there. (Task 13)
4. **The name service hangs or fails for every host at once.** Expected: the pages and free reads are as fast as before, offers stay listed for the 10 minutes they do today, and no host is hidden for it. (Task 4)
5. **An older x402 client pays with `X-PAYMENT`, or sends both that and `PAYMENT-SIGNATURE`.** Expected: with one of them, today's answer. With both, a 400 before anyone is paid. (Task 7)

## Decisions made here

- **The payment code is not cut in two. It runs in the key program with another `fetch`.** `httpHostApi(offer, { payer, queue, fetch }).tick()` stays one function. In the key program its `fetch` hands the finished request to the Rattle door
  and waits for what the host answered. So the 402, the voucher, the corrective retry, the time limits and "sent, and perhaps paid" are today's code, line for line. No report within 70 s is the dropped connection that this code already knows.
- **The key program sees little of a host's answer:** the status, the two x402 headers, and a body that Rattle has read and written anew (at most 4 KiB).
- **The messages are JSON over HTTP on a Unix socket,** `/run/charter-keys/keys.sock`, mode 600, both programs as uid 1000. `rattle/base/src/http/client.rt` speaks that already.
- **Facts go by way of the disk.** The door writes `hosts.json`, `door-ledger.json` and `referrals.json` before it asks for anything that rests on them, and the key program reads a file again when it changed.
- **Payouts are events too.** `referrals.json` belongs to the door, and today the payout code writes "paid" and "held" into it. In the key program these become events in `key-events.jsonl`, beside those for deposits.
- **`keys.lock` beside `door.lock`.** The TypeScript door has the payment code in its own process, so it takes both locks. Else a key program that was left running would share its books with it.
- **Fixed texts have one source.** The descriptions, schemas and examples in the 402, `openapi.json` and the MCP tools stay in TypeScript. `scripts/door-texts.ts` writes them to JSON files at build time, and Rattle puts in what changes.
- **The parts for payments that the hosts have move to `rattle/base/`,** since both programs need them. This builds `charter-host` anew. The live hosts are not updated for it.
- **The names on the server's network stay.** Whichever door runs is `charter-door:3701`, so Caddy, the fund, the biller and the X account need no change at the switch.
- **The key program and the X account keep today's image.** The operator's commands run in the key program's container: `docker exec charter-keys node dist/door/main.js <command>`.

## Pull requests

| Request | Tasks | After its merge |
|---|---|---|
| A: the key program | 1 to 3 | The TypeScript door is deployed with the moved payment code, and three real payments are watched. So the way back at the switch is code that has already run |
| B: the Rattle door | 4 to 12 | Nothing is deployed |
| C: containers, switch, whole-door tests | 13 and 14 | The rehearsal (15), then switch 2 (16) |

## File structure

| File | Responsibility |
|---|---|
| `src/door/pay/{payer,tick,books}.ts` | Today's payment code out of `host-http.ts` and `main.ts`: the payer, one host's API, the books and what they allow |
| `src/door/keys/{server,calls,facts,events}.ts` | The key program: its socket, ticks under way, facts from the disk, events for the door |
| `rattle/base/src/x402/{payment,channels,facilitator}.rt` | Moved from `rattle/host/src/`: reading payments, channel records, the facilitator |
| `rattle/door/src/config.rt` | Settings, by today's names |
| `rattle/door/src/{ledger,registry,stores}.rt` | The records |
| `rattle/door/src/{names,address,way_out,host_api}.rt` | Name lookup, which addresses are allowed, calls through Caddy, what a host is asked |
| `rattle/door/src/keys.rt` | Asking the key program, and booking its events |
| `rattle/door/src/{terms,exact,arrival,settling}.rt` | The 402; `exact` payments; whether one arrived on Base; settlements under way |
| `rattle/door/src/{hour,once,day,share}.rt` and `specs/` | The contracts. Pure |
| `rattle/door/src/{ticks,rent}.rt` | A paid hour, and opening |
| `rattle/door/src/routes/*.rt` | One file for each group of routes |
| `rattle/door/src/timers.rt` | Everything that runs by the clock |
| `src/rattle-door/{town,both,real-requests}.ts` | Stand-in hosts, facilitators and Base; both doors in one test; what the public sends |
| `deploy/door-rattle/`, `deploy/door/switch-door.sh` | The containers, and the switch |

---

### Task 1: Both doors in one test

**Files:** Create `src/rattle-door/{town,both,real-requests,cases}.ts`, `src/rattle-door/both.test.ts`, `src/rattle-door/ts-door.ts`. Modify `docs/ops.md` ("Who reaches the door").

**Interfaces:** Produces:
- `real-requests.ts`: `export const REAL_REQUESTS: ReadonlyArray<{ method: string; path: string; agent: string; body?: string; seen: number }>`, with made-up ids and no visitor codes.
- `export interface Door { kind: 'ts' | 'rattle'; url: string; dataDir: string; start(): Promise<void>; stop(how?: 'SIGTERM' | 'SIGKILL'): Promise<void> }`
- `export async function town(o: { doors: Array<'ts' | 'rattle'>; hosts?: number; settings?: Record<string, string> }): Promise<Town>`. A `Town` has `doors`, `hosts` (each with `calls` and `next(answer)`), `payai`, `coinbase` (`answer: 'yes' | 'no' | 'slow' | 'lost' | 'liar'`), `base` (a stand-in RPC with balances, nonces and channels), and `close()`.
- `export async function sameAnswers(t: Town, requests: Sent[], may?: Difference[]): Promise<void>`: sends each to both doors, and compares status, headers, body, the files after it, and the calls to hosts, facilitators and Base. Ids, times and signatures are compared by their form.
- `cases.ts`: every test in the 16 files that call `doorApp(` is named, as `both` or as `ts` with a reason.

- [ ] **Step 1: Read both request logs on the server,** read only, with the commands of `docs/ops.md`. Write into `real-requests.ts` each kind of request seen, with its count. The counts go into the notes of stage 4a, in place of the gap named there.
- [ ] **Step 2: Write the failing tests:** `the TypeScript door against itself differs in nothing`, over `REAL_REQUESTS` and one good and one bad request for each route; `a changed header, a changed body, a missing file and a call too many are each found`; `every test of the 16 files is named in cases.ts, and no name is left over`.
- [ ] **Step 3: Implement.** `ts-door.ts` starts the real `doorApp` with the real payment code. Hosts stand on HTTPS with a certificate of the test's own, and only a door that listens on 127.0.0.1 may be told to allow that address.
- [ ] **Step 4: Run** `node --test --import tsx src/rattle-door/both.test.ts`. Expected: PASS. **Step 5: Commit.**

### Task 2: The payment code in a place of its own

No behaviour changes. Every test passes without a change but for its imports.

**Files:** Create `src/door/pay/{payer,tick,books}.ts`. Modify `src/door/host-http.ts` (exports the same names from there), `src/door/main.ts`.

**Interfaces:** Produces:
- `pay/payer.ts`: `doorPayer(o)` and `DoorPayer`, as they are. `pay/tick.ts`: `httpHostApi(o, d)`, as it is.
- `pay/books.ts`: `export function payingSide(o: { env: NodeJS.ProcessEnv; dataDir: string; key: Hex; facts: DoorFacts; events: KeyEvents; now: () => number }): PayingSide`, with what `main()` builds today: `payer`, `queue`, `capital`, `reap()`, `payouts()`, `sweep()`, `claims`, `stop()`.
- `export interface DoorFacts { host(id: string): HostRecord | undefined; hosts(): HostRecord[]; ticking(hostId: string): boolean; lastLeaseAt(hostId: string): number | undefined; intervals(): number[]; referrers(): Array<{ address: string } & ReferrerRecord> }`
- `export interface KeyEvents { depositSigned(e: DepositEvent): void; depositLapsed(e: DepositEvent): void; paid(e: PaidEvent): void; held(e: HeldEvent): void; released(e: HeldEvent): void; homeBound(e: HomeBoundEvent): void }`, with `HomeBoundEvent` `{ homeId: string; address?: string }` (no address: unbound), since a payout run applies the operator's `bind` and `unbind` too. In the TypeScript door each writes at once to the ledger or the referral store, as today.

- [ ] **Step 1: Run** `npm test` and keep the list of tests. **Step 2: Move the code.** **Step 3: Run again.** Expected: the same list, the same results.
- [ ] **Step 4: Read the moved lines** with `git diff --color-moved=dimmed-zebra`. Expected: no changed line inside a function that signs, books or counts. **Step 5: Commit.**

### Task 3: The key program

**Files:** Create `src/door/keys/{server,calls,facts,events}.ts` with tests, `src/door/keys/killed.test.ts`. Modify `src/door/main.ts` (the command `keys`), `deploy/door/Dockerfile` and `lock.test.mjs`, `docs/env.md`, `docs/ops.md`.

**Interfaces:** Produces, for Task 5 on. All `POST` but the first two. Amounts are decimal strings in micro-USDC.

| Path | Body | Answer |
|---|---|---|
| `/v1/who` | | `{ payer, claimAuthorizer }` |
| `/v1/books` | | `{ hosts: [{ hostId, deposited, charged, atRisk, waiting }], lastEvent }` |
| `/v1/sign` | `{ hostId, method, path, body }` | `{ headers }`. The host's address comes from `hosts.json` or from a lease in the ledger |
| `/v1/ticks` | `{ hostId, leaseId, index, price, deadline? }` | `Next` |
| `/v1/ticks/:call` | `{ status, required?, response?, body? }` or `{ lost: true }` | `Next` |
| `/v1/reap` | `{ due: [hostId] }` | `{}`. It looks itself whether each is dropped or idle and nothing ticks there |
| `/v1/payouts`, `/v1/sweep` | `{}` | `{}` at once. The result comes as an event, or in the log |
| `/v1/receipt` | `{ receipt }` | `SignedReceipt`. It builds the message itself, by `buildReceipt` |
| `/v1/optin` | `{ kind, id }` | `{ code }` |
| `/v1/coinbase` | `{ path: "/verify" \| "/settle" }` | `{ authorization }` |

- `type Next = { send: { call: string; method: string; path: string; headers: Record<string, string>; body: string; ms: number } } | { done: { cost: string; result?: { paidIntervals: number; paidThrough: number; duplicate: boolean }; refused?: Refused; status?: number } }`
- `type Refused = 'capital_cap' | 'unexpected_payment' | 'voucher_kept' | 'deposit_timeout' | 'deposit_pending' | 'already_paid' | 'not_checked' | 'sent_unchecked' | 'host_error' | 'no_answer'`: one name for each error of `pay/`.
- `key-events.jsonl`: `{ n, at, kind, ... }`, with `n` from 1 and no gaps. Kinds: `deposit_signed`, `deposit_lapsed`, `payout_sent`, `payout_held`, `payout_released`, `home_bound`, and what the private file adds. The number of the last one booked is in `key-events.at`. **The TypeScript door books what is left over at its start,** or going back would lose it.
- The command `charter-door keys` under `flock` on `/data/keys.lock`. The image's `CMD` takes `door.lock` and then `keys.lock`, and ends with 75 if either is held.

- [ ] **Step 1: Write the failing tests:**
  - `a tick by way of the socket is the tick of today`: each case of `host-http.test.ts` that pays runs both ways, and the vouchers, books and costs are equal.
  - `no report for 70 seconds, a closed socket, and lost: true each count as sent, and perhaps paid`, once.
  - `a report for another call, a second report, and one after the 70 seconds change nothing`.
  - `an unknown host, a price above the lease's own, and an index that the ledger is past sign nothing`.
  - `wrong facts on the disk`: with `hosts.json` calling every host proven, the caps on all deposits together hold. With `referrals.json` grown tenfold, no more is sent than the day's cap. The sweep's address in a question is a 400.
  - `an event is on the disk before the payment header leaves`, and `numbers go on after a restart, also after a torn last line`.
  - `three events that no door has booked, then the TypeScript door starts: each is booked once, also after a second start`.
  - `a second payout run before the door has booked the first one's events`: nobody is paid twice, and a held address stays held. The key program counts its own unbooked events on top of `referrals.json`.
  - `two programs`: a second `keys`, or a TypeScript door beside it, ends with 75.
  - `killed at each step of a tick, a payout and a reap, then started again`: no tick has two prices, no payout goes out twice.
  - What the private file asks of this task.
- [ ] **Step 2: Run, see them fail. Step 3: Implement.** `calls.ts` is the `fetch` that hands out a request and waits. The key program starts the claims of `src/x402/claims.ts` as `main.ts` does.
- [ ] **Step 4: Run** `node --test --import tsx 'src/door/keys/*.test.ts' src/door/host-http.test.ts && node --test deploy/door/lock.test.mjs`, then `npm run typecheck` and `npm test`. Expected: PASS.
- [ ] **Step 5: Commit.** Show Drew the diff, since it changes payments. Ask for the push and pull request A, then the merge, then the deploy of the TypeScript door as `docs/ops.md` has it, and watch three payments: each 200, `charter-core` with 0 different, no loss.

### Task 4: The way out

**Files:** Create `rattle/door/src/{names,address,way_out}.rt`, `deploy/door-rattle/Caddyfile.out`, `src/rattle-door/way-out.test.ts`. Modify `rattle/check/src/main.rt`.

**Interfaces:** Produces:
- `address::is_allowed(ip: IpAddr, own: &[Net]) -> bool`: the lists of `src/door/safe-fetch.ts`. `address::host_url(text: &str) -> Option<HostUrl>`: `normalizeHostUrl` of `src/door/hosts.ts`.
- `names::resolve(name: &str, ms: u64) -> Result<Vec<IpAddr>, NameBad>`: every A and AAAA address. If Rattle's library has no lookup, it asks the first server in `/etc/resolv.conf` over UDP, and over TCP for a cut answer.
- `way_out::ask(out: &WayOut, url: &HostUrl, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8], ms: u64, limit: usize) -> Result<Answer, OutBad>`, with `OutBad::{NotAllowed, NotSent, NoAnswer, Redirect, TooLong}`. **After `NoAnswer` the host may have acted.**
- `way_out::service(out: &WayOut, to: Service, ..)` for the facilitators and the RPC, whose addresses are settings of that Caddy and not the door's.
- Rattle gives Caddy `X-Charter-Address` and `X-Charter-Name`, and Caddy takes both off. Caddy sets `X-Charter-Answered: 1` on each answer from a host, over any that the host wrote.

- [ ] **Step 1: Write the failing tests:** `is_allowed` and `host_url` against the TypeScript for 20,000 random and all listed edge cases; `one address of three is private: NotAllowed, and nothing is sent`; `the name changes its address after the check: the checked one is called`; `a wrong certificate, a 502 of the host with a forged X-Charter-Answered, one that hangs up after reading, and one that is not there` give a `NoAnswer`, an answer, a `NoAnswer` and a `NoAnswer`; `Caddy itself is not there: NotSent`; `a redirect, 65,537 bytes, and an answer slower than the limit`; `no call is sent twice, and no path is in any log`; `the name service hangs: other hosts and pages are not slower`. (Review Focus 4)
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Build, run. Expected: PASS. Step 5: Commit.**

### Task 5: The door's start, its server and its records

**Files:** Create `rattle/door/src/{config,ledger,registry,stores,keys}.rt`, `src/rattle-door/{config,records,bodies}.test.ts`. Modify `rattle/door/src/{main,serving,reqlog}.rt`, `src/rattle-door/programs.ts`.

**Interfaces:** Consumes: Task 3's table. Produces:
- `charter-door door`, and `charter-door look <data dir>`: reads every record, prints counts and totals as JSON, changes nothing.
- `Ledger::with(f)` and `Ledger::change(f)`, the same for `Registry` and each store of `stores.rt`, in the manner of `Records` in `rattle/host/src/records.rt`. `change` returns after the file is on the disk, or gives an error and keeps the old state.
- `serving.rt`: a body of up to 32 kB, and 160 kB for `/v1/leases` and `/v1/rent`. Places are counted by the kind of request once its head is read: 64 for pages, 64 for free reads, 32 for paid calls, 192 connections. These are starting values, to be measured in Task 14.
- `Keys::ask(..)`, and `Keys::book_events(&Ledger, &Stores)`, which writes the number of the last event into `key-events.at` after the event is booked. Booking an event twice changes nothing.

- [ ] **Step 1: Write the failing tests:**
  - `every setting of docs/env.md is taken as the TypeScript door takes it`, wrong values included; `an unknown CHARTER_ name stops it, by name`; `the key files are named, and strace shows that none is opened`.
  - `read and written back`: for each file, 200 made-up records and the forms of every earlier version: the TypeScript stores then load the same. A member that nobody knows is still there. A torn last line is cut.
  - `unblock, web, hosts, referrals, residents and bounties, run beside it, take effect as with the TypeScript door`.
  - `bodies`: at the limit and one over (413), no JSON (400), POST that is not JSON (415, but for a bare `POST /v1/rent`), in chunks, cut short, slow, with `Expect`, with a `Content-Encoding` and not UTF-8 (both refused, and listed), and with `Content-Type` or `Authorization` twice (400, and listed).
  - `the request log is one, requests.jsonl, with today's lines`: the rule for ids is that of `src/door/reqlog.ts` with its 25 rounds. Start from the local branch `rattle-log-rule-816`. `campaign.ts`'s rows too.
  - `key-events`: killed before and after `key-events.at` is written: each event counts once.
  - `a second door ends with 75, whichever comes first`.
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Build, run. Expected: PASS. Step 5: Commit.**

### Task 6: Everything that only reads, and hosts that register

**Files:** Create `rattle/door/src/{offers,host_api}.rt`, `rattle/door/src/routes/{open_reads,hosts,leases}.rt`, `scripts/door-texts.ts`, `src/rattle-door/reads.test.ts`.

**Interfaces:** Produces:
- `offers::ranked(list: &[Offer], hosts: &Registry, is_home: bool) -> Vec<Offer>`: `rankOffers`.
- `host_api::{open, status, output_part, web, sleep, wake}`: each signs by `/v1/sign` and goes by `way_out::ask`. A lease's answer has its id and state checked, as today.
- `door-texts/{openapi,terms,mcp}.json` in the image, written by `scripts/door-texts.ts`.
- `/v1/door`, `/v1/offers`, `/v1/recent`, `/v1/hosts` (GET and POST), `/openapi.json`, `/v1/leases/:id`, `/v1/leases/:id/output/:part`, `/v1/referrals/:address`, `/moltbook`, and the 404 and CORS answers of everything else.

- [ ] **Step 1: Write the failing tests:** `sameAnswers` for each route, with no host, two hosts, a hidden one and one that is not reached; the caches of 60 s and 5 s and the free reads' budget (40, 8 for a tick, 1 for a paid minute); the limits of 120 GETs a minute and 10 and 1 registrations an hour, by the address that `CHARTER_DOOR_TRUST_PROXY` gives; `successRate` as JavaScript writes the number, for all counts up to 300; a host that answers for another lease, with an unknown state, or with 1 MB of `access`; the paid time shown, against `floor-routes.test.ts` and `floor-slept.test.ts`.
- [ ] **Step 2: Run, see them fail. Step 3: Implement.** Kind 13 (`core/src/rules/floor.rt`, `core/specs/Floor.antt`) is copied into the crate by `rattle/build.sh`, as `paid.rt` is for the host. **Step 4: Build, run. Expected: PASS. Step 5: Commit.**

### Task 7: Reading and settling a renter's payment

**Files:** Move `rattle/host/src/{payment,channels,facilitator}.rt` with their specs to `rattle/base/src/x402/`. Create `rattle/door/src/{terms,exact,arrival,once}.rt`, `rattle/door/specs/Once.antt`, `src/rattle-door/{terms,payments,arrival}.test.ts`. Modify `rattle/build.sh`, `rattle/host/src/*.rt`.

**Interfaces:** Produces:
- `Terms.payer: Option<Address>`: the hosts' only payer, or None for anyone.
- `terms::required(route: Route, price: u64, resource: &str) -> Json`: the 402, with the Bazaar and builder code parts. Ticks offer `batch-settlement` first, rent offers `exact` first.
- `exact::read(header: &str) -> Option<Exact>`, with `from`, `nonce`, `value`, `valid_after`, `valid_before`.
- `payment_of(request: &Request) -> Result<Paying, PayRefusal>`, with `Paying::{Exact(Exact), Channel(Payment)}`.
- `once::take(known: &Known, key: PaymentKey) -> Taken`, `Taken::{New, Used}`. Contract: `New` only if the key is not in `known`, and it is in what comes after. `known` keeps the last 100,000.
- `facilitator::{verify, settle}` for both schemes. `exact` goes to Coinbase with a pass from `/v1/coinbase` if its key is set, else to PayAI.
- `arrival::arrived(from, nonce, value) -> Result<Arrival, ReadBad>`: `usdcArrival` of `src/x402/seller.ts`, rule for rule.

- [ ] **Step 1: Write the failing tests:**
  - `the 402 is the library's, byte for byte`, for both routes, 200 prices, with and without `batch-settlement` at the facilitator, header and body.
  - `100,000 payments, half of them wrong in a known way`, against `paymentIdOf` and the library's server: wrong network, asset, address, amount, window (under 110 s left, over 300 s), signature form, repeated members, an echoed resource that was changed.
  - `PAYMENT-SIGNATURE or X-PAYMENT alone: as today. Both, or one of them twice: 400, and nobody is asked or paid.` (Review Focus 5)
  - `what a facilitator says with a yes is read, and a yes for another payer or network is a no`. Each reason of `isPayerFault` is told from ours.
  - `arrival` against every case of `seller.test.ts`.
  - The hosts' tests of payments pass unchanged.
- [ ] **Step 2: Run, see them fail. Step 3: Implement.** `rattle/build.sh` gets the broken version `a-payment-twice`, which must be refused.
- [ ] **Step 4: Build, run. Expected:** `proved: door`, `proved: host`, and PASS. **Step 5: Commit.**

### Task 8: A paid hour

**Files:** Create `rattle/door/src/{hour,day,settling,ticks}.rt`, `rattle/door/specs/{Hour,Day}.antt`, `src/rattle-door/{ticks,killed}.test.ts`.

**Interfaces:** Consumes: `Keys` (Task 5), `host_api::status`, `payment_of`, `once::take`, `verify`, `settle`, `arrived`. Produces:
- `hour::next(so_far: &SoFar) -> Step`, with `Step::{Verify, AskHost, PayHost, BookHost, Settle, BookHour, BookLoss, Refuse}`. It alone says what comes next, and `ticks.rt` and `rent.rt` do nothing without it.
  Contract: `Settle` only if a yes of the host for this lease and number is booked. `BookHour` only if the payment settled. After `BookHour` or `BookLoss` there is no further `Settle`.
- `day::may_spend(spent: &[Spent], undecided: &[u64], price: u64, cap: u64) -> bool` and `day::may_lose(lost: &[Spent], amount: u64, cap: u64) -> bool`: they add up the day themselves. Contract: a yes only if the sum of that day's entries with this one is at most `cap`. The caps are today's 500,000 for the door and `CHARTER_HOST_DAILY_LOSS`.
- `settling.jsonl`, written before a settlement starts: `{ n, at, leaseId, index, price, payer, scheme, from?, nonce?, value?, validBefore?, channelId?, signed? }`, then `{ n, end: 'booked' | 'loss' | 'own' }`.
- `asked.jsonl`, written before the key program is asked for a tick: `{ n, at, leaseId, index, price }`, then `{ n, end: 'booked', cost }` or `{ n, end: 'not_paid' }`. The key program keeps each answer that had a cost or a result in `key-answers.json` until the ledger shows a later tick, and gives the same one again. The door only reads that file. At its start it looks there for each open line: an answer is booked, once. With none after 75 s the tick cost nothing. Until then that lease answers `retry_later`.
- `ticks::settle_open(..)`, at start: an `exact` payment is looked for on Base by the rules of `late-settle.ts`, and until that ends its lease answers `retry_later`. A channel's went through if its record has charged at least `signed`. Went through: the hour is booked. Else the price is the door's own spending of that day (`own`), and nobody is blocked or stopped.

- [ ] **Step 1: Write the failing tests:**
  - Every case of `server.test.ts` about ticks, by `sameAnswers`, in today's order of refusals: rate, day's cap (an undecided lease with the right number gets `retry_later`), 404, bad number, stopped, over, out of order, busy, undecided, payment, channel that withdraws.
  - `the host said yes, and then`: the settlement fails by the payer's fault, by ours, is slow, or loses its answer. Loss kinds, blocks of 24 hours and the fund's and biller's exemption are today's.
  - `hostile hosts`: a yes with no numbers, for another number or lease, another price, slow, hangs up, claims more. Each as with the TypeScript door.
  - `two ticks of one lease at once: one is busy, and one voucher is signed`. `One slow host does not hold up another's tick.`
  - `the key program is down, hangs, or answers nonsense: 503 retry_later, no facilitator settles, and an alert`. `The page's own ticker, given that for 5 minutes, stops without a charge, and its next try pays once.` (Review Focus 1)
  - `the disk is full at each write`: before the settlement, 503 and no charge. After it, the hour is booked in memory, the door takes no further payment until it can write, and pages and reads go on. (Review Focus 2)
  - `killed between the key program's answer and the ledger's write`: what the host was paid is in the ledger after the start, once.
  - `killed at each step, and started as either door`: no hour paid twice, no total goes down, and the open settlement ends as above. Also with a payment that arrives minutes later.
  - What the private file asks of this task.
- [ ] **Step 2: Run, see them fail. Step 3: Implement.** Kind 4 (`core/src/rules/timeout.rt`, `core/specs/Timeout.antt`) is copied in as kind 13 was. Broken versions that must be refused: `settles-before-the-host`, `books-an-unpaid-hour`, `one-over-the-cap`. If a contract can't be proved as written, state it in parts, and tell Drew which part is only tested.
- [ ] **Step 4: Build, run. Expected: PASS. Step 5: Commit.**

### Task 9: Opening and renting

**Files:** Create `rattle/door/src/{jobs,rent}.rt`, `src/rattle-door/{jobs,rent}.test.ts`.

**Interfaces:** Consumes: `hour::next`, `offers::ranked`. Produces: `jobs::from_body(body: &Json) -> Option<Job>` and `jobs::home_id(..)` (`jobFromBody`, `homeIdOf`); `rent::open(..)` for `POST /v1/leases`, `rent::rent(..)` for `POST /v1/rent`.

- [ ] **Step 1: Write the failing tests:**
  - `from_body` against the TypeScript for 50,000 bodies: the four jobs, two at once, limits of 8 KiB and five addresses, crates of the largest size, keys of each kind. **RSA keys that sshd refuses** (modulus under 1024 bits or even, exponent under 3 or even) are refused here too: the Rattle host does not look.
  - Every case of `server.test.ts` about opens and rents, by `sameAnswers`: 10 opens an hour for an address and 30 for the door, `home_host_gone`, `image_not_offered`, `home_in_use`, a referral that is bad or bound, the default price for an empty body, a busy host and the next offer.
  - `two rents by one payer at once take turns`, `an exact payment used for a rent is refused for a tick`, and the kills of Task 8 at each step of a rent.
  - What the private file asks of this task.
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Build, run. Expected: PASS. Step 5: Commit.**

### Task 10: Grants, allowances and referrals

**Files:** Create `rattle/door/src/share.rt`, `rattle/door/specs/Share.antt`, `rattle/door/src/routes/{grants,fund,allowances,biller}.rt`, `src/rattle-door/{grants,allowances,referrals}.test.ts`.

**Interfaces:** Produces: the routes `/v1/grants`, `/v1/fund/*`, `/v1/allowances`, `/v1/biller/*`; `share::of(paid: u64, fee: u64, bps: u16, is_listed: bool) -> u64`. Contract: at most `paid * bps / 10000`, and on a host that is not on the referral list at most `fee`.

- [ ] **Step 1: Write the failing tests:** the cases marked `both` in `grants-routes`, `allowance-routes` and `referral-routes`; the bearer tokens compared in constant time, and wrong, missing and doubled ones; a permission's signature checked against viem for 1,000 good and bad ones; `the share is added once for an hour, also for one that was decided late`; `the real fund and biller, one cycle each, against both doors: the same calls and the same state files`.
- [ ] **Step 2: Run, see them fail. Step 3: Implement.** Broken version that must be refused: `a-share-too-large`. **Step 4: Build, run. Expected: PASS. Step 5: Commit.**

### Task 11: Sleep, residents, bounties, receipts and MCP

**Files:** Create `rattle/door/src/sleep_record.rt`, `rattle/door/src/routes/{sleep,receipts,residents,bounties,mcp}.rt`, `src/rattle-door/{sleep,receipts,residents,bounties,mcp}.test.ts`.

**Interfaces:** Produces: `/v1/leases/:id/{sleep,wake,receipt,listing}`, `/v1/residents`, `/v1/bounties*`, `/v1/bounty-claims/:id`, `/mcp`; `sleep_record.rt` with the functions of `src/door/sleep-record.ts` by the same names.

- [ ] **Step 1: Write the failing tests:** `sleep_record` against the TypeScript for 100,000 random histories of calls, lost answers and clocks; the cases marked `both` in `sleep-routes`, `residents-routes`, `bounties-routes`, `recurring-routes` and `mcp`; a receipt that `verifyReceipt` accepts, and every CID form; `/mcp` by the official client over HTTP: connect, list, call each of the nine tools, 61 posts in a minute, a batch, an unknown method, a GET.
- [ ] **Step 2: Run, see them fail. Step 3: Implement.** An MCP tool calls the door's own route inside the program and passes the same checks and limits, with the caller's address. **Step 4: Build, run. Expected: PASS. Step 5: Commit.**

### Task 12: What runs by the clock

**Files:** Create `rattle/door/src/{timers,probe}.rt`, `src/rattle-door/timers.test.ts`.

**Interfaces:** Produces: the rounds of `main.ts` with their times: probes each 10 minutes, reaper hourly, payouts and then the sweep daily and at start, web blocks each 60 s, residents' cards and old pitches hourly, events of the key program each second and after each tick.

- [ ] **Step 1: Write the failing tests,** with `--test-times`, which only a door on 127.0.0.1 takes: the cases of `probe.test.ts` and `host-offers.test.ts` against both; `a round that still runs is not doubled`; `a full host is asked again after an hour, and a probe the door has no capital for records nothing`; `the door names the hosts that are due, and the key program refuses one that is not`; `payouts end before the sweep begins, and a payout's event is booked once`; `stopped in the middle of each round: it ends within 10 s, and nothing is half written`; `one hanging host delays no other round`.
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Build, run all of `src/rattle-door/`. Expected: PASS, 0 skipped.**
- [ ] **Step 5: Commit.** Every route of `server.ts` is now named in `both.test.ts`, which fails on one that is not. Ask Drew for the push and pull request B.

### Task 13: Containers, the switch and the alerts

**Files:** Create `deploy/door-rattle/{Dockerfile,docker-compose.yml}`, `deploy/door/switch-door.sh` with its test, `deploy/ops/charter-door-check.sh` with its test. Modify `deploy/door/docker-compose.yml`, `deploy/door/Caddy.snippet`, `docs/ops.md`.

**Interfaces:** Produces:
- Containers `charter-door-rattle` (no secrets mounted, 256 MiB, read-only but for `/data`, under `flock` on `/data/door.lock`), `charter-keys` (today's image, the secrets, no public port) and `charter-out` (Caddy; it alone reaches the internet for the door, and only the door reaches it). The first is `charter-door` on `relay_deploy_net`.
- `charter-keys` has its own HEALTHCHECK, over the socket (the image's asks the door's port). `/run/charter-keys` belongs to uid 1000 before it starts. Its stop timeout is above 75 s. An image from before `keys.lock` never runs beside it, and `check` refuses that.
- `switch-door.sh check | rattle | ts [--now]`, with the exit codes of `deploy/host/switch-host.sh`: 0 done, 1 refused and never stopped, 2 wrong arguments, 3 went back, 4 a person is needed.
- In `Caddy.snippet`, for `charter-door:3701`: `lb_try_duration 20s`, `lb_try_interval 250ms`. Caddy then holds what comes while no door listens. It must send nothing twice.
- `door-notes.jsonl`, written by the Rattle door, one line for each: `own_refusal`, `loss`, `lock_removed`, `core_silent`, `uncollected` (26 hours), `ledger_large` (8 MiB). The check sends each once, and also says when a container is down.

`switch-door.sh rattle`, in order: `charter-door look` on a copy of the records with no network, compared with the TypeScript stores' own count; the settings, the images, the way out; wait until no tick is due within 5 minutes and no tick, payout or sweep is under way; stop the old door; back up `data/`; start the key program and the new door; compare. It compares health, `/v1/offers`, the paid time of each running lease with the copy, `/v1/door`'s addresses, both hosts' view of the door, and the fund's and the biller's next cycle. Anything wrong, and it goes back by itself. The backup is never put back by the script.

- [ ] **Step 1: Write the failing tests,** with real containers and stand-in hosts on the Rattle server:
  - `there and back three times, with a renter who pays each minute`: no lease, payment, grant or claim is lost, and no request fails.
  - `a paid POST that comes while no door listens is answered by the next one, and paid once`.
  - `killed at each line of the script, then run again to either side`: one door runs at the end.
  - `each check that fails sends it back`, and `ts --now` works with the Rattle door frozen, and with the key program gone.
  - `a settlement that the Rattle door left open`: the script says so by number, and the TypeScript door starts all the same.
  - `a tick that the Rattle door asked for and did not book`: a normal stop leaves none. After `ts --now` the script says it by number with its cost from `key-answers.json`, and the TypeScript door starts all the same.
  - `the three start in each of the six orders`, and `each is stopped for a minute`: pages and free reads go on, payments answer 503 and come back by themselves. (Review Focus 3)
  - `the door can't reach a secret, the internet or another container but the two`, tried from inside it.
  - `each note and each stopped container gives one message, and one when it is over`.
  - `the key program could not read a host's records at its start`: it pays nothing to that host until it is started again, and the check says so once.
- [ ] **Step 2: Run, see them fail. Step 3: Implement. Step 4: Run. Expected: PASS. Step 5: Commit.**

### Task 14: The whole door

**Files:** Create `src/rattle-door/{hostile,whole,real-clients}.test.ts`, `src/rattle-door/door-soak.{ts,sh}`, `scripts/compare-records.ts`. Modify `rattle/README.md`, `docs/rattle-checks.json`.

- [ ] **Step 1: Whole runs against both doors:** 1,000 random days of renters, hosts and operators, with faults of hosts, facilitators, Base, the disk and the processes. After each: totals agree with the stand-in chain, no hour is paid twice, no tick has two prices, and both doors' files say the same.
- [ ] **Step 2: Hostile renters and hosts together,** all cases of Tasks 7 to 9 at once with good ones among them. Expected: every good one is served.
- [ ] **Step 3: Real clients:** `charter-x402`, `charter-mcp`, the page in a browser with a test wallet, a remote MCP client, the fund and the biller. Each rents or reads, pays by `exact` and by a channel where it can, and sleeps and wakes a home.
- [ ] **Step 4: One hour of load** in 256 MiB and 1 CPU, one request in ten hostile. Expected: 0 wrong, the highest memory of the last third at most 10% above that of the middle third, and a paid tick's median at most the TypeScript door's in the same place. Set the places of Task 5 by it.
- [ ] **Step 5: Old records.** Ask Drew. On the door's server, `compare-records.ts` copies the live data folder, has the Rattle door read it and write it back with no network, and compares what the TypeScript stores then find. It prints counts and totals only. The copy is deleted.
- [ ] **Step 6: The public list** gets rows for the order of a paid hour, one payment for one hour, the day's limits and the referral share, each with what it does not say, and changed rows for kinds 4 and 13. They are merged with Task 16's text and not before.
- [ ] **Step 7: Commit.** `both.test.ts` runs with `REAL_REQUESTS` brought up to date. Ask Drew for the push and pull request C.

### Task 15: The rehearsal

**Files:** Create `docs/rattle-stage-4-rehearsal.md`.

- [ ] **Step 1: Ask Drew,** with the amount: at most 2 USDC and a little ETH for gas, in new wallets that he funds. The keys are made on the Rattle server and stay there.
- [ ] **Step 2: Set up** a second door with its three containers, its own records and a scratch host. It is on no public list.
- [ ] **Step 3: Go through** it: a home rented by `exact`, hours paid by `exact` and by a channel, sleep and wake, a referral's payout, a collection from the renter's channel, a withdrawal from the host's, a sweep, there and back once with `switch-door.sh`, and the Rattle door killed once in the middle of a paid hour.
- [ ] **Step 4: Compare** each amount on Base with the records of renter, door and host. Expected: equal to the last micro-USDC. A difference stops the plan.
- [ ] **Step 5: Send what is left back,** take the door down, write down what was found, commit.

### Task 16: Switch 2

**Files:** Modify `docs/rattle-checks.json`, `web/{home,rattle}.html`, `web/llms.txt`, `README.md`, `docs/ops.md`, `deploy/door/Caddy.snippet`.

- [ ] **Step 1: Ask Drew** for the switch, with the public text of step 6. Tell the other sessions.
- [ ] **Step 2: Prepare,** each with his yes: install the check and see one test alert reach Telegram; put the two lines into Caddy's file, as `docs/ops.md` has it; load the three images under names of their own. Give the running images a name first.
- [ ] **Step 3:** `switch-door.sh check`, then `switch-door.sh rattle`. Expected: exit 0, and down for no longer than a restart today.
- [ ] **Step 4: Watch each payment** on the door, on the host and on Base until every running home had one, by `exact` and by a channel among them, and a grant's and an allowance's hour. A loss, a refusal of our own or a difference in `charter-core`: `switch-door.sh ts`, then look.
- [ ] **Step 5: Go through "Done when" of the spec:** a home opened, slept, woken and closed through it; a collection and one sweep settled on Base.
- [ ] **Step 6: The public text,** which Drew has seen: the door is Rattle. The keys, the fund, the biller and the bots are still TypeScript. Merge and update the site, each with his yes.
- [ ] **Step 7: One program for pages and API.** Caddy sends the pages to the door too, and `charter-pages` stops. From then on there is one request log. The fallback to `charter-pages` goes with it, so ask Drew, and do it only after step 5.
- [ ] **Step 8: Look at the held pull requests** on the door again, tell their authors what changed, and write the notes of stage 4b.

## Where Drew decides

1. This plan, and how it is built.
2. Pull request A and a deploy of the live door before the rest is written (Task 3). It moves the code that pays, and it corrects how the door books some costs. Drew sees that diff before the push.
3. The read of a copy of the live records on the server (Task 14), the rehearsal and its money (Task 15), the switch and the public text (Task 16).
4. Whether `charter-pages` goes once the new door has settled (Task 16, step 7), or stays as a second program for the pages.
5. The questions in the private file.
