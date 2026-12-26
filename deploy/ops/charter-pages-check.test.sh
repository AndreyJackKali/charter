#!/bin/bash
# Test for charter-pages-check.sh with stand-ins for docker and curl, also in charter-alert.sh. It needs no network.
#   bash deploy/ops/charter-pages-check.test.sh      (needs timeout, of coreutils)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/state" "$T/home/log"
fails=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; fails=1; }
# docker: `inspect` and `exec` give what a file says of the container. With $T/hang, the command that it names ("inspect", or "inspect <container>")
# does not end, not on a TERM either. With $T/warn, each call also has a warning.
cat > "$T/bin/docker" <<'S'
#!/bin/bash
[ ! -e "$T/warn" ] || echo 'WARNING: Error loading config file: permission denied' >&2
case "$(cat "$T/hang" 2>/dev/null)" in "$1"|"$1 ${@: -1}") hang=1 ;; *) hang=0 ;; esac
if [ "$hang" = 1 ]; then trap '' TERM; for _ in $(seq 40); do sleep 1; done; fi
[ ! -e "$T/no-daemon" ] || { echo 'Cannot connect to the Docker daemon' >&2; exit 1; }
case "$1" in
  inspect) cat "$T/${@: -1}.inspect" 2>/dev/null || { echo "Error: No such object" >&2; exit 1; } ;;
  exec) cat "$T/$2.files" 2>/dev/null || { echo 'Error response from daemon: container is not running' >&2; exit 1; } ;;
  *) exit 9 ;;
