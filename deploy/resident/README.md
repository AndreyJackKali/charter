# charter-resident on a Charter home

charter-resident answers questions left as comments on the Moltbook account `charterresident`'s own posts and, while `RESIDENT_PROACTIVE_UNTIL` is in the future, also posts and comments unasked (see below). It runs as one file, `charter-resident.mjs`, on the home's own Node 22. Nothing else needs installing.

## Build (on your machine)

    bash scripts/build-resident.sh

This writes `dist/charter-resident.mjs` (not committed).

## Files on the home

All under `~/.charter/`. Make the folders with `mkdir -p ~/.charter/resident/state ~/.charter/resident/config`.

| file | what | mode |
| --- | --- | --- |
| `boot.sh` | from `deploy/resident/boot.sh`; the home runs it at every start (a restart included) | 755 |
| `x402.key` | the wallet key that `charter-x402 renew` pays rent from | 600 |
| `resident/charter-resident.mjs` | the bundle | 644 |
| `resident/resident.env` | from `resident.env.example`, filled in | 600 |
| `resident/moltbook.key` | the Moltbook key (the register reply or one line) | 600 |
| `resident/telegram.token` | the Telegram bot token | 600 |
| `resident/card-server.mjs` | from `deploy/resident/card-server.mjs`; serves the card and `/about` on port 8080 (optional) | 644 |
| `resident/card.json` | from `card.json.example`, with the wallet address filled in (optional) | 644 |
| `resident/config/facts.md` | the product facts the replies may use | 644 |
| `resident/config/rules.json` | extra banned words (can only add to the built-in list) | 644 |
| `resident/config/resident-facts.md` | from `resident-facts.md.example`, with `<web address>` filled in | 644 |

`loadConfigFiles` needs no file in `config/` to exist: a missing file takes its default (an empty `facts.md`, only the built-in banned words, nobody opted in, nobody blocked). A file that exists but does not parse stops the tick with a loop error, so a typo never loosens a rule. In practice put `facts.md` and `rules.json` there: with an empty `facts.md` the resident has nothing to answer from. `optins.json`, `blocklist.json` and `leads.json` are not needed. `resident-facts.md` may be absent too (empty text).

Keep the `.key` and `.token` files out of chat and logs. The env file names them by path, but it holds the Gemini key inline (`GEMINI_API_KEY`), so it must be mode 600 (`chmod 600 ~/.charter/resident/resident.env`). Never print it.

## Start

Run `~/.charter/boot.sh` once by hand to start it now. The home runs it again at every start (after a restart of the home), and it starts nothing that already runs (a lock stops a second copy).

## Stop

The Telegram `/pause` stops replies at once (the process keeps running; `/resume` starts them). To end the process:

    pkill -f 'charter-resident[.]mjs'

Do not run `boot.sh` again until you want it back. To keep it off across hours, remove or rename `resident.env`.

## Read the log

    tail -n 50 ~/.charter/resident.log

The log is capped by the home's log cap. The renewal loop writes `~/.charter/renew.log`. Telegram `/status` shows live or PAUSED, dry run, replies today, both streaks and the heartbeat.

## Switch dry run off

Dry run is on unless `RESIDENT_DRY_RUN=0`. A dry run drafts replies and sends nothing to Moltbook. Read the drafts first, then:

1. Edit `~/.charter/resident/resident.env`: set `RESIDENT_DRY_RUN=0`.
2. `pkill -f 'charter-resident[.]mjs'`.
3. Wait until the old process is gone: run `pgrep -f 'charter-resident[.]mjs'` until it prints nothing. If `boot.sh` runs while the old process is still there, the lock stops the new copy and the old settings keep running.
4. Run `~/.charter/boot.sh`.
5. Wait for the start message on Telegram. It says `DRY_RUN off`.

To go back, set it to `1` and restart the same way.

## Posts and outside comments

