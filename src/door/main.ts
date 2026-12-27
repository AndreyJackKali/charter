#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicClient, http } from 'viem';
import { base } from 'viem/chains';
import { idleMsFor, startClaims, x402Command } from '../x402/claims.js';
import type { ReceiptSigner } from './receipts.js';
import { privateKeyToAccount } from 'viem/accounts';
import type { HostApi } from '../tenant/host-api.js';
import type { Offer } from '../types.js';
import { OPTIN_CODES_FILE, OptinCodes, optinKey, parseXHandle } from './optin-codes.js';
import { checkReferralFund, doorFunding, referralConfig, parsePayerKey, parseTrustProxy, rattlePageOn } from './config.js';
import { fetchHostOffer, listedOffers } from './host-offers.js';
import { httpHostApi } from './host-http.js';
import { applyOpsLogged, baseRpcUrl, claimManager, hostFetch, need, payingSide, x402Config, type DoorFacts, type KeyEvents, type PayingSide } from './pay/books.js';
import { CAPITAL, DEPOSIT, FLOOR, RANGES, REFERRAL, SWEEP, TIMEOUT } from './core-shadow.js';
import { requireRules } from '../core/client.js';
import { bookLeftOver } from './keys/events.js';
import { startKeys } from './keys/server.js';
import { hostFundingWaiting, HOSTS_FILE, HostRegistry, leasesTicking } from './hosts.js';
import { DoorLedger, LEDGER_FILE, offerOfSnapshot } from './ledger.js';
import { lateSettle } from './late-settle.js';
import { guardedPass } from './pass-guard.js';
import { startProbes } from './probe.js';
import { campaignFile, campaignSink } from './campaign.js';
import { fileRequestSink } from './reqlog.js';
import { blockAddresses, safeFetch } from './safe-fetch.js';
import { errorReason } from './redact.js';
import { doorApp } from './server.js';
import { AllowanceStore } from './allowances.js';
import { bountyCheckCommand, liveCheckDeps } from './bounty-check.js';
import { parseRecurringStarts } from './recurring.js';
import { BOUNTY_CLAIMS_FILE, BountyStore, bountiesCommand } from './bounties.js';
import { GrantStore, readFundPublic } from './grants.js';
import { buildSchemes, facilitatorOffersBatch, facilitatorSupportedKinds, usdcArrival } from '../x402/seller.js';
import { unblockCommand } from './unblock.js';
import { enforceWeb, WEB_BLOCKS_FILE, WebBlocks, webCommand, type WebState } from './web-blocks.js';
import { hostsCommand } from './hosts-command.js';
import { REFERRALS_FILE, ReferralStore } from './referrals.js';
import { holdOpenIntents, PAYOUTS_FILE, PayoutLog, REFERRAL_OPS_FILE } from './referral-payouts.js';
import { referralsCommand } from './referrals-command.js';
import { checkResidents, doorFetchCard, residentsCommand, RESIDENTS_FILE, ResidentStore } from './residents.js';

const REQUEST_LOG_FILE = 'requests.jsonl';
/** Visits to the link in Moltbook text, and what those visitors did the same day (campaign.ts). */
const CAMPAIGN_FILE = 'moltbook.jsonl';
/** The door's Base key (CHARTER_DOOR_PAYER_KEY_FILE), which pays hosts and is the renters' payTo. Readable by its owner only. */
/** Receipts are signed by the door's payer key: its address is already public as `payer` in /v1/door. */
function receiptSigner(key: `0x${string}`): ReceiptSigner {
  const account = privateKeyToAccount(key);
  return { address: account.address, signMessage: ({ message }) => account.signMessage({ message }) };
}

function payerKey(env: NodeJS.ProcessEnv): `0x${string}` {
  const file = need(env, 'CHARTER_DOOR_PAYER_KEY_FILE');
  if ((statSync(file).mode & 0o077) !== 0) throw new Error(`CHARTER_DOOR_PAYER_KEY_FILE ${file} must be readable by its owner only (chmod 0400)`);
  return parsePayerKey(readFileSync(file, 'utf8'));
}

