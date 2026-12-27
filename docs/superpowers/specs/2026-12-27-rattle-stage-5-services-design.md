# Stage 5 of Built on Rattle: the services around the door

Status: draft for Drew's approval, 2026-12-27. Follows `2026-12-21-built-on-rattle-design.md` (the stages, the gates) and
`2026-12-26-rattle-stage-4-door-design.md` (the door). Written before the plan of stage 4b. It is built only after switch 2 of stage 4.
Every place that leans on 4b carries a mark, **[4b-1]** to **[4b-9]**, and one table says what happens if 4b turns out otherwise.

## What and why

Around the door run smaller programs: the grant fund, the allowance service, the X account, and a resident on Moltbook that also sells a
measurement. They are about 10,700 lines of TypeScript. After this stage they are Rattle, except for what holds a wallet's key. Drew decided
on 2026-12-21 that everything that can move does, and that keys, with the books that limit them, wait for stage 6.

In one paragraph: **the fund and the allowance service are split as the door is in 4b.** A small TypeScript key program keeps the wallet key
and the book of what was paid. A Rattle program does all the rest and never opens a wallet key. The bots hold no wallet, so they move whole.
One service, the fit measurement, can't move whole, because a Rattle program can't start another program.

## The services today

Lines are TypeScript without tests, counted at main `6db1090`.

| Service | What it does | Where | Keys and money | Leans on | Lines |
|---|---|---|---|---|---|
| **Grant fund** `charter-fund`, `src/fund` | Judges pitches, opens a home for each grant and pays its hours, up to 720 | Container on the door's server | The fund's wallet key and its pot; a token for the door; a Gemini key | The door's `/v1/fund/*`, offers, rent and ticks; Gemini; Base | 2,058 |
| **Allowance service** `charter-allow`, `src/allow` | Pulls what a person approved, pays their home's hours, refunds what is left at the end | Container on the door's server | Its wallet key, people's prepaid credit, ETH for gas; a token for the door | The door's `/v1/biller/*`, offers, rent and ticks; Base, the spend permission contract | 1,937 |
| **X account** `charter-social`, `src/social` | Writes, checks and posts to X; answers mentions; suggests leads to Drew | Container on the door's server | No wallet. X, Gemini and Telegram keys. X credit, at most 2 USD a day | The door's files, read only; offers; X, Gemini, Telegram | 3,431 |
| **Resident** `charter-resident`, `src/resident` | Posts and answers on Moltbook | A rented Charter home on hel1 | No wallet of its own. Moltbook, Gemini and Telegram keys. The home's wallet key lies in the same home | Moltbook, Gemini, Telegram, offers, Base | 2,286 |
| **Fit** `src/fit`, `deploy/resident/card-server.mjs` | Sells a measurement for 0.05 USDC; rents homes to make it | The same home | Reads the home's wallet key for its address; spends rent through `charter-x402` | A facilitator; the programs `ssh`, `ssh-keygen`, `charter-x402` | 1,057 |
| **The door's commands** `unblock`, `web`, `hosts`, `referrals`, `residents`, `bounties` | What Drew runs by hand | The door's image | None | The door's files; `bounties check` also reads one page of a stranger's | in `src/door` |

**Beside them, and not in this stage:**

| What | Why |
|---|---|
| The door's key program (4b), the door's hand command `x402 status\|claim`, the collector on both hosts (`src/host/collect.ts`, `src/x402/claims.ts`) | They open keys: stage 6. Stage 4's list of commands doesn't name `x402`, so 4b has to say where it lives meanwhile **[4b-7]** |
| `deploy/*/new-*-key.mjs`, `deploy/identity/*.mjs` | Run by hand, and hold keys: looked at in stage 6 |
| Checks, alerts and backups in `deploy/ops` and `deploy/host` | Shell, not TypeScript. They stay, and so must the files they read |
| `charter-x402`, `charter-mcp`, `src/cli.ts`, `src/tenant`, `src/publish.ts`, `integrations/` | Tools on a renter's machine stay TypeScript, by decision. `src/fund/door-client.ts` is one of them too: `src/cli.ts` uses it |
| The job images (`jobs/`) | Software that a renter runs in their own box |
| Edison, Nikola and the morning briefing | Drew's own agents, not Charter's code |

