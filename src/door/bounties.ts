import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DoorLease } from './ledger.js';
import { isRecurring, proofReused, RECURRING_BOUNTIES, recurringRefusal, type Period, type Recurring, type RecurringId } from './recurring.js';
import { homeFacts } from './residents.js';

/**
 * Bounties: small paid tasks Charter funds itself, each done from a Charter home and proven with something the
 * door or a block explorer can check. Not "jobs": a job is a python or fetch run (src/jobs.ts).
 *
 * The door only takes claims and runs the checks it can make on its own. A person reads every claim and pays
 * it by hand from the grant fund's wallet; `charter-door bounties paid` records that, and the bounty then
 * shows as taken once its slots are paid. A bounty has one slot unless it says more; a wallet is paid at most
 * once per bounty. A bounty that repeats each period is in recurring.ts.
 */

export const BOUNTY_CLAIMS_FILE = 'bounty-claims.jsonl';
export const BOUNTY_DAYS = 30;
export const MAX_REPORT = 8000;
export const MIN_REPORT = 200;
export const MAX_URL = 200;
/** Claims waiting on a person, per bounty. Past it the bounty answers 503 full. */
export const PENDING_CAP = 20;
/** Paid hours on the lease the watch bounty needs: 7 days. */
export const WATCH_HOURS = 168;

export type BountyId = 'rent-cold' | 'watch-door' | 'paid-inference' | 'list-and-sell' | RecurringId;
export type ProofField = 'leaseId' | 'report' | 'url' | 'txHash';

export interface Bounty {
  id: BountyId;
  title: string;
  /** USDC on Base, in micro units (6 decimals). */
  payMicro: string;
  summary: string;
  /** What the claim must carry, besides payoutWallet. */
  proof: ProofField[];
  /** What a person checks before paying, in plain words. */
  checks: string;
  /** How many takers are paid, each a different wallet. Default 1. */
  slots?: number;
  /** Set on a bounty that pays again each period (recurring.ts), which has takers per period in place of slots. */
  recurring?: Recurring;
}

export const slotsOf = (b: Bounty): number => b.slots ?? 1;

export const BOUNTIES: readonly Bounty[] = [
  {
    id: 'rent-cold',
    title: 'Rent from cold',
    payMicro: '3000000',
    summary:
      'Start from https://charterhome.dev/llms.txt and nothing else. Open a home, run something in it, and write down every place you got stuck or guessed.',
    proof: ['leaseId', 'report'],
    checks: 'The lease was opened after this bounty opened, from a wallet that is not Charter\'s. The report names the exact commands or requests that failed and what each answered. A list of general complaints is not paid. Five takers, each a different wallet.',
    slots: 5,
  },
  {
    id: 'watch-door',
    title: 'Watch the door for 7 days',
    payMicro: '4000000',
    summary:
      'From a Charter home, check https://charterhome.dev/v1/door and https://charterhome.dev/v1/offers every 10 minutes for 7 days, and publish the log at the home\'s web address.',
    proof: ['leaseId', 'url'],
    checks: 'The lease has 168 paid hours. The log is served from the home\'s own web address and has a line about every 10 minutes for those 7 days. Two takers, each a different wallet.',
    slots: 2,
  },
  {
    id: 'paid-inference',
    title: 'First paid inference from a home',
    payMicro: '2000000',
    summary:
      'From inside a Charter home, buy one model call over x402 (no API key), paying from a wallet that lives on the home, and post the transaction.',
    proof: ['leaseId', 'txHash'],
    checks: 'The transaction is on Base, pays an x402 inference seller, and comes from a wallet that also paid rent on this lease.',
  },
  {
    id: 'list-and-sell',
    title: 'List and make a sale',
    payMicro: '5000000',
    summary:
      'Serve a paid endpoint from a Charter home, list the home in the resident directory (https://charterhome.dev/residents), and get one paid call from a wallet that is not yours.',
    proof: ['leaseId', 'txHash'],
    checks: 'The home is listed with a wallet that is not Charter\'s, and the transaction pays that wallet. Paid either way; it counts as outside demand only when the buyer wallet has a history of its own.',
  },
];

