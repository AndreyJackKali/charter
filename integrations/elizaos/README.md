# Charter plugin for elizaOS

An elizaOS plugin with three actions that rent a Charter Linux home by the
hour and pay in USDC on Base:

| action | cost | what it does |
| --- | --- | --- |
| `CHARTER_READ_OFFERS` | free | the homes on sale now: price per hour, slots free, the host's record |
| `CHARTER_RENT_HOME` | paid, one hour | rents a home with your SSH public key and returns the lease id, what was paid, and the Base transaction |
| `CHARTER_EXTEND_HOME` | paid, one hour | pays one more hour on a running lease (`leaseId` parameter) |

Hosts are run by independent operators, not vetted by Charter, and an
operator can read a home's disk. Keep secrets off it.

## How it pays

The plugin goes through the `charter-mcp` command line
(`npx -y charter-mcp@0.15.0`), not the door over HTTP. charter-mcp already
holds the wallet key, signs only exact USDC payments on Base to the payee
the door names, refuses prices over its caps before signing, and keeps the
spend book that survives restarts. Reimplementing that payment path inside
the plugin would duplicate the money rules; shelling out keeps one
implementation of them. Only runtime basics (`PATH`, `HOME`, proxy/CA
variables) and the `CHARTER_*` settings charter-mcp itself reads reach
the subprocess; any other `CHARTER_*` variable in the agent's
environment stays out of it.

## Install

Use Node 24 or newer with elizaOS 2.x. Build the plugin from the
Charter repository root.

```bash
cd integrations/elizaos
npm install
npm run build
```

```ts
import { AgentRuntime, type Character } from "@elizaos/core";
import charterPlugin from "./integrations/elizaos/dist/index.js";

export const character: Character = {
  name: "CharterAgent",
  bio: ["Rents Charter homes within strict spend caps."],
  settings: {
    CHARTER_MAX_SPEND_PER_ACTION_USDC: 0.02,
    CHARTER_MAX_SPEND_PER_DAY_USDC: 0.5,
    CHARTER_SSH_PUBLIC_KEY_FILE: "/home/agent/.ssh/charter_home.pub",
  },
};

export const runtime = new AgentRuntime({ character, plugins: [charterPlugin] });
```

This example assumes the host entry point sits at the Charter repository root.
Adjust the relative import to match the entry point and keep your existing
runtime plugins in the `plugins` array.

The SSH key is the login for the rented home. Make one if needed
(`ssh-keygen -t ed25519 -f ~/.ssh/charter_home`) and point the setting at
the `.pub` file. The plugin refuses any other path without reading it;
never point it at a private key.

## Fund the wallet

There is no account and no API key. charter-mcp holds its own Base wallet:
on first run it makes a key at `~/.charter/mcp.key` (mode 600, never
leaves the machine; `CHARTER_MCP_KEY_FILE` moves it). Ask for the address
for free:

```bash
npx -y charter-mcp@0.15.0 wallet
```

Send USDC on Base (chain id 8453) to that address; no ETH is needed. One
hour costs the host's price (`usdcPerInterval` in the offers). Keep only
what the rent needs in this wallet: the key is a plain file. Never commit
the key.

Until the wallet is funded the free action works and the paid ones answer
with the reason.

## Spend caps

Both caps come from the agent's settings and both are required:

| setting | meaning |
| --- | --- |
| `CHARTER_MAX_SPEND_PER_ACTION_USDC` | the most one paid action (rent, or one-hour extend) may cost |
| `CHARTER_MAX_SPEND_PER_DAY_USDC` | the most one UTC day may cost, across restarts |

The check runs inside the action handler, before any paid command: the
plugin reads the offers (free), takes the cheapest one-hour home offer,
compares its price and today's spend against the caps, and refuses when
either would break. An unset or unreadable cap also refuses — a cap the
operator did not set is not permission to spend. The caps are handed to
charter-mcp as `CHARTER_MAX_USDC_PER_HOUR` / `CHARTER_MAX_USDC_PER_DAY`,
so the server enforces them again at signing time with the exact price
(an extend pays the lease's open-time price, which can differ from
today's offers). For rent, the per-hour ceiling handed over is the
checked cheapest price itself, so charter-mcp cannot sign a dearer offer
than the one that was checked. Paid actions run one at a time in the
plugin. If a paid command fails without proving nothing was paid, the
result says the outcome is unknown and to check the lease and today's
spend before retrying, rather than reporting a refusal.

Caps are per plugin process unless the spend book is shared: the daily
cap is enforced against charter-mcp's spend book, so several agents or
processes paying from one wallet must share that book (the same `HOME`,
or the same `CHARTER_MCP_SPEND_FILE`) or each keeps its own daily total.
A timed-out paid command is reported outcome-unknown for the same
reason: the payment may still settle after the report, so check the
lease and today's spend before paying again.

## How to stop paying

A home is paid one hour at a time and nothing renews itself. Stop calling
`CHARTER_EXTEND_HOME` and the home runs to the time already paid, then
closes. Its disk is kept 1 day, or 7 days once the home has paid 24 hours in
all, and the same SSH keys open it again until then. To
stop the agent spending at all, remove the caps from the settings (paid
actions then refuse) or take the plugin out of the character. The door
refunds nothing, so pay only for hours you will use.

## Test against a fake door

```bash
npm test
```

The tests inject a fake charter-mcp runner with canned answers, so they
run with no network, no wallet, and no payment. They pin that a missing
cap, a price over the per-action cap, and a daily cap that would break
all refuse with only the free offers read (or no command at all) before
them, and that rent and extend each pay exactly one hour within the caps.
