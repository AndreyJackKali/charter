#!/usr/bin/env bash
# Proves each program of this folder, checks that broken versions of what they share are refused, and writes bin/. Run it
# on the Rattle server, from a copy of the repo (README.md):
#
#   rattle/build.sh
#
# It proves inside the image charter-job-rattle (deploy/rattle/build-image.sh), with no network.
#
# Rattle builds one crate at a time, so `base/` is copied into each program's crate as its module `base`:
#
#   base/src/base.rt, base/src/<module>.rt       src/base.rt, src/base/<module>.rt
#   base/specs/Base.antt, base/specs/<X>.antt    specs/Base.antt, specs/Base/<X>.antt     (and `proofs` the same)
#   base/proofs/Invariants.antt                  proofs/Invariants/Base.antt
#
# A program says `mod base;` in src/main.rt, and `pub mod Base` in specs/Lib.antt, proofs/Lib.antt and
# proofs/Invariants.antt. A new module of `base/` is named in base.rt and the two Base.antt, and nowhere else.
#
# The rule of paid time has one source, in `core/`. Its two files are copied into the crate of `host`:
#
#   core/src/rules/paid.rt, core/specs/Paid.antt     src/paid.rt, specs/Paid.antt
set -euo pipefail
cd "$(dirname "$0")"

# The compiler that is allowed to build this. It is the one of core/build.sh: move both together.
RATTLE=3237c1496bb7566637d2bacf51c67d8c984d4e56
COMPILER=f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0
image=${CHARTER_RATTLE_IMAGE:-charter-job-rattle}

die() { echo "rattle/build: $*" >&2; exit 1; }
# The work folder goes once whatever still runs beside a failure has ended.
work=$(mktemp -d); trap 'wait; rm -rf "$work"' EXIT
chmod 755 "$work"

compiler=$(docker run --rm --network none --entrypoint sha256sum "$image" /opt/rattle/root/rattle | cut -d' ' -f1)
[ "$compiler" = "$COMPILER" ] || die "the image has another compiler: $compiler"

PAID=(../core/src/rules/paid.rt ../core/specs/Paid.antt)

# lay_out <program> <crate>: the program's folder with `base/` in it, and the rule of paid time in that of `host`, as above.
lay_out() {
  local part module
  mkdir -p "$2"
  cp -R "$1/src" "$1/specs" "$1/proofs" "$2/"
  for part in src specs proofs; do
    module=Base; [ "$part" != src ] || module=base
    cp -R "base/$part" "$2/$part/$module"
    mv "$2/$part/$module/$module".* "$2/$part/"
  done
  mkdir -p "$2/proofs/Invariants"
  mv "$2/proofs/Base/Invariants.antt" "$2/proofs/Invariants/Base.antt"
  if [ "$1" = host ]; then
    cp "${PAID[0]}" "$2/src/"
    cp "${PAID[1]}" "$2/specs/"
  fi
  chmod -R a+rX "$2"
}

# prove <name> <crate>: Rattle's report in $work/<name>.log, the program in $work/<name>/program.
prove() {
  mkdir -p "$work/$1"
  chmod 777 "$work/$1"
  # Named after the work folder, so that two builds at once do not meet.
  docker run --rm --name "charter-rattle-${work##*.}-$1" --network none --memory 4g --cpus 3 \
    -v "$2:/crate:ro" -v "$work/$1:/out" --entrypoint python3 "$image" \
    /opt/rattle/driver /crate prove /out >"$work/$1.log" 2>&1
}

# twice <program>: proves it with no axioms, and builds the same program again.
twice() {
  lay_out "$1" "$work/$1-crate"
  prove "$1" "$work/$1-crate" || { cat "$work/$1.log"; die "the proof of $1 failed"; }
  [ -e "$work/$1/axioms" ] || die "$1 has no list of axioms"
  [ ! -s "$work/$1/axioms" ] || die "the proof of $1 uses axioms"
  echo "proved: $1"
  prove "$1-again" "$work/$1-crate" || { cat "$work/$1-again.log"; die "the second proof of $1 failed"; }
  cmp "$work/$1/program" "$work/$1-again/program" || die "two builds of $1 differ"
  echo "two builds are the same: $1"
}

