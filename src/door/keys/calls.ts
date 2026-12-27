// A paid tick by way of the door: the payment code runs here as it is, and each request that it makes is handed to the door, which sends it and reports the answer.
import { randomBytes } from 'node:crypto';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { DeadlinePassedError } from '../../errors.js';
import { HostError, type HostApi, type TickResult } from '../../tenant/host-api.js';
import {
  CapitalCapError, DepositPendingError, DepositTimeoutError, NotCheckedError, SentUncheckedError, TickAlreadyPaidError, UnexpectedPaymentError, VoucherKeptError,
} from '../pay/payer.js';
import { Answers } from './answers.js';
import { DEPOSIT_TICK_TIMEOUT_MS, HOST_TIMEOUT_MS } from '../pay/tick.js';

/** Why a tick was not paid, or not for a result: one name for each error of the payment code. */
export type Refused =
  | 'capital_cap' | 'unexpected_payment' | 'voucher_kept' | 'deposit_timeout' | 'deposit_pending' | 'already_paid' | 'not_checked' | 'sent_unchecked' | 'host_error' | 'no_answer';

/** How a tick ended. `cost` is what the door books for it, in micro-USDC. `status`: what the host answered. */
export interface Done {
  cost: string;
  result?: { paidIntervals: number; paidThrough: number; duplicate: boolean };
  refused?: Refused;
  status?: number;
}

/** What the door does next: sends this to the host within `ms` and reports what came back, or books how the tick ended. */
export type Next =
  | { send: { call: string; method: string; path: string; headers: Record<string, string>; body: string; ms: number } }
  | { done: Done };

/** What the door reports of a host's answer. `required`, `response`: its two x402 headers. */
export type Said = { status: number; required?: string; response?: string; body?: string } | { lost: true };

/** No report after this long is a connection that dropped. */
export const REPORT_MS = 70_000;
/** Ticks under way together. */
export const MAX_TICKS = 256;
/** How long what became of a call is kept for a report that comes late, and for how many calls. */
const KEEP_MS = 10 * 60_000;
const KEEP_CALLS = 4096;
/** A door that ran out of time says so a little before or after the time is over here. */
const CLOSE_MS = 500;

function later<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((yes, no) => ([resolve, reject] = [yes, no]));
  // A tick may end with nobody waiting for it.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

interface Tick {
  url: string;
  body: string;
  deadline: number | undefined;
  /** What the door waits for now. */
  next: ReturnType<typeof later<Next>>;
  calls: Call[];
  /** How long the door has had, over all its calls. */
  outside: number;
}

interface Call {
  /** What a report of this call is answered with, the first one or any other. */
  next: Promise<Next>;
  /** Takes the report. Undefined once there was one, or it is too late. */
  settle: ((said: Said) => void) | undefined;
}

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

function doneOf(answer: TickResult, index: number, cost: bigint): Done {
  const r = (typeof answer === 'object' && answer !== null ? answer : {}) as { paidIntervals?: unknown; paidThrough?: unknown; duplicate?: unknown };
  const paidIntervals = count(r.paidIntervals);
  const duplicate = r.duplicate === true;
  // The same check as the door's own (`tickAnswer` in server.ts): a host that does not say it counted the tick has failed it.
  if (!duplicate && (r.duplicate !== false || paidIntervals === undefined || paidIntervals <= index)) return { cost: String(cost), refused: 'host_error', status: 502 };
  return { cost: String(cost), result: { paidIntervals: paidIntervals ?? 0, paidThrough: count(r.paidThrough) ?? 0, duplicate } };
}

function refusalOf(e: unknown): Pick<Done, 'refused' | 'status'> {
  const why = e instanceof HostError ? ((e as Error).cause ?? e) : e;
  if (why instanceof CapitalCapError) return { refused: 'capital_cap' };
  if (why instanceof DepositPendingError) return { refused: 'deposit_pending' };
  if (why instanceof NotCheckedError || why instanceof DeadlinePassedError) return { refused: 'not_checked' };
  if (why instanceof DepositTimeoutError) return { refused: 'deposit_timeout' };
  if (why instanceof TickAlreadyPaidError) return { refused: 'already_paid', status: 402 };
  if (why instanceof VoucherKeptError) return { refused: 'voucher_kept', status: 402 };
  if (why instanceof SentUncheckedError) return { refused: 'sent_unchecked', status: 402 };
  if (why instanceof UnexpectedPaymentError) return { refused: 'unexpected_payment', status: 402 };
  if (why instanceof HostError) return { refused: 'host_error', status: why.status };
  // Out of time, or a connection that dropped.
  return { refused: 'no_answer' };
}

/** Whether a request to a host carries a deposit: the host then has longer. */
function deposits(headers: Headers): boolean {
  const payment = headers.get('payment-signature');
  if (payment === null) return false;
  try {
    return (decodePaymentSignatureHeader(payment) as unknown as { payload: { type?: unknown } }).payload.type === 'deposit';
  } catch {
    return false;
  }
}

/** The ticks under way, each with the call that the door has in hand. */
export class Desk {
  private readonly ticks = new Set<Tick>();
  private readonly calls = new Map<string, Call>();
  private readonly answers: Pick<Answers, 'get' | 'keep'>;
  private readonly timeoutMs: number;
  private readonly depositTimeoutMs: number;
  private readonly reportMs: number;

  constructor(private readonly o: { timeoutMs?: number; depositTimeoutMs?: number; reportMs?: number; now?: () => number; answers?: Pick<Answers, 'get' | 'keep'> } = {}) {
    this.answers = o.answers ?? new Answers(undefined, () => undefined, o.now ?? Date.now);
    this.timeoutMs = o.timeoutMs ?? HOST_TIMEOUT_MS;
    this.depositTimeoutMs = o.depositTimeoutMs ?? DEPOSIT_TICK_TIMEOUT_MS;
    this.reportMs = o.reportMs ?? REPORT_MS;
  }

