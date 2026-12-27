// The key program: it holds the door's keys and the books that limit them, and answers the door over a Unix socket. It calls no host, and nobody else can ask it.
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { createFacilitatorConfig } from '@coinbase/x402';
import { privateKeyToAccount } from 'viem/accounts';
import { requireRules } from '../../core/client.js';
import { signDoorRequest } from '../../door-auth.js';
import { idleMsFor, startClaims } from '../../x402/claims.js';
import { doorFunding, parseCdpKey, referralConfig } from '../config.js';
import { CAPITAL, DEPOSIT, RANGES, REFERRAL, SWEEP } from '../core-shadow.js';
import { optinCodeOf, optinKey } from '../optin-codes.js';
import { need, payingSide, type PayingSide } from '../pay/books.js';
import { httpHostApi } from '../pay/tick.js';
import { errorReason } from '../redact.js';
import { waitWhile } from '../referral-payouts.js';
import { buildReceipt, isCid, leaseRefOf, signReceipt, type Receipt } from '../receipts.js';
import type { HostApi } from '../../tenant/host-api.js';
import type { Offer } from '../../types.js';
import { Answers } from './answers.js';
import { Desk, REPORT_MS, type Next, type Said } from './calls.js';
import { EventLog, logged } from './events.js';
import { FactsError, keyFacts, type KeyFacts } from './facts.js';

/** Where the door finds this program, unless CHARTER_KEYS_SOCKET says otherwise. */
export const KEYS_SOCKET = '/run/charter-keys/keys.sock';

/** The largest question: a request to be signed carries a job. Every other one is short. */
const MAX_SIGN_BYTES = 512 * 1024;
const MAX_BYTES = 64 * 1024;
/** What a host's answer may hold when the door reports it. */
const MAX_HEADER_CHARS = 16 * 1024;
const MAX_ANSWER_CHARS = 4 * 1024;
const MAX_CONNECTIONS = 1024;
/** How long a stop waits for the payout runs and the sweep that were taken: each waits for a receipt, up to 180 s. */
const STOP_MS = 400_000;
/** How far a receipt's time may be from now. */
const RECEIPT_WINDOW_MS = 5 * 60_000;

/** An answer that is no yes: its status and its one word. */
export class Refusal extends Error {
  constructor(readonly status: number, readonly word: string) {
    super(word);
  }
}
const bad = (): Refusal => new Refusal(400, 'bad_request');

type Fields = Record<string, unknown>;
export type Handler = (body: Fields, param: string) => Promise<object> | object;
/** By method and path; a path that ends in `/` takes one more part. */
export type Routes = Record<string, Handler>;

/** `body` with the named fields and no others: a field that is not known is a mistake, never left out in silence. */
function only(body: Fields, must: string[], may: string[] = []): Fields {
  if (must.some((k) => body[k] === undefined) || Object.keys(body).some((k) => !must.includes(k) && !may.includes(k))) throw bad();
  return body;
}
const text = (v: unknown, form: RegExp): string => {
  if (typeof v !== 'string' || !form.test(v)) throw bad();
  return v;
};
const whole = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw bad();
  return v;
};
const HOST_ID = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const MICRO = /^\d{1,18}$/;
/** A path at a host: nothing in it can lead to another one. */
const PATH = /^\/[\x21-\x7e]{0,2047}$/;
const PRINTABLE = /^[\x20-\x7e]*$/;

function saidOf(body: Fields): Said {
  if (body.lost !== undefined) {
    if (only(body, ['lost']).lost !== true) throw bad();
    return { lost: true };
  }
  only(body, ['status'], ['required', 'response', 'body']);
  const status = whole(body.status);
  if (status < 200 || status > 599) throw bad();
  const header = (v: unknown): string => {
    if (typeof v !== 'string' || v.length > MAX_HEADER_CHARS || !PRINTABLE.test(v)) throw bad();
    return v;
  };
  if (body.body !== undefined && (typeof body.body !== 'string' || Buffer.byteLength(body.body) > MAX_ANSWER_CHARS)) throw bad();
  return {
    status,
    ...(body.required === undefined ? {} : { required: header(body.required) }),
    ...(body.response === undefined ? {} : { response: header(body.response) }),
    ...(body.body === undefined ? {} : { body: body.body as string }),
  };
}

