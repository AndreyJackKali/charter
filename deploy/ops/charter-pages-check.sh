#!/bin/bash
# charter-pages-check: is charter-pages, the website in Rattle, up, has it started again, and is its website that of the door?
#
#   charter-pages-check.sh [--alert]
#
# Run by charter-ops-check.sh every 5 minutes. While charter-pages does not answer, Caddy asks the door for the pages (deploy/door/Caddy.snippet), so nobody
# else would notice. Three kinds of trouble, each with its own alert key, so one never mutes the other and each recovers on its own:
#   pages          the container is not there, does not run, or is not healthy, or Docker does not answer. On the second look in a row, as a deploy has a
#                  moment without it.
#   pages-restart  the same container has started again since the last look: a crash, too much memory, a restart of the machine, or somebody. At once, and
#                  again at each look until the message was sent. Then over at the next look without one. A container made anew, as by a deploy, is none.
#   pages-differs  the files of the two containers are not the same, or their answers to /rattle, which depend on CHARTER_RATTLE_PAGE too. On the second look in
#                  a row, as both are not deployed at one moment. If the door gives nothing there is nothing to compare with, and this key is left as it is.
# While there is no folder CHARTER_PAGES_HOME (/root/charter-pages) it is not installed, and that is no fault.
# --alert sends each key through charter-alert.sh and keeps the last start in $CHARTER_OPS_STATE/pages.seen. Without it nothing is changed.
# A call of Docker that takes DOCKER_SECONDS (10) is ended, so that this never holds up the checks after it.
# What to do: docs/ops.md, "The pages in Rattle".
set -uo pipefail
export PATH="${CHARTER_OPS_PATH:-/usr/local/bin:/usr/bin:/bin}"
export LC_ALL=C
ENV_FILE="${CHARTER_OPS_ENV:-/etc/charter-ops/env}"
if [ -r "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [ -z "${!k+x}" ] && export "$k=$v"
  done < "$ENV_FILE"
fi
STATE="${CHARTER_OPS_STATE:-/var/lib/charter-ops}"
SEEN="$STATE/pages.seen"
NETWORK=relay_deploy_net
DOCS='docs/ops.md, "The pages in Rattle"'
here="$(cd "$(dirname "$0")" && pwd)"
alert=0; [ "${1:-}" = "--alert" ] && alert=1
bad=0

# report <key> <title> ok <message>, or report <key> <title> <fails in a row before an alert> <message>
report() {
  if [ "$3" = ok ]; then
    echo "ok: $4"
    [ "$alert" = 1 ] && "$here/charter-alert.sh" "$1" ok "$2" "$4"
  else
    echo "FAIL: $4"
    [ "$alert" = 1 ] && FAIL_AFTER="$3" "$here/charter-alert.sh" "$1" fail "$2" "$4"
    bad=1
  fi
  return 0
}
up() { report pages 'Charter pages: the container' "$@"; }
restart() { report pages-restart 'Charter pages: started again' "$@"; }
differs() { report pages-differs 'Charter pages: not the website of the door' "$@"; }
nothing() { echo "skipped: nothing to compare: $1"; }

# docker, for a limited time. What it says beside its answer, such as a warning, is read only when the call fails. It returns 1 if there is no such container, or it does not run, and 2 if Docker does not answer.
ERR="$(mktemp)" || ERR=/dev/null
[ "$ERR" = /dev/null ] || trap 'rm -f "$ERR"' EXIT
dock() {
  local out rc
  out="$(timeout -k 2 "${DOCKER_SECONDS:-10}" docker "$@" 2>"$ERR")"; rc=$?
  if [ "$rc" = 0 ]; then printf '%s\n' "$out"; return 0; fi
  [ "$rc" != 124 ] && [ "$rc" != 137 ] && grep -qiE 'no such|not running' "$ERR" && return 1
  return 2
}
look() {
  dock inspect -f '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.Id}}|{{.State.StartedAt}}|{{.RestartCount}}|{{with index .NetworkSettings.Networks "'"$NETWORK"'"}}{{.IPAddress}}{{end}}' "$1"
}
# files <container> <folder>: a line for each file, "<sum>  ./<name>".
files() { dock exec "$1" sh -c "cd $2 && find . -type f -exec sha256sum {} +"; }
# A sum of the status and the bytes of /rattle. 200 and 404 are answers. It fails with anything else.
page() {
  local it
  [ -n "${1%%:*}" ] && it="$(curl -sS -m 5 -w '\n%{http_code}' "http://$1/rattle" 2>/dev/null)" || return 1
  case "${it##*$'\n'}" in 200|404) cksum <<<"$it" ;; *) return 1 ;; esac
}

