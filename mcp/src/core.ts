/**
 * What the Charter MCP server does, with the network, the clock and the disk handed in so every rule
 * here is tested without a door or a wallet (server.ts wires the real ones).
 *
 * The money rules, all in this file:
 *  - only `exact` in USDC on Base, to the payee the door itself names, is ever signed (onlyDoorExact);
 *  - one hour never costs more than `maxHour` (a dearer 402 is not signed);
 *  - a payment is never signed for more than the price read before the call (the reservation);
 *  - one UTC day never costs more than `maxDay`. The amount is reserved before a payment and given
 *    back only when no payment was signed, or when the signed payment was refused with a 402. Any other
 *    answer after signing keeps the reservation, so the book errs toward having spent.
 *
 * What the caps do not do: bind a door that lies. A door that answers 402 and settles anyway is bounded
 * by the wallet's balance, not by this book. Keep the wallet small.
 */

import { isDeepStrictEqual } from 'node:util';
import { verifyMessage } from 'viem';

export const BASE = 'eip155:8453';
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const DEFAULT_DOOR = 'https://charterhome.dev';
export const LEASE_ID = /^[0-9a-f]{32}$/;

/** Longest text handed back for one page or one stream, so a tool answer stays readable. */
export const MAX_TEXT = 20_000;
/** The most output parts and bytes read for one lease, whatever the door says there are. */
export const MAX_PARTS = 64;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Between two looks at a lease: the door caches a status for 5 s and each fresh look costs it a paid read. */
export const POLL_MS = 5_000;

export interface Answer {
  status: number;
  body: any;
  /** Settlement transaction, when the door's receipt names one. */
  tx?: string;
  /** Why a payment was refused, when the door or facilitator says. */
  reason?: string;
  /** A paid call only: whether a signed payment left this machine. Absent counts as signed. */
  signed?: boolean;
  /** Micro-USDC the signed payment carried, read off the outgoing payment header. */
  paid?: bigint;
}

/** A paid call that failed without an answer. `signed` says whether a signed payment had already left. */
export class PayError extends Error {
  constructor(
    message: string,
    readonly signed: boolean,
  ) {
    super(message);
    this.name = 'PayError';
  }
}

export interface Deps {
  /** A free read of the door. `headers` is for the one read that carries a token (a grant's owner view). */
  get(path: string, headers?: Record<string, string>): Promise<Answer>;
  /** A free POST of JSON to the door (a grant pitch). `headers` is for the one POST that carries a token (stopping an allowance). Never carries a payment; same origin, redirect and timeout rules as `get`. */
  post(path: string, json: unknown, headers?: Record<string, string>): Promise<Answer>;
  /**
   * A paid POST that signs at most `limit` micro-USDC. Throws PayError when no answer came back.
   * Undefined when the server has no wallet.
   */
  pay?: (path: string, json: unknown, limit: bigint) => Promise<Answer>;
  now(): number;
  sleep(ms: number): Promise<void>;
  spend: SpendBook;
  /** Micro-USDC. */
  maxHour: bigint;
}

