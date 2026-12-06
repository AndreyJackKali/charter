#!/bin/bash
# A check of charter-home-watch.sh's SSH probes on fake data: no host, no leases, no alerts
# sent. Needs Linux (GNU date), jq and OpenBSD nc; run it beside charter-home-watch.sh:
#   bash charter-home-watch.test.sh
# Part 1 fakes the probe (HOME_ONION_PROBE) for a public lease, an onion lease, an onion
# home whose lease has no access yet, a home in its grace minutes and one with no address,
# and walks the misses: up, three downs (the third says fail), up again.
# Part 2 runs the real public probe (nc, no fake) against this machine's own sshd on
# 127.0.0.1:22 and against a closed port.
# Part 3 sets HOME_WATCH_PAGE with a fake charter-alert.sh: a listed home's late tick and lapse
# alert, an unlisted home's late tick says nothing and its lapse is one plain note, once, and a
# lapse already alerted before the list was set is not said again. Exits non-zero at the end
# if any line was wrong.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
watch="$here/charter-home-watch.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
want() { # want <output> <pattern> <label>
  if printf '%s\n' "$1" | grep -qE -- "$2"; then echo "  pass: $3"; else echo "  FAIL: $3 (no line matching: $2)"; fails=$((fails + 1)); fi
}

D=$T/data
mkdir -p "$D/homes/bbbb2222bbbb2222/hs" "$D/homes/cccc3333cccc3333/hs"
echo bbbb.anyone > "$D/homes/bbbb2222bbbb2222/hs/hostname"
echo cccc.anyone > "$D/homes/cccc3333cccc3333/hs/hostname"
s=$(date +%s); old=$(( s - 3600 ))000; fresh=$(( s - 120 ))000; through=$(( s + 3000 ))000
lease() { # lease <id> <homeId> <startedAt> [access json]
  printf '{"id":"%s","homeId":"%s","state":"running","paidIntervals":2,"paidThrough":%s,"createdAt":%s,"startedAt":%s,"job":{"image":"charter-home"}%s}' \
    "$1" "$2" "$through" "$3" "$3" "${4:+,\"access\":$4}"
}
{
  echo '['
  lease l1 aaaa1111aaaa1111 "$old" '{"ssh":{"host":"203.0.113.7","port":22000,"user":"tenant"}}'; echo ,
  lease l2 bbbb2222bbbb2222 "$old" '{"ssh":{"host":"bbbb.anyone","port":22,"user":"tenant"}}'; echo ,
  lease l3 cccc3333cccc3333 "$old"; echo ,
  lease l4 dddd4444dddd4444 "$fresh" '{"ssh":{"host":"203.0.113.7","port":22001,"user":"tenant"}}'; echo ,
  lease l5 eeee5555eeee5555 "$old"
  echo ']'
} > "$D/leases.json"
echo '[{"homeId":"aaaa1111aaaa1111"},{"homeId":"bbbb2222bbbb2222"},{"homeId":"cccc3333cccc3333"},{"homeId":"dddd4444dddd4444"},{"homeId":"eeee5555eeee5555"}]' > "$D/homes.json"

# The fake probes log what they were given.
printf '#!/bin/sh\necho "$@" >> %s/probed\necho SSH-2.0-OpenSSH_10.0p2\n' "$T" > "$T/up"
printf '#!/bin/sh\necho "$@" >> %s/probed\nexit 1\n' "$T" > "$T/down"
chmod +x "$T/up" "$T/down"
run() { CHARTER_OPS_ENV=/nonexistent CHARTER_DATA_DIR="$D" CHARTER_OPS_STATE="$T/state" HOME_ONION_RESTART=0 HOME_ONION_PROBE="$1" bash "$watch" | grep -E 'ssh|onion|reach'; }

echo "== part 1: probe up"
out=$(run "$T/up"); echo "$out"
want "$out" '^ok ssh-aaaa1111aaaa1111 Charter home aaaa1111 SSH: SSH answers at 203\.0\.113\.7:22000$' "public lease ok at its host:port"
want "$out" '^ok onion-bbbb2222bbbb2222 .*: SSH answers at bbbb\.anyone$' "onion lease ok"
want "$out" '^ok onion-cccc3333cccc3333 .*: SSH answers at cccc\.anyone$' "onion home with no access falls back to its hostname"
want "$out" '^skip ssh dddd4444: started under 15 min ago$' "fresh home skipped"
want "$out" '^skip reach eeee5555: no address yet$' "home with no address skipped"
want "$(cat "$T/probed")" '^203\.0\.113\.7 22000$' "public probe given host and port"
want "$(cat "$T/probed")" '^bbbb\.anyone 22$' "onion probe given host and port 22"
for n in 1 2; do
  echo "== part 1: probe down #$n"
  out=$(run "$T/down"); echo "$out"
  want "$out" "^miss ssh aaaa1111: no SSH banner from 203\.0\.113\.7:22000 \($n of 3\)$" "public miss $n"
  want "$out" "^miss onion bbbb2222: no SSH banner from bbbb\.anyone \($n of 3\)$" "onion miss $n"