if [ ! -d "${CHARTER_PAGES_HOME:-/root/charter-pages}" ]; then
  for it in up restart differs; do $it ok 'charter-pages is not installed here'; done
  exit 0
fi
it="$(look charter-pages)"; rc=$?
if [ "$rc" = 2 ]; then
  up 2 "Docker does not answer, so nothing is known of charter-pages. $DOCS"
  nothing 'Docker does not answer'
  exit 1
fi
door=''; theirs=''
its="$(look charter-door)"; doorRc=$?
IFS='|' read -r _ _ _ _ _ door <<<"$its"
if [ "$doorRc" = 2 ]; then stands="Whether the door answers is not known: Docker does not answer for charter-door. $DOCS"
elif theirs="$(page "${door:-}:3701")"; then stands="Visitors get the pages from the door meanwhile: it answered just now. $DOCS"
else theirs=''; stands="The door did not answer just now either: look at that first. $DOCS"; fi
if [ "$rc" = 1 ]; then
  up 2 "there is no container charter-pages. $stands"
  nothing 'there is no container charter-pages'
  exit 1
fi
IFS='|' read -r status health id started restarts address <<<"$it"

if [ "$status $health" = 'running healthy' ]; then up ok 'charter-pages is healthy'
elif [ "$status" = running ]; then up 2 "charter-pages is running and ${health:-has no health check}. $stands"
else up 2 "charter-pages is $status. $stands"; fi

seen=1
read -r seenId seenStart < <(cat "$SEEN" 2>/dev/null)
if [ "${seenId:-}" = "$id" ] && [ "$seenStart" != "$started" ]; then
  restart 1 "charter-pages has started again, at $started ($restarts times by Docker itself). Why: docker logs charter-pages, and dmesg for its memory. $DOCS"
  # charter-alert.sh leaves this file once a message went out.
  [ -e "$STATE/pages-restart.state.alerted" ] || seen=0
else restart ok 'charter-pages has not started again since the last look'; fi
[ "$alert$seen" = 11 ] && mkdir -p "$STATE" && echo "$id $started" > "$SEEN"

if [ "$status $health" != 'running healthy' ]; then nothing 'charter-pages is not healthy'; exit "$bad"; fi
if [ "$doorRc" = 2 ]; then differs 2 "Docker does not answer for charter-door, so the two are not compared. $DOCS"; exit "$bad"; fi
if [ -z "$theirs" ]; then nothing 'the door gives no answer to /rattle'; exit "$bad"; fi
theirFiles="$(files charter-door /app/web/dist)"; theirRc=$?
if [ "$theirRc" = 2 ]; then differs 2 "Docker does not answer, or the files of charter-door can not be read. $DOCS"; exit "$bad"; fi
if [ "$theirRc" = 1 ]; then nothing 'the files of the door can not be read'; exit "$bad"; fi
if ! ourFiles="$(files charter-pages /web)"; then differs 2 "Docker does not answer, or the files of charter-pages can not be read. $DOCS"; exit "$bad"; fi
# A name whose line is not the same in both.
names="$(printf '%s\n' "$ourFiles" "$theirFiles" | sort | uniq -u | sed -E 's/^[^ ]+ +//' | sort -u)"
if [ -n "$names" ]; then
  count="$(wc -l <<<"$names")"; first="$(head -3 <<<"$names" | paste -sd ' ' -)"
  [ "$count" -gt 3 ] && first="$first and $((count - 3)) more"
  differs 2 "charter-pages has not the website of the door: $first. Build both from the same tree, and start both: $DOCS"
elif ! ours="$(page "$address:3702")"; then differs 2 "charter-pages is healthy and gives no /rattle. $stands"
elif [ "$ours" != "$theirs" ]; then differs 2 "charter-pages gives another answer to /rattle than the door, from the same files: is CHARTER_RATTLE_PAGE the same for both? $DOCS"
else differs ok 'charter-pages has the same files as the door, and the same /rattle'; fi
exit "$bad"
