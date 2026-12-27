// The door's payments, as one part: the payer of hosts and the books that limit it, the referral payouts, the sweep, and the collection from renters.
// It takes what it must know of the door's records from `DoorFacts`, and says what they must take in through `KeyEvents`.
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createFacilitatorConfig } from '@coinbase/x402';
import { BatchSettlementChannelManager } from '@x402/evm/batch-settlement/server';
import { createPublicClient, http, isAddress, type Hex } from 'viem';
import { base } from 'viem/chains';
import { modeOf } from '../../core/rules.js';
import { BASE_USDC, buildSchemes, parseClaimKey, type Schemes, type X402Config } from '../../x402/seller.js';
import { CAPITAL_FILE, CapitalBook, capitalAtRisk, type AtRisk } from '../capital.js';
import { baseChannelChain } from '../channel-chain.js';
import { doorFunding, parseCdpKey, parseSweepKeep, referralConfig } from '../config.js';
import { CAPITAL, CORE_DIFFERS_FILE, CORE_SHADOW_FILE, CORE_STATE_FILE, coreMode, CoreShadow, DEPOSIT, FLOOR, RANGES, REFERRAL, SWEEP, TIMEOUT } from '../core-shadow.js';
import { HostQueue } from '../host-queue.js';
import { capitalAllocator, reapChannels, startChannelReaper, type HostRecord, type ReaperDeps } from '../hosts.js';
import { guardedPass } from '../pass-guard.js';
import { errorReason } from '../redact.js';
import { applyReferralOps, baseReferralSend, guardedPayouts, PAYOUTS_FILE, PayoutLog, payoutOnce, REFERRAL_OPS_FILE, waitWhile, type PayoutDeps } from '../referral-payouts.js';
import type { ReferrerRecord } from '../referrals.js';
import { safeFetch } from '../safe-fetch.js';
import { baseUsdcWallet, startSweep, sweepOnce, type SweepDeps } from '../sweep.js';
import { doorPayer, type DepositFor, type DepositRuling, type DoorPayer, type ReadContract } from './payer.js';
import { DEPOSIT_TICK_TIMEOUT_MS } from './tick.js';

/** What the payment code reads of the door's records. Every answer is as the records stand at the call. */
export interface DoorFacts {
  host(id: string): HostRecord | undefined;
  hosts(): HostRecord[];
  /** A lease still ticks on this host (`leasesTicking`). */
  ticking(hostId: string): boolean;
  /** Epoch ms of the host's newest lease or probe; undefined when it never had one. */
  lastLeaseAt(hostId: string): number | undefined;
  /** The interval of every lease the door has opened, in seconds. */
  intervals(): number[];
  referrers(): Array<{ address: string } & ReferrerRecord>;
}

/** A deposit into a host's channel, in micro-USDC. */
export interface DepositEvent {
  hostId: string;
  channelId: string;
  amount: bigint;
}

/** What the chain shows as claimed on a channel beyond its booked total, in micro-USDC: booked with this. `upTo` is the channel's total up to which all is booked now. */
export interface ClaimedEvent {
  hostId: string;
  channelId: string;
  amount: bigint;
  upTo: bigint;
  /** Its number and its time (epoch ms) in the key program's log, when it comes from there. */
  event?: number;
  at?: number;
}

/** A referral payout that went out, in micro-USDC. The same `payoutId` twice in a row counts once. */
export interface PaidEvent {
  address: string;
  amount: bigint;
  payoutId: string;
}

/** Payouts to this address stop, or go on again, and why. */
export interface HeldEvent {
  address: string;
  reason: string;
}

/** The operator bound a home to a referrer. No address: unbound. */
export interface HomeBoundEvent {
  homeId: string;
  address?: string;
}

/** What the payment code writes into the door's records. Each is written before the call returns: what comes next relies on it. */
export interface KeyEvents {
  depositSigned(e: DepositEvent): void;
  /** A signed deposit can never land any more: no money moved. */
  depositLapsed(e: DepositEvent): void;
  claimedUnbooked(e: ClaimedEvent): void;
  paid(e: PaidEvent): void;
  held(e: HeldEvent): void;
  released(e: HeldEvent): void;
  homeBound(e: HomeBoundEvent): void;
}

