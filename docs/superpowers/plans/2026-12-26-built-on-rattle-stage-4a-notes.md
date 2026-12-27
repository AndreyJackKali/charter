# Notes on stage 4a of Built on Rattle (the pages)

Written 2026-12-27 for whoever builds stage 4b. The plan was `2026-12-26-built-on-rattle-stage-4a-pages.md`, the design is
`docs/superpowers/specs/2026-12-26-rattle-stage-4-door-design.md`. The figures come from the builder's log of 26 and 27 December,
and were not measured again for these notes.

## What it did

| When (UTC) | What |
|---|---|
| 12-26 15:41 | The TypeScript door went live with a lock on its data folder, and with a search on Base for a payment whose answer was lost (#3149, #3154) |
| 12-26 23:19 | The door was updated to the merged tree `8cd5a40` (#3234), which holds the pages program |
| 12-26 23:52 | `charter-pages` started, with no visitors yet. Its alert was tested, and four messages reached Telegram: the first of any of our watches seen live |
| 12-27 00:33 | **Switch 1.** Caddy sends the website to `charter-pages`, and asks the TypeScript door when that does not answer |
| 12-27 09:29 | Both images updated to `6db1090`, with the public wording (#3344) |

The website is served by Rattle. The API, the payments, MCP and every record are still the TypeScript door's.

## What differed from the plan

- **Order.** Tasks 4 to 6 were built before task 3's deploy. At the switch, the door was deployed first and the pages second, from one tree, because main held new
  browser payment code by then, and it should not go live by way of the pages.
- **The fallback is `handle_errors` in Caddy, not a second upstream.** With two upstreams, HEAD and OPTIONS got a 502 when the program was full or frozen.
- **"Paid" means that the USDC reached the door's address.** A used authorization is not enough: it may have been cancelled, or spent elsewhere.
- **No `eth_getLogs`.** The default endpoint refuses it. The door halves its way to the block with `eth_call`, then reads that block's receipts.
- **Only `exact` payments are asked about.** A channel's voucher or deposit is booked at once, as before.
- **Every question ends after 10 minutes,** and what is undecided counts toward the day's cap meanwhile.
- **A lease with an undecided payment is told `retry_later` even when the day's cap is full** (#3154). An outside review found this after the first merge.
- **A full program closes the connection** and gives no 503, so that Caddy asks the other door.
- **Files are sent from memory without a copy for each visitor.**

## What was measured

| What | Result |
|---|---|
| Pages, old and new door side by side | 1,536 requests, 0 differ, at each of the updates |
| Pages from outside after the switch | 104 of 104 gave 200, on four names, over HTTP/1.1 and HTTP/2 |
| 20 minutes of load, 1 CPU, 64 MiB | 691,258 right requests and 76,738 hostile ones, 0 wrong answers, highest memory 36.5 MB |
| 5 minutes at half a CPU, as in service | 172,848 right requests, 0 wrong answers, highest memory 36.7 MB |
| A paid tick at the TypeScript door | 1.0 to 1.2 ms when quiet, 1.3 ms with the crowd at the pages (median) |
| 500 slow clients with no limit on connections | 70 to 133 MB. Hence the limit of 128 |
| Looking for a payment on Base | 1 to 3 tries, under 12 s, about 12 reads |
| `eth_call` at the newest block | Failed 8 times of 25. One block back: 0 of 25 |
| Payments after each deploy and after the switch | All 200, no loss booked, `charter-core` with 0 different |
| The night after the switch, 00:50 to 09:20 | The door was asked for no page but `/rattle`, 102 times, by our own check. 52 paid ticks |

## What the public sends

Counted on 27 December from both logs: 40,955 lines of the door in 33 hours, most of the time with the website still on it, and 6,501 of the pages in their first 12 hours. Our own fund, biller, checks and comparisons are in there.

| Requests | Count | Who |
|---|---|---|
| `GET /v1/offers`, `/v1/door` | 10,946 | Watchers of offers, our own checks |
| `POST /v1/rent` with no payment, answered 402 | 4,966 | Probes that read the price and never pay. The most common request of outsiders |
| `/v1/fund/*`, `/v1/biller/*` | about 12,800 | The fund and the biller |
| `POST /mcp` | 1,491 with 200, 514 with 202, 115 with 400, 5 with 406 | MCP directories. `GET /mcp` is 405, 67 times |
| `/v1/leases/:id/ticks` | 194 paid, 196 with 402, 140 with 409 | Renters, and `CoinbaseBazaarDiscovery` for the 409s |
| `GET` and `HEAD /v1/rent` | 1,065, all 404 | Probes that try GET first |
| Paths with the pattern still in them, such as `/v1/leases/%7BleaseId%7D/wake` | over 200, 404 or 400 | Crawlers that read `openapi.json` and fill nothing in |
| `POST` with no JSON type | 45, all 415 | `POST /`, a few `POST /v1/rent` |
| `/.env`, `/.git/config`, `/wp-admin/install.php`, `/rpc`, `/evm`, `/.well-known/x402` | about 200, 404 | Scanners, and clients that guess |
| Methods seen | GET, POST, PUT, HEAD, OPTIONS, PATCH | |

There was no 5xx in either log.

## Traps

- **Docker on our servers forgets a running image once its last name is taken.** A build of `charter-door:local` without a start loses the way back. Give the old image a name first.
- **A deploy of the door is now two images from one tree.** The door alone gives pages and API of different versions. `docs/ops.md`, "To update the website".
- **Two pages programs must never share a log folder.** At its start the program cuts off a torn last line, which another could be writing.
- **Caddy's file holds other services' sites too,** and is a bind mount of one file: write it in place, validate first, compare the rest.
- **Process 1 in a container gets no SIGTERM that it does not ask for.** `init: true` for a Rattle program.
- **The rule that hides ids in the request log kept changing while we built** (#816). The first form took 112 ms for one path of 15 KB. The rule now on main has 25 rounds.
  `rattle/door/src/reqlog.rt` does not have it, and needs it as soon as it logs API paths. A proved version is on the local branch `rattle-log-rule-816`.
- **Read the outside reviews before a merge,** not after.
- **Tests that measure time fail on a busy machine.** All of this stage's red runs in CI came from such tests, one of which could not be reproduced. CI stops a run at 30 minutes, and ours take 21 to 27.
- **Other sessions merge, build and deploy too.** Two live updates overlapped by two minutes on 27 December. Ask before a build on the Rattle server and before a merge to main.

## What is still untested

- **Request bodies and paid calls.** `rattle/door/src/serving.rt` reads no body. So switch 1 says little about the hard part of switch 2.
- **The search for a lost payment has never been needed live.** A read of Base that is under way when the 10 minutes end is dropped.
- **A restart with a question open** books neither the hour nor a loss. The design's settlement file closes that in 4b.
- **The browser's payment page gives up too early on `retry_later`:** three tries of 2 s (`web/ticker.ts`), while a question may last 10 minutes.
- **HTTP/3** (nobody here had a client for it), and by the comparison: HTTP/1.0, `OPTIONS *`, `Expect`, and an unknown `Content-Encoding` on a GET with no body.
- **The recovery build** from the backup of the source tree.
- **Seen in tests only:** a reboot of the door's server, a full disk, and a home that sleeps and wakes on the second host.
- **Small things left:** `soak.ts` lets a redirect that is cut short pass; the files that `files.rt` names one by one are not in its total of 64 MiB; limits are copied by hand between Rattle and
  TypeScript; the shell tests in `deploy/ops` do not run in CI; `charter-ops.service` has no time limit of its own; two ops scripts on the door's server are older than the repo's.
