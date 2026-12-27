# Operating Charter

What watches the door, what backs it up, and what to do when something fires. Scripts live in
`deploy/ops/`. Amounts are micro-USDC (`1000` is 0.001 USDC). Installed 2026-10-27.

Since the open-hosts change (2026-11-23) nothing in Charter's path is TOON: renters pay the door over x402
on Base, and the door pays each host over its own x402 `batch-settlement` channel on Base. Hosts register
themselves and are run by independent operators. Sections marked "TOON era" describe the setup before that
change (the toon2 host, the door's Solana channel, the payer service) and stay as history.

## What runs where

| what | where | schedule | alerts |
| --- | --- | --- | --- |
| door canary + daily spend + host channel + grant fund + homes' outside SSH (`charter-ops-check.sh`) | the Hetzner box, `charter-ops.timer` | every 5 min | Telegram DM to Drew from the Edison bot, once down, once back |
| charter-core, in charge: not answering (key `core`), something held back (key `core-held`); in shadow: a difference, or no answers (key `core-shadow`) (`charter-core-check.sh`) | the Hetzner box, `charter-core-watch.service` | every 15 s | Telegram DM to Drew, once down, once back, for each key on its own |
| door data backup (`charter-backup-pull.sh`) | the Air, launchd `com.drew.charter-backup` | nightly 03:40 Air local | none yet: `~/charter-backups/pull.log` records each run |
| the first host (`charter-host`) | hel1 since the open-hosts cut-over, registered like any host (the `toon2` VM on the Air before) | always on | the canary sees its offer vanish |
| the grant fund (`charter-fund`, container) | the Hetzner box, beside `charter-door` | loop, one cycle every 60 s | `charter-fund-check.sh`, in the 5 minute check |
| outside usage (`charter-usage-check.sh`) | the Hetzner box, in `charter-ops.timer` | every 5 min | Telegram DM to Drew, one per event |
| Charter's X account (`charter-social`, container) | the Hetzner box, beside `charter-door` | loops every 5 and 10 min, Telegram bot always on | its own Telegram bot to Drew: every post, reply, drop and loop error |
| the Rattle host and its collector (`charter-host-watch.sh`, "The watch on the Rattle host") | each server that was switched to it, `charter-host-watch.service` of the user `charter` | every 15 s | Telegram DM to Drew, once down, once back, for each key on its own |
| the website in Rattle (`charter-pages`, container), and `charter-pages-check.sh` ("The pages in Rattle") | the Hetzner box, beside `charter-door` | always on; the check every 5 min, in `charter-ops.timer` | Telegram DM to Drew, once down, once back, for the keys `pages`, `pages-restart` and `pages-differs` each on its own |
| home watch (`charter-home-watch.sh`) | the `toon2` VM, user timer `charter-home-watch.timer` | every 5 min | Telegram DM to Drew: a late tick, a lapse, a recovery |

**One door for one data folder.** The image starts the door under `flock` on `/data/door.lock` and then on
`/data/keys.lock`, both held for as long as the door runs. A second door started the same way on the same data
folder ends at once with 75, and so does a door beside a key program ("The key program"). Only a door
started by the image's own command takes the lock: a run that names `node dist/door/main.js` itself (as the
`docker compose run` commands below do) takes none, and with a missing or unknown subcommand it starts a door.

**Deploys, and going back.** A deploy is best done when no tick is under way. Going back to an image from before
`keys.lock` is safe for the files: it ignores the new ones and takes `door.lock` only. For the same reason, never start
such an image beside a key program. After going forward again `booked.json` may be behind. That touches the books only,
not what is signed.

**The key program.** `charter-door keys` holds the door's keys and the books that limit them, for a door that holds
no key. It is not in use yet: the running door has its keys itself. It starts as

`flock --verbose --no-fork --nonblock --conflict-exit-code 75 /data/keys.lock node dist/door/main.js keys`

so a second one, or one beside the door of today, ends with 75. It answers on a Unix socket (`CHARTER_KEYS_SOCKET`),
calls no host and has no port. It reads the door's `hosts.json`, `door-ledger.json` and `referrals.json` and never writes
them. It writes `host-channels/`, `capital.json`, `referral-payouts.jsonl`, the records of its own charter-core, and
`key-events.jsonl`: one numbered line for each thing that the door has to book. The number of the last one that was
booked is in `key-events.at`. `key-answers.json` has how each tick ended that had a cost or a result: asked again, it
says the same. An answer goes when the ledger shows a later tick of its lease, or after 7 days when the lease no longer
waits for that tick. Asked to stop, it takes nothing new and lets what it took end: the ticks under way, up to 75 s, then
payout runs and a sweep, each as long as its receipt takes. Give the container a stop timeout to match.

Going back to the door of today: stop the key program, then start the door. It books what is left over in
`key-events.jsonl` before anything else, each line once, and logs how many there were. A log with a gap or a line that
does not read stops either program at its start: look at the file before anything is moved away.

Box side: `/usr/local/bin/charter-*.sh`, config `/etc/charter-ops/env` (template `deploy/ops/env.example`),
bot token `/etc/charter-ops/telegram.token` (root, 600, a copy of the Air's Hermes bot token), state and logs
in `/var/lib/charter-ops/` (`check.log` every run, `alerts.log` every send, `<key>.state` = ok or fail).
Install or update with `bash deploy/ops/install-box.sh` as root from a copy of `deploy/ops` on the box
(`rsync -a deploy/ops/ root@box:/root/charter-ops-src/` first).

Air side: `~/bin/charter-backup-pull.sh` (copy of `deploy/ops/charter-backup-pull.sh`), key
`~/.ssh/charter-backup`, tarballs in `~/charter-backups/`, plist `~/Library/LaunchAgents/com.drew.charter-backup.plist`
(copy of `deploy/ops/com.drew.charter-backup.plist`).

## Canary

`charter-canary.sh` fetches `GET /v1/door` and `GET /v1/offers` on the live door and fails when either is not
200, when the offers list is empty, or when the newest offer expires within 5 minutes (the host republishes
every 20 minutes with a 45 minute lifetime, so under 5 minutes left means it missed two publishes). Run it by
hand anywhere: `deploy/ops/charter-canary.sh` prints one line and exits 0 or 1. To see the failure path point
it at a wrong path: `CHARTER_DOOR_URL=https://charter.167-233-221-236.sslip.io/nope deploy/ops/charter-canary.sh`.

Proven 2026-10-27 20:50Z with the installed copy: `CHARTER_DOOR_URL=…/nope charter-canary.sh --alert` on the box
sent "🔴 Charter door down / GET /v1/door answered 404 (…/nope)" to Drew's Telegram at 20:50:21Z, a second
run stayed silent, and the timer's own command sent "🟢 recovered: Charter door down / door ok: 1 offer(s),
newest expires in 26 min / was down 0 min" at 20:50:47Z. A variable set on the command line wins over
`/etc/charter-ops/env`, which is what makes that test possible.

Alerting is `charter-alert.sh`: one message when a condition goes from ok to fail, one when it comes back, a
reminder once a day while it stays down (`REALERT_MINUTES`), nothing else. Each condition has its own key
(`door`, `unpaid`, `hostchannel`) so they never mask each other. Channels come from `/etc/charter-ops/env`:
Telegram (`TELEGRAM_BOT_TOKEN_FILE` + `TELEGRAM_CHAT_ID`) and, if set, `NTFY_URL` like the box's other
alerts (refuel, node-record, slop). With no channel set the state still changes and the send is only logged.

When "Charter door down" arrives:

- `GET /v1/door answered 000` or a 5xx: the door container or Caddy. On the box `docker ps`, `docker logs
  --since 10m charter-door`. A crashloop with "could not reach the connector client edge" means the box's
  connector is down (see the Helius notes in memory: never restart the connectors while the Solana RPC 429s).
- `no machines listed`: no host is listed. `GET /v1/hosts` on the door says each host's state (`probing`,
  `listed`, `hidden`, `dropped`) and record. A host the door cannot fetch stays listed 10 minutes, then is
  hidden until it answers; a failed probe, or two failed leases in a row, hide it until a probe passes. On
  the host: `systemctl --user status charter-host` and `curl -sS <CHARTER_HOST_URL>/v1/offer`.
- `the only offer expires in N min`: same as above, caught a few minutes earlier: the door has not read a
  fresh offer from the host for a while. (TOON era: on 2026-10-28 this was the host's channel to the edge
  spent to its collateral, see "Host channel".)

## Who reaches the door

The door appends one JSON line per request to `/root/charter-door/data/requests.jsonl`: time, method, path, status,
milliseconds, user agent, the referrer's host, a code for the visitor, and whether a payment header came with it. It never records the client
IP, the query string or the body. Past 5 MiB the file rolls to `requests.jsonl.1`, one old file kept.
`CHARTER_REQUEST_LOG=off` in door.env turns it off, for the door only. Page views are written by `charter-pages`, where that runs: it knows the same setting, so put `CHARTER_REQUEST_LOG: 'off'`
under `environment:` in `deploy/pages/docker-compose.yml` too, there and in the repo, and `up -d`. The canary's own requests are in there too.

`charter-door pages`, the website in Rattle, keeps the same lines in a file of its own, `requests-pages.jsonl`, and `requests-pages.jsonl.1`, in
`/root/charter-pages/log`. Whoever answered a request has its line, so read both. Its container's own health check adds a `/robots.txt` with no user agent every 30 seconds, and
`charter-pages-check.sh` a `/rattle` to both logs every 5 minutes.

- **Lines of `requests-pages.jsonl` can be missing.** Under more load than the disk takes, or on a full disk, it drops lines rather than wait. It says how many in its own output:
  `charter-door pages: 12 lines of the request log were dropped`. If the folder can't be written, it drops every line, and says so in the same way. The lines that wait when the program is stopped, at most 500 and as
  many on their way to the disk, are lost without a word, so each deploy may lose some.
- **A visitor's code, `v`, can't be matched between the two logs.** Each program makes it with a secret of its own, which is another each day and after each start. So one visitor has one code in each, and to count
  the visitors of both together counts most of them twice.

On the box:

```bash
PAGES=/root/charter-pages/log
jq -r '.ua // "(none)"' /root/charter-door/data/requests.jsonl "$PAGES"/requests-pages.jsonl | sort | uniq -c | sort -rn | head -20
```

```bash
jq -r 'select(.paid or .p == "/v1/rent" or .p == "/openapi.json" or .p == "/llms.txt") | [.t,.m,.p,.s,.paid,.ua] | @tsv' /root/charter-door/data/requests.jsonl "$PAGES"/requests-pages.jsonl | sort | tail -40
```

## The pages in Rattle

The container `charter-pages` (compose `deploy/pages/docker-compose.yml`, image built from the repo root) serves the website with `charter-door pages` (`rattle/README.md`, "charter-door"). It is on
`relay_deploy_net` beside `charter-door` and publishes no port. It has 64 MiB, half a CPU, a read-only file system, and no key, no secret and none of the door's data. Its one folder is
`/root/charter-pages/log`. It needs an x86-64 machine with AVX2: `grep -c avx2 /proc/cpuinfo` is not 0.

**Who answers what** (`deploy/door/Caddy.snippet`). Caddy sends `GET` and `HEAD` of a page, and `GET`, `HEAD` and `OPTIONS` of `/v1/rattle-checks`, to `charter-pages`. The rest of `/v1`, `/mcp`,
`/openapi.json`, `/moltbook`, every other method, and a request with a body go to `charter-door` as before. **If `charter-pages` does not answer, Caddy asks `charter-door` for the page.** For 10 seconds
after that it asks `charter-door` at once. So what a visitor waits:

| `charter-pages` is | The visitor who finds out | The others, for 10 s |
|---|---|---|
| stopped, not there, or full (128 connections) | some milliseconds | nothing |
| frozen: takes the connection and says nothing | 2 seconds | nothing |
| not reachable: the connection is not taken | 1 second | nothing |
| killed in the middle of an answer | that answer is cut off; a reload gets the page | nothing |
| frozen in the middle of an answer | the rest does not come. Caddy has no limit for that, as before with the door; a reload gets the page | 2 seconds for the first who asks, then nothing |

While it stays frozen or not reachable, whoever comes first after each 10 seconds waits again. `src/rattle-door/caddy.test.ts` has these cases, but for the third and the last, with this snippet as it is.

