#!/usr/bin/env bash
# Measures the memory of `charter-door pages` in a container as it has in service, with clients who read nothing, are slow to ask, or ask very often. On the Rattle server, from a copy of the repo
# with rattle/bin and web/dist (scripts/build-web.mjs). It takes about a minute and a half, and what it says is in rattle/README.md, "charter-door".
#
#   src/rattle-door/memory.sh <stalled|slow|busy|redirect> <file, such as /allow.js, or a folder for redirect> <clients at once> [rounds, or 3]
#
# CPUS is what the container gets, or 0.5, MEM its limit of memory, or 64m, and PROGRAM another program than that of rattle/bin.
set -euo pipefail
cd "$(dirname "$0")/../.."
kind=$1 file=$2 count=$3 rounds=${4:-3}
program=$(realpath "${PROGRAM:-rattle/bin/charter-door}")
name=charter-pages-memory-$$
log=$(mktemp -d); chmod 777 "$log"
trap 'docker rm -f "$name" "$name-clients" >/dev/null 2>&1 || true; rm -rf "$log"' EXIT

docker run -d --name "$name" --user 1000:1000 --cpus "${CPUS:-0.5}" --memory "${MEM:-64m}" --memory-swap "${MEM:-64m}" --network none \
  -v "$program:/charter-door:ro" -v "$PWD/web/dist:/dist:ro" -v "$log:/log" -e CHARTER_PAGES_ADDRESS=127.0.0.1:3702 -e CHARTER_PAGES_DIR=/dist -e CHARTER_PAGES_LOG_DIR=/log \
  node:22 /charter-door pages >/dev/null
sleep 1
pid=$(docker inspect -f '{{.State.Pid}}' "$name")
group=/sys/fs/cgroup$(cut -d: -f3 "/proc/$pid/cgroup")
of() { awk -v name="$1" '$1 == name { print int($2 / 1024) }' "$group/memory.stat"; }
show() {
  [ -e "/proc/$pid/status" ] || { echo "$1: the program is gone, oom $(docker inspect -f '{{.State.OOMKilled}}' "$name")"; return 1; }
  echo "$1: own $(awk '/^RssAnon/ { print $2 }' "/proc/$pid/status") kB, threads $(awk '/^Threads/ { print $2 }' "/proc/$pid/status"), container $(($(cat "$group/memory.current") / 1024)) kB, of it sockets $(of sock) kB and kernel $(of kernel) kB, highest $(($(cat "$group/memory.peak") / 1024)) kB, killed $(awk '$1 == "oom_kill" { print $2 }' "$group/memory.events")"
}
show start
docker run -d --name "$name-clients" --cpus 2 --memory 1g --network "container:$name" --ulimit nofile=65536 -v "$PWD/src/rattle-door:/s:ro" node:22 \
  node /s/memory-clients.mjs 3702 "$kind" "$file" "$count" "$rounds" >/dev/null
second=0
for ((round = 0; round < rounds; round++)); do
  for at in 3 25; do sleep $((round * 35 + at - second)); second=$((round * 35 + at)); show "after $second s" || break 2; done
done
docker wait "$name-clients" >/dev/null
docker logs "$name-clients"