esac
S
chmod +x "$T/bin/docker"
# curl, as a function that every script started from here has in the place of the program, whatever its PATH. For Telegram: what came, and whether the token was in the
# address, unless $T/no-telegram is there. Else the status and the body from a file named after the address; without one there is no answer.
curl() {
  local url="${*: -1}" file status body
  case "$url" in
    https://api.telegram.org/*)
      [ ! -e "$T/no-telegram" ] || return 22
      case "$url" in *botsecret-token/*) echo 'with the token' >> "$T/telegram" ;; esac
      printf '%s\n' "$*" | grep -v api.telegram.org >> "$T/telegram"; return 0 ;;
  esac
  file="$T/$(printf %s "${url#http://}" | tr '/:' '__')"
  [ -e "$file" ] || return 7
  { read -r status; body="$(cat)"; } < "$file"
  printf '%s' "$body"
  case "$*" in *'%{http_code}'*) printf '\n%s' "$status" ;; *) [ "$status" = 200 ] || return 22 ;; esac
}
export -f curl; export T
run() { CHARTER_OPS_PATH="$T/bin:/usr/bin:/bin" CHARTER_OPS_ENV="${ENV_FILE:-/nonexistent}" CHARTER_PAGES_HOME="$T/home" CHARTER_OPS_STATE="$T/state" DOCKER_SECONDS=1 "$here/charter-pages-check.sh" "$@" 2>&1; }
is() { echo "$2|$3|$1|$4|0|10.0.0.2" > "$T/charter-pages.inspect"; }   # is <id> <status> <health> <started>
pages() { printf '%s\n%s' "$1" "$2" > "$T/10.0.0.2_3702_rattle"; }        # pages <status> <body>: what it gives for /rattle
door() { printf '%s\n%s' "$1" "$2" > "$T/10.0.0.3_3701_rattle"; }
files() { local c="$1"; shift; printf '%s\n' "$@" > "$T/$c.files"; }      # files <container> <"sum  ./name">...
of() { cat "$T/state/$1.state" 2>/dev/null || echo none; }
# expect <exit> <text> <alert states of pages/pages-restart/pages-differs> <name>
expect() {
  out="$(run --alert)"; rc=$?; st="$(of pages)/$(of pages-restart)/$(of pages-differs)"
  if [ "$rc" = "$1" ] && grep -qF -- "$2" <<<"$out" && [ "$st" = "$3" ]; then pass "$4"; else fail "$4: exit $rc, $st: $out"; fi
}
says() { if grep -qF -- "$1" <<<"$out"; then pass "it says: $1"; else fail "it does not say: $1: $out"; fi; }
# sent <key> <DOWN count> <RECOVERED count>
sent() {
  local d r; d="$(grep -c "^[^ ]* $1 DOWN" "$T/state/alerts.log")"; r="$(grep -c "^[^ ]* $1 RECOVERED" "$T/state/alerts.log")"
  if [ "$d/$r" = "$2/$3" ]; then pass "$1: $2 alerts, $3 all-clears"; else fail "$1: $d alerts and $r all-clears, not $2 and $3"; fi
}
SAME=('aa  ./app.js' 'bb  ./home.html' 'cc  ./llms.txt' 'dd  ./fonts/a')
MEANWHILE='Visitors get the pages from the door meanwhile'
echo "running||door|x|0|10.0.0.3" > "$T/charter-door.inspect"
pages 200 page; door 200 page; files charter-pages "${SAME[@]}"; files charter-door "${SAME[@]}"

mv "$T/home" "$T/gone"; expect 0 'not installed' ok/ok/ok 'not installed: no fault'; mv "$T/gone" "$T/home"
expect 1 'there is no container charter-pages' ok/ok/ok 'the folder is there and the container is not, once: it may be in the middle of a deploy'
expect 1 'there is no container charter-pages' fail/ok/ok 'twice: alert'
says "$MEANWHILE"; says 'nothing to compare'
is a running healthy t1
expect 0 'charter-pages is healthy' ok/ok/ok 'healthy, and the same website'
says 'the same files as the door, and the same /rattle'
sent pages 1 1; sent pages-restart 0 0; sent pages-differs 0 0

is a running unhealthy t1; expect 1 'is running and unhealthy' ok/ok/ok 'unhealthy, once'
is a exited unhealthy t1; expect 1 'is exited' fail/ok/ok 'then stopped: the second look in a row alerts'
expect 1 'is exited' fail/ok/ok 'and once only'; says 'nothing to compare'
sent pages 2 1
is a running healthy t1; expect 0 'is healthy' ok/ok/ok 'healthy again'; sent pages 2 2

# Whether the door stands in is looked at, not assumed.
is a exited healthy t1; rm "$T/10.0.0.3_3701_rattle"; expect 1 'The door did not answer just now either' ok/ok/ok 'stopped, and the door gives nothing'
if grep -qF "$MEANWHILE" <<<"$out"; then fail 'it says that the door stands in'; else pass 'and it does not say that the door stands in'; fi
door 503 busy; expect 1 'The door did not answer just now either' fail/ok/ok 'a 503 of the door is no page'
door 200 page; is a running healthy t1; expect 0 'is healthy' ok/ok/ok 'both again'; sent pages 3 3

is a running healthy t2; expect 1 'started again' ok/fail/ok 'the same container with another start: at once'
expect 0 'is healthy' ok/ok/ok 'no other since: over'; sent pages-restart 1 1
is a running starting t3; expect 1 'is running and starting' ok/fail/ok 'it started again, and is starting: that alone says nothing yet'
is a running starting t4; expect 1 'is running and starting' fail/fail/ok 'still starting at the next look'
is a running healthy t4; expect 0 'is healthy' ok/ok/ok 'over'; sent pages 4 4; sent pages-restart 2 2
is b running healthy t5; expect 0 'is healthy' ok/ok/ok 'another container, as after a deploy, is no restart'

# A look by hand changes nothing: the next one still sees the restart.
is b running healthy t6; out="$(run)"; if [ $? = 1 ] && grep -q 'started again' <<<"$out" && [ "$(of pages-restart)" = ok ]; then pass 'by hand it says so and alerts nothing'; else fail "by hand: $out"; fi
expect 1 'started again' ok/fail/ok 'and the timer still alerts'
expect 0 'is healthy' ok/ok/ok 'over'; sent pages-restart 3 3

# Any file, not only the one that is asked for.
files charter-door 'a2  ./app.js' 'bb  ./home.html' 'cc  ./llms.txt' 'dd  ./fonts/a'
expect 1 'not the website of the door: ./app.js.' ok/ok/ok 'one script is older, once: a deploy may be under way'
expect 1 'not the website of the door: ./app.js.' ok/ok/fail 'twice: alert'
files charter-door "${SAME[@]}"; expect 0 'the same files' ok/ok/ok 'the same again'; sent pages-differs 1 1
files charter-door 'a2  ./app.js' 'b2  ./home.html' 'c2  ./llms.txt' 'd2  ./fonts/a' 'ee  ./new.html'
expect 1 './app.js ./fonts/a ./home.html and 2 more' ok/ok/ok 'many: the first three by name'
files charter-door "${SAME[@]}" 'ee  ./new.html'; expect 1 'not the website of the door: ./new.html.' ok/ok/fail 'one that is only at the door'
files charter-door "${SAME[@]:1}"; expect 1 'not the website of the door: ./app.js.' ok/ok/fail 'one that is only in charter-pages'
files charter-door "${SAME[@]}"; expect 0 'the same files' ok/ok/ok 'the same again'; sent pages-differs 2 2
# The page of a setting, CHARTER_RATTLE_PAGE.
pages 404 none; expect 1 'another answer to /rattle' ok/ok/ok 'the page is shown by one only, once'
expect 1 'another answer to /rattle' ok/ok/fail 'twice: alert'
door 404 none; expect 0 'the same /rattle' ok/ok/ok 'hidden by both is the same'
door 200 page; pages 200 other; expect 1 'another answer to /rattle' ok/ok/ok 'other bytes'
rm "$T/10.0.0.2_3702_rattle"; expect 1 'gives no /rattle' ok/ok/fail 'healthy and no answer'
pages 500 x; expect 1 'gives no /rattle' ok/ok/fail 'a 500 is none either'
pages 200 page; expect 0 'the same files' ok/ok/ok 'over'; sent pages-differs 4 4
rm "$T/charter-pages.files"; expect 1 'the files of charter-pages can not be read' ok/ok/ok 'its files can not be read, once'
expect 1 'the files of charter-pages can not be read' ok/ok/fail 'twice: alert'
# Without the door there is nothing to compare with. That is the canary's to say, and it does not end a fault.
rm "$T/10.0.0.3_3701_rattle"; expect 0 'nothing to compare' ok/ok/fail 'the door gives none: the fault stands'
door 200 page; rm "$T/charter-door.files"; files charter-pages "${SAME[@]}"; expect 0 'nothing to compare' ok/ok/fail 'nor can its files be read: the same'
files charter-door "${SAME[@]}"; expect 0 'the same files' ok/ok/ok 'both again'; sent pages-differs 5 5

# A Docker that does not end, and one that is not there.
for what in inspect exec; do
  echo $what > "$T/hang"; from=$SECONDS; expect 1 'Docker does not answer' ok/ok/ok "docker $what hangs, once"
  if [ $((SECONDS - from)) -le 12 ]; then pass "it took $((SECONDS - from)) s"; else fail "it took $((SECONDS - from)) s"; fi
  [ $what = inspect ] && states=fail/ok/ok || states=ok/ok/fail
  expect 1 'Docker does not answer' $states "docker $what hangs, twice: alert"
  rm "$T/hang"; expect 0 'is healthy' ok/ok/ok 'it answers again'
done
# Only the look at the door hangs: that is Docker's fault, not the door's.
echo 'inspect charter-door' > "$T/hang"; expect 1 'Docker does not answer for charter-door' ok/ok/ok 'docker inspect charter-door hangs, once'
if grep -q 'The door did not answer\|the door gives no answer' <<<"$out"; then fail "it blames the door: $out"; else pass 'and the door is not blamed'; fi
expect 1 'Docker does not answer for charter-door' ok/ok/fail 'twice: alert'
is b exited healthy t6; expect 1 'Whether the door answers is not known' ok/ok/fail 'and charter-pages is stopped too'
is b running healthy t6; rm "$T/hang"; expect 0 'is healthy' ok/ok/ok 'it answers again'
# A warning beside a good answer is no part of it, and beside an error it hides nothing.
touch "$T/warn"; expect 0 'the same files' ok/ok/ok 'Docker warns, and answers'
mv "$T/charter-pages.inspect" "$T/kept"; expect 1 'there is no container charter-pages' ok/ok/ok 'Docker warns, and there is no container'
mv "$T/kept" "$T/charter-pages.inspect"; rm "$T/warn"; expect 0 'is healthy' ok/ok/ok 'over'
touch "$T/no-daemon"; expect 1 'Docker does not answer' ok/ok/ok 'no daemon is not "no container"'; rm "$T/no-daemon"
expect 0 'is healthy' ok/ok/ok 'over'

# With a channel: a restart whose alert could not be sent is said again, until it was.
echo secret-token > "$T/token"; printf 'TELEGRAM_BOT_TOKEN_FILE=%s\nTELEGRAM_CHAT_ID=7\n' "$T/token" > "$T/env"; ENV_FILE="$T/env"
is b running healthy t7; touch "$T/no-telegram"; expect 1 'started again' ok/fail/ok 'a restart, and Telegram does not take the message'
expect 1 'started again' ok/fail/ok 'so the next look still has it'
if [ -e "$T/telegram" ]; then fail 'something was sent'; else pass 'nothing was sent yet'; fi
rm "$T/no-telegram"; expect 1 'started again' ok/fail/ok 'now it is taken'
if grep -q 'with the token' "$T/telegram" && grep -q 'chat_id=7' "$T/telegram" && grep -q 'has started again' "$T/telegram"; then pass 'the message went out, with the token in the address'; else fail "sent: $(cat "$T/telegram" 2>&1)"; fi
expect 0 'is healthy' ok/ok/ok 'and once: over'
# The token was read for these. It is nowhere but in the address.
all="$(run; run --alert)"
if grep -q secret-token <<<"$all$out" || grep -rq secret-token "$T/state" "$T/telegram"; then fail 'the token is written somewhere'; else pass 'the token is written nowhere'; fi
if [ "$fails" = 0 ]; then echo ok; else echo FAILED; exit 1; fi
