# Hermes Agent: the Charter skill

`charter-compute/` is a skill for [Hermes Agent](https://github.com/NousResearch/hermes-agent), in
Hermes's own skill format. It is the Hermes analogue of the ClawHub skill in
[`clawhub/charter-compute/`](../../clawhub/charter-compute/SKILL.md): the same `charter-mcp` shell
commands, written the way a Hermes agent reads a skill. It teaches the agent to check the offers
and the wallet first, to rent only within the caps, and to report the lease id and what was paid.

A skill is text. Nothing in it can stop a Hermes agent from spending: the limits that hold are the
ones `charter-mcp` enforces itself (`CHARTER_MAX_USDC_PER_HOUR`, `CHARTER_MAX_USDC_PER_DAY`, a
refusal above them), so the skill tells the agent to leave those alone.

## Install on a stock Hermes Agent

Needs Node 22 or newer (`charter-mcp`'s own floor), for `npx`. The skill's commands download
`charter-mcp@0.15.0` on first use.

From the repository, once this is on `main`:

```sh
hermes skills install drew-dot-com/charter/integrations/hermes/charter-compute
```

Or by direct URL to the `SKILL.md`, which also works from a branch or a fork:

```sh
hermes skills install https://raw.githubusercontent.com/drew-dot-com/charter/main/integrations/hermes/charter-compute/SKILL.md
```

Or by hand, which installs nothing else and makes no network call:

```sh
mkdir -p ~/.hermes/skills
cp -r integrations/hermes/charter-compute ~/.hermes/skills/
```

Then check it is there and enabled:

```sh
hermes skills list
```

Hermes shows the agent the skill's `description` and loads the body when the task matches, so the
agent needs no instruction beyond the task. To force it for one session,
`hermes chat --skills charter-compute`.

The skill writes one file outside `~/.hermes`: `~/.charter/mcp.key`, made by `charter-mcp` itself
on the first `wallet` call. See the never-do note below.

## Install in a `charter-hermes` home

The `charter-hermes` image ([`jobs/hermes/Dockerfile`](../../jobs/hermes/Dockerfile)) is the
`charter-home` image with Hermes Agent (`HERMES_VERSION` in that Dockerfile) and the `charter`
CLI preinstalled. It does not ship this skill: install it in the box after you rent it.

1. Rent the home with that image. Pick an offer whose `images` lists `charter-hermes`. This is a
   paid command (one interval).

   ```sh
   npx -y charter-mcp@0.15.0 offers
   npx -y charter-mcp@0.15.0 rent-home keys.pub --image charter-hermes
   ```

2. Log in with `lease`'s `ssh` (host, port, user; read it about once a minute until it shows
   one):

   ```sh
   ssh -p <port> tenant@<host>
   ```

3. Install the skill as `tenant`. Hermes in the box uses `HERMES_HOME=/home/tenant/.hermes`, so
   either installer form from above works there, or copy it from your machine:

   ```sh
   scp -P <port> -r integrations/hermes/charter-compute tenant@<host>:.hermes/skills/
   ```

   Then, in the box, `hermes skills list` shows `charter-compute`.

To build the image yourself, follow [`docs/ops.md`](../../docs/ops.md): `docker build -t
charter-home jobs/home`, then from the repository root after `npm run build`,
`docker build -f jobs/hermes/Dockerfile -t charter-hermes .`, and add the name to
`CHARTER_ALLOW_IMAGES`.

Inside the box two wallets exist and they are not the same one. The box's boot pays the box's own
rent from `~/.charter/payer.key` with the `charter` CLI; the skill's `charter-mcp` commands make
and use `~/.charter/mcp.key`. Funding one does not fund the other.

## Never

- **Never print the key file.** `~/.charter/mcp.key` (`CHARTER_MCP_KEY_FILE` to pick another
  path) is an unencrypted private key: whoever holds it holds the USDC. Do not show it in a
  terminal, a transcript, a log, a paste or a pull request; show the wallet's public `address`
  from `npx -y charter-mcp@0.15.0 wallet` instead.
- **Never pay above the cap.** Leave `CHARTER_MAX_USDC_PER_HOUR` (0.02) and
  `CHARTER_MAX_USDC_PER_DAY` (0.50) where your operator set them, do not rerun a paid command to
  chase a slow answer, and stop after two paid failures in a row. If a job costs more than the
  cap allows, report that instead.

The skill says both, in its `## Never` section, where the agent reads them.

## Test

`charter-compute.test.mjs` keeps the skill true to the command line: every `charter-mcp` command
and flag the skill shows must exist in `mcp/src/cli.ts`'s usage text, the pinned version must
equal `mcp/package.json`'s, every command the usage marks PAID must be shown under a heading that
says it pays, and the frontmatter must be a valid Hermes skill (name equals the directory,
description within Hermes's 60-character limit, a `## When to Use` section, the two never-do
rules).

```sh
node --test integrations/hermes/charter-compute.test.mjs
```

It needs only Node's own test runner and no install. It is not wired into the root `npm test`;
run it when `mcp/src/cli.ts` or the skill changes.