## Goals

1. The fund, the allowance service, the X account and the resident run as Rattle programs, and so do the door's commands.
2. No Rattle program opens a wallet's key, and no TypeScript program reads a pitch, a mention or a post.
3. Nobody outside notices: same grants, same payments, same limits, same reports to the door, same way of stopping things.
4. Each switch goes back with one command, and loses no hour, pull, refund or post.

## Not goals

- Signing. The three wallet key programs and the collector are stage 6.
- New features, other limits, another judge or another tone. A fault found on the way is fixed in TypeScript first, or left and listed.
- The door's API **[4b-3]**. If a service needs something else from it, that is a change to the door, and not part of this.

## What would make this a failure even if it ships

- An hour, a pull or a refund is sent twice.
- A grantee's or a person's home closes because of a switch.
- `stop`, `stop-all` or Telegram's `/pause` does not stop.
- The X account says something that today's checks would have refused.
- An old set of records is put back over a newer one.

## Approaches

**Where the wallet keys stay until stage 6**

1. **One small key program for each wallet. Recommended.** `charter-fund keys` and `charter-allow keys`, in the form of the door's in 4b. A
   fault in one reaches one pot. Cost: two more small programs until stage 6, and the splitting is work in TypeScript first.
2. One key program for the door, the fund and the allowance service. Fewer programs, but all three wallets sit in one process, and a restart
   for one stops the others.
3. The fund and the allowance service wait whole for stage 6. Least work now, but then stage 5 moves nothing that pays, and stage 6 gets
   both jobs at once.

**What order**

1. **Fund, allowance service, commands, X account, resident. Recommended.** It is the main design's order (bots last, nothing depends on
   them), and the fund is the smaller and simpler of the two that pay: it pays from its own pot, and refunds nobody.
2. Bots first, as harmless practice. But they share little with the payers: they need text rules and four outside services, not payments.

**How the new programs reach the outside.** Rattle has no TLS. As in 4b, a Caddy that only calls out makes the HTTPS connection, with a
fixed list of sites **[4b-2]**. The other way, a call-out inside the key programs, would let strangers' text into the programs with the
keys.

## The programs after stage 5

| Program | Language | Holds | Opens which keys |
|---|---|---|---|
| `charter-fund` in `rattle/fund/` | Rattle | Pitches, the judge, which grant is due, reports to the door, `stop` and `status` | The door's token, the Gemini key |
| `charter-fund keys` | TypeScript, until stage 6 | The book of every hour paid for each grant | The fund's wallet key |
| `charter-allow` in `rattle/allow/` | Rattle | Which allowance is due, reports to the door, `stop`, `resolve-refund`, `status` | The door's token |
| `charter-allow keys` | TypeScript, until stage 6 | Each person's credit, and every pull, payment, revocation and refund | The allowance wallet key |
| `charter-social` in `rattle/social/` | Rattle | All of today's | X, Gemini, Telegram |
| `charter-resident` in `rattle/resident/` | Rattle | All of today's | Moltbook, Gemini, Telegram |
| `charter-door <command>` | Rattle | The commands, in the door's own binary **[4b-7]** | None |
| Fit | TypeScript, see below | | |

Each Rattle program gets its own container, binary in `rattle/bin` with its line in `built.json`, and settings under today's names. Binaries
are built and checked on the Rattle server only.

### What both key programs do

They follow the door's key program: a Unix socket that only their own service can open, no public address, and named questions, never "sign
these bytes" **[4b-1]**. Four rules hold for both:

- **They pay one address.** The door's address for payments stands in their own settings, not in a question. So does the most that one hour
  may cost.
