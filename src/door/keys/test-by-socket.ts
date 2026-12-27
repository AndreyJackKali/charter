// For tests: `host-http.js` with each paid tick by way of a key program's socket. calls.test.ts puts it in the place of the real one under host-http.test.ts.
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DeadlinePassedError, SendTimeoutError } from '../../errors.js';
import { HostError, type HostApi } from '../../tenant/host-api.js';
import * as real from '../host-http.js';
import { SentUncheckedError } from '../pay/payer.js';
import { Desk, type Done, type Next, type Said } from './calls.js';
import { listenOn, tickRoutes } from './server.js';
import { ask } from './test-door.js';

export * from '../host-http.js';

const sockets = mkdtempSync('/tmp/ck-');
process.on('exit', () => rmSync(sockets, { recursive: true, force: true }));
let made = 0;
/** How many ticks went over a socket: calls.test.ts asks, so that none of them can go the old way unseen. */
export const went = { ticks: 0 };

type PayerOptions = Parameters<typeof real.doorPayer>[0];
type Out = { desks: Set<Desk>; base: typeof fetch };
const outs = new WeakMap<object, Out>();

export function doorPayer(o: PayerOptions): real.DoorPayer {
  const out: Out = { desks: new Set(), base: o.fetch ?? fetch };
  const payer = real.doorPayer({
    ...o,
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const body = await req.clone().text();
      for (const desk of out.desks) if ((desk as unknown as { find(u: string, b: string): unknown }).find(req.url, body)) return desk.fetch(req);
      return out.base(req);
    },
  });
  outs.set(payer, out);
  return payer;
}

/** The error that the payment code ended with, from its name and what the host had answered. */
function errorOf({ refused, status, cost }: Done, last: Said | undefined, hostId: string, deadline: boolean): Error {
  switch (refused!) {
    case 'capital_cap': return new real.CapitalCapError(hostId);
    case 'deposit_pending': return new real.DepositPendingError(hostId);
    case 'deposit_timeout': return new real.DepositTimeoutError();
    case 'not_checked': return deadline ? new DeadlinePassedError() : new real.NotCheckedError();
    case 'already_paid': return new HostError(status!, status === 409 ? 'duplicate' : 'already_paid');
    case 'unexpected_payment': return Object.assign(new HostError(402, 'unexpected_payment'), { cause: new real.UnexpectedPaymentError() });
    case 'voucher_kept': return Object.assign(new HostError(402, 'unexpected_payment'), { cause: new real.VoucherKeptError() });
    case 'sent_unchecked': return Object.assign(new HostError(402, 'unexpected_payment'), { cause: new SentUncheckedError() });
    case 'no_answer': return Object.assign(new SendTimeoutError(), { cost: BigInt(cost) });
    case 'host_error': {
      const said = last && 'status' in last ? last : undefined;
      let body: unknown = said?.body;
      try {
        body = JSON.parse(said?.body ?? '');
      } catch {
        // Not JSON: kept as text.
      }
      const error = (body as { error?: unknown } | null)?.error;
      return new HostError(status!, typeof error === 'string' ? error : (real.settleReasonOfAnswer(said?.response ?? null) ?? 'unknown'), body);
    }
  }
}

export function httpHostApi(...[o, d]: Parameters<typeof real.httpHostApi>): HostApi {
  const out = outs.get(d.payer);
  const free = real.httpHostApi(o, d);
  if (!out) return free;
  const desk = new Desk({ ...(d.timeoutMs === undefined ? {} : { timeoutMs: d.timeoutMs }), ...(d.depositTimeoutMs === undefined ? {} : { depositTimeoutMs: d.depositTimeoutMs }), ...(d.now ? { now: d.now } : {}) });
  out.desks.add(desk);
  const socket = join(sockets, `${++made}.sock`);
  const listening = listenOn(socket, tickRoutes({ desk, check: () => o, api: (offer, tickPrice) => real.httpHostApi(offer, { ...d, tickPrice }) })).then((s) => s.unref());
  let spent = 0n;
  /** What this door has booked: the key program answers a tick again as it ended. */
  const booked = new Set<string>();
  return {
    ...free,
    spent: () => spent,
    async tick(leaseId, index, opts) {
      await listening;
      went.ticks++;
      const price = d.tickPrice ?? o.tickPrice;
      let last: Said | undefined;
      let a = await ask(socket, 'POST', '/v1/ticks', { hostId: o.hostId, leaseId, index, price: String(price), ...(opts?.deadline === undefined ? {} : { deadline: opts.deadline }) });
      for (;;) {
        if (a.status !== 200) throw new Error(`${a.status} ${String(a.body.error)}`);
        const next = a.body as unknown as Next;
        if ('done' in next) {
          const key = `${leaseId}:${index}`;
          if (booked.has(key)) throw new HostError(409, 'duplicate');
          spent += BigInt(next.done.cost);
          if (next.done.cost !== '0') booked.add(key);
          if (next.done.result) return next.done.result;
          throw errorOf(next.done, last, o.hostId, opts?.deadline !== undefined && last === undefined);
        }
        const { call, method, path, headers, body, ms } = next.send;
        try {
          const res = await out.base(new URL(path, o.url), { method, headers, body, signal: AbortSignal.timeout(ms) });
          const required = res.headers.get('payment-required');
          const response = res.headers.get('payment-response');
          last = { status: res.status, ...(required === null ? {} : { required }), ...(response === null ? {} : { response }), body: await res.text() };
        } catch {
          last = { lost: true };
        }
        a = await ask(socket, 'POST', `/v1/ticks/${call}`, last);
      }
    },
  };
}