  get open(): number {
    return this.ticks.size;
  }

  /**
   * Pays a tick by `api`, which is used for this one tick alone, so that all it has spent is what the tick cost. `url` is the host's
   * address. The answer: what the door has to do first; for a tick that has ended with a cost or a result, how it did, the same
   * each time. `busy`: this tick is under way already, or too many are.
   */
  start(q: { api: Pick<HostApi, 'tick' | 'spent' | 'booked'>; hostId: string; url: string; leaseId: string; index: number; deadline?: number }): Promise<Next> | 'busy' {
    const { api, hostId, leaseId, index } = q;
    const ended = this.ended(hostId, leaseId, index);
    if (ended) return Promise.resolve(ended);
    // As tick.ts writes them: this is how a request is known to be this tick's.
    const url = new URL(`${q.url.replace(/\/+$/, '')}/v1/leases/${leaseId}/ticks`).href;
    const body = JSON.stringify({ index });
    if (this.ticks.size >= MAX_TICKS || this.find(url, body)) return 'busy';
    const tick: Tick = { url, body, deadline: q.deadline, next: later(), calls: [], outside: 0 };
    this.ticks.add(tick);
    const first = tick.next.promise;
    let unkept: unknown;
    void (async () => {
      let done: Done;
      try {
        const answer = await api.tick(leaseId, index, q.deadline === undefined ? {} : { deadline: q.deadline });
        done = doneOf(answer, index, api.spent());
      } catch (e) {
        const refused = refusalOf(e);
        // The host's own words are not known here, so what was no refusal of a host is said here.
        if (refused.refused === 'no_answer') console.error(`charter-keys: tick ${index} of a lease ended without an answer: ${e instanceof Error ? e.name : 'unknown'}`);
        done = { cost: String(api.spent()), ...refused };
      }
      const booked = (): void => api.booked?.(leaseId, index);
      try {
        // On the disk before anybody is told, and only then booked here: a door that does not get it asks again.
        if (done.cost !== '0' || done.result) this.answers.keep(hostId, leaseId, index, done, booked);
        else booked();
      } catch (e) {
        unkept = e;
      }
      this.ticks.delete(tick);
      // What the door still has in hand comes too late.
      for (const call of tick.calls) call.settle = undefined;
      if (unkept === undefined) tick.next.resolve({ done });
      else tick.next.reject(unkept);
    })();
    return first;
  }

  /** How a tick ended, if it had a cost or a result and the door may not have booked it yet. */
  ended(hostId: string, leaseId: string, index: number): Next | undefined {
    const done = this.answers.get(hostId, leaseId, index);
    return done && { done };
  }

  /** What the door says of call `id`. Only its first word counts, and only in time; any other gets the same answer. Undefined: no such call. */
  report(id: string, said: Said): Promise<Next> | undefined {
    const call = this.calls.get(id);
    if (!call) return undefined;
    call.settle?.(said);
    return call.next;
  }

  /** The payment code's way to a host: hands the request to the door that asked for the tick, and waits for its report. */
  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const body = await req.text();
    const tick = this.find(req.url, body);
    if (!tick) throw new Error('a request to a host that belongs to no tick');
    const headers = Object.fromEntries(req.headers);
    const { pathname, search } = new URL(req.url);
    const at = Date.now();
    const left = tick.deadline === undefined ? Infinity : tick.deadline - (this.o.now ?? Date.now)();
    const ms = Math.max(1, Math.floor(Math.min((deposits(req.headers) ? this.depositTimeoutMs : this.timeoutMs) - tick.outside, left)));
    const id = randomBytes(16).toString('hex');
    const next = later<Next>();
    const call: Call = { next: next.promise, settle: undefined };
    let timer: NodeJS.Timeout | undefined;
    try {
      const said = await new Promise<Said>((resolve, reject) => {
        const out = (): void => reject(new Error('the call ended'));
        if (req.signal.aborted) return out();
        req.signal.addEventListener('abort', out, { once: true });
        timer = setTimeout(() => resolve({ lost: true }), this.reportMs);
        call.settle = (s) => {
          call.settle = undefined;
          // The door's time is over, and so is this code's own, or it will be in a moment: that one says how the tick ended.
          if ('lost' in s && Date.now() - at >= ms - CLOSE_MS) return;
          resolve(s);
        };
        this.remember(id, call);
        tick.calls.push(call);
        const now = tick.next;
        tick.next = next;
        now.resolve({ send: { call: id, method: req.method, path: pathname + search, headers, body, ms } });
      });
      if ('lost' in said) throw new TypeError('the connection dropped');
      return new Response(said.body === undefined || [204, 205, 304].includes(said.status) ? null : said.body, {
        status: said.status,
        headers: { ...(said.required === undefined ? {} : { 'payment-required': said.required }), ...(said.response === undefined ? {} : { 'payment-response': said.response }) },
      });
    } finally {
      clearTimeout(timer);
      call.settle = undefined;
      tick.outside += Date.now() - at;
    }
  };

  private find(url: string, body: string): Tick | undefined {
    for (const t of this.ticks) if (t.url === url && t.body === body) return t;
    return undefined;
  }

  private remember(id: string, call: Call): void {
    this.calls.set(id, call);
    setTimeout(() => this.calls.delete(id), KEEP_MS).unref();
    if (this.calls.size <= KEEP_CALLS) return;
    for (const [old, c] of this.calls) {
      if (c.settle === undefined) return void this.calls.delete(old);
    }
  }
}
