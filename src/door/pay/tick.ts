// A host's lease API as the door calls it: signed requests, a time limit on each, and what a paid tick cost.
import { decodePaymentResponseHeader } from '@x402/core/http';
import { signDoorRequest } from '../../door-auth.js';
import { DeadlinePassedError, MIN_SEND_MS, SendTimeoutError } from '../../errors.js';
import { HostError, type HostApi, type OpenResult, type OutputPart, type TickResult } from '../../tenant/host-api.js';
import type { JobSpec, Lease, Micro, Offer } from '../../types.js';
import type { HostQueue } from '../host-queue.js';
import type { TickId } from '../tick-ranges.js';
import { DepositTimeoutError, NotCheckedError, SentUncheckedError, TickAlreadyPaidError, UnexpectedPaymentError, VoucherKeptError, type DoorPayer } from './payer.js';

/** A host call's default time limit. */
export const HOST_TIMEOUT_MS = 30_000;
/** A tick that carries a deposit: the facilitator puts the deposit on chain before the host answers. */
export const DEPOSIT_TICK_TIMEOUT_MS = 60_000;
/** The most output parts the door reads of one lease (171 parts of 48 KiB: 8 MiB, the host's own output bound). */
export const MAX_OUTPUT_PARTS = 171;

/** What a paid call tells its time limit while it runs. */
interface Clock {
  /** The call carries a deposit: the host has `longMs` from the start instead. */
  extend: () => void;
  /** The door's own check begins (true) or ends (false): meanwhile the host's time stands still. `sends`: it said yes, to the call's first voucher. */
  checking: (on: boolean, sends?: boolean) => void;
}

/**
 * `fn` with `ms` to answer, else SendTimeoutError; its signal is aborted then, so nothing more is sent. `paid`, for a call
 * that pays: `hook` receives its Clock. What the door's own checks take is not the host's: they have `ms` of their own in
 * all, and the host's limit moves on by what they took. `leftMs`, what the caller's deadline leaves, bounds everything: when
 * a check that would let the call's first voucher out ends with less than MIN_SEND_MS of it, the call ends as NotCheckedError
 * and nothing is sent. After any other check the call goes on: a refusal, or a voucher already sent, is its caller's to book.
 */
async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>, paid?: { longMs: number; leftMs?: number; hook: (clock: Clock) => void }): Promise<T> {
  const ac = new AbortController();
  const start = Date.now();
  const end = paid?.leftMs === undefined ? Infinity : start + paid.leftMs;
  let timer: NodeJS.Timeout | undefined;
  let fail!: (e: Error) => void;
  const timeout = new Promise<never>((_, reject) => (fail = reject));
  /** The host's limit, what the door's checks have taken so far, and when the one running now began. */
  let limit = ms;
  let checked = 0;
  let since: number | undefined;
  let over = false;
  const stop = (e: Error): void => {
    clearTimeout(timer);
    fail(e);
    ac.abort();
  };
  const arm = (): void => {
    clearTimeout(timer);
    const until = since === undefined ? start + checked + limit : since + ms - checked;
    timer = setTimeout(() => stop(new SendTimeoutError()), Math.max(0, Math.min(until, end) - Date.now()));
  };
  arm();
  paid?.hook({
    extend: () => {
      if (over) return;
      limit = paid.longMs;
      arm();
    },
    checking: (on, sends = false) => {
      if (over || on === (since !== undefined)) return;
      if (on) since = Date.now();
      else {
        checked += Date.now() - since!;
        since = undefined;
        if (sends && end - Date.now() < MIN_SEND_MS) return stop(new NotCheckedError());
      }
      arm();
    },
  });
  try {
    return await Promise.race([fn(ac.signal), timeout]);
  } finally {
    over = true;
    clearTimeout(timer);
  }
}

interface Answer {
  status: number;
  body: unknown;
  /** Why the host's facilitator refused to settle the payment, when the answer says (settleReasonOfAnswer). */
  reason?: string;
}

