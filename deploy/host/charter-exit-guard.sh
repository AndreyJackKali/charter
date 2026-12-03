#!/bin/bash
# charter-exit-guard: is Google refusing charter-anon's exit, and if so, a new circuit.
#
#   charter-exit-guard.sh [--act]
#
# Runs on the host as the host user (hel1: charter), beside charter-anon. Each run asks
# https://generativelanguage.googleapis.com/v1beta/models with a bogus x-goog-api-key through
# charter-anon's loopback SOCKS port (127.0.0.1:9152), the way a home's Gemini call goes out:
#
#   JSON back (400 "API key not valid", whatever the code)      -> ok: Google answers this exit
#   Google's HTML error page (403 "Error 403 (Forbidden)!!1",
#   or a 429 "unusual traffic" page)                             -> blocked: Google refuses the exit
#   anything else (no answer, a SOCKS error, a timeout)          -> unknown: said, nothing done
#
# Why: on 2026-12-03 every Gemini call from a hel1 home got Google's HTML 403 page, even with a
# bogus key, because the exit was 212.232.18.219. Hermes reported it as a rejected sign-in. A
# reload of charter-anon (SIGHUP, which retires every circuit already used) fixed it at once: the
# same bogus key then got a normal JSON 400.
#
# The probe uses one fixed SOCKS username, so anon keeps it on one circuit until that circuit is
# 10 minutes old (MaxCircuitDirtiness), the way a home's circuit lives. It is its own isolation
# group (its own listener and username), so it never rides a home's circuit: it is a stand-in home
# drawing from the same exits, not a view of any one home. A block it sees is either a blocked
# share of the exits or its own unlucky exit; a reload costs little either way.
#
# Blocked, the run asks once more on the same circuit (EXIT_GUARD_CONFIRM_SECONDS later, default 3)
# so one odd answer does nothing. Confirmed, and with --act, it reloads charter-anon, at most once
# every EXIT_GUARD_RELOAD_MINUTES (default 30), then asks again after EXIT_GUARD_SETTLE_SECONDS
# (default 10). The reload is the same signal charter-host sends when it adds or removes a home:
# SIGHUP to the pid in anon's PidFile, after checking that pid is anon, as the host user that owns
# it, so it needs no sudo. Why not ExcludeExitNodes: anon names exits by fingerprint or listed
# address, and the address Google sees is not the one listed (212.232.18.219 is no relay's address
# in hel1's consensus), so there is nothing to exclude; with ControlPort 0 there is no way to ask
# which relay a circuit used. Why not a stream isolation option: isolation decides which streams
# share a circuit, not which exit it takes. A reload does not move a stream already open: a client
# holding one connection open keeps its exit until it reconnects.
#
# With --act it also tells charter-alert.sh, under the key anon-exit: nothing while reloads clear
# it (each reload is one line in exit-guard.log), one "fail" when the exit has been blocked
# EXIT_GUARD_ALERT_RUNS runs in a row (default 3, so about 15 minutes at the timer's 5), one "ok"
# when Google answers again. Without --act it probes, prints one line and changes nothing.
#
# Config: $CHARTER_OPS_ENV (default ~/.config/charter/ops.env), the keys charter-alert.sh reads,
# plus EXIT_GUARD_SOCKS (default 127.0.0.1:9152; empty asks directly, for tests), EXIT_GUARD_URL,
# EXIT_GUARD_PIDFILE (default ~/.local/share/charter/anon/anon.pid), EXIT_GUARD_RELOAD_MINUTES,
# EXIT_GUARD_ALERT_RUNS, EXIT_GUARD_CONFIRM_SECONDS, EXIT_GUARD_SETTLE_SECONDS, and for tests
# EXIT_GUARD_PROBE (a command that prints "<http code> <content type>") and EXIT_GUARD_RELOAD (a
# command run in place of the signal). State: $CHARTER_OPS_STATE (default
# ~/.local/state/charter-ops): exit-guard.reload.at, exit-guard.runs, exit-guard.log.
# Install: deploy/host/charter-exit-guard.timer.
set -uo pipefail
export PATH="/usr/local/bin:/usr/bin:/bin"
here="$(cd "$(dirname "$0")" && pwd)"
export CHARTER_OPS_ENV="${CHARTER_OPS_ENV:-$HOME/.config/charter/ops.env}"
export CHARTER_OPS_STATE="${CHARTER_OPS_STATE:-$HOME/.local/state/charter-ops}"
# The env file fills in what the environment did not set, so a variable given on the
# command line wins over the file.
if [ -r "$CHARTER_OPS_ENV" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"; v="${line#*=}"
    [ -z "${!k+x}" ] && export "$k=$v"
  done < "$CHARTER_OPS_ENV"
fi
SOCKS="${EXIT_GUARD_SOCKS-127.0.0.1:9152}"
URL="${EXIT_GUARD_URL:-https://generativelanguage.googleapis.com/v1beta/models}"
PIDFILE="${EXIT_GUARD_PIDFILE:-$HOME/.local/share/charter/anon/anon.pid}"
RELOAD_MINUTES="${EXIT_GUARD_RELOAD_MINUTES:-30}"
ALERT_RUNS="${EXIT_GUARD_ALERT_RUNS:-3}"
CONFIRM="${EXIT_GUARD_CONFIRM_SECONDS:-3}"
SETTLE="${EXIT_GUARD_SETTLE_SECONDS:-10}"
ST="$CHARTER_OPS_STATE"
mkdir -p "$ST"
ALERT="${CHARTER_ALERT:-$here/charter-alert.sh}"
[ -x "$ALERT" ] || ALERT=/usr/local/bin/charter-alert.sh
act=0
[ "${1:-}" = "--act" ] && act=1

ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
note() { echo "$(ts) $*" >> "$ST/exit-guard.log"; }
say() { # say ok|fail <title> <detail>
  echo "$1 anon-exit $2: $3"
  [ "$act" = 1 ] || return 0
  if [ -x "$ALERT" ]; then "$ALERT" anon-exit "$1" "$2" "$3"; else echo "exit-guard: no charter-alert.sh, not sent"; fi
}

# The code and content type of the answer, "000 -" when there was none.
probe() {
  if [ -n "${EXIT_GUARD_PROBE:-}" ]; then $EXIT_GUARD_PROBE; return; fi
  local out
  # A fixed SOCKS username keeps the probe on one circuit (anon isolates by SOCKS auth).
  out=$(curl -sS -o /dev/null -m 60 --connect-timeout 45 \
    ${SOCKS:+--proxy "socks5h://charter-exit-guard:probe@$SOCKS"} \
    -H 'x-goog-api-key: charter-exit-guard-not-a-key' \
    -w '%{http_code} %{content_type}' "$URL" 2>/dev/null) || true
  echo "${out:-000 -}"
}

# ok, blocked or unknown, from "<code> <content type>".
classify() {
  local code="${1%% *}" type
  type=$(printf '%s' "${1#* }" | tr '[:upper:]' '[:lower:]')
  case "$type" in
    application/json*) echo ok ;;
    text/html*) case "$code" in 403|429) echo blocked ;; *) echo unknown ;; esac ;;
    *) echo unknown ;;
  esac
}

