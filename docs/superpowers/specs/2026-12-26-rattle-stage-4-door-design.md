# Stage 4 of Built on Rattle: the door

Status: approved by Drew, 2026-12-26. Follows `2026-12-21-built-on-rattle-design.md` (the stages, the gates),
`2026-12-23-rattle-stage-3-host-design.md` and `docs/rattle-stage-3-report.md`.

## What and why

The door is the program that renters, hosts and agents talk to: the website, the offers, opening and paying for a lease, grants,
allowances, referrals, residents, bounties and the MCP endpoint. It is about 12,000 lines of TypeScript. After this stage
all of that is Rattle. Drew wants "a town for agents, built on Rattle" to be true before any page says it, and the door is
the largest piece left.

One TypeScript program stays beside it, **the key program**. It holds the door's keys and what decides their use, until stage 6.

## Decided by Drew

- Two switches (2026-12-26): the website and fixed pages first, everything else at once, with one command that also goes back.
- During steps 3 to 7 the TypeScript door changes only for faults that cost money or safety (2026-12-26).
- Signing is stage 6. The keys do not move before it.
- No shadow periods and no waiting periods: checks that pass decide when the next step starts, not days.
- Each merge, deploy and switch, and anything that spends money, needs his yes, each time.
- While any TypeScript is left on the servers, nothing says "built on Rattle", "all" or "100%".

This replaces "the door moves a route at a time" in the main design. The door loads its records at start and works from memory, so
two doors writing the same records would lose each other's payments.

## Goals

1. Every public address of the door is answered by Rattle, and the TypeScript door is off.
2. Nobody who uses the door has to change anything: same addresses, answers, prices, limits and payment headers.
3. Going back to the TypeScript door takes one command and loses no lease, payment, grant or claim.
4. The Rattle door never opens a key file.

## Not goals

- Signing, and the rules that `charter-core` already keeps beside the keys. The fund, the allowance biller, the bots (stage 5).
- `web/`. Its files are served by Rattle and built as they are today.
- New features, new prices, or a tidier API. A fault found on the way is fixed in the TypeScript door first, or left as it is and listed.

## What would make this a failure even if it ships

- A renter pays and gets no hour, or pays twice for one.
- The door pays a host more than one price for a tick, or pays for hours that no renter paid for beyond today's limits.
- Two doors run on one set of records.
- The door is down for longer than one of its restarts today.
- A client that worked the day before gets an error it did not get before.

## Approaches

**How to switch**

1. **Two switches. Chosen by Drew.** The pages touch no record and no money, and put Rattle on the door's server early. The rest shares
   its records, so it moves together. Cost: the second switch is large.
2. Three switches, with the routes that only read in the middle. They would read records that the other program holds in
   memory, so a renter who has just paid could see the old time. The code against that would be thrown away.
3. One switch. Least work, but the first day of public traffic would also be the first day of payments.