/**
 * The facilitator's reason for a failed settlement, from the PAYMENT-RESPONSE header of a host's answer. The
 * x402 middleware answers a failed settlement 402 with an empty body, so this header is the only place the
 * reason is. Only a plain code is taken (letters, digits, `_`, `-`, `.`, `:`, up to 120): it is logged and shown.
 */
export function settleReasonOfAnswer(header: string | null): string | undefined {
  if (!header) return undefined;
  try {
    const r = decodePaymentResponseHeader(header) as { success?: unknown; errorReason?: unknown };
    return r.success !== true && typeof r.errorReason === 'string' && /^[A-Za-z0-9_.:-]{1,120}$/.test(r.errorReason) ? r.errorReason : undefined;
  } catch {
    return undefined;
  }
}

function hostErrorOf(a: Answer): HostError {
  const e = (a.body as { error?: unknown } | null)?.error;
  return new HostError(a.status, typeof e === 'string' ? e : (a.reason ?? 'unknown'), a.body);
}

const ok = (a: Answer): boolean => a.status >= 200 && a.status < 300;

/**
 * A host's lease API over HTTPS. Every call is signed as the door's (`signDoorRequest`) over exactly the
 * path and body it sends. Opens, status and output reads are free and go straight out; a tick is paid
 * through `payer.paidFetch` at `tickPrice` (default the offer's), one per host at a time through `queue`.
 *
 * `spent()` is measured from the door's channel record, not the status: a tick costs what the record's
 * charged amount moved during it (a host may settle and answer non-2xx), or its full price when it times out
 * (it may have been paid). A tick index that cost anything is never sent again. Non-2xx throws HostError; a 402 the door will not pay throws
 * HostError(402, 'unexpected_payment'), which costs the tick's whole price when the host had already been sent a
 * voucher in that call (VoucherKeptError). A tick that carries a deposit may run `depositTimeoutMs` (default
 * DEPOSIT_TICK_TIMEOUT_MS) instead of `timeoutMs`, and times out as DepositTimeoutError. NotCheckedError: the door
 * could not check the voucher, so signed none; the same index may be sent again.
 */