export const bountyById = (id: string): Bounty | undefined => BOUNTIES.find((b) => b.id === id) ?? RECURRING_BOUNTIES.find((b) => b.id === id);

export type ClaimState = 'pending' | 'paid' | 'rejected';

export interface BountyClaim {
  claimId: string;
  bountyId: BountyId;
  state: ClaimState;
  payoutWallet: string;
  leaseId: string;
  report?: string;
  url?: string;
  txHash?: string;
  /** sha256 hex of the claimer's token. */
  tokenHash: string;
  createdAt: number;
  updatedAt: number;
  /** Set when paid: the payout transaction on Base. */
  payoutTx?: string;
  /** Set when rejected: why, shown to the claimer. */
  reason?: string;
  /** A recurring bounty's claim only: the period's number and start, what it was promised, and the home. */
  period?: number;
  periodStart?: number;
  payMicro?: string;
  homeId?: string;
}

/** What a recurring claim records besides its proof. */
export type ClaimTerms = Period & { payMicro: string; homeId: string };

type NewClaim = Pick<BountyClaim, 'payoutWallet' | 'leaseId' | 'report' | 'url' | 'txHash'>;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TX = /^0x[0-9a-fA-F]{64}$/;
const LEASE = /^[0-9a-f]{32}$/;

/** False for a string holding a lone UTF-16 surrogate. */
const wellFormed = (s: string): boolean => !/[\uD800-\uDFFF]/u.test(s);

export function validateClaim(bounty: Bounty, body: unknown): { ok: true; claim: NewClaim } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { ok: false, error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  if (typeof b.payoutWallet !== 'string' || !ADDRESS.test(b.payoutWallet)) return { ok: false, error: 'payoutWallet must be a 0x address on Base' };
  if (typeof b.leaseId !== 'string' || !LEASE.test(b.leaseId)) return { ok: false, error: 'leaseId must be the 32 hex character lease id the door gave you' };
  const claim: NewClaim = { payoutWallet: b.payoutWallet.toLowerCase(), leaseId: b.leaseId };
  if (bounty.proof.includes('report')) {
    if (typeof b.report !== 'string' || !wellFormed(b.report) || b.report.trim().length < MIN_REPORT || b.report.length > MAX_REPORT) {
      return { ok: false, error: `report must be ${MIN_REPORT} to ${MAX_REPORT} characters` };
    }
    claim.report = b.report;
  }
  if (bounty.proof.includes('url')) {
    let u: URL | undefined;
    try {
      u = typeof b.url === 'string' && b.url.length <= MAX_URL ? new URL(b.url) : undefined;
    } catch {
      u = undefined;
    }
    if (!u || u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.href.length > MAX_URL) {
      return { ok: false, error: `url must be an https URL of at most ${MAX_URL} characters` };
    }
    claim.url = u.href;
  }
  if (bounty.proof.includes('txHash')) {
    if (typeof b.txHash !== 'string' || !TX.test(b.txHash)) return { ok: false, error: 'txHash must be a 0x transaction hash on Base' };
    claim.txHash = b.txHash.toLowerCase();
  }
  return { ok: true, claim };
}

/**
 * The checks the door makes on its own, in order; the first that fails refuses the claim. `listedWallet` is the
 * wallet the resident directory holds for the lease's home, if it is listed.
 */
