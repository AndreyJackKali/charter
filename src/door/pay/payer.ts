// The door as a payer of hosts: its channels with them, the records of those channels, and the one place where a voucher or a deposit is signed.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { ChannelConfig, ClientEvmSigner } from '@x402/evm';
import { BatchSettlementEvmScheme, computeChannelId, readChannelBalanceAndTotalClaimed } from '@x402/evm/batch-settlement/client';
import { FileClientChannelStorage } from '@x402/evm/batch-settlement/client/file-storage';
import { wrapFetchWithPayment, x402Client, type PaymentRequirements } from '@x402/fetch';
import type { LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SendTimeoutError } from '../../errors.js';
import type { Micro, Offer } from '../../types.js';
import { BASE_USDC } from '../../x402/seller.js';
import type { DoorChannel } from '../channel-chain.js';
import type { CoreShadow, DepositCore, RangesCore, RiskCore } from '../core-shadow.js';
import type { RiskQuestion } from '../risk-rule.js';
import { depositAnswerText, depositFields, type DepositAnswer, type DepositQuestion } from '../deposit-rule.js';
import { rangeAnswerText, type RangeQuestion } from '../tick-range-rule.js';
import { TickRanges, type RangeCheck, type TickId, type TickVoucher } from '../tick-ranges.js';
import { tickVoucher, type TickAnswer } from '../tick-voucher.js';

/** The only network the door pays hosts on. */
export const DOOR_NETWORK = 'eip155:8453' as const;
/** The longest channel `withdrawDelay` the door accepts from a host: its deposit is never locked past a day. */
export const MAX_WITHDRAW_DELAY_SECONDS = 86_400;
/**
 * The longest `maxTimeoutSeconds` the door accepts from a host (the door's own seller's MAX_TIMEOUT_SECONDS). It
 * sets a deposit's validBefore, so a host cannot hold a deposit pending, and its lapse, for hours.
 */
export const DOOR_MAX_TIMEOUT_SECONDS = 300;
/** A pending deposit is checked against the chain at most this often per host. */
export const PENDING_CHECK_MS = 15_000;

const HOST_ID = /^[0-9a-f]{64}$/;

/** Kind 3's question for one host, and the door's own answer to it (src/door/deposit-rule.ts). */
export interface DepositRuling {
  question: DepositQuestion;
  answer: DepositAnswer;
  /** Kind 11's question about the two totals in `question` (src/door/risk-rule.ts). */
  risk?: RiskQuestion;
}

/**
 * How much the door may deposit into this host's channel now, in micro-USDC, or `'over_cap'`: none. `ruling`, when there
 * is one (capitalAllocator), gives the question behind that number, for charter-core's kind 3; undefined for a host that
 * gets nothing without a question (unknown or dropped).
 */
export type DepositFor = ((hostId: string) => bigint | 'over_cap') & { ruling?: (hostId: string) => DepositRuling | undefined };

/** The door's capital cap leaves nothing, or less than the channel needs, to deposit into this host's channel. Nothing was signed. */
export class CapitalCapError extends Error {
  constructor(readonly hostId: string) {
    super(`no capital for host ${hostId}`);
    this.name = 'CapitalCapError';
  }
}

/** A host's 402 asked for something other than the one payment the door makes it. Nothing was signed. */
export class UnexpectedPaymentError extends Error {
  constructor() {
    super('unexpected_payment');
    this.name = 'UnexpectedPaymentError';
  }
}

/**
 * The host answered a voucher of this call by asking for payment again, and the door would not pay twice: the host
 * may still claim the voucher it was sent, so the tick is booked at its whole price and is the host's failure.
 */
export class VoucherKeptError extends UnexpectedPaymentError {
  constructor() {
    super();
    this.name = 'VoucherKeptError';
  }
}

/**
 * A tick that carried a deposit got no answer in time. It may have been paid, like any SendTimeoutError, but the
 * wait was the deposit landing on chain: the door does not count it against the host.
 */
export class DepositTimeoutError extends SendTimeoutError {
  constructor() {
    super();
    this.name = 'DepositTimeoutError';
  }
}

/**
 * A deposit the door signed for this host is not yet in its channel record (no settle confirmed it). Signing
 * another would deposit twice; nothing was sent. Cleared when the record shows it, or by `clearPendingDeposit`.
 */
export class DepositPendingError extends Error {
  constructor(readonly hostId: string) {
    super(`a deposit for host ${hostId} is unconfirmed`);
    this.name = 'DepositPendingError';
  }
}

/** This tick was already signed for and its price is used up, by a voucher the host was charged for or claimed. Nothing more was signed. */
export class TickAlreadyPaidError extends Error {
  constructor() {
    super('already_paid');
    this.name = 'TickAlreadyPaidError';
  }
}

/**
 * The door could not check a voucher, so it signed none: `charter-core` in charge gave no answer, or another number, or
 * a record could not be read or written. The door's own fault: nothing was paid, and the tick may be tried again.
 */
export class NotCheckedError extends Error {
  constructor() {
    super('voucher not checked');
    this.name = 'NotCheckedError';
  }
}

/**
 * A check of the door's gave no yes after a voucher of this call had gone out: the host has that voucher and may claim it, so
 * the tick is booked in full and the host answers for it, as for any payment it was sent and did not honour.
 */
export class SentUncheckedError extends UnexpectedPaymentError {}

/** What `paidFetch` tells its caller while a call runs, and which tick the call is for. */
export interface TickCall {
  /** Which tick a call pays. Unset: every call is a tick of its own. */
  tick?: () => TickId;
  /** `charter-core` in charge is being waited for on this tick (true), or no longer (false); `yes`: it allowed what was asked. */
  onChecking?: (tick: TickId, checking: boolean, yes?: boolean) => void;
  /** A voucher for this tick is leaving the door: from here on no wait of the door's own makes the call cost nothing. */
  onSent?: (tick: TickId) => void;
}