/** A decimal USDC amount as micro-USDC. Throws on anything that is not a plain non-negative decimal. */
export function usdcToMicro(s: string): bigint {
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new Error(`not a USDC amount: ${JSON.stringify(s)} (use a decimal such as 0.25)`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
}

export function microToUsdc(micro: bigint | number | string): string {
  const n = BigInt(micro);
  const frac = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${n / 1_000_000n}${frac ? `.${frac}` : ''}`;
}

export interface Requirement {
  scheme?: unknown;
  network?: unknown;
  asset?: unknown;
  payTo?: unknown;
  amount?: unknown;
}

/**
 * The payment policy: of what a 402 offers, only `exact` in USDC on Base, to the door's own payee, at
 * no more than `maxHour`. Nothing left means nothing is signed.
 */
export function onlyDoorExact(payTo: string, maxHour: bigint) {
  return <T extends Requirement>(_version: number, reqs: T[]): T[] =>
    reqs.filter(
      (r) =>
        r.scheme === 'exact' &&
        r.network === BASE &&
        String(r.asset).toLowerCase() === BASE_USDC.toLowerCase() &&
        String(r.payTo).toLowerCase() === payTo.toLowerCase() &&
        /^\d+$/.test(String(r.amount)) &&
        BigInt(String(r.amount)) <= maxHour,
    );
}

/** What the server has spent today (UTC), kept on disk so a restart does not reset the day's cap. */
export interface SpendBook {
  /** Micro-USDC spent on `day` (YYYY-MM-DD). */
  spent(day: string): bigint;
  /** Adds `micro` to the day if the total stays within `maxDay`, as one step. False, and nothing added, when it would not. */
  reserve(day: string, micro: bigint): boolean;
  /** Gives a reservation back. */
  release(day: string, micro: bigint): void;
  readonly maxDay: bigint;
}

export class CapError extends Error {}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A price as the door states it: whole micro-USDC, more than nothing. Anything else is refused before a payment. */
export function price(raw: unknown): bigint {
  const t = String(raw ?? '');
  if (!/^\d{1,12}$/.test(t) || BigInt(t) <= 0n) throw new Error(`the door states no usable price (${JSON.stringify(raw)}); nothing was paid`);
  return BigInt(t);
}

/**
 * Reserves `micro` (or up to `ceiling` when today's remaining cap permits) against today's cap, then runs `pay`
 * with the reserved amount as the most it may sign. The reservation is given back only when nothing was signed,
 * or the signed payment was refused with a 402.
 */
async function capped(
  d: Deps,
  micro: bigint,
  pay: (limit: bigint) => Promise<Answer>,
  ceiling: bigint = micro,
): Promise<{ answer: Answer; day: string; reserved: bigint }> {
  const today = day(d.now());
  const left = d.spend.maxDay - d.spend.spent(today);
  const reserved = ceiling > micro && left >= micro ? (left < ceiling ? left : ceiling) : micro;
  if (!d.spend.reserve(today, reserved)) {
    throw new CapError(
      `the day's cap is reached: ${microToUsdc(d.spend.spent(today))} of ${microToUsdc(d.spend.maxDay)} USDC spent today (UTC) and this call costs ${microToUsdc(micro)}. The operator raises it with CHARTER_MAX_USDC_PER_DAY.`,
    );
  }
  let r: Answer;
  try {
    r = await pay(reserved);
  } catch (e) {
    if (e instanceof PayError && !e.signed) d.spend.release(today, reserved);
    throw e;
  }
  if (r.status !== 200 && (r.signed === false || (r.status === 402 && !r.tx))) d.spend.release(today, reserved);
  return { answer: r, day: today, reserved };
}

export interface Offer {
  offerId: string;
  tickPrice: string;
  intervalSeconds: number;
  images: string[];
  [k: string]: unknown;
}

export type Job =
  | { python: { script: string } }
  | { urls: string[] }
  | { home: { sshKeys: string[]; image?: string } };

const IMAGE_OF = (job: Job): string =>
  'python' in job ? 'charter-job-python' : 'urls' in job ? 'charter-job-fetch' : (job.home.image ?? 'charter-home');

/**
 * The first offer in the door's order (GET /v1/offers lists them as the door ranks them: record, then price) that
 * runs the job and this server can use: not over the hourly cap, not waiting for the door's funding, and for a
 * home, with a free slot. When every offer that runs the job is over the cap, the first of those, so rent can say
 * what it costs.
 */
function pickFitOffer(list: unknown[], job: Job, maxHour: bigint): Offer {
  const image = IMAGE_OF(job);
  const usable = (list as Offer[]).filter(
    (o) =>
      Array.isArray(o?.images) && o.images.includes(image) && /^\d{1,12}$/.test(String(o.tickPrice)) && BigInt(o.tickPrice) > 0n &&
      (o.record as { funding?: unknown } | undefined)?.funding !== 'waiting' &&
      !('home' in job && (o.home as { free?: unknown } | undefined)?.free === 0),
  );
  if (usable.length === 0) throw new Error(`no machine on sale runs ${image} right now (GET /v1/offers lists ${list.length}). Try again later; nothing was paid.`);
  return usable.find((o) => BigInt(o.tickPrice) <= maxHour) ?? usable[0]!;
}

/**
 * The highest listed tickPrice <= maxHour on any funded host that runs this home image, so a returning home
 * pinned to another listed host can be paid. Deliberately does not skip `home.free === 0`: a pinned host
 * whose cached `/v1/offers` entry still shows `free: 0` after the previous lease closed still opens the home.
 */
function homeReserveCeiling(list: unknown[], job: Job, fallback: bigint, maxHour: bigint): bigint {
  const image = IMAGE_OF(job);
  let top = fallback;
  for (const o of list as Offer[]) {
    if (!Array.isArray(o?.images) || !o.images.includes(image)) continue;
    if ((o.record as { funding?: unknown } | undefined)?.funding === 'waiting') continue;
    if (!/^\d{1,12}$/.test(String(o.tickPrice))) continue;
    const p = BigInt(o.tickPrice);
    if (p > top && p <= maxHour) top = p;
  }
  return top;
}

