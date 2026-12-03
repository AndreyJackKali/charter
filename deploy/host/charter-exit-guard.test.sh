#!/bin/bash
# A check of charter-exit-guard.sh on fakes: no anon, no Google, no alerts sent, nothing
# signalled. Needs bash, curl and python3; runs on Linux or macOS, beside charter-exit-guard.sh:
#   bash charter-exit-guard.test.sh
# Part 1 fakes the probe (EXIT_GUARD_PROBE, answers taken in order from a list), the reload
# (EXIT_GUARD_RELOAD) and charter-alert.sh, and walks: ok, a block a reload clears, blocks held
# by the rate limit until the third run alerts, recovery, a one-off block, no answer, a JSON 403,
# a reload that does not clear it, a reload that fails, and a run without --act.
# Part 2 runs the real probe (curl, no SOCKS) against a local server that answers like Google
# does: its HTML 403 page, then the JSON 400 for a bad key.
# Part 3 runs the real reload against a pid file naming a process that is not anon: refused,
# and the process is not signalled. Exits non-zero on the first wrong line.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
guard="$here/charter-exit-guard.sh"
T=$(mktemp -d); srv=""
trap '[ -n "$srv" ] && { kill "$srv"; wait "$srv"; } 2>/dev/null; rm -rf "$T"' EXIT
fails=0
want() { # want <output> <pattern> <label>
  if printf '%s\n' "$1" | grep -qE -- "$2"; then echo "  pass: $3"; else echo "  FAIL: $3 (no line matching: $2)"; fails=$((fails + 1)); fi
}
lacks() { # lacks <output> <pattern> <label>
  if printf '%s\n' "$1" | grep -qE -- "$2"; then echo "  FAIL: $3 (a line matches: $2)"; fails=$((fails + 1)); else echo "  pass: $3"; fi
}
count() { [ -f "$1" ] && wc -l < "$1" | tr -d ' ' || echo 0; }

# The fake probe prints the next answer from $T/answers; the fake reload and alert log their calls.
printf '#!/bin/sh\nhead -n 1 %s/answers\ntail -n +2 %s/answers > %s/answers.rest\nmv %s/answers.rest %s/answers\n' "$T" "$T" "$T" "$T" "$T" > "$T/probe"
printf '#!/bin/sh\necho reload >> %s/reloads\n' "$T" > "$T/reload"
printf '#!/bin/sh\necho "$@" >> %s/alerts\n' "$T" > "$T/alert"
printf '#!/bin/sh\necho "kill: no such process"\nexit 1\n' > "$T/reload-fails"
chmod +x "$T/probe" "$T/reload" "$T/alert" "$T/reload-fails"
J='400 application/json; charset=UTF-8'
H='403 text/html; charset=UTF-8'
answers() { printf '%s\n' "$@" > "$T/answers"; }
run() { # run [args]: the guard on the fakes, with no waits
  CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state" CHARTER_ALERT="$T/alert" \
    EXIT_GUARD_PROBE="$T/probe" EXIT_GUARD_RELOAD="${RELOAD_CMD:-$T/reload}" \
    EXIT_GUARD_CONFIRM_SECONDS=0 EXIT_GUARD_SETTLE_SECONDS=0 bash "$guard" "$@"
}

echo "== part 1: ok"
answers "$J"; out=$(run --act); echo "$out"
want "$out" '^ok anon-exit Google answers through charter-anon: 400 application/json' "JSON 400 is ok"
want "$(cat "$T/alerts")" '^anon-exit ok ' "ok told to charter-alert"
[ "$(count "$T/reloads")" = 0 ] && echo "  pass: no reload" || { echo "  FAIL: reloaded on ok"; fails=$((fails + 1)); }

echo "== part 1: a block a reload clears"
answers "$H" "$H" "$J"; out=$(run --act); echo "$out"
want "$out" '^reloaded anon-exit: blocked \(403 text/html; charset=UTF-8\), reloaded charter-anon, now 400 application/json' "confirmed block, reload, cleared"
[ "$(count "$T/reloads")" = 1 ] && echo "  pass: one reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }
want "$(cat "$T/state/exit-guard.log")" 'blocked \(403 text/html; charset=UTF-8\), reloaded charter-anon, cleared' "the reload is logged"
[ -s "$T/state/exit-guard.reload.at" ] && echo "  pass: reload time kept" || { echo "  FAIL: no reload time"; fails=$((fails + 1)); }
lacks "$(cat "$T/alerts")" 'fail' "a cleared block sends no fail"

for n in 1 2; do
  echo "== part 1: blocked again, held by the rate limit, run $n"
  answers "$H" "$H"; out=$(run --act); echo "$out"
  want "$out" "^blocked anon-exit: Google's error page \(403 text/html; charset=UTF-8\), run $n; last reload 0 min ago, the next in 30 min" "held run $n"
  lacks "$(cat "$T/alerts")" 'fail' "no fail before the third run"