done
echo "== part 1: probe down #3"
out=$(run "$T/down"); echo "$out"
want "$out" '^fail ssh-aaaa1111aaaa1111 Charter home aaaa1111 unreachable at 203\.0\.113\.7:22000: .*not restarted' "public fail on the third miss, no restart"
want "$out" '^fail onion-bbbb2222bbbb2222 Charter home bbbb2222 unreachable over its onion: .*not restarted' "onion fail on the third miss"
echo "== part 1: probe up again"
out=$(run "$T/up"); echo "$out"
want "$out" '^ok ssh-aaaa1111aaaa1111 ' "public ok again"
want "$out" '^ok onion-bbbb2222bbbb2222 ' "onion ok again"
if [ -z "$(ls "$T/state"/*.misses 2>/dev/null)" ]; then echo "  pass: misses cleared"; else echo "  FAIL: misses left"; fails=$((fails + 1)); fi

echo "== part 2: the real public probe (nc) against 127.0.0.1:22 and a closed port"
D=$T/data2; mkdir -p "$D"
{
  echo '['
  lease r1 ffff6666ffff6666 "$old" '{"ssh":{"host":"127.0.0.1","port":22,"user":"tenant"}}'; echo ,
  lease r2 gggg7777gggg7777 "$old" '{"ssh":{"host":"127.0.0.1","port":1,"user":"tenant"}}'
  echo ']'
} > "$D/leases.json"
echo '[{"homeId":"ffff6666ffff6666"},{"homeId":"gggg7777gggg7777"}]' > "$D/homes.json"
out=$(CHARTER_OPS_ENV=/nonexistent CHARTER_DATA_DIR="$D" CHARTER_OPS_STATE="$T/state2" HOME_ONION_RESTART=0 bash "$watch" | grep -E 'ssh|reach'); echo "$out"
want "$out" '^ok ssh-ffff6666ffff6666 .*: SSH answers at 127\.0\.0\.1:22$' "real nc probe reads a live sshd banner"
want "$out" '^miss ssh gggg7777: no SSH banner from 127\.0\.0\.1:1 \(1 of 3\)$' "real nc probe misses a closed port"

echo "== part 3: HOME_WATCH_PAGE"
D=$T/data3; mkdir -p "$D"
late=$(( s + 600 ))000; gone=$(( s - 600 ))000; closedAt=$(( s - 590 ))000
closedlease() { # closedlease <id> <homeId>
  printf '{"id":"%s","homeId":"%s","state":"closed","closedReason":"missed_tick","paidIntervals":2,"paidThrough":%s,"createdAt":%s,"job":{"image":"charter-home"}}' "$1" "$2" "$gone" "$old"
}
latelease() { # latelease <id> <homeId>
  printf '{"id":"%s","homeId":"%s","state":"running","paidIntervals":1,"paidThrough":%s,"createdAt":%s,"startedAt":%s,"job":{"image":"charter-home"}}' "$1" "$2" "$late" "$fresh" "$fresh"
}
{
  echo '['
  latelease p1 hhhh8888hhhh8888; echo ,
  latelease p2 iiii9999iiii9999; echo ,
  closedlease p3 jjjj0000jjjj0000; echo ,
  closedlease p4 kkkk1111kkkk1111; echo ,
  closedlease p5 llll2222llll2222
  echo ']'
} > "$D/leases.json"
echo "[{\"homeId\":\"hhhh8888hhhh8888\"},{\"homeId\":\"iiii9999iiii9999\"},{\"homeId\":\"jjjj0000jjjj0000\",\"lastClosedAt\":$closedAt},{\"homeId\":\"kkkk1111kkkk1111\",\"lastClosedAt\":$closedAt},{\"homeId\":\"llll2222llll2222\",\"lastClosedAt\":$closedAt}]" > "$D/homes.json"
printf '#!/bin/sh\necho "$1 $2 $3" >> %s/alerts\n' "$T" > "$T/fakealert"; chmod +x "$T/fakealert"
mkdir -p "$T/state3"; echo fail > "$T/state3/lapsed-llll2222llll2222.state"
run3() { CHARTER_OPS_ENV=/nonexistent CHARTER_DATA_DIR="$D" CHARTER_OPS_STATE="$T/state3" CHARTER_ALERT="$T/fakealert" HOME_ONION_RESTART=0 HOME_ONION_PROBE="$T/up" HOME_WATCH_PAGE="hhhh8888,jjjj0000jjjj0000" bash "$watch" --alert; }
out=$(run3); echo "$out"
a=$(cat "$T/alerts" 2>/dev/null); echo "-- alerts:"; echo "$a"
want "$a" '^home-hhhh8888hhhh8888 fail Charter home hhhh8888 lapses in' "listed home's late tick alerts"
want "$out" '^quiet home-iiii9999iiii9999: ' "unlisted home's late tick is quiet"
want "$a" '^lapsed-jjjj0000jjjj0000 fail Charter home jjjj0000 lapsed$' "listed home's lapse alerts (full id in the list)"
want "$a" '^left-kkkk1111kkkk1111 event Charter renter left home kkkk1111$' "unlisted home's lapse is one plain note"
want "$out" '^quiet left-llll2222llll2222: already alerted as lapsed$' "a lapse alerted before the list is not said again"
if printf '%s\n' "$a" | grep -qE 'iiii9999|llll2222|^lapsed-kkkk'; then echo "  FAIL: an unlisted home alerted"; fails=$((fails + 1)); else echo "  pass: no alert for unlisted homes"; fi
: > "$T/alerts"; out=$(run3)
if printf '%s\n' "$(cat "$T/alerts")" | grep -q '^left-'; then echo "  FAIL: the note was sent twice"; fails=$((fails + 1)); else echo "  pass: the note is sent once"; fi

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