export async function firstFitOffer(d: Pick<Deps, 'get' | 'maxHour'>, job: Job): Promise<Offer> {
  const r = await d.get('/v1/offers');
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`GET /v1/offers answered ${r.status}: cannot read the price, nothing paid`);
  return pickFitOffer(r.body, job, d.maxHour);
}

function needWallet(d: Deps): NonNullable<Deps['pay']> {
  if (!d.pay) throw new Error('this server has no wallet key, so the paid tools are off. Call charter_wallet to see why.');
  return d.pay;
}

function refusal(what: string, r: Answer): Error {
  const error = typeof r.body?.error === 'string' ? r.body.error : `status ${r.status}`;
  const why =
    r.status === 402
      ? `the wallet's payment was turned down${r.reason ? ` (${r.reason})` : ''}. Most often the wallet holds too little USDC on Base: call charter_wallet for the balance and the address to fund`
      : error === 'busy'
        ? 'the machine is busy (every slot is taken). Try again in a few minutes'
        : error === 'bad_referral'
          ? 'the referral address was refused by the door (it must be a 0x address with a valid checksum; check the capitals or use all lower case)'
          : error === 'payer_blocked'
            ? 'this wallet is blocked by the door because an earlier payment from it failed to settle'
            : error;
  const unpaid = r.body?.leaseId ? ` The lease ${r.body.leaseId} exists unpaid and lapses by itself in 90 seconds.` : '';
  return new Error(`${what} was refused: ${why}. A refused call never settles, so nothing was charged.${unpaid}`);
}

export interface Rented {
  leaseId: string;
  offerId: string;
  paidUsdc: string;
  paidThrough: string;
  tx?: string;
}

const REFERRAL = /^0x[0-9a-fA-F]{40}$/;

/** The referral address as given (the door checks the checksum), or an error before any request. */
export function referralArg(referral: unknown): string {
  if (typeof referral !== 'string' || !REFERRAL.test(referral)) throw new Error('the referral must be a 0x address: 0x and 40 hex digits; nothing was sent or paid');
  return referral;
}

/** Opens a lease and pays its first interval: one paid call. A `referral` is the address that earns a share of each hour; null is none. */
export async function rent(d: Deps, job: Job, referral?: string | null): Promise<Rented> {
  const ref = referral === undefined || referral === null ? undefined : referralArg(referral);
  const pay = needWallet(d);
  const offersRes = await d.get('/v1/offers');
  if (offersRes.status !== 200 || !Array.isArray(offersRes.body)) throw new Error(`GET /v1/offers answered ${offersRes.status}: cannot read the price, nothing paid`);
  const offer = pickFitOffer(offersRes.body, job, d.maxHour);
  const cost = price(offer.tickPrice);
  if (cost > d.maxHour) {
    throw new CapError(`one interval costs ${microToUsdc(cost)} USDC, over this server's cap of ${microToUsdc(d.maxHour)} (CHARTER_MAX_USDC_PER_HOUR). Nothing was paid.`);
  }
  const ceiling = 'home' in job ? homeReserveCeiling(offersRes.body, job, cost, d.maxHour) : cost;
  const { answer: r, day: reservedDay, reserved: reserveCost } = await capped(
    d,
    cost,
    (limit) => pay('/v1/rent', { ...job, offerId: offer.offerId, ...(ref ? { referral: ref } : {}) }, limit),
    ceiling,
  );
  if (r.status !== 200 || !LEASE_ID.test(String(r.body?.leaseId))) throw refusal('the rent', r);
  const settledOffer = r.body?.offer as { offerId?: unknown; tickPrice?: unknown } | undefined;
  const actualOfferId = typeof settledOffer?.offerId === 'string' && settledOffer.offerId.length > 0 ? settledOffer.offerId : offer.offerId;
  const settled = r.paid !== undefined && r.paid > 0n && r.paid <= reserveCost ? r.paid : reserveCost;
  if (settled < reserveCost) d.spend.release(reservedDay, reserveCost - settled);
  return {
    leaseId: r.body.leaseId,
    offerId: actualOfferId,
    paidUsdc: microToUsdc(settled),
    paidThrough: iso(r.body.paidThrough),
    ...(r.tx ? { tx: r.tx } : {}),
  };
}

