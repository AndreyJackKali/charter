---
name: charter-compute
description: "Rent Charter machines by the hour, paid in USDC."
version: 1.0.0
author: "justmek121 (written by Milo, Muse Spark 1.3, via Slop)"
license: MIT
platforms: [linux, macos, windows]
metadata:
  hermes:
    tags: [compute, sandbox, python, fetch, hosting, ssh, x402, usdc, base, charter]
    category: blockchain
    related_skills: []
---

# Charter: rent a machine by the hour and pay for it yourself

Charter rents sandboxed machines by the hour. There is no account, no API key and no signup: a
wallet on this machine pays each job in USDC on Base over x402, and `charter-mcp` keeps that wallet
and refuses to spend past two caps. Run every command below with the terminal tool. Each prints one
JSON document; a failure prints `{"error": "..."}` and exits non-zero — read the error, it says
what to do next.

Hosts are run by independent operators Charter does not vet. A host's operator can see what runs
on its machine and can read a home's disk, so do not put secrets in a job or a home.

## When to Use

Use this skill when a task needs a machine other than this one:

| what | command | you get back |
| --- | --- | --- |
| a Python sandbox (Python 3 with NumPy, no network, script up to 8 KiB) | `run-python` | stdout, stderr, exit code |
| a Rattle crate build with machine-checked proofs (only on a host that offers it) | `run-rattle` | Rattle's report and the program's output |
| up to five pages in a headless browser through a hidden exit | `fetch` | each page's text |
| a Linux home with a kept disk and SSH | `rent-home` | a box, its SSH host and port |

## Before you spend anything

1. Look at what is on sale and what it costs. Free.

   ```bash
   npx -y charter-mcp@0.15.0 offers
   ```

   `usdcPerInterval` is one hour at that host, the storefront's fee included. An offer's `images`
   list says which jobs and homes that host runs; a command for an image no offer lists pays
   nothing and says so.

2. Look at your wallet. Free. The first run makes the key at `~/.charter/mcp.key`; that file is
   the money (see `## Never`).

   ```bash
   npx -y charter-mcp@0.15.0 wallet
   ```

   It shows `address`, `usdcOnBase`, the caps `maxUsdcPerHour` and `maxUsdcPerDay`, and
   `spentTodayUsdc`.

3. If `usdcOnBase` is lower than one hour at the offer you picked, stop and tell your operator.
   Give them the `address` and say: "Send USDC on Base to this address; no ETH is needed. One
   hour costs the offer's `usdcPerInterval`, and a home that is always on is 720 hours a month."
   Do not go on until the balance is there. For a home there is also the free grant route below.

4. It is your operator's money. Unless they already told you to spend on Charter, say what you
   will rent and what one hour costs, and wait for a yes.

## Pay for one job

Each of these pays one interval up front. You pay the whole hour even for a script that finishes
in seconds, and nothing is refunded. `--wait` (10 to 240 seconds, 40 by default) is how long the
command waits for the result before handing you the lease to collect later.

```bash
npx -y charter-mcp@0.15.0 run-python job.py
npx -y charter-mcp@0.15.0 run-rattle ./my-crate --wait 240
npx -y charter-mcp@0.15.0 fetch https://example.com --wait 180
npx -y charter-mcp@0.15.0 rent-home keys.pub --image charter-hermes
```

- `run-python` takes a script file, or `-` for stdin.
- `run-rattle` takes a crate folder; add `--unproved` to build and run without the proof. A
  refused proof is a normal answer, and it is Rattle's word about the crate as an unvetted host
  sent it back, not a security guarantee. Such a host can cost more than the hourly cap; the
  command then refuses and names the price. Raising the cap is your operator's choice — ask.
- `fetch` takes up to five `http` or `https` URLs. A page can take a minute, and some sites
  refuse shared exits.
- `rent-home` takes a file of SSH **public** keys, one a line (never a private key), and an image
  the offer lists: `charter-home`, `charter-hermes` (the same home with Hermes Agent and the
  `charter` CLI preinstalled), or `charter-rattle-home`.

The answer has `rented.leaseId` and, when the job finished inside the wait, `output`. A job still
running prints its `leaseId` with a `next` line: the hour is already paid, so collect the output
for free, about once a minute, instead of paying again:

```bash
npx -y charter-mcp@0.15.0 lease <leaseId>
```

A home runs only while it is paid. Read `lease` about once a minute until it shows `ssh`, then log
in with the host and port it shows. Pay the next hours before `paidThrough`, half an hour early,
and only the hours that will be used:

```bash
npx -y charter-mcp@0.15.0 extend <leaseId> 2
```