export function httpHostApi(
  o: Offer,
  d: { payer: DoorPayer; queue: HostQueue; tickPrice?: Micro; timeoutMs?: number; depositTimeoutMs?: number; now?: () => number; fetch?: typeof fetch },
): HostApi {
  const now = d.now ?? Date.now;
  const timeoutMs = d.timeoutMs ?? HOST_TIMEOUT_MS;
  const depositTimeoutMs = d.depositTimeoutMs ?? DEPOSIT_TICK_TIMEOUT_MS;
  const price = d.tickPrice ?? o.tickPrice;
  const base = o.url.replace(/\/+$/, '');
  const free = d.fetch ?? fetch;
  // Ticks run one at a time per host (the queue), so one flag serves the tick in flight.
  let depositing = false;
  let clock: Clock | undefined;
  let unanswered = false;
  /** A voucher for the tick in flight has left the door. */
  let sent = false;
  /** The tick whose voucher is being checked. A call that timed out may still end after the next one began: it speaks for its own tick only. */
  let checking: TickId | undefined;
  let current: TickId = { lease: '', index: 0 };
  const paid = d.payer.paidFetch(o, price, () => {
    depositing = true;
    clock?.extend();
  }, () => {
    unanswered = true;
  }, { tick: () => current, onSent: (tick) => {
    if (tick === current) sent = true;
  }, onChecking: (tick, on, yes) => {
    if (on && tick === current) checking = tick;
    else if (!on && tick === checking) checking = undefined;
    else return;
    clock?.checking(on, yes === true && !sent);
  } });
  let spent: Micro = 0n;
  const counted = new Set<string>();
  /** Per tick that had a cost, what writes it down as booked (`booked`). */
  const toKeep = new Map<string, () => void>();

  /** How long a call may take: the default, capped by its deadline. Too close to the deadline, it is not sent. */
  const budget = (deadline: number | undefined): number => {
    if (deadline === undefined) return timeoutMs;
    const left = deadline - now();
    if (left < MIN_SEND_MS) throw new DeadlinePassedError();
    return Math.min(timeoutMs, left);
  };

  async function send(method: 'GET' | 'POST', path: string, body: unknown, f: typeof fetch, deadline?: number, hook?: (clock: Clock) => void): Promise<Answer> {
    const ms = budget(deadline);
    const leftMs = deadline === undefined ? undefined : deadline - now();
    const url = new URL(base + path);
    const text = body === undefined ? '' : JSON.stringify(body);
    const auth = await signDoorRequest(d.payer.account, url.origin, method, url.pathname + url.search, text, now());
    const headers = { ...auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
    return withTimeout(ms, async (signal) => {
      const res = await f(url, { method, headers, signal, ...(body === undefined ? {} : { body: text }) });
      const raw = await res.text();
      let parsed: unknown = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Not JSON: kept as text.
      }
      const reason = res.status >= 400 ? settleReasonOfAnswer(res.headers.get('payment-response')) : undefined;
      if (reason !== undefined) console.error(`charter-door: host ${o.hostId} did not settle a payment on ${path}: ${reason}`);
      return { status: res.status, body: parsed, ...(reason === undefined ? {} : { reason }) };
    }, hook && { longMs: depositTimeoutMs, ...(leftMs === undefined ? {} : { leftMs }), hook });
  }

  const call = async (method: 'GET' | 'POST', path: string, body?: unknown, deadline?: number): Promise<unknown> => {
    const a = await send(method, path, body, free, deadline);
    if (!ok(a)) throw hostErrorOf(a);
    return a.body;
  };

  const part = async (leaseId: string, n: number): Promise<OutputPart> => {
    // Past MAX_OUTPUT_PARTS a lease's output is not read: no host makes the door fetch without end.
    if (n >= MAX_OUTPUT_PARTS) throw new HostError(404, 'not_found');
    return (await call('GET', `/v1/leases/${leaseId}/output/${n}`)) as OutputPart;
  };

  return {
    open: async (job: JobSpec) => (await call('POST', '/v1/leases', { job })) as OpenResult,
    tick: async (leaseId, index, opts) => {
      const key = `${leaseId}:${index}`;
      const deadline = opts?.deadline;
      return d.queue.run(o.hostId, deadline, async (): Promise<TickResult> => {
        if (counted.has(key)) throw new HostError(409, 'duplicate');
        // The cost is what the channel record moved, whatever the status: a host may settle and still answer 500.
        // Less what a look at the chain moved meanwhile: that was booked by itself.
        const charged = (): Promise<Micro> => (d.payer.chargedByTicks ?? d.payer.charged)(o.hostId);
        const before = await charged();
        const tick: TickId = { lease: leaseId, index };
        let ahead: Micro;
        try {
          ahead = d.payer.bookedOf?.(o.hostId, tick).ahead ?? 0n;
        } catch (e) {
          // The door's own records do not read, or cannot be written: nothing is asked of the host, and it is not to blame.
          console.error(`charter-door: the booked totals of host ${o.hostId} do not read, so nothing is signed: ${e instanceof Error ? e.message : String(e)}`);
          throw new NotCheckedError();
        }
        const settle = async (): Promise<void> => {
          const moved = (await charged()) - before;
          if (moved > 0n) {
            // An earlier attempt that was booked in full, and is charged only now, is not booked again.
            if (moved > ahead) spent += moved - ahead;
            counted.add(key);
          }
        };
        /** The price, less what is booked for this tick already. */
        const inFull = (): Micro => {
          const booked = d.payer.bookedOf?.(o.hostId, tick).all ?? 0n;
          return booked < price ? price - booked : 0n;
        };
        const spentBefore = spent;
        /** The tick has ended with its cost. `full`: that is for all that was signed for it, not only for what the host said it charged. */
        const note = (full: boolean): void => {
          if (!full && spent === spentBefore) return;
          const keep = d.payer.noteBooked?.(o.hostId, tick, { cost: spent - spentBefore, full });
          if (keep) toKeep.set(key, keep);
        };
        let a: Answer;
        depositing = false;
        unanswered = false;
        sent = false;
        checking = undefined;
        current = tick;
        try {
          a = await send('POST', `/v1/leases/${leaseId}/ticks`, { index }, paid, deadline, (x) => (clock = x));
          clock = undefined;
        } catch (e) {
          clock = undefined;
          // Nothing was signed for this tick now, so it cost nothing: what the record moved here was booked before (`tickVoucher`).
          if (e instanceof NotCheckedError || (e instanceof SendTimeoutError && checking && !sent)) throw new NotCheckedError();
          if (e instanceof SendTimeoutError) {
            // No answer, so no record of a charge: it may have been paid.
            const cost = inFull();
            spent += cost;
            counted.add(key);
            note(true);
            throw Object.assign(depositing ? new DepositTimeoutError() : e, { cost });
          } else {
            const was = spent;
            let full = unanswered;
            await settle();
            // Sent and never answered (the connection dropped): as with a timeout, it may have been paid.
            if (unanswered) {
              spent += inFull();
              counted.add(key);
            }
            // Paid by an earlier attempt, as this one found out: booked now, once, in full. The same for a voucher the host
            // was sent in this call and may still claim, whatever it says it charged, or when a check then gave no yes.
            if (e instanceof TickAlreadyPaidError || e instanceof VoucherKeptError || e instanceof SentUncheckedError) {
              const due = inFull();
              if (spent < was + due) spent = was + due;
              counted.add(key);
              full = true;
            }
            note(full);
          }
          if (e instanceof TickAlreadyPaidError) throw Object.assign(new HostError(402, 'already_paid'), { cause: e });
          if (e instanceof UnexpectedPaymentError) throw Object.assign(new HostError(402, 'unexpected_payment'), { cause: e });
          throw e;
        }
        await settle();
        const r = a.body as Partial<TickResult> | null;
        // Counted by the host, whatever it said of the charge: the renter pays for it.
        note(ok(a) && r?.duplicate === false && Number.isSafeInteger(r.paidIntervals) && r.paidIntervals! > index);
        if (!ok(a)) throw hostErrorOf(a);
        return a.body as TickResult;
      }, now);
    },
    // Free and unqueued: `priority` has nothing to jump. A deadline still bounds the read.
    status: async (leaseId, opts) => ((await call('GET', `/v1/leases/${leaseId}`, undefined, opts?.deadline)) as { lease: Lease }).lease,
    web: async (leaseId, on) => void (await call('POST', `/v1/leases/${leaseId}/web`, { web: on })),
    sleep: async (leaseId, ask) => ((await call('POST', `/v1/leases/${leaseId}/sleep`, ask)) as { lease: Lease }).lease,
    wake: async (leaseId) => ((await call('POST', `/v1/leases/${leaseId}/wake`, {})) as { lease: Lease }).lease,
    outputPart: part,
    output: async (leaseId) => {
      const first = await part(leaseId, 0);
      if (!Number.isSafeInteger(first.parts) || first.parts > MAX_OUTPUT_PARTS) throw new HostError(502, 'too_many_parts');
      const chunks = [Buffer.from(first.data, 'base64')];
      for (let n = 1; n < first.parts; n++) chunks.push(Buffer.from((await part(leaseId, n)).data, 'base64'));
      return Buffer.concat(chunks);
    },
    spent: () => spent,
    booked(leaseId, index) {
      const key = `${leaseId}:${index}`;
      toKeep.get(key)?.();
      toKeep.delete(key);
    },
  };
}