- **Their own book decides, not the question.** A line is in the book, and on disk, before a signature leaves the program.
- **An hour and its money are booked apart,** when the door's answer is not a plain yes. See below.
- **They read `stops.json` and `resolutions.json` themselves,** so a stop holds, and only Drew's own command can release a held refund, even
  if the Rattle program is wrong.

**When a payment counts.** An authorization that the wallet signed for the door is good for 5 minutes, and Base shows afterwards whether it
was used.

| The door | The hour | The money |
|---|---|---|
| Answers 200 | Paid | Spent |
| Says that nothing was taken (`busy`, `duplicate`, `out_of_order`) | Not paid by us. The next read of the host's count goes on from there, at once, as today | Counts against every limit until Base shows it unused after its time limit |
| Gives another error, or no answer **[4b-4]** | The host's count decides, after today's waits | The same |

So waiting for Base never holds up a home, and no limit is ever counted too low meanwhile. Two cases follow from it:

- The host counted the hour and Base shows the payment unused: the hour counts, and nothing was spent.
- An allowance's end waits until no amount is open, which is minutes. If Base can't be read, today's rule holds: the amount is booked as
  spent and the end goes on.

They also make the x402 payment header with the library that makes it today, so no Rattle code has to build one before stage 6 **[4b-5]**.

| Asked of `charter-fund keys` | Does |
|---|---|
| Pay the opening, or hour `n`, of this grant: offer, lease, price, and the door's 402 | Checks stops, 720 hours, the price limit and the grant's day cap (`charter-core` kind 5). For a new grant, also whether the pot covers every open grant's remaining hours (kind 6), with the balance it reads on Base itself. Then gives the header. "No, by `charter-core`" is an answer of its own, since a home that closes for it does not use up the grant's one re-opening |
| The door answered this | Books it |
| This grant is over | Closes it in the book for good. It can never be paid again, and stops counting toward what the pot must cover |
| What has this grant cost; what is open | Reads its book |

| Asked of `charter-allow keys` | Does |
|---|---|
| Take on this allowance: the signed permission, the home, the approved price | Keeps what it first saw. A later question can't change it. The price and the home are the door's word, as today. It pays nothing for an allowance it was not given |
| Pull for this allowance | Reads on Base what the permission has left, then `charter-core` kind 7, then sends it. At most 24 hours' worth, as today |
| Pay the opening, or hour `n`, for this allowance: lease, price, and the door's 402 | Refuses more than the approved price, or more than the credit in its book |
| End this allowance | In this order: waits for an open pull or payment, revokes unless the permission is already revoked or expired, reads Base once more for a pull that landed late and books it, refunds exactly the credit (kind 12). A refund with no answer is held and never sent again by itself, as today |
| Credit, state on Base, what is open | Reads |

**Two repairs by command.** `resolve-refund <id> sent|unsent|abandon` stays as it is. Today a pull that was lost across the end of a period
or of the permission is repaired by editing `state.json` by hand (`docs/ops.md`). The credit is no longer in that file, so a second command
takes its place: `resolve-pull <id> landed|lost`. Both write `resolutions.json`, which the key program applies and then empties.

**More of the allowance service than of the fund stays TypeScript until stage 6.** Credit limits both the hours and the refund, so the book
of it has to be beside the key. What moves to Rattle is the part that talks to the door and decides when. The public text has to say this
plainly.

**What the limits don't cover.** The Rattle program names the grant and says which offer it chose. If it were wrong about everything, the
fund could still pay the door for homes that no judge approved, up to what the pot covers. The door's address is the only place the money
could go.

### Records

One writer for each file, as in 4b. Today each service keeps schedule and money together in one `state.json`.