/** The two routes of a tick. `check` finds the offer that the records have for it, or throws a Refusal; `api` makes what pays it, for this tick alone. */
export function tickRoutes(d: {
  desk: Desk;
  check: (q: { hostId: string; leaseId: string; index: number; price: bigint }) => Offer;
  api: (offer: Offer, price: bigint) => Pick<HostApi, 'tick' | 'spent' | 'booked'>;
}): Routes {
  return {
    'POST /v1/ticks': (body) => {
      only(body, ['hostId', 'leaseId', 'index', 'price'], ['deadline']);
      const q = { hostId: text(body.hostId, HOST_ID), leaseId: text(body.leaseId, HEX32), index: whole(body.index), price: BigInt(text(body.price, MICRO)) };
      const deadline = body.deadline === undefined ? {} : { deadline: whole(body.deadline) };
      // Before the records are looked at: they may be past it already.
      const ended = d.desk.ended(q.hostId, q.leaseId, q.index);
      if (ended) return ended;
      const offer = d.check(q);
      const next = d.desk.start({ api: d.api(offer, q.price), hostId: q.hostId, url: offer.url, leaseId: q.leaseId, index: q.index, ...deadline });
      if (next === 'busy') throw new Refusal(409, 'busy');
      return next;
    },
    'POST /v1/ticks/': (body, call) => {
      const next = d.desk.report(text(call, HEX32), saidOf(body));
      if (!next) throw new Refusal(404, 'unknown_call');
      return next;
    },
  };
}

/** The body of a request, no longer than `most`: what it says of its length is looked at before anything is read. */
async function bodyOf(req: IncomingMessage, most: number): Promise<Fields> {
  const says = req.headers['content-length'];
  if (says === undefined || !/^\d{1,9}$/.test(says) || Number(says) > most) throw new Refusal(413, 'too_large');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > most) throw new Refusal(413, 'too_large');
    parts.push(part);
  }
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw bad();
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad();
  return v as Fields;
}

/**
 * Answers `routes` on the Unix socket `path`, for this user only. Throws when another program answers there; a socket that nobody
 * answers on is one that was left behind, and is replaced. `undelivered` is told each answer that its asker did not live to get.
 */
export async function listenOn(path: string, routes: Routes, undelivered: (answer: object) => void = () => {}): Promise<Server> {
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (req, res) => void answer(req, res));
  server.maxConnections = MAX_CONNECTIONS;
  const answer = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let status = 200;
    let out: object;
    let whole = false;
    res.once('finish', () => (whole = true));
    try {
      const url = req.url ?? '';
      const cut = url.lastIndexOf('/') + 1;
      const [name, param] = Object.hasOwn(routes, `${req.method} ${url}`) ? [`${req.method} ${url}`, ''] : [`${req.method} ${url.slice(0, cut)}`, url.slice(cut)];
      const run = Object.hasOwn(routes, name) && (param !== '' || !name.endsWith('/')) ? routes[name]! : undefined;
      if (!run) throw new Refusal(404, 'not_found');
      out = await run(req.method === 'GET' ? {} : await bodyOf(req, url === '/v1/sign' ? MAX_SIGN_BYTES : MAX_BYTES), param);
    } catch (e) {
      const known = e instanceof Refusal ? e : e instanceof FactsError ? new Refusal(503, 'facts_unreadable') : new Refusal(500, 'internal');
      if (known !== e) console.error(`charter-keys: ${req.method} ${String(req.url).split('/').slice(0, 3).join('/')}: ${errorReason(e)}${e instanceof FactsError ? `: ${errorReason(e.cause)}` : ''}`);
      status = known.status;
      out = { error: known.word };
    }
    const gone = (): void => {
      if (!whole) undelivered(out);
      whole = true;
    };
    if (res.destroyed || req.socket.destroyed) return gone();
    res.once('close', gone);
    const body = JSON.stringify(out);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' }).end(body);
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (!lstatSync(path).isSocket()) throw new Error(`${path} is there, and is no socket`);
    const answers = await new Promise<boolean>((resolve) => {
      const s = connect(path, () => (s.destroy(), resolve(true))).once('error', () => resolve(false));
    });
    if (answers) throw new Error(`another key program answers on ${path}`);
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  await new Promise<void>((resolve, reject) => {
    // The socket is made in this call, not later: no other file is made under this mask.
    const before = process.umask(0o177);
    try {
      server.once('error', reject).listen(path, resolve);
    } finally {
      process.umask(before);
    }
  });
  chmodSync(path, 0o600);
  return server;
}