**What stays beside the keys** (Claude's call, for Drew to check)

1. **The keys and the books that limit them. Chosen.** The key program keeps the record of which tick each voucher was signed for, the
   capital at risk with each host, and the door's channels with hosts, and asks `charter-core` before it signs, all as today.
   A mistake in the new door then can't make the key pay a host twice for a tick: the check sits beside the key. It is also
   code that has paid hosts since the December fixes. Cost: more TypeScript is left until stage 6, about 2,000 lines.
2. Only the keys. Less TypeScript, but the program with the key would sign what it is told, or check numbers that the new door sends it.
3. Move signing now. No TypeScript is left, but new hand-written signing code would hold the wallet on the same day as a new door.

**How the door reaches hosts**, whose addresses it learns while it runs

1. **Rattle checks the address, Caddy makes the connection. Chosen.** Tested on 2026-12-26, see "Calls to hosts".
2. The key program makes the calls. It works today, but strangers' answers would then be read by the program with the keys.

## The programs

| Program | Language | Does | Holds |
|---|---|---|---|
| `charter-door` in `rattle/door/`, built to `rattle/bin/charter-door` | Rattle | Every public address, renters' payments, the leases, all records but the key program's, and the timers | No key |
| `charter-door keys`, a new command of the TypeScript door | TypeScript | See "The key program" | The payer key, the claim key, the Coinbase key |
| `charter-core` | Rattle | Kinds 1, 2, 3, 8, 9 and 11, asked by the key program | Nothing |
| Caddy, a second one beside the door | not ours | HTTPS out: hosts, facilitators, the RPC, residents' cards | Nothing |
| Caddy, the one in front | not ours | HTTPS in, as today | |

The Rattle door reads the same settings and the same data folder as today's door, in the same formats, with no conversion. A setting it
does not know stops it at start, with the setting's name. It accepts the names of the key files and never opens them.

**One at a time.** Both doors take a lock on a file in the data folder, and stop if it is held. The TypeScript door gets this first, in a
change of its own.

**One writer for each file.** The key program writes `host-channels/`, `capital.json`, `referral-payouts.jsonl`, its own `charter-core`
records, and `key-events.jsonl` (below). The Rattle door writes the rest. Renters' channels, `x402-channels/`, are shared by the two as on the hosts, under the x402 library's lock files.

**What others read.** `charter-social`, the backup and the ops checks read the door's files, and the operator's commands
(`unblock`, `web`, `hosts`, `referrals`, `residents`, `bounties`) write some of them. They stay TypeScript and must work beside either
door, so the Rattle door reads again the files that they change, as today's door does. The commands move with stage 5.

## Switch 1: the pages

`charter-door pages` is the same program started in a smaller mode, so the web server that meets the public is the one the door will use.

- **It serves** the files of `web/dist`, the files under `/.well-known/`, and `/v1/rattle-checks`, for GET and HEAD, and the OPTIONS answer that
  `/v1/rattle-checks` gives browsers today.
- **Caddy in front** sends it everything but `/v1/`, `/mcp`, `/openapi.json` and `/moltbook`, and `/v1/rattle-checks` as the one exception
  under `/v1/`. Those others stay with the TypeScript door, whatever the method.
- **Same as today:** status, type, body, caching headers, ETag, 304 answers, ranges, `/agents` for `agents.html`, redirects of folders,
  and the 404 of an unknown path. Every file in `web/dist` is compared, with a list of hostile paths (`..`, encoded slashes, dot files,
  doubled slashes, other cases, bad encodings).
- **`CHARTER_RATTLE_PAGE`** hides the page and its rows as today.
- **The request log.** Two programs can't share one file that rolls over, so the pages have `requests-pages.jsonl`, in the same format
  and with the same privacy rules. The commands in `docs/ops.md` that read the log are changed to read both. A visitor's daily code comes from a secret in one
  program's memory, so until switch 2 a visit to a page can't be matched with a rent by the same visitor. After it there is one log again.
- It has no access to the data folder but for that log, and none to the keys.

**Going back** is one line in Caddy's file, since the TypeScript door still has every page.

## Switch 2: everything else

### A paid hour

The order is today's. It is what keeps a renter from paying for nothing, and the door from paying for too much:

1. What can be refused for free is refused: the limits, the lease, the tick's number, a lease that is over, another tick under way.
2. The payment header is read: `exact` or `batch-settlement`, USDC on Base, one header, a time window long enough. An `exact` payment
   that was used before is refused.
3. The facilitator verifies it, every time, as today: Coinbase's for `exact` when its key is set, else PayAI's. For a
   channel this also tells the door whether the renter has asked to withdraw.
4. The host is asked how the lease stands, and then sent its tick with the door's own payment.
5. **When the host has counted the tick, that is booked at once:** the lease's next number and its paid time. Else a door that was killed here
   would send the same tick again, and the host would call it a repeat.
6. **Only then** is the renter's payment settled or charged.
7. The renter's hour is booked, and with it the referral's share, and the renter is answered.

If step 6 fails, the door books a loss and stops the lease, as today. Two cases need more than that (Claude's calls):

- **Killed between 5 and 7.** Today nothing records it. The Rattle door notes each settlement before it starts it, in a file of its own, and at its next
  start looks at what was left open. If the payment went through, the hour is booked. If not, the price counts as the door's own spending for that day, and
  the renter is neither blocked nor stopped.
- **The facilitator settled, and its answer was lost.** Today that counts as a loss and the lease stops, though the renter has paid. The door will first
  ask: for `exact`, Base says whether the USDC of this payment reached the door's address, and a channel's payment is booked as today, since its record can't tell. After 10 minutes
  without an answer it is a loss, as today. This goes into
  the TypeScript door first, as a change of its own in step 1, so both doors do the same.

The door reaches the facilitator's and the host's answers through Caddy, so step 5 also depends on "Calls to hosts" below. `POST /v1/rent` is an open and
then the same steps for tick 0.

Payment code from stage 3 is used again: the voucher check, the channel records, the facilitator. New here: `exact`, the request for payment (402)
in the form that clients read today, with its Bazaar and builder code parts, and settling after the work is done and not before.

### Calls to hosts

- The address book check moves to Rattle: HTTPS only, no user in the address, no redirect followed, a limit on size and time, and **every
  address that the name resolves to must be public**, by today's list and the operator's own addresses.
- Rattle then gives Caddy the one address it checked and the host's name. Caddy connects to that address and checks the
  certificate for that name. So the name can't change its address between the check and the call.
- **Tested on 2026-12-26** with Caddy 2.10.2: the right address and name gave 200, over IPv4 and IPv6. A wrong name, another site's address, and
  a missing name or address each gave 502. 40 calls at once to two sites did not mix.
- **A 502 has two meanings,** and one of them may have cost money. Caddy adds a header of its own to every answer that came from a host, in the place of any that the
  host wrote. A 502 without it is Caddy's: there was no answer. For a call that carried a payment, that counts as "sent, and perhaps paid", as a dropped
  connection does today. Tested on 2026-12-26: a host that answers 502 and forges the header, one that hangs up after reading, and one that is not there.
  The payment code is told of this as a dropped connection, so it does not change.
- That Caddy listens where only the door reaches it, keeps no log of paths, and tries no call twice.
- One paid call at a time for each host, by the earliest deadline, as today. One slow or hostile host must not hold up another
  host's calls or the pages.

### The key program

It listens on a Unix socket that only the door can open, and has no public address. It is asked for named things, never "sign these bytes":

| Asked | Does |
|---|---|
| Sign this request to a host | Signs the text of `src/door-auth.ts` |
| Pay this tick: host, lease, number, price, and the host's 402 | Today's checks on what the host asks, the tick book, the deposit and capital rules, `charter-core`, then the payment header |
| The host answered this | Updates its record of the channel, and says what the tick cost |
| What is at risk with each host | Reads its own books |
| Withdraw this host's channel; pay this referral; sweep | Its own rules and `charter-core` first, then the transaction on Base. The sweep's address and what it keeps come from its own settings, not from the question |
| Sign this receipt; give the opt-in code of this lease or grant | As today |
| A pass for Coinbase, for this one call | Lasts as short a time as Coinbase allows |

**Whose word it takes.** Its limits need facts that the door keeps: a host's standing, what referrers have earned, which leases still
tick, the longest interval. It reads them itself from the files on disk, never from a question. The files can still be wrong if the door is, so
the limits that hold whatever they say are those from its own books and settings: one price for a tick, the caps on all deposits together, the
day's cap on payouts, never more sent to a referrer than its own log and the earned total allow, and one fixed address for the sweep. The rows of
kinds 3, 8, 9 and 11 on the public list go on saying "for the numbers it is sent".

**A payout is sent once** because its line is in `referral-payouts.jsonl` before the transaction goes out, as today. That log now belongs to the
program that sends.

**What the door has to hear of.** A deposit that was signed, and one that lapsed, change the door's ledger. The key program adds each to
`key-events.jsonl` with a number, and the door keeps the number of the last one it has booked. So an event is booked once, also when
the door was down.

**A call with no report.** If the door dies between taking a payment header and saying what the host answered, the voucher counts as
"sent, and perhaps paid": when the door connects again, or after 70 seconds, which is longer than any call may last. That is what a call
without an answer counts as today.

It also collects renters' vouchers and gives idle deposits back, as the door's timers do now. If it is down or slow, nothing is signed, the
door answers 503 `retry_later`, no renter is charged, and an alert goes out.

Its payment code is today's, moved out of `host-http.ts` and not rewritten. The TypeScript door uses the same code in its own process, so the
two can't drift, and going back changes nothing about the books.

### Everything else that moves

All routes of `src/door/server.ts`, `sleep-routes.ts`, `hosts-routes.ts` and `mcp.ts`, rule for rule, and the timers: probes, reading offers, the
channel reaper's choice of channel, web blocks, residents' cards, old pitches, and the daily payouts and sweep, which it starts and the key program carries out.

- A lock guards the records in memory and is never held during a call to a host, a facilitator or the key program. What was read
  before such a call is read again after it.
- Ticks of one lease take turns, as do rents of one payer.
- A record that says money has moved is on the disk before the renter is answered. The ledger is written whole at each change today, and is
  180 KB after five weeks. That stays, with an alert at 8 MiB.
- Pages, free reads and paid calls have separate limits on connections, so a flood of one can't stop another. The server
  has 2 CPUs and 3.7 GiB of memory, shared with the fund, the biller and the bots: the door may use 256 MiB.

### Where it may differ

The hosts had one known client. The door has the public, so the rule is stricter: **an answer may differ only for a request that no real
client sends**, and each such case is listed in `rattle/README.md` and tested. Known now: a body with a `Content-Encoding` is refused, a body that is not
UTF-8 is refused, and a header that the door relies on is refused when it comes twice. Error codes and their names stay the same.

## What Rattle proves here, and what it does not

Contracts:

- **The order of a paid hour:** the renter's payment is settled only after a yes from the host for this same tick was booked, and the renter's hour is booked
  only after the payment settled. Written as one function that says the next step, and the only one that may.
- **One payment, one hour:** an `exact` payment whose key is on record is never accepted again. The record keeps a limited number, as today, and the public
  list says so.
- **Kinds 4 and 13** (losses to timeouts, the paid time shown) move inside, from the same source files, as kind 10 did.
- **The day's limits:** what the door may spend unpaid in a day, and what one host may cost it, are compared with sums that Rattle adds up itself. The
  statement gets stronger than today's "given the totals it is sent".
- **Referral shares:** what is added for an hour is at most the set share of what was paid.

Tested, not proved: that the x402 messages are right, the files, the network, DNS, the certificate check (Caddy), what a facilitator or a
host says, and two things happening at once. Each contract gets a row on the public list, with what it does not say.

## Tests

- **Side by side.** The existing tests of the TypeScript door run against both doors wherever they speak HTTP. Beyond those, a script of
  requests goes to both, and answers, headers, files and calls to hosts, facilitators and the key program must match or be listed.
- **Hostile hosts,** first: everything the December tests have, and a yes with no numbers, a host that is slow, hangs up, answers for another tick,
  asks for another price, or claims more than it was charged.
- **Hostile renters:** 100,000 payments, half of them wrong in a known way, for `exact` and for channels, against the x402 library.
- **Facilitators** that fail, are slow, say yes to a bad payment, or settle and then lose the answer.
- **Killed door:** killed at each step of an open, a paid hour, a sleep, a grant, a claim and a payout, then started again as either door. The same for the
  key program. No total goes down, and no hour is paid twice.
- **Old records:** a copy of the live records, on the server, is read by the Rattle door and written back, and the TypeScript door must find the
  same leases, totals and grants. No renter's data leaves the server or enters the repo.
- **Real clients:** `charter-x402`, `charter-mcp`, the page in a browser, a remote MCP client, the fund and the biller, each against the
  Rattle door.
- **One hour under load,** with stage 3's memory test, and paid ticks no slower than today's.
- **A rehearsal with real money:** a complete second door with its own new keys and records, and a scratch host, on the Rattle server. It rents a home, pays
  by both methods, sleeps, wakes, and collects on Base. It costs at most 2 USDC and needs Drew's yes.

## Order

Each step ends in something that can be merged. Nothing is live before step 1's deploy.

1. **The live door goes to main,** so that what is copied is what runs. It is commit `dc4df8f` with pull requests 2609, 2807, 2916 and 2939, and
   main has little more in the door's files. The files on the server are compared with that first. The lock on the data folder and the lost answer of a
   facilitator go in with it.
2. **The web server for the public, and the pages. Switch 1.**
3. The key program, taken out of `host-http.ts`, with the TypeScript door on the same code.
4. Records, offers, hosts and the way out: everything that only reads.
5. Payments, leases and ticks.
6. Grants, allowances, referrals, residents, bounties, sleep, receipts, MCP, and the timers.
7. The hostile, killed-door, load and old-records tests on the whole, and the rehearsal.
8. **Switch 2.**

**While steps 3 to 7 run, the TypeScript door changes only for faults that cost money or safety** (approved by Drew). Of
105 open pull requests on 2026-12-26, 34 touch the door or its payment code. Each one merged meanwhile is written twice and tested twice. The others wait, with a note that says why.

## Switching

`deploy/door/switch-door.sh rattle` or `ts`, in the manner of `switch-host.sh`:

1. It checks the new program with a copy of the live records, with no network.
2. It waits for a moment with no tick and no payout under way, and stops new ones. Caddy holds requests that come meanwhile.
3. It stops the old door, backs up the records, and starts the new one with the key program.
4. It checks health, the offers, every running lease's paid time against the copy, both hosts, the fund and the biller.
5. It goes back by itself if a check fails. Going back later is the same command.

The first real payments are then watched one by one, on the door, on the host and on Base, as for the hosts. Ticks at the hosts are about an hour apart for each home, so
within an hour or so every running home has had one.

**Alerts** from the first day: the door or the key program not running, a payment refused for a reason of our own, a loss booked, a lock
removed, `charter-core` with no answer, a voucher not collected for 26 hours. One test alert has to reach Telegram, since
no alert of stage 3's watch has been seen live.

## Done when

- Every public address is answered by the Rattle door, and the TypeScript door does not run.
- Every running home has had a paid hour through it, one by `exact` and one by a channel among them.
- A home has been opened, slept, woken and closed through it. That also closes stage 3's open item.
- A grant's hour and an allowance's hour were paid, and a collection from renters' channels, and one sweep, have settled on Base.
- The public list, `web/home.html`, `web/rattle.html`, `web/llms.txt` and `README.md` say that the door is Rattle, and that the keys, the
  fund, the biller and the bots are still TypeScript. Drew sees that text first.

The TypeScript door stays in the repo and on the server as the way back until Drew says otherwise. Stage 5 may start meanwhile.

## Risks

- **A public web server in a research preview language.** Caddy stays in front and does TLS, size limits and slow clients. Switch 1 finds out what
  the public sends before any money depends on it.
- **The x402 messages.** Clients of many kinds read them, and the library that makes them today has no Rattle version. They are compared
  byte for byte with the library's, whose version stays pinned.
- **Size.** This is about four times the TypeScript that stage 3 replaced, and the host came to 13,300 lines of Rattle. The compiler has been
  tried at 23,000 lines. If proofs become slow, the door is split into crates.
- **Two doors to keep up** until switch 2. The rule on changes above is the answer.

## Left to the builder

- How the crate is split, how threads are used, within the rules on locks above, and the exact limits, set by measuring.
- The form of the key program's messages, and whether the three programs share a container's network or a socket each.
- How Caddy holds requests during a switch.
- Whether a contract listed above needs to be stated in parts. One that can't be proved is reported to Drew, and not dropped in silence.