| File | Writer after this stage |
|---|---|
| `state.json` (what is due, retries, texts for the door) | The Rattle program |
| `fund-book.jsonl`, `allow-book.jsonl` (new: hours, amounts, transactions) | The key program |
| `core-state.json`, `core-differs.json` | The key program, since it asks `charter-core` |
| `stops.json` | The commands |
| `resolutions.json` | The commands add to it, the key program takes out what it applied, as today |
| `health.json`, `public.json` | The Rattle program, same names and fields, since the ops checks read them |

- The split happens in TypeScript first, with the TypeScript service running on the new key program. Only then is the service replaced.
- The key program makes its first book from `state.json`, and starts only if hours, spend and credit add up to the same. Old records of an
  open payment don't hold enough to look it up on Base, so switches A and C wait until none is open. An allowance's permission, home and
  price are not in that file: the service gives them in its first round.
- **The way back from A or C** is `export`, run with both programs stopped: it writes the money fields from the book into `state.json` and
  leaves the rest of the file alone. From B or D the way back is only the TypeScript service, on the same key program. `export` could follow
  after that.
- Every service and every key program takes the lock that the door has since stage 4a, on a file in its own data folder, so that the
  TypeScript and the Rattle version never both run. The allowance service's `loop.lock` stays beside it for as long as an older version
  could come back.
- The new files go into `charter-backup-stream.sh` in the same change.

### The fund in Rattle

- One round a minute, in today's order: read the stops, reports that did not get through, one pitch, act on the stops, live grants, waiting
  grants, finished homes, the report on the pot. The door closes the intake if that report is more than 10 minutes old, so a slow judge must
  not hold it up. The judge gets a thread of its own.
- The judge is asked as today: same model, prompt, answer form, 120 seconds, three counted tries. The prompt text is one file that both
  versions read.
- Everything chosen today is kept: which host fits a grant, at most two grant homes on a host, one re-opening, and a retry only at the offer
  first tried.
- **A lost opening** is tried again only at that offer. If the host then says that a home with these keys runs already, the grant is held
  for Drew, as today: Base can show that it was paid, but not which lease it bought.
- **Whose hour was it?** The Rattle program compares the host's count with the hours in the book. It keeps today's marks for hours that a
  grantee paid, hours that the door paid without us, and a grantee who already had a home.
- Today's removal of copied text compares in lower case for all of Unicode. Rattle's library lacks that, so the table for it is made from
  the Unicode file and compared with JavaScript for every character.

### The allowance service in Rattle

- One round a minute: ask the door for its allowances, stop if the address that people approve is not the key program's, then settle, end,
  start or tend each one.
- It re-opens a home only at the home's own offer, and posts the price notice when the offer asks more than was approved.
- All of today's waiting times are kept. They stand as settings of the program, in one place, with the TypeScript names beside them.

### The door's commands

- Same names, words, output and exit codes as today, so `docs/ops.md` hardly changes.
- They write the files that they write today, and the running door reads them again **[4b-6]**.
- The TypeScript commands stay in the TypeScript door's image, as part of its way back **[4b-7]**.
- `bounties check` reads a stranger's page. It uses the door's own way out for strangers' addresses, with the same refusals **[4b-2]**.
  Paying a bounty stays Drew's.

### The X account and the resident

They share most of their code today, and will share a crate, `rattle/bots`: Gemini, Telegram, the text rules, the reservation of a post, the
day's counts.

- **The way to stop comes first.** The Telegram part is built and tested before anything can post. If Telegram has not answered for 15
  minutes, nothing is posted, as today.
- **A post is written down before it is sent.** One with no answer is never sent again by itself.
- **The text rules** are patterns in JavaScript today. Rattle has no such engine, so each rule becomes a small function with its own tests.
  Both versions must give the same yes or no on all of today's test texts, on every text already posted, and on 100,000 made-up ones.
- **The second model's check** of each claim against the facts stays as it is.
- **Money spent on X** is kept as a decimal number today. The Rattle program counts in millionths of a dollar and writes the same decimal
  back.