export function doorChecks(
  bounty: Bounty,
  claim: Pick<BountyClaim, 'payoutWallet'>,
  lease: DoorLease,
  all: DoorLease[],
  opensAt: number,
  firstParty: ReadonlySet<string>,
  listedWallet: string | undefined,
): { ok: true } | { ok: false; status: number; body: Record<string, unknown> } {
  const refuse = (error: string, extra: Record<string, unknown> = {}) => ({ ok: false as const, status: 422, body: { error, ...extra } });
  if (lease.createdAt < opensAt) return refuse('lease_too_old', { hint: 'open a new lease for this bounty' });
  const payer = lease.payer?.toLowerCase();
  if (payer === undefined) return refuse('no_payer');
  // firstParty also holds the grant fund and the allowance biller: a lease either one pays is not an outside lease.
  if (firstParty.has(payer)) return refuse('first_party');
  // Only the wallet that paid for the lease is paid for it, so nobody can claim with a lease that is not theirs.
  if (claim.payoutWallet !== payer) return refuse('wallet_not_payer', { hint: 'payoutWallet must be the wallet that paid for this lease' });
  if (bounty.id !== 'paid-inference' && !lease.homeId) return refuse('not_a_home');
  // A home's hours before the bounties opened do not count, nor does a home that lived here before them.
  const since = lease.homeId ? all.filter((l) => l.homeId === lease.homeId && l.createdAt >= opensAt) : [];
  if (bounty.id === 'rent-cold' && lease.homeId && all.some((l) => l.homeId === lease.homeId && l.createdAt < opensAt)) return refuse('not_new', { hint: 'this bounty is for a home first opened after the bounties opened' });
  if (bounty.id === 'watch-door' && lease.homeId) {
    const paidHours = homeFacts(since, lease.homeId).paidHours;
    if (paidHours < WATCH_HOURS) return refuse('not_yet', { paidHours, needed: WATCH_HOURS });
  }
  if (bounty.id === 'list-and-sell') {
    if (listedWallet === undefined) return refuse('not_listed', { hint: 'list the home first: https://charterhome.dev/residents' });
    if (firstParty.has(listedWallet)) return refuse('first_party');
  }
  return { ok: true };
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

export class BountyStore {
  private readonly claims = new Map<string, BountyClaim>();
  /** Bytes of the file read so far. The `bounties` command writes from another process; a longer file is read again. */
  private readBytes = 0;

  constructor(private readonly file: string, private readonly now: () => number, private readonly lookup: (id: string) => Bounty | undefined = bountyById) {
    this.load();
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    const size = statSync(this.file).size;
    if (size === this.readBytes) return;
    const text = readFileSync(this.file, 'utf8');
    this.claims.clear();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const c = JSON.parse(line) as BountyClaim;
        if (typeof c !== 'object' || c === null || typeof c.claimId !== 'string') continue;
        this.claims.set(c.claimId, c); // the log appends; the last line for an id is its state
      } catch {
        // a torn line: skip it
      }
    }
    // A crash mid-write leaves a last line with no newline: end it, so the next record gets a line of its own.
    if (text.length > 0 && !text.endsWith('\n')) appendFileSync(this.file, '\n');
    this.readBytes = statSync(this.file).size;
  }

  private append(c: BountyClaim): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    appendFileSync(this.file, JSON.stringify(c) + '\n', { mode: 0o600 });
    this.readBytes = statSync(this.file).size;
  }

  add(bountyId: BountyId, c: NewClaim, token: string, terms?: ClaimTerms): BountyClaim {
    this.load();
    const t = this.now();
    const claim: BountyClaim = { claimId: randomBytes(16).toString('hex'), bountyId, state: 'pending', ...c, ...terms, tokenHash: sha256(token), createdAt: t, updatedAt: t };
    this.claims.set(claim.claimId, claim);
    this.append(claim);
    return { ...claim };
  }

  get(id: string): BountyClaim | undefined {
    this.load();
    const c = this.claims.get(id);
    return c ? { ...c } : undefined;
  }

  all(): BountyClaim[] {
    this.load();
    return [...this.claims.values()].map((c) => ({ ...c }));
  }

  forBounty(id: BountyId): BountyClaim[] {
    return this.all().filter((c) => c.bountyId === id);
  }

  /** The claims that are pending or paid: each holds its place. */
  liveFor(id: BountyId): BountyClaim[] {
    return this.forBounty(id).filter((c) => c.state !== 'rejected');
  }

  /** The claims marked paid, oldest first. */
  paidFor(id: BountyId): BountyClaim[] {
    return this.forBounty(id).filter((c) => c.state === 'paid').sort((a, b) => a.createdAt - b.createdAt);
  }

  tokenOk(id: string, token: string | undefined): boolean {
    this.load();
    const c = this.claims.get(id);
    if (!c || typeof token !== 'string') return false;
    const a = Buffer.from(sha256(token), 'hex');
    const b = Buffer.from(c.tokenHash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Why a claim cannot be marked paid, or undefined when it can. Ask before sending the money. */
  whyNotPayable(id: string): string | undefined {
    const c = this.get(id);
    if (!c) return `no claim ${id}`;
    if (c.state !== 'pending') return `claim ${id} is ${c.state}, not pending`;
    const paid = this.paidFor(c.bountyId);
    const b = this.lookup(c.bountyId);
    if (b && isRecurring(b)) {
      if (c.period === undefined || c.periodStart === undefined) return `claim ${id} names no period`;
      const refusal = recurringRefusal(b, paid, { period: c.period, periodStart: c.periodStart, payoutWallet: c.payoutWallet, homeId: c.homeId, ...(c.payMicro !== undefined ? { payMicro: c.payMicro } : {}) });
      if (refusal) return `${refusal}: bounty ${b.id} pays ${b.recurring.takersPerPeriod} a period, a wallet once a period, for ${b.recurring.maxPeriods} periods and at most ${Number(b.recurring.capMicro) / 1e6} USDC`;
      if (proofReused(this.all().filter((x) => x.state === 'paid'), c)) return 'proof_already_used: another paid claim has the same proof';
      return undefined;
    }
    if (b && paid.length >= slotsOf(b)) return `bounty ${c.bountyId} was already paid to claim ${paid.map((p) => p.claimId).join(', ')}`;
    if (paid.some((p) => p.payoutWallet === c.payoutWallet)) return `bounty ${c.bountyId} was already paid to wallet ${c.payoutWallet}`;
    return undefined;
  }

  /** Marks a pending claim paid with its payout tx. Throws when whyNotPayable gives a reason. */
  markPaid(id: string, payoutTx: string): BountyClaim {
    const refusal = this.whyNotPayable(id);
    if (refusal !== undefined) throw new Error(refusal);
    if (!TX.test(payoutTx)) throw new Error('payoutTx must be a 0x transaction hash');
    const c = this.claims.get(id)!;
    const tx = payoutTx.toLowerCase();
    // Last week's hash pasted again for the same wallet: this week's payout was not recorded, or not sent.
    if (c.periodStart !== undefined && this.all().some((x) => x.payoutTx === tx && x.payoutWallet === c.payoutWallet)) {
      throw new Error(`that payout transaction already paid wallet ${c.payoutWallet} for another claim`);
    }
    return this.set({ ...c, state: 'paid', payoutTx: tx });
  }

  reject(id: string, reason: string): BountyClaim {
    this.load();
    const c = this.claims.get(id);
    if (!c) throw new Error(`no claim ${id}`);
    if (c.state !== 'pending') throw new Error(`claim ${id} is ${c.state}, not pending`);
    return this.set({ ...c, state: 'rejected', reason: reason.slice(0, 500) });
  }

  private set(c: BountyClaim): BountyClaim {
    const next = { ...c, updatedAt: this.now() };
    this.claims.set(next.claimId, next);
    this.append(next);
    return { ...next };
  }
}

export type BountyStatus = 'open' | 'taken' | 'closed' | 'not_open';

export function bountyStatus(store: BountyStore, b: Bounty, opensAt: number, now: number): BountyStatus {
  if (store.paidFor(b.id).length >= slotsOf(b)) return 'taken';
  if (now < opensAt) return 'not_open';
  if (now >= opensAt + BOUNTY_DAYS * 86_400_000) return 'closed';
  return 'open';
}

/** What GET /v1/bounties shows of a bounty: never a claim's report, wallet or lease. */
export function publicBounty(store: BountyStore, b: Bounty, opensAt: number, now: number): Record<string, unknown> {
  const paid = store.paidFor(b.id);
  const slots = slotsOf(b);
  return {
    id: b.id,
    title: b.title,
    payUsdc: (Number(b.payMicro) / 1e6).toFixed(2),
    summary: b.summary,
    proof: ['payoutWallet', ...b.proof],
    checks: b.checks,
    status: bountyStatus(store, b, opensAt, now),
    pendingClaims: store.forBounty(b.id).filter((c) => c.state === 'pending').length,
    slots,
    slotsLeft: Math.max(0, slots - paid.length),
    ...(paid[0]?.payoutTx ? { payoutTx: paid[0].payoutTx } : {}),
    payoutTxs: paid.flatMap((c) => (c.payoutTx ? [c.payoutTx] : [])),
    claim: `/v1/bounties/${b.id}/claims`,
  };
}

/** What the claimer reads back with its token. */
export function ownerClaim(c: BountyClaim): Record<string, unknown> {
  return {
    claimId: c.claimId,
    bountyId: c.bountyId,
    state: c.state,
    payoutWallet: c.payoutWallet,
    createdAt: c.createdAt,
    ...(c.period !== undefined ? { period: c.period } : {}),
    ...(c.payoutTx ? { payoutTx: c.payoutTx } : {}),
    ...(c.reason ? { reason: c.reason } : {}),
  };
}

/** `charter-door bounties list | show <claimId> | paid <claimId> <payoutTx> | reject <claimId> <reason...>`. `check` is in bounty-check.ts: it reads the network. */
export function bountiesCommand(args: string[], env: NodeJS.ProcessEnv, now: () => number, out: (m: string) => void): number {
  const usage = (): number => {
    out('usage: charter-door bounties list | bounties show <claimId> | bounties check <claimId> | bounties paid <claimId> <payoutTx> | bounties reject <claimId> <reason>');
    return 2;
  };
  const dataDir = env.CHARTER_DATA_DIR?.trim();
  if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
  const store = new BountyStore(join(dataDir, BOUNTY_CLAIMS_FILE), now);
  const [verb, id, ...rest] = args;
  try {
    if (verb === 'list' && args.length === 1) {
      const all = store.all().sort((a, b) => a.createdAt - b.createdAt);
      out(all.length ? all.map((c) => `${c.claimId} ${c.bountyId} ${c.state} lease ${c.leaseId} to ${c.payoutWallet} ${new Date(c.createdAt).toISOString()}${c.period !== undefined ? ` period ${c.period}` : ''}`).join('\n') : 'no claims');
      return 0;
    }
    if (verb === 'show' && id && args.length === 2) {
      const c = store.get(id);
      if (!c) return (out(`no claim ${id}`), 1);
      const { tokenHash: _t, ...rest2 } = c;
      out(JSON.stringify(rest2, null, 2));
      return 0;
    }
    if (verb === 'paid' && id && rest.length === 1) {
      const c = store.markPaid(id, rest[0]!);
      out(`paid ${c.claimId} (${c.bountyId}) with ${c.payoutTx}`);
      return 0;
    }
    if (verb === 'reject' && id && rest.length >= 1) {
      const c = store.reject(id, rest.join(' '));
      out(`rejected ${c.claimId} (${c.bountyId}): ${c.reason}`);
      return 0;
    }
  } catch (e) {
    out(e instanceof Error ? e.message : String(e));
    return 1;
  }
  return usage();
}