done
[ "$(count "$T/reloads")" = 1 ] && echo "  pass: still one reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }
echo "== part 1: blocked, run 3"
answers "$H" "$H"; out=$(run --act); echo "$out"
want "$out" '^fail anon-exit Google refuses charter-anon.s exits: .* in 3 runs in a row' "third run says fail"
want "$(cat "$T/alerts")" "^anon-exit fail Google refuses charter-anon's exits " "fail told to charter-alert"
echo "== part 1: Google answers again"
answers "$J"; out=$(run --act); echo "$out"
want "$out" '^ok anon-exit ' "ok again"
[ -e "$T/state/exit-guard.runs" ] && { echo "  FAIL: runs left"; fails=$((fails + 1)); } || echo "  pass: runs cleared"

echo "== part 1: a one-off block, then JSON on the same circuit"
answers "$H" "$J"; out=$(run --act); echo "$out"
want "$out" '^flake anon-exit: 403 text/html; charset=UTF-8, then 400 application/json; charset=UTF-8 on the same circuit; nothing done' "a one-off block is a flake"
want "$out" '^ok anon-exit ' "the flake ends ok"
echo "== part 1: no answer"
answers '000 -'; out=$(run --act); echo "$out"
want "$out" '^unknown anon-exit: 000 - from https://generativelanguage\.googleapis\.com/v1beta/models; not a Google block, nothing done' "no answer is unknown"
echo "== part 1: a JSON 403 (a key refused, not the exit)"
answers '403 application/json; charset=UTF-8'; out=$(run --act); echo "$out"
want "$out" '^ok anon-exit ' "JSON 403 is ok"
[ "$(count "$T/reloads")" = 1 ] && echo "  pass: still one reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }

echo "== part 1: the rate limit has passed, a reload that does not clear it"
echo 0 > "$T/state/exit-guard.reload.at"
answers "$H" "$H" '429 text/html'; out=$(run --act); echo "$out"
want "$out" "^blocked anon-exit: .* run 1; reloaded charter-anon, still 429 text/html$" "reload that does not clear"
[ "$(count "$T/reloads")" = 2 ] && echo "  pass: second reload" || { echo "  FAIL: reloads $(count "$T/reloads")"; fails=$((fails + 1)); }
echo "== part 1: a reload that fails"
echo 0 > "$T/state/exit-guard.reload.at"
answers "$H" "$H"; out=$(RELOAD_CMD="$T/reload-fails" run --act); echo "$out"
want "$out" '^blocked anon-exit: .* run 2; reload failed: kill: no such process$' "failed reload said"
[ "$(cat "$T/state/exit-guard.reload.at")" = 0 ] && echo "  pass: a failed reload keeps no time" || { echo "  FAIL: reload time written"; fails=$((fails + 1)); }

echo "== part 1: without --act"
rm -rf "$T/state" "$T/alerts" "$T/reloads"
answers "$H" "$H"; out=$(run); echo "$out"
want "$out" "^blocked anon-exit: Google's error page \(403 text/html; charset=UTF-8\) through charter-anon; without --act nothing is done" "blocked, said only"
if [ -e "$T/reloads" ] || [ -e "$T/alerts" ] || [ -n "$(ls "$T/state" 2>/dev/null)" ]; then echo "  FAIL: changed something"; fails=$((fails + 1)); else echo "  pass: nothing changed"; fi

echo "== part 2: the real probe (curl) against a local stand-in for Google"
cat > "$T/fake_google.py" <<'PY'
import sys, http.server
state = {"n": 0}
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        state["n"] += 1
        if state["n"] == 1:
            body, code, ctype = b"<html><title>Error 403 (Forbidden)!!1</title></html>", 403, "text/html; charset=UTF-8"
        else:
            body, code, ctype = b'{"error":{"code":400,"message":"API key not valid."}}', 400, "application/json; charset=UTF-8"
        self.send_response(code); self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_port, flush=True)
s.serve_forever()
PY
python3 -I "$T/fake_google.py" > "$T/port" & srv=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "$T/port" ] && break; sleep 0.2; done
port=$(cat "$T/port")
out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state2" CHARTER_ALERT="$T/alert" EXIT_GUARD_SOCKS='' \
  EXIT_GUARD_URL="http://127.0.0.1:$port/v1beta/models" EXIT_GUARD_CONFIRM_SECONDS=0 bash "$guard"); echo "$out"
want "$out" '^flake anon-exit: 403 text/html; charset=UTF-8, then 400 application/json; charset=UTF-8 on the same circuit' "curl reads the HTML 403, then the JSON 400"
want "$out" '^ok anon-exit ' "and ends ok"

echo "== part 3: the real reload refuses a pid that is not anon"
sleep 60 & victim=$!
echo "$victim" > "$T/anon.pid"
out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T/state3" CHARTER_ALERT="$T/alert" EXIT_GUARD_PROBE="$T/probe" \
  EXIT_GUARD_PIDFILE="$T/anon.pid" EXIT_GUARD_CONFIRM_SECONDS=0 EXIT_GUARD_SETTLE_SECONDS=0 \
  bash -c 'printf "%s\n%s\n" "403 text/html" "403 text/html" > '"$T"'/answers; bash '"$guard"' --act'); echo "$out"
want "$out" "^blocked anon-exit: .* run 1; reload failed: pid $victim from $T/anon\.pid is .*, not anon$" "refused a pid that is not anon"
if kill -0 "$victim" 2>/dev/null; then echo "  pass: the process was not signalled"; { kill "$victim"; wait "$victim"; } 2>/dev/null; else echo "  FAIL: the process is gone"; fails=$((fails + 1)); fi

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