- X wants requests signed with HMAC-SHA1. Rattle has SHA-1 in the door and HMAC for SHA-256 in `rattle/base`, so this is a small addition.
- Telegram's token is part of the address. The way out logs no addresses, and a test has to show it for this one.
- The X account runs from the TypeScript door's image today. It gets an image of its own in step 0, so that what 4b does to that image can't
  touch it **[4b-7]**.
- The X account reads the door's files directly **[4b-6]**. It keeps read-only access, and no more files than today.

**The resident is less certain.** It lives in a rented home with 1 GiB of memory, where the only way out is a SOCKS proxy and no Caddy runs.
A Caddy in the home, going out through that proxy, is the plan. Nobody has tried it. So its first task is one hour's trial in a scratch
home. If it fails, the resident stays TypeScript, is listed as such, and Drew decides again. Moving it to our server is not the answer: the
point of it is that it lives in a Charter home.

### The fit measurement

It has to start `ssh`, `ssh-keygen` and `charter-x402`, and Rattle can't start a program. Writing SSH anew in Rattle would be larger than
the whole stage, and a Rattle front with a TypeScript worker behind it would still be TypeScript. **Recommended: leave it as it is,** and
say so on the public list, as software that runs in a rented home and not on Charter's servers. See question 3.

## What is reused

| Needed | Exists in |
|---|---|
| JSON, HTTP server and client, files that survive a crash, hashes, signed messages | `rattle/base` |
| Dates, SHA-1, the request log | `rattle/door/src/dates.rt`, `sha1.rt`, `reqlog.rt`. Moved to `rattle/base` when a second program needs them |
| Reads on Base | `rattle/host/src/channels.rt`, moved to `rattle/base` |
| Settings, alerts, health | The forms of `rattle/host/src/config.rt` |
| The way out | `deploy/egress/Caddyfile` **[4b-2]** |
| Money rules | `charter-core` kinds 5, 6, 7 and 12, unchanged |
| The switch and going back by itself | `deploy/host/switch-host.sh`, `deploy/door/switch-door.sh` **[4b-8]** |

**New in Rattle:** clients for Gemini, Telegram, X and Moltbook, lower case for all of Unicode, the text rules, and the paying side of a
request to the door: read the 402, hand it to the key program, send the header.

**New sites for the way out:** the door, Gemini, X, Telegram, Moltbook, and Base's RPC, each on a loopback port of its own. Limits on time
differ: 120 seconds for the judge, 45 for Telegram's long wait. An answer that Caddy made itself is no answer from the site **[4b-2]**.

## What Rattle proves

| Rule | Where | What it does not say |
|---|---|---|
| Money rules 5, 6, 7 and 12 | `charter-core`, as today | "For the numbers the program is sent", as today |
| The fund never asks for an hour past 720, or while another of the same grant is open | `rattle/fund` | That the key program books right. That is TypeScript until stage 6 |
| The allowance service never asks for more than the approved price | `rattle/allow` | That the price on record is what the person saw |
| A bot sends nothing while paused, with Telegram silent for 15 minutes, or past the day's counts and money | `rattle/bots` | Anything about what the text says |
| A post is sent only if it is written down first, and once | `rattle/bots` | What X does with it |

On public pages these say "Rattle checked this rule", with the third column beside it.

## Tests

- **Side by side:** both versions of a service run against the same false door, Base, Gemini, X, Telegram and Moltbook, driven from a script
  and a set clock. Requests, files and health must match or be listed. Today's tests are the first scripts.
- **Ends:** a grant or allowance that ends, is stopped, or is held at each step, with money open and without.
- **Lost answers:** at every payment, pull, revocation and refund, the answer is lost before and after it took effect, and comes late.
- **Killed programs:** the service, its key program, or both, at each step, then started as either version. No hour, pull, refund or post
  happens twice.
- **A door that lies:** a higher price, another address, a wrong count of hours, a wrong home, an allowance that changed.
- **Strangers' text:** pitches, mentions and posts with odd Unicode, 1 MB of it, and orders to the model.
- **Old records:** a copy of the live ones, on the server, read by the new version, written back, and read by the old one. No record leaves
  the server or enters the repo.