export interface PayingSide {
  payer: DoorPayer;
  /** One paid call at a time for each host. */
  queue: HostQueue;
  capital: CapitalBook;
  /** The door's capital at risk with a host: what the caps count. */
  locked: AtRisk;
  depositFor: DepositFor;
  /** charter-core; undefined while every setting of it is off. Its owner asks `requireRules` before anything is paid, and stops it. */
  core: CoreShadow | undefined;
  payoutLog: PayoutLog;
  /** The renters' side of x402. The claim key is read when one of these three is first used. */
  readonly x402: X402Config;
  readonly schemes: Schemes;
  readonly claims: BatchSettlementChannelManager;
  /** One round of the channel reaper; nothing while one runs, the timer's or one that was asked for. `only`: of the hosts that are due, just these are withdrawn from. */
  reap(only?: ReadonlySet<string>): Promise<void>;
  /** One payout run, after a sweep that is under way; nothing while one runs or waits. */
  payouts(): Promise<void>;
  /** One sweep, with the payouts before it, as the daily one; null while one runs, the timer's or one that was asked for. Throws when a setting of the sweep is missing or bad. */
  sweep(): Promise<`0x${string}` | null>;
  /** The channel reaper, now and every hour. */
  startReaper(): void;
  /** The payouts and the sweep, now and every day, and the operator's referral ops every minute. Throws as `sweep` does. */
  startSweep(): void;
  /** Only the operator's referral ops, now and every minute: for an owner that is asked for each payout run and sweep. */
  startOps(): void;
  /** Ends the timers and the claims, at once unless a payout run is under way: then the promise ends after it. charter-core is not stopped here. */
  stop(): Promise<void> | undefined;
}

/** The body a host may answer the door with: an output part (48 KiB as base64) and its JSON wrapper fit. */
const HOST_MAX_BYTES = 128 * 1024;

/** A setting the door does not start without. */
export function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

/** The renter-facing x402 config: where payments go, which facilitator, the claim key, the channel records. */
export function x402Config(env: NodeJS.ProcessEnv, payTo: `0x${string}`): X402Config {
  return {
    payTo,
    network: 'eip155:8453',
    facilitatorUrl: env.X402_FACILITATOR_URL?.trim() || 'https://facilitator.payai.network',
    claimKey: parseClaimKey(readFileSync(need(env, 'CHARTER_CLAIM_KEY_FILE'), 'utf8')),
    channelDir: join(need(env, 'CHARTER_DATA_DIR'), 'x402-channels'),
    // Never verify a voucher against mirrored state alone: the facilitator's answer is what tells the
    // door a payer asked to withdraw, and the door pays the host before it claims. 0 forces that sync
    // on every voucher (seller.ts says what the field does).
    onchainStateTtlMs: 0,
    ...cdpExact(env),
  };
}

/** CDP as the exact facilitator, when CHARTER_CDP_KEY_FILE names a key: what lists the door in CDP's Bazaar. */
function cdpExact(env: NodeJS.ProcessEnv): Pick<X402Config, 'exactFacilitator'> {
  const file = env.CHARTER_CDP_KEY_FILE?.trim();
  if (!file) return {};
  const key = parseCdpKey(readFileSync(file, 'utf8'));
  return { exactFacilitator: createFacilitatorConfig(key.id, key.secret) };
}

export function claimManager(cfg: X402Config, schemes: Schemes): BatchSettlementChannelManager {
  return new BatchSettlementChannelManager({ scheme: schemes.batch, facilitator: schemes.facilitator, receiver: cfg.payTo as `0x${string}`, token: BASE_USDC, network: cfg.network });
}

/** BASE_RPC_URL, default the public Base endpoint. */
export const baseRpcUrl = (env: NodeJS.ProcessEnv): string => env.BASE_RPC_URL?.trim() || 'https://mainnet.base.org';

/** Base reads for the door's host channels. */
function baseReader(env: NodeJS.ProcessEnv): ReadContract {
  const client = createPublicClient({ chain: base, transport: http(baseRpcUrl(env)) });
  return (args) => client.readContract(args as Parameters<typeof client.readContract>[0]);
}