const iso = (ms: unknown): string => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 19) + 'Z' : 'unknown');
const cut = (s: unknown): string => {
  const t = typeof s === 'string' ? s : '';
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}\n[cut: ${t.length - MAX_TEXT} more characters]` : t;
};

export interface LeaseView {
  leaseId: string;
  state: string;
  closedReason?: string;
  paidIntervals: number;
  paidThrough: string;
  minutesLeft: number | null;
  /** A home's way in, once the host has published it. */
  ssh?: { host: string; port: number; user: string; how: string };
  outputParts: number;
  note?: string;
}

// The same rules as the charter CLI's sshLine (src/cli.ts) and web/keys.ts; copied, since this is its own package.
const ONION = /^[a-z2-7]{56}\.anyone$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const BAD_SSH = 'The host sent an address that is not a valid ssh login, so no command is given. Do not build one from it.';

/**
 * The line an agent pastes into a shell to reach a home, built from what the host sent, so only for the shapes a
 * host publishes: user tenant and an onion name on port 22, or a public IPv4 address or hostname (not *.anyone, no
 * leading -) on an integer port 1-65535. Anything else says so and repeats none of it.
 */
export function sshHow(ssh: { host?: unknown; port?: unknown; user?: unknown }): string {
  const { host, port, user } = ssh;
  if (typeof host !== 'string' || user !== 'tenant') return BAD_SSH;
  if (ONION.test(host)) {
    if (port !== 22) return BAD_SSH;
    return `The host is an onion address on the Anyone network. With an Anyone client running: ssh -o ProxyCommand="nc -x 127.0.0.1:<your Anyone SOCKS port> %h %p" tenant@${host}. No Anyone client, no way in.`;
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return BAD_SSH;
  if (host.toLowerCase().endsWith('.anyone') || host.startsWith('-') || !(IPV4.test(host) || HOSTNAME.test(host))) return BAD_SSH;
  return `Plain SSH: ssh -p ${port} tenant@${host}`;
}

/** A free read of a lease. */
export async function lease(d: Pick<Deps, 'get' | 'now'>, leaseId: string): Promise<{ view: LeaseView; raw: any }> {
  if (!LEASE_ID.test(leaseId)) throw new Error('a leaseId is 32 lowercase hex characters');
  const r = await d.get(`/v1/leases/${leaseId}`);
  if (r.status === 404) throw new Error('the door does not know this lease (only a lease opened through the door can be read here)');
  if (r.status === 429) throw new Error('the door is rate limiting reads of this lease. Wait a minute and ask again.');
  const l = r.body?.lease;
  if (r.status !== 200 || !l) throw new Error(`the status read answered ${r.status}`);
  const through = typeof l.paidThrough === 'number' ? l.paidThrough : undefined;
  const ssh = l.access?.ssh;
  const view: LeaseView = {
    leaseId,
    state: String(l.state),
    ...(l.closedReason ? { closedReason: String(l.closedReason) } : {}),
    paidIntervals: Number(l.paidIntervals ?? 0),
    paidThrough: iso(through),
    minutesLeft: through === undefined ? null : Math.round((through - d.now()) / 60_000),
    ...(ssh?.host
      ? {
          ssh: {
            host: String(ssh.host),
            port: Number(ssh.port ?? 22),
            user: String(ssh.user ?? 'tenant'),
            how: sshHow(ssh),
          },
        }
      : {}),
    outputParts: Number.isSafeInteger(l.outputParts) && l.outputParts > 0 ? l.outputParts : 0,
    ...(r.body.stopped ? { note: 'stopped by the door' } : {}),
  };
  return { view, raw: r.body };
}

/** A finished job's output, decoded: a python job's streams and exit code, or a fetch job's pages without the screenshots. */
export async function output(d: Pick<Deps, 'get'>, leaseId: string, parts: number): Promise<unknown> {
  if (!Number.isSafeInteger(parts) || parts < 1 || parts > MAX_PARTS) throw new Error(`the lease names ${parts} output parts; at most ${MAX_PARTS} are read`);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for (let n = 0; n < parts; n++) {
    const r = await d.get(`/v1/leases/${leaseId}/output/${n}`);
    if (r.status !== 200 || typeof r.body?.data !== 'string') throw new Error(`output part ${n} answered ${r.status}`);
    const chunk = Buffer.from(r.body.data, 'base64');
    bytes += chunk.length;
    if (bytes > MAX_OUTPUT_BYTES) throw new Error(`the output is over ${MAX_OUTPUT_BYTES} bytes; not read further`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let out: any;
  try {
    out = JSON.parse(text);
  } catch {
    return { raw: cut(text) };
  }
  if (Array.isArray(out?.pages)) {
    return {
      pages: out.pages.map((p: any) => ({
        url: p.url,
        ...(p.error ? { error: p.error } : {}),
        text: cut(p.text),
        screenshot: p.jpegBase64 ? 'taken (not returned here; it is in the raw output part)' : 'none',
      })),
    };
  }
  if (out && typeof out === 'object' && ('stdout' in out || 'exitCode' in out)) {
    const { stdout, stderr, ...rest } = out;
    return { ...rest, stdout: cut(stdout), stderr: cut(stderr) };
  }
  return out;
}

export interface JobResult {
  lease: LeaseView;
  rented: Rented;
  /** Present when the job finished inside the wait. */
  output?: unknown;
  next?: string;
}

/** Rents a python or fetch job, waits for it to finish (it has one paid hour), and hands back the output. */
export async function runJob(d: Deps, job: Job, waitSeconds: number, referral?: string | null): Promise<JobResult> {
  const rented = await rent(d, job, referral);
  const until = d.now() + waitSeconds * 1000;
  let seen: LeaseView | undefined;
  let lastError = '';
  while (d.now() < until) {
    await d.sleep(POLL_MS);
    try {
      seen = (await lease(d, rented.leaseId)).view;
      if (seen.state === 'done' || seen.state === 'closed') break;
    } catch (e) {
      // One failed look does not end the wait: the lease is paid and the job is running.
      lastError = (e as Error).message;
    }
  }
  if (!seen) {
    return {
      rented,
      lease: { leaseId: rented.leaseId, state: 'unknown', paidIntervals: 1, paidThrough: rented.paidThrough, minutesLeft: null, outputParts: 0 },
      next: `The lease is paid but its state could not be read (${lastError || 'no answer'}). Call charter_lease with this leaseId; it costs nothing.`,
    };
  }
  if (seen.state !== 'done' && seen.state !== 'closed') {
    return { rented, lease: seen, next: 'Still running. Call charter_lease with this leaseId to collect the output; it costs nothing and the hour is already paid.' };
  }
  if (seen.outputParts === 0) return { rented, lease: seen, next: `The lease ended with no output (${seen.closedReason ?? seen.state}).` };
  try {
    return { rented, lease: seen, output: await output(d, rented.leaseId, seen.outputParts) };
  } catch (e) {
    return {
      rented,
      lease: seen,
      next: `The lease finished but its output could not be read (${(e as Error).message}). Call charter_lease with this leaseId; it costs nothing.`,
    };
  }
}

export interface Extended {
  leaseId: string;
  hoursPaid: number;
  paidUsdc: string;
  paidThrough: string;
  txs: string[];
  stopped?: string;
}

/** Pays the next `hours` intervals of a running lease, one payment each, in order. Stops at the first refusal. */
export async function extend(d: Deps, leaseId: string, hours: number): Promise<Extended> {
  const pay = needWallet(d);
  const first = await lease(d, leaseId);
  if (first.view.state === 'done' || first.view.state === 'closed') {
    throw new Error(`the lease is over (${first.view.closedReason ?? first.view.state}); nothing to extend and nothing was paid. A home opens again with the same keys.`);
  }
  const cost = price(first.raw.offer?.tickPrice);
  if (cost > d.maxHour) throw new CapError(`one interval costs ${microToUsdc(cost)} USDC, over this server's cap of ${microToUsdc(d.maxHour)}. Nothing was paid.`);
  let index = first.view.paidIntervals;
  let paid = 0;
  let through = first.view.paidThrough;
  const txs: string[] = [];
  let stopped: string | undefined;
  for (; paid < hours; paid++, index++) {
    let r: Answer;
    try {
      ({ answer: r } = await capped(d, cost, (limit) => pay(`/v1/leases/${leaseId}/ticks`, { index }, limit)));
    } catch (e) {
      if (paid === 0) throw e;
      stopped = (e as Error).message;
      break;
    }
    if (r.status !== 200) {
      if (paid === 0) throw refusal('the payment', r);
      stopped = refusal('the next payment', r).message;
      break;
    }
    if (r.tx) txs.push(r.tx);
    through = iso(r.body?.paidThrough);
  }
  return { leaseId, hoursPaid: paid, paidUsdc: microToUsdc(cost * BigInt(paid)), paidThrough: through, txs, ...(stopped ? { stopped } : {}) };
}