- **Memory and time:** a day's rounds in an hour, with stage 3's memory test.
- **A rehearsal with real money,** on the Rattle server, with new wallets and the scratch door and host of 4b **[4b-8]**: one grant and one
  allowance, each opened, paid for some hours, stopped, and the allowance refunded. At most 2 USDC and a little ETH, and Drew's yes.

The bots are not tested on the public: X and Moltbook stand-ins only, until the switch.

## Order

Each step ends in something that can be merged. Each switch waits for its checks and Drew's yes, not for days.

| Step | What | Live change | Back |
|---|---|---|---|
| 0 | Read what 4b became, and go through the table below. The locks, an own image for the X account, and the shared parts moved to `rattle/base` | TypeScript updates | Old image |
| 1 | `charter-fund keys`, with the TypeScript fund on it | **Switch A** | `export`, old image |
| 2 | The fund in Rattle | **Switch B** | One command |
| 3 | `charter-allow keys`, with the TypeScript service on it | **Switch C** | `export`, old image |
| 4 | The allowance service in Rattle | **Switch D** | One command |
| 5 | The door's commands | **Switch E**, with a door update | The TypeScript commands, still there |
| 6 | `rattle/bots` and the X account | **Switch F** | One command |
| 7 | The trial in a home, then the resident | **Switch G** | One command |
| 8 | The public list and texts | Website | Old text |

Steps 5 to 7 need nothing from 1 to 4, so if a step of the payers gets stuck, they can go ahead. The rehearsal comes before B and again
before D.

**While a service is being rewritten, its TypeScript changes only for faults that cost money or safety,** as for the door. The others are
free to change until their step begins.

## Switching

One script for all, `deploy/ops/switch-service.sh <service> rattle|ts` **[4b-8]**:

1. It checks the new version with a copy of the live records and no network.
2. It waits for the end of a round with nothing open that settles by itself, and stops the service. A refund, pull or opening that is held
   for Drew does not stop a switch: it is carried over, and must read the same afterwards. The key program keeps running for B and D.
3. It backs up the records, and starts the new version.
4. It checks the service's own signs, below, and goes back by itself if one fails.
5. **Going back never restores the backup.** The old version reads the records as they are now. The backup is only for a person to use.

The next hour is paid about 30 minutes before the last one ends, and a switch should take a minute or two, so no home closes for it. If a
switch has no quiet moment within 10 minutes, it stops and changes nothing.

| Switch | Checked at once | Then watched, before the next step |
|---|---|---|
| A, B | `health.json` is new, the door shows the pot as open with the same number of grants left, hours and spend of each grant are the same, `stop` works on a grant that does not exist | The next paid hour of every running grant, on the door, on the host and on Base. One pitch judged |
| C, D | `health.json` is new, the door sees the same address, every allowance has the same credit and state | A paid hour of every running allowance, and one pull and one refund on Base. If no real one is due, Drew's own test allowance |
| E | Each command that only reads gives the same output from both | The next real use |
| F, G | `/status` answers, `/pause` and `/resume` work, the day's counts are the same | The next post, reply and refused text, read by a person |

**Alerts** from each switch on: the service or its key program not running, a book that does not add up, a payment open for longer than its
limit, a lock removed, no answer from `charter-core` or from the way out. One test alert each has to reach Telegram.

## Where this leans on 4b

Step 0 goes through this table. Nothing here is built on a guess about it.