/**
 * fetch for every call to a host, free or paid: safeFetch, with room for an output part. Its time limit is the
 * longest a call may run (a tick carrying a deposit); httpHostApi holds every other call to HOST_TIMEOUT_MS.
 */
export const hostFetch: typeof fetch = (input, init) => safeFetch(input as string | URL | Request, { ...init, maxBytes: HOST_MAX_BYTES, timeoutMs: DEPOSIT_TICK_TIMEOUT_MS });

/**
 * An operator's resolve written while the door was down closes its intent before open intents are held.
 * A referral file problem must not keep the door from serving renters: it is logged, and holding still runs.
 */
export function applyOpsLogged(d: Pick<PayoutDeps, 'store' | 'log' | 'opsFile' | 'now'>): void {
  try {
    applyReferralOps(d);
  } catch (e) {
    console.error(`charter-door referral ops not applied: ${errorReason(e)}`);
  }
}

/** `make`'s answer, made at the first call and kept. */
function once<T>(make: () => T): () => T {
  let made: { it: T } | undefined;
  return () => (made ??= { it: make() }).it;
}

/**
 * Everything of the door that pays, from its settings. `fetch` carries the paid calls to hosts (`hostFetch` when unset). `oneCap`: all
 * deposits together stay inside the two caps together, whatever the facts say of which host is proven. Nothing is sent and no timer of the door's own payments starts here. No other
 * `PayoutLog` of this folder may be in use from here on: `payoutLog` is the one that is written to.
 */