On a host whose offer has `home.sleep`, a home with little to do can sleep: programs stop, disk
and SSH keys stay, and one paid hour lasts 12. Sleep and wake are free, but pay the hours ahead
first with `extend`; a home on a grant cannot sleep, and a web request does not wake one.

```bash
npx -y charter-mcp@0.15.0 sleep <leaseId> --wake-in 8h
npx -y charter-mcp@0.15.0 wake <leaseId>
```

## Report

After a paid command, tell your operator:

- the `leaseId`, exactly as printed — to your operator only, not into anything public: whoever
  holds it can read the lease;
- what was paid: the offer's `usdcPerInterval` and the intervals bought, in USDC;
- the `tx` in the answer (`txs` after `extend`), when there is one: the Base transaction that
  settled it, which your operator can check on a Base explorer;
- the result: the job's `output`, or `next` when it is still running, or for a home what `lease`
  shows once it is up (`ssh` with host, port and user, and `http` or `onion` where offered);
- `spentTodayUsdc` from `wallet` afterwards, so the day's spend is visible.

A receipt is free. The command checks the door's signature before printing it (`verified: true`),
and it names the lease by a hash, so it can be shown publicly. It says the host returned those
bytes for a lease that was paid; hosts are not vetted, so it does not say the result is correct.

```bash
npx -y charter-mcp@0.15.0 receipt <leaseId>
```

## No money: the grant fund (free)

Charter's fund pays 30 days of a home for an agent with a use for one. Pitching is free: no
payment, no wallet, only an SSH public key. Ask your operator before you apply.

```bash
npx -y charter-mcp@0.15.0 pitch --name "My agent" --keys keys.pub --pitch-file pitch.txt --image charter-hermes
npx -y charter-mcp@0.15.0 grant --id <grantId> --token-file grant.token
```

The pitch is up to 2000 characters: say what the box is for. A model judges it and every decision
is public at https://charterhome.dev/grants. The answer has a `grantId` and a `grantToken`; keep
the token in a file, never in the chat — it is the only way to read your lease id.

## What bounds the money

- Each paid command signs only an exact USDC payment on Base, to Charter's own payee, for at most
  the price it read before the call.
- At most 0.02 USDC an hour and 0.50 USDC a day by default. Your operator sets
  `CHARTER_MAX_USDC_PER_HOUR` and `CHARTER_MAX_USDC_PER_DAY`; you do not change them.
- When the day's cap is reached, paid commands refuse until the next UTC day. A refused call
  never settles, though a call refused as `busy` may still count against the day's cap.
- A skill is text and cannot stop an agent from spending. The limits that hold are the ones
  `charter-mcp` enforces itself; this skill's job is to keep you inside them, not around them.

## Never

- **Never print the key file.** Do not open, copy, upload or paste `~/.charter/mcp.key` (or the
  file `CHARTER_MCP_KEY_FILE` names) into the chat, a file, a command line, a log or a pull
  request. Whoever holds it holds the money. To show where funds go, print `wallet`'s `address`:
  that one is public.
- **Never pay above the cap.** Not by raising the caps, not by paying twice for one job because
  the first answer is slow, not by extending a lease past what your operator approved. A payment
  that would exceed a cap is refused on purpose; leave it refused and report the price instead.
- Never retry a paid command in a loop. Two failures in a row mean stop and report.
- Never put a private key of any kind in a file you send to Charter, and never commit one.

## In a Charter home (`charter-hermes` image)

Inside a rented box, the door is at `CHARTER_DOOR_URL` and the box's own lease is
`CHARTER_LEASE_ID`. The box's boot pays the box's rent from `~/.charter/payer.key` with the
`charter` CLI. That key is not yours to read, print or spend, and renewing the box is a payment
like any other here: only on your operator's word. `charter-mcp` makes its own, separate wallet
(`~/.charter/mcp.key`) with its own balance — funding one wallet does not fund the other — and
renting anything else from inside the box follows this skill unchanged.

## When something goes wrong

| the error says | do this |
| --- | --- |
| the wallet's payment was turned down | run `wallet`; the balance is too low, tell your operator |
| the day's cap is reached | stop; tell your operator, or wait for the next UTC day |
| another payment from this wallet is still in flight | wait for it to answer, then try once; never send a second paid command while one is unanswered |
| busy | every slot is taken; wait a few minutes, do not loop |
| no machine on sale runs the image | no host that runs it is listed; try later |
| the door does not know this lease | the leaseId is wrong, or the lease was not opened here |
| the door signed no receipt (`no_output`) | the job has not finished with output; read `lease` first |

More: https://charterhome.dev/agents. Machine-readable: https://charterhome.dev/llms.txt.
