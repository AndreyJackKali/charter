#!/bin/bash
# A check of charter-alert.sh's FAIL_AFTER on a scratch state dir: no channel is set, so nothing
# is sent; what would be sent shows in alerts.log ("DOWN", "RECOVERED"). Run it beside
# charter-alert.sh: bash charter-alert.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
a() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T" bash "$here/charter-alert.sh" "$@"; }
check() { # check <label> <count of DOWN lines wanted> <count of RECOVERED lines wanted>
  local d r; d=$(grep -c ' DOWN ' "$T/alerts.log" 2>/dev/null); r=$(grep -c ' RECOVERED ' "$T/alerts.log" 2>/dev/null)
  if [ "${d:-0}" = "$2" ] && [ "${r:-0}" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (DOWN ${d:-0}, RECOVERED ${r:-0})"; fails=$((fails + 1)); fi
}
FAIL_AFTER=2 a k fail T one;  check "one fail of two: no alert" 0 0
FAIL_AFTER=2 a k ok T fine;   check "an ok in between clears the count, with no recovery" 0 0
FAIL_AFTER=2 a k fail T one;  check "a fresh first fail: still no alert" 0 0
FAIL_AFTER=2 a k fail T two;  check "second fail in a row: alert" 1 0
FAIL_AFTER=2 a k fail T three; check "a later fail is silent" 1 0
FAIL_AFTER=2 a k ok T fine;   check "ok after the alert: recovery" 1 1
a j fail T now;               check "FAIL_AFTER unset: the first fail alerts" 2 1
echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