/** The receipt that is asked for, built anew; a Refusal unless it says what the ledger says of a lease. */
function receiptOf(v: unknown, facts: KeyFacts, now: number): Receipt {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw bad();
  const r = only(v as Fields, ['v', 'kind', 'door', 'leaseRef', 'hostId', 'ticksPaid', 'intervalSeconds', 'sha256', 'at'], ['image', 'payer', 'bytes', 'cid']);
  const leaseRef = text(r.leaseRef, HOST_ID);
  const door = text(r.door, /^https?:\/\/[A-Za-z0-9.:[\]-]{1,255}$/);
  const sha256 = text(r.sha256, HOST_ID);
  const at = whole(r.at);
  if (r.v !== 1 || (r.kind !== 'job' && r.kind !== 'declared') || Math.abs(now - at) > RECEIPT_WINDOW_MS) throw bad();
  if (r.cid !== undefined && (r.kind !== 'declared' || !isCid(r.cid) || !r.cid.startsWith('f'))) throw bad();
  const lease = facts.leases().find((l) => leaseRefOf(l.leaseId) === leaseRef);
  if (!lease) throw new Refusal(404, 'unknown_lease');
  const same = r.hostId === lease.offer.hostId && r.intervalSeconds === lease.offer.intervalSeconds && r.image === lease.image
    && whole(r.ticksPaid) <= lease.ticksPaidByRenter && (r.payer === undefined || r.payer === lease.payer);
  if (!same) throw new Refusal(409, 'not_as_recorded');
  return buildReceipt({
    kind: r.kind, door, leaseRef, hostId: lease.offer.hostId, ...(lease.image === undefined ? {} : { image: lease.image }), ticksPaid: whole(r.ticksPaid),
    intervalSeconds: lease.offer.intervalSeconds, ...(r.payer === undefined ? {} : { payer: lease.payer! }), sha256,
    ...(r.bytes === undefined ? {} : { bytes: whole(r.bytes) }), ...(r.cid === undefined ? {} : { cid: r.cid as string }), at,
  });
}

export interface KeyProgram {
  socket: string;
  paying: PayingSide;
  /** Takes no more ticks, payout runs or sweeps, lets those that it took end, and stops. */
  stop(): Promise<void>;
}