# SIGHUP to anon, as charter-host does it: the pid from the pid file, and only if it is anon.
reload() {
  if [ -n "${EXIT_GUARD_RELOAD:-}" ]; then $EXIT_GUARD_RELOAD; return; fi
  local pid comm
  pid=$(tr -d '[:space:]' < "$PIDFILE" 2>/dev/null) || pid=""
  case "$pid" in ''|*[!0-9]*) echo "no pid in $PIDFILE"; return 1 ;; esac
  comm=$(cat "/proc/$pid/comm" 2>/dev/null) || comm=""
  [ "$comm" = anon ] || { echo "pid $pid from $PIDFILE is ${comm:-not running}, not anon"; return 1; }
  kill -HUP "$pid" 2>&1
}

got=$(probe); verdict=$(classify "$got")
if [ "$verdict" = blocked ]; then
  sleep "$CONFIRM"
  again=$(probe)
  if [ "$(classify "$again")" != blocked ]; then
    echo "flake anon-exit: $got, then $again on the same circuit; nothing done"
    [ "$act" = 1 ] && note "flake: $got, then $again"
    verdict=$(classify "$again"); got="$again"
  fi
fi

case "$verdict" in
  ok)
    [ "$act" = 1 ] && rm -f "$ST/exit-guard.runs"
    say ok "Google answers through charter-anon" "$got from $URL with a bogus key" ;;
  unknown)
    echo "unknown anon-exit: $got from $URL; not a Google block, nothing done" ;;
  blocked)
    if [ "$act" = 0 ]; then echo "blocked anon-exit: Google's error page ($got) through charter-anon; without --act nothing is done"; exit 0; fi
    runs=$(( $(cat "$ST/exit-guard.runs" 2>/dev/null || echo 0) + 1 ))
    now=$(date +%s); last=$(cat "$ST/exit-guard.reload.at" 2>/dev/null || echo 0)
    if [ $(( now - last )) -ge $(( RELOAD_MINUTES * 60 )) ]; then
      if why=$(reload); then
        echo "$now" > "$ST/exit-guard.reload.at"
        sleep "$SETTLE"
        after=$(probe)
        if [ "$(classify "$after")" = ok ]; then
          note "blocked ($got), reloaded charter-anon, cleared ($after)"
          echo "reloaded anon-exit: blocked ($got), reloaded charter-anon, now $after"
          rm -f "$ST/exit-guard.runs"
          say ok "Google answers through charter-anon" "$after after a reload"
          exit 0
        fi
        note "blocked ($got), reloaded charter-anon, still $after"
        did="reloaded charter-anon, still $after"
      else
        note "blocked ($got), reload failed: $why"
        did="reload failed: $why"
      fi
    else
      did="last reload $(( (now - last) / 60 )) min ago, the next in $(( RELOAD_MINUTES - (now - last) / 60 )) min at the soonest"
      note "blocked ($got), $did"
    fi
    echo "$runs" > "$ST/exit-guard.runs"
    echo "blocked anon-exit: Google's error page ($got), run $runs; $did"
    if [ "$runs" -ge "$ALERT_RUNS" ]; then
      say fail "Google refuses charter-anon's exits" "Gemini calls from homes get Google's HTML error page ($got) in $runs runs in a row; $did. A home's agent may report it as a rejected sign-in. By hand: sudo systemctl reload charter-anon, then a bogus key should get JSON 400."
    fi ;;
esac
exit 0