# swap <name> <program> <file> <old> <new>: its crate with one piece of text replaced, which must be there exactly once.
swap() {
  lay_out "$2" "$work/$1-crate"
  python3 - "$work/$1-crate/$3" "$4" "$5" <<'PY'
import sys
path, old, new = sys.argv[1:]
text = open(path, encoding='utf-8').read()
if text.count(old) != 1:
    sys.exit(f'{text.count(old)} places have: {old}')
open(path, 'w', encoding='utf-8').write(text.replace(old, new))
PY
}

# refused <name> <program> <what the report must say> <file> <old> <new>: the change must fail for that reason, and
# give no program.
refused() {
  swap "$1" "$2" "$4" "$5" "$6"
  if prove "$1" "$work/$1-crate"; then die "$1 was proved"; fi
  [ ! -e "$work/$1/program" ] || die "$1 left a program"
  grep -qF -- "$3" "$work/$1.log" || { cat "$work/$1.log"; die "$1 was refused, but its report does not say: $3"; }
  echo "refused: $1"
}

# as_many <command>...: runs it beside the others, three at a time (9 CPUs and 12 GB). One that fails ends the build.
running=0
as_many() {
  if [ "$running" -ge 3 ]; then wait -n; running=$((running - 1)); fi
  ("$@") &
  running=$((running + 1))
}
finish() { while [ "$running" -gt 0 ]; do wait -n; running=$((running - 1)); done; }

goals() { echo "error: \`$1\` has goals that its tactic doesn't prove"; }

programs=()
for program in check serve host door; do
  if [ -d "$program" ]; then programs+=("$program"); fi
done
for program in "${programs[@]}"; do as_many twice "$program"; done
finish