/** Starts the key program on its settings (docs/env.md). `o` is for tests. */
export async function startKeys(env: NodeJS.ProcessEnv, key: `0x${string}`, o: { reportMs?: number } = {}): Promise<KeyProgram> {
  const dataDir = need(env, 'CHARTER_DATA_DIR');
  const socket = env.CHARTER_KEYS_SOCKET?.trim() || KEYS_SOCKET;
  need(env, 'CHARTER_SWEEP_TO');
  const funding = doorFunding(env);
  const account = privateKeyToAccount(key);
  const now = Date.now;
  const log = new EventLog(dataDir, now);
  const lastTick = new Map<string, number>();
  let paying: PayingSide | undefined;
  const facts = keyFacts({
    dataDir, log, probeMaxTick: funding.probeMaxTick, largeHosts: new Set(funding.largeHosts), now,
    payouts: (address) => ({
      sent: paying?.payoutLog.sentTo(address, Infinity).reduce((sum, p) => sum + p.amount, 0n) ?? 0n,
      open: paying?.payoutLog.open().some((p) => p.to === address) ?? false,
    }),
    lastTickAt: (hostId) => lastTick.get(hostId),
  });
  const answers = new Answers(dataDir, facts.lease, now, (hostId, tick) => {
    try {
      return paying?.payer.bookedOf?.(hostId, tick).all ?? 0n;
    } catch {
      // The answer is kept all the same.
      return 0n;
    }
  });
  const desk = new Desk({ ...o, answers });
  // Kinds 4 and 13 are the door's own questions, and it asks them itself.
  const settings = { ...env, CHARTER_CORE_TIMEOUT: 'off', CHARTER_CORE_FLOOR: 'off' };
  const side = (paying = payingSide({ env: settings, dataDir, key, facts, events: logged(log), now, fetch: desk.fetch, oneCap: true }));
  const { core, payer, x402 } = side;
  if (core) await requireRules(core, settings, [RANGES, DEPOSIT, REFERRAL, SWEEP, CAPITAL]).catch(async (e: unknown) => (await core.stop(), Promise.reject(e)));
  // An answer is kept first and booked after it. A stop between the two is made good here, before the chain is looked at.
  for (const { host, tick, all } of answers.booked()) {
    try {
      payer.noteEnded?.(host, tick, all);
    } catch (e) {
      console.error(`charter-keys: a kept answer is not noted as booked, so its host is neither paid nor looked at on the chain until the next start: ${errorReason(e)}`);
    }
  }
  try {
    await payer.resyncAll();
  } catch (e) {
    console.error(`charter-keys: host channels not resynced from chain at start: ${errorReason(e)}`);
  }
  const claimAuthorizer = privateKeyToAccount(x402.claimKey).address;
  const codes = optinKey(key);
  const cdpFile = env.CHARTER_CDP_KEY_FILE?.trim();
  const cdp = cdpFile ? parseCdpKey(readFileSync(cdpFile, 'utf8')) : undefined;
  const { bps } = referralConfig(env);
  let stopping = false;
  const accepted = new Set<Promise<void>>();
  /** Under way after its question was answered: what fails is in the log. */
  const inBackground = (name: string, run: () => Promise<unknown>): object => {
    if (stopping) throw new Refusal(503, 'stopping');
    const mine: Promise<void> = run().then(() => undefined, (e: unknown) => console.error(`charter-keys ${name} failed: ${errorReason(e)}`)).finally(() => accepted.delete(mine));
    accepted.add(mine);
    return {};
  };
  const ticks = tickRoutes({
    desk,
    check: (q) => {
      if (stopping) throw new Refusal(503, 'stopping');
      const found = facts.tick(q);
      if ('refuse' in found) throw new Refusal(found.refuse === 'unknown_host' || found.refuse === 'unknown_lease' ? 404 : 409, found.refuse);
      lastTick.set(q.hostId, now());
      return found.offer;
    },
    // The free calls of this API are the door's to make.
    api: (offer, price) => httpHostApi(offer, { payer, queue: side.queue, tickPrice: price, fetch: () => Promise.reject(new Error('the key program calls no host')) }),
  });
  const routes: Routes = {
    'GET /v1/who': () => ({ payer: payer.address, claimAuthorizer }),
    'GET /v1/books': () => {
      const ids = new Set([...facts.hosts().map((h) => h.hostId), ...side.capital.hostIds()]);
      return {
        hosts: [...ids].map((hostId) => {
          const atRisk = side.locked(hostId);
          return {
            hostId, deposited: String(side.capital.locked(hostId)), charged: String(payer.chargedNow(hostId)), atRisk: String(atRisk),
            waiting: atRisk === 0n && side.depositFor(hostId) === 'over_cap',
          };
        }),
        lastEvent: log.last,
      };
    },
    'POST /v1/sign': async (body) => {
      only(body, ['hostId', 'method', 'path', 'body']);
      const hostId = text(body.hostId, HOST_ID);
      const method = text(body.method, /^(GET|POST)$/);
      const path = text(body.path, PATH);
      if (typeof body.body !== 'string') throw bad();
      const at = facts.urlOf(hostId);
      if (!at) throw new Refusal(404, 'unknown_host');
      return { headers: await signDoorRequest(account, new URL(at).origin, method, path, body.body, now()) };
    },
    ...ticks,
    'POST /v1/reap': async (body) => {
      const { due } = only(body, ['due']);
      if (!Array.isArray(due) || due.length > 10_000) throw bad();
      await side.reap(new Set(due.map((id) => text(id, HOST_ID))));
      return {};
    },
    'POST /v1/payouts': (body) => (only(body, []), bps > 0 ? inBackground('payouts', side.payouts) : {}),
    'POST /v1/sweep': (body) => (only(body, []), inBackground('sweep', side.sweep)),
    'POST /v1/receipt': async (body) => ({ ...(await signReceipt(receiptOf(only(body, ['receipt']).receipt, facts, now()), { address: account.address, signMessage: ({ message }) => account.signMessage({ message }) })) }),
    'POST /v1/optin': (body) => {
      only(body, ['kind', 'id']);
      return { code: optinCodeOf(codes, text(body.kind, /^(lease|grant)$/) as 'lease' | 'grant', text(body.id, HEX32)) };
    },
    'POST /v1/coinbase': async (body) => {
      const path = text(only(body, ['path']).path, /^\/(verify|settle)$/);
      if (!cdp) throw new Refusal(404, 'no_coinbase_key');
      const headers = await createFacilitatorConfig(cdp.id, cdp.secret).createAuthHeaders!();
      return { authorization: (path === '/verify' ? headers.verify : headers.settle)!.Authorization };
    },
  };
  const server = await listenOn(socket, routes, (answer) => {
    // The door never got the request that it was to send, or cannot say that it did.
    const next = answer as Partial<{ send: { call: string } } & { done: object }> as Next | object;
    if ('send' in next) void desk.report(next.send.call, { lost: true });
  });
  startClaims(side.claims, { log: (m) => console.log(m), idleMs: () => idleMsFor(facts.intervals()) });
  side.startOps();
  console.log(`charter-keys listening on ${socket}, paying hosts as ${payer.address}`);
  return {
    socket,
    paying: side,
    async stop() {
      stopping = true;
      await waitWhile(() => desk.open > 0, REPORT_MS + 5_000, (ms) => new Promise((r) => setTimeout(r, ms)), 50);
      // The payout runs and the sweep that were taken, also one that waits for its turn.
      await waitWhile(() => accepted.size > 0, STOP_MS, (ms) => new Promise((r) => setTimeout(r, ms)), 50);
      await side.stop();
      await new Promise<void>((r) => {
        server.close(() => r());
        setTimeout(() => server.closeAllConnections(), 1000).unref();
      });
      await core?.stop();
    },
  };
}
