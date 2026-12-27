# The door's image. Build context is the repo root:
#   docker compose -f deploy/door/docker-compose.yml build
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
COPY scripts ./scripts
# The /rattle page is built from these two (scripts/rattle-page.mjs).
COPY docs/rattle-checks.json ./docs/
COPY core/bin/built.json ./core/bin/
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
# The proved program (core/README.md). Runs only with CHARTER_CORE=shadow or on.
COPY core/bin ./core/bin
COPY package.json ./
USER node
EXPOSE 3701
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s CMD node -e "fetch('http://127.0.0.1:'+process.env.CHARTER_DOOR_PORT+'/v1/door').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# A door started by this command holds two locks on /data: against a second door, and against the key program (`node dist/door/main.js keys`, under keys.lock alone).
# If either is held it ends with 75. --no-fork leaves node as process 1, so it still gets SIGTERM.
CMD ["flock", "--verbose", "--no-fork", "--nonblock", "--conflict-exit-code", "75", "/data/door.lock", "flock", "--verbose", "--no-fork", "--nonblock", "--conflict-exit-code", "75", "/data/keys.lock", "node", "dist/door/main.js"]
