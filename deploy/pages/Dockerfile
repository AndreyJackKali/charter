# The image of charter-door pages: the website, served by the program in Rattle (rattle/README.md, "charter-door"). Build context is the repo root:
#   docker compose -f deploy/pages/docker-compose.yml build
# The first stage is that of deploy/door/Dockerfile, line for line. So on a machine that has just built the door from the same tree, Docker takes web/dist from
# there, with the same file times, and a page has the same ETag from either server.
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

FROM debian:bookworm-slim
COPY --from=build /app/web/dist /web
# The committed program (rattle/bin/built.json says of what). It needs an x86-64 machine with AVX2.
COPY rattle/bin/charter-door /usr/local/bin/charter-door
USER 1000:1000
ENV CHARTER_PAGES_ADDRESS=0.0.0.0:3702 CHARTER_PAGES_DIR=/web
EXPOSE 3702
# It fails too while each of the 128 connections is taken, and slow clients can hold them for up to 60 s. Caddy asks the other door meanwhile, so that is no fault. Hence
# four failures in a row, which are at least 90 s apart from first to last. The command itself gives up after 3 s, within the 5 here.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=4 CMD ["charter-door", "health", "3702"]
CMD ["charter-door", "pages"]