export interface DoorPayer {
  address: `0x${string}`;
  /** Signs door requests (`signDoorRequest`) and, as the channel's payer, deposits and vouchers. */
  account: LocalAccount;
  /**
   * fetch that pays one host's 402 for one tick at most `tickPrice`, from that host's channel, and nothing else.
   * `onDeposit` is called when a payment it signs carries a deposit.
   */
  paidFetch(offer: Offer, tickPrice: Micro, onDeposit?: () => void, onUnanswered?: () => void, call?: TickCall): typeof fetch;
  /** What the door's channel records say this host has charged so far, summed over its channels. */
  charged(hostId: string): Promise<bigint>;
  /** `charged`, read synchronously: for the capital allocator, which answers at once. */
  chargedNow(hostId: string): bigint;
  /** Forget an unconfirmed deposit for this host (after the door resyncs its channel from chain). */
  clearPendingDeposit(hostId: string): void;
  /**
   * With a chain reader: brings every channel record of every host up to the chain (balance, claimed, and a
   * charged amount at least what was claimed) and clears the pending deposits the chain shows. The door runs
   * it at boot, so a deposit or a settle whose answer was lost before a restart is not paid twice.
   */
  resyncAll(): Promise<void>;
  /** The door's channels to this host whose config it kept (every channel a payment of this door opened). */
  channels(hostId: string): Promise<DoorChannel[]>;
  /** Every channel id that a file of this host names, also one with no config. Throws when a folder of channels or the tick book does not read; a pinned config or marks of withdrawals that do not read name none. */
  knownChannels?(hostId: string): Promise<string[]>;
  /** The channel the host's pinned config names: set by the door's first deposit to it, undefined before. */
  pinnedChannel(hostId: string): Promise<string | undefined>;
  /** Channels of this host the door asked to withdraw: `paidFetch` refuses them (CapitalCapError) until cleared. */
  withdrawing(hostId: string): Promise<string[]>;
  /** The reaper asked to withdraw this channel. Kept on disk. */
  markWithdrawing(hostId: string, channelId: string): Promise<void>;
  /** The withdrawal is finalized and the record resynced: the channel may be paid through again. */
  clearWithdrawing(hostId: string, channelId: string): Promise<void>;
  /** Brings one channel record up to the chain, as resyncAll does. Nothing without a chain reader. */
  resync(hostId: string, channelId: string): Promise<void>;
  /** Whether a deposit that was signed for this host may still land, or may have landed without the chain showing it yet. It looks at the chain, as before a payment. */
  depositMayLand?(hostId: string): Promise<boolean>;
  /** With `onClaimed`: `charged`, less what looks at the chain have moved since the start: that is booked by itself, and is no part of what a tick costs. */
  chargedByTicks?(hostId: string): Promise<bigint>;
  /** With `onClaimed`: how much of this tick is booked. `ahead`: how much of that the records do not have as charged yet. */
  bookedOf?(hostId: string, tick: TickId): { all: bigint; ahead: bigint };
  /**
   * With `onClaimed`: this tick cost `cost` more. `full`: all that was signed for it is booked with that. From here on this process counts
   * it as booked; what it returns writes that down, and is called once the cost is in the books of the caller.
   */
  noteBooked?(hostId: string, tick: TickId, how: { cost: bigint; full: boolean }): () => void;
  /**
   * With `onClaimed`: this tick has ended, and `all` was booked for it then. Written down at once; the same again changes nothing. Throws when
   * the host's records do not read: from then on this process neither pays that host nor moves its records, so the next start finds them as they are.
   */
  noteEnded?(hostId: string, tick: TickId, all: bigint): void;
}

/** Reads a channel's `[balance, totalClaimed]` on chain (x402BatchSettlement `channels(channelId)`). */
export type ReadContract = NonNullable<ClientEvmSigner['readContract']>;

interface PendingDeposit {
  channelId: string;
  /** The record's balance when the deposit was signed, plus the deposit: what a record that reflects it shows. */
  balanceAfter: bigint;
  /** The deposit's amount. */
  amount: bigint;
  /** The deposit authorization's validBefore (epoch seconds): past it, a deposit not on chain never lands. */
  validBefore?: number;
  /** Epoch ms the chain was last read for it. */
  checkedAt?: number;
}

const sameAddress = (a: unknown, b: string): boolean => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * One tick, as the door pays it: batch-settlement on Base in USDC to the offer's payTo, for at most the
 * snapshotted price (and above zero: a host's price cut reaches open leases, a rise never does), with a
 * maxTimeoutSeconds of at most DOOR_MAX_TIMEOUT_SECONDS.
 */
function isTheTick(r: PaymentRequirements, payTo: string, tickPrice: Micro): boolean {
  const extra = (r.extra ?? {}) as Record<string, unknown>;
  const delay = extra.withdrawDelay;
  const method = extra.assetTransferMethod;
  const amount = typeof r.amount === 'string' && /^\d+$/.test(r.amount) ? BigInt(r.amount) : 0n;
  return (
    r.scheme === 'batch-settlement' &&
    r.network === DOOR_NETWORK &&
    sameAddress(r.asset, BASE_USDC) &&
    sameAddress(r.payTo, payTo) &&
    amount > 0n && amount <= tickPrice &&
    // Absent, the client uses the library's floor; present, a host may not lock the door's deposit past a day.
    (delay === undefined || (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0 && delay <= MAX_WITHDRAW_DELAY_SECONDS)) &&
    // The door deposits by EIP-3009 only, as it is paid: no Permit2 approvals.
    (method === undefined || method === 'eip3009') &&
    Number.isSafeInteger(r.maxTimeoutSeconds) && r.maxTimeoutSeconds > 0 && r.maxTimeoutSeconds <= DOOR_MAX_TIMEOUT_SECONDS
  );
}

/** The door's x402 payment policy for one host's tick: keeps only the requirements `isTheTick` allows. */
export function paysOnly(offer: { payTo: string }, tickPrice: Micro): (version: number, reqs: PaymentRequirements[]) => PaymentRequirements[] {
  return (_version, reqs) => reqs.filter((r) => isTheTick(r, offer.payTo, tickPrice));
}

/** Whether a request already carries an x402 payment (the client's paid resend). */
function carriesPayment(input: RequestInfo | URL, init?: RequestInit): boolean {
  const h = input instanceof Request ? input.headers : new Headers(init?.headers);
  return h.has('payment-signature') || h.has('x-payment');
}

/**
 * What a 402 offers, or undefined when it has no readable PAYMENT-REQUIRED header: that one is left to the
 * client, which refuses it without signing.
 */
function acceptsOf(res: Response): PaymentRequirements[] | undefined {
  const h = res.headers.get('payment-required');
  if (!h) return undefined;
  let accepts: unknown;
  try {
    accepts = (decodePaymentRequiredHeader(h) as { accepts?: unknown }).accepts;
  } catch {
    return undefined;
  }
  return Array.isArray(accepts) ? accepts.filter((r): r is PaymentRequirements => typeof r === 'object' && r !== null) : [];
}

/** The host ids the door holds channel records for (one dir each under `channelDir`). */
async function hostDirs(channelDir: string): Promise<string[]> {
  try {
    return (await readdir(channelDir)).filter((d) => HOST_ID.test(d));
  } catch {
    return [];
  }
}

/** Where the door keeps one host's channel records. */
function hostChannelDir(channelDir: string, hostId: string): string {
  if (!HOST_ID.test(hostId)) throw new Error('hostId must be 64 lowercase hex');
  return join(channelDir, hostId);
}

/** The channel ids the door holds records for under this host's dir (FileClientChannelStorage keeps `client/<channelId>.json`). */
async function channelKeys(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, 'client'))).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length));
  } catch {
    return [];
  }
}

/** All channel ids known for this host: client records plus saved configs (covers a lost first deposit before a restart). */
async function resyncKeys(dir: string): Promise<string[]> {
  const keys = new Set(await channelKeys(dir));
  try {
    for (const f of await readdir(configDir(dir))) {
      if (/^0x[0-9a-f]{64}\.json$/.test(f)) keys.add(f.slice(0, -'.json'.length));
    }
  } catch {
    // No config dir yet.
  }
  return [...keys];
}

/** How much of `parts` lies above `from` and up to `to`. */
const within = (parts: ReadonlyArray<readonly [from: bigint, to: bigint]>, from: bigint, to: bigint): bigint => parts.reduce((sum, [a, b]) => {
  const [low, high] = [a > from ? a : from, b < to ? b : to];
  return high > low ? sum + high - low : sum;
}, 0n);

const amountOf = (v: string | undefined): bigint => (v !== undefined && /^\d+$/.test(v) ? BigInt(v) : 0n);

/** The salt of the door's channel to a host: its hostId, so two hosts sharing a payTo never share a channel. */
export const channelSalt = (hostId: string): `0x${string}` => `0x${hostId}`;

/** Where the door keeps each channel's config (`config/<channelId>.json` in the host's dir): what a withdrawal names on chain. */
const configDir = (dir: string): string => join(dir, 'config');

/**
 * The channel config the door pinned for a host at its first deposit (`pin.json` in the host's dir). A 402 naming
 * another config is refused while the door has capital at risk with that host, so a host cannot make the door
 * open a new channel, and lock a new deposit, on every tick.
 */