/**
 * One HostApi per host and payment terms (url, payTo, tick price), kept for the door's life: what a tick
 * paid is remembered across calls, so a spent index is never sent again. A lease snapshots its offer, so all
 * of one lease's calls reach one instance; every instance shares the door's payer and one queue.
 */
function hostApis({ payer, queue }: Pick<PayingSide, 'payer' | 'queue'>): (o: Offer) => HostApi {
  const apis = new Map<string, HostApi>();
  return (o) => {
    // A lease from before the cut-over names no HTTPS host: there is nothing to call.
    if (!o.url || !o.hostId || !o.payTo) throw new Error('host_unreachable');
    const key = `${o.hostId} ${o.url} ${o.payTo.toLowerCase()} ${o.tickPrice}`;
    let api = apis.get(key);
    if (!api) apis.set(key, (api = httpHostApi(o, { payer, queue, fetch: hostFetch })));
    return api;
  };
}

async function main(): Promise<void> {
  const env = process.env;
  const port = Number(need(env, 'CHARTER_DOOR_PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CHARTER_DOOR_PORT must be a port number');
  const dataDir = need(env, 'CHARTER_DATA_DIR');
  const ledger = new DoorLedger(join(dataDir, LEDGER_FILE));
  const trustProxy = parseTrustProxy(env.CHARTER_DOOR_TRUST_PROXY);
  const funding = doorFunding(env);
  blockAddresses(funding.selfAddrs);

  const grants = new GrantStore(join(dataDir, 'grants.jsonl'), Date.now);
  // Bounties are off until CHARTER_BOUNTIES_OPEN_AT names when they open (an ISO time): no routes, no page data.
  const bountiesRaw = env.CHARTER_BOUNTIES_OPEN_AT?.trim();
  const bountiesOpenAt = bountiesRaw ? Date.parse(bountiesRaw) : undefined;
  if (bountiesOpenAt !== undefined && !Number.isFinite(bountiesOpenAt)) throw new Error(`CHARTER_BOUNTIES_OPEN_AT must be an ISO time: ${JSON.stringify(bountiesRaw)}`);
  // Recurring bounties are each off until CHARTER_RECURRING_BOUNTIES names them with a start: <id>@<ISO time>, comma separated.
  const recurringStarts = parseRecurringStarts(env.CHARTER_RECURRING_BOUNTIES);
  if (recurringStarts.size > 0 && bountiesOpenAt === undefined) throw new Error('CHARTER_RECURRING_BOUNTIES needs CHARTER_BOUNTIES_OPEN_AT: the bounty routes are off without it');
  const webBlocks = new WebBlocks(join(dataDir, WEB_BLOCKS_FILE));
  // No full web address: blocked, or on a grant whose grantee has paid no hour. Such a home runs no public service, so it is not listed.
  const webOff = (homeId: string): boolean => webBlocks.blocked(homeId) || grants.grantWeb(homeId) === 'static';
  const residentStore = new ResidentStore(join(dataDir, RESIDENTS_FILE));
  const firstParty = new Set(
    (env.CHARTER_FIRST_PARTY_PAYERS ?? '').split(',').map((a) => a.trim().toLowerCase()).filter((a) => a !== ''),
  );
  for (const a of firstParty) {
    if (!/^0x[0-9a-f]{40}$/.test(a)) throw new Error(`CHARTER_FIRST_PARTY_PAYERS must be comma separated 0x addresses (40 hex characters): ${JSON.stringify(a)}`);
  }
  const fetchCard = doorFetchCard();
  grants.dropOldPitches();
  setInterval(() => grants.dropOldPitches(), 3_600_000).unref();
  // Intake is open only while the fund says so and its last report is under 10 minutes old; a fund that
  // has not reported (no file) or has stopped reporting means closed.
  const fundOpen = (): boolean => readFundPublic(join(dataDir, 'fund-public.json'), Date.now())?.open === true;

  const fundTokenFile = env.CHARTER_FUND_TOKEN_FILE?.trim();
  const fundToken = fundTokenFile ? readFileSync(fundTokenFile, 'utf8').trim() : undefined;
  if (fundTokenFile && !fundToken) throw new Error(`CHARTER_FUND_TOKEN_FILE ${fundTokenFile} is empty`);
  const fundAddressRaw = env.CHARTER_FUND_ADDRESS?.trim();
  if (fundAddressRaw && !/^0x[0-9a-fA-F]{40}$/.test(fundAddressRaw)) throw new Error('CHARTER_FUND_ADDRESS must be a 0x address (40 hex characters)');

  // Referrals: the store and the payout log always exist, so a rate set back to 0 still answers and holds what is owed.
  const referralCfg = referralConfig(env);
  checkReferralFund(referralCfg, fundToken !== undefined, fundAddressRaw);
  const referralStore = new ReferralStore(join(dataDir, REFERRALS_FILE));
  // Hosts: who registered, what the door has locked in their channels, and how much more it may lock.
  const registry = new HostRegistry(join(dataDir, HOSTS_FILE));
  // What the payment code has to say of the door's records is written into them here, each at once.
  const events: KeyEvents = {
    depositSigned: (e) => ledger.depositSigned(e.hostId),
    depositLapsed: (e) => ledger.depositLapsed(e.hostId, Date.now()),
    claimedUnbooked: (e) => {
      ledger.hostClaimed(e.hostId, e.amount, e.at ?? Date.now(), e.event);
      if (registry.get(e.hostId) && ledger.hostLossToday(e.hostId, Date.now()) >= funding.hostDailyLoss) registry.hide(e.hostId);
    },
    paid: (e) => referralStore.markPaid(e.address, e.amount, e.payoutId),
    held: (e) => referralStore.hold(e.address, e.reason),
    released: (e) => referralStore.release(e.address),
    homeBound: (e) => referralStore.setHome(e.homeId, e.address),
  };
  // What the key program wrote for a door, and none has booked: first of all, since what follows rests on these records.
  const leftOver = bookLeftOver(dataDir, events);
  if (leftOver > 0) console.log(`charter-door: ${leftOver} events of the key program booked`);
  {
    // This log ends with the block: the payment code opens its own below, and only that one is written to from there on.
    const payoutLog = new PayoutLog(join(dataDir, PAYOUTS_FILE));
    const referralOps = { store: referralStore, log: payoutLog, opsFile: join(dataDir, REFERRAL_OPS_FILE), now: Date.now };
    const referralAlert = async (m: string) => console.error(`charter-door ${m}`);
    applyOpsLogged(referralOps);
    await holdOpenIntents({ store: referralStore, log: payoutLog, alert: referralAlert });
  }
  console.log(referralCfg.bps > 0
    ? `charter-door: referrals pay ${referralCfg.bps} bps, ${referralCfg.hosts.size} listed hosts`
    : `charter-door: referrals off (CHARTER_REFERRAL_BPS 0), ${referralCfg.hosts.size} listed hosts`);

  const allowTokenFile = env.CHARTER_ALLOW_TOKEN_FILE?.trim();
  const allowToken = allowTokenFile ? readFileSync(allowTokenFile, 'utf8').trim() : undefined;
  if (allowTokenFile && !allowToken) throw new Error(`CHARTER_ALLOW_TOKEN_FILE ${allowTokenFile} is empty`);
  const allowAddressRaw = env.CHARTER_ALLOW_ADDRESS?.trim();
  if (allowAddressRaw && !/^0x[0-9a-fA-F]{40}$/.test(allowAddressRaw)) throw new Error('CHARTER_ALLOW_ADDRESS must be a 0x address (40 hex characters)');
  const allowances = new AllowanceStore(join(dataDir, 'allowances.jsonl'), Date.now);

  const largeHosts = new Set(funding.largeHosts);
  const key = payerKey(env);
  // Unset: no opt-in code is served (the X account is not up, or Drew turned naming off).
  const socialHandle = parseXHandle(env.CHARTER_SOCIAL_X_HANDLE, 'CHARTER_SOCIAL_X_HANDLE');
  // A host's channel goes quiet once neither a renter's lease nor a probe has paid through it.
  const lastLeaseAt = (hostId: string): number | undefined => {
    let last = registry.get(hostId)?.probes.lastAt;
    for (const l of ledger.all()) {
      if (l.offer.hostId !== hostId) continue;
      const at = Math.max(l.createdAt, l.lastTickAt ?? 0);
      if (last === undefined || at > last) last = at;
    }
    return last;
  };
  // A renter still paying a dropped host: its channel is left until that lease stops ticking.
  const ticking = (hostId: string): boolean => leasesTicking(ledger.all(), hostId, Date.now());
  // The payment code reads the door's records through `facts`, and writes into them through `events`.
  const facts: DoorFacts = {
    host: (id) => registry.get(id),
    hosts: () => registry.all(),
    ticking,
    lastLeaseAt,
    intervals: () => ledger.all().map((l) => l.offer.intervalSeconds),
    referrers: () => referralStore.all(),
  };
  const paying = payingSide({ env, dataDir, key, facts, events, now: Date.now });
  const { core, payer, locked, depositFor } = paying;
  // A setting that is `on` ahead of the installed program stops the door here, before anything is paid; one in shadow is
  // alerted on and the door goes on. Kind 1 is not checked so: every program has it.
  if (core) await requireRules(core, env, [RANGES, DEPOSIT, TIMEOUT, REFERRAL, SWEEP, CAPITAL, FLOOR]).catch(async (e: unknown) => (await core.stop(), Promise.reject(e)));
  // A deposit or settle whose answer was lost before a restart: the chain says what landed.
  try {
    await payer.resyncAll();
  } catch (e) {
    console.error(`charter-door: host channels not resynced from chain at boot: ${errorReason(e)}`);
  }
  const apiOf = hostApis(paying);
  const fetchOffer = (url: string) => fetchHostOffer(url, (input, init) => safeFetch(input as string | URL | Request, init ?? {}));

  const { x402, schemes, claims } = paying;
  // Batch is offered only when the facilitator lists it: otherwise every tick, exact included, would fail.
  const offerBatch = await facilitatorOffersBatch(x402.facilitatorUrl, x402.network);
  if (!offerBatch) console.error(`charter-door: ${x402.facilitatorUrl} does not list batch-settlement on ${x402.network}; ticks are exact only until a restart`);
  if (x402.exactFacilitator) {
    // Said at boot because the resource server falls back to the main facilitator without a word.
    try {
      const kinds = await facilitatorSupportedKinds(x402.exactFacilitator);
      const ok = kinds.some((k) => k.scheme === 'exact' && k.network === x402.network);
      if (ok) console.log(`charter-door: exact settles through ${x402.exactFacilitator.url}`);
      else console.error(`charter-door: ${x402.exactFacilitator.url} does not list exact on ${x402.network}; exact settles through ${x402.facilitatorUrl}`);
    } catch (e) {
      console.error(`charter-door: ${x402.exactFacilitator.url} unreachable or refused the key (${String(e instanceof Error ? e.message : e).slice(0, 160)}); exact settles through ${x402.facilitatorUrl} until a restart`);
    }
  }

  const fundingWaiting = hostFundingWaiting({ registry, locked, depositFor });
  const app = doorApp({
    rattlePage: rattlePageOn(env),
    offers: listedOffers({ registry, fetchOffer, now: Date.now }),
    api: apiOf,
    payer: payer.address,
    receiptSigner: receiptSigner(key),
    registry,
    fee: funding.doorFee,
    largeHosts,
    hostDailyLoss: funding.hostDailyLoss,
    depositTimeoutDailyCap: funding.depositTimeoutDailyCap,
    ...(core?.timeouts ? { timeouts: core.timeouts } : {}),
    ...(core?.floors ? { floors: core.floors } : {}),
    fundingWaiting,
    ledger,
    dataDir,
    grants,
    webOff,
    webStatic: (homeId) => !webBlocks.blocked(homeId) && grants.grantWeb(homeId) === 'static',
    residents: { store: residentStore, fetchCard, firstParty, alert: (m) => console.error(`charter-door ${m}`) },
    ...(bountiesOpenAt !== undefined ? { bounties: { store: new BountyStore(join(dataDir, BOUNTY_CLAIMS_FILE), Date.now), opensAt: bountiesOpenAt, firstParty, recurring: recurringStarts } } : {}),
    fundOpen,
    ...(fundToken ? { fundToken } : {}),
    ...(fundAddressRaw ? { fundAddress: fundAddressRaw.toLowerCase() } : {}),
    allowances,
    referrals: { store: referralStore, bps: referralCfg.bps, hosts: referralCfg.hosts, log: paying.payoutLog },
    ...(allowToken ? { allowToken } : {}),
    ...(allowAddressRaw ? { allowAddress: allowAddressRaw.toLowerCase() } : {}),
    ...(env.CHARTER_ALLOW_PAGE_URL?.trim() ? { allowPageUrl: env.CHARTER_ALLOW_PAGE_URL.trim() } : {}),
    ...(socialHandle ? { social: { handle: socialHandle, codes: new OptinCodes(join(dataDir, OPTIN_CODES_FILE), optinKey(key)) } } : {}),
    ...(env.CHARTER_DOOR_SLEEP?.trim() === '1' ? { sleep: true } : {}),
    x402,
    schemes,
    offerBatch,
    lateSettle: lateSettle({
      arrived: usdcArrival(createPublicClient({ chain: base, transport: http(baseRpcUrl(env)) }), x402.payTo),
      now: Date.now,
      // A question still open does not keep a stopping door alive.
      wait: (ms) => new Promise((r) => void setTimeout(r, ms).unref()),
    }),
    ...(trustProxy === undefined ? {} : { trustProxy }),
    ...(env.CHARTER_CONTACT_EMAIL?.trim() ? { contactEmail: env.CHARTER_CONTACT_EMAIL.trim() } : {}),
    ...(env.CHARTER_REQUEST_LOG?.trim() === 'off' ? {} : { requestSink: campaignSink(fileRequestSink(join(dataDir, REQUEST_LOG_FILE)), campaignFile(join(dataDir, CAMPAIGN_FILE))) }),
  });
  const host = env.CHARTER_DOOR_HOST?.trim() || '127.0.0.1';
  const server = app.listen(port, host);
  console.log(`charter-door listening on ${host}:${port}, paying hosts as ${payer.address}`);
  // The refund idle window follows the longest interval of any lease this door has opened (two hours on an hourly offer).
  startClaims(claims, { log: (m) => console.log(m), idleMs: () => idleMsFor(facts.intervals()) });
  const stopProbes = startProbes({
    registry, apiOf, fetchOffer, depositFor, locked, probeMaxTick: funding.probeMaxTick, largeHosts, perDay: funding.probesPerDay,
    now: Date.now, log: (m) => console.log(`charter-door: ${m}`),
  });
  paying.startReaper();
  paying.startSweep();
  // A web block or its lifting (`charter-door web block <homeId>`), and what a grant allows, reaches a running lease's host within a minute.
  // Leases are told one after another and a host call can hang to its timeout, so a pass can outlast the minute:
  // guardedPass keeps the next tick from doubling it and repeating the same host calls alongside the first pass.
  const webApplied = new Map<string, WebState>();
  const webPass = guardedPass(() =>
    enforceWeb({
      blocks: webBlocks,
      leases: () => ledger.all().map((l) => ({ leaseId: l.leaseId, stopped: l.stopped, http: l.offer.home?.http === true, staticWeb: registry.get(l.offer.hostId ?? '')?.offer?.home?.staticWeb === true, ...(l.homeId ? { homeId: l.homeId } : {}) })),
      web: async (leaseId, on) => {
        const api = apiOf(offerOfSnapshot(ledger.get(leaseId)!.offer));
        if (!api.web) throw new Error('this host client cannot change a web address');
        await api.web(leaseId, on);
      },
      applied: webApplied,
      grantWeb: (homeId) => grants.grantWeb(homeId),
      log: (m) => console.log(`charter-door: ${m}`),
    }).catch((e: unknown) => console.error(`charter-door web blocks: ${e instanceof Error ? e.message : String(e)}`)),
  );
  const webTimer = setInterval(() => void webPass(), 60_000);
  webTimer.unref();
  // Hourly, and once a minute after start so a restarted door does not wait: each listing's card is read, and a
  // listing whose lease ended or whose card failed for 24 hours comes down. The pass after start skips liveness:
  // a door that was down saw no ticks. Cards are read one after another, so a pass over many listings can outlast
  // the hour; guardedPass keeps the next tick from doubling it.
  const residentsPass = guardedPass((skipLiveness: boolean = false) =>
    checkResidents({
      skipLiveness,
      store: residentStore,
      lease: (id) => ledger.get(id),
      webOff,
      fetchCard,
      now: Date.now,
      log: (m) => console.log(`charter-door: ${m}`),
    }).catch((e: unknown) => console.error(`charter-door residents check: ${e instanceof Error ? e.message : String(e)}`)),
  );
  setInterval(() => void residentsPass(), 3_600_000).unref();
  setTimeout(() => void residentsPass(true), 60_000).unref();
  await new Promise<void>((resolve) => {
    const stop = async () => {
      // Not awaited when nothing is under way: the rest then follows in the same turn.
      const waiting = paying.stop();
      if (waiting) await waiting;
      stopProbes();
      // In charge, a tick under way may still need its yes: charter-core ends with the last request, or with the door.
      server.close(() => void core?.stop());
      if (!core?.inCharge) void core?.stop();
      resolve();
    };
    process.once('SIGINT', () => void stop());
    process.once('SIGTERM', () => void stop());
  });
}

if (process.argv[2] === 'unblock') {
  process.exit(unblockCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'web') {
  process.exit(webCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'residents') {
  process.exit(residentsCommand(process.argv.slice(3), process.env, (m) => console.log(m)));
}

if (process.argv[2] === 'bounties' && process.argv[3] === 'check') {
  process.exit(await bountyCheckCommand(process.argv.slice(4), process.env, liveCheckDeps, (m) => console.log(m)));
}

if (process.argv[2] === 'bounties') {
  process.exit(bountiesCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'hosts') {
  process.exit(hostsCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

if (process.argv[2] === 'referrals') {
  process.exit(referralsCommand(process.argv.slice(3), process.env, Date.now, (m) => console.log(m)));
}

/** `charter-door x402 …` reads only CHARTER_DOOR_PAYER_KEY_FILE, CHARTER_CLAIM_KEY_FILE, CHARTER_DATA_DIR and X402_FACILITATOR_URL. */
async function x402Main(args: string[]): Promise<number> {
  const cfg = x402Config(process.env, privateKeyToAccount(payerKey(process.env)).address);
  const schemes = buildSchemes(cfg);
  // The same idle window the door uses: read from the ledger the door writes (the constructor only reads).
  const ledger = new DoorLedger(join(need(process.env, 'CHARTER_DATA_DIR'), LEDGER_FILE));
  return x402Command(args, claimManager(cfg, schemes), schemes.batch.getStorage(), Date.now, (m) => console.log(m), () => idleMsFor(ledger.all().map((l) => l.offer.intervalSeconds)));
}

/** `charter-door keys`: the program that holds the keys, beside a door that holds none (docs/ops.md). */
async function keysMain(): Promise<void> {
  const keys = await startKeys(process.env, payerKey(process.env));
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  await keys.stop();
}

const run = process.argv[2] === 'keys' ? keysMain() : process.argv[2] === 'x402' ? x402Main(process.argv.slice(3)).then((code) => process.exit(code)) : main();

run.then(
  () => process.exit(0),
  (e) => {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  },
);