| Mark | Taken as given | If it turns out otherwise |
|---|---|---|
| 4b-1 | A key program on a Unix socket, asked for named things, and the form of its messages | Take 4b's form, whatever it is. The questions above stay |
| 4b-2 | A Caddy that only calls out, that marks its own errors, and a safe way to strangers' addresses | If the door goes out in another way, the services use that. If there is none for strangers, `bounties check` stays TypeScript |
| 4b-3 | `/v1/fund/*`, `/v1/biller/*`, offers, rent and ticks answer as today | Switch 2 has the TypeScript fund and allowance service as test clients, so a difference shows there first |
| 4b-4 | How the door tells a payer that a payment is undecided (`retry_later` today) | The key programs decide from Base in any case. Only the waiting changes |
| 4b-5 | Payments by `exact` keep the same header | The header comes from the library, so a change needs a new version of it, not new Rattle |
| 4b-6 | The door's files keep their names and forms, and changed ones are read again | The X account and the commands follow the new forms. Both versions of the X account must read them |
| 4b-7 | The Rattle door's binary can take a command, 4b wrote none of them, and the TypeScript door's image stays on the server | If 4b wrote some, step 5 shrinks. If it can't, the commands become a small program of their own |
| 4b-8 | `switch-door.sh` works as designed, and the rehearsal's scratch door and host can be used again | Copy what the script became. Build the scratch pair anew |
| 4b-9 | Room for two more small containers, the two key programs, beside those of 4b. The door's server has 2 processors and 3.7 GiB | Step 0 measures it. If short, one service's two programs share a container, or the server grows, which costs money and needs Drew's yes |

**If the door goes back to TypeScript after switch 2,** the payers, the X account and the resident still work: they use the door's public
address or its files, and those are the same for both. Only the commands need the Rattle door. So stage 5 need not stop for it.

## Done when

- The fund, the allowance service, the X account and the resident run as Rattle programs, their TypeScript versions do not run, and the
  commands are Rattle.
- Every running grant and allowance has had an hour paid through the new programs, and one pull and one refund have settled on Base.
- One pitch was judged, one post and one reply were made, and `stop` and `/pause` were used once each, live.
- The public list and texts name what is still TypeScript: the three key programs, the collector on the hosts, and the fit measurement, if
  it stays. Nothing says "built on Rattle", "all" or "100%". Drew sees the text first.

The TypeScript versions stay in the repo and on the server as the way back until Drew says otherwise. Stage 6 then has the three key
programs with their books, and the collector.

## Risks

- **Splitting the allowance book.** It has the most states of any record here: a pull, a payment, an opening and a refund can each be open.
  That is why it comes after the fund, and why the split is live in TypeScript before any of it is Rattle.
- **More programs until stage 6.** Each service becomes two. The alerts cover each one, and the scripts treat a pair as one.
- **Text rules that differ slightly.** A rule that is stricter costs a post, a looser one costs trust. Where the versions differ, the
  stricter answer is taken and listed.
- **Outside services change.** X, Gemini, Telegram and Moltbook can change without notice. Each client is small and refuses what it does not
  know.
- **The resident's way out** is untried. See above.

## Left to the builder

- How crates are split, thread use within the rules on locks, exact limits by measuring, and the form of the two books.
- Whether the two programs of a service share a container.
- The order of work inside a step.

## Questions for Drew

1. **One key program for each wallet until stage 6?** Recommended: yes. The other ways are one for all wallets, or leaving both services
   whole until stage 6.
2. **Fund, allowance service, commands, X account, resident, in that order?** Recommended: yes. The other way is the bots first.
3. **The fit measurement can't move whole. Leave it TypeScript and list it openly, or stop selling it?** Recommended: leave it. This also
   settles a wording: a rented home, even ours, then doesn't count as one of Charter's servers in the finish line. The resident moves in any
   case, if its trial works.
4. **May the Rattle programs open the keys that are not a wallet's** (Gemini, X, Telegram, Moltbook, the tokens for the door)? Recommended:
   yes. Only wallet keys wait for stage 6.
5. **Freeze each service's TypeScript, but for money and safety, while its Rattle version is built?** Recommended: yes, one service at a
   time.
6. **A rehearsal with new wallets, at most 2 USDC and a little ETH?** Recommended: yes in principle. It gets its own yes on the day.