interface Pin {
  channelId: string;
  receiver: string;
  receiverAuthorizer: string;
  withdrawDelay: number;
  /** The last deposit's validBefore (epoch seconds). */
  validBefore?: number;
}

/** This long after a deposit's validBefore, every reader of the chain shows what became of it. */
const LANDED_GRACE_MS = 60_000;

const pinFile = (dir: string): string => join(dir, 'pin.json');

function readPin(dir: string): Pin | undefined {
  try {
    return JSON.parse(readFileSync(pinFile(dir), 'utf8')) as Pin;
  } catch {
    return undefined;
  }
}

/** The channels the reaper asked to withdraw (`withdrawing.json` in the host's dir): never paid through until it clears them. */
const withdrawingFile = (dir: string): string => join(dir, 'withdrawing.json');

function readWithdrawing(dir: string): string[] {
  try {
    const ids = JSON.parse(readFileSync(withdrawingFile(dir), 'utf8')) as unknown;
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function writeWithdrawing(dir: string, ids: string[]): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(`${withdrawingFile(dir)}.tmp`, JSON.stringify(ids), { mode: 0o600 });
  await rename(`${withdrawingFile(dir)}.tmp`, withdrawingFile(dir));
}

async function writePin(dir: string, pin: Pin): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(`${pinFile(dir)}.tmp`, JSON.stringify(pin), { mode: 0o600 });
  await rename(`${pinFile(dir)}.tmp`, pinFile(dir));
}

/**
 * Per channel, the highest voucher the door sent and got no answer to (`unanswered.json` in the host's dir). Its
 * tick was booked as spent then, so the host may say later that it charged it (see `paidFetch`).
 */
const unansweredFile = (dir: string): string => join(dir, 'unanswered.json');

/** Which tick each part of a channel's signed total was signed for (`TickRanges`). */
const rangesFile = (dir: string): string => join(dir, 'ticks.json');