export function payingSide(o: { env: NodeJS.ProcessEnv; dataDir: string; key: Hex; facts: DoorFacts; events: KeyEvents; now: () => number; fetch?: typeof fetch; oneCap?: boolean }): PayingSide {
  const { env, dataDir, key, facts, events, now } = o;
  const funding = doorFunding(env);
  const referralCfg = referralConfig(env);
  const capital = new CapitalBook(join(dataDir, CAPITAL_FILE));
  // What the caps count: deposits not withdrawn and not yet charged by the host (R10). `payer` is built below; this runs later.
  const locked = capitalAtRisk(capital, (hostId) => payer.chargedNow(hostId));
  const largeHosts = new Set(funding.largeHosts);
  const byStanding = capitalAllocator({
    largeHosts,
    registry: { get: facts.host, all: facts.hosts }, locked, probeDeposit: funding.probeDeposit, hostDeposit: funding.hostDeposit, probeCap: funding.probeCap, hostCap: funding.hostCap,
  });
  const fitsAll = (give: bigint): boolean => !o.oneCap || capital.hostIds().reduce((sum, id) => sum + locked(id), give) <= funding.probeCap + funding.hostCap;
  const ruling = (hostId: string): DepositRuling | undefined => {
    const r = byStanding.ruling!(hostId);
    // With no ruling there is no deposit.
    return r && 'give' in r.answer && !fitsAll(r.answer.give) ? undefined : r;
  };
  const depositFor: DepositFor = Object.assign((hostId: string): bigint | 'over_cap' => {
    const give = byStanding(hostId);
    return give !== 'over_cap' && fitsAll(give) ? give : 'over_cap';
  }, { ruling });
  // charter-core is asked what the door may sign: in shadow its answer is only written down, on, nothing is signed without its yes (docs/ops.md).
  const mode = coreMode(env.CHARTER_CORE);
  // And, by CHARTER_CORE_RANGES, whether a tick keeps one price across attempts: the same program, asked kind 2.
  const rangesMode = modeOf(RANGES, env);
  // By CHARTER_CORE_DEPOSIT, how much the door deposits into a host's channel: kind 3.
  const depositMode = modeOf(DEPOSIT, env);
  // By CHARTER_CORE_TIMEOUT, whether a deposit lost to a timeout is the door's own wait, inside the day's cap: kind 4.
  const timeoutMode = modeOf(TIMEOUT, env);
  // By CHARTER_CORE_REFERRAL, what one referral payout may send: kind 8.
  const referralMode = modeOf(REFERRAL, env);
  // By CHARTER_CORE_SWEEP, the daily sweep to the operator's address: kind 9.
  const sweepMode = modeOf(SWEEP, env);
  // By CHARTER_CORE_CAPITAL, the two totals that a deposit is weighed by: kind 11.
  const capitalMode = modeOf(CAPITAL, env);
  // By CHARTER_CORE_FLOOR, the paid time a payer is shown: kind 13.
  const floorMode = modeOf(FLOOR, env);
  const modes = [mode, rangesMode, depositMode, timeoutMode, referralMode, sweepMode, capitalMode, floorMode];
  const coreState = join(dataDir, CORE_STATE_FILE);
  // The ops check watches this file, so it is there only while charter-core is in charge.
  if (!modes.includes('on')) rmSync(coreState, { force: true });
  const core = modes.every((m) => m === 'off') ? undefined
    : new CoreShadow({ file: join(dataDir, CORE_SHADOW_FILE), inCharge: mode === 'on', tick: mode, ranges: rangesMode, deposit: depositMode, timeout: timeoutMode, referral: referralMode, sweep: sweepMode, capital: capitalMode, floor: floorMode, stateFile: coreState, differsFile: join(dataDir, CORE_DIFFERS_FILE) });
  const payer = doorPayer({
    key,
    ...(core && mode !== 'off' ? { core } : {}),
    ...(core?.ranges ? { ranges: core.ranges } : {}),
    ...(core?.deposits ? { deposits: core.deposits } : {}),
    ...(core?.risks ? { risks: core.risks } : {}),
    channelDir: env.CHARTER_HOST_CHANNEL_DIR?.trim() || join(dataDir, 'host-channels'),
    depositFor,
    atRisk: locked,
    fetch: o.fetch ?? hostFetch,
    onDeposit: (hostId, channelId, amount) => {
      capital.deposited(hostId, amount);
      events.depositSigned({ hostId, channelId, amount });
      console.log(`charter-door: deposit ${amount} micro-USDC signed into channel ${channelId} of host ${hostId}`);
    },
    onDepositLapsed: (hostId, channelId, amount) => {
      capital.withdrawn(hostId, amount);
      events.depositLapsed({ hostId, channelId, amount });
      console.log(`charter-door: deposit ${amount} micro-USDC into channel ${channelId} of host ${hostId} lapsed unlanded; released`);
    },
    onClaimed: (hostId, channelId, amount, upTo) => {
      events.claimedUnbooked({ hostId, channelId, amount, upTo });
      console.error(`charter-door: channel ${channelId} of host ${hostId}: ${amount} micro-USDC booked, as the chain has it`);
    },
    readContract: baseReader(env),
    now,
  });
  const till = once(() => {
    const config = x402Config(env, payer.address);
    const schemes = buildSchemes(config);
    const claims = claimManager(config, schemes);
    return { config, schemes, claims };
  });
  const reaper: ReaperDeps = {
    registry: { all: facts.hosts }, payer, chain: baseChannelChain(baseRpcUrl(env), key), lastLeaseAt: facts.lastLeaseAt, ticking: facts.ticking,
    // Releasing what is at risk leaves the book equal to what the host charged: nothing counted once channels are empty.
    capital: { locked, deposited: (hostId) => capital.locked(hostId), withdrawn: (hostId, amount) => capital.withdrawn(hostId, amount) },
    cameBack: new Map(), now, log: (m) => console.log(`charter-door: ${m}`),
  };
  // The store, as the payout code knows it: read from the facts, written through the events.
  const referralStore: PayoutDeps['store'] = {
    all: facts.referrers,
    get: (address) => facts.referrers().find((r) => r.address === address.toLowerCase()),
    markPaid: (address, amount, payoutId) => events.paid({ address, amount, payoutId }),
    hold: (address, reason) => events.held({ address, reason }),
    release: (address) => events.released({ address, reason: 'operator' }),
    setHome: (homeId, address) => events.homeBound({ homeId, ...(address === undefined ? {} : { address }) }),
  };
  const payoutLog = new PayoutLog(join(dataDir, PAYOUTS_FILE));
  const referralOps = { store: referralStore, log: payoutLog, opsFile: join(dataDir, REFERRAL_OPS_FILE), now };
  const referralAlert = async (m: string) => console.error(`charter-door ${m}`);
  const wallet = baseUsdcWallet(baseRpcUrl(env), key);
  // The payout run awaits its sends (minutes, with the receipt wait): the ops timer skips while it is in flight,
  // so an operator's resolve never closes an intent a send is still deciding.
  const payouts = guardedPayouts(
    () =>
      payoutOnce({
        ...referralOps,
        cfg: referralCfg,
        // The wallet's free USDC: host channel deposits are already out of it.
        balance: wallet.balance,
        send: baseReferralSend(baseRpcUrl(env), key),
        info: (m) => console.log(`charter-door: ${m}`),
        alert: referralAlert,
        ...(core?.referrals ? { core: core.referrals } : {}),
      }),
    () => applyOpsLogged(referralOps),
  );
  // Daily: everything the wallet holds above CHARTER_SWEEP_KEEP goes to CHARTER_SWEEP_TO. A failure is logged
  // at error level with a stable prefix the ops check greps for.
  const sweeping = once((): SweepDeps => {
    const sweepTo = need(env, 'CHARTER_SWEEP_TO');
    if (!isAddress(sweepTo)) throw new Error('CHARTER_SWEEP_TO must be a valid 0x address (a mixed-case one must match its checksum)');
    const sweepKeep = parseSweepKeep(env.CHARTER_SWEEP_KEEP);
    // Referral payouts run just before each sweep, and the sweep leaves what referrers are owed in the wallet.
    return {
      ...wallet,
      keep: sweepKeep,
      to: sweepTo as `0x${string}`,
      log: (m) => console.log(`charter-door: ${m}`),
      alert: async (m) => console.error(`charter-door ${m}`),
      reserve: () => facts.referrers().reduce((t, r) => t + r.earned - r.paid, 0n),
      ...(referralCfg.bps > 0 ? { before: payouts.run } : {}),
      ...(core?.sweeps ? { core: core.sweeps } : {}),
    };
  });

  // One round of each at a time, the timer's and those that were asked for together.
  const reap = guardedPass((only?: ReadonlySet<string>) => reapChannels(only ? { ...reaper, only } : reaper));
  // Payouts and the sweep send from the same wallet, each by the balance it has read, so one waits for the other.
  let walletTurn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const mine = walletTurn.then(run);
    walletTurn = mine.catch(() => undefined);
    return mine;
  };
  let isSweeping = false;
  const sweep = async (): Promise<`0x${string}` | null> => {
    if (isSweeping) return null;
    isSweeping = true;
    try {
      return await inTurn(() => sweepOnce(sweeping()));
    } finally {
      isSweeping = false;
    }
  };

  let stopReaper = (): void => {};
  let stopSweep = (): void => {};
  let opsTimer: NodeJS.Timeout | undefined;
  // An operator's bind, release or resolve takes effect within a minute, not at the next daily run, and never
  // while a payout run is in flight (the run applies them itself at its start; the first tick after it, the rest).
  const everyMinute = (): void => {
    opsTimer = setInterval(() => void payouts.tick(), 60_000);
    opsTimer.unref();
  };
  const end = (): void => {
    stopReaper();
    void till().claims.stop();
  };
  const endAfterPayouts = async (): Promise<void> => {
    console.log('charter-door: referral payout run in flight; waiting up to 130 s before stopping');
    const settled = await waitWhile(payouts.busy, 130_000, (ms) => new Promise((r) => setTimeout(r, ms)));
    if (!settled) console.error('charter-door referral payout run still in flight after 130 s; stopping anyway (an open intent is held at the next start)');
    end();
  };
  return {
    payer,
    queue: new HostQueue(),
    capital,
    locked,
    depositFor,
    core,
    payoutLog,
    get x402() {
      return till().config;
    },
    get schemes() {
      return till().schemes;
    },
    get claims() {
      return till().claims;
    },
    reap,
    payouts: guardedPass(() => inTurn(payouts.run)),
    sweep,
    startReaper() {
      stopReaper = startChannelReaper(reaper, () => reap());
    },
    startSweep() {
      stopSweep = startSweep(sweeping(), undefined, sweep);
      everyMinute();
    },
    startOps() {
      payouts.tick();
      everyMinute();
    },
    stop() {
      stopSweep();
      clearInterval(opsTimer);
      // A deploy restart must not kill a payout send mid-flight: wait for the run (its receipt wait is 120 s).
      if (payouts.busy()) return endAfterPayouts();
      end();
      return undefined;
    },
  };
}