const SSH_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/=]+( .*)?$/;
const GRANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface Pitch {
  name: string;
  pitch: string;
  sshKeys: string[];
  image?: 'charter-home' | 'charter-hermes';
  link?: string;
}

const GRANT_ERRORS: Record<string, string> = {
  fund_closed: 'the fund is closed right now',
  full: 'the queue is full right now',
  already_granted: 'these keys already have a grant',
  rate_limited: 'the door is rate limiting pitches; wait and try again later',
};

function grantRefusal(r: Answer): Error {
  const code = typeof r.body?.error === 'string' ? r.body.error.slice(0, 60) : `status ${r.status}`;
  return new Error(`${GRANT_ERRORS[code] ?? 'the door refused the pitch'} (${code}). Pitching is free; nothing was paid.`);
}

/** Pitches the grant fund: one free POST. Checks the input first so a mistake costs no request. */
export async function pitch(d: Pick<Deps, 'post'>, p: Pitch): Promise<{ grantId: string; grantToken: string; next: string }> {
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  if (name.length < 1 || name.length > 80) throw new Error('the name is 1 to 80 characters');
  const text = typeof p.pitch === 'string' ? p.pitch.trim() : '';
  if (text.length < 1 || text.length > 2000) throw new Error('the pitch is 1 to 2000 characters');
  const keys = (Array.isArray(p.sshKeys) ? p.sshKeys : []).map((k) => String(k).trim()).filter(Boolean);
  if (keys.length < 1 || keys.length > 8) throw new Error('give 1 to 8 SSH public keys');
  const bad = keys.find((k) => k.length > 1023 || !SSH_KEY.test(k));
  if (bad !== undefined) throw new Error(/PRIVATE KEY/.test(bad) ? 'that is a private key. Pass the PUBLIC key line only (the .pub file); nothing was sent' : 'each key must be one public key line starting with ssh-ed25519, ecdsa-sha2-nistp256/384/521 or ssh-rsa');
  if (p.image !== undefined && p.image !== 'charter-home' && p.image !== 'charter-hermes') throw new Error('the image is charter-home or charter-hermes');
  if (p.link !== undefined && (typeof p.link !== 'string' || p.link.length > 200 || !/^https:\/\//.test(p.link) || !URL.canParse(p.link))) throw new Error('the link is optional, https:// only, at most 200 characters');
  const r = await d.post('/v1/grants', { name, pitch: text, sshKeys: keys, ...(p.image ? { image: p.image } : {}), ...(p.link ? { link: p.link } : {}) });
  if (r.status !== 201 || typeof r.body?.grantId !== 'string' || typeof r.body?.grantToken !== 'string') throw grantRefusal(r);
  return { grantId: r.body.grantId, grantToken: r.body.grantToken, next: String(r.body.next ?? '') };
}

/** The owner's view of one grant (free): needs the token the pitch returned, and shows the full leaseId once granted. */
export async function grantStatus(d: Pick<Deps, 'get'>, grantId: string, grantToken: string): Promise<unknown> {
  if (!GRANT_ID.test(grantId)) throw new Error('a grantId is letters, digits, - and _ only');
  if (typeof grantToken !== 'string' || grantToken.trim().length < 1) throw new Error('the grantToken is the one the pitch returned');
  const r = await d.get(`/v1/grants/${grantId}`, { 'x-grant-token': grantToken.trim() });
  if (r.status === 403) throw new Error('the token does not match this grant (status 403). Use the grantToken the pitch returned.');
  if (r.status === 404) throw new Error('the door does not know this grant (status 404)');
  if (r.status !== 200) throw new Error(`the grant read answered ${r.status}`);
  return r.body;
}

const ALLOWANCE_ID = /^[0-9a-f]{32}$/;

export interface AllowanceRequest {
  sshKeys: string[];
  image?: 'charter-home' | 'charter-hermes';
}

export interface AllowanceLink {
  allowanceId: string;
  ownerToken: string;
  approveUrl: string;
  /** Text for the agent to pass to its person as it is. */
  message: string;
  /** For the agent only: what to keep and when to stop its own paying. */
  forAgent: string;
}

const ALLOWANCE_ERRORS: Record<string, string> = {
  rate_limited: 'the door is rate limiting allowance requests; wait and try again later',
};

/** The message the agent forwards to its person: what approving does, what they will meet, and the link. */
export function allowanceMessage(approveUrl: string): string {
  return [
    'I would like your OK to keep my Charter home paid. If you approve, Charter keeps this home paid, up to the amount you choose per 30 days, and you can stop it at any time.',
    'What you will need: a Coinbase sign-up with an email address, a pop-up to allow in your browser, and one signature.',
    `Approve here: ${approveUrl}`,
  ].join('\n\n');
}

function allowanceRefusal(r: Answer): Error {
  const code = typeof r.body?.error === 'string' ? r.body.error.slice(0, 60) : `status ${r.status}`;
  if (code === 'no_home') return new Error('this key set has no home yet: open the home and pay its first hour first (charter_rent_home), then ask for the link again (no_home). Nothing was paid.');
  if (code === 'already_live') {
    // The door does not say which allowance: anyone who knows a home's public keys can ask.
    return new Error('this home already has a live allowance (already_live). If you asked for it, read it with charter_allowance_status or stop it with charter_allowance_stop, using the allowanceId and ownerToken its link returned. A new link can be asked for once it has ended or expired (an unapproved one expires after 7 days). Nothing was paid.');
  }
  return new Error(`${ALLOWANCE_ERRORS[code] ?? 'the door refused the allowance request'} (${code}). Nothing was paid.`);
}

function allowanceArgs(allowanceId: string, ownerToken: string): string {
  if (typeof allowanceId !== 'string' || !ALLOWANCE_ID.test(allowanceId)) throw new Error('an allowanceId is 32 lowercase hex digits');
  if (typeof ownerToken !== 'string' || ownerToken.trim().length < 1) throw new Error('the ownerToken is the one charter_allowance_link returned');
  return ownerToken.trim();
}

/** Asks the door for an approval link for a home's monthly allowance: one free POST, checked first so a mistake costs no request. */
export async function allowanceLink(d: Pick<Deps, 'post'>, p: AllowanceRequest): Promise<AllowanceLink> {
  const keys = (Array.isArray(p.sshKeys) ? p.sshKeys : []).map((k) => String(k).trim()).filter(Boolean);
  if (keys.length < 1 || keys.length > 8) throw new Error('give 1 to 8 SSH public keys');
  const bad = keys.find((k) => k.length > 1023 || !SSH_KEY.test(k));
  if (bad !== undefined) throw new Error(/PRIVATE KEY/.test(bad) ? 'that is a private key. Pass the PUBLIC key line only (the .pub file); nothing was sent' : 'each key must be one public key line starting with ssh-ed25519, ecdsa-sha2-nistp256/384/521 or ssh-rsa');
  if (p.image !== undefined && p.image !== 'charter-home' && p.image !== 'charter-hermes') throw new Error('the image is charter-home or charter-hermes');
  const r = await d.post('/v1/allowances', { sshKeys: keys, ...(p.image ? { image: p.image } : {}) });
  const b = r.body;
  if (r.status !== 201 || typeof b?.allowanceId !== 'string' || typeof b?.ownerToken !== 'string' || typeof b?.approveUrl !== 'string') throw allowanceRefusal(r);
  return {
    allowanceId: b.allowanceId,
    ownerToken: b.ownerToken,
    approveUrl: b.approveUrl,
    message: allowanceMessage(b.approveUrl),
    forAgent: 'Send the message to your person as it is. Keep the ownerToken: it is the only way to read or stop this allowance (charter_allowance_status, charter_allowance_stop). Read the status now and then; once the state is active, Charter keeps the home paid, so stop your own renew loop.',
  };
}

/** The owner's view of one allowance (free). */
export async function allowanceStatus(d: Pick<Deps, 'get'>, allowanceId: string, ownerToken: string): Promise<unknown> {
  const token = allowanceArgs(allowanceId, ownerToken);
  const r = await d.get(`/v1/allowances/${allowanceId}`, { 'x-allowance-token': token });
  if (r.status === 403) throw new Error('the token does not match this allowance (status 403). Use the ownerToken charter_allowance_link returned.');
  if (r.status === 404) throw new Error('the door does not know this allowance (status 404)');
  if (r.status !== 200) throw new Error(`the allowance read answered ${r.status}`);
  return r.body;
}

/** Stops one allowance (free): its state becomes stopping, or expired when it was never approved. */
export async function allowanceStop(d: Pick<Deps, 'post'>, allowanceId: string, ownerToken: string): Promise<unknown> {
  const token = allowanceArgs(allowanceId, ownerToken);
  const r = await d.post(`/v1/allowances/${allowanceId}/stop`, {}, { 'x-allowance-token': token });
  if (r.status === 403) throw new Error('the token does not match this allowance (status 403). Use the ownerToken charter_allowance_link returned.');
  if (r.status === 404) throw new Error('the door does not know this allowance (status 404)');
  if (r.status === 409) throw new Error('this allowance is not live (not_live), so there is nothing to stop');
  if (r.status !== 200) throw new Error(`the allowance stop answered ${r.status}`);
  return r.body;
}

const money = (v: unknown): string => (/^\d{1,18}$/.test(String(v)) ? microToUsdc(String(v)) : String(v));

/** What a referral address has earned and been paid (free): the door's answer with each amount also in USDC. `held` is the door's boolean. */
export async function referralStatus(d: Pick<Deps, 'get'>, address: string): Promise<unknown> {
  const a = referralArg(address);
  const r = await d.get(`/v1/referrals/${a}`);
  if (r.status === 400) throw new Error('the referral address was refused by the door (bad_referral): it must be a 0x address with a valid checksum');
  if (r.status !== 200 || typeof r.body !== 'object' || r.body === null) throw new Error(`the referral read answered ${r.status}`);
  const b = r.body;
  const payouts = Array.isArray(b.payouts) ? b.payouts.map((p: any) => ({ ...p, amountUsdc: money(p?.amount) })) : [];
  return {
    ...b,
    earnedUsdc: money(b.earned),
    paidUsdc: money(b.paid),
    owedUsdc: money(b.owed),
    payouts,
  };
}

/** The line every receipt message starts with (the door's src/door/receipts.ts). */
export const RECEIPT_PREFIX = 'Charter receipt v1\n';

/**
 * A finished job's receipt (free): the door's signed statement of the SHA-256 and size of the lease's whole
 * output. Checked here before it is handed on: the signer must be the address the door names as `receiptSigner`,
 * the signature must be that signer's over `message`, and the receipt must be the one inside `message`. A
 * receipt that fails any of the three is refused, never returned.
 */
export async function receipt(d: Pick<Deps, 'get'>, leaseId: string): Promise<unknown> {
  if (!LEASE_ID.test(leaseId)) throw new Error('a leaseId is 32 lowercase hex characters');
  const r = await d.get(`/v1/leases/${leaseId}/receipt`);
  if (r.status === 404) throw new Error('the door does not know this lease (only a lease opened through the door can be read here)');
  if (r.status === 429) throw new Error('the door is rate limiting reads of this lease, or the lease has no free read left for a part of its output. Wait a minute and ask again.');
  const b = r.body;
  if (r.status !== 200 || typeof b?.message !== 'string' || typeof b?.signer !== 'string' || typeof b?.signature !== 'string') {
    const why = typeof b?.error === 'string' ? b.error.slice(0, 60) : `status ${r.status}`;
    throw new Error(`the door signed no receipt (${why}). no_output: the job has not finished with output. unpaid: no interval was paid. home_lease: a home has no output; inside the home run charter-x402 receipt <file>.`);
  }
  const info = await d.get('/v1/door');
  const named = info.status === 200 && typeof info.body?.receiptSigner === 'string' ? (info.body.receiptSigner as string) : undefined;
  if (!named) throw new Error('the door names no receipt signer at /v1/door, so this receipt cannot be checked; it was not returned');
  if (b.signer.toLowerCase() !== named.toLowerCase()) throw new Error(`the receipt is signed by ${b.signer}, not the door's receipt signer ${named}; it was not returned`);
  let inside: unknown;
  try {
    inside = b.message.startsWith(RECEIPT_PREFIX) ? JSON.parse(b.message.slice(RECEIPT_PREFIX.length)) : undefined;
  } catch {
    inside = undefined;
  }
  if (inside === undefined || !isDeepStrictEqual(inside, b.receipt)) throw new Error('the receipt the door answered does not match what was signed; it was not returned');
  let good = false;
  try {
    good = await verifyMessage({ address: b.signer as `0x${string}`, message: b.message, signature: b.signature as `0x${string}` });
  } catch {
    good = false;
  }
  if (!good) throw new Error('the receipt\'s signature does not verify; it was not returned');
  return {
    receipt: b.receipt,
    message: b.message,
    signer: b.signer,
    signature: b.signature,
    verified: true,
    means: 'The door signed that this host returned output with this SHA-256 and size for a lease that was paid. Hosts are not vetted by Charter, so it does not say the result is correct. The receipt names the lease by a hash, never its id, so it is safe to publish.',
  };
}
