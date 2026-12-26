#!/usr/bin/env bash
# Runs `charter-door pages` in a container of half a CPU and 64 MiB, as in service, under the load of soak.ts, which says what makes it fail. On the Rattle server, from a copy of the repo with rattle/bin,
# web/dist (scripts/build-web.mjs) and the node_modules of Linux.
#
#   src/rattle-door/soak.sh <minutes> [seed]
#
# CPUS is what the container gets, or 0.5. KINDS picks some of the hostile requests, and PROGRAM another program than that of rattle/bin.
set -euo pipefail
cd "$(dirname "$0")/../.."
name=charter-pages-soak-$$
program=$(realpath "${PROGRAM:-rattle/bin/charter-door}")
log=$(mktemp -d); chmod 777 "$log"
trap 'docker rm -f "$name" "$name-clients" >/dev/null 2>&1 || true; rm -rf "$log"' EXIT

docker run -d --name "$name" --user 1000:1000 --cpus "${CPUS:-0.5}" --memory 64m --memory-swap 64m --network none \
  -v "$program:/charter-door:ro" -v "$PWD/web/dist:/dist:ro" -v "$log:/log" -e CHARTER_PAGES_ADDRESS=127.0.0.1:3702 -e CHARTER_PAGES_DIR=/dist -e CHARTER_PAGES_LOG_DIR=/log \
  node:22 /charter-door pages >/dev/null
sleep 1
group=/sys/fs/cgroup$(cut -d: -f3 "/proc/$(docker inspect -f '{{.State.Pid}}' "$name")/cgroup")
status=0
docker run --name "$name-clients" --user 1000:1000 --cpus 3 --memory 3g --network "container:$name" --pid "container:$name" --ulimit nofile=65536 -e HOME=/tmp ${KINDS+-e KINDS="$KINDS"} \
  -v "$PWD:/w:ro" -v "${NODE_MODULES:-$PWD/node_modules}:/w/node_modules:ro" -v "$log:/log:ro" -v "$group:/group:ro" -w /w node:22 \
  node --import tsx src/rattle-door/soak.ts 3702 /w/web/dist /log /group "$1" ${2:+"$2"} || status=$?
echo "what the program said:"
docker logs "$name" 2>&1
exit "$status"