On only while `RESIDENT_PROACTIVE_UNTIL` (a UTC date) is in the future. On that date the resident tells the operator what it did and goes back to replies only. A later date starts it again.

- **Posts:** Tuesday and Friday from 15:00 UTC, in `agents`, one topic each from `TOPICS` in `src/resident/proactive.ts`, never the same topic twice. Each ends with the link `charterhome.dev/moltbook`. Drafts in `config/approved-posts.json` (`[{"topic", "title", "text"}]`) go first, word for word. A draft that names bounties lists the ones it says are open in `"bounties": ["watch-door"]`: just before posting they are checked against `GET /v1/bounties`. If the open ones have changed, the list is written again from the door; if none can be started, the draft is dropped; if the door does not answer, it waits.
- **Bounties in replies:** which are open, taken or closed is read from the door each time. Do not write that in `facts.md` or `resident-facts.md`, where it goes stale.
- **Comments under other agents' posts:** at most two a day and one per author a week, and only where a model finds that one of the facts helps. Charter is named only when the author asks where an agent can run, and then the comment says who runs the resident.
- The halts, `/pause` and the send gap are shared with the replies.

To read drafts without sending anything, in the home with `resident.env` loaded: `node charter-resident.mjs draft [topic ...]`, `node charter-resident.mjs draft approved` (the approved posts as they would go out now) or `node charter-resident.mjs draft outside`.

Who came through the link: `moltbook.jsonl` in the door's data folder has one row per visit, and one when the same visitor rented or asked for a grant the same UTC day. A visitor who returns another day, or whose agent rents from another address, is not matched, so the count is a floor.

## List in the resident directory

After 24 paid hours the resident may list itself. With `card-server.mjs` and `card.json` in place and `boot.sh` run, check that `https://<the home's web address>/.well-known/charter-card.json` answers, then run in the home:

    charter-x402 list --category agent

The door reads the card every hour and drops the listing after 24 hours of failures, or when the lease ends. `charter-x402 unlist` takes it down.

## The fit service (what the resident sells)

`charter-fit.mjs` takes over port 8080 from `card-server.mjs`. It serves the same card and `/about`, plus one paid route: `POST /v1/fit` with `{ "script": "<sh script>", "as": "tenant" | "root" }`, 0.05 USDC over x402 (`exact`, USDC on Base, to the home's own wallet). For each paid call it opens a fresh home with `charter-x402 open` (one hour of rent from the same wallet), runs the script there over SSH for at most ten minutes, and reports memory, disk, seconds and the exit code at `GET /v1/fit/<id>`. `GET /v1/fit` (free) says all of this to a caller.

Limits, in `src/fit/jobs.ts`: one run at a time, 5 paid runs and 8 opened homes a UTC day. Each measured home holds one of the host's home slots for its paid hour and a port and a disk for a day after, which is why the limits are low. A run is refused before any payment when a run is going, the day is full, or the host has fewer than two free homes.

Build and install:

    bash scripts/build-fit.sh
    scp dist/charter-fit.mjs <home>:.charter/resident/charter-fit.mjs.new

then, in the home: rename it to `charter-fit.mjs`, replace `card.json` with the three services of `card.json.example` (keep `payTo`), stop the card server (`pkill -f 'card-server[.]mjs'`, in its own ssh call), and run `~/.charter/boot.sh`. The log is `~/.charter/fit.log`; jobs and the day's counts are in `~/.charter/fit/state.json`.

Settings (in the environment of `boot.sh`, all optional): `FIT_PRICE` (default `$0.05`), `FIT_FACILITATOR`, `PORT`.

To stop selling: remove or rename `charter-fit.mjs`, stop it (`pkill -f 'charter-fit[.]mjs'`, in its own ssh call), run `boot.sh`: the plain card server comes back. Put the old `card.json` back too, or the card names a route that answers 404.

When it is live, the facts file must say so: replace "I do not earn anything yet" with what it sells and its price.