# An edit that changes nothing still proves, so the ones below are refused for what they change.
swap harmless check src/base/json.rt "if byte == b'\"' {
        out" "if b'\"' == byte {
        out"
prove harmless "$work/harmless-crate" || { cat "$work/harmless.log"; die "a harmless edit was refused"; }
echo "proved: a harmless edit"

# JSON. A string that would end early, or break a file of lines; another character than was given; 65 arrays, one
# inside another; a whole number whose neighbour JavaScript takes for the same.
as_many refused bare-quote check "$(goals base-json-write_byte)" src/base/json.rt 'out.extend_from_slice(b"\\\"");' "out.push(b'\"');"
as_many refused bare-newline check "$(goals base-json-write_byte)" src/base/json.rt 'out.extend_from_slice(b"\\n");' "out.push(b'\\n');"
as_many refused another-escape check "$(goals base-json-write_byte)" src/base/json.rt 'out.push(hex_digit(byte % 16));' 'out.push(hex_digit(if byte == 0x1f { 14 } else { byte % 16 }));'
# The goal that an empty array inside 64 others fits, and the value that breaks `Int`'s bound.
empty_array='goal returns-then-next-eq93-clause-gives'
too_large='`positive_part n` = `9007199254740992`'
as_many refused sixty-five-deep check "$empty_array" src/base/json.rt 'pub const DEPTH: usize = 64;' 'pub const DEPTH: usize = 65;'
as_many refused two-to-the-53 check "$too_large" src/base/json.rt 'const LARGEST: i64 = 9007199254740991;' 'const LARGEST: i64 = 9007199254740992;'
# The member that `get` gives of two with the same key: the first in place of the last.
as_many refused the-first-of-two check 'goal returns-then-eq-clause-gives_the_last' src/base/json.rt 'found = Some(item);' 'return Some(item);'
# HTTP. A header that brings a line of its own; a line that ends in a line feed alone, which a lenient reader would cut the
# same; two lengths, of which one is believed.
line_feed="$(goals base-http-head-is_text)"
two_lengths="$(goals base-http-body-length_of)"
as_many refused line-feed-in-a-value check "$line_feed" src/base/http/head.rt "byte != b'\t') || byte > b'~'" "byte != b'\t' && byte != b'\n') || byte > b'~'"
no_return='the goal fails, where it asks for `all ≡ known.loop-name.out ++ joined (length_line known.args.body_len ∷ [] ∷ [])`'
as_many refused bare-line-feed check "$no_return" src/base/http/head.rt 'out.extend_from_slice(b"\r\n\r\n");' 'out.extend_from_slice(b"\n\r\n");'
as_many refused never-a-conflict check "$two_lengths" src/base/http/body.rt 'if fixed.is_some() || coding.is_some() {' 'if false {'
# A body in chunks that is within the limit only chunk by chunk, and not as a whole.
as_many refused each-chunk-alone check "$(goals base-http-body-impl-Chunks-add)" src/base/http/body.rt 'size(rest, self.limit - self.body.len())' 'size(rest, self.limit)'
# A file of lines. A line that is dropped when it is empty; a record that is put on the line of a torn one, and lost with it.
dropped='expected type `known.args.text.now ≡ joined (held known.borrow-push.new) ++ known.if-starts_with.value.now`'
as_many refused no-empty-line check "$dropped" src/base/lines.rt 'rest = after;' 'rest = if after.starts_with(b"\n") { after.split_at(1).1 } else { after };'
glued='the goal fails, where it asks for `Path ℕ 32 10`, at `known.if-is_torn.out`'
as_many refused on-the-torn-line check "$glued" src/base/lines.rt "if is_torn {
        out.push(b'\n');" "if is_torn {
        out.push(b' ');"
# The server asks that its handler never panics: one that says it may.
may_panic='goal serve-requires-clause-never_panics'
as_many refused a-handler-that-may-panic serve "$may_panic" src/main.rt 'body: Option<&[u8]>| body.map(|body| answer(request, body, keeper.as_ref()));' 'body: Option<&[u8]>| -> Option<Answer> panics_only_if { ⊤ } { body.map(|body| answer(request, body, keeper.as_ref())) };'
# SHA-256 and Keccak promise only that they never panic: one word more than there is room for, or than the block has.
as_many refused past-the-words check "$(goals base-sha256-compress)" src/base/sha256.rt 'while i < 48 {' 'while i < 49 {'
as_many refused past-the-block check "$(goals base-keccak-absorb)" src/base/keccak.rt 'while i < 17 {' 'while i < 18 {'
# The same for SHA-1, which only `door` has.
as_many refused past-the-rounds door "$(goals sha1-compress)" src/sha1.rt 'while i < 80 {' 'while i < 81 {'
# Paid time, which `host` has from core/. core/build.sh has more of these: this one shows that the contract came along.
as_many refused credits-half-the-time host "$(goals paid-decide)" src/paid.rt 'Credited::Until(from + add)' 'Credited::Until(from + add / 2)'
# What a voucher pays: more than one price, more than its channel holds, and a new total that nobody signed.
as_many refused more-than-one-price host 'goal returns-then-signed-balance-clause-decides' src/payment.rt 'if signed != total {' 'if signed < total {'
as_many refused no-look-at-the-balance host 'goal returns-then-signed-claimed-clause-decides' src/payment.rt 'if signed > balance {' 'if false {'
as_many refused one-more-than-signed host 'goal returns-clause-decides' src/payment.rt 'Charge::To(signed)' 'Charge::To(signed.saturating_add(1))'
# Leases. A tick that was counted before and is counted again; one lease over the limit; an interval taken back at the full rate
# though the home sleeps.
as_many refused a-tick-twice host "$(goals lease-on_tick)" src/lease.rt 'if index < l.paid_intervals {' 'if false {'
as_many refused one-too-many host "$(goals slots-may_open)" src/slots.rt 'live < max &&' 'live <= max &&'
# The records: a change of the leases that `Contents` does not know of, so that it would not be undone.
as_many refused a-change-that-nobody-notes host 'error: a field here is private' src/rounds.rt 'r.each_lease(has_no_price, |l| fix_tick_price(l, price));' 'for l in r.leases.as_mut_slice() { if has_no_price(l) { fix_tick_price(l, price); } }'
as_many refused gives-back-at-rate-1 host "$(goals sleep-without_interval)" src/sleep.rt 'interval.checked_mul(hours_per_paid_hour(l))' 'interval.checked_mul(1)'
finish

rm -rf bin
mkdir bin
hashes=
for program in "${programs[@]}"; do
  name=base-$program
  case $program in host | door) name=charter-$program ;; esac
  install -m 755 "$work/$program/program" "bin/$name"
  hashes+="${hashes:+, }\"$name\": \"$(sha256sum "bin/$name" | cut -d' ' -f1)\""
done
# src/rattle-base/built.test.ts checks this file against the source and the programs. The fields are those of
# core/bin/built.json, but `program` has a hash for each program, by its name, and `paid` is that of the files from `core/`.
cat >bin/built.json <<JSON
{
  "rattle": "$RATTLE",
  "compiler": "$compiler",
  "source": "$(find . -type f -not -path './bin/*' -not -path ./README.md | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1)",
  "paid": "$(cat "${PAID[@]}" | sha256sum | cut -d' ' -f1)",
  "program": { $hashes }
}
JSON
cat bin/built.json