function readUnanswered(dir: string): Record<string, string> {
  try {
    const v = JSON.parse(readFileSync(unansweredFile(dir), 'utf8')) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Synchronous, so the host's next tick reads it whatever else is in flight. */
function noteUnanswered(dir: string, channelId: string, max: bigint): void {
  const all = readUnanswered(dir);
  if (amountOf(all[channelId]) >= max) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(`${unansweredFile(dir)}.tmp`, JSON.stringify({ ...all, [channelId]: max.toString() }), { mode: 0o600 });
  renameSync(`${unansweredFile(dir)}.tmp`, unansweredFile(dir));
}

/** The booked totals of one host (`booked.json` in its dir). */
interface Booked {
  /** Per channel, the total up to which what the chain shows as claimed is booked. */
  channels: Map<string, bigint>;
  /** Per lease, what is booked for its last tick. */
  ticks: Map<string, { index: number; amount: bigint }>;
  /** Per channel, the voucher of a tick that is under way: it may be with the host, and there is no answer yet. */
  sent: Map<string, bigint>;
}

const bookedFile = (dir: string): string => join(dir, 'booked.json');

/** The booked totals on disk; undefined when there are none yet. Throws when they do not read. */
function readBooked(dir: string): Booked | undefined {
  let raw: string;
  try {
    raw = readFileSync(bookedFile(dir), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  const v = JSON.parse(raw) as { channels: Record<string, string>; ticks: Record<string, { index: number; amount: string }>; sent?: Record<string, string> } | null;
  const micro = (n: unknown): bigint => {
    if (typeof n !== 'string' || !/^\d+$/.test(n)) throw new Error('not an amount');
    return BigInt(n);
  };
  if (typeof v?.channels !== 'object' || v.channels === null || typeof v.ticks !== 'object' || v.ticks === null) throw new Error('not the booked totals');
  return {
    channels: new Map(Object.entries(v.channels).map(([id, n]) => [id, micro(n)])),
    ticks: new Map(Object.entries(v.ticks).map(([lease, t]) => {
      if (!Number.isSafeInteger(t?.index)) throw new Error('not a tick');
      return [lease, { index: t.index, amount: micro(t.amount) }];
    })),
    sent: new Map(Object.entries(v.sent ?? {}).map(([id, n]) => [id, micro(n)])),
  };
}

function writeBooked(dir: string, b: Booked): void {
  const ticks = Object.fromEntries([...b.ticks].map(([lease, t]) => [lease, { index: t.index, amount: String(t.amount) }]));
  const totals = (all: Map<string, bigint>) => Object.fromEntries([...all].map(([id, n]) => [id, String(n)]));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(`${bookedFile(dir)}.tmp`, JSON.stringify({ channels: totals(b.channels), ticks, sent: totals(b.sent) }), { mode: 0o600 });
  renameSync(`${bookedFile(dir)}.tmp`, bookedFile(dir));
}

/** Raises a channel's booked total to `to`; never lowers it. */
function raise(b: Booked, channelId: string, to: bigint): void {
  if (to > (b.channels.get(channelId) ?? 0n)) b.channels.set(channelId, to);
}

/**
 * The booked totals to start with. Without a file, the channels' totals as they stand; with one that does not read, none: only what is known to be booked counts as
 * booked. A tick that was under way when the door ended is nobody's to answer for: its channel's total counts as booked. What that tick cost is not booked by this.
 */
function startBooked(dir: string): Booked {
  let kept: Booked | undefined;
  try {
    kept = readBooked(dir);
  } catch (e) {
    console.error(`charter-door: ${bookedFile(dir)} does not read (${e instanceof Error ? e.message : String(e)}): nothing counts as booked, and the file is kept as booked.json.damaged`);
    try {
      renameSync(bookedFile(dir), `${bookedFile(dir)}.damaged`);
    } catch {
      // It is written over below.
    }
    kept = { channels: new Map(), ticks: new Map(), sent: new Map() };
    writeBooked(dir, kept);
  }
  if (kept) {
    if (kept.sent.size === 0) return kept;
    const cut = [...kept.sent];
    for (const [id, max] of cut) raise(kept, id, max);
    kept.sent.clear();
    writeBooked(dir, kept);
    for (const [id, max] of cut) console.log(`charter-door: a payment on channel ${id}, up to ${max} micro-USDC, had no answer when the door ended; the channel is booked up to there`);
    return kept;
  }
  const fresh: Booked = { channels: new TickRanges(rangesFile(dir)).tops(), ticks: new Map(), sent: new Map() };
  writeBooked(dir, fresh);
  return fresh;
}

/** Keeps a channel's config the first time a payment carries it. */
async function keepConfig(dir: string, channelId: string, config: unknown): Promise<void> {
  if (!/^0x[0-9a-f]{64}$/.test(channelId) || typeof config !== 'object' || config === null) return;
  const file = join(configDir(dir), `${channelId}.json`);
  try {
    await readFile(file);
    return;
  } catch {
    // Not kept yet.
  }
  await mkdir(configDir(dir), { recursive: true, mode: 0o700 });
  await writeFile(`${file}.tmp`, JSON.stringify(config), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

/**
 * The door as an x402 payer of hosts: one Base key, one batch-settlement channel per host, its records on
 * disk under `channelDir/<hostId>` so a restarted door continues each channel's cumulative amount.
 */
export function doorPayer(o: {
  key: `0x${string}`;
  channelDir: string;
  depositFor: DepositFor;
  /** The door's capital at risk with this host (what the caps count): while above 0, the host's pinned channel config holds. */
  atRisk: (hostId: string) => bigint;
  fetch?: typeof fetch;
  /** Called once for each deposit the door signs, with its amount in micro-USDC. */
  onDeposit?: (hostId: string, channelId: string, amount: bigint) => void;
  /**
   * Called once for a signed deposit that can never land: its authorization lapsed and neither the record nor the
   * chain shows it. No money moved, so the door releases it from its capital. A deposit that landed never fires this.
   */
  onDepositLapsed?: (hostId: string, channelId: string, amount: bigint) => void;
  /**
   * Called when a channel's booked total follows the chain, with the difference and the total it has now. Once for each amount: the
   * total is kept in `booked.json`. Unset: not looked for.
   */
  onClaimed?: (hostId: string, channelId: string, amount: bigint, upTo: bigint) => void;
  /**
   * Base reads (viem `readContract` on BASE_RPC_URL). With it the batch client rebuilds a lost record and
   * resyncs one a host reports behind from chain and the door's own voucher signature, and a pending deposit
   * is cleared once the chain shows it (or once its authorization has lapsed without it). Without: records
   * only move by the hosts' answers.
   */
  readContract?: ReadContract;
  /** Epoch ms. */
  now?: () => number;
  /** CHARTER_CORE. `inCharge` false: is told each decision on a voucher, and never changes one. True: a voucher is signed only when it gives the same number. */
  core?: Pick<CoreShadow, 'ask' | 'signed'> & Partial<Pick<CoreShadow, 'inCharge' | 'decide' | 'held'>>;
  /**
   * CHARTER_CORE_RANGES. Unset or `inCharge` false: the door's book decides as it did before kind 2 existed, and in shadow
   * charter-core is told each decision, and each one where kind 2 would refuse what the book allows. True: the book decides
   * by kind 2 (`rangeVerdict`), and a voucher is written down as its tick's, and signed, only on its yes to the door's `take`.
   */
  ranges?: RangesCore;
  /**
   * CHARTER_CORE_DEPOSIT. Unset: a deposit is sized by `depositFor` alone, as before kind 3 existed. `inCharge` false: the
   * same, and charter-core is told each deposit decision. True: a deposit is signed only on its yes to the door's own `give`.
   */
  deposits?: DepositCore;
  /**
   * CHARTER_CORE_CAPITAL. Unset: the totals a deposit is weighed by are the door's own sums. `inCharge` false: the same, and
   * charter-core is told them. True: a deposit is signed only on its yes to both totals, before kind 3 is asked about them.
   */
  risks?: RiskCore;
}): DoorPayer {
  const account = privateKeyToAccount(o.key);
  const now = o.now ?? Date.now;
  const startedAt = now();
  /** Kind 3 or 11 in charge: a deposit takes its turn, and is signed only on charter-core's yes. */
  const depositsCharged = o.deposits?.inCharge === true || o.risks?.inCharge === true;
  const signer: ClientEvmSigner = {
    address: account.address,
    signTypedData: (m) => account.signTypedData(m as unknown as Parameters<typeof account.signTypedData>[0]),
    ...(o.readContract ? { readContract: o.readContract } : {}),
  };
  const base = o.fetch ?? fetch;
  const storageOf = (hostId: string) => new FileClientChannelStorage({ directory: hostChannelDir(o.channelDir, hostId) });
  const pending = new Map<string, PendingDeposit>();
  /**
   * Kind 3 in charge (CHARTER_CORE_DEPOSIT=on): deposits are sized, checked and booked one at a time, door-wide, so no two
   * see the same capital while charter-core is waited for. The tail of the line of deposits holding or awaiting a turn.
   */
  let depositTurn: Promise<void> = Promise.resolve();
  /** With `onClaimed`, by host: how far resyncs moved the charged totals, and how many of them are storing a record now. */
  const apart = new Map<string, bigint>();
  const storing = new Map<string, Set<Promise<void>>>();
  /**
   * With `onClaimed`, by host: the booked totals. `now` has every tick that ended; `kept`, which is on the disk, only those whose cost the
   * caller has in its books. So a cost that did not get there before a stop is asked for again. The other way round, a stop
   * between the caller's books and this file, one amount may be booked twice.
   */
  const bookedTotals = new Map<string, { now: Booked; kept: Booked }>();
  /** Hosts of which a tick that ended could not be noted (`noteEnded`): what is booked for them is not known. */
  const unsure = new Set<string>();
  const mustBeSure = (hostId: string): void => {
    if (unsure.has(hostId)) throw new Error('what is booked for this host is not known until the next start');
  };
  const bookedFor = (hostId: string): { now: Booked; kept: Booked } => {
    const had = bookedTotals.get(hostId);
    if (had) return had;
    const kept = startBooked(hostChannelDir(o.channelDir, hostId));
    const both = { now: { channels: new Map(kept.channels), ticks: new Map(kept.ticks), sent: new Map() }, kept };
    bookedTotals.set(hostId, both);
    return both;
  };
  /** Makes a change to the totals on the disk. One that cannot be written stays in memory and goes with the next: what it is about is booked. */
  const keepBooked = (hostId: string, change: (b: Booked) => void): void => {
    const { kept } = bookedFor(hostId);
    change(kept);
    try {
      writeBooked(hostChannelDir(o.channelDir, hostId), kept);
    } catch (e) {
      console.error(`charter-door: the booked totals of host ${hostId} are not written: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const bookedAmount = (b: Booked, tick: TickId): bigint => {
    const t = b.ticks.get(tick.lease);
    return t?.index === tick.index ? t.amount : 0n;
  };
  /** Channels with a voucher of a call that has not ended: what moves there meanwhile is that call's to book. */
  const inCall = new Map<string, number>();
  /** By channel, the call whose voucher is marked as sent on the disk (`Booked.sent`). */
  const markOf = new Map<string, object>();
  /** Marks a voucher as sent, before it is signed. Throws when that cannot be written: sign nothing then. */
  const markSent = (hostId: string, channelId: string, max: bigint, call: object): void => {
    const { kept } = bookedFor(hostId);
    const sent = new Map(kept.sent).set(channelId, max);
    writeBooked(hostChannelDir(o.channelDir, hostId), { ...kept, sent });
    kept.sent = sent;
    markOf.set(channelId, call);
  };
  /** The call has ended, whichever way: what it marked is taken off, unless a later call marked the channel since. */
  const unmarkSent = (hostId: string, call: object): void => {
    const ids = [...markOf].filter(([, by]) => by === call).map(([id]) => id);
    if (ids.length === 0) return;
    for (const id of ids) markOf.delete(id);
    keepBooked(hostId, (b) => ids.forEach((id) => b.sent.delete(id)));
  };

  /** Brings a channel's booked total up to the chain, and tells `onClaimed` of the difference, once. `charged` is the record's. Returns how far the record moves by it, apart from any tick. */
  const bookClaimed = (hostId: string, channelId: string, charged: bigint, claimed: bigint): bigint => {
    if (!o.onClaimed || inCall.has(channelId)) return 0n;
    const dir = hostChannelDir(o.channelDir, hostId);
    const { now: booked } = bookedFor(hostId);
    let from = charged;
    for (const n of [booked.channels.get(channelId) ?? 0n, amountOf(readUnanswered(dir)[channelId])]) if (n > from) from = n;
    const ranges = new TickRanges(rangesFile(dir));
    // Never more than was signed.
    const top = ranges.tops().get(channelId) ?? 0n;
    const upTo = claimed < top ? claimed : top;
    if (upTo > from) {
      o.onClaimed(hostId, channelId, upTo - from, upTo);
      const parts = ranges.signedOn(channelId);
      const change = (b: Booked): void => {
        raise(b, channelId, upTo);
        for (const [tick, ofTick] of parts) {
          const more = within(ofTick, from, upTo);
          if (more > 0n) b.ticks.set(tick.lease, { index: tick.index, amount: bookedAmount(b, tick) + more });
        }
      };
      change(booked);
      keepBooked(hostId, change);
    }
    return claimed > charged ? claimed - charged : 0n;
  };

  /**
   * One record brought up to the chain (made from it when there is none yet, as after a first deposit whose
   * answer was lost): its balance and claimed amount as the contract has them, its charged amount at least the
   * claimed one. A resync may move charged by several ticks at once: every voucher behind it is one the door signed.
   */
  const resyncChannel = async (hostId: string, channelId: string): Promise<void> => {
    mustBeSure(hostId);
    const storage = storageOf(hostId);
    const [balance, claimed] = await readChannelBalanceAndTotalClaimed(signer, channelId as `0x${string}`);
    // Read after the chain, so that nothing charged meanwhile is taken back, or taken for unbooked.
    const rec = (await storage.get(channelId)) ?? {};
    const charged = amountOf(rec.chargedCumulativeAmount);
    const moved = bookClaimed(hostId, channelId.toLowerCase(), charged, claimed);
    const stored = storage.set(channelId, {
      ...rec,
      balance: balance.toString(),
      totalClaimed: claimed.toString(),
      chargedCumulativeAmount: (claimed > charged ? claimed : charged).toString(),
    }).then(() => void apart.set(hostId, (apart.get(hostId) ?? 0n) + moved));
    const all = storing.get(hostId) ?? new Set();
    storing.set(hostId, all.add(stored));
    await stored.finally(() => all.delete(stored));
  };

  /**
   * Whether a deposit signed for this host is still unconfirmed. A record that shows it clears it; with a chain
   * reader, so does the chain (read at most every PENDING_CHECK_MS), or the lapse of its authorization.
   */
  const depositPending = async (hostId: string): Promise<boolean> => {
    const p = pending.get(hostId);
    if (!p) return false;
    const shows = async () => amountOf((await storageOf(hostId).get(p.channelId))?.balance) >= p.balanceAfter;
    if (await shows()) {
      pending.delete(hostId);
      return false;
    }
    if (!o.readContract || (p.checkedAt !== undefined && now() - p.checkedAt < PENDING_CHECK_MS)) return true;
    p.checkedAt = now();
    try {
      await resyncChannel(hostId, p.channelId);
    } catch {
      return true;
    }
    if (await shows()) {
      pending.delete(hostId);
      return false;
    }
    // Read after the chain: a deposit past its validBefore that the chain does not show can never land.
    if (p.validBefore !== undefined && now() / 1000 > p.validBefore) {
      pending.delete(hostId);
      o.onDepositLapsed?.(hostId, p.channelId, p.amount);
      return false;
    }
    return true;
  };

  /** What each of the host's records has as charged, read synchronously. */
  const chargedByChannel = (hostId: string): Array<[channelId: string, charged: bigint]> => {
    const dir = join(hostChannelDir(o.channelDir, hostId), 'client');
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    return files.flatMap((f): Array<[string, bigint]> => {
      try {
        return [[f.slice(0, -'.json'.length).toLowerCase(), amountOf((JSON.parse(readFileSync(join(dir, f), 'utf8')) as { chargedCumulativeAmount?: string }).chargedCumulativeAmount)]];
      } catch {
        // A record mid-write or unreadable counts nothing: the async reads see it next time.
        return [];
      }
    });
  };

  const charged = async (hostId: string): Promise<bigint> => {
    const storage = storageOf(hostId);
    let sum = 0n;
    for (const key of await channelKeys(hostChannelDir(o.channelDir, hostId))) sum += amountOf((await storage.get(key))?.chargedCumulativeAmount);
    return sum;
  };

  return {
    address: account.address,
    account,
    clearPendingDeposit: (hostId) => void pending.delete(hostId),
    async depositMayLand(hostId) {
      if (await depositPending(hostId)) return true;
      // Also one that this process does not remember, or that so far only the host's answer shows.
      const until = readPin(hostChannelDir(o.channelDir, hostId))?.validBefore;
      return now() <= (typeof until === 'number' ? until * 1000 : startedAt + DOOR_MAX_TIMEOUT_SECONDS * 1000) + LANDED_GRACE_MS;
    },
    async resyncAll() {
      if (!o.readContract) return;
      // One channel's chain read failing (an RPC flake) must not leave every later host unresynced:
      // each channel is retried on its own, and the first failure is reported only once all are done.
      let firstError: unknown;
      for (const hostId of await hostDirs(o.channelDir)) {
        for (const key of await resyncKeys(hostChannelDir(o.channelDir, hostId))) {
          try {
            await resyncChannel(hostId, key);
          } catch (e) {
            firstError ??= e;
          }
        }
        const p = pending.get(hostId);
        if (p && amountOf((await storageOf(hostId).get(p.channelId))?.balance) >= p.balanceAfter) pending.delete(hostId);
      }
      if (firstError !== undefined) throw firstError;
    },
    async channels(hostId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      let files: string[];
      try {
        files = (await readdir(configDir(dir))).filter((f) => /^0x[0-9a-f]{64}\.json$/.test(f));
      } catch {
        return [];
      }
      const storage = storageOf(hostId);
      const out: DoorChannel[] = [];
      for (const f of files.sort()) {
        const channelId = f.slice(0, -'.json'.length) as `0x${string}`;
        const config = JSON.parse(await readFile(join(configDir(dir), f), 'utf8')) as ChannelConfig;
        const rec = await storage.get(channelId);
        out.push({ channelId, config, balance: amountOf(rec?.balance), charged: amountOf(rec?.chargedCumulativeAmount) });
      }
      return out;
    },
    async knownChannels(hostId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      const named = async (of: string): Promise<string[]> => {
        try {
          return (await readdir(of)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
          throw e;
        }
      };
      const pin = readPin(dir)?.channelId;
      const all = [...(await named(join(dir, 'client'))), ...(await named(configDir(dir))), ...new TickRanges(rangesFile(dir)).tops().keys(), ...readWithdrawing(dir), ...(pin === undefined ? [] : [pin])];
      return [...new Set(all.map((id) => id.toLowerCase()))];
    },
    pinnedChannel: async (hostId) => readPin(hostChannelDir(o.channelDir, hostId))?.channelId,
    withdrawing: async (hostId) => readWithdrawing(hostChannelDir(o.channelDir, hostId)),
    async markWithdrawing(hostId, channelId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      const ids = readWithdrawing(dir);
      if (!ids.includes(channelId.toLowerCase())) await writeWithdrawing(dir, [...ids, channelId.toLowerCase()]);
    },
    async clearWithdrawing(hostId, channelId) {
      const dir = hostChannelDir(o.channelDir, hostId);
      const ids = readWithdrawing(dir);
      if (ids.includes(channelId.toLowerCase())) await writeWithdrawing(dir, ids.filter((x) => x !== channelId.toLowerCase()));
    },
    async resync(hostId, channelId) {
      if (o.readContract) await resyncChannel(hostId, channelId);
    },
    ...(o.onClaimed ? {
      async chargedByTicks(hostId: string) {
        for (;;) {
          // A record that is being stored would count here, and not yet as moved apart, or the other way round.
          const busy = storing.get(hostId);
          while (busy && busy.size > 0) await Promise.allSettled(busy);
          const before = apart.get(hostId) ?? 0n;
          const sum = await charged(hostId);
          if ((storing.get(hostId)?.size ?? 0) === 0 && (apart.get(hostId) ?? 0n) === before) return sum - before;
        }
      },
      bookedOf(hostId: string, tick: TickId) {
        mustBeSure(hostId);
        const all = bookedAmount(bookedFor(hostId).now, tick);
        const has = new Map(chargedByChannel(hostId));
        let shown = 0n;
        for (const [id, parts] of new TickRanges(rangesFile(hostChannelDir(o.channelDir, hostId))).partsOf(tick)) shown += within(parts, 0n, has.get(id) ?? 0n);
        return { all, ahead: all > shown ? all - shown : 0n };
      },
      noteBooked(hostId: string, tick: TickId, { cost, full }: { cost: bigint; full: boolean }) {
        const parts = new TickRanges(rangesFile(hostChannelDir(o.channelDir, hostId))).partsOf(tick);
        const has = chargedByChannel(hostId);
        const change = (b: Booked): void => {
          let amount = bookedAmount(b, tick) + cost;
          if (full) {
            const signed = [...parts.values()].flat().reduce((sum, [a, z]) => sum + z - a, 0n);
            if (signed > amount) amount = signed;
            for (const [id, all] of parts) for (const [, z] of all) raise(b, id, z);
          }
          b.ticks.set(tick.lease, { index: tick.index, amount });
          for (const [id, n] of has) raise(b, id, n);
        };
        change(bookedFor(hostId).now);
        return () => keepBooked(hostId, change);
      },
      noteEnded(hostId: string, tick: TickId, all: bigint) {
        // Until it is noted, and for good when that throws.
        const sure = !unsure.has(hostId);
        unsure.add(hostId);
        const parts = new TickRanges(rangesFile(hostChannelDir(o.channelDir, hostId))).partsOf(tick);
        const signed = [...parts.values()].flat().reduce((sum, [a, z]) => sum + z - a, 0n);
        const change = (b: Booked): void => {
          if ((b.ticks.get(tick.lease)?.index ?? -1) <= tick.index && all > bookedAmount(b, tick)) b.ticks.set(tick.lease, { index: tick.index, amount: all });
          // All that was signed for it was booked, so the channels are booked up to there.
          if (all >= signed) for (const [id, of] of parts) for (const [, z] of of) raise(b, id, z);
        };
        change(bookedFor(hostId).now);
        keepBooked(hostId, change);
        if (sure) unsure.delete(hostId);
      },
    } : {}),
    chargedNow: (hostId) => chargedByChannel(hostId).reduce((sum, [, charged]) => sum + charged, 0n),
    charged,
    paidFetch(offer, tickPrice, onDepositSigned, onUnanswered, call = {}) {
      const dir = hostChannelDir(o.channelDir, offer.hostId);
      const ranges = new TickRanges(rangesFile(dir), { strict: o.ranges?.inCharge === true });
      const inCharge = o.core?.inCharge === true;
      const storage = storageOf(offer.hostId);
      const keep = paysOnly(offer, tickPrice);
      // The scheme builds the channel config a requirement names; its salt is the hostId.
      const configs = new BatchSettlementEvmScheme(signer, { salt: channelSalt(offer.hostId) });
      /** The channel a requirement names, or undefined when it names none the door can build. */
      const channelOf = (r: PaymentRequirements): string | undefined => {
        try {
          return computeChannelId(configs.buildChannelConfig(r), DOOR_NETWORK).toLowerCase();
        } catch {
          return undefined;
        }
      };
      /** The host's pinned channel, or any channel once nothing of the door's is at risk with it. */
      const onPinned = (r: PaymentRequirements): boolean => {
        const id = channelOf(r);
        if (id === undefined) return false;
        const pin = readPin(dir);
        return pin === undefined || pin.channelId === id || o.atRisk(offer.hostId) === 0n;
      };
      /** A channel the door is withdrawing: nothing more goes into it until the reaper clears it. */
      const withdrawn = (r: PaymentRequirements): boolean => {
        const id = channelOf(r);
        return id !== undefined && readWithdrawing(dir).includes(id);
      };
      /** The tick the door would pay, on a channel it may use: else refused, by capital when only the withdrawal stops it. */
      const allowed = (r: PaymentRequirements): boolean => isTheTick(r, offer.payTo, tickPrice) && onPinned(r);
      const pays = (r: PaymentRequirements): boolean => allowed(r) && !withdrawn(r);
      return (async (input: RequestInfo | URL, init?: RequestInit) => {
        // A deposit already signed and not yet in the record: the chain may hold it. Nothing more is sent.
        if (await depositPending(offer.hostId)) throw new DepositPendingError(offer.hostId);
        // With no channel record a first payment is a deposit: refused here, before anything is sent.
        if ((await channelKeys(dir)).length === 0 && o.depositFor(offer.hostId) === 'over_cap') throw new CapitalCapError(offer.hostId);
        // The x402 fetch wraps every error in a plain one, so the reason is noted here and rethrown typed.
        const refused = { capped: false, unexpected: false, pending: false, spent: false, notChecked: false };
        const tick = call.tick?.() ?? { lease: randomUUID(), index: 0 };
        const gone = (): boolean => (init?.signal ?? (input instanceof Request ? input.signal : undefined))?.aborted === true;
        /** What the channel had charged when this call first signed; undefined before. */
        let chargedAtStart: bigint | undefined;
        /** The voucher sent and not answered yet. */
        let unanswered: { channelId: string; max: bigint } | undefined;
        /** The last voucher this call sent, answered or not: the host holds it, whatever it answered. */
        let sent: { channelId: string; max: bigint } | undefined;
        /** What the rule last said, for `core` to compare with the voucher that is then signed. */
        let ruled: TickAnswer | undefined;
        /** The question `ruled` answers, and its channel. */
        let asked: { id: string; amount: bigint; unanswered: bigint } | undefined;
        /** charter-core in charge: the one voucher it allowed, until that is signed. */
        let approved: { id: string; voucher: bigint } | undefined;
        /** With `onClaimed`: the channels this call has a voucher written down on (`inCall`). */
        const mine = new Set<string>();
        /**
         * The x402 client signs a second voucher when the host answers the first with a "mismatch" 402, on top of
         * whatever the host says it charged: a host that names the voucher just sent is paid twice for one tick
         * (done to the door on 2026-12-15). So a later signature of one call may build only on what was charged
         * before the call, or on a voucher that went unanswered and was booked as spent (`tickVoucher`).
         */
        const mayPay = async (r: PaymentRequirements): Promise<boolean> => {
          approved = undefined;
          // The call timed out before this check began, and its caller has the answer: no payment is held back here.
          if (inCharge && gone()) {
            refused.notChecked = true;
            return false;
          }
          const id = channelOf(r);
          if (id === undefined) return false;
          // With no record the client would read the chain by itself after this check, and build on what it finds. Read first.
          if (o.readContract && (await storage.get(id)) === undefined) {
            try {
              await resyncChannel(offer.hostId, id);
            } catch (e) {
              // Not in charge: the client tries the read again, as it always did.
              if (inCharge) throw e;
            }
          }
          const charged = amountOf((await storage.get(id))?.chargedCumulativeAmount);
          chargedAtStart ??= charged;
          const question = { price: tickPrice, amount: amountOf(r.amount), start: chargedAtStart, charged, unanswered: amountOf(readUnanswered(dir)[id]) };
          ruled = tickVoucher(question);
          asked = { id, amount: question.amount, unanswered: question.unanswered };
          if (!('sign' in ruled)) {
            o.core?.ask(offer.hostId, question, ruled);
            return false;
          }
          const told = ranges.check(id, tick, { price: tickPrice, charged, unanswered: question.unanswered, voucher: ruled.sign });
          if (o.ranges && !o.ranges.inCharge && told.question && told.answer) {
            o.ranges.ask(offer.hostId, told.question, told.answer);
            if (told.allows && !('take' in told.answer)) o.ranges.differs(offer.hostId, told.question, told.answer);
          }
          if (!told.allows) {
            refusedBy(told);
            return false;
          }
          if (!inCharge) {
            o.core?.ask(offer.hostId, question, ruled);
            return true;
          }
          if ((await o.core!.decide!(offer.hostId, question, ruled)) !== true) {
            refused.notChecked = true;
            return false;
          }
          approved = { id, voucher: ruled.sign };
          return true;
        };
        /** A voucher held back for a reason of the door's own, which `core.decide` does not know of. */
        const held = (e: unknown): void => {
          const why = `host ${offer.hostId}: ${e instanceof Error ? e.message : String(e)}`;
          console.error(`charter-door: a voucher was not checked, so not signed: ${why}`);
          // One CoreShadow answers every kind: told once, it counts once.
          if (o.core?.held) o.core.held(why);
          else (o.ranges ?? o.deposits ?? o.risks)?.held(why);
        };
        /**
         * The tick's ranges refuse a voucher: the tick has had its price. In charge, `many` and `order` are the door's own
         * records, not the host's doing: nothing is signed, nobody is blamed, and it alerts.
         */
        const refusedBy = ({ answer: a }: RangeCheck): void => {
          if (o.ranges?.inCharge && a && 'no' in a && (a.no === 'many' || a.no === 'order')) {
            refused.notChecked = true;
            held(`tick ${tick.index} of lease ${tick.lease}: ${rangeAnswerText(a)}`);
          } else refused.spent = true;
        };
        /** Writes `v` down as the tick's, and in charge only on charter-core's yes to the same question. Throws NotCheckedError for want of a check. */
        const recorded = async (channelId: string, v: TickVoucher): Promise<RangeCheck> => {
          let agreed: RangeQuestion | undefined;
          try {
            if (o.ranges?.inCharge) {
              // In charge the book is strict, so it always has a question.
              const told = ranges.check(channelId, tick, v);
              if (!told.allows) return told;
              // The wait is the door's own: a call that runs out of time in it is not the host's fault (httpHostApi).
              call.onChecking?.(tick, true);
              let yes = false;
              try {
                // A no from `decide` is told to the state file there.
                yes = !gone() && (await o.ranges.decide(offer.hostId, told.question!, told.answer!));
              } finally {
                call.onChecking?.(tick, false, yes);
              }
              if (!yes || gone()) {
                refused.notChecked = true;
                if (yes || gone()) held('the call ran out of time');
                throw new NotCheckedError();
              }
              agreed = told.question;
            }
            return ranges.record(channelId, tick, v, agreed);
          } catch (e) {
            refused.notChecked = true;
            if (!(e instanceof NotCheckedError)) held(e);
            throw e;
          }
        };
        /**
         * Kind 3 in charge: the deposit the door's rule gives is signed only on charter-core's yes to it. Throws
         * NotCheckedError for want of one. The wait is the door's own, as for kind 2.
         */
        /** This call's turn among the door's deposits, while it holds one: freed once its deposit is booked, or the call ends. */
        let freeTurn: (() => void) | undefined;
        /**
         * Kind 3 in charge: waits until no other deposit of the door is between its question and its booking. The wait is
         * the door's own; when the call's own time limit passes first, nothing is signed (NotCheckedError).
         */
        const takeTurn = async (): Promise<void> => {
          if (freeTurn) return;
          const before = depositTurn;
          let free!: () => void;
          const mine = new Promise<void>((r) => (free = r));
          depositTurn = before.then(() => mine);
          freeTurn = free;
          const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
          const ended = new Promise<void>((r) => {
            if (signal?.aborted) r();
            else signal?.addEventListener('abort', () => r(), { once: true });
          });
          call.onChecking?.(tick, true);
          await Promise.race([before, ended]);
          // A call that ran out of time stays marked as waiting on the door, so its timeout is never the host's fault.
          if (!gone()) {
            call.onChecking?.(tick, false);
            return;
          }
          refused.notChecked = true;
          held(new Error("a deposit waited for its turn past the call's time limit"));
          throw new NotCheckedError();
        };
        const depositChecked = async (ruled: DepositRuling | undefined): Promise<void> => {
          let yes = false;
          let asked = false;
          if (ruled && !gone()) {
            call.onChecking?.(tick, true);
            try {
              // Kind 11 first: kind 3 is asked only about totals that it has given too.
              yes = true;
              if (o.risks?.inCharge) {
                asked = ruled.risk !== undefined;
                yes = ruled.risk !== undefined && (await o.risks.decide(offer.hostId, ruled.risk));
              }
              if (yes && o.deposits?.inCharge) {
                asked = !gone();
                yes = asked && (await o.deposits.decide(offer.hostId, ruled.question, ruled.answer));
              }
            } finally {
              call.onChecking?.(tick, false, yes);
            }
          }
          // While the program was waited for, another deposit may have been booked: the yes is for the numbers as they stand.
          const again = yes ? o.depositFor.ruling?.(offer.hostId) : undefined;
          const still = again !== undefined && depositFields(again.question).join(' ') === depositFields(ruled!.question).join(' ');
          if (still && !gone()) return;
          refused.notChecked = true;
          // A no from `decide` is told to the state file there; the rest here.
          if (!ruled) held(new Error('a deposit with no question to check it by'));
          else if (yes && !still) held(new Error(`a deposit of ${depositAnswerText(ruled.answer)}: the door's capital moved while charter-core was asked`));
          else if (o.risks?.inCharge && !ruled.risk) held(new Error('a deposit with no capital at risk to check it by'));
          else if (!asked || yes) held(new Error(`a deposit of ${depositAnswerText(ruled.answer)}: the call ran out of time`));
          throw new NotCheckedError();
        };
        /** The last step before the key: a voucher is written down as its tick's first, and in charge it must be the one allowed, once. */
        const guarded: ClientEvmSigner = {
          ...signer,
          signTypedData: async (m) => {
            const voucher = m.primaryType === 'Voucher' ? { id: String(m.message.channelId).toLowerCase(), max: BigInt(String(m.message.maxClaimableAmount)) } : undefined;
            if (inCharge) {
              if (gone() || !approved || (voucher && (voucher.id !== approved.id || voucher.max !== approved.voucher))) {
                refused.notChecked = true;
                held(gone() ? 'the call ran out of time' : 'the number to sign was not the one allowed');
                throw new NotCheckedError();
              }
              if (voucher) approved = undefined;
            }
            if (voucher) {
              if (o.onClaimed && !mine.has(voucher.id)) {
                // Before the voucher is written down: the totals to start with are those from before it.
                try {
                  bookedFor(offer.hostId);
                } catch (e) {
                  refused.notChecked = true;
                  held(e);
                  throw new NotCheckedError();
                }
                mine.add(voucher.id);
                inCall.set(voucher.id, (inCall.get(voucher.id) ?? 0) + 1);
              }
              if (asked === undefined) {
                refused.spent = true;
                throw new TickAlreadyPaidError();
              }
              const said = await recorded(voucher.id, { price: tickPrice, charged: voucher.max - asked.amount, unanswered: asked.unanswered, voucher: voucher.max });
              if (!said.allows) {
                refusedBy(said);
                throw refused.notChecked ? new NotCheckedError() : new TickAlreadyPaidError();
              }
              if (o.onClaimed) {
                try {
                  markSent(offer.hostId, voucher.id, voucher.max, mine);
                } catch (e) {
                  refused.notChecked = true;
                  held(e);
                  throw new NotCheckedError();
                }
              }
            }
            return signer.signTypedData(m);
          },
        };
        const scheme = new BatchSettlementEvmScheme(guarded, {
          // One channel per host, even for hosts that share a payTo and receiver authorizer: the salt is the hostId.
          salt: channelSalt(offer.hostId),
          storage,
          depositStrategy: async ({ minimumDepositAmount }) => {
            if (await depositPending(offer.hostId)) {
              refused.pending = true;
              throw new DepositPendingError(offer.hostId);
            }
            // In charge, the question is built only once this deposit's turn has come.
            if (depositsCharged) await takeTurn();
            const ruled = o.deposits || o.risks ? o.depositFor.ruling?.(offer.hostId) : undefined;
            const d = ruled ? ('give' in ruled.answer ? ruled.answer.give : 'over_cap') : o.depositFor(offer.hostId);
            if (ruled && o.deposits && !o.deposits.inCharge) o.deposits.ask(offer.hostId, ruled.question, ruled.answer);
            if (ruled?.risk && o.risks && !o.risks.inCharge) o.risks.ask(offer.hostId, ruled.risk);
            // Never raised to the minimum: the door deposits no more than depositFor allows.
            if (d === 'over_cap' || d < BigInt(minimumDepositAmount)) {
              refused.capped = true;
              throw new CapitalCapError(offer.hostId);
            }
            if (depositsCharged) await depositChecked(ruled);
            return d;
          },
        });
        // No spend controls: `isTheTick` caps the amount, and `depositFor` alone sizes a deposit (the default
        // controls would cap it at five times $1 without a word).
        const client = new x402Client().register(DOOR_NETWORK, scheme).setSpendControls(false);
        client
          .registerPolicy((version, reqs) => {
            const kept = keep(version, reqs).filter(onPinned);
            const usable = kept.filter((r) => !withdrawn(r));
            if (usable.length === 0) refused[kept.length > 0 ? 'capped' : 'unexpected'] = true;
            return usable;
          })
          // And once one is chosen, check it again before anything is signed.
          .onBeforePaymentCreation(async ({ selectedRequirements }) => {
            if (pays(selectedRequirements)) {
              call.onChecking?.(tick, inCharge);
              let yes = false;
              try {
                yes = await mayPay(selectedRequirements);
                if (yes) return undefined;
              } catch (e) {
                refused.notChecked = true;
                held(e);
              } finally {
                call.onChecking?.(tick, false, yes);
              }
              if (!refused.spent && !refused.notChecked) refused.unexpected = true;
              return { abort: true, reason: refused.notChecked ? 'not_checked' : 'host_overcharged' };
            }
            refused[allowed(selectedRequirements) ? 'capped' : 'unexpected'] = true;
            return { abort: true, reason: 'unexpected_payment' };
          })
          // A signed deposit is pending until the channel record shows it (a successful settle adds it).
          .onAfterPaymentCreation(async ({ paymentPayload }) => {
            const p = paymentPayload.payload as {
              type?: unknown;
              channelConfig?: unknown;
              deposit?: { amount?: unknown; authorization?: { erc3009Authorization?: { validBefore?: unknown } } };
              voucher?: { channelId?: unknown; maxClaimableAmount?: unknown };
            };
            if (typeof p.voucher?.channelId === 'string') unanswered = { channelId: p.voucher.channelId.toLowerCase(), max: amountOf(String(p.voucher.maxClaimableAmount)) };
            if (ruled) o.core?.signed(offer.hostId, ruled, amountOf(String(p.voucher?.maxClaimableAmount)));
            if (typeof p.voucher?.channelId === 'string') await keepConfig(dir, p.voucher.channelId.toLowerCase(), p.channelConfig);
            if (p.type !== 'deposit' || typeof p.deposit?.amount !== 'string' || typeof p.voucher?.channelId !== 'string') return;
            const channelId = p.voucher.channelId.toLowerCase();
            // Funding pins the config: the first deposit, or the first into a new config once nothing was at risk.
            const c = p.channelConfig as Partial<Record<'receiver' | 'receiverAuthorizer', string> & { withdrawDelay: number }> | undefined;
            const vb = p.deposit.authorization?.erc3009Authorization?.validBefore;
            const until = typeof vb === 'string' && /^\d{1,15}$/.test(vb) ? { validBefore: Number(vb) } : {};
            await writePin(dir, { channelId, receiver: String(c?.receiver), receiverAuthorizer: String(c?.receiverAuthorizer), withdrawDelay: Number(c?.withdrawDelay), ...until });
            const amount = amountOf(p.deposit.amount);
            const before = amountOf((await storage.get(channelId))?.balance);
            pending.set(offer.hostId, { channelId, balanceAfter: before + amount, amount, ...until });
            o.onDeposit?.(offer.hostId, channelId, amount);
            // Booked: the next deposit may be sized.
            freeTurn?.();
            onDepositSigned?.();
          });
        // The 402 itself is read first: when it asks for nothing the door pays, the client never sees it.
        const watched: typeof fetch = async (req, reqInit) => {
          if (unanswered) {
            sent = unanswered;
            call.onSent?.(tick);
          }
          const res = await base(req, reqInit);
          unanswered = undefined;
          const accepts = res.status === 402 && !carriesPayment(req, reqInit) ? acceptsOf(res) : undefined;
          if (accepts && !accepts.some(pays)) {
            await res.body?.cancel().catch(() => undefined);
            if (accepts.some(allowed)) throw new CapitalCapError(offer.hostId);
            throw new UnexpectedPaymentError();
          }
          return res;
        };
        try {
          return await wrapFetchWithPayment(watched, client)(input, init);
        } catch (e) {
          // `unanswered` is set only between signing and an answer: past a refusal nothing was sent.
          const lost = unanswered as { channelId: string; max: bigint } | undefined;
          if (lost && !Object.values(refused).includes(true)) {
            noteUnanswered(dir, lost.channelId, lost.max);
            onUnanswered?.();
          }
          const out = sent as { channelId: string; max: bigint } | undefined;
          if (refused.notChecked) {
            // Not when a voucher went out before the check: that one is booked. With nothing in charge, as it always was.
            if (!out || !(inCharge || o.ranges?.inCharge || depositsCharged)) throw new NotCheckedError();
            noteUnanswered(dir, out.channelId, out.max);
            throw new SentUncheckedError();
          }
          if (refused.spent) throw new TickAlreadyPaidError();
          // A refusal after a voucher left is not "nothing was sent": not the door's lack of capital, and not a free no.
          if (out && (refused.pending || refused.capped || refused.unexpected)) throw new VoucherKeptError();
          if (refused.pending) throw new DepositPendingError(offer.hostId);
          if (refused.capped) throw new CapitalCapError(offer.hostId);
          if (refused.unexpected) throw new UnexpectedPaymentError();
          throw e;
        } finally {
          // Whatever happened, a turn this call still holds is given up.
          freeTurn?.();
          unmarkSent(offer.hostId, mine);
          for (const id of mine) {
            const others = inCall.get(id)! - 1;
            if (others > 0) inCall.set(id, others);
            else inCall.delete(id);
          }
        }
      }) as typeof fetch;
    },
  };
}