**To install** (each step with the owner's yes). As root on the box. First the tree, with a copy of the old one made before: `cp -a /opt/charter /opt/charter.bak-<time>`, then the merged tree into `/opt/charter`, as in "Changing a price", step 3. Nothing that runs changes by that. The order matters: the door from this tree, `charter-pages` from the same tree, the comparison, and only then Caddy.

*1. Is the live door built from this tree?* If not, `charter-pages` would bring browser code that nobody has deployed yet, also the code that pays, and the comparison below can't say that nothing differs. No image says its commit, and `/opt/charter` has no
`.git`, so the commit of each deploy has to be written down. Whether it is this tree can be seen from the files, with an image that nothing runs from:

```sh
cd /opt/charter
docker build -q -f deploy/door/Dockerfile -t charter-door:this-tree .
SUMS='cd /app && find dist web/dist core/bin package.json node_modules/.package-lock.json -type f -exec sha256sum {} + | LC_ALL=C sort -k 2'
docker exec charter-door sh -c "$SUMS" > /root/door-live.sums
docker run --rm --network none charter-door:this-tree sh -c "$SUMS" | diff /root/door-live.sums - && echo 'the same tree'
docker rmi charter-door:this-tree
```

Without `the same tree`, deploy the door from this tree first: "The door alone", below, which keeps the image that runs now under a name. That is a step of its own: it needs its own yes, and a watch on the next payments before anything else is done. Then look again.

*2. The container:*

```sh
install -d -o 1000 -g 1000 -m 700 /root/charter-pages /root/charter-pages/log
cd /opt/charter
docker compose -f deploy/pages/docker-compose.yml build
docker compose -f deploy/pages/docker-compose.yml up -d
docker inspect -f '{{.State.Health.Status}}' charter-pages      # "healthy" within about 35 seconds
```

*3. Compare it with the door that is live.* The script is made on the Mac, and runs in the door's image, which has the website's files:

```sh
# On the Mac, in the repo. Then copy it to /root/compare-pages.mjs on the box.
npx esbuild scripts/compare-pages.ts --bundle --platform=node --format=esm --outfile=compare-pages.mjs
# On the box.
docker run --rm -i --network relay_deploy_net charter-door:local node --input-type=module - --other-file-times charter-pages:3702 charter-door:3701 < /root/compare-pages.mjs
```

It has to end with `0 answers differ`. **A difference is a stop**, not something to go past: find out why, and do not touch Caddy before. It writes about 1,500 lines to the door's request log. Then the check, which has to say `ok` three times:

```sh
bash /opt/charter/deploy/ops/install-box.sh && charter-pages-check.sh
```

To see the alert, which comes on the second look in a row:

```sh
docker stop charter-pages; charter-pages-check.sh --alert; charter-pages-check.sh --alert      # one message: down
docker start charter-pages; sleep 35; charter-pages-check.sh --alert                           # two: back, and started again
charter-pages-check.sh --alert                                                                 # one: that is over
```

*4. Caddy,* as below, with the looks after it.

**The door alone,** only while `charter-pages` is not installed. The tag goes on the image that runs, before the build takes `charter-door:local` for the new one. If a step fails, the ones after it are not done, and only `deployed` at the end is good:

```sh
cd /opt/charter
WAS=pre-$(date -u +%Y%m%d-%H%M%S); echo "$WAS"      # write it down, with the commit of the new tree
docker tag "$(docker inspect -f '{{.Image}}' charter-door)" "charter-door:$WAS" &&
  docker compose -f deploy/door/docker-compose.yml build charter-door &&
  docker compose -f deploy/door/docker-compose.yml up -d --wait charter-door && echo deployed
```

`No such image` at the tag, and nothing was built: somebody built `charter-door:local` before without starting it, and Docker on the box keeps no image without a name, also not one that runs. There is no image to go back to then. Build one from the tree of the last deploy (its `/opt/charter.bak-<time>`)
under a name of its own, `docker build -f deploy/door/Dockerfile -t "charter-door:$WAS" .` in that folder, and go on with the `build`. So who only builds gives the image that runs a name first.

**To update the website, and at each deploy of the door,** once `charter-pages` is installed. This is in place of the block above, not after it: both images are built from the same tree before either is started again:

```sh
cd /opt/charter
WAS=pre-$(date -u +%Y%m%d-%H%M%S); echo "$WAS"      # write it down, with the commit of the new tree
docker tag "$(docker inspect -f '{{.Image}}' charter-door)" "charter-door:$WAS" &&
  docker tag "$(docker inspect -f '{{.Image}}' charter-pages)" "charter-pages:$WAS" &&
  docker compose -f deploy/door/docker-compose.yml build charter-door &&
  docker compose -f deploy/pages/docker-compose.yml build &&
  docker compose -f deploy/door/docker-compose.yml up -d --wait charter-door &&
  docker compose -f deploy/pages/docker-compose.yml up -d && echo deployed
```

`--wait` is needed: while `charter-pages` is replaced, and for up to 10 seconds after, Caddy asks the door for the pages. A door that is still starting can't give them, and they would be 502.

**To go back to the images before,** the website alone, if the API did not change:

```sh
WAS=pre-...
docker tag "charter-pages:$WAS" charter-pages:local && docker compose -f /opt/charter/deploy/pages/docker-compose.yml up -d --no-build
```

`pages-differs` then alerts if a file of the two is not the same, and it is right: the website is older than the door until both are built again.

**When the door goes back to an older image, `docker stop charter-pages` first,** if it is installed, or new browser code asks an older API:

```sh
WAS=pre-...
docker stop charter-pages      # "No such container" is fine where it is not installed
docker tag "charter-door:$WAS" charter-door:local && docker compose -f /opt/charter/deploy/door/docker-compose.yml up -d --no-build --wait charter-door && echo back
```

The door then gives its own pages, and `pages` alerts. Start `charter-pages` again only from the image of the same deploy: tag it as above.

A door deployed alone leaves the old website in charge, and `pages-differs` says so within 10 minutes if a file of it changed. A door that is only started again, as for a setting, needs nothing here. Built one after the other, both have the files with the same times, so an ETag is the same from both.

**One program for one log folder.** At its start the program cuts off a last line that is not whole, which could be one that another is writing. `up` stops the old container before it starts the new one. Do not use `docker compose run` with this service.

**When an alert comes.** The message says whether the door answered just then. If it did, visitors get their pages from it, and nothing is urgent. `pages` and `pages-differs` come on the second look in a row, so after 5 to 10 minutes, and `pages-restart` at the first.

- `pages`: `docker ps -a --filter name=charter-pages`, `docker logs --tail 20 charter-pages`. It says why it does not start: a setting, a file, its folder. `Docker does not answer`: a call took over 10 seconds or failed; `docker ps` by hand, and `systemctl status docker`. `unhealthy` and running: its places were taken for over 90 seconds (many slow visitors), or it hangs.
  `docker restart charter-pages` ends both, and sends `pages-restart` once.
- `pages-restart`: it ended and Docker started it again. `dmesg | grep -i oom` says whether for its memory. It is over at the next look, 5 minutes later. If it comes again and again, take it out as below.
- `pages-differs`: it names up to three files. The two were not built from the same tree, or one of them was not started again: build and start both, as above. With `another answer to /rattle`, `CHARTER_RATTLE_PAGE` is not the same in `door.env` and in `deploy/pages/docker-compose.yml`.

**To go back.** The backup of the Caddyfile, with the commands below: the door answers everything, as before. Or, with no change to Caddy, `docker stop charter-pages`: the door answers for it, and `pages` alerts. To take it out for good, go back in Caddy first, with the backup from the first install of `charter-pages`: a later one still has it (`grep -c charter-pages:3702 <backup>` must say 0),
then `docker compose -f /opt/charter/deploy/pages/docker-compose.yml down` and `mv /root/charter-pages /root/charter-pages.old`. Without that folder the check says that it is not installed.

### Caddy on the box

Charter's part of `/opt/toon-relay/deploy/Caddyfile` is `deploy/door/Caddy.snippet`. Other sites are in the same file, and `deploy-caddy-1` has it as a read-only mount of that one file. So an invalid one takes every site down when Caddy is started again, and a new file in its
place (`mv`, `sed -i`) is not seen in the container. Make the change in a copy, and write it into the file only once Caddy has taken the copy for valid:

```sh
cd /opt/toon-relay/deploy
docker exec deploy-caddy-1 caddy version      # 2.8 or later, for `handle_errors` with codes
BEFORE=Caddyfile.bak-$(date -u +%Y%m%d-%H%M%S)-pages; echo "$BEFORE"      # write the name down
cp -p Caddyfile "$BEFORE" && cp -p Caddyfile Caddyfile.new
```

Now edit `Caddyfile.new`: the whole of `Caddy.snippet` goes in the place of Charter's old part, which ends with the `}` of the site `rent.charterhome.dev, ...` and starts

- at the first install of `charter-pages`: at the line `(charter_door) {`, with the comment above it;
- at an update after that: at the line `(charter_answers) {`, with the comments above it. `(charter_pages)` and `(charter_door)` come after it and go too. If one of them stays, it is there twice, and `validate` refuses the file.

Look at it. The first command shows `charter_answers`, `charter_pages`, `charter_door` and the two sites, each once; the second shows nothing outside Charter's part. The snippet defines nothing else that another site could see.

```sh
grep -nE '^\((charter_|charter\))|^(rent\.)?charterhome' Caddyfile.new
diff Caddyfile Caddyfile.new
```

Then load it.

**Load `Caddyfile.new`.** The same for a change and for going back. If a step fails, the ones after it are not done, and only `reloaded` at the end is good:

```sh
docker cp Caddyfile.new deploy-caddy-1:/tmp/Caddyfile &&
  docker exec deploy-caddy-1 caddy validate --config /tmp/Caddyfile &&
  cat Caddyfile.new > Caddyfile &&
  docker exec deploy-caddy-1 caddy reload --config /tmp/Caddyfile && echo reloaded
```

If `validate` says no, nothing has changed: correct `Caddyfile.new`. If it says `Valid configuration` and there is no `reloaded` at the end, the live file is the new one and Caddy still runs the old configuration, so its next start would take the new one: go back, as below.

Then see that the file, the one in the mount and the one that was loaded are the same. No output is good:

```sh
MOUNTED=$(docker inspect -f '{{range .Mounts}}{{if eq .Source "/opt/toon-relay/deploy/Caddyfile"}}{{.Destination}}{{end}}{{end}}' deploy-caddy-1); echo "$MOUNTED"
docker exec deploy-caddy-1 cat "$MOUNTED" | cmp - Caddyfile
docker exec deploy-caddy-1 cat /tmp/Caddyfile | cmp - Caddyfile
```

If only the mount differs, the file was once replaced and not written into. What runs is right all the same, as the reload took the copy in `/tmp`, and the next start of the container mounts the file that is there now.

**After the reload, see that Caddy uses `charter-pages`.** `charter-pages-check.sh` asks the container by its address, so it can't tell. A page asked for with a user agent of your own has its line in the log of the one that answered:

```sh
UA=after-reload-$(date +%s); curl -s -o /dev/null -w '%{http_code}\n' -A "$UA" https://charterhome.dev/agents; sleep 2
grep -c "$UA" /root/charter-pages/log/requests-pages.jsonl      # 1
grep -c "$UA" /root/charter-door/data/requests.jsonl            # 0
```

Then each of the four names, over each version of HTTP. Each line has to begin with 200. Run it in the repo, on another machine that reaches the box over UDP. HTTP/3 needs a `curl` that has it (`curl --version` says `HTTP3`; the one of macOS does not). There have to be 36 lines:

```sh
for name in $(grep -E '^[a-z0-9].*\{$' deploy/door/Caddy.snippet | tr -d ',{'); do for path in / /agents /allow; do for v in --http1.1 --http2 --http3-only; do
  curl -s -o /dev/null -m 20 -w "%{http_code} HTTP/%{http_version} %{size_download} $name$path\n" $v "https://$name$path"
done; done; done
```

Then the fallback, once. Both times 200, and the log grows again:

```sh
docker stop charter-pages; curl -s -o /dev/null -w '%{http_code}\n' https://charterhome.dev/; docker start charter-pages; sleep 12
wc -l < /root/charter-pages/log/requests-pages.jsonl; curl -s -o /dev/null -w '%{http_code}\n' https://charterhome.dev/; sleep 2; wc -l < /root/charter-pages/log/requests-pages.jsonl
```

After 10 minutes, and after an hour (`MINUTES=60`):

```sh
MINUTES=10
docker stats --no-stream charter-pages charter-door
jq -r --arg since "$(date -u -d "$MINUTES minutes ago" +%FT%TZ)" 'select(.t > $since and (.m == "GET" or .m == "HEAD") and (.p | test("^/(v1|mcp|openapi\\.json|moltbook)(/|$)") | not)) | .p' \
  /root/charter-door/data/requests.jsonl | sort | uniq -c | sort -rn | head
docker logs --since "${MINUTES}m" deploy-caddy-1 2>&1 | grep -c 'error handling handler error'
```

The middle one lists the pages that the door gave. `/rattle` once every 5 minutes is `charter-pages-check.sh`, and a few after the stop above are right. **Many are a silent fallback, and this is the only place that shows it:** when the door steps in, Caddy writes nothing to its log.
The last number is of visitors who got a page from neither, and has to be 0.

A reload can cut long connections of the other sites in the file, such as WebSockets. Their clients have to connect again, so choose the moment.

**Back**, with the name from above. A backup is a copy to load like any other, not one to write over the live file:

```sh
cd /opt/toon-relay/deploy
BEFORE=Caddyfile.bak-...-pages
rm -f Caddyfile.new
[ -s "$BEFORE" ] && cp -p "$BEFORE" Caddyfile.new && diff Caddyfile Caddyfile.new
```

With no output at all, the name is wrong or the two are the same. Only Charter's part may differ. If anything else does, another site was changed since, and the whole backup would undo that: `cp -p Caddyfile Caddyfile.new` instead, and put only Charter's part of `$BEFORE` in the place of the one in it.
Then "Load `Caddyfile.new`" and the three commands that compare, as above. A reload without the `docker cp` of that block loads the file that is still in `/tmp`, and says that it went well.

## Daily spend (headroom retired)

The headroom half of `charter-headroom.sh` is gone: it read the door's Solana channel (`channels.peers.json` / `channels.json`), which the open-hosts change retired — the door now pays hosts from Base channels it funds itself ("The door's wallet" below), and writes neither file. The daily spend half still holds.


`charter-headroom.sh` reads `door-ledger.json.unpaid` (`{day, micro}`, today's door-paid spend) from the door's data dir. It fails when today's unpaid spend reaches `UNPAID_MAX` (400000 of the door's fixed 500000 cap). Run it by hand on the box: `charter-headroom.sh`. (The name is from the retired headroom half; the check itself is now the unpaid half only.)

"Charter door daily spend high": someone is running up what no renter pays for (opens, free reads, the
status read before each tick, losses). `jq` the ledger for the day's leases and `losses`; a payer who caused a
loss is already blocked by the door. At 500000 the door answers 503 `capacity` until 00:00 UTC. Nothing to
do unless it is abuse; the cap resets.

## Host channel (TOON era)

The toon2 host's Solana channel to the edge, for its relay writes. A host no longer writes to a relay and
holds no channel of its own; the door funds a channel to it.


The host pays the box's edge connector 1000 for every relay write, one every 20 minutes while it is up
(about 72000 a day, so 1 USDC is about two weeks), out of its outbound Solana channel
`8oBnwH4u…` (toon2 wallet `J6UrAZps…` to the edge's settlement key `4s2JSwCF…`). When that channel is spent
to its collateral every write fails, the offer lapses 45 minutes later and the storefront lists no machine.
That is what took the door down for 15 minutes on 2026-10-28 16:24Z: the 1 USDC from 2026-10-16 was gone.

`charter-host-channel.sh` watches it from the box. The host's wallet lives in the toon2 VM, but the edge
holds the other end of the same channel, so the script reads `GET /channels` on the edge connector with the
operator bearer token (`EDGE_CONNECTOR_URL`, `EDGE_BEARER_TOKEN_FILE`, the same read refuel's sweep makes)
and takes the row `HOST_CHANNEL_ID`. Headroom is `collateral - (watermark - landed)`: what is on chain and not
landed, minus the vouchers signed but not yet landed. It fails under `HOST_HEADROOM_MIN` (300000, about four
days) and when the row is missing or not `open`. A failed read (edge down, token unreadable) exits 1 without
touching the alert state, so one 5xx does not read as an empty channel. Run it by hand on the box:
`charter-host-channel.sh`; to see the failure path, `HOST_HEADROOM_MIN=2000000 charter-host-channel.sh`.

"Charter host channel low": top the channel up from toon2. On the Air:

```
~/.local/lima/bin/limactl shell toon2 -- bash -lc 'set -a; . ~/.config/charter/env; set +a; toon channel list; toon channel fund 8oBnwH4uFQNuuGH5tRKB36jCQ86MFgyvJwNfYpAPoJg5 --amount 1000000'
```

`toon channel fund` deposits into the open channel in place (proven 2026-10-28: funded, the next scheduled
republish went through, the alert recovered). The toon2 wallet must hold the USDC first (`toon wallet
balances`); after the 10-28 top-up it holds about 0.02 USDC, so the next one starts with a USDC transfer to
`J6UrAZpsnCJREvdp4V4JojfNP5TgCsv5Qkq6oURGo1mM` from Drew's wallet. If the channel was rotated, change
`HOST_CHANNEL_ID` in `/etc/charter-ops/env` to the new id from `toon channel list`.

The burn is the republish cadence: a 45 minute offer rewritten every 20 minutes since 2026-11-02 (it was 30
and 10 until then, 1 USDC a week). The 45 minutes lets one failed write pass without the storefront going
empty. Stopping the host between demos stops the burn.

## The door's wallet

The door's payer key (`CHARTER_DOOR_PAYER_KEY_FILE`, mode 0400) is one Base key. Its address is the renters'
`payTo` and what funds every host channel. It must hold:

- USDC on Base for host deposits: an unproven host's probe channel gets `CHARTER_PROBE_DEPOSIT` (0.10 USDC),
  all of them together at most `CHARTER_PROBE_CAPITAL_CAP` (1 USDC); a proven host's channel is topped up to
  `CHARTER_HOST_DEPOSIT` (0.50 USDC) when it is first picked for a lease, all of them together at most
  `CHARTER_HOST_CAPITAL_CAP` (10 USDC). Past the cap a proven host shows `funding: "waiting"` and is not
  picked. So keep at least the two caps plus a margin.
- A little ETH on Base: the sweep's transfer and the reaper's channel withdrawals pay gas from it.

The door starts at most `CHARTER_PROBES_PER_DAY` (10) first probes a UTC day, and a probe pays at most
`CHARTER_PROBE_MAX_TICK` (20000) for its tick. It withdraws a channel idle 7 days, and at once for a dropped
host (after its live leases end). Each host's channel config is pinned at its first deposit; a host whose 402
names another config is refused while the door has capital at risk with it, and the door withdraws its old
config's channels. What a host gives back from its channel itself is no longer counted from the next hourly round on,
once no deposit to it can still land. No host holds more than about one deposit at risk. To drop a host by hand:
`docker compose -f deploy/door/docker-compose.yml run --rm charter-door node dist/door/main.js hosts drop <hostId>`. `CHARTER_DOOR_SELF_ADDRS` lists the box's own IPs so a registered URL
cannot point the door at itself; loopback and private addresses are refused anyway. `BASE_RPC_URL` is
where it reads channels and sends withdrawals. Capital in use: `capital.json` in the data dir; hosts and
their records: `hosts.json`, or `GET /v1/hosts`.

### A host that answers a voucher by asking again

One tick, one voucher. When a host answers a voucher with a second 402 (x402's corrective "mismatch"), the door
may sign again only on top of what the host had charged before the call. If it will not or cannot pay that
second request, the tick ends as `unexpected_payment`: the lease stops, the host counts a failure, and the
tick's whole price is booked as a loss against that host, because it still holds a voucher good for that price.
This holds when the door's own limits stopped the second payment (the first deposit still unconfirmed, or no
capital for a top-up), and whatever the host says it charged (0, or 1 micro-USDC). Before this rule those two
limits answered the renter 503 `capacity` with nothing booked, and a host that said it charged 1 was booked 1.

It holds too when `charter-core` is in charge and gives no answer for the second payment: the tick is booked and the host
answers for it.

One case it does not cover. A host that takes the voucher and answers a plain 500, or a 402 that is not a mismatch,
triggers no second payment: it counts a failure, with no loss booked.

The door's books follow the chain. `booked.json` in a host's folder under `host-channels` holds the booked total of each
channel, and what is booked for the last tick of each lease. It also has the payment of a tick that is under way; what a
start still finds there counts as booked.

The trade-off: an honest host that reports a genuine mismatch on a tick that carried the door's deposit is
blamed the same way, and the door books one tick price it may never lose. The same goes for an honest host
whose earlier answer was lost, when the corrected voucher needs a top-up and the door has no capital for it.
The door cannot tell those hosts from one keeping the voucher. A refusal before any voucher has left in the call is unchanged: 503 `capacity`,
nothing booked, no blame.

### A payment whose answer was lost

The door pays the host, then the facilitator settles the renter's payment. When an `exact` payment fails to settle for a
reason that is not the payer's, it may have gone through all the same, so the door looks before it books anything
(`src/door/late-settle.ts`). The renter's answer does not wait for it. A channel's voucher or deposit is not looked for: it
is booked at once as a `settle_failed_transient` loss and the lease stops, as before.

- The door asks Base (`BASE_RPC_URL`) at once and then every 5 seconds. The payment is paid when the USDC has reached the
  door's address: the authorization was used, and the transfer made with it is from the payer to that address for the
  amount signed. The hour is then booked as any other, with its transaction in `tick-txs.jsonl`, and the lease goes on.
- It is not paid when the authorization was spent any other way, or is not there 30 seconds after its `validBefore`. The
  hour is then a `settle_failed_transient` loss and the lease stops.
- Every question ends after 10 minutes. One that is still open then is booked as a loss, with the error line
  `charter-door payment undecided`, which ends with the last read of Base that failed, if one did.

The endpoint has to answer `eth_call` at a block up to 600 back, and `eth_getBlockReceipts`. The public
`https://mainnet.base.org` does. `eth_getLogs` is not used: that endpoint refuses it.

Until the door knows, the next tick of that lease is answered 503 `retry_later`, before it is asked to pay; other leases
are not affected. What the host was paid counts toward the day's 500000 cap meanwhile, though the ledger's `unpaid` has it
only once it is a loss. The log has one line for each question, `looking for a payment whose settlement failed`, with the amount and a
lease reference: the SHA-256 of `charter-lease:<leaseId>`, never the id. A door that stops with a question open books
neither the hour nor a loss: in the ledger that lease has one more `ticksPaidToHost` than `ticksPaidByRenter`, and no
`losses`. Nothing asks again after a restart.

## Base Builder Code

Charter's code is `bc_v9i1kzti` (the "Charter" project on https://dashboard.base.org; public, not a secret), in
`src/x402/builder-code.ts`. It is on the transactions the door and the biller sign (the sweep, referral payouts, channel
withdrawals, allowance pulls and refunds), and on a renter's payment when its x402 client echoes the 402's extensions:
the facilitator then writes it on the settlement. It is not on the claims and refunds of a renter's channel, which
`@x402/evm` builds without extensions, and not on what a host is paid. To check a transaction, its input data on
Basescan holds `bc_v9i1kzti` near the end and ends in `80218021802180218021802180218021`.

## Daily sweep

The door's payer wallet is the renters' payTo and funds host channels. Once a day (and at boot) the door sends
every USDC above `CHARTER_SWEEP_KEEP` (micro-USDC, default 15000000) to `CHARTER_SWEEP_TO`, which is required.
Channel deposits are already out of the wallet, so only the free balance is swept. The transfer is a Base USDC
`transfer` from the payer key, so the payer wallet must keep a little ETH for gas. A failed sweep logs at error
level with the prefix `charter-door sweep failed:`; the ops check can grep for it. A success logs the amount and
the transaction hash, never the key. With `CHARTER_CORE_SWEEP=on` (kind 9, "charter-core in charge" below) a sweep the
program gives no yes to is not sent and logs `charter-door sweep held: charter-core gave no yes to <amount> micro-USDC to
<address>; tried again at the next sweep`. With referrals on, the payouts run just before the sweep and the sweep keeps
what referrers are owed (see Referrals).

## Referrals

A rent request can name a referral address, and that address earns a share of every hour the renter pays for.
The door adds up what each address earned and pays it in USDC on Base from the door's own wallet. Design:
`docs/superpowers/specs/2026-11-25-referral-payouts-design.md`. For agents: README "Referrals".

**Config** (`door.env`; all five are in `docs/env.md`):

| variable | default | meaning |
| --- | --- | --- |
| `CHARTER_REFERRAL_BPS` | `0` | share in basis points; 0 turns accrual and payout off; at most 5000. The live door uses 1000. |
| `CHARTER_REFERRAL_MIN_PAYOUT` | `100000` | micro-USDC an address must be owed before it is paid (0.10 USDC) |
| `CHARTER_REFERRAL_DAILY_CAP` | `5000000` | micro-USDC all payouts together may total in a UTC day (5 USDC) |
| `CHARTER_REFERRAL_KEEP` | `5000000` | micro-USDC of free balance a payout must leave in the wallet (5 USDC) |
| `CHARTER_REFERRAL_HOSTS` | empty | comma list of host ids (64 hex) where the full share is earned; elsewhere it is capped at the door's fee on that lease (1000 on the reference door) |

With the rate above 0 and the grant fund on (`CHARTER_FUND_TOKEN_FILE`), the door will not start unless
`CHARTER_FUND_ADDRESS` is set: without it the door cannot refuse the fund's own wallet as a referral, and hours
the fund pays earn nothing. Lowering the rate applies to the next hour paid, not to leases already open; at 0
nothing accrues or is paid, but `GET /v1/referrals/<address>` still answers and what was owed stays owed.

**Who pays.** The door's wallet. Its only income is the door fee (`CHARTER_DOOR_FEE`, 1000 = 0.001 USDC an
hour); the rest of a renter's hour goes out to the host. Each hour paid on a listed host owes the referrer 10% of
what the renter paid, so a rate of 1000 at 0.012 USDC an hour is 0.0012 USDC an hour owed, 0.0002 more than the
fee: top the payer address up with USDC on Base to cover the difference, on top of the host deposits. The sweep leaves
what is owed in the wallet (it keeps `CHARTER_SWEEP_KEEP` plus the total owed), and a payout never takes the
free balance below `CHARTER_REFERRAL_KEEP`.

**The daily run.** At start and then once a day the door runs the payouts, and always before that day's sweep
(they share the timer; with the rate at 0 no run happens). For each address owed at least the minimum, oldest
first, it writes an `intent` line to `referral-payouts.jsonl` in the data dir, sends one USDC transfer, waits for
the receipt, and writes a `sent` line with the transaction hash. When the day's cap has less left than an address
is owed, the door pays what is left, if that is at least the minimum; the rest stays owed. Every payout started
that day counts against the day's cap, including ones that failed or are unresolved. Before each send the door
reads the wallet balance again (host channel deposits leave the same wallet during a run). A payout that is not
sent, or whose outcome is unknown, never lowers anything in the books by itself. The door never resends on its
own. A run stops at the first unresolved payout: a stuck transaction would make every later send from the key
fail the same way, so the addresses after it wait for the next run. On shutdown (a deploy restart, SIGTERM or
SIGINT) the door waits up to 130 seconds for an in-flight payout run before it stops, so a send is not cut off
mid-flight; if the run is still going after that, it stops anyway and the open intent is held at the next start. The files: `referrals.json` (per address earned, paid, hours; per home the bound address),
`referral-payouts.jsonl` (the payout log), `referral-ops.jsonl` (the operator's commands).

**Alerts** (the door prints `charter-door <text>` at error level, so the ops check can grep for
`charter-door referral`):

- `referral payout skipped: wallet short for <address>`: paying it would leave the free balance under
  `CHARTER_REFERRAL_KEEP`. Nothing was written for it. Top up the wallet; the next run pays it.
- `referral payout skipped: balance unreadable`: the wallet balance could not be read (RPC), at the start of the
  run or before a send. The run stopped there; nothing was written for the address it was about to pay. It
  retries at the next run.
- `referral payout reverted: <amount> micro-USDC to <address>; address held`: either the transfer was mined and
  failed, or the pre-send simulation reverted and nothing was broadcast.
  The amount stays owed and the address is held: it keeps earning but is not paid. Find out why (a USDC-blocked
  recipient is the usual cause), then `release` it.
- `referral payout not sent: <amount> micro-USDC to <address>: <reason>; retried next run`: the door could not
  even send it, so it closed the intent as failed. Nothing to do unless it repeats.
- `referral payout unresolved: <payoutId>, <amount> micro-USDC to <address>: <reason>; address held`: the send
  went out and the door could not learn the result (an RPC error, no receipt in time, or the transaction was
  replaced by another at the same nonce: `<hash> replaced by <hash>`). The money may have moved. The door holds
  the address, does not resend, and ends the run. The same alert is raised at start for an intent left open by
  a crash, without the reason: `referral payout unresolved: <payoutId>, <amount> micro-USDC to <address>;
  address held`. Grep for the common prefix `referral payout unresolved: <payoutId>`. Resolve it by hand
  (below). Until then the amount counts against the day's cap.
- `referral payout held: charter-core gave no yes to <amount> micro-USDC to <address>; still owed, tried again next run`:
  only with `CHARTER_CORE_REFERRAL=on` (kind 8 in charge, "charter-core in charge" below). Nothing was sent and nothing was
  written to the payout log; the amount stays owed and the run stopped there. `core-state.json` alerts too.
- `referral payout skipped: a number for <address> is past 64 bits`: a number of its question is negative or over
  2^64 - 1, which no real balance or setting reaches. Nothing was written for it. Read the log.
- `referral payout run failed: <reason>`: an unexpected error stopped the run. Read the log.
- `charter-door referral accrual failed: <reason>`: a store write failed on a renter's request. The request
  went through; the hour was not counted. Check the data dir (disk, permissions).

**The command.** `charter-door referrals ...` reads `CHARTER_DATA_DIR` only. Run it as the other door commands,
for example `docker compose -f deploy/door/docker-compose.yml run --rm charter-door node dist/door/main.js referrals`.
The writing forms append a line to `referral-ops.jsonl`; the running door applies it within a minute, and waits
while a payout send is in flight, so a command may take longer than a minute while one is. Exit codes: 0 ok, 1
nothing there, 2 usage.

```
charter-door referrals [list]
charter-door referrals resolve <payoutId> sent <0x tx hash (64 hex)>
charter-door referrals resolve <payoutId> failed
charter-door referrals release <0x address>
charter-door referrals bind <homeId (16 hex)> <0x address>
charter-door referrals unbind <homeId (16 hex)>
```

- `list` prints one line per address (`<address> earned <n> paid <n> owed <n>`, with `held: <reason>` when held)
  and one `open <payoutId> <amount> micro-USDC to <address>, written <time>` line per open intent. An intent
  still in flight (a send is waiting for its receipt) lists as open too, exactly like a stuck one.
  Example: `charter-door referrals`.
- `resolve <payoutId> sent <txhash>` counts that payout as paid in that transaction and closes the intent.
  Example: `charter-door referrals resolve 3f9c0a5e7d1b4c2a8e6f0b1d2c3a4e5f sent 0x<64 hex>`.
- `resolve <payoutId> failed` closes the intent as failed; the amount stays owed. Example:
  `charter-door referrals resolve 3f9c0a5e7d1b4c2a8e6f0b1d2c3a4e5f failed`.
- `release <address>` clears a hold, so the next run pays what is owed. It exits 1 for an address the store has
  never seen. Example: `charter-door referrals release 0xabc...` (the full 40 hex address).
- `bind <homeId> <address>` sets a home's referrer by hand, replacing any it had; `unbind <homeId>` removes it.
  Example: `charter-door referrals bind <16 hex home id> 0x<40 hex address>`.

**An unresolved payout.** Only resolve an intent that has raised a `referral payout unresolved` alert: an intent
that is merely in flight also lists as open, and it closes by itself when the send ends. For one that has, look the address up on a Base explorer first (basescan.org, the USDC contract's
transfers to that address, around the intent's written time), then choose:

- a USDC transfer of that amount from the door's wallet to that address is there: `resolve <payoutId> sent
  <txhash>`. The amount is counted paid once per payout id.
- no such transfer is there, and you are sure it will not land: `resolve <payoutId> failed`, then `release
  <address>`. The amount stays owed and the next run pays it. Never choose `failed` for a transfer that is
  still pending: it would be sent a second time.

Resolving does not release the hold; run `release <address>` after it.

**Restoring referral files from a backup.** Restoring an older `referrals.json` or `referral-payouts.jsonl`
makes money that was paid look owed, and the next run would pay it again. Before restoring either, set
`CHARTER_REFERRAL_BPS=0` (no run happens at 0), restore, reconcile every address's paid total against the
door wallet's USDC transfers on Base, and only then turn payouts back on.

## Receipts

The door signs receipts with its payer key (`CHARTER_DOOR_PAYER_KEY_FILE`): `GET /v1/door` names the address
as `receiptSigner`. There is no setting; a door with a payer key signs them. Design:
`docs/superpowers/specs/2026-11-26-output-receipts-design.md`. For agents: README "Receipts".

- A job receipt is signed once and kept at `<data dir>/receipts/<leaseId>.json` (mode 0600). The file name is
  the lease id, so treat the directory like the ledger. Deleting a file makes the next request sign again with
  a new time; the hash is the same as long as the output parts under `output/<leaseId>/` are still there.
- A declared (home) receipt is not kept anywhere on the box.
- Moving the payer key changes `receiptSigner`: receipts signed by the old key still recover to the old
  address, so keep a note of it if the key is ever rotated.
- The door never calls Pinata. `charter-x402 pin` runs in the renter's home and pays from the renter's wallet.

Rollout after a deploy that adds or changes receipts: rebuild the home image on each host so new homes carry
the `charter-x402` subcommands, then run `deploy/identity/set-uri.mjs` so directories read the registration
file again.

## Backup

Nightly at 03:40 Air local, `charter-backup-pull.sh` on the Air pulls `/root/charter-door/data` from the box as
`~/charter-backups/door-data-<UTC stamp>.tgz` (the ledger and its `.payments`, `.unpaid`, `.unblocks`
sidecars, `hosts.json`, `capital.json`, `host-channels/`, `x402-channels/`, `output/`, and from the TOON era
`channels.json` and `channels.peers.json`; never `secrets/`), checks that
the tarball lists `data/door-ledger.json`, and deletes tarballs older than 30 days. Zero cost, no account.
The same tarball carries the grant fund's `data/state.json` and `data/stops.json` (under
`charter-fund/data/`, only when they exist; never the fund's `secrets/`), and `pull.log` says `fund state.json
included` or `no fund state` on each run. `charter-backup-stream.sh` on the box is what adds them, so after
this change re-run `deploy/ops/install-box.sh` (it copies the script to `/usr/local/bin/`), and copy the new
`charter-backup-pull.sh` to `~/bin/` on the Air. Before restoring `referrals.json` or `referral-payouts.jsonl`,
read "Restoring referral files from a backup" under Referrals: an older copy makes paid money look owed. Restore one with
`charter-backup-pull.sh --restore <tgz> charter-fund/data/state.json`; stop the fund first, copy it to
`/root/charter-fund/data/state.json` owned by uid 1000, mode 600, then start it.

Access is a dedicated key, not the `toon_node` key: the Air did not have that key, and a forced command is
safer than a root shell on the box. The box's `authorized_keys` carries
`restrict,command="/usr/local/bin/charter-backup-stream.sh" ssh-ed25519 … charter-backup@air`, so that key
can only receive the tar (proven: `ssh -i ~/.ssh/charter-backup root@box id` returns the tarball, not `id`).
Backup of the old file: `/root/.ssh/authorized_keys.bak-20261027-prebackupkey`.

Proven 2026-10-27: first pull `door-data-20261027-201732.tgz` (103431 bytes, 23 entries), and
`charter-backup-pull.sh --restore <tgz> channels.json` put the live store (channel `5akKFS2L…`, signed 36000)
in `~/charter-backups/restore/data/channels.json`, byte for byte the box's file.

To restore for real (the door's deposit lives in `channels.json`): stop the door, copy the restored file to
`/root/charter-door/data/channels.json` owned by uid 1000, start the door, check `docker logs charter-door`
says `channel ready, headroom N`. A restored store older than the last signed voucher under-reports what was
signed, and the connector refuses a voucher below its watermark, so restore the newest tarball.

The files under `host-channels/<host>/config/` matter most since the open-hosts change: they name each of
the door's host channels on chain, cannot be rebuilt from chain, and the reaper needs them to withdraw the
door's deposits. Restore them before the door's first withdrawal round after a data loss. The check for
`data/channels.json` dates from the TOON era.

Run by hand: `~/bin/charter-backup-pull.sh` (pull now), `--list`, `--restore <tgz> <file> [dest]`.
Open question for Drew: an encrypted off-site copy (any S3-style bucket, or a second Mac) is a one-line
addition to the pull script once there is an account for it.

## Run a host

Anyone can run a host; hel1 is set up the same way as a stranger's. The steps are in README.md, "Run a
host"; every variable is in `docs/env.md`. In short:

1. `sudo HOST_NAME=<name> bash deploy/host/install-host.sh` on Ubuntu 24.04 (amd64 or arm64): docker, gVisor, Node 22,
   anon, the `charter` user, Caddy (pinned `caddy:2.10.2` image on the host network, unit
   `charter-caddy.service`, config `/etc/charter-caddy/Caddyfile`) terminating TLS for `https://<name>` in
   front of `127.0.0.1:7401`, and `~charter/.config/charter/env` from `deploy/host/env.example` when there is
   none. Ports 80 and 443 must be open for the certificate.
2. As `charter`, in its own checkout: the build (`npm ci && npm run build`), the images, the claim key
   (`node deploy/door/new-claim-key.mjs ~/.config/charter/claim-key`, which needs the build's dependencies),
   the env (`CHARTER_HOST_URL`, `CHARTER_HOST_PAY_TO`, `CHARTER_CLAIM_KEY_FILE`, `CHARTER_DOOR_URL`,
   `CHARTER_HOST_PORT`, and `charter-job-python` in `CHARTER_ALLOW_IMAGES`), then
   `systemctl --user enable --now charter-host`. (Never on a server where the Rattle host runs: "On a switched server".)

What happens next, and where to look:

- **Register.** The host posts its URL to the door (`POST /v1/hosts`) at boot, every minute until accepted (10 minutes after a 429),
  and when its free home slots change. The door fetches `GET <url>/v1/offer` (refusing a URL that resolves
  to a loopback, private or the door's own address) and answers `202 { "state": "probing" }`. The host logs only
  a refusal (`register with <door> answered <status>`, then a retry; `400 bad_url` or `bad_offer` names the
  problem).
- **Probe.** The door opens a `charter-job-python` lease whose script hashes a nonce, deposits the probe
  channel (0.10 USDC) if there is none, pays tick 0, and passes the host when the output carries the hash
  within one interval. At most one probe per host per day; first probes are limited per day across all
  hosts, so a new host may wait a day. A probe tick above 0.02 USDC fails (`price_too_high`).
- **Listed.** `GET <door>/v1/hosts` shows the state (`probing`, `listed`, `hidden`, `dropped`) and the
  record. Listed hosts are re-probed daily. Two host-side lease failures in a row (`boot_failed`, refused,
  unreachable) or a failed probe hide the host until a probe passes; three failed probes in a row drop it,
  and it must register again (a restart of `charter-host` does).
- **Earnings.** Vouchers land in `<CHARTER_DATA_DIR>/x402-channels/`; `charter-host` claims them through the
  facilitator when the door's channel has been quiet two intervals (10 minutes at least) or the door starts a
  withdrawal, and at least once a day even if the channel is never quiet (also on the first round after a
  start, 10 minutes in, settled in the same round or the next), and settles to `CHARTER_HOST_PAY_TO` every 10
  minutes (log lines `x402 claimed`, `x402 settled`); it refunds the door's unspent deposit after a quiet
  week. `charter-host x402 status` lists the channel, `charter-host x402 claim` claims and settles now. Back
  that directory up.
- **Limits in v1.** The door is the only payer: the host refuses any request not signed by the door's payer
  address, which it reads from `GET <door>/v1/door`. A host needs a public HTTPS address; hosts behind NAT
  come later. Homes stay on the host that holds their disks, so a host that goes away strands its tenants'
  homes (`home_host_gone`) until the door drops it.

## Lease limit

`CHARTER_MAX_LEASES=2` on toon2 since 2026-10-27 16:17 EDT (was 1; backup `~/.config/charter/env.bak-20261027-premaxleases2`).
toon2 has 4 CPUs and 3 GiB (2898 MB, 2206 MB available with the toon node, its relay container and the host
running, no swap). Each live lease is one job container capped at 1 CPU and 1 GiB (a Python job's script is
capped at 768 MiB), so two fit with the node's own 700 MB; a third would not. Restarted with no live lease:
the host's `leases.json` had nothing in `booting`, `awaiting_first_tick` or `running` (the ledger's
`stopped` flag is not the signal: it stays `false` on leases the host closed), the door ledger's newest
lease was 2026-10-21, and the first offer republished three seconds after the restart.

Rule for the next change: a restart of the host program leaves running containers alone (jobs and
homes); only a lease whose container is not running at host start is closed, and a home in that state is
re-created when its paid time has not run out. A lease that is only created, not started (`booting` or
`awaiting_first_tick`), has no running container, so a restart closes it as `host_restart`. Check the
host first: `limactl shell toon2 -- bash -lc 'jq "[.[] | select(.state==\"booting\" or .state==\"awaiting_first_tick\")] | length" ~/.local/share/charter/leases.json'`
must print 0.

Proven 2026-10-27 20:51Z: two `POST /v1/leases` 16 seconds apart (`{"offerId": "<from /v1/offers>",
"python": {"script": "print(1)"}}`) both answered a `leaseId` in `awaiting_first_tick` (`dd84066f…` and
`8a7fa37f…`), where the old limit answered `busy` to the second. Left unticked, the host closed both as
`missed_tick` after the 90 second grace. Cost to the door: 2500 (two opens at 1000, five status reads at
100), visible as the day's unpaid spend. A third open would have answered `closedReason: busy`.

## A second host on the box? (TOON era, investigation only, nothing installed)

Since the open-hosts change a host needs no toon node: any machine with a public HTTPS address runs one
("Run a host" below). The measurements stay as history.


Measured 2026-10-27 on the Hetzner box (`ubuntu-4gb-fsn1-1`): 2 vCPUs (x86_64), 3809 MB RAM with 1762 MB
available and no swap, load 0.33, 24 GB free of 75 GB, Docker 29.9.2 with `runc` only (no `runsc`), 14
containers using about 1.4 GB together (lading-kubo alone 555 MiB of a 768 MiB cap; the connector, relay,
store, Caddy, Lading, L402 door, gas, anonfetch and the Charter door are the rest).

A second `charter-host` there would need a `toon` CLI node of its own (about 200 to 400 MB with its relay
container, judging by toon2), `charter-host` (40 MB, 170 MB peak), gVisor `runsc` (an apt package for
x86_64, fine), and 1 CPU plus 1 GiB per live lease. Memory allows exactly one live lease with about 300 MB to
spare, and the two vCPUs would be shared between the lease, the node that routes its payments, and everything
else on the box; a Python job at full tilt takes one of them for the whole interval. There is no room for
two leases and no room for growth, and a job that leaks would take the connector down with it. A clear host
on the box would also drop the hidden-host badge the toon2 offer carries, which is part of the pitch.

Honest answer: a separate small VPS. A Hetzner CX23 or CPX21 class machine (2 vCPUs, 4 GB) runs a toon node
plus two leases for about 4 to 6 EUR a month, with the same `deploy/host/` units, `runsc`, and a peering
from its node to the box's connector (`POST /peers` on both sides, one 2 USDC channel each way). It can be a
clear host (public IP, no Anyone, offer without `hiddenHost`), which is also the first non-home host in the
listing. The other path with no new box is Jonathan's node as the second host (memory, 10-25), which needs
his `max_packet_amount` raised past one tick. Neither is started; Drew picks.

## Changing a price

A host's price is its own env: set `CHARTER_TICK_PRICE` (and `CHARTER_INTERVAL_SECONDS` beside it) and
restart `charter-host`, after checking no lease is only created, not started ("Lease limit"). If the Rattle host runs on this server, see
"On a switched server" for how. The door reads
the new offer within a minute or two; leases already open keep the price they opened with for both renter and
host, and new leases take the new one. On the host that is the lease's `tickPrice` in `leases.json`, fixed at
open; a cut reaches open leases, a rise never does (`leaseTickPrice`). The door pays an open lease no more
than its price at open, so a host that asked more would stop it (`unexpected_payment`, the 2026-11-27 alert on
the bots' home: hel1 ran a build from before per-lease prices). A live lease from such a build has no
`tickPrice`; the first start of a newer build fixes it at the price that start runs with. So deploy the build
at the OLD price, restart, check `tickPrice` is in `leases.json`, and only then raise the price. A price above the door's probe cap (0.02 USDC a tick) fails the next
probe. Then read `/v1/offers` on the door, and rerun `scripts/bazaar-tick.mjs` once (a paid tick) so PayAI's
catalog shows the new price.

TOON era, kept as history: the tick price lived in three places, and all three must agree or one hop pays the difference: the host's
env (`CHARTER_TICK_PRICE`, with `CHARTER_INTERVAL_SECONDS` beside it), the `charter-tick` app on toon2's
`toon` node (what the edge pays toon2), and the edge's route for `g.toon.69b2a212547e7a9c.charter-tick`
(what the door, or any toon-node renter, pays the edge). The door needs no change: it snapshots each
lease's offer at open, so leases opened on the old price keep it, and new leases take the new offer.

Order: check for leases only created, not started, first (a `charter-host` restart closes those; running
containers, jobs and homes, are left alone), then toon2 env and app, then the edge route, then read `/v1/offers` on the door. After that, rerun
`scripts/bazaar-tick.mjs` once (a paid tick) so PayAI's catalog shows the new price; its entry only changes
on a payment.

Done 2026-11-04 (TOON era), 30 s at 5000 to one hour at 7000, no live lease, in this order:

1. toon2 (`ssh air`, `~/.local/lima/bin/limactl shell toon2`): back up `~/.config/charter/env`, set
   `CHARTER_INTERVAL_SECONDS=3600` and `CHARTER_TICK_PRICE=7000`. `toon change` has no `--price`, so the app is
   re-added: `sg docker -c "toon remove charter-tick --yes"` then
   `sg docker -c "toon add charter-tick --to relay --url http://127.0.0.1:7402/ --price 7000 --yes"` (each
   restarts the connector). `toon status` then lists the route at 7000. New code goes in as a tarball of
   `dist`, `src` and `package.json` built on the Mac (`scp` to the Air, `limactl copy` into the VM, untar over
   `~/src/charter`, which `~/.local/lib/node_modules/charter` links to); `chmod +x dist/host/main.js` after,
   or the unit loops on `Permission denied`. Then `systemctl --user restart charter-host` and
   `charter-host offer --print` shows the new interval and price.
2. Edge (the box): one signed operator write, which overwrites the route in place:
   `/opt/refuel/deploy/sign-write.sh -k /root/keys-refuel/operator-write.key -X POST -p /routes/peers -b '{"prefix":"g.toon.69b2a212547e7a9c.charter-tick","peer_id":"toon2","price":7000}' -u http://172.18.0.2:4000`
   (172.18.0.2 is `deploy-connector-rust-1`; the answer echoes the route with `"source":"runtime"`). Read back
   at `https://connector.mainnet.toonprotocol.dev/ilp` under `routes`.
3. Door: `cp -a /opt/charter /opt/charter.bak-<date>` before anything is copied over it, rsync the tree from the Mac (no `node_modules`, `dist`,
   `web/dist`, `.git`, `.superpowers`), then build and start it as in "The pages in Rattle": "The door alone", or "To update the website" if `charter-pages` is installed.
   Both first keep the image that runs under a name, to go back to
   (always name the service: the compose file also holds `charter-social`).
   `GET /v1/offers` shows the new offer once the host has published it; a bare `POST /v1/leases/<id>/ticks`
   answers 402 with the new amount on both schemes.
4. Proof over TOON from the `toon` VM (Edison's node): lease `d5668d8cc9a9c79a646d1c29a79c4063`, a 120 s python
   job, ticks 0 and 1 paid three seconds apart (`paidThrough` two hours out), `done`, stdout `hourly`, 15,400
   units in all.

## Homes

A home is a lease on `charter-home`: the renter's own box, with a 10 GiB disk kept between leases and
plain SSH in at the host's public address (`access.ssh`; an onion is optional). toon2 carries one (`CHARTER_MAX_HOMES=1`, counted inside
`CHARTER_MAX_LEASES=2`), so a home and one job can run at once. Design:
`docs/superpowers/specs/2026-11-04-home-image-design.md`; variables: `docs/env.md`.

**The Hermes image.** `charter-hermes` is `charter-home` plus Hermes Agent 0.22.7, the `charter` CLI and a default boot (design: `docs/superpowers/specs/2026-11-05-hermes-in-a-box-design.md`). Build order, in the VM: `docker build -t charter-home jobs/home` first, then from the repo root after `npm run build`: `docker build -f jobs/hermes/Dockerfile -t charter-hermes .`. Add `charter-hermes` to `CHARTER_ALLOW_IMAGES`. It is one moving tag, and the Hermes version is pinned in the Dockerfile (`HERMES_VERSION`, with the tarball's SHA-256). A rebuild reaches a running box only at its next re-create, never in place. Size: 1.94 GB on toon2 on the trixie base (842 MB shared `charter-home`; it was 1.73 GB on the 709 MB bookworm base), with Hermes app 186 MB, venv 360 MB, Python 92 MB, charter 136 MB. Memory in a live box: gateway 348 MB, payer 153 MB, renew 140 MB of the 1 GiB. The one home slot is Edison's while Edison lives there; a second home needs a grown VM or a second host.

**The Rattle image.** `charter-rattle-home` is `charter-home` plus Rattle's compiler, its proved library, and `rattle-crate` (`new`, `prove`, `build`). All of it is in `/opt/rattle`, read-only and from the image, so a root home's 40 GiB disk starts with 0.5 GiB used as any other does, and the 3.2 GB toolchain is never copied. Its licence and notices are in `/opt/rattle/root`. On the Rattle host an open took 6.4 s and SSH answered 0.4 s after the first payment (2026-12-20).

**The base, and `charter-x402`.** Since the 2026-11-16 build `charter-home` is Debian trixie (glibc 2.41, Python 3.13, OpenSSH 10), 842 MB; it was bookworm (glibc 2.36), on which a binary built on a current distribution does not start (`GLIBC_2.39 not found`, OpenHuman's aarch64 release). `--build-arg BASE=debian:bookworm-slim` builds the old box. A disk outlives the image, so what a tenant built against the old base can break at its next re-create: a venv made with Debian's `python3` (3.11 then, 3.13 now) must be made again; a `uv` Python, Node modules and static binaries are untouched. The image also carries `charter-x402` (`/opt/x402`, 93 MB; source `jobs/home/x402-rent.mjs`): a tenant with only a Base wallet opens and renews through the door with it, `exact` only. The sshd now answers the SFTP subsystem, so a plain `scp` works; before, only `scp -O` did.

**A home paid through the door (TOON era).** Each tick a tenant pays the door by x402, the door pays the host 7000 out of its own Solana channel: about 0.17 USDC a day for one home. On 2026-11-16 that channel had 1.82 USDC of headroom, so one x402 home brings "Charter door headroom low" (under 0.30) in about 9 days, and a second halves that. The door earns the same amount on Base meanwhile; the outbound side still has to be rotated by hand (docs/demo.md, "Channel rotation"), with the door stopped. Rotate before a long-lived tenant arrives, not when the alert fires.

**Home watch.** `deploy/host/charter-home-watch.sh` reads the host's own `leases.json` and `homes.json` and says, for each home's newest paid lease: `fail` when it is running with under 20 minutes of paid time left (a tenant pays 30 minutes early, so the tick is at least 10 minutes late), `fail` once when it closed `missed_tick` with its disk still kept, `ok` otherwise. With `--alert` it sends through `charter-alert.sh` (keys `home-<homeId>` and `lapsed-<homeId>`): one message when a tick is late, one when the home lapses, one when a tick lands again. It runs in the host's VM, where the leases are, so it covers a home paid over TOON as well as one paid through the door. Run by hand: `charter-home-watch.sh` prints one line a home and changes nothing. To keep a test lease from paging, put its homeId (or the first 8 characters) in `HOME_WATCH_SKIP` in `ops.env`, space or comma separated; the watch then prints `skip` for it and drops its alert state without a "recovered". To page only for the operator's own homes, list them in `HOME_WATCH_PAGE` (same format): every other home's late tick then says nothing, and its lapse is one plain "Charter renter left home <id>" message, sent once under `left-<homeId>` with no red and no recovery, because a renter who stops paying is ordinary business. Unset, every home pages as before. SSH reachability alerts cover every home either way. hel1 lists the bots home since 2026-12-06. Installed on toon2 2026-11-16 18:19Z with the box's alert bot token (`~/.config/charter/telegram.token`, a third copy of the Edison bot token: see "Still open for Drew"). To install elsewhere: copy `charter-home-watch.sh` and `deploy/ops/charter-alert.sh` to `~/.local/bin/` in toon2, write `~/.config/charter/ops.env` from `deploy/host/ops.env.example` (a bot token file, or an `NTFY_URL`), copy the `.service` and `.timer` to `~/.config/systemd/user/` and `systemctl --user enable --now charter-home-watch.timer`. State and `alerts.log` are in `~/.local/state/charter-ops/`. Why: on 2026-11-16 Edison's home lapsed at 02:48Z and nobody knew for 14 hours. A tenant sees its own clock in the box: `/charter/paid-through`, or `charter-x402 status`.

A reload of Charter's anon (a new home's first publish, or a home's retire) resets every onion's circuits, so a tenant with an open SSH session on another home may have to reconnect, and a client whose Anyone circuit went stale needs a minute or two before the onion answers again.

**Exit guard.** `deploy/host/charter-exit-guard.sh` (hel1, a user timer every 5 minutes as `charter`) asks `https://generativelanguage.googleapis.com/v1beta/models` with a bogus `x-goog-api-key` through charter-anon's loopback SOCKS port, `127.0.0.1:9152`. JSON back (a 400 "API key not valid") is `ok`. Google's HTML error page (403 "Error 403 (Forbidden)!!1", or a 429) means Google refuses the exit: it asks once more on the same circuit, and if that is the page too it reloads charter-anon (SIGHUP to the pid in anon's PidFile once it has checked the pid is anon, the same signal charter-host sends and `systemctl reload charter-anon` sends; no sudo), at most once every 30 minutes (`EXIT_GUARD_RELOAD_MINUTES`), then asks again. Each reload is one line in `~/.local/state/charter-ops/exit-guard.log`. A reload that clears it sends nothing; a block seen 3 runs in a row (`EXIT_GUARD_ALERT_RUNS`) sends one alert under `anon-exit`, and Google answering again sends one "recovered". No answer at all (a timeout, a SOCKS error) is `unknown` and changes nothing. Run by hand: `charter-exit-guard.sh` prints one line and changes nothing; `--act` is the timer's mode. Why: on 2026-12-03 every Gemini call from a hel1 home got Google's HTML 403 even with a bogus key, because the exit was 212.232.18.219; Hermes called it a rejected sign-in, and a reload fixed it at once. What it cannot see: the probe has its own SOCKS username and listener, so anon never puts it on a home's circuit. It is a stand-in home drawing from the same exits, so it catches a block on a share of the exits, not one home's unlucky circuit; a home's circuit takes new streams for 10 minutes (`MaxCircuitDirtiness`), and a connection already open keeps its exit after a reload until it reconnects. An agent that retries a call on Google's HTML 403 covers the rest. Why not `ExcludeExitNodes`: it names a relay by fingerprint or listed address, and the address Google sees is not listed (212.232.18.219 was no relay's address in hel1's consensus on 2026-12-03), while `ControlPort 0` leaves no way to ask which relay a circuit used. Why not a stream isolation flag: it changes which streams share a circuit, not which exit a circuit takes. Test: `bash deploy/host/charter-exit-guard.test.sh` (fakes and a local stand-in for Google; Linux or macOS).

The `charter-host` unit's `PATH` must include `/usr/sbin`, where `mkfs.ext4` for home disks lives; without it every home open answers `boot_failed` (the first deploy's failure), and the host log now says why.

**Opening or renewing from Edison's node (the `toon` VM, TOON era).** A paying `charter` command there needs the bridge env
first: `set -a; . ~/.config/charter/bridge.env; set +a` (`TOON_PASSPHRASE_FILE`, `CHARTER_OFFER_ID`,
`CHARTER_RELAY_URL`); a login shell has none of it and the CLI refuses with its usage text before paying, which
on 2026-11-05 left Edison's home closed for four hours. Dry-check a scripted open with a bogus offer id first
(it fails at "no live offer" after the free relay read). To move a home between images, do it inside one lapse
window: stop the box's `renew` right after a tick lands, and have the replacement open ready to run at the close.

**One payer per box (TOON era).** Since the open-hosts change a box pays the door with `charter renew` from
`CHARTER_KEY_FILE` (or `charter-x402 renew`), one `exact` payment a tick, so there is no channel to share and
no payer service. Before it: a tenant's channel store has exactly one writer: a voucher names a running total, so two processes signing on `~/.charter/channels.json` race it and the connector refuses the lower one. A box that pays for more than its rent (an agent's paid fetches, relay posts, its own Charter jobs) runs one `charter payer` (the service, `docs/env.md`) and every other payer in it uses `CHARTER_PAYER=url`. Edison's home does this since 2026-11-05: `~/.charter/boot.sh` starts the payer, then `renew` through it, then the Hermes gateway, whose plugins point at the same `http://127.0.0.1:3510`. To move a running `renew` onto the service without a missed tick: check `/charter/paid-through` (the next tick goes out 30 minutes before it), stop the old `renew`, start `charter payer`, start `renew` with `CHARTER_PAYER=url`, all inside a minute. Restart the payer only in that same window, and never `pkill -f` it from a command line that itself contains the pattern.

**What install-home.sh adds to a host (toon2, hel1).** Run from `deploy/host/` with sudo, as the
host user: `sudo ./install-home.sh` (or as root, `SUDO_USER=<host user> ./install-home.sh`). Where anon
comes from: with `ANON_BIN`, `ANON_GEOIP` and `ANON_GEOIP6` set, those files (hel1, below); unset, the
toon node's own anon and GeoIP files (toon2; the node must be up). Either way they are copied, so a
`toon` or package upgrade never touches the running one. Every step changes only what differs. It
installs:

- `charter-anon.service`: Charter's own Anyone client (`~/.config/charter/anon/anonrc` from
  `deploy/host/anonrc`, the anon copy at `~/.local/bin/anon`, the GeoIP copies under
  `~/.local/share/charter/anon/geoip/`). For homes it listens on the bridge gateway only: SOCKS
  `172.19.0.1:9050`, HTTP tunnel `172.19.0.1:9080`, DNS `172.19.0.1:53`, and with the onion on it
  serves one onion service per home from `~/.config/charter/anon/hs.d/` (charter-host writes
  `<homeId>.conf` there and sends a `SIGHUP`). For the host itself it also has SOCKS
  `127.0.0.1:9152`, loopback only, out of the homes' reach. Log: `~/.local/share/charter/anon/anon.log`.
- `charter-home-net.service` (after docker, every boot): runs `/usr/local/bin/charter-home-net.sh`,
  which makes the `charter-home` bridge (`172.19.0.0/24`, gateway `.1`, `enable_icc=false`, so home
  to home is refused by the network itself) and its full firewall, records the bridge name in
  `/var/lib/charter-home-net/bridge`, and cuts any conntrack flow a home started before the rules
  were in place (a backstop; needs the `conntrack` tool).
- `charter-home-fw.service` (before docker, every boot): `charter-home-net.sh --early`, the
  subnet rules only (the bridge has no interface yet), so docker's own restart of a home at boot
  never runs unfirewalled. docker `Requires=` it, so it fails closed: if it fails, docker does not
  start. It orders itself after `nftables`, `netfilter-persistent`, `ufw` and `firewalld`, so their
  ruleset load cannot flush it. Never restart it (that restarts docker and every container); to
  reapply the rules, run `sudo /usr/local/bin/charter-home-net.sh`.
- `/etc/sudoers.d/charter-home`: the host user may run `/usr/sbin/losetup` as root, nothing else;
  charter-host attaches each disk image with it.
- With `ANON_BIN` set only (hel1): a user drop-in,
  `~/.config/systemd/user/charter-socks.service.d/upstream.conf`, setting
  `CHARTER_SOCKS_UPSTREAM=127.0.0.1:9152` (see "Job egress" below). toon2's path writes none.
- With `ANON_BIN` set only (hel1): the exit guard, `~/.local/bin/charter-exit-guard.sh` with its
  user `.service` and `.timer`, enabled (see "Exit guard" above), and `charter-alert.sh` in
  `~/.local/bin/` when there is none there yet.

**Do not rerun install-home.sh on toon2.** The current anonrc adds `127.0.0.1:9152`, so a rerun
restarts charter-anon (every home's egress drops for a moment) and opens 9152 in the VM, which Lima
forwards to the Air's localhost. toon2 keeps the anonrc and firewall it has, so the checks below describe a host installed from the current scripts (hel1).

**hel1's install path.** On the fresh Ubuntu 24.04 box, as root from `deploy/host/`: `bash
install-host.sh` (docker, gVisor's `runsc` registered with docker, Node 22, Anyone's anon pinned by
version and sha256 and held, the package's own anon service masked, the `charter` user with linger),
then the line it prints: `SUDO_USER=charter ANON_BIN=/usr/bin/anon ANON_GEOIP=... ANON_GEOIP6=...
./install-home.sh`. Both are safe to rerun.

**The firewall, rule by rule** (from `charter-home-net.sh`; `br-...` is the bridge, the subnet is
`172.19.0.0/24`, the gateway `172.19.0.1`):

- `DOCKER-USER` (forwarded traffic), four lines: from the bridge, tcp from port 2222 in an
  `ESTABLISHED` flow in its reply direction is accepted (a home answers SSH that a client opened to
  its published port), then everything else from the bridge is dropped; then the same pair for
  `-s 172.19.0.0/24` (the early rules, kept under the bridge ones). A home never starts a
  connection: to the internet, the host's public address, another home or another bridge, its
  first packet is `NEW` and dropped. IPv6 gets the bridge pair in `DOCKER-USER` if that chain exists.
- `INPUT` (traffic to the host), eleven lines, in order:
  1. drop tcp 9050,9080 to `172.19.0.1` from anything but the bridge (job containers on docker0, the LAN);
  2. drop udp 53 to `172.19.0.1` from anything but the bridge;
  3. from the bridge, accept `ESTABLISHED,RELATED`;
  4. from the bridge, accept tcp 9050,9080 to the gateway (anon SOCKS and HTTP tunnel);
  5. from the bridge, accept udp 53 to the gateway (anon DNS);
  6. from the bridge, accept tcp 53 to the gateway;
  7. drop everything else from the bridge;
  8. the early rules, `-s 172.19.0.0/24 -i br-+`: accept tcp 9050,9080,53 to the gateway;
  9. accept udp 53 to the gateway;
  10. accept tcp from port 2222 in an `ESTABLISHED` reply flow (the host's own SSH to a home:
      docker-proxy, the home watch's probe);
  11. drop everything else from the subnet that is not on `lo` (loopback is the host's own traffic).
- `ip6tables INPUT`: drop everything from the bridge.

**Job egress, `CHARTER_SOCKS_UPSTREAM`.** `charter-socks.service` (a user unit, `deploy/host/`)
listens on `172.17.0.1:9150` (`CHARTER_PROXY=socks5://172.17.0.1:9150`) and runs
`charter-socks-connect` per connection: with `CHARTER_SOCKS_UPSTREAM` set (hel1, by the drop-in) it
joins `127.0.0.1:9152`, charter-anon's loopback port, since hel1's node is clearnet and runs no anon;
unset (toon2) it reads the toon node's current SOCKS port from the node's anonrc.

**Root homes, `CHARTER_HOME_ROOT`.** With `CHARTER_HOME_ROOT=1` (refused unless `CHARTER_RUNTIME=runsc`) every home made from then on is a root home: recorded with `layout: 2` in `homes.json`, its disk formatted for root, and its box run as root with eight capabilities (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `FSETID`, `SETUID`, `SETGID`, `KILL`, `SYS_CHROOT`) on five folders of that disk: `home/` at `/home/tenant`, `root/` at `/root`, and `sys/<image>/usr`, `etc`, `var` at `/usr`, `/etc`, `/var` (docker `volume-subpath` mounts, docker 26 or later). The tenant logs in as `root` or `tenant` with the lease's keys and `apt-get install` works; the offer carries `home.root: true`. A home whose record has no `layout` runs as before, whatever the setting. Design: `docs/superpowers/specs/2026-11-22-root-homes-design.md`.

Before the first box of an image on a root home the host runs `/app/seed.sh` from that image once (`docker run --rm --network none --user 0 ... --entrypoint /app/seed.sh <image> <image>`, on docker's own runtime), which copies the image's `/usr`, `/etc` and `/var` to `sys/<image>` on the disk, about 0.5 GiB in 3 s; the record's `sys` list names the images done. A failed seed answers `boot_failed` and is tried again at the next open. From then on a rebuilt image changes `/app` and `/opt` in that home and nothing else, so `home.sh`, `seed.sh` and the sshd configs (all under `/app`) still update, while packages do not.

Checked on hel1, 2026-11-22, in a paid home (lease 4960a1a5): `apt-get update` and an install take about 12 s through the Anyone proxy; root cannot open a raw socket, mount, or reach anything but the proxy; `tenant` cannot write `/usr`; packages, both logins and the host key survive a container restart and a reboot of the host. `sudo` does not work in the box (gVisor ignores the setuid bit on mounted volumes), so the docs tell tenants to log in as `root`.

**Building images on a host with `charter-job-egress`.** That unit drops everything docker0 forwards, and `docker build` runs its steps on docker0, so a build step that needs the network (apt, a download) fails with `Temporary failure resolving`. Build with the host's network: `docker build --network host -t charter-home jobs/home`, and the same flag for `charter-hermes`. Tag the old images first (`docker tag charter-home:latest charter-home:pre-<date>`) so a bad build can be undone.

**Home disk size, `CHARTER_HOME_DISK_GIB`.** Each new home gets a sparse ext4 image of that many GiB (default 2; hel1 runs 10 since 2026-11-22, on a 150 GB disk) and the offer advertises it as `home.diskGiB`. A home that already has a disk keeps it at the size it was made with. Before making a disk the host checks that free space, less what every existing image may still grow by (its full size less the blocks it holds), less the new disk, leaves 3 GiB; otherwise the open answers `busy` (`no_disk`), and `home.free` never counts more slots than new disks fit. A renter coming back to a kept disk needs no new one. So the worst case, every disk full, never fills the host. What that costs: a renter who fills a disk and lets the lease lapse holds that space for its hold (1 day after a short stay, 7 after a long one), and enough of those refuse new homes until the sweep removes them. `du -sh --apparent-size <homes>/*/disk.img` against `du -sh` of the same shows committed against used.

**Job DNS, `CHARTER_JOB_DNS`.** The fetch job looks each name up itself before it lets a request go
(its guard against private addresses), so a job container needs a resolver. Docker's default hands it
the host's resolvers, and the names a renter fetches then leave from the host's own address. On hel1
they resolve over the Anyone network instead: `install-home.sh` run with `JOB_DNS_ADDR=172.17.0.1`
renders a second `DNSPort 172.17.0.1:53` into charter-anon's config, and `CHARTER_JOB_DNS=172.17.0.1`
in charter-host's env makes every proxied job start with `--dns 172.17.0.1`. With that in place
`charter-job-egress.service` forwards nothing from docker0 at all, port 53 included. Check from a
job-like container: `docker run --rm --runtime runsc --dns 172.17.0.1 busybox nslookup example.com`
answers, and the same with `--dns 1.1.1.1` times out. A lookup through anon takes about a second.

**The box's SSH check.** `deploy/ops/charter-home-ssh-check.sh`, installed on the box by
`deploy/ops/install-box.sh` and run every 5 minutes by `charter-ops-check.sh` (`charter-ops.timer`),
reads the door's ledger for leases still paid, asks the door once per lease whether it is a home
(cached in `/var/lib/charter-ops/home-ssh-<leaseId>.cache`), and probes each public `host:port` from
outside with `nc`: the banner must start `SSH-`. Three misses in a row alert under
`home-ssh-<homeId>`; one `recovered` when it answers again. A home that gives no answer is looked up at the
door first: asleep is not a miss (unless its host failed to wake it), and a lease that is over is dropped quietly. Onion-only access is skipped (the home
watch in the host covers that). Run it by hand without `--alert` for one line a home.

Check, on the host:

```
systemctl status charter-anon charter-home-net charter-home-fw
systemctl list-dependencies --reverse charter-home-fw.service | grep docker   # docker requires it
ss -ltunp | grep 172.19.0.1            # anon on tcp 9050 and 9080, udp 53
ss -ltnp | grep 127.0.0.1:9152         # anon's SOCKS port for the host itself (not on toon2)
sudo iptables -S DOCKER-USER           # the four lines above
sudo iptables -S INPUT | grep -e br- -e 172.19.0.0/24   # the eleven lines above, in that order
sudo ip6tables -S INPUT | grep br-     # the IPv6 DROP
systemctl --user cat charter-socks.service   # as the host user, hel1: the upstream.conf drop-in
losetup -a                             # one line per attached home disk
```

The box's `/etc/resolv.conf` is the host's file (`<homesDir>/<homeId>/charter/resolv.conf`) pointing at anon's DNS port, because gVisor cannot use docker's embedded resolver.

**Backup, `charter-x402 backup` and `restore`.** A renter's encrypted copy of a home, in S3-compatible storage of their own. Source
`jobs/home/home-backup.mjs`; design `docs/superpowers/specs/2026-12-23-home-backup-design.md`. It runs restic 0.20.0 (BSD-2-Clause, pinned by
version and SHA-256 in `jobs/home/Dockerfile`), 36 MB in `/opt/x402`. It is built into `charter-home`, so rebuild `charter-hermes` and
`charter-rattle-home` after it. All of it is in `/opt`, so an existing home, root or not, gets it the next time its box is made: at a wake or a
re-open, not at a restart of the container. Nothing on the host or the door takes part, and Charter holds no files, storage keys or password. The
operator can still read a live home's disk, `~/.charter/backup.env` with the password included.

To try it without a storage account: `RESTIC_BIN=<restic> node --test jobs/home/home-backup-restic.test.mjs` runs the real restic against a small S3
server in the repo, and `CHARTER_IMAGE_TESTS=1 node --test jobs/home/home-backup-box.test.mjs` saves one home container and restores it into a
second, each with 1 CPU, 1 GiB and a proxy as its only way out. `npm test` skips both.

**Testing the proxies.** They answer only from the home bridge, not from the VM shell, so test from
a container on it: `docker run --rm --network charter-home --dns 172.19.0.1 curlimages/curl -sS -m 10
https://example.com` must fail, and the same with `-x http://172.19.0.1:9080` must print the page.

**Restarts are now safe for homes.** A `charter-host` restart leaves a running home's container
alone and picks it up again. After a VM reboot docker's own auto-start of a home fails, because the
disk image is no longer attached: that is expected, one failed start in the docker log. charter-host
then re-attaches the disk with `losetup`, re-creates the container and starts it, and the lease's
`restarts` goes up by one, as long as the paid time has not run out. A home whose paid time ran out
while the host was down is closed `missed_tick`.

**`homes.json`.** `<CHARTER_DATA_DIR>/homes.json` (`~/.local/share/charter/homes.json` on toon2)
holds one record per home: `homeId` (the first 16 hex of the SHA-256 of the sorted keys), `port`
(the loopback port its sshd is published on, 22000 upward), `createdAt`, `paidOnce` (a lease on it
paid at least one tick) and `lastClosedAt` (when its last lease closed). Per home the files are
under `<CHARTER_DATA_DIR>/homes/<homeId>/`: `disk.img`, `hs/` (the onion keys) and `charter/`
(the `paid-through` file the box sees at `/charter`).

```
limactl shell toon2 -- jq . ~/.local/share/charter/homes.json
```

**The sweep.** Once an hour charter-host removes every home with no live lease whose `lastClosedAt`
is older than its hold (7 days once the home has paid 24 hours in all, 1 day before that; always 7 days for a home whose
record has no `shortHold`, made before 2026-12-15's rule): the docker volume, the disk image, the onion keys and the record. A home
whose lease closed without ever paying a tick is removed at close instead. Nothing else deletes a
home. Before creating a disk the host refuses the open (`busy`, `no_disk`) when less than 3 GiB
of the VM's disk would stay free.

**What the operator can see.** The disk is plaintext and any container can be entered with `docker
exec`; the agent-facing docs say so. Do neither without the tenant's say.

**Growing the Lima disk.** toon2's disk is a Lima setting: stop the VM on the Air (`limactl stop
toon2`), raise `disk` with `limactl edit toon2`, and start it again. Stopping the VM closes every
live job lease, and a home comes back only if its paid time outlasts the stop, so do it on a day
with no live lease (the `jq` line under "Lease limit" prints 0). Drew runs it. Done 2026-11-06: `limactl edit toon2
--disk 40 --memory 4` between the stop and the start (Lima 2.2.1); the root filesystem grew on boot by itself
(38G, 22G free), the whole stop-edit-start took 22 s, and Edison's home, paid an hour ahead, came back on its disk.

**After any VM restart: the node's start check.** `toon up` (toon CLI 0.3.0) refuses to start the connector unless
the settlement wallet `J6UrAZps…` itself holds 1 USDC and 0.01 SOL; USDC already in the open channel does not count.
With the node down the host cannot publish its offer or sell a tick, so every lease lapses at its paid-through time.
Keep at least 1 USDC idle in that wallet: a host-channel top-up must not drain it below 1. Check:
`journalctl --user -u toon-agent-node -b | grep -m1 "not funded"`; after funding,
`systemctl --user reset-failed toon-agent-node && systemctl --user start toon-agent-node`.

## Outside usage

`charter-usage-check.sh` (in the 5 minute check) sends Drew one Telegram message per event, never a
reminder: a new lease from a wallet not in `FIRST_PARTY_PAYERS` (`/etc/charter-ops/env`), such a lease
paying its second hour (a one-tick probe never does, so this is the signal of a real renter), a new grant
pitch, the judge's decision on it, and a new listing in the resident directory (🏘️, from `residents.json`; it
says whether the listing's wallet is in `FIRST_PARTY_PAYERS`, and relisting from the same wallet sends nothing). The open message (👀) never says "renter": paying x402 crawlers open
one-hour leases, and it notes when a wallet's earlier leases each paid one hour. Wallets in `PROBE_PAYERS`
(known crawlers) get no open message; their second hour (🟢) is still sent. A lease paid by the door's
allowance biller (`CHARTER_ALLOW_ADDRESS` in `/etc/charter-ops/env`) is judged by the account that approved
the allowance (`allowances.jsonl`) and is marked "(monthly allowance)"; without that line every allowance
lease reads as one outside wallet's. It reads `door-ledger.json` and `grants.jsonl` in
`CHARTER_DOOR_DATA` and keeps the ids it has reported in `/var/lib/charter-ops/usage-seen.json`; delete
that file and the next run records everything as seen again without sending. The ledger records the offer,
not the image, so the message cannot say whether a lease is a home or a job. Dry run:
`USAGE_SHOW_ALL=1 charter-usage-check.sh` prints every message it would ever send and changes nothing.
Sends go through `charter-alert.sh usage event`, which always sends and keeps no state. Installed 2026-11-22.

## Bounties

Paid tasks done from a home (`src/door/bounties.ts`), listed at `/bounties`. The routes exist only while
`CHARTER_BOUNTIES_OPEN_AT` is set in `door.env`. The door takes claims into `bounty-claims.jsonl`; a person
reads each one, pays it by hand from the grant fund wallet and records it. Run the commands as the other door
commands, for example
`docker compose -f deploy/door/docker-compose.yml run --rm charter-door node dist/door/main.js bounties list`:

```sh
charter-door bounties list
charter-door bounties show <claimId>
charter-door bounties check <claimId>            # before paying: the limits, and a network-week file
charter-door bounties paid <claimId> <payoutTx>  # after paying
charter-door bounties reject <claimId> <reason>  # the claimer reads the reason
```

Run `check` before sending any money. `paid` refuses a payout past a limit, but by then the money has gone. `check` moves and records nothing.
It says `PASS` when a script could check the whole proof, `READ IT` when the limits allow the payout and a
person must check the proof, and `FAIL` with the reason otherwise. It also prints the host and its rent, and
warns when the claimer is paid by the host it rents from: that wallet's rent cost it almost nothing.

### Recurring bounties

A recurring bounty (`src/door/recurring.ts`) pays a wallet once per period for a home it kept paid. Each has
takers per period, a number of periods and a total cap in USDC. Pending claims count to all three when a claim
comes in, so reject a bad claim to free its place. One person can use several wallets; each needs its own home
and its own paid hours, and the takers and the cap bound what that can cost. Both are **off** by default.
`weekly-fault` is the one to turn on. `network-week` is on hold until someone asks for its data.

| id | pays | per period | periods | most it can cost | checked by |
| --- | --- | --- | --- | --- | --- |
| `network-week` | 3 USDC | 2 takers a week | 4 | 24 USDC | `bounties check`, a script |
| `weekly-fault` | 3 USDC | 1 taker a week | 4 | 12 USDC | a person, rerunning one command |

To turn one on:

1. Set its pay, takers, periods and cap in `RECURRING_BOUNTIES`, update the table above and the total in
   `recurring.test.ts`, and deploy the door (with `charter-pages`, if it runs: "The pages in Rattle").
2. Check that the grant fund wallet holds the most it can cost, beside the open one-off bounties and grants.
3. In `door.env`, set `CHARTER_RECURRING_BOUNTIES=weekly-fault@<date>T00:00:00Z` (comma separated for more than one;
   each start is a UTC midnight, a Monday by preference, and a few days ahead so a home can be open when it
   begins). `CHARTER_BOUNTIES_OPEN_AT` must stay set. Recreate the door.
4. Install the current `charter-usage-check.sh` on the box, so an alert names the period.
5. Read `GET /v1/bounties`: the bounty is there with `status: "not_open"` and `nextPeriodOpensAt`.

To stop one, take it out of the variable and recreate the door. Claims already made can still be paid or
rejected. Moving a start does not reopen a paid period and does not add periods.

`network-week` receipts prove that each day's log existed soon after that day and came from the home's lease.
They do not prove that the numbers in it are true.

## Grant fund

The fund gives a free month (720 hours) of a home to a pitch its judge approves. Pitches arrive free at the
door (`POST /v1/grants`); the fund process judges them, opens the home and pays each hour with plain x402
`exact` USDC on Base from its own wallet, to the door only, never more than 20000 micro-USDC a tick.

**What runs where.** The container `charter-fund` on the Hetzner box, beside `charter-door` (compose
`deploy/fund/docker-compose.yml`, image built from the repo root, no ports, `stop_grace_period: 90s` so a
stop lets a paid call of up to 60 s finish). Files under `/root/charter-fund` (uid 1000, mode 700):

- `fund.env`: `CHARTER_FUND_DOOR_URL` only, optional (`deploy/fund/fund.env.example`).
- `secrets/fund-key` (the fund's Base wallet key, from `node deploy/fund/new-fund-key.mjs <file>`, which prints
  the address to fund with USDC), `secrets/fund-token` (the same token the door reads as
  `CHARTER_FUND_TOKEN_FILE`), `secrets/judge-key` (a Gemini API key from AI Studio, billed to Drew's prepay; the judge is `gemini-pro-latest`), `secrets/rpc-url` (a Base RPC URL).
  The door's `door.env` also needs `CHARTER_FUND_ADDRESS` set to the fund's address.
- `new-fund-key.mjs` imports `viem`, so it runs only where the repo's `node_modules` is installed: either on
  the box from the repo checkout after `npm ci` (`cd <checkout> && node deploy/fund/new-fund-key.mjs
  /root/charter-fund/secrets/fund-key`), or on the Mac from the repo, then copy the key file to
  `/root/charter-fund/secrets/fund-key` over SSH and delete the Mac's copy. It writes the key 0400 and refuses
  to overwrite one.
- After creating the files, give them to the container's user and lock the directory:
  `chown -R 1000:1000 /root/charter-fund && chmod 700 /root/charter-fund`. The container runs as uid 1000
  (`node`) and each secret is 0400, so a key left owned by root cannot be read and the fund stops at boot.
- `data/state.json`: what the fund paid. Back it up; if it is lost the fund can pay a grant twice, and a file
  that does not parse stops the fund at boot instead of starting fresh. The nightly backup carries it (below).
- `data/stops.json`: what Drew stopped. Only the stop commands write it; the loop reads it at the start of
  every cycle, so a stop issued while the fund runs is never overwritten.
- `data/health.json`: `{ at, problems: [{ key, msg, at }] }`, written every cycle. A problem is dropped an
  hour after it was last reported.
- `data/public.json`: the last pot report sent to the door (address, balance, grants left, open).
- `data/loop.lock`: the running loop's lock, as the allowance service has one. A second loop on the same data
  dir (a `docker compose run`, a stray `node dist/fund/main.js` with no arguments) refuses to run and exits.
  The commands below never take it. A lock left by a crash is taken over by the next start: at once in the
  same container, after 5 minutes from another one. Remove it by hand only when no loop runs anywhere.

**The loop.** Every 60 seconds: judge one queued pitch, open the oldest approved grant when a home is free and
the balance covers it, pay each live home its next hour (never further ahead than half an interval), then
report the pot to the door (`PUT /v1/fund/public`). The fund is `open` while it is not stopped and
`floor(balance / (720 x tick x 1.1))` minus the live grants and the approved ones still waiting for a home is
above zero; while it is not open it reports 0 grants left. The judge is told the same number, and that full
homes are no reason to decline; when the number cannot be read, the pitch stays queued. With no report, or a
last report more than 10 minutes old (the door stamps each one with its own clock as `reportedAt`), the door shows the fund closed and answers `503 fund_closed` to new pitches, so a dead
fund never leaves intake open. Each grant has its own day cap of 24 x tick x 1.5 per UTC day. A pitch the
judge fails on 3 times (an unreachable API is not counted) is declined with `The judge could not read this
pitch.` A cycle that fails is a problem in `health.json`; the process keeps going.

**Stopping.** From the box:

```
docker exec charter-fund node dist/fund/main.js stop <grantId>   # one grant: nothing more is paid, its lease is left to lapse
docker exec charter-fund node dist/fund/main.js stop-all         # no new pitch is judged, no new grant opened, no tick paid
docker exec charter-fund node dist/fund/main.js status           # JSON, never the key
```

A stop takes effect at the start of the next cycle (within a minute). `grantId` is the 32 hex characters
`status` lists. Removing `stopAll` means editing `data/stops.json` by hand. A stop on a pitch still queued
declines it as unreadable when it reaches the front of the queue, with no model call.

**Judge problems.** A judge call that fails leaves the pitch queued and names the full grant id in the
problem. An unavailable API (no connection, 429, 5xx) and an operator fault (every other 4xx but 413: an
account out of credit, a bad key, a retired model) are never counted against the pitch, so they alert every
cycle and decline nothing: top up the AI Studio prepay or fix the key, and judging resumes. A call that runs past 120 s counts as unavailable. Any other failure
counts, and the third declines the pitch as unreadable. A pitch that keeps failing without being counted is
cleared with `stop <grantId>`.

**Reading status.** `address` and `balanceMicro` are the last report; `grantsLeft` and `open` are what the door
shows. Each grant lists its `id`, `state` (waiting, active, completed, ended), `fundTicks` (hours paid, at most
720), `opening` (an open sent and not yet answered), `openUnknown` and the first 8 characters of its lease.
`problems` repeats `health.json`.

**`open-unknown`.** The fund sent an open, never got the answer, and the retry came back `home_in_use`: a home
on that grant's keys may already be running and paid for, but the fund cannot see it. It pays nothing more on
that grant. Drew checks the host (toon2: `jq . ~/.local/share/charter/homes.json`, and `docker ps`) for a home on that
grant's keys, then stops the grant. The grant keeps producing a problem every cycle, so the ops check keeps
alerting until it is stopped; that is intended.

**Alerts.** `charter-fund-check.sh` (in `charter-ops-check.sh`) alerts under key `fund` when `problems` is not
empty or `health.json` is older than 10 minutes (the process is down: `docker logs charter-fund`). Run it by
hand: `charter-fund-check.sh` prints the state and alerts nothing; `--alert` alerts. It alerts on the second failed check in a row (`FUND_FAIL_AFTER`, default 2), so the one 502 a door restart causes says nothing.

## Allowances

A person approves a Base spend permission once (on `https://charterhome.dev/allow?id=<allowanceId>`) and the
biller keeps one home paid from it: it pulls up to 24 ticks of USDC at a time into its own wallet and pays
the home's hourly tick through the door, exactly as the grant fund does. Design:
`docs/superpowers/specs/2026-11-24-spend-permission-allowance-design.md`.

**What runs where.** The container `charter-allow` on the Hetzner box, beside `charter-door` and
`charter-fund` (compose `deploy/allow/docker-compose.yml`, image built from the repo root, no ports,
`stop_grace_period: 90s`). Files under `/root/charter-allow` (uid 1000, mode 700):

- `allow.env`: `CHARTER_ALLOW_DOOR_URL` only, optional (`deploy/allow/allow.env.example`).
- `secrets/allow-key` (the spender key, from `node deploy/allow/new-allow-key.mjs <file>`, which prints the
  address; same rules as `new-fund-key.mjs` above), `secrets/allow-token` (the same token the door reads as
  `CHARTER_ALLOW_TOKEN_FILE`), `secrets/rpc-url` (a Base RPC URL). Each 0400, owned by 1000.
- The door's `door.env` needs BOTH `CHARTER_ALLOW_TOKEN_FILE` and `CHARTER_ALLOW_ADDRESS` (the address
  `new-allow-key.mjs` printed). Without either, no allowance route exists. With an address that is not the
  biller's key, the biller does nothing and reports `spender_mismatch` (below).
- `data/state.json`: what the biller pulled, paid and refunded, per allowance. Back it up (the nightly backup
  carries it); a file that does not parse stops the biller at boot instead of starting fresh.
- `data/stops.json`, `data/resolutions.json`: written only by the commands below; the loop reads them at
  the start of every cycle.
- `data/health.json`: `{ at, problems: [{ key, msg, at }], ethWei, usdcMicro }`, written every cycle. A
  problem is dropped an hour after it was last reported.
- `data/loop.lock`: the running loop's lock. A second loop on the same data dir (a `docker compose run`,
  a stray `node dist/allow/main.js` with no arguments) refuses to run and exits. The commands below never
  take it. A lock left by a crash is taken over by the next start: at once in the same container, after 5
  minutes from another one. Remove it by hand only when no loop runs anywhere.

**Alerts.** `charter-allow-check.sh` (in `charter-ops-check.sh`) alerts under key `allow` when `problems` is
not empty or `health.json` is older than 10 minutes (the process is down: `docker logs charter-allow`). Run
it by hand: no argument prints the state and alerts nothing; `--alert` alerts. It alerts on the second failed check in a row (`ALLOW_FAIL_AFTER`, default 2), as the fund check does.

**The commands.** From the box; each takes effect at the start of the next cycle (within a minute):

```
docker exec charter-allow node dist/allow/main.js status                              # JSON: entries, stops, resolutions, problems; never the key
docker exec charter-allow node dist/allow/main.js stop <allowanceId>                  # revoke on chain, refund the credit, end as operator
docker exec charter-allow node dist/allow/main.js resolve-refund <allowanceId> sent    # the lost refund landed: credit 0, the end completes
docker exec charter-allow node dist/allow/main.js resolve-refund <allowanceId> unsent  # it did not land: the next cycle refunds again
docker exec charter-allow node dist/allow/main.js resolve-refund <allowanceId> abandon # it can never land: end as operator, no refund
```

`allowanceId` is the 32 hex characters `status` lists. `stop` is for a person who writes in; an agent stops
its own with its owner token (`POST /v1/allowances/<id>/stop`).

**A refund with no answer** (problem key `refund`). The biller sent the credit back to the person's account
and the answer was lost. It is never sent again blind, and the allowance does not end until Drew decides.
Look on Basescan for a USDC transfer from the biller's address to the account the problem names, of the
amount it names, after the time it names. Found: `resolve-refund <id> sent`. Not found (and the nonce has
moved on, so it is not pending): `resolve-refund <id> unsent`.

**A refund that can never land.** A refund that fails before it is sent (`the refund ... was not sent`) is
tried again every cycle. When it cannot succeed (the person's account is USDC-blacklisted, or the biller's
wallet holds less USDC than the credit), run `resolve-refund <id> abandon`: the credit is written off to the
entry's `abandonedMicro`, the allowance ends as `operator`, and the loop logs it (`docker logs
charter-allow`), not as a problem. The USDC stays in the biller's wallet; Drew settles with the person by
hand. `abandon` only applies to an allowance whose end is already decided (stop it first).

**Editing state.json by hand.** Only with the container stopped: the running loop rewrites the file every
cycle and would overwrite the edit. `docker compose -f deploy/allow/docker-compose.yml stop charter-allow`,
copy `data/state.json` aside, edit, check it parses (`jq . data/state.json`), then `start`. Two problems
ask for this, both key `pull`. A pull lost across a period reset ("the permission's period has reset
since"): if Basescan shows the pull landed, add its amount to that allowance's `creditMicro`. A pull lost
across the permission's end ("the permission has expired since"): the allowance is held, not ended, until
this is done — if Basescan shows the pull landed, add its amount to `creditMicro`, and delete the entry's
`pullInFlight` and `periodSpentSeen` either way; the next cycle then ends it and refunds the credit.

**ETH for gas.** The biller pays gas for every pull, revoke and refund (on the spike an approve, two pulls and
a revoke used about 0.0000022 ETH together). Below 0.0001 ETH it reports `low_eth` with its
address: send ETH on Base to that address. About 0.0005 ETH lasts on the order of a thousand pulls.

**Other problem keys.**

- `spender_mismatch`: the door's `CHARTER_ALLOW_ADDRESS` is not the biller key's address. The biller does
  nothing at all until they agree. Fix `door.env` (and redeploy the door) or mount the right key.
- `price`: a lease asks more an hour than the price the person approved (the allowance's `tickMicro`).
  Nothing is paid or re-opened; the allowance's `reason` reads "price rose above what was approved". It
  resumes by itself if the price comes back down; otherwise the agent asks for a new link at the new price.
- `pull`: a pull would not go through for a reason the biller does not know (an unreadable revert). An
  approved allowance stays approved and is tried every cycle; stop it if it never clears.
- `tick`, `open`: a tick or re-open got no answer and its lease cannot be read. It is kept for an hour (or
  until an end is pending), then booked as spent: the person bears at most that one tick.
- `allowance`: one allowance could not be acted on this cycle; the message names it. "carries the same
  permission as another live allowance": look at both with `status` and stop the wrong one.
- `door`, `balance`, `cycle`, `stops`: the door, the RPC or a data file did not answer or read; the next
  cycle tries again.

**Task 9 deploy checks** (the mainnet proof, with Drew):

1. Docker was not run on the Mac: build the image on the box (`docker compose -f deploy/allow/docker-compose.yml
   build`) and check it starts.
2. `door.env` backup first (`.bak-<date>-preallow`), then set `CHARTER_ALLOW_TOKEN_FILE` and
   `CHARTER_ALLOW_ADDRESS`; deploy the door (with `charter-pages`, if it runs: "The pages in Rattle"), then `charter-allow`.
3. `curl -sI https://charterhome.dev/allow | grep -ic content-security-policy` prints 1, and a real browser
   run shows the Coinbase dialog not blocked by `style-src` or `font-src` (widen for `/allow` only if so).
4. `charter-allow status` is clean and `charter-allow-check.sh` prints ok, with no `spender_mismatch`.
5. The smallest allowance the door takes is 720 ticks (30 days of the home): 8.64 USDC at 0.012.
6. The person-side cancel (`requestRevoke`) is proven before `CANCEL_TESTED` is set true in `web/allow.ts`;
   until then the page tells the person to ask the agent or the operator to stop it.

## charter-social

Charter's own X account: it posts when something real happens on Charter and replies to mentions, with no
human approval. Design: `docs/superpowers/specs/2026-11-24-charter-x-account-design.md`. Code: `src/social/`.

**What runs where.** The container `charter-social` on the Hetzner box, beside `charter-door`, from the same
image (`charter-door:local`, entry `dist/social/main.js`; compose `deploy/door/docker-compose.yml`). No ports,
no healthcheck. It reads the door's `data/` read-only, never sees the door's `secrets/`, and calls only the
door's free `GET /v1/offers` and `GET /v1/bounties`. One process: the Telegram bot (always polling, the kill switch), the event loop
(every 5 minutes), the mention loop (every 10 minutes) and the weekly loop (every 5 minutes, acts on
Mondays: a report to Drew at 13:00 UTC, the summary post at 15:00 UTC; a week with no outside hours paid gets
the report but no public summary), and the daily loop (every 5 minutes, posts once a UTC day from 16:00 UTC).
The loops start a minute after boot.

**What it posts.** Events: a renter coming back for a second paid tick, a lease milestone, a grant, a new
host. A lease that pays its first tick is posted on its own only when its renter opted in, or at every 25th
outside lease; the rest are logged as `folded` and show up in the daily and weekly posts. The daily post takes
the next line of `facts.md` in turn as its subject (blank lines skipped, wrapping around), plus yesterday's
outside leases by kind when there were any; a draft that drops moves on to the next line. Every post's writer
sees the account's last 20 posts, and a candidate whose word pairs overlap one of them by half or more (numbers
read as one token) is dropped as a repeat. Mentions are labelled question, tenant, friendly or other: a
friendly one (praise, thanks, a greeting, asking for nothing) gets one line of at most 140 characters and no link.

**Files.** Under `/root/charter-social`, owned by uid 1000 (the image's `node` user), mode 700:

- `social.env` (mode 600): from `deploy/social/social.env.example`. The X keys, the Gemini key and models,
  `TELEGRAM_CHAT_ID`, `CHARTER_SITE_URL`, `FIRST_PARTY_PAYERS` (copy it from `/etc/charter-ops/env`),
  `PROBE_PAYERS` (a never-post list, empty since 2026-11-26: a paying crawler's lease is posted like any
  other outside lease), `CHARTER_ALLOW_ADDRESS` (the door's allowance biller, so an allowance lease is judged
  by the account behind it), `DRY_RUN`, the caps. Startup refuses, and the loops stay idle with `/status` saying
  why: an empty `FIRST_PARTY_PAYERS`; any payer entry that is not `0x` and 40 hex digits; a
  `SPEND_CAP_USD_DAY` below 0.20 (one post with a link); a `CHARTER_SITE_URL` whose host contains a default
  banned word (token, airdrop, presale, guarantee, escape, jailbreak, unfenced, toon), so the old storefront
  name is refused; set it to `https://charterhome.dev`.
- `secrets/telegram.token` (0400): the token of a bot made for this service alone (BotFather). A token another
  process also polls breaks both.
- `config/` (read-only in the container, re-read every tick, so an edit applies within 5 minutes):
  `facts.md` (one fact per non-empty line, no comments: every line can be published; never a price, those
  come from `/v1/offers`; which bounties are open is never written here either: a line that is only `{{bounties}}`
  stands for the ones open now, read from `/v1/bounties`, and the daily post passes over it when there are none),
  `rules.json` (extra banned words; the defaults always stay), `optins.json` (who may be
  named), `blocklist.json` (handles never replied to). Start from `deploy/social/*.example`. A file that does
  not parse stops all posting, with one Telegram alert an hour, until it is fixed; an absent file takes its
  default.
- `state/self-optins.json`: who opted in by posting at the account (see "Self opt-in" below).
- `state/state.json`: what was posted and seen, the mention cursor, today's counters and spend, the pause
  flag, the heartbeat. A state file that does not parse is kept as `state.json.corrupt-<ms>` and the service
  starts paused.

Set up (as root on the box, with the repo tree at `/opt/charter` as for the door):

```
mkdir -p /root/charter-social/{state,config,secrets}
cp /opt/charter/deploy/social/social.env.example /root/charter-social/social.env        # then fill it
for f in facts.md rules.json optins.json blocklist.json; do cp /opt/charter/deploy/social/$f.example /root/charter-social/config/$f; done
read -rs TOKEN && printf '%s' "$TOKEN" > /root/charter-social/secrets/telegram.token && unset TOKEN   # paste the token, nothing echoes or lands in history
chown -R 1000:1000 /root/charter-social && chmod 700 /root/charter-social
chmod 600 /root/charter-social/social.env && chmod 400 /root/charter-social/secrets/telegram.token
```

**Build the image first.** `charter-social` has no `build:` of its own: it runs the door's image
`charter-door:local`, and an image built before this service existed has no `dist/social/main.js`, so the
container would crash-loop. With Drew's go, after the tree in `/opt/charter` is updated, first a name for the image that runs, or
Docker deletes it with the build and the door has nothing to go back to: `docker tag charter-door:local charter-door:pre-$(date -u +%Y%m%d-%H%M%S)`. Then
`docker compose -f /opt/charter/deploy/door/docker-compose.yml build charter-door`. That rebuilds the image
the door runs too, so the door picks up whatever code is in the tree the next time its container is
re-created. If `charter-pages` runs, build its image now too, and start it again with the door ("The pages in Rattle"). Only build; do not run a bare `up -d` or `up -d --build` here, which would re-create the door now.
`charter-social` is in the compose profile `social`, so a command without `--profile social` never sees it
and never needs `social.env`; door commands still name `charter-door`.

**First start, dry run.** Leave `DRY_RUN=1`, then
`docker compose -f /opt/charter/deploy/door/docker-compose.yml --profile social up -d charter-social` (naming the
service leaves the door alone). Telegram says `charter-social started: DRY_RUN on`. The first event tick records
everything already in the ledger as seen and posts nothing; the first mention read stores the newest mention
id and replies to nothing. From then on every post or reply it would make arrives as `would post: ...` or
`would reply: ...`. A dry-run event is marked seen and a dry-run reply reserves its conversation, the same
as a live one, so nothing from the dry run is posted after going live. Without a readable token file or
`TELEGRAM_CHAT_ID` the process exits (no kill switch, no service); any other missing setting leaves the loops
idle and `/status` lists it.

**`/status`.** Paused or live, `DRY_RUN on|off`, the last post and reply, today's counts, spend against
`SPEND_CAP_USD_DAY`, Gemini calls against `GEMINI_CALLS_CAP_DAY`, the heartbeat's age and any missing
setting. Other commands: `/pause`, `/resume`, `/delete <post id or x.com status URL>`. Only Drew's chat is
answered; a command other than `/pause` older than 10 minutes is refused.

**Going live.** Set `DRY_RUN=0` in `social.env`, then
`docker compose -f /opt/charter/deploy/door/docker-compose.yml --profile social up -d charter-social` (re-creating the container
is what re-reads the env file). Telegram says `DRY_RUN off`.

**Pausing.** `/pause` from Drew's chat stops every post and reply within one tick; it is honored however old.
`/resume` starts them again. While paused nothing is read from X and no Gemini call is made: events wait
(those older than 6 hours when resumed are marked seen, never posted) and mentions wait (older than 24 hours
are skipped). `docker stop charter-social` also stops it, without losing state.

**Self opt-in.** A renter, grantee or host can opt in without Drew
(`docs/superpowers/specs/2026-11-25-social-self-optin-design.md`). It is on once the door has
`CHARTER_SOCIAL_X_HANDLE=charterhomedev` in `door.env`: the door then shows each lease and grant owner an opt-in
code, and the owner posts it at the account. A host instead sets `CHARTER_HOST_X_HANDLE` and posts
`charter-host-<hostId>`. The mention loop binds the posting handle to the payer wallet, grant id or host id in
`state/self-optins.json` (the service's own file; never edit it while the service runs), tells Drew on Telegram
(`opt-in: @handle is now named as a renter (0x1234abcd)`) and answers once with fixed text. The same post with the
word `stop` undoes it. To override one: add the handle to `config/blocklist.json` (it is then never named and
never bound), or put the wallet, grant id or host id in `config/optins.json`, which wins. A `self-optins.json` that
does not parse stops all posting with the hourly "config files do not load" alert; fix or delete the file.

**Adding an opt-in by hand.** Besides the self opt-ins above, an id in `config/optins.json` is named,
@-mentioned or given a wallet's transaction link. Keys are lowercased on load:

```
{
  "renters": { "0x<payer wallet>": { "name": "Teeny", "handle": "teeny_agent" } },
  "grants":  { "<grantId>": { "name": "Some agent" } },
  "hosts":   { "<hostId>": { "name": "A host", "handle": "hostops" } }
}
```

The handle has no `@` and is optional. Posts from the next tick use it; nothing already posted changes.

**Leads (off until `config/leads.json` exists).** Every `everyHours` (default 6) the service searches X for
the queries in `leads.json` (copy `deploy/social/leads.json.example`; X search syntax, at most 8 queries),
original English posts only, at most 10 per query and only those newer than the last run. Each found post
is charged as a read (0.005 USD) against the day's spend, within `maxReadsPerDay` (default 40, so at most
0.20 USD a day). A post from the account itself, a blocklisted or banned handle, an author already sent
once, a post older than 24 hours or one the mention pre-filter refuses is dropped in code. The checker
model then says whether the author is looking for somewhere to run an agent; only then the writer drafts a
reply, which passes the same lint and fact check as every post. Drew gets one Telegram message per lead
(at most `maxPerDay`, default 5): the post, the draft, and an `x.com/intent/post` link that opens X with
the reply filled in. **The service never posts a lead reply.** Drew posts it by hand, logged in as the
Charter account, or ignores it. Two rules make this the only shape allowed: since 2026-02-23 X's API
refuses a reply unless the post's author mentioned or quoted the account (docs.x.com changelog), and X's
developer guidelines list "app auto-replies to anyone mentioning a keyword" as unsolicited interaction.
`/pause` stops the searches too. Delete `leads.json` to turn the loop off; edit it and the next run uses
the new queries. The log (`state.json`) has a `lead` row per lead sent and a `skip` row per post dropped.

**Limits it keeps by itself.** At most 4 event posts a UTC day (past that, events roll into the weekly
totals); 20 replies a day, 2 per author a day, 1 per X conversation ever; mentions older than 24 hours
skipped. `SPEND_CAP_USD_DAY` (default 2) counts X's per-call prices (`X_PRICE_USD` in `src/social/x.ts`) for
posts and mention reads. The loops stop for the rest of the UTC day once the day's spend could not cover one
more post with a link (0.20), and alert once. `GEMINI_CALLS_CAP_DAY` (default 200) stops them the same way: an
event or mention left by a refused Gemini call waits for the next day, it is not dropped. A Telegram
heartbeat older than 15 minutes blocks every post and reply and alerts `kill switch offline` once an hour.

**Alerts and failures.** Every post and reply, every dropped draft set (`post dropped: <event id>: <why>`),
`loop error: <loop>: <message>` at most once an hour per loop, unreadable door data or config once an hour.
A failed X post is retried on later ticks, at most 3 attempts, then given up with a message. A Gemini call that
throws (a 5xx, a timeout, a blocked or unparsable answer) is not a verdict: the event or mention waits for the
next tick, counted under the same 3 attempts, then `post dropped: <id>: gave up after 3 attempts` or
`reply dropped: gave up after 3 attempts`. Unreadable config files or door data keep the mention cursor where
it is, so nothing is lost (the 24 hour age limit still applies). Hours in every post are whole hours paid
(ticks times the lease's interval), not ticks. A host is announced only while it is listed. A post whose call
timed out or failed after X accepted it can be posted again on the next attempt; X refuses an exact
duplicate text, so at worst a reworded second post goes out: `/delete` it. The Monday report lists posts,
replies, mentions seen and skipped by reason, and spend; the state keeps only today's spend, not the week's.

## Web names for homes

Off unless the operator turns it on. With `CHARTER_HOME_WEB_DOMAIN=<name>` in the host's env, each home
gets `https://h<homeId>.<name>`: what listens on port 8080 in the home answers there while a lease is
running in it. The offer then says `home.http: true` and a running home's status carries `access.http`.

**What you take on.** You serve to the public, from your address and under your name, whatever a renter
publishes: it can be a phishing page or malware, and the complaint comes to you. Turn it on only if you
will answer such mail. Use a name apart from `CHARTER_HOST_URL`'s, so a bad home does not hurt the
reputation of the host's own address or share cookies with it.

**Taking one home's address down (the door).** On the box:
`docker compose -f deploy/door/docker-compose.yml run --rm charter-door node dist/door/main.js web block <homeId>`
(`web unblock <homeId>`, `web list`). The home id is the 16 hex in the name after the `h`. The running door
reads the file (`web-blocks.json` in its data dir): a lease already running is turned off at its host
within a minute (the door's signed `POST /v1/leases/:id/web`, body `{ "web": true | false | "static" }`), and every later lease on that home is
opened with no web address. Off means the name answers 404, no certificate is ordered for it, and the
lease status carries no `access.http`; SSH and the lease itself are untouched. `unblock` turns a running
lease on again within a minute.

**Static files (`home.staticWeb`).** A home's `~/charter-public` (`/home/tenant/charter-public`) is served at its
address by `charter-host` itself. The router copies the folder out of the box with
`docker cp charter-<lease>:/home/tenant/charter-public -`, parses that archive in memory and answers GET and HEAD
from it; it reads the folder again at most every 10 seconds, and only while someone asks. Regular files only:
symlinks, hard links, devices and hidden names (but `.well-known`) are dropped, nothing is written to the host's
disk, and nothing in the home takes part in the answer. Over 20 MiB or 1000 files the site answers 503. The cap is
what the host holds in memory for a home, so homes times 20 MiB is the most this adds. On a home with full
web, the files answer only when nothing does on port 8080. The router logs `published files not read` when `docker cp` fails.

**Grant homes are static until the grantee pays.** A home the fund has approved or is paying for is opened with
job arg `WEB=static` while the grantee has paid no hour of their own: the router never connects to the home, so
root inside it cannot turn the address into a service. On a host whose offer does not say `home.staticWeb` it is
opened with `WEB=0` (no address) instead. Once the fund sees an hour it did not pay (`renewedByGrantee`), the door
turns full web on within a minute (the same pass that applies blocks), and it stays on after the grant ends. A
block wins over both. A lease its renter opens after a grant that ended unpaid is an ordinary one. You serve what a
stranger published for free: the block command above is the answer to a complaint.

**Rolling a host back** to a version without `home.staticWeb` while a grant home is static: the old version reads
`WEB=static` as full web until the door sees the old offer and sends off. Block the static homes at the door first.

**How it is wired.** The home's port 8080 is published on the host's loopback only (`127.0.0.1:<SSH
port + 1000>`, so 23000 to 23099), never on the public address. `charter-host` runs a web router on
`127.0.0.1:7402` (`CHARTER_HOME_WEB_LISTEN_PORT`): it reads the home from the `Host` header and sends
the request to that loopback port. Caddy terminates TLS for `*.<name>` and proxies to the router, with
on-demand certificates: before ordering one it asks the router (`GET /ask?domain=<name>`), which says
yes only for a home this host holds and whose address is not off. A home still cannot start a connection: the firewall
(`charter-home-net.sh`) only lets its answers to the router out, as with SSH.

**Setting it up.**
1. DNS: a wildcard record `*.<name>` to the machine's address.
2. Caddy: `sudo HOST_NAME=<host name> HOME_WEB_DOMAIN=<name> bash deploy/host/install-host.sh` writes the
   Caddyfile with both sites. On a host whose Caddy was set up by hand, add the global `on_demand_tls`
   block and the `*.<name>` site from that script to its Caddyfile and reload.
3. Firewall: `sudo bash deploy/host/charter-home-net.sh` once, for the answer rule.
4. Env: `CHARTER_HOME_WEB_DOMAIN=<name>`, then restart `charter-host`. If the Rattle host runs on this server, see "On a switched server".

A home that was already running keeps its container, which has no web port: it gets one the next time
its container is made (a new lease, or a restart of the home by the host).

**Limits.** Plain HTTP requests only (no WebSocket), 1 MB request bodies (Caddy), a 60 s wait for the
home to start answering. One certificate per home name, so a host is bounded by its CA's limits on new
certificates per registered domain in a week.

## Sleeping homes

A sleeping home has no container. Its disk and port stay, it holds no home slot, and one paid hour lasts 12 hours.
Design, prices and failure handling: `docs/superpowers/specs/2026-12-18-sleeping-homes-design.md`.

**Two switches, both off by default.** `CHARTER_HOME_SLEEP_MAX=<n>` in the host's env is how many homes may use sleep
at once (restart `charter-host`; if the Rattle host runs on this server, see "On a switched server"). `CHARTER_DOOR_SLEEP=1` in `door.env` adds the `/sleep` and `/wake` routes and shows
`home.sleep` in offers (recreate `charter-door`). Turn the host on first and off last.

**Before raising the number,** count disks. Free space must hold a full disk for every slot and every sleep place,
plus the kept disks of closed homes, plus the 3 GiB floor. `home.free` already counts the disks that fit, so a full
disk refuses new homes and never an existing one.

**Seeing it.** `charter-home-watch.sh` prints a sleeping home as asleep and does not probe its SSH. In `leases.json`
the lease stays `running` and carries `sleep`: `phase` is `stopping`, `asleep`, `waking` or, between sleeps of a
repeating schedule, `awake`; `wakeError` and `failures` say why a wake did not work. The host tries a failed wake again
after 1 minute, then 2, up to 10, and bills the sleep rate meanwhile.

**By hand.** `charter wake <leaseId>` wakes a home. Nobody pays at a sleep or a wake: both only rewrite `paidThrough`,
`now + 12 x (time left)` asleep and `now + (time left) / 12` awake again. `paidIntervals` never moves.

**Turning it off.** Remove `CHARTER_DOOR_SLEEP` and recreate the door: no new sleeps, and no wake by hand. Set
`CHARTER_HOME_SLEEP_MAX=0` and restart the host: the same from its side. Homes already asleep still wake on their
schedule at the price they were promised. One with no wake time would sleep until its paid time ends, so wake those
first. Do not roll the host back to a build without sleep while a home sleeps: the old build reads it as running and
starts its box again (the renter gains time, no disk is lost).

**Bounties.** For a home that has slept, the weekly bounty counts the hours whose payment settled in the week, from
`tick-txs.jsonl`. That file has `exact` payments only, so hours paid from a browser's payment channel are not counted
for such a home: check a claim like that by hand.

## charter-core in shadow

`charter-core` (`core/README.md`) says what the door may sign for one tick. With `CHARTER_CORE=shadow` the door asks it before
every voucher, does not wait, and uses its own answer. No setting is in shadow today: all are on ("charter-core in charge", below).
Shadow is there to step back to when a rule in charge misbehaves, and to compare a new rule with live traffic if that is wanted. It
is not a step a rule must take: the owner's choice (2026-12-21) is to test offline and then turn it on.

**Turning it on.** Deploy a door image that has `/app/core/bin/charter-core` (with `charter-pages`, if it runs: "The pages in Rattle"), add `CHARTER_CORE=shadow` to `door.env`, recreate `charter-door`. The
first line of `data/core-shadow.jsonl` says `"kind":"start"` with the program's sha256: compare it with `core/bin/built.json`.

**Reading it.** One JSON line for each question, and hourly totals here and in the door's log. Good is only `start`s,
`answer same=true`, and summaries with nothing wrong:

```sh
jq -r 'if .kind == "answer" then "answer same=\(.same)" elif .kind == "no_answer" then "no_answer \(.why)" elif .kind == "summary" then "summary wrong=\(.different + .otherVoucher + .unanswered + .lost > 0)" else .kind end' data/core-shadow.jsonl | sort | uniq -c
```

- `same=false`: the two disagree. `other_voucher`: the door signed a number other than its own rule gave. Explain each
  before the setting goes on.
- `summary wrong=true`: one of the hour's totals is not 0. `lost` counts lines that did not reach this file: look in the door's log.
- `no_answer`: the program was down, late (250 ms) or unreadable. No payment changed, but once it is in charge each of these is a tick
  that is not signed.

Any number of days with only honest hosts show agreement on `sign`, not on refusals: those rest on the tests (`src/door/host-http.test.ts`).

**Off.** Remove the setting and recreate the door. Nothing else depends on it.

**Cost.** On x86-64 Linux (the same processor as the door's server, `scripts/core-timing.ts`, 2026-12-21): a tick against a host on the same machine
takes 4.4 ms without it and 4.6 ms with it, of which asking is 0.03 ms. An answer comes in 0.2 ms, 1.4 ms at worst.

## charter-core in charge

With `CHARTER_CORE=on` the door signs a voucher only when `charter-core` gives the same number as its own rule. With no answer in
3 s, a refusal or another number, nothing is signed or booked, the host is not blamed, and the renter gets 503 `retry_later`.
What the door's own checks take (every kind in charge, and a deposit's turn) is not taken from the host's 30 s, or its 60 s with a
deposit: the host's limit moves on by as much. The checks of one call have 30 s in all. The renter's payment still bounds the whole
call: when the checks before its first voucher leave less than 5 s of it, nothing is sent and the renter gets 503 `retry_later`. Once
a voucher has gone out in a call, a check that then fails is never the door's own wait: the tick is booked and the host answers for it.

**What is on.** Every kind, in every service that Charter runs. The settings themselves are the truth: `grep CHARTER_CORE` in each file.

| Kinds | Setting | Where | On since (UTC) |
|---|---|---|---|
| 1 | `CHARTER_CORE` | `/root/charter-door/door.env` | 2026-12-21 12:18 |
| 2 | `CHARTER_CORE_RANGES` | the same | 2026-12-22 00:27 |
| 3, 4, 8, 9 | `CHARTER_CORE_DEPOSIT`, `_TIMEOUT`, `_REFERRAL`, `_SWEEP` | the same | 2026-12-21 23:51 |
| 5, 6 | `CHARTER_CORE_GRANT` | `/root/charter-fund/fund.env` | 2026-12-21 23:51 |
| 7 | `CHARTER_CORE_PULL` | `/root/charter-allow/allow.env` | 2026-12-21 23:51 |
| 10 | `CHARTER_CORE_PAID` | `~/.config/charter/env` of the host user | `charter-rattle-hel1` 2026-12-22 09:23, hel1 2026-12-22 11:01 |
| 11 | `CHARTER_CORE_CAPITAL` | `/root/charter-door/door.env` | 2026-12-22 11:55 |
| 12 | `CHARTER_CORE_REFUND` | `/root/charter-allow/allow.env` | 2026-12-22 11:55 |
| 13 | `CHARTER_CORE_FLOOR` | `/root/charter-door/door.env` | 2026-12-23 09:31 |

**What was not done first.** An earlier version of this file asked for 100,000 random runs of each of kinds 2 to 10, and a replay of
live records, before `on`. The owner chose to turn them on without either. What each was tested with is under "Checked" in its section;
for kinds 3 to 10 another 300,000 random questions each came before `on`, with no difference. The long runs are still worth having, and
nothing waits for them.

**Before turning a kind on.** Run its random questions and random runs against the real program on x86-64 Linux (the commands are in its
section), and for kind 1 the log again: `npx tsx scripts/core-replay.ts <a copy of data/core-shadow.jsonl>`. Any difference, or any
line of trouble, stops it. Then watch the first real payments (`"kind":"answer"` with that `rule` in `core-shadow.jsonl`).

**Turning kind 1 on.** Install `deploy/ops` first (`install-box.sh`: it adds `charter-core-watch.service`), then set `CHARTER_CORE=on` in
`door.env` and recreate `charter-door`. `charter-core-check.sh` must say `ok: charter-core answered`.

**Off, or back to shadow.** Remove the setting, or set `shadow`, and recreate the door. That is the whole undo:

```sh
sed -i 's/^CHARTER_CORE=.*/CHARTER_CORE=shadow/' /root/charter-door/door.env
docker compose -f /opt/charter/deploy/door/docker-compose.yml up -d --no-build charter-door
```

**The alerts.** Two, each with its own key, so a noisy one never hides the other. "Charter core: the door's payments held back" (key
`core-held`) comes within about 15 s of a payment that was not signed or sent; its recovery follows ten minutes after the last one held
back. "Charter core: the door's payments" (key `core`) comes within about a minute when the program stays down, and recovers once it
answers. `core-held` is one key for every kind: its message names the last thing held back, and `data/core-shadow.jsonl` has them all.

- `no answer`, or `no right answer`: the program does not run or is too slow. `docker logs --since 10m charter-door | grep charter-core`.
- A host id and an error of the disk or the chain (`ticks.json`, an RPC): the door's own record could not be read, so nothing is signed for
  that host. Going back to shadow does not help with `ticks.json`: mend the file from the backup, never delete it.
- `the door said ..., charter-core said ...`: the two rules differ. Go back to shadow and find out why; the line is in
  `data/core-shadow.jsonl` as `"kind":"blocked"`.

**How long there is.** Hourly homes are renewed 30 minutes before their paid time ends, and the allowance biller and the fund try again
every 5 minutes. So homes start to close about 30 minutes after payments stop, not before. A job with a short interval is
renewed half an interval ahead: at 30 s, it has 15 s. The door starts a stopped program again after 50 ms, then less often.

**Checking a change.** On x86-64 Linux, `npx tsx scripts/core-faults.ts` kills the program and the door in the middle of payments for
40 s and counts what was signed. `CHARTER_HOSTILE_SEEDS=1001-1300 node --import tsx --test --test-name-pattern='the real charter-core' src/door/host-http.test.ts`
runs more random hostile hosts; run several ranges side by side.

`ticks.json` beside each host's channel records says which tick each voucher was for. Never delete it: without it a host can be
paid twice for a tick it failed. If it cannot be read, nothing is signed for that host.

### At start, and what shadow shows

A setting that is `on` and ahead of the program stops its service at start, before anything is paid (a host is the exception, "Kind 10"
below). A setting in `shadow` never stops a service: when the program does not answer that kind within about 3 s, or is older than the
kind, the service logs `charter-core in shadow: kind <n> ... is not compared`, writes it to `core-differs.json` (so the `-shadow` key
alerts, "charter-core in shadow gives ... no answer"), goes on by its own rules, and tries again every minute. The alert stands until the
program answers; from then on it is compared.

The door, the fund, the biller and a host each log one line an hour, `charter-core (<setting> <mode>) since start: <n> asked, <n> the
same, <n> different, <n> unanswered, ...`, and record it as `"kind":"summary"`. In the fund, the biller and a host, a kind in shadow that
was asked during the hour and got no answer at all is written to `core-differs.json` too, and alerts.

**Shadow has shown something only if "the same" is above 0**, for each kind (`jq` over `core-shadow.jsonl`: `"kind":"answer"` with that
`rule`). No difference and no alert is not enough: a kind that was never asked has shown nothing.

### Kind 2: one price per tick (`CHARTER_CORE_RANGES`)

The door's book in `ticks.json` decides whether one more voucher keeps a tick at one price over all of a host's channels.
Kind 2 (`src/door/tick-range-rule.ts`, and `charter-core`) decides the same, and also refuses more than 8 parts for one tick, or
parts out of order (`no many`, `no order`).

- **Off (unset) or `shadow`:** the book decides exactly as before kind 2 existed, with no limit on parts. In `shadow` the door also
  asks `charter-core` and writes both answers to `core-shadow.jsonl` as `"rule":"ranges"`. A tick the book allows that kind 2
  refuses is written there as `"kind":"ranges_differs"` and to `core-differs.json`, and `charter-core-check.sh` alerts on it
  under its own key `core-shadow` ("charter-core in shadow differs from the door") for ten minutes. A difference in shadow never
  mutes an alert of the in-charge checks (keys `core` and `core-held`), nor the other way round. Do not set `on` until each such line is understood.
- **`on`:** the book decides by kind 2, and a voucher is written down as its tick's, and signed, only on the program's yes to the
  door's own `take`. No answer, a refusal or another number signs nothing, blames no host, and the renter gets 503 `retry_later`,
  also when the call runs out of time while it waits. `no many` or `no order` is the door's own record, not the host's doing: the
  same 503, no blame, the lease is not stopped, and it alerts through `core-state.json` ("a payment was not signed"). The renter
  gets 503 until the book is mended: mend `ticks.json` from the backup, never delete it.

With `on`, a program without kind 2 stops the door at start with `CHARTER_CORE_RANGES needs a newer charter-core`, and one that does not start
with `CHARTER_CORE_RANGES: charter-core did not start`. The undo is the setting: remove it, or set `shadow`, and recreate the door.

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 4,000 random hostile hosts with restarts (seeds 1 to 4000 of
`src/door/host-http.test.ts`'s generator, `CHARTER_HOSTILE_SEEDS=<from>-<to> node --import tsx --test --test-name-pattern='ranges, the real charter-core' src/door/host-http.test.ts`),
each run three times: the door alone, both kinds in shadow, both kinds in charge. None failed: every payment and tick came out as
with the door alone, and every one of 134,695 questions in shadow and 125,383 in charge was answered as the door answered it.

### Kind 3: how much the door deposits (`CHARTER_CORE_DEPOSIT`)

`capitalAllocator` (`src/door/hosts.ts`) adds up what the door has at risk with every host of the same standing (passed a probe,
or not) and asks `depositVerdict` (`src/door/deposit-rule.ts`): `give <deposit>` only when this host has less than one deposit at
risk and the standing's total with the deposit stays at or under its cap; else `no host` or `no cap`. `charter-core` answers
the same question as kind 3. An unknown or dropped host gets nothing and is not asked about.

- **Off (unset) or `shadow`:** the door's own rule sizes each deposit, exactly as before. In `shadow` the door also asks
  `charter-core` before each deposit and writes both answers to `core-shadow.jsonl` as `"rule":"deposit"`; a difference is
  logged as `charter-core DIFFERS on deposit`, written to `core-differs.json`, and alerted on under the key `core-shadow`. Do
  not set `on` until each such line is understood.
- **`on`:** a deposit is signed only on the program's yes to the door's own `give`. No answer within 3 s, a refusal or another
  number signs nothing (no deposit, no voucher), books nothing, blames no host, and the renter gets 503 `retry_later`; the
  lease is not stopped and the same tick may be paid again. The wait counts as the door's own: a call that runs out of time
  while it waits is not the host's fault. It alerts through `core-state.json` ("a payment was not signed"). A probe that
  needs the deposit is not paid either, and is tried at a later round.
  Deposits are taken one at a time, door-wide: from the moment a deposit's question is built until the capital book has it
  (or the attempt ends), no other deposit is sized, so two can never see the same total, however slowly the program
  answers. A deposit that waits for its turn waits as the door, never as the host; if its turn has not come within the
  call's own time limit, nothing is signed and the renter gets 503 `retry_later`. In charge, the race between two hosts'
  deposits is closed. Off and in shadow nothing waits, as before: the short window between sizing a deposit and booking it
  (the signing and a few file writes) is still there, as it always was.

With `on`, a program without kind 3 stops the door at start with `CHARTER_CORE_DEPOSIT needs a newer charter-core`. The undo is the
setting: remove it, or set `shadow`, and recreate the door.

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 200,000 random questions of kind 3 answered as
`depositVerdict` answers them, and 2,000 random runs of the allocator (seeds 1 to 2000,
`CHARTER_DEPOSIT_SEEDS=1-2000 node --import tsx --test --test-name-pattern='deposit runs' src/door/deposit-rule.test.ts`): hosts
register, pass and fail probes, are funded, charged and withdrawn. With kind 3 in charge every one of 13,144 deposits asked was
answered as the door answered it, and every run came out as with the door alone.

### Kind 4: deposits lost to timeouts (`CHARTER_CORE_TIMEOUT`)

A tick that carries a deposit may time out while the deposit lands on chain, and the door may have paid without an answer. A
host's first such timeout of the UTC day is the door's own wait (`deposit_timeout`, credited back if the deposit lapses) while
all such losses that day stay at or under `CHARTER_DEPOSIT_TIMEOUT_DAILY_CAP`; past it, or a host's second that day, it is the
host's (`host_refused`, against its daily loss budget). `timeoutOk` (`src/door/deposit-rule.ts`) and `charter-core` kind 4
answer `ok`, `no cap` or `no too_big` for the day's total so far, this loss and the cap.

- **Off (unset) or `shadow`:** the door's own comparison decides, exactly as before. In `shadow` the door also asks
  `charter-core` and writes both answers to `core-shadow.jsonl` as `"rule":"timeout"`; a difference is written to
  `core-differs.json` and alerted on under the key `core-shadow`.
- **`on`:** a first timeout of the day is booked as the door's own wait only on the program's yes to the door's own `ok`;
  bookings are made one at a time, so two hosts' timeouts cannot both fit under the cap while the program is waited for.
  Past the cap it is the host's as before, and nothing is asked. With no yes (no answer within 3 s, a refusal, another answer)
  it is booked as neither: no loss on the lease, nothing against the day's cap or the host's budget, and the host is not
  blamed. What it may have cost counts as the door's own unpaid spend (`DAILY_UNPAID_CAP`) and is not credited back if the
  deposit lapses. The renter gets 502 `host_timeout` and the lease stops, as before. It alerts through `core-state.json`
  ("a deposit timeout was not booked as the door's own wait").
  **While the program is down** every first deposit timeout is therefore plain door spend: `CHARTER_DEPOSIT_TIMEOUT_DAILY_CAP`
  does not count it, and neither does the host's daily loss budget, so a host whose deposits keep timing out is not hidden for
  it. Only the door's daily cap on unpaid spend (`DAILY_UNPAID_CAP`) bounds the outage. If `core` alerts while deposits are
  timing out, set `CHARTER_CORE_TIMEOUT` back to `shadow`.

With `on`, a program without kind 4 stops the door at start with `CHARTER_CORE_TIMEOUT needs a newer charter-core`. The undo is the
setting: remove it, or set `shadow`, and recreate the door.

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 200,000 random questions of kind 4 answered as `timeoutOk`
answers them, and 2,000 random days of deposit timeouts booked as the door books them, with lapses (seeds 1 to 2000,
`CHARTER_TIMEOUT_SEEDS=1-2000 node --import tsx --test --test-name-pattern='timeout runs' src/door/deposit-rule.test.ts`): with
kind 4 in charge every one of 22,825 questions was answered as the door answered it, and every run came out as with the door
alone.

### Kinds 5 and 6: the grant fund (`CHARTER_CORE_GRANT`)

The grant fund (`charter-fund`) runs its own `charter-core`, from `/app/core/bin` in its image, and asks it two things
(`src/fund/grant-rule.ts`, `core/specs/Grant.antt`): kind 5, before each open, re-open and tick, whether the grant's spend
that UTC day with this payment stays inside its day cap of 24 x tick x 1.5; kind 6, before it opens a new grant, whether
the balance covers every live grant's hours left and 720 for the new one at the tick with a tenth more. The fund counts the
hours itself and sends one total. Each answers `ok`, `no cap`, `no input` or `no too_big` (a step past 64 bits).

- **Off (unset):** the fund decides exactly as before; no program runs, and an old `core-state.json` is removed at start.
- **`shadow`:** the fund's own rules decide. The fund also asks and writes both answers to
  `/root/charter-fund/data/core-shadow.jsonl` as `"rule":"day_cap"` or `"rule":"commitment"`; an answer other than the fund's
  is logged as `charter-core in shadow DIFFERS` and written to `/root/charter-fund/data/core-differs.json`.
- **`on`:** a grant is opened, re-opened or paid an hour only on the program's yes to the fund's own `ok`. With none (no
  answer within 3 s, a refusal, another answer, a program that will not start): nothing is paid, the fund's `health.json`
  gets the problem `core` (so `charter-fund-check.sh` alerts under `fund`), and the next cycle, a minute later, asks again;
  no 5-minute backoff is set. `core-state.json` in the fund's data folder says what was held back ("a grant payment was not
  made"). The fund's own refusal (`daycap`, `commitment`) is asked of nobody and is not counted as held back. A grantee's
  hour is due half an interval before it runs out, so homes start to close about 30 minutes after the program stops
  answering, not before.
  **What an outage never does:** a hold never ends a grant. A grant whose tick was held is marked (`coreHeldAt` in
  `state.json`, kept across restarts, cleared once that hold is over: the tick is paid, by the fund or the grantee, or is
  decided with no hold, as with the setting off again), so when its lease then closes that close
  does not end the grant, even one that has re-opened before, and the re-open after it, once the program answers, is not
  counted as the grant's one re-open. A close with no held tick ends a re-opened grant as before.
  **What still runs:** an approved grant that has not opened expires `WAIT_MS` (`src/fund/paymaster.ts`) after its approval, outage or not.
  An outage that long will have had the `core` problem, and `fund-core` and `fund-core-held` once their unit is installed, firing the whole time.

With `on`, a program without kinds 5 and 6 stops the fund at start with `CHARTER_CORE_GRANT needs a newer charter-core`, and one that
does not start with `CHARTER_CORE_GRANT: charter-core did not start`. The undo is the setting: remove it from `fund.env`,
or set `shadow`, and recreate `charter-fund`.

**The watch (`charter-fund-core-watch.service`, installed 2026-12-21).** `charter-core-check.sh` reads the fund's folder when told to:
`CHARTER_CORE_KEY=fund-core charter-core-check.sh` (the folder defaults to `/root/charter-fund/data`; `CHARTER_CORE_DATA`
names another). It alerts under `fund-core` (in charge, not answering), `fund-core-held` (something held back) and
`fund-core-shadow` (a difference, or no answers, in shadow), never under the door's keys. On a new box, install its unit by
hand before `CHARTER_CORE_GRANT` is set to `shadow` or `on`:

```sh
install -m 644 /opt/charter/deploy/ops/charter-fund-core-watch.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now charter-fund-core-watch.service
```

`install-box.sh` does not install it. It needs the fund's data folder readable by root, which it is.

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 200,000 random questions of kind 5 answered as
`dayCapVerdict` answers them, and 200,000 of kind 6 as `commitmentVerdict` does (`src/fund/grant-rule.test.ts`); and 100
random runs of the fund of 20 cycles each, 2,000 cycles in all (`CHARTER_GRANT_SEEDS=1-100 node --import tsx --test
--test-name-pattern='grant runs' src/fund/paymaster.test.ts`): grants arrive and open, ticks come due, leases close and
re-open, prices and the balance move and grants spend near their day cap. With both kinds in charge every one of 1,450
questions was answered as the fund answered it, and every cycle came out as with the fund alone.

### Kind 7: the allowance biller's pull (`CHARTER_CORE_PULL`)

The allowance biller (`charter-allow`) runs its own `charter-core`, from `/app/core/bin` in its image, and asks it kind 7
(`src/allow/pull-rule.ts`, `core/specs/Pull.antt`) before every pull from a person's spend permission: with the credit it
holds for the allowance, the tick and what the permission has left this period, how much to pull. It answers `pull <n>`
(nothing when the credit covers a tick, or when what is left does not make one; else a day of ticks less the credit, or what
is left when that is less) or `no too_big`. What a permission has left past 2^64 - 1 is sent as 2^64 - 1, which changes no
answer.

- **Off (unset):** the biller decides exactly as before; no program runs, and an old `core-state.json` is removed at start.
- **`shadow`:** the biller's own rule decides. The biller also asks and writes both answers to
  `/root/charter-allow/data/core-shadow.jsonl` as `"rule":"pull"`; an answer other than the biller's is written to
  `/root/charter-allow/data/core-differs.json`.
- **`on`:** the biller pulls exactly the program's amount, and only when it is the biller's own; `pull 0` too must be
  agreed before the allowance is marked `spent_for_period`. With no yes (no answer within 3 s, another amount, a program
  that will not start): nothing is pulled and no tick that needed the pull is paid, nothing is posted to the allowance's
  record, the biller's `health.json` gets the problem `core` (so `charter-allow-check.sh` alerts), and the next cycle, a
  minute later, asks again; no 5-minute backoff is set. `core-state.json` in the biller's data folder says what was held
  back ("an allowance pull was not made"). A tick paid from credit already held asks nothing.
  **What an outage never does:** a hold never ends an allowance, and a closed lease's re-open asks the program again
  (`src/allow/biller.ts`, `reopen` through `haveCredit`); no close is counted against the allowance.
  **What still runs:** an allowance whose home's lease stays closed ends as `home_gone` `LAPSE_END_MS` (7 days) after the
  biller first saw it closed, outage or not; if the re-open waits on a pull the program will not answer, that can happen.
  An outage that long will have had the `core` problem, and `allow-core` and `allow-core-held` once their unit is installed, firing the whole time.

With `on`, a program without kind 7 stops the biller at start with `CHARTER_CORE_PULL needs a newer charter-core`, and one that does
not start with `CHARTER_CORE_PULL: charter-core did not start`. The undo is the setting: remove it from `allow.env`, or set
`shadow`, and recreate `charter-allow`.

**The watch (`charter-allow-core-watch.service`, installed 2026-12-21).** `CHARTER_CORE_KEY=allow-core charter-core-check.sh` reads `/root/charter-allow/data` and
alerts under `allow-core`, `allow-core-held` and `allow-core-shadow`. On a new box, install its
unit by hand before `CHARTER_CORE_PULL` or `CHARTER_CORE_REFUND` is set to `shadow` or `on`:

```sh
install -m 644 /opt/charter/deploy/ops/charter-allow-core-watch.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now charter-allow-core-watch.service
```

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 200,000 random questions of kind 7 answered as
`pullVerdict` answers them (`src/allow/pull-rule.test.ts`), and 100 random runs of the biller of 20 cycles each, 2,000
cycles in all (`CHARTER_PULL_SEEDS=1-100 node --import tsx --test --test-name-pattern='pull runs' src/allow/biller.test.ts`):
allowances arrive, ticks come due, prices, the permission's allowance and spend move, accounts are short and credit is
held. With kind 7 in charge every one of 1,188 pulls asked was answered as the biller answered it, and every cycle came out
as with the biller alone.

### Kind 8: a referral payout (`CHARTER_CORE_REFERRAL`)

Each referral payout run (just before the daily sweep, `src/door/referral-payouts.ts`) sizes every payout with `payoutVerdict`
(`src/door/payout-rule.ts`): the lesser of what the referrer is owed and what `CHARTER_REFERRAL_DAILY_CAP` has left that UTC
day, when that is more than 0 and at least `CHARTER_REFERRAL_MIN_PAYOUT`, and only when the wallet keeps
`CHARTER_REFERRAL_KEEP`. The balance is the lower of the run's own running balance and the one re-read just before the send,
and the question is asked after that re-read. `charter-core` answers the same question
as kind 8: `pay <amount>`, `no min` or `no short`. A cap lowered during the day is sent as 0 left.

- **Off (unset) or `shadow`:** the door's own rule decides, exactly as before (the payout runs in
  `src/door/payout-rule.test.ts` compare every read, send and alert with a copy of the old loop). In `shadow` the door also
  asks `charter-core` and writes both answers to `core-shadow.jsonl` as `"rule":"referral"`; a difference is written to
  `core-differs.json` and alerted on under the key `core-shadow`.
- **`on`:** a payout's intent is written to `referral-payouts.jsonl`, and the payout is sent, only on the program's yes to the
  door's own `pay`, for exactly that amount. With no yes (no answer within 3 s, a refusal, another amount) nothing is sent,
  no intent is written (so nothing is left open that the next start would hold as a send in flight), what is owed stays
  owed with its `owedSince`, the address is not held, and the run ends with the alert `referral payout held: charter-core
  gave no yes to ...; still owed, tried again next run`; `core-state.json` says "a referral payout was not sent". The next
  run (the next sweep, a day later, or a restart) asks again. After the yes the balance is read once more: lower than the one asked
  about, or unreadable, the run ends the same way with `referral payout held: the balance fell ...` and no intent. The door's own `no min` and `no short` ask nothing, as before.

With `on`, a program without kind 8 stops the door at start with `CHARTER_CORE_REFERRAL needs a newer charter-core`. The undo is the
setting: remove it, or set `shadow`, and recreate the door.

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 200,000 random questions of kind 8 answered as
`payoutVerdict` answers them, and 2,000 random payout runs (seeds 1 to 2000,
`CHARTER_PAYOUT_SEEDS=1-2000 node --import tsx --test --test-name-pattern='payout runs' src/door/payout-rule.test.ts`):
referrers earn, days pass, the balance falls between reads and is topped up, reads fail, sends are sent, revert, are not sent
or are unknown, and the operator releases addresses and closes intents. Every payout was checked against what was owed, the
day's cap and the float; with kind 8 off every run read, sent and alerted exactly as the old loop; with kind 8 in charge every
one of 9,260 payouts asked was answered as the door answered it, and every run came out as with the door alone.

### Kind 9: the daily sweep (`CHARTER_CORE_SWEEP`)

Once a day (and at start) the door sweeps its wallet to `CHARTER_SWEEP_TO` (`src/door/sweep.ts`, "Daily sweep" above):
`sweepAmount` gives the balance less `CHARTER_SWEEP_KEEP` and less what referrers are owed, when that is more than 0.
`charter-core` answers the same question as kind 9: `send <amount>`, `no nothing`, or `no too_big` when the float and what
is owed together pass 64 bits. The question is asked between computing the amount and the transfer. A number no line can carry
(a `CHARTER_SWEEP_KEEP` of 20 digits, say) is asked of nobody: in `shadow` the door sweeps by its own arithmetic as before, with `on`
it sends nothing, and in both it logs `charter-door sweep: past 64 bits or below 0: ...`. With the setting off it is as silent as before.

- **Off (unset) or `shadow`:** the door's own rule decides, exactly as before (the sweep runs in
  `src/door/sweep-rule.test.ts` compare every read, transfer and alert with a copy of the old `sweepOnce`). In `shadow` the
  door also asks `charter-core` and writes both answers to `core-shadow.jsonl` as `"rule":"sweep"`; a difference is written
  to `core-differs.json` and alerted on under the key `core-shadow`.
- **`on`:** the transfer is made only on the program's yes to the door's own `send`, for exactly that amount. With no yes
  (no answer within 3 s, a refusal, another amount) nothing is sent, the door logs `charter-door sweep held: charter-core
  gave no yes to ...; tried again at the next sweep`, and `core-state.json` says "the sweep was not sent". After the yes the balance
  is read again: lower than the one asked about (a host deposit left the wallet meanwhile), or unreadable, nothing is sent and the
  door logs `sweep held: the balance fell ...`. The money stays in
  the door's wallet, which also funds host channels; the next sweep, a day later or at a restart, asks again. A sweep of
  nothing asks nothing.

With `on`, a program without kind 9 stops the door at start with `CHARTER_CORE_SWEEP needs a newer charter-core`. The undo is the
setting: remove it, or set `shadow`, and recreate the door.

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 200,000 random questions of kind 9 answered as
`sweepAmount` answers them, and 2,000 random runs of 20 days each (seeds 1 to 2000,
`CHARTER_SWEEP_SEEDS=1-2000 node --import tsx --test --test-name-pattern='sweep runs' src/door/sweep-rule.test.ts`): money
comes in and leaves for host deposits, what is owed moves, the payout run before the sweep sometimes fails, reads and
transfers fail, and the float is sometimes set past 64 bits. Every transfer was checked to be the balance read less the float
and what is owed; with kind 9 off every run read, sent and alerted exactly as the old `sweepOnce`; with kind 9 in charge
every one of 5,659 sweeps asked was answered as the door answered it, and every run came out as with the door alone.

### Kind 11: the door's capital at risk (`CHARTER_CORE_CAPITAL`)

Kind 3 weighs a deposit by two totals: what the door has at risk with the host, and with every host of its standing. Each is a sum
over hosts of the deposits not withdrawn (`capital.json`) less what the host has charged (its channel records), and never less than
nothing for one host (`src/door/risk-rule.ts`). `charter-core` adds up the same numbers as kind 11: `risk <total>` or `no too_big`.
One deposit asks one line for the host and one for every 11 hosts of its standing, each on top of the total before it.

- **Off (unset) or `shadow`:** the door's own sums are used, exactly as before. In `shadow` the door also asks `charter-core` and
  writes both answers to `core-shadow.jsonl` as `"rule":"capital"`; a difference alerts under the key `core-shadow`.
- **`on`:** a deposit is signed only when the program gives both totals as the door has them, and only then is kind 3 asked (when
  it is on). With no yes nothing is signed or booked, no host is blamed, and the renter gets 503 `retry_later`, as for kind 3;
  `core-state.json` says "a payment was not signed" and names the totals. Deposits take turns door-wide, also with kind 3 off.

It checks deposits only. The other uses of the same total (which hosts are probed, `funding: 'waiting'`, whether a host may name
another channel config) stay TypeScript. With `on`, a program without kind 11 stops the door at start with `CHARTER_CORE_CAPITAL
needs a newer charter-core`. The undo is the setting: remove it, or set `shadow`, and recreate the door.

**Checked before it went on (2026-12-22, x86-64 Linux, the real program).** 200,000 random questions of kind 11 answered as
`riskVerdict` answers them, and 2,000 random runs of the allocator with kinds 3 and 11 in charge (`CHARTER_DEPOSIT_SEEDS=1-2000 node
--import tsx --test --test-name-pattern='deposit runs with kinds 3 and 11' src/door/deposit-rule.test.ts`): every one of 39,432
questions was answered as the door answered it, and every run came out as with the door alone. It also gave the door's own totals for
a copy of the live records.

### Kind 13: the paid time a payer is shown (`CHARTER_CORE_FLOOR`)

Every payer (the home's own `charter-x402 renew`, `charter renew`, the lease page, the grant fund, the allowance biller) pays the next
tick when `paidThrough` is about to run out, and that time comes from the host. A host that named an earlier one, or none, was paid tick
after tick at once. So the door shows a lease with a paid tick by its own record too (`src/door/floor-rule.ts`): never an earlier paid
time than the opening plus one interval for each tick it paid and eleven twelfths of the time the home surely slept, always `running`
until the host says it is over, and asleep only when it was put to sleep through the door. The read also carries `paidAtLeast`, the
earliest time if the home is awake from now on. This holds with the setting off.

**The time asleep** is the door's own record (`src/door/sleep-record.ts`, `sleeping` in `ledger.json`), kept from the sleep and wake calls
that pass through it. It counts from the host's yes until a minute before the wake time asked for, or until a wake call is sent; on a
repeating schedule, all but the awake minutes of each period. A host never wakes a home early, and bills a late or failed wake at the
sleep rate, so an honest host has always given at least that. Until the first wake is due the home is shown asleep whatever the host
says, and what is left of its paid time lasts twelve times as long. A call whose answer was lost counts nothing until the host says, two
minutes on, that the home is asleep. A host whose offer gives another number of hours than 12 for a paid hour gets no sleep call.
`charter-core` answers the time as kind 13: `show <time>` or `no too_big`.

- **Off (unset) or `shadow`:** the door shows its own time. In `shadow` it also asks `charter-core` and writes both answers to
  `core-shadow.jsonl` as `"rule":"floor"`; a difference alerts under the key `core-shadow`. The same time is asked about once.
- **`on`:** `GET /v1/leases/:id` answers 503 `retry_later` with no yes to the door's own time, and payers read again before they pay.
  `core-state.json` says "a paid time was not checked". A paid tick is answered at once, since its money has moved, and so are sleep and wake.

**Updating.** Update every host before the door. A host from before this change that was down when an awake window ended bills the home as
awake until it is back, which the door's record does not know of: it would show more time than the host keeps. The door's `charter-core`
comes with it: kind 13's line has seven numbers more, so an older program fails the check at start.

**What is left.** In the simulations (`src/door/floor-slept.test.ts`, the long run with `CHARTER_SLEPT_LONG=1`: every payer that can pay a sleeping
home, against a host that lies about its paid time) a host is paid at most one hour more than an honest one. A home that was asleep before this door ran is counted
only from the first read after it. A host that answers an
empty sleep call after an earlier sleep with a wake that is due, or gives no answer at all, leaves the hours that follow uncounted, to be
paid at the awake rate. Neither passes for a sleep: the renter is answered 409 `waking` or 502, as by a host that refuses. A call that
names a wake time counts whatever the host says of it. After the first wake of a repeating
schedule the hours asleep are counted, but whether the home is asleep at a given moment is the host's word. A host that wakes a home
early, or never puts it to sleep, is not paid sooner for it. The host's too-late time is not limited here either.
With `on`, a program without kind 13 stops the door at start with `CHARTER_CORE_FLOOR needs a newer charter-core`. The undo is the setting.

### Kind 12: an ended allowance's refund (`CHARTER_CORE_REFUND`)

When an allowance ends the biller revokes the permission, books what the chain shows was pulled, and sends the credit back
(`finish` in `src/allow/biller.ts`). `charter-core` answers the same question as kind 12 (`src/allow/refund-rule.ts`): `refund
<credit>`, `no open` (the permission can still be pulled from), `no sent` (a refund is out whose outcome is not known) or `no
nothing`. The biller revokes, and stops on an unsettled refund, before it asks, so in practice the answer checks the amount.
It is the biller's own program, the one kind 7 uses.

- **Off (unset) or `shadow`:** the biller's own rule decides, exactly as before. In `shadow` it also asks, and writes both answers
  to `/root/charter-allow/data/core-shadow.jsonl` as `"rule":"refund"`; a difference alerts under `allow-core-shadow`.
- **`on`:** the refund is recorded as in flight, and sent, only on the program's yes to the biller's own amount. With no yes the
  permission is already revoked, nothing is sent or recorded as sent, the credit and the decided end are kept, the allowance is not
  posted as ended, the problem is `core`, and the next cycle, a minute later, asks again. `core-state.json` says "an allowance
  refund was not sent". An allowance that ends with no credit asks nothing.

With `on`, a program without kind 12 stops the biller at start with `CHARTER_CORE_REFUND needs a newer charter-core`. The undo is the
setting: remove it from `allow.env`, or set `shadow`, and recreate `charter-allow`. Refunds are rare, so a quiet
`core-shadow.jsonl` shows nothing: look for `"rule":"refund"`.

**Checked before it went on (2026-12-22, x86-64 Linux, the real program).** 200,000 random questions of kind 12 answered as
`refundVerdict` answers them, and 3,000 random ends of an allowance of 12 cycles each (`CHARTER_REFUND_SEEDS=1-3000 node --import tsx
--test --test-name-pattern='refund runs' src/allow/biller.test.ts`), with refunds that land, are not sent or lose their answer: every
one of 3,891 refunds asked was answered as the biller answered it, and every run came out as with the biller alone.

### Kind 10: paid time, asked by a host (`CHARTER_CORE_PAID`)

A host credits a paid tick by moving the lease's paid time on by one interval at the rate in force: one paid hour lasts an
hour awake and 12 asleep (`paidThroughAfter` in `src/lease.ts`). The host runs its own `charter-core`, from `core/bin` in its
install (`npm install -g` of the repository carries it, as `npm pack` shows), and asks kind 10 (`src/host/paid-rule.ts`,
`core/specs/Paid.antt`) in its tick handler with the paid time so far (or now, for the first tick), the interval and the rate.
It answers `until <paid time>`, `no rate` or `no too_big`.

**Where it is asked.** In the tick handler, before the host answers the door, so before the x402 gate settles the door's
voucher: the gate settles only a 2xx answer (`src/host/x402.ts`). So when the host asks, no money has arrived for that
tick, and a "no" costs the renter nothing.

- **Off (unset):** no program runs and the host credits ticks exactly as before; an old `core-state.json` is removed at start.
- **`shadow`:** the host credits its own number at once and answers as before, and also asks without waiting. Both answers
  go to `core-shadow.jsonl` in `CHARTER_DATA_DIR` as `"rule":"paid"`, and an answer other than the host's to
  `core-differs.json` there.
- **`on`:** a tick is credited only on the program's yes to the very number the host would credit. With no yes (no answer
  within about 3 s, a refusal, another number, a program that will not start) the host answers the door 500 `{"error":"internal"}`,
  the answer of a host whose handler failed: nothing is credited, the job is not started (on a first tick), the door's
  voucher is not settled, and `core-state.json` says "a paid tick was not credited". The door does not change: it treats
  that answer as any failed tick (the renter's payment does not settle, the host is blamed for it, the same index may be
  sent again). While on, one lease's ticks take turns from reading the lease to the answer, and a lease that another
  writer changed during the wait (it fell asleep, say) is answered 500 too. The turn ends once the lease is written, so a
  slow docker start or publish after that holds up no later tick.
  The door sends ticks to a host one at a time, so with `CHARTER_CORE_PAID=on` and the program down every tick to that host
  waits about 3 s in turn, across all its leases, and later ticks can pass their deadlines and be answered `retry_later`.
  The renter is not charged in that case: nothing was sent to the host, and the renter's payment does not settle.
  **With `CHARTER_CORE_PAID=on`, a program that is down makes this host fail ticks, so the door will treat it as a failing
  host until the program is back.** Its homes then run out of paid time and close as any home whose ticks fail.

**A machine that cannot run the program.** At start the host asks kind 10's known question, up to three times of about 3 s.
With `on`, a host with no answer (a CPU without AVX2, a machine that is not x86-64 Linux, or a binary without kind 10) logs
`ERROR: charter-core cannot answer kind 10 on this machine ... CHARTER_CORE_PAID=on is not used`, runs as with the setting off,
its offer unchanged, until it is restarted, and leaves `notUsed` in `core-state.json`: `charter-core-check.sh` then fails under
`host-core` ("CHARTER_CORE_PAID is on but the host runs without charter-core") until the setting is changed or a restart finds the
program well. This is the one setting ahead of the program that does not stop its process. In `shadow` the host goes on asking,
as every service does. Any value but `off`, `shadow` or `on` stops the host.

The undo is the setting: remove it from `~/.config/charter/env`, or set `shadow`, then `systemctl --user restart charter-host`.
**If the Rattle host runs on this server there is no such undo**, and don't do this: its rule is always on, it refuses to start with `off` or `shadow`, and a restart of `charter-host` changes
hosts. If its rule is in doubt, the undo is `switch-host.sh ts` ("Switching a server to the Rattle host"). See also "On a switched server".

**The watch (`charter-host-core-watch`, a unit of the host user, installed on both of Charter's hosts).** `CHARTER_CORE_KEY=host-core charter-core-check.sh` reads `$CHARTER_DATA_DIR` (or
`~/.local/share/charter`) and alerts under `host-core`, `host-core-held` and `host-core-shadow`. Before `CHARTER_CORE_PAID` is set to `shadow` or `on`
on another host, install `deploy/host/charter-host-core-watch.service` as the host user (its first lines say how).

**Checked before it went on (2026-12-21, x86-64 Linux, the real program).** 200,000 random questions of kind 10 answered as
`paidVerdict` answers them, and 2,000 random host runs of 16 steps each (seeds 1 to 2000,
`CHARTER_PAID_SEEDS=1-2000 node --import tsx --test --test-name-pattern='the real charter-core in charge' src/host/paid-rule.test.ts`,
run in chunks of at most 450 seeds, about 8 minutes each on 4 CPUs): a lease on a host with kind 10 in charge and the same
lease on a host with it off are sent the same ticks (in order, repeated, ahead), while time passes, the home falls asleep and
wakes, the program goes down and comes back, and the host in charge restarts. 21,267 ticks were sent; 4,468 were
answered 500, and each of those changed nothing and was not settled; every other answer, the lease after it, and what was
settled were exactly those of the host with kind 10 off.

## Publishing the /rattle page

**Published 2026-12-22**, on the owner's yes, with the link in `web/index.html` and the line in `web/llms.txt`. Its intro says that every
checked rule is switched on in Charter's own services: turn one off or back to shadow for more than a short while, and change that
sentence too. The steps below are how it was done.

The page (`web/rattle.html`, its rows in `docs/rattle-checks.json`) is built into every door image and served by none until it is
published: without `CHARTER_RATTLE_PAGE=on` the door answers 404 for `/rattle`, its files and `/v1/rattle-checks`, and nothing links
to it. Merging or deploying does not publish it.

Publish only with the owner's yes, and only after the spec links resolve on GitHub's `main`:

1. Every link must answer 200. From the merged checkout:
   ```sh
   for f in $(jq -r '.[].spec // empty' docs/rattle-checks.json | sort -u); do
     curl -s -o /dev/null -w "%{http_code} $f\n" "https://github.com/drew-dot-com/charter/blob/main/$f"
   done
   ```
2. Set `CHARTER_RATTLE_PAGE=on` in `door.env`, recreate `charter-door`, and read `/rattle` and `/v1/rattle-checks` on the live door.
3. Add the link to the nav of `web/index.html`, after Residents: `<a href="/rattle">What Rattle checks</a>`.
4. Add the line to `web/llms.txt`, first in the list under "## Rattle": `- Charter's own rules: https://charterhome.dev/rattle lists which
   a Rattle program has checked and which are still TypeScript; the rows are at https://charterhome.dev/v1/rattle-checks.`
5. Build and deploy the door again for steps 3 and 4, and `charter-pages`, if it runs ("The pages in Rattle").

**Taking it down.** Remove the setting from `door.env` and recreate the door (`up -d --wait charter-door`). If `charter-pages` runs, it is the one that answers: also set `CHARTER_RATTLE_PAGE` to `'off'` in `deploy/pages/docker-compose.yml`, there and in the repo, and
`docker compose -f /opt/charter/deploy/pages/docker-compose.yml up -d`. Then `/rattle` is 404: look at it on the live site. Then take the link and the line out again, and deploy both.

## The shared Rattle base (`rattle/`)

`rattle/base/` is what a service of Charter needs that is written in Rattle: JSON, SHA-256, an HTTP/1.1 server and client, and files.
The host in Rattle is built with it ("Switching a server to the Rattle host", below), and `deploy/egress/Caddyfile` is its way out over HTTPS. `base-check` and `base-serve`, built
from it too, exist for its tests only. No image and no unit has them. `core/` (`charter-core`, above) is
another program and is in charge. `rattle/README.md` says what Rattle checked, what is only tested, and what a caller has to see to.

**To build**, on the Rattle host only, in 2 minutes to 2 minutes and 20 seconds and at most 9 CPUs: the two commands under "Changing it" in
`rattle/README.md`. The first copies `rattle/` there and runs `build.sh`, which has to end with the content of `built.json`. The second brings
`bin/` back, to be committed with the source. `src/rattle-base/built.test.ts` fails when one was changed without the other.

**To test**, `node --test --import tsx 'src/rattle-base/*.test.ts'`. What runs depends on where:

| Where | Runs | Skips |
|---|---|---|
| The Rattle host, with the `docker run` under "Changing it" | All 91 | None |
| GitHub CI (`npm test`) | 84, the one that asks Docker among them. Counted in a container set up as CI is | 7: the six through Caddy, as CI's image has no Caddy, and the one on a full disk, which needs a small tmpfs |
| A Mac | 1, that the programs were built from the source | 90, as the programs run on x86-64 Linux only |

So a change to the server, the client, the files or the egress Caddyfile is tested whole only by a run on the Rattle host.

**A long run**, with `base-serve` and the clients on CPUs of their own (`scripts/rattle-base-soak.ts` says what it checks). From a copy of the
repo there with its Linux `node_modules`, and `<folder>` empty and writable by user 1000:

```sh
docker run -d --name soak --user 1000:1000 --network none --cpuset-cpus 2,3 -v "$PWD:/w:ro" -v <folder>:/keep -w /w node:22 \
  sh -c 'until grep -qx base-serve /proc/[0-9]*/comm; do sleep 1; done; sleep 1; exec node --import tsx scripts/rattle-base-soak.ts /keep 3790 3600'
docker run -d --name soak-serve --user 1000:1000 --network container:soak --pid container:soak --cpuset-cpus 0,1 --memory 1g --memory-swap 1g \
  -v "$PWD/rattle/bin:/bin-rt:ro" -v <folder>:/keep node:22 /bin-rt/base-serve keep /keep 3790
docker logs -f soak     # a line a minute, then one with "passed"
docker rm -f soak-serve soak
```

### Home disks of the host in Rattle

This is about a server where the Rattle host runs ("Switching a server to the Rattle host", below). It does not use `sudo losetup` or the machine's `mkfs.ext4`. It runs both in containers of the image
`charter-disk`. The name is fixed and is no setting. `install-host.sh images` builds it if it is missing, or from the repo root:

```sh
docker build --network host -t charter-disk jobs/disk
```

Without the image the host starts, writes `there is no image charter-disk` to its log, and can make, open and remove no home. It never pulls it. **`docker image prune -a`
removes it**, since no container uses it for longer than a moment. Build it again after that.

**These containers give the host's user no new power.** The ones that list, attach and detach run privileged, with the machine's `/dev`. That user can already use Docker,
and using Docker is as good as root on the machine. So keep that account as you would keep root. The line in `/etc/sudoers.d/charter-home`
stays while the TypeScript host may run there.

`losetup -a` shows `/disk.img` for the disks that this host attached, whichever home they are of: that is the path in the tool's container. To see which device a home has:

```sh
losetup -j <homes folder>/<home id>/disk.img            # goes by the inode, so it finds either host's
docker volume inspect -f '{{index .Options "device"}}' charter-home-<home id>   # has to say the same device
```

**The log names a home, a lease or a channel by its first 8 characters**, since the whole id of a lease is the only key to it. Where a whole id is needed here, look it up, as the host's user in its data folder:

```sh
jq -r --arg it <8 characters> '.[] | select(.homeId | startswith($it)) | .homeId' homes.json        # a home, by its own
jq -r --arg it <8 characters> '.[] | select(.id | startswith($it)) | .homeId, .state' leases.json    # a home, by its lease
ls x402-channels/server/ | grep '^0x<8 characters>'                                                # a channel: its record is the file
```

There should be one line of each. If there are two, look at both before you change anything. The whole id of a lease (`.id`) is not for a message or a ticket.

**An open that fails with `the disk is attached 2 times`** needs a person, since two file systems on one disk damage it. Close the box that has the volume first, then detach every device
that the first line above names with `sudo losetup -d <device>`, and check that the line then prints nothing. The next open attaches the disk once. Never use `losetup -D`,
which lets go of every home's disk.

**`disk_missing` in the log** names a home, by 8 characters, and the folder where its disk should be. Its whole id is found as above. The home was paid for, and its disk is not there. The host makes no new disk and keeps the record. In this order:

1. Is the folder the right one, and mounted? `findmnt -T <homes folder>`, `ls <homes folder>`, and `CHARTER_HOME_DIR` in the host's env file. After a mount or a change of the setting, restart the host.
   If all homes are missing at once, it is this. A file system that was mounted late may also **hide** the disks: what was written before the mount is below the mount point. Look there, with
   `mount --bind <parent of the mount point> /mnt` and `ls /mnt/<the rest of the path>`, then `umount /mnt`.
   A lease that was open when the host started stays open meanwhile and is tried again each minute, so nothing more is needed once the disk is back. **Its paid time runs on**, so tell the renter.
2. Is the disk somewhere else? Look for `<homes folder>/<home id>/new-*/disk.img`, which the log says (`There is one at`) if it is there, with 8 characters of each part, and on other file systems for a file of the same size. With the host stopped, move
   it to `<homes folder>/<home id>/disk.img`. If a loop device still has a deleted `disk.img` (`losetup -a` shows `(deleted)`), do not detach it: it is the last copy. Copy it with `dd` to a new file first.
3. **Only if the disk is really gone, and you have looked below the mount point and for a deleted file that a loop device still has**, the renter's files are lost. Tell the renter. No live lease may be on the home.
   Stop the host, take the record out of `homes.json` **as the user that the host runs as, and not as root** (a file of root's stops the host at its next start), and start the host. The next open with the same keys
   makes a new, empty home:

```sh
cp homes.json homes.json.before
jq 'map(select(.homeId != "<home id>"))' homes.json.before > homes.json.new && chmod 600 homes.json.new && mv homes.json.new homes.json
stat -c '%U %a' homes.json      # has to say the host's user, and 600
docker volume rm charter-home-<home id>
```

The hourly removal says `disk_missing` too, for a home past its hold. Do the same.

**To make `leases.json` smaller**, take out only leases that are closed and were never paid. A paid one stays: the time that a home has paid is summed from its leases, and it says how long the disk is
kept. With the host stopped, in the data folder, as the user that the host runs as:

```sh
cp leases.json leases.json.before
jq -c 'map(select((.state == "closed" and .paidIntervals == 0) | not))' leases.json.before > leases.json.new && chmod 600 leases.json.new && mv leases.json.new leases.json
stat -c '%U %a %s' leases.json      # has to say the host's user, 600, and fewer bytes than before
```

Then start the host, and remove `leases.json.before` once it is well: it has renters' keys and scripts in it.

## Switching a server to the Rattle host

Two programs can be a server's host: `src/host/main.ts` (`charter-host.service`, the TypeScript host) and `rattle/host` (`charter-host-rattle.service`). They use the
same env file and the same data folder, so a switch is a change of service, and so is the way back. **Only one may run on a data folder.** Both units run under
`flock` on `<data folder>/host.lock`, before the program does anything, and they have `Conflicts=` with each other. So never run either program with `run` by hand: that has no lock. And never enable both
units: under a real systemd, with both enabled, a boot started neither of them 2 times in 6. `switch-host.sh` keeps exactly one enabled.

| unit, of the user `charter` | what it is |
|---|---|
| `charter-host-rattle.service` | the host. It wants the next three, so starting it starts them |
| `charter-collector.service` | `charter-host collect`: it alone has the claim key. Never beside the TypeScript host, which collects by itself. It has no `[Install]`, so it can't be enabled |
| `charter-egress.service` | Caddy on 127.0.0.1, ports 3781 (the door) and 3782 (the facilitator), since the host speaks plain HTTP only |
| `charter-host-watch.service` | the alerts, below. It takes the place of `charter-host-core-watch`, which the switch turns off and the way back turns on again |

**Once per server, with nothing stopped.** The release's `charter-host` is installed as at any release. Then, as `charter`, from the checkout:

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)
diff ~/.config/systemd/user/charter-host.service deploy/host/charter-host.service     # what this server has of its own goes into the new one first
install -m 755 rattle/bin/charter-host ~/.local/bin/charter-host-rattle
install -m 755 deploy/host/switch-host.sh deploy/host/charter-host-watch.sh deploy/ops/charter-alert.sh ~/.local/bin/
install -m 644 deploy/egress/Caddyfile ~/.config/charter/egress.Caddyfile
install -m 644 deploy/host/charter-{host,host-rattle,collector,egress,host-watch}.service ~/.config/systemd/user/
systemctl --user daemon-reload          # the host that runs goes on as it is
bash deploy/host/install-host.sh images # builds charter-disk, and whatever image of CHARTER_ALLOW_IMAGES is missing
(set -a; . ~/.config/charter/env; charter-host claim-address)     # goes into ~/.config/charter/env as CHARTER_CLAIM_ADDRESS
switch-host.sh check
```

`~/.config/charter/ops.env` has to be there too (deploy/host/ops.env.example): without it the watch calls nobody, so `check` refuses.

`check` copies the records, reads the copy with the new host, and says what stands in the way. It stops nothing and leaves no copy. The Rattle host refuses a setting that it does not know, by
its name. So the settings of the way out go in `~/.config/charter/egress.env` (mode 600) and not in the host's env, and it needs none for the usual door and facilitator.
The settings of web names are the same for both hosts. Onion homes (`CHARTER_HOME_ONION`) the Rattle host does not have, so a server with those can't switch.

To read a copy of another server's records, or an old one, by hand. It writes nothing, and asks neither Docker nor the network:

```sh
charter-host-rattle check <folder with leases.json, homes.json and x402-channels>
```

It prints how many there are of what, and nothing of whose they are. If `run` would stop at start it says why and exits with 1. With `CHARTER_CLAIM_ADDRESS` set it also compares that with the channel records.
`charter-host-rattle check` alone reads the settings of its environment.

### Before a switch: Caddy

**Do this first, on each server.** All callers come to the host through Caddy, from one address. The Rattle host takes 128 connections at once, and one is held while a body is still coming. So if Caddy passes
a request on before it has all of it, a stranger with some 130 slow requests keeps the door out, and no tick can be paid. The TypeScript host has no such number of connections, so this makes nothing worse
while it runs. No request that works today is refused: both hosts read at most 160 KiB of a body, and the largest that the door sends has about 128 KiB.

As root. In the site of the host's name in `/etc/charter-caddy/Caddyfile`, in place of the line `reverse_proxy 127.0.0.1:7401`:

```
	request_body {
		max_size 160KiB
		read_timeout 30s
	}
	reverse_proxy 127.0.0.1:7401 {
		request_buffers 164KiB
	}
```

Write `KiB` and not `KB`, which is less, and keep the buffer larger than the limit. Change nothing in the site of the web names. Make the change in a copy, check that, and write it **into** the file. A new
file in its place (`mv`, `sed -i`) is not seen in the container, which has the old one mounted:

```sh
cd /etc/charter-caddy && cp -p Caddyfile Caddyfile.before && cp -p Caddyfile Caddyfile.new
nano Caddyfile.new; diff Caddyfile Caddyfile.new
# The file is written only if the copy is valid: "Valid configuration".
docker run --rm --network none -v "$PWD/Caddyfile.new:/etc/caddy/Caddyfile:ro" caddy:2.10.2 caddy validate --config /etc/caddy/Caddyfile &&
  cat Caddyfile.new > Caddyfile && docker exec charter-caddy caddy reload --config /etc/caddy/Caddyfile
```

A reload drops no request and asks for no new certificate. Then look, as `charter`:

```sh
curl -s http://127.0.0.1:2019/config/ | jq -c '[.. | objects | {max_size, request_buffers} | select(.max_size or .request_buffers)]'     # 163840 and 167936 are in it
curl -sS https://<host name>/v1/health     # {"ok":true}
```

And look at the door after some minutes: `GET /v1/hosts` still says `listed`. To undo it: `cat Caddyfile.before > Caddyfile`, and the same reload. `sudo HOST_NAME=.. HOME_WEB_DOMAIN=.. bash deploy/host/install-host.sh`
writes these lines too, but it writes the whole file anew and restarts Caddy, so take it only where the file has nothing of its own.

`switch-host.sh check`, and `rattle` before it stops anything, ask Caddy's admin port on 127.0.0.1 for the settings that it runs with, and refuse if these lines are surely missing. If something else is in front
of the host they say `not checked`, and go on: then see to it yourself. Neither `ts` nor a repair looks at this.

**The switch, and the way back:**

```sh
switch-host.sh rattle
switch-host.sh ts          # at any time. --now: do not wait for a quiet moment, and stay there if that host answers, whatever else is wrong
```

It refuses while a lease waits for its first tick, a tick is due within 5 minutes, or a payment is under way, and says so: try again in some minutes. Then it starts the other unit, and systemd stops the one that ran
first. It waits up to 3 minutes for an answer, or until the host ended 3 times (a lock of a payment that the last minute left behind is waited for), and compares the offer (without `expiresAt` and the free homes), that each running home is still in the same box, and that each sleeping one is still there. After 20 seconds it compares
all of that again, since the rounds of a host start after its first answer. It looks at the collector and the way out, and at the last line `state:` in the Rattle host's log: `the door is known, leases not up: 0`. The
host writes one each time that this changes and each hour, and says it nowhere else. While it knows no door it lets nobody in, and it has 3 minutes to learn it.
On a server with web names it last asks the new host, as Caddy does (`/ask`), about each home whose web name the old one answered for. A clear no, five times, is wrong. No answer in time, or 503, is not, as visitors can cause those, and the script says how many web names gave no clear answer. If anything is wrong **the script goes back by itself**, and says what it compared.
A home that was closed meanwhile is not opened again by that: then it exits with 4.

**A host that answers is never given up for one that has just failed to**, whichever way it goes. If the way back leads to a host that does not come up, the one that answered is started again and stays, also with a home down, and
the script ends with 4 and says why. **There is one exception.** A Rattle host that runs may have been given settings since that it refuses, or records that it can't read, and then it can't be started again. So `ts` looks at that first, and refuses with the reason.
If it is a setting, take it out of the env file, run `ts`, and put it back. The running host does not read the file, and the TypeScript host takes what is put back at its next start.
`ts --now` goes on all the same, with a warning, which also says if a tick is due: if the TypeScript host does not come up then, no host answers. As always, `--now` waits for no quiet moment, compares nothing, and stays if that host answers badly.

**If no host answers**, run either command, at any time: `switch-host.sh ts` or `switch-host.sh rattle`. Neither refuses then, waits for a quiet moment or compares anything, and `--now` changes nothing. `check` only says it.

1. It looks whether a host answers after all: for 20 seconds, which is longer than the pause after which systemd starts one again. The host that you ask for gets up to 3 minutes from its start, if it was started less than that ago. A host that ends 3 times meanwhile is given up at once.
2. It starts the host that you ask for, again if it hangs, and if that does not answer, the other one. **The other one is first** if yours has just ended 3 times or had its 3 minutes, and for `rattle` if the Rattle host
   can't take the settings or lacks something, such as an image, unless the TypeScript host is on and gives no answer. That is looked at before the Rattle host is started, with `ts` too, and is named. The Rattle host is not started if its own program would end on what was found: a setting or a record that it refuses, or no program or unit. If something else is
   wrong it is the last resort, and then the script ends with 4: an image that is missing, a unit of another release, or `charter-host claim-address` that gives no address, which breaks the TypeScript host and the collector and not this one.
3. If neither answers it leaves the one that you asked for, or the TypeScript host if the Rattle host can't run, and says `NO HOST ANSWERS` with the reasons, and whether systemd goes on starting that host.

It exits with 0 if the host that you asked for runs, and with 4 if it is the other one, or none, or if something is wrong with it.

How long no host answers from the start of the command, at worst, if one can:

| | seconds |
|---|---|
| None is on, or one ends again and again, and the first that is tried is fine | 30 |
| The first that is tried ends again and again too | 40 |
| A host was started by hand a moment ago, and answers in the end, or the other one does | 60 |
| A host needs a minute for its start, as with a lock that was left behind | a minute more |
| A host is on and hangs, and the first that is tried is fine. systemd waits 90 seconds for one that hangs to stop | 130 |
| The same, and the first that is tried ends again and again | 150 |
| The first that is tried hangs, whether a host answered before or not: its 3 minutes, and 90 seconds to stop it | 300 |
| The host that you ask for is on, hangs, and hangs again once it is started again: it gets half the time then | 320 |
| The other one is on and hangs, and the one that you ask for hangs too | 400 |

If neither can answer, it takes up to 10 minutes until it says so. A switch between two hosts that are well takes about 10 seconds without an answer. These are from the table in `switch-host.test.sh`, which has stand-ins for the hosts and the time.
Each start of a real host may take some seconds more.

**The host that runs is the one that a boot starts, and it alone**, however `rattle` or `ts` ends, a refusal too. If a host was started or enabled by hand, either command puts that right, and `check` only says it. With both enabled, a boot was seen to start neither.

On a server where the switch to the Rattle host was finished, `rattle` only looks, and touches no host: it exits with 0, or with 4 and what is wrong. If the switch was cut off, the next run finishes it, and goes back only at a quiet moment.
If a check fails on a Rattle host that answers and could not be started again with its settings, it does not go back either, and exits with 4.
If the Rattle host is well and only its watch does not run, it stays, and the script ends with 4: nobody would be told of the next fault, so start `charter-host-watch` at once.
It exits with 0 when it is done, 1 when it refused and stopped nothing, 3 when it went back, and 4 when a person has to look now. If it was killed or the connection dropped, run it again, to either side.
What it said is in `~/.local/state/charter-switch/log`.

**The copies of the records** are in `~/.local/state/charter-switch/backup-*`, mode 700. They are of renters' leases: remove them once the server is well. Nothing puts them back, and going back does not need them.
The live files are newer, and both hosts read them. An old `x402-channels` in the place of the live one would lose vouchers.

**The collectors of two servers must not start within a minute of each other.** The facilitator limits how often claims come, and each collector has its rounds counted from its own start. So
switch, or restart, one server, and wait a minute or more before the next. After a reboot of both, start the collector of one of them again, **but look first which host runs there. On a server that has gone
back, a start of the collector stops the TypeScript host**, which collects by itself:

```sh
systemctl --user is-active charter-host-rattle && systemctl --user restart charter-collector
```

The same goes for `start` and `restart` of `charter-host-rattle` and of `charter-host` by hand: each stops the other host, with no look at what is due. `switch-host.sh` is for that. To stop both, stop them one after the other: in one command systemd refuses the second (`Transaction order is cyclic`), since each is ordered after the other. `charter-egress` and `charter-host-watch` stop nothing.

**After a switch on a server with web names, look by hand**, since the script asks only whether the names are known and opens no page of a renter's. Take one home with a server on 8080 and one with published files, note
what they answer before the switch, and compare after it: `curl -sS -o /dev/null -w '%{http_code} %{size_download}\n' https://h<home id>.<name>/`. A home that answers 502 now and did not before sends something that the Rattle host refuses:
the list is in `rattle/README.md`, "Web names". And `ls /proc/$(systemctl --user show -p MainPID --value charter-host-rattle)/fd | wc -l` is far under 4096, its limit.

**What is different while the Rattle host runs:**

- **Web names are stricter**, and have limits that the TypeScript host has not: 256 connections, 64 requests for one home, and 8 KiB a second at least for a published file. `rattle/README.md`, "Web names", has all of them.
  The log says `web names on 127.0.0.1:7402` at a start, and `the published files can't be read` of a lease once until they can be again.
- **It pulls no images.** An image that is missing is a home or a job that can't be opened. **`docker image prune -a` deletes `charter-disk`**, since no container uses it for longer than a moment, and then no home can be opened, moved to another box
  or removed. Never use it on a host. If it happened: `bash deploy/host/install-host.sh images`. The watch alerts on it.
- **A home that was paid for and whose disk is missing is refused.** The TypeScript host made a new, empty disk there, so its renter lost the files for good, even if the disk was only out of sight. Now the log says `disk_missing`
  and somebody has to look: "Home disks of the host in Rattle", above, has the steps in their order. The renter's paid time runs on meanwhile, so do it at once, and tell the renter.
- `charter-host x402 claim` still collects by hand, and `systemctl --user stop charter-host-rattle` stops the host and its watch: the collector goes on. `systemctl --user start charter-host-rattle` starts all of them again.
- A lock on a channel record that a killed program left holds a start up for about a minute. systemd tries again every 5 seconds and does not give up.

### On a switched server

`systemctl --user is-active charter-host-rattle` says `active` there. **Never `restart`, `start` or `enable` `charter-host` on it**, whatever an older part of this page or of another one says: that stops the Rattle host
and its collector with no look at what is due, and leaves a server without its watch. `npm install -g` alone replaces the program of the collector and of `charter-host x402`, not that of the host.

**A quiet moment** is one with no first tick waited for and no tick due within 5 minutes. A restart takes some seconds without an answer. This has to print 0 (with `CHARTER_DATA_DIR` in the place of the folder, if it is set):

```sh
jq '(now * 1000 + 300000) as $soon | [.[] | select(.state == "booting" or .state == "awaiting_first_tick" or (.state == "running" and (.paidThrough // 0) < $soon))] | length' ~/.local/share/charter/leases.json
```

**A setting.** Change `~/.config/charter/env`, look with the program first, and only then restart, as `charter`:

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)
cp -p ~/.config/charter/env ~/.config/charter/env.before
nano ~/.config/charter/env
(set -a; . ~/.config/charter/env; set +a; charter-host-rattle check)     # it names a setting that it does not take, and then it would not start
systemctl --user restart charter-host-rattle                             # at a quiet moment
switch-host.sh rattle                                                    # only looks. 0: all is well
```

The collector reads the same file, so after a change of `CHARTER_CLAIM_KEY_FILE`, `CHARTER_CLAIM_ADDRESS` or the data folder also `systemctl --user restart charter-collector`. A setting that only the TypeScript host knows can't stay in the file.

**A new release**, from its checkout, as `charter`. First see what this server has of its own in the files that step 3 writes over. What is to stay goes into the file of the checkout before you go on, or it is lost:

```sh
diff ~/.config/charter/egress.Caddyfile deploy/egress/Caddyfile
for it in host host-rattle collector egress host-watch; do diff ~/.config/systemd/user/charter-$it.service deploy/host/charter-$it.service; done
```

Then:

```sh
export XDG_RUNTIME_DIR=/run/user/$(id -u)
# 1. Look with the new program at the settings, and at a copy of the records. Nothing is changed. Go on only if both are fine.
(set -a; . ~/.config/charter/env; set +a
 it=$(mktemp -d) && cp -a "$CHARTER_DATA_DIR"/{leases.json,homes.json,x402-channels} "$it"/
 rattle/bin/charter-host check && rattle/bin/charter-host check "$it"; rm -rf "${it:?}")
# 2. The program of the collector, and of the TypeScript host for a way back.
npm ci && npm run build && npm install -g --prefix ~/.local .
# 3. The host, the scripts, the way out and the units. Both programs that run go on as they are.
cp -p ~/.local/bin/charter-host-rattle ~/.local/bin/charter-host-rattle.before
install -m 755 rattle/bin/charter-host ~/.local/bin/charter-host-rattle
install -m 755 deploy/host/switch-host.sh deploy/host/charter-host-watch.sh deploy/ops/charter-alert.sh ~/.local/bin/
install -m 644 deploy/egress/Caddyfile ~/.config/charter/egress.Caddyfile
install -m 644 deploy/host/charter-{host,host-rattle,collector,egress,host-watch}.service ~/.config/systemd/user/
systemctl --user daemon-reload
bash deploy/host/install-host.sh images
# 4. At a quiet moment. The watch is started again with the host.
systemctl --user restart charter-host-rattle
systemctl --user restart charter-collector        # not within a minute of the one on another server
switch-host.sh rattle                             # only looks. 0: all is well
```

If the unit or the Caddyfile of the way out changed, `systemctl --user restart charter-egress` just before the host. If the new host is not well: `install -m 755 ~/.local/bin/charter-host-rattle.before ~/.local/bin/charter-host-rattle` and
restart it again, or `switch-host.sh ts`.

**To bring homes back from a new image** (docs/deploy-home-supervision.md), restart `charter-host-rattle` where it says `charter-host`.

### The watch on the Rattle host

`charter-host-watch.sh` looks every 15 seconds and alerts through `charter-alert.sh`, as `~/.config/charter/ops.env` says. Each line has its own key, so each is said once and recovers on its own.
It names leases, homes and channels by 8 characters, since the whole id is the only key to a lease. So does the host's log: `journalctl --user -u charter-host-rattle | grep <the 8 characters>`. "Home disks of the host in Rattle", above, says how to find the whole id.

| key | what it means | what to do |
|---|---|---|
| `host-rattle-up` | The host does not run, or does not answer | `journalctl --user -u charter-host-rattle -n 50`. If it is not understood in some minutes: `switch-host.sh ts --now` |
| `host-rattle-restarts` | The host ended and systemd started it again, 3 times in 30 minutes. Between two crashes it may answer each time | As above. The log has the last words of each: `journalctl --user -u charter-host-rattle --since -1h` |
| `host-rattle-collector` | The collector does not run. Ticks go on, and nothing is collected | `journalctl --user -u charter-collector -n 50`. Start it only where `charter-host-rattle` runs. There is a week before the door may take its deposit back |
| `host-rattle-egress` | The way out does not run, so no tick with a deposit is taken | `journalctl --user -u charter-egress -n 50` |
| `host-rattle-ticks` | A tick was refused for a reason of our own, in the last 10 minutes. The message has the line of the log | A home that is not up: the lines about its lease. Records that can't be written: is the disk full, and are the files `charter`'s? |
| `host-rattle-homes` | A paid home is down and could not be brought back. It is tried again each minute, and its paid time runs on | The line says why. `disk_missing`: "Home disks of the host in Rattle", above, at once |
| `host-rattle-locks` | A lock of a channel record was removed, so a program died while it had it | Nothing, if it comes once after a crash or a kill. Otherwise the log of both |
| `host-rattle-log` | The log can't be read, so the last three are not known | `journalctl --user -u charter-host-rattle` as `charter` |
| `host-rattle-vouchers` | A voucher was not collected for 26 hours, where the collector takes one after a day; or a channel record can't be read | `charter-host x402 status` with the env, then `charter-host x402 claim` |
| `host-rattle-records` | `leases.json` or `homes.json` is over 2 MiB. While `leases.json` is over 8 MiB each open gets 503 `records_full`, and what is open goes on. The door's probe is an open too, so it fails and the door stops offering this host. Over 64 MiB nothing can be paid either. If a stranger fills it with opens, as many as the door lets through (30 an hour), 8 MiB are about 40 days, and 30 of them come after this alert | With the host stopped, take out the closed leases that were never paid, and only those: "To make `leases.json` smaller" in "Home disks of the host in Rattle", above |
| `host-rattle-images` | `charter-disk` or an allowed image is gone, or Docker does not answer | `bash deploy/host/install-host.sh images` |

## The Rattle host

(The server with Rattle's compiler, which is another matter than the host program above.) `charter-rattle-hel1`, 2.30.148.119: 12 shared CPUs, 24 GB of memory, 40 GB of swap, 451 GB of disk, Ubuntu 24.04. Log in
as root with `~/.ssh/charter_host`. **Listed since 2026-12-20 18:37Z at 0.30 USDC an hour** (0.301 to the renter with the door's fee). Host id
`fe0ace0d617c679f204fe40292b385112f55deb12fc8cd48966ef3be8c3ea03a`, URL `https://2-30-148-119.sslip.io`, offer
`rattle-1`, claim authorizer `0xDAB4C6302940FCfe31b0c6F0Ee19179a4c41B1F9`, paid to the same address as hel1. Its unit
`charter-host` runs as `charter` and is enabled. The door's `CHARTER_LARGE_HOSTS` names it.

**First paid check, 2026-12-20.** From the charter-mcp test wallet: a Rattle job with a true claim (`proved`), the same
crate with a false one (refused, Rattle's goal in the log), and a `charter-rattle-home` in which `rattle-crate prove`
proved a true claim and refused a false one. Three hours at 0.301. The host's claim and settle went through on Base
(`charter-host x402 claim` by hand, rather than waiting the two idle hours), and the pay address grew by 0.90.

**What is on it.** `install-host.sh` and `install-home.sh` as on hel1, without job DNS: no fetch job runs here, and the
Python and Rattle jobs have no network. The checkout is `/home/charter/src/charter`. The compiler is in `/srv/rattle`: it
took 3 h 41 min to build, so never delete it. To rebuild the images, as root in the checkout:

```
deploy/rattle/build-image.sh /srv/rattle
docker build --network host -t charter-home jobs/home
docker build --network host -t charter-rattle-home jobs/rattle-home
CHARTER_HOME_IMAGE=charter-rattle-home deploy/rattle/check.sh run /srv/rattle/src/rattle/bazel-bin/tests/programs/cat/cat
deploy/rattle/check.sh prove
```

**SSH and open ports.** Password login is off (`/etc/ssh/sshd_config.d/00-charter.conf`). Only 22, 80 and 443 listen on the
public address, and 22000-22099 when a home runs. A Hetzner Cloud Firewall is optional. If one is added, inbound, from any
IPv4 and IPv6 address: TCP 22, TCP 80, TCP 443, TCP 22000-22099, ICMP. Outbound: no rules, which allows everything.

### Capacity: one home and one job, or two jobs

A home gets `CHARTER_MEMORY_MIB` and `CHARTER_CPU` (16384, 8), every job `CHARTER_JOB_MEMORY_MIB` and `CHARTER_JOB_CPU`
(4096, 4), and the offer says both. With `CHARTER_MAX_LEASES=2` and `CHARTER_MAX_HOMES=1` the most that can be held is
20 GiB of the server's 22.9, so nothing counts on swap. Measured there on 2026-12-20, under gVisor, through the real CLI,
door and host code with a fake payment service:

- Beside a home holding 14.9 GiB with 8 busy processes, Rattle took 7.7 s to build and prove `examples/rattle-two`. No swap
  was used, and the home kept running.
- 19 of Rattle's own test programs and one `.rs` crate proved at 4 GiB and 4 CPUs. At 16 GiB the highest peak in any run
  was 1.9 GiB.
- A job that fills its 4 GiB, in memory or under `/tmp`, is stopped by its own wrapper and the result says so. The home
  beside it is not touched.

What two leases mean:

- One home at a time. While it is rented, one job runs beside it and a second one answers `busy`.
- Two jobs at once leave no slot for a home, though `home.free` then still says 1: it counts homes only.
- An open that nobody pays holds a slot for 90 seconds. Opens are free, so a stranger can keep the server busy; the door's
  limits on opens an hour are what bounds it.
- Sleep stays off (`CHARTER_HOME_SLEEP_MAX=0`): a home due to wake would wait for whoever holds the slot.
- Disks are 40 GiB. A new home is refused before the kept disks of closed ones could fill the server.

### Price

**0.30 an hour, set by Drew on 2026-12-20.** The server costs about 101.59 USD a month before VAT, 0.139 an hour.
If one lease runs at a time, rented hours must cover all the others. A job
beside a home pays its own hour on top:

| Price an hour | Rented hours a day to break even |
|---|---|
| 0.20 | 16.7 |
| 0.30 | 11.1 |
| 0.40, the most the door allows | 8.4 |

A 10 second proof pays for a whole hour. The door's daily probe pays one hour too, from the door's wallet to our own address.

### Going live

The door goes first. A door without `CHARTER_LARGE_HOSTS` refuses this host's price, and one without this branch does not
know its images.

1. Drew sets the price and says go. The Rattle branches are merged.
2. The door, on the box. In `door.env`:
   `CHARTER_LARGE_HOSTS=fe0ace0d617c679f204fe40292b385112f55deb12fc8cd48966ef3be8c3ea03a`. Leave `CHARTER_HOST_DEPOSIT` unset
   or at least 400000; `CHARTER_PROBE_CAPITAL_CAP` needs 500000 free, and the door's wallet that much USDC. Deploy it
   as in "The pages in Rattle" ("The door alone", or "To update the website" if `charter-pages` is installed), then check that hel1 is still
   in `GET /v1/offers`.
3. The server: put the merged commit in `/home/charter/src/charter`. As `charter`: `npm ci && npm run build && npm install -g
   --prefix ~/.local .`. As root: the image commands above, both checks included.
4. In `/home/charter/.config/charter/env`: set `CHARTER_TICK_PRICE`, and `CHARTER_DOOR_URL=https://charterhome.dev`. Read it back
   with `set -a; . ~/.config/charter/env; set +a; charter-host offer --print`.
5. As `charter`, with `XDG_RUNTIME_DIR=/run/user/$(id -u)`: `systemctl --user enable --now charter-host`. **This registers it.** (Not once the Rattle host runs there: "On a switched server".) The
   door probes within 10 minutes and pays one hour at the price. `GET https://charterhome.dev/v1/hosts` must say `listed`. If
   it says `probing`, read the door's log for the reason.
6. First paid check, from Drew's own test wallet: a Rattle job with a true claim (`proved`), the same crate with a false one
   (`failed`), then a home with `image: charter-rattle-home` in which `rattle-crate prove` passes. Three hours at the price.
   Wait for `x402 settled` in the host's log and see the USDC at the pay address before telling anyone.
7. Add the host to the checks: `charter-home-watch.timer` with an `ops.env` as on hel1.

At this price one lost answer is enough to hide the host: one refused hour is over `CHARTER_HOST_DAILY_LOSS` (0.05). It comes
back when its next probe passes. Raising that limit raises it for every host, so leave it.

### Taking it down

1. Out of the offers at once: remove `CHARTER_LARGE_HOSTS` from `door.env` and recreate `charter-door`. Its price is then
   over the ordinary maximum, so nobody can open on it, while a lease that is running keeps its price and is still paid.
2. When `leases.json` on the server has nothing running, as `charter`: `systemctl --user disable --now charter-host` (if the Rattle host runs there, `charter-host-rattle`, and `systemctl --user stop charter-collector` once all is collected), and set
   `CHARTER_DOOR_URL` back to `https://door-not-set.invalid`.
3. Stopping the host first is worse: the door shows its last offer for up to 10 minutes, and a renter's home cannot be paid for.
4. Do not use `charter-door hosts drop` unless it is for good: a dropped host cannot register again under that URL.

Rolling the door back to a build without Rattle has the same effect as step 1. Nothing on hel1 changes in either direction.

## Still open for Drew

- The box now holds a copy of the Edison bot token. A dedicated alert bot (BotFather, two minutes) would keep
  a box compromise away from Edison's chats; swap the file in `/etc/charter-ops/` and nothing else changes.
- An encrypted off-site copy of the backups, if a second location is wanted.
