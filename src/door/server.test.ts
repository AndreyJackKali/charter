import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { HostError, type HostApi, type OpenResult, type OutputPart, type TickResult } from '../tenant/host-api.js';
import { listedRegistry, OFFER } from '../tenant/test-host.js';
import { HOSTS_FILE, HostRegistry } from './hosts.js';
import type { Lease, Micro, Offer } from '../types.js';
import { DoorLedger, offerOfSnapshot, snapshotOffer } from './ledger.js';
import { OPTIN_CODES_FILE, OptinCodes, optinCodeOf, optinHash, optinKey } from './optin-codes.js';
import { DAILY_UNPAID_CAP, RENTER_TERMS, doorApp, readBudget, type DoorDeps } from './server.js';
import type { TimeoutCore } from './core-shadow.js';
import type { TimeoutAnswer } from './deposit-rule.js';
import type { RequestEntry } from './reqlog.js';
import { SendTimeoutError } from '../errors.js';
import { hostHttpApp } from '../host/http.js';
import type { Runner } from '../host/runner.js';
import { LeaseStore } from '../host/store.js';
import { CapitalCapError, DepositTimeoutError, doorPayer, httpHostApi, TickAlreadyPaidError, type DoorPayer } from './host-http.js';
import { homeIdOf, normalizeSshKeys } from '../jobs.js';
import { HostQueue } from './host-queue.js';
import { stubGate } from './x402.js';
import { facilitatorOffersBatch, isPayerFault, MIN_WINDOW_SECONDS, paymentIdOf } from '../x402/seller.js';
import { privateKeyToAccount } from 'viem/accounts';
import { leaseRefOf, verifyReceipt, type SignedReceipt } from './receipts.js';
import type { LateAnswer, LateQuestion } from './late-settle.js';
import { REFERRALS_FILE, ReferralStore } from './referrals.js';
import { RESIDENTS_FILE, ResidentStore } from './residents.js';


const b64 = (o: unknown, pretty = false) => Buffer.from(JSON.stringify(o, null, pretty ? 2 : undefined)).toString('base64');
const pad = (s: string, n: number) => '0x' + s.replace(/^0x/i, '').toLowerCase().padStart(n, '0');
const nowSeconds = () => 1_000_000 / 1000;
/** A payment header carrying one EIP-3009 authorization. `variant` 1 re-encodes the same authorization: other key order, whitespace, an extra field, upper-case hex. */
function pay(from: string, nonce: string, variant: 0 | 1 = 0, window: { validAfter?: string; validBefore?: string } = {}): string {
  const auth = {
    from: pad(from, 40), to: '0x' + '2'.repeat(40), value: '5000',
    validAfter: window.validAfter ?? '0', validBefore: window.validBefore ?? '9999999999', nonce: pad(nonce, 64),
  };
  if (variant === 0) return b64({ x402Version: 2, payload: { authorization: auth, signature: '0xsig' } });
  const { nonce: n, from: f, ...rest } = auth;
  const up = (h: string) => h.toUpperCase().replace('0X', '0x');
  return b64({ extra: { note: 'x' }, payload: { signature: '0xsig', authorization: { nonce: up(n), ...rest, from: up(f) } }, x402Version: 2 }, true);
}

const CHANNEL = pad('0xc1', 64);
/** A batch-settlement payment header: a cumulative voucher (or the deposit that opens the channel) from `payer`. */
function voucher(payer: string, maxClaimable: string, type: 'voucher' | 'deposit' = 'voucher', extra: Record<string, unknown> = {}, window: { validAfter?: string; validBefore?: string } = {}): string {
  const payload = {
    type,
    channelConfig: { payer: pad(payer, 40), payerAuthorizer: pad('0xee', 40), receiver: '0x' + '2'.repeat(40), receiverAuthorizer: pad('0xdd', 40), token: pad('0xcc', 40), withdrawDelay: 3600, salt: pad('0', 64) },
    voucher: { channelId: CHANNEL, maxClaimableAmount: maxClaimable, signature: '0xsig' },
    ...(type === 'deposit' ? { deposit: { amount: '100000', authorization: { erc3009Authorization: { validAfter: window.validAfter ?? '0', validBefore: window.validBefore ?? '9999999999', salt: pad('0x9', 64), signature: '0xsig' } } } } : {}),
    ...extra,
  };
  return b64({ x402Version: 2, payload });
}
const PAYER_FAULT = 'invalid_exact_evm_insufficient_balance';
const keyOf = (from: string, nonce: string) => createHash('sha256').update(`${pad(from, 40)}:${pad(nonce, 64)}`).digest('hex');

const OFFER_ID = `${OFFER.hostId}:${OFFER.id}`;
const LEASE = 'a'.repeat(32);
const URLS = ['https://example.com/a', 'http://example.com/b'];

function lease(over: Partial<Lease> = {}): Lease {
  return {
    id: LEASE, offerId: OFFER.id, job: { image: 'charter-job-fetch', args: { URLS: URLS.join(',') } },
    state: 'running', createdAt: 1_000, paidIntervals: 1, paidThrough: 31_000, ...over,
  };
}

/** A scripted HostApi. Each method can be overridden; calls are recorded. */
function fakeHost(
  over: Partial<HostApi> = {},
  tickFailure?: Error | ((n: number) => Error | undefined),
  prices: { open?: Micro; status?: Micro } = {},
) {
  let tickCount = 0;
  const calls: string[] = [];
  let spent: Micro = 0n;
  const opened: Array<{ image: string; args: Record<string, string> }> = [];
  // A status read made for a tick (priority high) is recorded apart from the free reads the GET routes cause.
  const statusCall = (opts?: { priority?: 'high' }) => {
    calls.push(opts?.priority === 'high' ? 'status:tick' : 'status');
    spent += prices.status ?? 0n;
  };
  const api: HostApi = {
    open: async (job): Promise<OpenResult> => (calls.push('open'), opened.push(job), (spent += prices.open ?? 0n), { leaseId: LEASE, state: 'awaiting_first_tick' }),
    tick: async (_id, index): Promise<TickResult> => {
      calls.push(`tick:${index}`);
      const tickFail = typeof tickFailure === 'function' ? tickFailure(++tickCount) : tickFailure;
      // A tick the host answered with an error is counted as paid here: the worst case, a host that settled and failed.
      if (tickFail instanceof HostError) spent += 5000n;
      if (tickFail) throw tickFail;
      spent += 5000n;
      return { paidIntervals: index + 1, paidThrough: 31_000, duplicate: false };
    },
    status: async (_id, opts) => (statusCall(opts), lease()),
    output: async () => Buffer.alloc(0),
    outputPart: async (_id, part): Promise<OutputPart> => (calls.push(`part:${part}`), { part, parts: 2, data: Buffer.from(`p${part}`).toString('base64') }),
    spent: (): Micro => spent,
    ...over,
  };
  // Overridden reads are counted too.
  const { status, outputPart } = api;
  if (over.status) api.status = async (id, opts) => (statusCall(opts), status(id, opts));
  if (over.outputPart) api.outputPart = async (id, n) => (calls.push(`part:${n}`), outputPart(id, n));
  return { api, calls, opened };
}

async function start(host: ReturnType<typeof fakeHost>, over: Partial<DoorDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'door-'));
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const gate: string[] = [];
  const settled: Array<{ leaseId: string; price: Micro }> = [];
  const clock = { t: 1_000_000 };
  let offerCalls = 0;
  const deps: DoorDeps = {
    offers: async () => (offerCalls++, [OFFER]),
    api: () => host.api,
    registry: listedRegistry(dir),
    ledger,
    x402: 'free-for-tests',
    now: () => clock.t,
    webDir: join(dir, 'no-web'),
    dataDir: dir,
    ...over,
    testHooks: { onGate: (id) => void gate.push(id), settle: (i) => void settled.push(i), ...over.testHooks },
  };
  const server = doorApp(deps).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base, ledger, gate, settled, clock, dir, registry: deps.registry, offerCalls: () => offerCalls,
    close: () => void server.close(),
    post: (path: string, body: unknown, headers: Record<string, string | undefined> = {}) =>
      fetch(base + path, {
        method: 'POST',
        headers: Object.fromEntries(Object.entries({ 'content-type': 'application/json', ...headers }).filter(([, v]) => v !== undefined)) as Record<string, string>,
        body: JSON.stringify(body),
      }),
    get: (path: string) => fetch(base + path),
  };
}

test('open, tick and status return the host state, and the ledger counts both sides', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    const open = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(open.status, 200);
    assert.deepEqual(await open.json(), { leaseId: LEASE, state: 'awaiting_first_tick' });
    assert.deepEqual(host.opened, [{ image: 'charter-job-fetch', args: { URLS: URLS.join(',') } }]);

    const tick = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
    assert.equal(tick.status, 200);
    // The door opened it at 1_000_000 and one tick buys 30 s: the host's earlier time (31_000) is not shown.
    assert.deepEqual(await tick.json(), { paidIntervals: 1, paidThrough: 1_030_000, duplicate: false });
    assert.deepEqual(d.settled, [{ leaseId: LEASE, price: 5000n }]);
    assert.ok(host.calls.includes('tick:0'));

    const st = await d.get(`/v1/leases/${LEASE}`);
    assert.equal(st.status, 200);
    const body = (await st.json()) as { lease: Lease; stopped: boolean };
    assert.equal(body.lease.state, 'running');
    assert.equal(body.stopped, false);

    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.offerId, OFFER_ID);
    assert.equal(rec.ticksPaidByRenter, 1);
    assert.equal(rec.ticksPaidToHost, 1);
    assert.equal(rec.payer, '0xabc');
    assert.equal(rec.losses, 0n);
  } finally {
    d.close();
  }
});

test('POST /v1/leases validates the body and the offer', async () => {
  const d = await start(fakeHost());
  try {
    assert.equal((await d.post('/v1/leases', { offerId: `${'f'.repeat(64)}:nope`, urls: URLS })).status, 404);
    assert.equal((await d.post('/v1/leases', { offerId: OFFER.id, urls: URLS })).status, 404, 'a bare id never matches');
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: [] })).status, 400);
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: Array(6).fill('https://e.com') })).status, 400);
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: ['ftp://e.com'] })).status, 400);
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: ['not a url'] })).status, 400);
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: ['https://a.com,https://b.com'] })).status, 400, 'a comma would split the job arg');
    assert.equal((await d.post('/v1/leases', { urls: URLS })).status, 400);
    assert.equal((await d.post('/v1/leases', 'not an object')).status, 400);
  } finally {
    d.close();
  }
  const noImage: Offer = { ...OFFER, images: ['something-else'] };
  const d2 = await start(fakeHost(), { offers: async () => [noImage] });
  try {
    assert.equal((await d2.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 400);
  } finally {
    d2.close();
  }
  const expired: Offer = { ...OFFER, expiresAt: 500_000 };
  const d3 = await start(fakeHost(), { offers: async () => [expired] });
  try {
    assert.equal((await d3.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 404, 'an expired offer is not open');
  } finally {
    d3.close();
  }
});

test('POST /v1/leases with python opens a python job on an offer that lists the image', async () => {
  const both: Offer = { ...OFFER, images: ['charter-job-fetch', 'charter-job-python'] };
  const host = fakeHost();
  const d = await start(host, { offers: async () => [both] });
  const script = 'import numpy as np\nprint("pi", np.pi)\n' + '#'.repeat(8 * 1024 - 40);
  try {
    const open = await d.post('/v1/leases', { offerId: OFFER_ID, python: { script } });
    assert.equal(open.status, 200);
    assert.deepEqual(host.opened, [{ image: 'charter-job-python', args: { SCRIPT: script } }]);
  } finally {
    d.close();
  }
});

test('POST /v1/leases refuses a bad python body, and a python job on an offer without the image', async () => {
  const both: Offer = { ...OFFER, images: ['charter-job-fetch', 'charter-job-python'] };
  const host = fakeHost();
  const d = await start(host, { offers: async () => [both] });
  try {
    for (const python of [{ script: '' }, { script: '  \n' }, { script: 'x'.repeat(8 * 1024 + 1) }, { script: 'a\0b' }, { script: 5 }, 'print(1)', null]) {
      assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, python })).status, 400, JSON.stringify(python)?.slice(0, 40));
    }
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS, python: { script: 'print(1)' } })).status, 400, 'one job per lease');
    assert.equal(host.opened.length, 0);
  } finally {
    d.close();
  }
  const d2 = await start(fakeHost());
  try {
    const r = await d2.post('/v1/leases', { offerId: OFFER_ID, python: { script: 'print(1)' } });
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: 'image_not_offered' });
  } finally {
    d2.close();
  }
});

test('a home body reaches the host and its access comes back through the door', async () => {
  const home: Offer = { ...OFFER, images: ['charter-job-python', 'charter-home'], home: { diskGiB: 10, retentionDays: 30, slots: 2 } };
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl you@host';
  const access = { ssh: { host: `${'a'.repeat(56)}.anyone`, port: 22, user: 'tenant' } };
  const host = fakeHost({
    status: async () => lease({ job: { image: 'charter-home', args: { SSH_KEYS: key.split(' ').slice(0, 2).join(' ') } }, homeId: '0123456789abcdef', restarts: 2, access }),
  });
  const d = await start(host, { offers: async () => [home] });
  try {
    const list = (await (await d.get('/v1/offers')).json()) as Array<{ home?: unknown }>;
    assert.deepEqual(list[0]!.home, { diskGiB: 10, retentionDays: 30, slots: 2, tested: false }, 'the offer shows its home terms, untested');
    const open = await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [key] } });
    assert.equal(open.status, 200);
    assert.deepEqual(host.opened, [{ image: 'charter-home', args: { SSH_KEYS: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' } }]);
    const st = (await (await d.get(`/v1/leases/${LEASE}`)).json()) as { lease: Lease; offer: { home?: unknown } };
    assert.deepEqual(st.lease.access, access);
    assert.equal(st.lease.restarts, 2);
    assert.equal(st.lease.homeId, '0123456789abcdef');
    assert.deepEqual(st.offer.home, { diskGiB: 10, retentionDays: 30, slots: 2, tested: false }, 'no tick paid: not yet a tested home');
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: ['not a key'] } })).status, 400);
  } finally {
    d.close();
  }
});

test('the REST lease read repeats only a host-sent way in that checks out', async () => {
  const home: Offer = { ...OFFER, images: ['charter-job-python', 'charter-home'], home: { diskGiB: 10, retentionDays: 30, slots: 2 } };
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl you@host';
  const onion = `${'a'.repeat(56)}.anyone`;
  const access = {
    ssh: { host: '127.0.0.1', port: 2222, user: 'tenant' },
    onion: { host: onion, port: 22, user: 'tenant' },
    http: { url: 'https://169.254.169.254', port: 8080 },
  };
  const host = fakeHost({
    status: async () => lease({ job: { image: 'charter-home', args: { SSH_KEYS: key.split(' ').slice(0, 2).join(' ') } }, homeId: '0123456789abcdef', access }),
  });
  const d = await start(host, { offers: async () => [home] });
  try {
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [key] } })).status, 200);
    const body = await (await d.get(`/v1/leases/${LEASE}`)).text();
    const st = JSON.parse(body) as { lease: Lease };
    assert.deepEqual(st.lease.access, { onion: { host: onion, port: 22, user: 'tenant' } });
    assert.ok(!body.includes('127.0.0.1') && !body.includes('169.254.169.254'), 'a refused way in is not repeated anywhere in the answer');
  } finally {
    d.close();
  }
});

test('a home body naming charter-hermes reaches the host as that image; an offer without it is image_not_offered', async () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl you@host';
  const terms = { diskGiB: 10, retentionDays: 30, slots: 2 };
  const withHermes: Offer = { ...OFFER, images: ['charter-home', 'charter-hermes'], home: terms };
  const bare: Offer = { ...OFFER, id: 'bare', images: ['charter-home'], home: terms };
  const host = fakeHost();
  const d = await start(host, { offers: async () => [withHermes, bare] });
  try {
    const a = await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [key], image: 'charter-hermes' } });
    assert.equal(a.status, 200);
    assert.equal(host.opened.at(-1)!.image, 'charter-hermes');
    const b = await d.post('/v1/leases', { offerId: `${OFFER.hostId}:bare`, home: { sshKeys: [key], image: 'charter-hermes' } });
    assert.equal(b.status, 400);
    assert.deepEqual(await b.json(), { error: 'image_not_offered' });
  } finally {
    d.close();
  }
});

test('GET /v1/offers lists in the door\'s ranking: a proven 0.95 host before a cheaper new host, a host below the floor next, one waiting for funding last', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'door-rank-'));
  const record = (hostId: string, finished: number, hostFailed: number) => ({
    hostId, url: `https://${hostId.slice(0, 8)}.example`, state: 'listed', registeredAt: 0,
    probes: { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: 0 },
    leases: { opened: finished + hostFailed, finished, hostFailed, consecutiveHostFailed: 0 },
    intervalsPaid: finished, homeTested: false,
  });
  const [proven, fresh, flaky, waiting] = ['1', '2', '3', '4'].map((c) => c.repeat(64));
  writeFileSync(join(dir, HOSTS_FILE), JSON.stringify({
    hosts: [record(proven!, 19, 1), record(fresh!, 0, 0), record(flaky!, 1, 1), record(waiting!, 5, 0)],
    homes: {}, firstProbes: { day: '', count: 0 },
  }));
  const on = (hostId: string, tickPrice: bigint): Offer => ({ ...OFFER, hostId, url: `https://${hostId.slice(0, 8)}.example`, tickPrice });
  const d = await start(fakeHost(), {
    registry: new HostRegistry(join(dir, HOSTS_FILE)),
    offers: async () => [on(waiting!, 500n), on(flaky!, 800n), on(fresh!, 1000n), on(proven!, 9000n)],
    fundingWaiting: (id) => id === waiting,
  });
  try {
    const list = (await (await d.get('/v1/offers')).json()) as Array<{ offerId: string }>;
    assert.deepEqual(list.map((o) => o.offerId.split(':')[0]), [proven, fresh, flaky, waiting]);
  } finally {
    d.close();
  }
});

test('GET /v1/offers lists an offer that carries only the python image', async () => {
  const py: Offer = { ...OFFER, images: ['charter-job-python'] };
  const d = await start(fakeHost(), { offers: async () => [py] });
  try {
    const list = (await (await d.get('/v1/offers')).json()) as Array<{ images: string[] }>;
    assert.deepEqual(list.map((o) => o.images), [['charter-job-python']]);
  } finally {
    d.close();
  }
});

test('a host open that throws answers 502 and records no lease', async () => {
  const d = await start(fakeHost({ open: async () => { throw new Error('socket hang up at 10.0.0.1'); } }));
  try {
    const r = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: 'host_unreachable' });
  } finally {
    d.close();
  }
});

test('a boot failure is passed on with its reason', async () => {
  const host = fakeHost({ open: async () => ({ leaseId: LEASE, state: 'closed', closedReason: 'boot_failed', error: 'boot_timeout' }) });
  const d = await start(host);
  try {
    const r = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { leaseId: LEASE, state: 'closed', closedReason: 'boot_failed', error: 'boot_timeout' });
  } finally {
    d.close();
  }
});

test('a host tick that throws answers 502 and nothing settles', async () => {
  const host = fakeHost({}, new Error('host refused'));
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: 'host_unreachable' });
    assert.deepEqual(d.settled, []);
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.ticksPaidByRenter, 0);
    assert.equal(rec.ticksPaidToHost, 0);
    assert.equal(rec.stopped, false);
  } finally {
    d.close();
  }
});

test('a host 5xx on the tick answers 502 and nothing settles', async () => {
  const host = fakeHost({}, new HostError(500, 'internal'));
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: 'internal' });
    assert.deepEqual(d.settled, []);
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.losses, 5000n, 'the host answered, so the door paid');
    assert.equal(rec.stopped, true);
  } finally {
    d.close();
  }
});

test('host 409 lease_done and not_running answer 409 and nothing settles', async () => {
  for (const code of ['lease_done', 'not_running']) {
    const host = fakeHost({}, new HostError(409, code));
    const d = await start(host);
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
      assert.equal(r.status, 409);
      assert.deepEqual(await r.json(), { error: code });
      assert.deepEqual(d.settled, []);
      assert.equal(d.ledger.get(LEASE)!.ticksPaidByRenter, 0);
      assert.equal(d.ledger.get(LEASE)!.losses, 5000n, 'the host was paid for that answer');
      // A renter cannot keep a finished lease's ticks costing the door: the next one stops at the door.
      host.calls.length = 0;
      const again = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 4 });
      assert.equal(again.status, 409);
      assert.deepEqual(await again.json(), { error: 'stopped' });
      assert.deepEqual(host.calls, []);
    } finally {
      d.close();
    }
  }
});

test('settlement fails after the host was paid: loss recorded, lease stopped, next tick 409 stopped before any payment challenge', async () => {
  const host = fakeHost();
  const d = await start(host, { testHooks: { settle: () => { throw new Error('facilitator down'); } } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(r.status, 402, 'the renter is told the payment did not settle');
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.ticksPaidToHost, 1);
    assert.equal(rec.ticksPaidByRenter, 0);
    assert.equal(rec.losses, 5000n);
    assert.equal(rec.stopped, true);

    d.gate.length = 0;
    host.calls.length = 0;
    const next = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 });
    assert.equal(next.status, 409);
    assert.deepEqual(await next.json(), { error: 'stopped' });
    assert.deepEqual(d.gate, [], 'no payment gate, so no 402 challenge');
    assert.deepEqual(host.calls, [], 'the host is not paid again');
    assert.equal(d.ledger.get(LEASE)!.losses, 5000n);

    const st = (await (await d.get(`/v1/leases/${LEASE}`)).json()) as { stopped: boolean };
    assert.equal(st.stopped, true);
  } finally {
    d.close();
  }
});

test('the renter goes silent: the host closes the lease, the door shows it, the ledger shows one renter tick', async () => {
  let closed = false;
  const host = fakeHost({
    status: async () => lease(closed ? { state: 'closed', closedReason: 'missed_tick' } : {}),
  });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
    closed = true;
    d.clock.t += 6_000; // past the 5 s status cache
    const st = (await (await d.get(`/v1/leases/${LEASE}`)).json()) as { lease: Lease };
    assert.equal(st.lease.state, 'closed');
    assert.equal(st.lease.closedReason, 'missed_tick');
    assert.equal(d.ledger.get(LEASE)!.ticksPaidByRenter, 1);
    assert.equal(d.ledger.get(LEASE)!.losses, 0n);
  } finally {
    d.close();
  }
});

test('tick bodies are validated before any payment gate', async () => {
  const d = await start(fakeHost());
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: -1 })).status, 400);
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1.5 })).status, 400);
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, {})).status, 400);
    assert.equal((await d.post(`/v1/leases/${'b'.repeat(32)}/ticks`, { index: 0 })).status, 404);
    assert.equal((await d.post(`/v1/leases/not-a-lease/ticks`, { index: 0 })).status, 404);
    assert.deepEqual(d.gate, []);
  } finally {
    d.close();
  }
});

test('the 11th POST /v1/leases from one IP within an hour answers 429, and the window slides', async () => {
  let n = 0;
  const d = await start(fakeHost({ open: async () => ({ leaseId: (++n).toString(16).padStart(32, '0'), state: 'awaiting_first_tick' }) }));
  try {
    for (let i = 0; i < 10; i++) assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 200);
    const r = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(r.status, 429);
    d.clock.t += 3_600_001;
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 200);
  } finally {
    d.close();
  }
});

test('GET /v1/offers is free, CORS-open, trimmed to what a renter needs, and cached for 60 s', async () => {
  const noImage: Offer = { ...OFFER, id: 'o2', images: ['x'] };
  const d = await start(fakeHost(), { offers: async () => [OFFER, noImage] });
  try {
    const r = await d.get('/v1/offers');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    const body = (await r.json()) as Array<Record<string, unknown>>;
    assert.equal(body.length, 1, 'an offer without the fetch image is not listed');
    assert.deepEqual(body[0], {
      offerId: OFFER_ID, cpu: 1, memoryMiB: 1024, intervalSeconds: 30, tickPrice: '5000', images: ['charter-job-fetch'],
      hiddenHost: true, hiddenEgress: false, expiresAt: OFFER.expiresAt, leases: 0,
      operator: 'independent', record: { probesPassed: 1, leasesFinished: 0, successRate: 1, new: true },
    });
    assert.ok(!JSON.stringify(body).includes('payTo') && !JSON.stringify(body).includes(OFFER.url), 'where a host answers and is paid stays with the door');
  } finally {
    d.close();
  }
  const d2 = await start(fakeHost());
  try {
    await d2.get('/v1/offers');
    await d2.get('/v1/offers');
    assert.equal(d2.offerCalls(), 1);
    d2.clock.t += 61_000;
    await d2.get('/v1/offers');
    assert.equal(d2.offerCalls(), 2);
  } finally {
    d2.close();
  }
});

test('status is cached for 5 s; an unknown lease is 404 and never reaches the host', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.get(`/v1/leases/${LEASE}`);
    await d.get(`/v1/leases/${LEASE}`);
    assert.equal(host.calls.filter((c) => c === 'status').length, 1);
    d.clock.t += 5_001;
    await d.get(`/v1/leases/${LEASE}`);
    assert.equal(host.calls.filter((c) => c === 'status').length, 2);
    const before = host.calls.length;
    assert.equal((await d.get(`/v1/leases/${'c'.repeat(32)}`)).status, 404);
    assert.equal((await d.get(`/v1/leases/${'c'.repeat(32)}/output/0`)).status, 404);
    assert.equal(host.calls.length, before);
    assert.equal(d.ledger.get('c'.repeat(32)), undefined);
  } finally {
    d.close();
  }
});

const DONE = () => lease({ state: 'done', outputParts: 2 });

test('output parts are proxied as the host answers them; a host 409 unpaid passes through; a bad part is 404', async () => {
  const host = fakeHost({ status: async () => DONE() });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.get(`/v1/leases/${LEASE}/output/1`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await r.json(), { part: 1, parts: 2, data: Buffer.from('p1').toString('base64') });
    assert.equal((await d.get(`/v1/leases/${LEASE}/output/x`)).status, 404);
  } finally {
    d.close();
  }
  const d2 = await start(fakeHost({ status: async () => DONE(), outputPart: async () => { throw new HostError(409, 'unpaid'); } }));
  try {
    await d2.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d2.get(`/v1/leases/${LEASE}/output/0`);
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'unpaid' });
  } finally {
    d2.close();
  }
});

test('C1: a part the host never listed, or any part before output exists, is 404 with no host call', async () => {
  const host = fakeHost({ status: async () => DONE() });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.get(`/v1/leases/${LEASE}/output/0`)).status, 200);
    const before = host.calls.length;
    for (const n of [2, 3, 50, 99999, 4294967296]) assert.equal((await d.get(`/v1/leases/${LEASE}/output/${n}`)).status, 404);
    assert.equal(host.calls.length, before, 'enumerating past parts costs nothing');
  } finally {
    d.close();
  }
  const running = fakeHost();
  const d2 = await start(running);
  try {
    await d2.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d2.get(`/v1/leases/${LEASE}/output/0`)).status, 404);
    assert.equal(running.calls.filter((c) => c.startsWith('part:')).length, 0);
  } finally {
    d2.close();
  }
});

test('C1: each output part is fetched once, kept on disk, and served from disk after a restart', async () => {
  const host = fakeHost({ status: async () => DONE() });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const first = await (await d.get(`/v1/leases/${LEASE}/output/0`)).json();
    d.clock.t += 3_600_000;
    assert.deepEqual(await (await d.get(`/v1/leases/${LEASE}/output/0`)).json(), first);
    assert.equal(host.calls.filter((c) => c === 'part:0').length, 1);
    assert.ok(readdirSync(join(d.dir, 'output', LEASE)).length >= 1);
  } finally {
    d.close();
  }
  const again = fakeHost({ status: async () => { throw new Error('should not be called'); } });
  const d2 = await start(again, { dataDir: d.dir, ledger: new DoorLedger(join(d.dir, 'ledger.json')) });
  try {
    const r = await d2.get(`/v1/leases/${LEASE}/output/0`);
    assert.equal(r.status, 200);
    assert.equal(again.calls.length, 0, 'a stored part needs no host call');
  } finally {
    d2.close();
  }
});

test('C1: a done or closed lease is served from its cached final status with no further host calls', async () => {
  for (const state of ['done', 'closed'] as const) {
    const host = fakeHost({ status: async () => lease({ state, landing: { chain: 'solana', tx: '1'.repeat(88), shared: true } }) });
    const d = await start(host);
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      for (let i = 0; i < 5; i++) {
        assert.equal((await d.get(`/v1/leases/${LEASE}`)).status, 200);
        d.clock.t += 24 * 3_600_000;
      }
      assert.equal(host.calls.filter((c) => c === 'status').length, 1, state);
    } finally {
      d.close();
    }
  }
});

test('M4: a done lease that paid intervals and has no landing is final too: never read from the host again', async () => {
  const host = fakeHost({ status: async () => lease({ state: 'done', paidIntervals: 3, outputParts: 1 }) });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    for (let i = 0; i < 4; i++) {
      const r = await d.get(`/v1/leases/${LEASE}`);
      assert.equal(r.status, 200);
      assert.equal(((await r.json()) as { lease: Lease }).lease.state, 'done');
      d.clock.t += 11 * 60_000;
    }
    assert.equal(host.calls.filter((c) => c === 'status').length, 1);
    assert.equal(d.ledger.get(LEASE)!.hostReads, 1);
  } finally {
    d.close();
  }
});

test('the status answer carries the offer the door resolved at open time, which the ledger keeps and the offer list need not still hold', async () => {
  let listed = true;
  const host = fakeHost();
  const d = await start(host, { offers: async () => (listed ? [OFFER] : []) });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    listed = false;
    d.clock.t += 24 * 3_600_000;
    const r = await d.get('/v1/offers');
    assert.deepEqual(await r.json(), [], 'the offer is gone from the list');
    const body = (await (await d.get(`/v1/leases/${LEASE}`)).json()) as { offer?: Record<string, unknown> };
    assert.deepEqual(body.offer, {
      offerId: OFFER_ID, cpu: OFFER.cpu, memoryMiB: OFFER.memoryMiB, intervalSeconds: 30, tickPrice: '5000',
      images: ['charter-job-fetch'], hiddenHost: true, hiddenEgress: false, expiresAt: OFFER.expiresAt,
      operator: 'independent', record: { probesPassed: 1, leasesFinished: 0, successRate: 1, new: true },
    });
    assert.equal(new DoorLedger(join(d.dir, 'ledger.json')).get(LEASE)!.offer?.tickPrice, '5000', 'persisted in the ledger');
  } finally {
    d.close();
  }
});

test('an existing lease works after its offer leaves the list and the door restarts: status, output and a tick, with zero offer lookups', async () => {
  const host = fakeHost({ status: async () => lease({ state: 'running', outputParts: 2 }) });
  const d1 = await start(host);
  await d1.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
  assert.equal((await d1.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
  d1.close();

  let lookups = 0;
  const seen: Offer[] = [];
  const d2 = await start(host, {
    offers: async () => (lookups++, []),
    ledger: new DoorLedger(join(d1.dir, 'ledger.json')),
    dataDir: d1.dir,
    api: (o) => (seen.push(o), host.api),
  });
  try {
    const st = await d2.get(`/v1/leases/${LEASE}`);
    assert.equal(st.status, 200);
    assert.equal(((await st.json()) as { offer: { tickPrice: string } }).offer.tickPrice, '5000');
    assert.equal((await d2.get(`/v1/leases/${LEASE}/output/1`)).status, 200);
    assert.equal((await d2.post(`/v1/leases/${LEASE}/ticks`, { index: 1 })).status, 200);
    assert.deepEqual(d2.settled, [{ leaseId: LEASE, price: 5000n }], 'the price came from the snapshot');
    assert.equal(lookups, 0, 'no offer lookups for an existing lease');
    assert.ok(seen.length >= 3);
    for (const o of seen) assert.deepEqual(o, OFFER, 'the host api is built from the full snapshot');
    assert.equal((await d2.get('/v1/offers').then((r) => r.json())).length, 0, 'the list still reads the offers');
    assert.equal(lookups, 1);
  } finally {
    d2.close();
  }
});

test('C1: host reads per lease are capped at 40 + 8 per renter tick; past it the last status is served and uncached output is 429', async () => {
  const host = fakeHost({ status: async () => lease({ outputParts: 2 }) });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    for (let i = 0; i < 60; i++) {
      const r = await d.get(`/v1/leases/${LEASE}`);
      assert.equal(r.status, 200, `get ${i}`);
      d.clock.t += 6_000;
    }
    assert.equal(host.calls.filter((c) => c === 'status').length, 40);
    assert.equal((await d.get(`/v1/leases/${LEASE}/output/0`)).status, 429);
    assert.equal(host.calls.filter((c) => c.startsWith('part:')).length, 0);
    // One renter tick settled buys eight more reads.
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
    for (let i = 0; i < 12; i++) {
      d.clock.t += 6_000;
      await d.get(`/v1/leases/${LEASE}`);
    }
    assert.equal(host.calls.filter((c) => c === 'status').length, 48);
    assert.equal(host.calls.filter((c) => c === 'status:tick').length, 1, 'the tick read is paid by the tick, not the read budget');
    assert.equal(d.ledger.get(LEASE)!.hostReads, 48);
  } finally {
    d.close();
  }
});

test('C1: more than 120 GETs a minute from one IP on /v1/leases/* answers 429, and the window slides', async () => {
  const d = await start(fakeHost());
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    for (let i = 0; i < 120; i++) assert.equal((await d.get(`/v1/leases/${LEASE}`)).status, 200, `get ${i}`);
    const r = await d.get(`/v1/leases/${LEASE}`);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    assert.equal((await d.get('/v1/offers')).status, 200, 'offers are not behind that limit');
    d.clock.t += 60_001;
    assert.equal((await d.get(`/v1/leases/${LEASE}`)).status, 200);
  } finally {
    d.close();
  }
});

function counterOpen() {
  let n = 0;
  return async (): Promise<OpenResult> => ({ leaseId: (++n).toString(16).padStart(32, '0'), state: 'awaiting_first_tick' });
}
const LEASE_1 = '1'.padStart(32, '0');
const LEASE_2 = '2'.padStart(32, '0');

test('C2: two concurrent ticks on one lease reach the host once; the second is 409 busy before the gate', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let hostTicks = 0;
  const host = fakeHost({
    tick: async (_id, index) => {
      hostTicks++;
      await held;
      return { paidIntervals: index + 1, paidThrough: 31_000, duplicate: false };
    },
  });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const first = d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xa1', '0x01') });
    while (hostTicks === 0) await new Promise((r) => setTimeout(r, 2));
    const second = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xa2', '0x02') });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'busy' });
    assert.equal(d.gate.length, 1, 'the second never reached the gate');
    release();
    assert.equal((await first).status, 200);
    assert.equal(hostTicks, 1);
    // The lease is free again afterwards.
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 }, { 'payment-signature': pay('0xa3', '0x03') })).status, 200);
  } finally {
    d.close();
  }
});

test('C2: one payment header cannot buy ticks on two leases; the hash survives a restart', async () => {
  const host = fakeHost({ open: counterOpen() });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': pay('0xaaa', '0xe1') })).status, 200);
    const gated = d.gate.length;
    host.calls.length = 0;
    const r = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xaaa', '0xe1') });
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'payment_reused' });
    assert.equal(d.gate.length, gated, 'refused before the gate');
    assert.deepEqual(host.calls, [], 'no host call');
    // Another authorization from the same payer is another payment, and passes.
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xaaa', '0xe2') })).status, 200);
  } finally {
    d.close();
  }
  const again = new DoorLedger(join(d.dir, 'ledger.json'));
  assert.equal(again.hasPayment(keyOf('0xaaa', '0xe1')), true);
});

test('C2: the hash is added on verify, even when settlement then fails', async () => {
  const host = fakeHost({ open: counterOpen() });
  const d = await start(host, { testHooks: { settle: () => { throw new Error('down'); } } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': pay('0xbbb', '0xe3') })).status, 402);
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xbbb', '0xe3') })).status, 409);
  } finally {
    d.close();
  }
});

test('I3: a retry of an accepted index, or a skipped one, is 409 out_of_order with no 402 challenge and no host call', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
    const gated = d.gate.length;
    host.calls.length = 0;
    for (const index of [0, 2, 7]) {
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index });
      assert.equal(r.status, 409, `index ${index}`);
      assert.deepEqual(await r.json(), { error: 'out_of_order', expected: 1 });
    }
    assert.equal(d.gate.length, gated);
    assert.deepEqual(host.calls, []);
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 })).status, 200);
  } finally {
    d.close();
  }
});

test('payer block: a loss booked because the host refused a tick does not block the payer on a new lease', async () => {
  const host = fakeHost({ open: counterOpen() }, (n) => (n === 1 ? new HostError(409, 'lease_done') : undefined));
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xAbC', 'payment-signature': pay('0xc1', '0x01') });
    assert.equal(r.status, 409);
    const rec = d.ledger.get(LEASE_1)!;
    assert.equal(rec.losses, 5000n);
    assert.equal(rec.lossKind, 'host_refused');
    assert.equal(rec.payer, '0xabc');
    assert.equal(d.ledger.payerHasLoss('0xabc', d.clock.t), false);
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc', 'payment-signature': pay('0xc2', '0x02') })).status, 200);
  } finally {
    d.close();
  }
});

test('payer block: a settlement failure is stored as settle_failed', async () => {
  const d = await start(fakeHost(), { testHooks: { settle: () => { throw new Error(PAYER_FAULT); } } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
    assert.equal(d.ledger.get(LEASE)!.lossKind, 'settle_failed');
    assert.equal(new DoorLedger(join(d.dir, 'ledger.json')).payerHasLoss('0xABC', d.clock.t), true, 'the block survives a restart');
  } finally {
    d.close();
  }
});

const TICK_TX = '0x' + 'ef'.repeat(32);
const txLines = (d: { dir: string }) => {
  try {
    return readFileSync(join(d.dir, 'tick-txs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

test('a paid exact tick records its tx', async () => {
  const d = await start(fakeHost(), { testHooks: { settleTx: TICK_TX } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xe1', '0x01') })).status, 200);
    assert.deepEqual(txLines(d), [{ leaseId: LEASE, tick: 1, tx: TICK_TX, at: d.clock.t }]);
  } finally {
    d.close();
  }
});

test('a batch voucher tick records nothing', async () => {
  const d = await start(fakeHost(), { testHooks: { settleTx: TICK_TX } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': voucher('0xe2', '5000') })).status, 200);
    assert.equal(d.ledger.get(LEASE)!.ticksPaidByRenter, 1);
    assert.deepEqual(txLines(d), []);
  } finally {
    d.close();
  }
});

test('a failed settle records nothing', async () => {
  const d = await start(fakeHost(), { testHooks: { settleTx: TICK_TX, settle: () => { throw new Error(PAYER_FAULT); } } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xe3', '0x03') })).status, 402);
    assert.deepEqual(txLines(d), []);
  } finally {
    d.close();
  }
});

/** A `lateSettle` the test answers: the questions asked so far, and one answer for each. */
function late() {
  const asked: LateQuestion[] = [];
  const open: Array<{ yes: (a: LateAnswer) => void; no: (e: Error) => void }> = [];
  const turn = () => new Promise((r) => setTimeout(r, 5));
  /** The question is asked just after the renter has its answer. */
  const next = async () => {
    for (let i = 0; i < 200 && open.length === 0; i++) await turn();
    assert.ok(open.length > 0, 'a question was asked');
    return open.shift()!;
  };
  return {
    asked,
    lateSettle: (q: LateQuestion) => new Promise<LateAnswer>((yes, no) => (asked.push(q), void open.push({ yes, no }))),
    answer: async (a: LateAnswer) => ((await next()).yes(a), await turn()),
    fail: async (e: Error) => ((await next()).no(e), await turn()),
  };
}
const lostAnswer = { settle: () => { throw new Error('facilitator_timeout'); } };
/** Runs `fn` with what the door logs kept, errors apart. */
async function withLogs(fn: (said: string[], errors: string[]) => Promise<void>): Promise<void> {
  const { log, error } = console;
  const said: string[] = [];
  const errors: string[] = [];
  console.log = (...a: unknown[]) => void said.push(a.join(' '));
  console.error = (...a: unknown[]) => void errors.push(a.join(' '));
  try {
    await fn(said, errors);
  } finally {
    console.log = log;
    console.error = error;
  }
}

test('late settle, paid: the hour is booked, no loss is, and the lease is not stopped', async () => {
  await withLogs(async (said, errors) => {
    const q = late();
    let lost = true;
    const d = await start(fakeHost(), { lateSettle: q.lateSettle, testHooks: { settle: () => { if (lost) throw new Error('facilitator_timeout'); } } });
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf1', '0x01') });
      assert.equal(r.status, 402, 'the renter is answered as before, with the question still open');
      assert.deepEqual(await r.json(), { error: 'settlement_failed' });
      await q.answer({ went: 'paid', tx: TICK_TX });
      assert.deepEqual(q.asked, [{ payment: { kind: 'exact', from: pad('0xf1', 40), nonce: pad('0x01', 64), validAfter: 0, validBefore: 9999999999, value: 5000n } }]);
      const rec = d.ledger.get(LEASE)!;
      assert.equal(rec.ticksPaidByRenter, 1);
      assert.equal(rec.payer, pad('0xf1', 40));
      assert.equal(rec.losses, 0n);
      assert.equal(rec.lossKind, undefined);
      assert.equal(rec.stopped, false);
      assert.equal(d.ledger.unpaidToday(d.clock.t), 0n);
      assert.deepEqual(txLines(d), [{ leaseId: LEASE, tick: 1, tx: TICK_TX, at: d.clock.t }]);
      assert.equal(said.length, 1, 'one line, when the question starts');
      assert.match(said[0]!, /5000 micro-USDC/);
      assert.ok(said[0]!.includes(leaseRefOf(LEASE)));
      assert.ok(!said[0]!.includes(LEASE), 'never the lease id');
      assert.deepEqual(errors, []);
      lost = false;
      assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 }, { 'payment-signature': pay('0xf1', '0x02') })).status, 200);
      assert.equal(d.ledger.get(LEASE)!.ticksPaidByRenter, 2);
    } finally {
      d.close();
    }
  });
});

test('late settle, not_paid: a loss of kind settle_failed_transient, and the lease is stopped', async () => {
  await withLogs(async (_said, errors) => {
    const q = late();
    const d = await start(fakeHost(), { lateSettle: q.lateSettle, testHooks: lostAnswer });
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf2', '0x01') });
      assert.equal(d.ledger.get(LEASE)!.losses, 0n, 'nothing is booked while it is undecided');
      await q.answer({ went: 'not_paid' });
      const rec = d.ledger.get(LEASE)!;
      assert.equal(rec.ticksPaidByRenter, 0);
      assert.equal(rec.losses, 5000n);
      assert.equal(rec.lossKind, 'settle_failed_transient');
      assert.equal(rec.stopped, true);
      assert.equal(d.ledger.payerHasLoss(pad('0xf2', 40), d.clock.t), false);
      assert.deepEqual(txLines(d), []);
      assert.deepEqual(errors, []);
      const again = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 }, { 'payment-signature': pay('0xf2', '0x02') });
      assert.deepEqual([again.status, await again.json()], [409, { error: 'stopped' }]);
    } finally {
      d.close();
    }
  });
});

test('late settle, unknown or a question that fails: the same as not_paid, and an error is logged', async () => {
  for (const end of [(q: ReturnType<typeof late>) => q.answer({ went: 'unknown', why: 'rpc down' }), (q: ReturnType<typeof late>) => q.fail(new Error('rpc down'))]) {
    await withLogs(async (_said, errors) => {
      const q = late();
      const d = await start(fakeHost(), { lateSettle: q.lateSettle, testHooks: lostAnswer });
      try {
        await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
        await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf3', '0x01') });
        await end(q);
        const rec = d.ledger.get(LEASE)!;
        assert.deepEqual([rec.ticksPaidByRenter, rec.losses, rec.lossKind, rec.stopped], [0, 5000n, 'settle_failed_transient', true]);
        assert.equal(errors.length, 1);
        assert.match(errors[0]!, /payment undecided.*: rpc down$/);
        assert.ok(errors[0]!.includes(leaseRefOf(LEASE)) && !errors[0]!.includes(LEASE));
      } finally {
        d.close();
      }
    });
  }
});

test('late settle: an hour that cannot be written is logged, and no loss is booked beside it', async () => {
  await withLogs(async (_said, errors) => {
    const q = late();
    const d = await start(fakeHost(), { lateSettle: q.lateSettle, testHooks: lostAnswer });
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf4', '0x01') });
      const renterTick = d.ledger.renterTick.bind(d.ledger);
      // As a full disk does: the hour is counted, and writing it throws.
      d.ledger.renterTick = (...a) => { renterTick(...a); throw new Error('ENOSPC'); };
      await q.answer({ went: 'paid', tx: TICK_TX });
      const rec = d.ledger.get(LEASE)!;
      assert.deepEqual([rec.ticksPaidByRenter, rec.losses, rec.stopped], [1, 0n, false]);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /ENOSPC/);
    } finally {
      d.close();
    }
  });
});

test('late settle: while undecided, a tick for that lease is 503 retry_later, and one for another lease is served', async () => {
  await withLogs(async () => {
    const q = late();
    let lost = true;
    const host = fakeHost({ open: counterOpen() });
    const d = await start(host, { lateSettle: q.lateSettle, testHooks: { settle: () => { if (lost) throw new Error('facilitator_timeout'); } } });
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf5', '0x01') });
      lost = false;
      host.calls.length = 0;
      const next = pay('0xf5', '0x02');
      const r = await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 1 }, { 'payment-signature': next });
      assert.deepEqual([r.status, await r.json()], [503, { error: 'retry_later' }]);
      assert.deepEqual(host.calls, [], 'the host is not asked');
      const same = await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf5', '0x03') });
      assert.deepEqual([same.status, await same.json()], [409, { error: 'out_of_order', expected: 1 }]);
      assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf5', '0x04') })).status, 200);
      await q.answer({ went: 'paid', tx: TICK_TX });
      assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 1 }, { 'payment-signature': next })).status, 200, 'the refused payment was not spent');
      assert.equal(d.ledger.get(LEASE_1)!.ticksPaidByRenter, 2);
    } finally {
      d.close();
    }
  });
});

test('late settle: a refusal that is the payer\'s fault asks nobody', async () => {
  await withLogs(async (said) => {
    const q = late();
    const d = await start(fakeHost(), { lateSettle: q.lateSettle, testHooks: { settle: () => { throw new Error('invalid_exact_evm_signature'); } } });
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf6', '0x01') })).status, 402);
      const rec = d.ledger.get(LEASE)!;
      assert.deepEqual([rec.losses, rec.lossKind, rec.stopped], [5000n, 'settle_failed', true]);
      assert.equal(d.ledger.payerHasLoss(pad('0xf6', 40), d.clock.t), true);
      assert.deepEqual(q.asked, []);
      assert.deepEqual(said, []);
    } finally {
      d.close();
    }
  });
});

test('late settle: a rent is asked about too', async () => {
  await withLogs(async () => {
    const q = late();
    const d = await start(fakeHost(), { lateSettle: q.lateSettle, testHooks: lostAnswer });
    try {
      assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'payment-signature': pay('0xf7', '0x01') })).status, 402);
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 }, { 'payment-signature': pay('0xf7', '0x02') });
      assert.deepEqual([r.status, await r.json()], [503, { error: 'retry_later' }]);
      await q.answer({ went: 'paid', tx: TICK_TX });
      const rec = d.ledger.get(LEASE)!;
      assert.deepEqual([rec.ticksPaidByRenter, rec.losses, rec.stopped], [1, 0n, false]);
    } finally {
      d.close();
    }
  });
});

test('late settle: a channel\'s voucher or deposit asks nobody, and is booked at once', async () => {
  for (const type of ['voucher', 'deposit'] as const) {
    await withLogs(async (said) => {
      const q = late();
      const d = await start(fakeHost(), { lateSettle: q.lateSettle, testHooks: lostAnswer });
      try {
        await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
        assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': voucher('0xf7', '5000', type) })).status, 402);
        const rec = d.ledger.get(LEASE)!;
        assert.deepEqual([rec.ticksPaidByRenter, rec.losses, rec.lossKind, rec.stopped], [0, 5000n, 'settle_failed_transient', true], type);
        assert.deepEqual(q.asked, []);
        assert.deepEqual(said, []);
      } finally {
        d.close();
      }
    });
  }
});

test('late settle: undecided hours count toward the day\'s cap', async () => {
  const dear: Offer = { ...OFFER, tickPrice: 50_000n };
  const id = (n: number) => n.toString(16).padStart(32, '0');
  /** Pays lease after lease, every settle lost, until the door says it is full; the hosts it paid by then. */
  const fill = async (d: Awaited<ReturnType<typeof start>>, host: ReturnType<typeof fakeHost>): Promise<number> => {
    for (let n = 1; n <= 20; n++) {
      d.ledger.open({ leaseId: id(n), offerId: OFFER_ID, createdAt: d.clock.t, offer: snapshotOffer(dear) });
      const r = await d.post(`/v1/leases/${id(n)}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf9', `0x${n}`) });
      if (r.status === 402) continue;
      assert.deepEqual([r.status, await r.json()], [503, { error: 'capacity' }]);
      return host.calls.filter((c) => c === 'tick:0').length;
    }
    return assert.fail('the cap was never reached');
  };
  await withLogs(async () => {
    const plain = fakeHost();
    const without = await start(plain, { offers: async () => [dear], testHooks: lostAnswer });
    const host = fakeHost();
    const q = late();
    const d = await start(host, { offers: async () => [dear], lateSettle: q.lateSettle, testHooks: lostAnswer });
    try {
      const paid = await fill(without, plain);
      assert.equal(paid, 10);
      assert.equal(await fill(d, host), paid, 'as many hosts are paid as without lateSettle');
      assert.equal(d.ledger.unpaidToday(d.clock.t), 0n);
      const next = (n: number) => d.post(`/v1/leases/${id(11)}/ticks`, { index: 0 }, { 'payment-signature': pay('0xfa', `0x${n}`) });
      // Full: only the next tick of a lease whose own payment is undecided is told to come back; all others hear of the cap first.
      for (const [what, leaseId, index, error] of [
        ['the pending lease', id(1), 1, 'retry_later'],
        ['a wrong index on it', id(1), 0, 'capacity'],
        ['an index too far on it', id(1), 2, 'capacity'],
        ['no index on it', id(1), undefined, 'capacity'],
        ['another lease', id(11), 0, 'capacity'],
        ['an unknown lease', id(99), 0, 'capacity'],
      ] as const) {
        const r = await d.post(`/v1/leases/${leaseId}/ticks`, { index }, { 'payment-signature': pay('0xfb', '0x1') });
        assert.deepEqual([r.status, await r.json()], [503, { error }], what);
      }
      assert.equal(host.calls.filter((c) => c.startsWith('tick:')).length, paid, 'and no host is paid');
      // One is a loss: counted once, so the door is still full and no fuller.
      await q.answer({ went: 'not_paid' });
      assert.equal(d.ledger.unpaidToday(d.clock.t), 50_000n);
      assert.equal((await next(1)).status, 503);
      // One was paid: its room is back, for one hour.
      await q.answer({ went: 'paid', tx: TICK_TX });
      assert.equal((await next(2)).status, 402);
      assert.equal((await d.post(`/v1/leases/${id(1)}/ticks`, { index: 1 }, { 'payment-signature': pay('0xfa', '0x3') })).status, 503);
      // All the rest paid: only the one loss is left.
      for (let n = 0; n < 9; n++) await q.answer({ went: 'paid', tx: TICK_TX });
      assert.equal(d.ledger.unpaidToday(d.clock.t), 50_000n);
      d.ledger.addUnpaid(DAILY_UNPAID_CAP - 50_001n, d.clock.t);
      assert.equal((await d.post(`/v1/leases/${id(2)}/ticks`, { index: 1 }, { 'payment-signature': pay('0xfa', '0x4') })).status, 402, 'nothing else is counted: one micro-USDC of room is room');
    } finally {
      without.close();
      d.close();
    }
  });
});

test('late settle: the referral\'s share and the resident\'s count follow a late yes once', async () => {
  await withLogs(async () => {
    const q = late();
    const dir = mkdtempSync(join(tmpdir(), 'late-'));
    const referrals = new ReferralStore(join(dir, REFERRALS_FILE));
    const residents = new ResidentStore(join(dir, RESIDENTS_FILE));
    const A = '0x' + '1a'.repeat(20);
    const wallet = pad('0xf8', 40);
    const d = await start(fakeHost(), {
      lateSettle: q.lateSettle, testHooks: lostAnswer,
      referrals: { store: referrals, bps: 1000, hosts: new Set([OFFER.hostId]) },
      residents: { store: residents, fetchCard: async () => '', firstParty: new Set() },
    });
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS, referral: A });
      residents.put({ homeId: '0123456789abcdef', leaseId: LEASE, web: 'https://h.example', category: 'agent', wallet, listedAt: 1, selfPaidHours: 0 });
      await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf8', '0x01') });
      assert.equal(referrals.get(A)?.earned ?? 0n, 0n, 'nothing while undecided');
      await q.answer({ went: 'paid', tx: TICK_TX });
      assert.equal(referrals.get(A)!.earned, 500n);
      assert.equal(referrals.get(A)!.hours, 1);
      assert.equal(residents.byLease(LEASE)!.selfPaidHours, 1);
    } finally {
      d.close();
    }
  });
});

test('a tick on a lease whose cached status is done or closed is refused before the gate with zero host calls', async () => {
  for (const [state, error] of [['done', 'lease_done'], ['closed', 'not_running']] as const) {
    const host = fakeHost({ status: async () => lease({ state }) });
    const d = await start(host);
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      await d.get(`/v1/leases/${LEASE}`);
      host.calls.length = 0;
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
      assert.equal(r.status, 409, state);
      assert.deepEqual(await r.json(), { error });
      assert.deepEqual(d.gate, []);
      assert.deepEqual(host.calls, []);
      assert.equal(d.ledger.get(LEASE)!.losses, 0n);
      assert.equal(d.ledger.get(LEASE)!.stopped, false);
    } finally {
      d.close();
    }
  }
});

test('I4: a settlement failure records the payer, and that payer is refused on a new lease before any host call', async () => {
  const host = fakeHost({ open: counterOpen() });
  let fail = true;
  const d = await start(host, { testHooks: { settle: () => { if (fail) throw new Error(PAYER_FAULT); } } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xAbC', 'payment-signature': pay('0xd1', '0x01') })).status, 402);
    assert.equal(d.ledger.get(LEASE_1)!.payer, '0xabc');
    assert.equal(d.ledger.get(LEASE_1)!.losses, 5000n);
    fail = false;
    host.calls.length = 0;
    const r = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xABC', 'payment-signature': pay('0xd2', '0x02') });
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { error: 'payer_blocked' });
    assert.deepEqual(host.calls, []);
    assert.deepEqual(d.settled, [], 'nothing settled for the blocked payer');
    // A different payer is fine.
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xdef', 'payment-signature': pay('0xd3', '0x03') })).status, 200);
  } finally {
    d.close();
  }
});

test('a settle_failed loss does not block the fund\'s address', async () => {
  const host = fakeHost({ open: counterOpen() });
  let fail = true;
  const d = await start(host, { fundAddress: '0xabc', testHooks: { settle: () => { if (fail) throw new Error(PAYER_FAULT); } } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xAbC', 'payment-signature': pay('0xd1', '0x01') })).status, 402);
    assert.equal(d.ledger.payerHasLoss('0xabc', d.clock.t), true, 'the loss is still booked');
    fail = false;
    const r = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xABC', 'payment-signature': pay('0xd2', '0x02') });
    assert.notEqual(r.status, 403);
  } finally {
    d.close();
  }
});

test('CORS: GETs and the tick route are open with the x402 headers exposed; POST /v1/leases is same-origin only (F-I1)', async () => {
  const d = await start(fakeHost());
  try {
    const pre = await fetch(`${d.base}/v1/leases/${LEASE}/ticks`, { method: 'OPTIONS', headers: { origin: 'https://x.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'payment-signature,content-type' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
    assert.match(pre.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.match((pre.headers.get('access-control-allow-headers') ?? '').toLowerCase(), /payment-signature/);
    assert.match((pre.headers.get('access-control-allow-headers') ?? '').toLowerCase(), /x-payment/);
    const expose = (pre.headers.get('access-control-expose-headers') ?? '').toLowerCase();
    for (const h of ['payment-required', 'payment-response', 'x-payment-response']) assert.ok(expose.includes(h), h);
    // The page is served by the door itself, so opening a lease needs no CORS: another origin cannot open one.
    const preOpen = await fetch(`${d.base}/v1/leases`, { method: 'OPTIONS', headers: { origin: 'https://x.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
    assert.equal(preOpen.headers.get('access-control-allow-origin'), null);
    assert.equal(preOpen.headers.get('access-control-allow-methods'), null);
    // Express routing is case-insensitive, so a capitalised spelling reaches the same route:
    // it must not get the CORS grant the lowercase spelling is refused.
    for (const p of ['/v1/LEASES', '/v1/Leases/']) {
      const preCase = await fetch(`${d.base}${p}`, { method: 'OPTIONS', headers: { origin: 'https://x.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } });
      assert.equal(preCase.headers.get('access-control-allow-origin'), null, p);
      assert.equal(preCase.headers.get('access-control-allow-methods'), null, p);
    }
    // The capitalised spelling opens a lease, so it is the same route the preflight above must refuse.
    const open = await d.post('/v1/LEASES', { offerId: OFFER_ID, urls: URLS });
    assert.equal(open.status, 200);
    assert.equal(open.headers.get('access-control-allow-origin'), null);
    const tick = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(tick.headers.get('access-control-allow-origin'), '*');
    assert.equal((await d.get(`/v1/leases/${LEASE}`)).headers.get('access-control-allow-origin'), '*');
  } finally {
    d.close();
  }
});

test('GET / answers a plain "Charter door" when web/dist is missing, and serves it when present', async () => {
  const d = await start(fakeHost());
  try {
    const r = await d.get('/');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'Charter door');
    assert.equal((await d.get('/nope')).status, 404);
  } finally {
    d.close();
  }
  const web = mkdtempSync(join(tmpdir(), 'web-'));
  mkdirSync(join(web, 'assets'));
  writeFileSync(join(web, 'index.html'), '<h1>hi</h1>');
  writeFileSync(join(web, 'assets', 'a.js'), 'x');
  writeFileSync(join(web, 'agents.html'), '<h1>agents</h1>');
  const d2 = await start(fakeHost(), { webDir: web });
  try {
    assert.equal(await (await d2.get('/')).text(), '<h1>hi</h1>');
    assert.equal(await (await d2.get('/assets/a.js')).text(), 'x');
    // A page is reachable without its extension, so /agents is the address agents are given.
    assert.equal(await (await d2.get('/agents')).text(), '<h1>agents</h1>');
    assert.equal((await d2.get('/agents')).headers.get('content-type')?.split(';')[0], 'text/html');
    // No token file in this web directory: the directory-proof address answers 404, not a page.
    assert.equal((await d2.get('/.well-known/x402list.txt')).status, 404);
  } finally {
    d2.close();
  }
});

test('the ERC-8004 registration file is served as JSON at /.well-known/agent-registration.json', async () => {
  const web = mkdtempSync(join(tmpdir(), 'web-'));
  writeFileSync(join(web, 'index.html'), '<h1>hi</h1>');
  const bare = await start(fakeHost(), { webDir: web });
  try {
    // No file in this web directory: 404, not a page.
    assert.equal((await bare.get('/.well-known/agent-registration.json')).status, 404);
  } finally {
    bare.close();
  }
  mkdirSync(join(web, 'well-known'));
  writeFileSync(join(web, 'well-known', 'agent-registration.json'), '{"name":"Charter"}\n');
  const d = await start(fakeHost(), { webDir: web });
  try {
    const r = await d.get('/.well-known/agent-registration.json');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type')?.split(';')[0], 'application/json');
    assert.deepEqual(await r.json(), { name: 'Charter' });
  } finally {
    d.close();
  }
});

test('the directory ownership proof is served as plain text at /.well-known/x402list.txt', async () => {
  const web = mkdtempSync(join(tmpdir(), 'web-'));
  mkdirSync(join(web, 'well-known'));
  writeFileSync(join(web, 'index.html'), '<h1>hi</h1>');
  writeFileSync(join(web, 'well-known', 'x402list.txt'), '# proof\nx402list-verify-abc\n');
  const d = await start(fakeHost(), { webDir: web });
  try {
    const r = await d.get('/.well-known/x402list.txt');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type')?.split(';')[0], 'text/plain');
    assert.equal(await r.text(), '# proof\nx402list-verify-abc\n');
    // SealKeeper's claim file is absent here, so it answers 404.
    assert.equal((await d.get('/.well-known/sealkeeper-claim.txt')).status, 404);
    // Only the named files: nothing else under a dot path is served.
    assert.equal((await d.get('/.well-known/other.txt')).status, 404);
  } finally {
    d.close();
  }
  writeFileSync(join(web, 'well-known', 'sealkeeper-claim.txt'), 'sk-token-abc');
  const d3 = await start(fakeHost(), { webDir: web });
  try {
    const r = await d3.get('/.well-known/sealkeeper-claim.txt');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type')?.split(';')[0], 'text/plain');
    assert.equal(await r.text(), 'sk-token-abc');
  } finally {
    d3.close();
  }
});

test('GET /v1/dev answers 200 only in free-for-tests mode, so the page can skip x402', async () => {
  const d = await start(fakeHost());
  try {
    const r = await d.get('/v1/dev');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { dev: true });
  } finally {
    d.close();
  }
  const real = await start(fakeHost(), { x402: { payTo: '0x' + '2'.repeat(40), network: 'eip155:8453', facilitatorUrl: 'http://127.0.0.1:1', claimKey: CLAIM_KEY, channelDir: mkdtempSync(join(tmpdir(), 'ch-')) } });
  try {
    assert.equal((await real.get('/v1/dev')).status, 404);
  } finally {
    real.close();
  }
});


/** A facilitator that only answers /supported, enough for the real gate to build a 402 challenge. */
async function withRealDoor(run: (d: Awaited<ReturnType<typeof start>>) => Promise<void>, over: Partial<DoorDeps> = {}): Promise<void> {
  const fac = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url?.startsWith('/supported') ? { kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }, { x402Version: 2, scheme: 'batch-settlement', network: 'eip155:8453', extra: { experimental: true, batchPolicy: { minInitialDeposit: '100000' } } }], extensions: [], signers: {} } : {}));
  }).listen(0, '127.0.0.1');
  await new Promise((r) => fac.once('listening', r));
  const d = await start(fakeHost(), { x402: { payTo: PAY_TO, network: 'eip155:8453', facilitatorUrl: `http://127.0.0.1:${(fac.address() as AddressInfo).port}`, claimKey: CLAIM_KEY, channelDir: mkdtempSync(join(tmpdir(), 'ch-')) }, ...over });
  try {
    await run(d);
  } finally {
    d.close();
    fac.close();
  }
}
const PAY_TO = '0x' + '2'.repeat(40);
const CLAIM_KEY = ('0x' + 'ab'.repeat(32)) as `0x${string}`;

test('GET /v1/door tells the page where payments go: payTo, network and the door payer, free and with CORS; absent in test mode', async () => {
  await withRealDoor(async (d) => {
    const r = await d.get('/v1/door');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { payTo: PAY_TO, network: 'eip155:8453', homeTerms: RENTER_TERMS });
    // The terms an agent would otherwise have to ask about, as data.
    assert.equal(RENTER_TERMS.uptimePromise, 'none');
    assert.equal(RENTER_TERMS.hostOperatorCanReadDisk, true);
    assert.equal(RENTER_TERMS.exitFee, '0');
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
  });
  // The door's payer, which pays hosts: a host answers only it.
  await withRealDoor(async (d) => {
    assert.deepEqual(await (await d.get('/v1/door')).json(), { payTo: PAY_TO, network: 'eip155:8453', payer: PAY_TO, homeTerms: RENTER_TERMS });
  }, { payer: PAY_TO as `0x${string}` });
  const t = await start(fakeHost());
  try {
    assert.equal((await t.get('/v1/door')).status, 404);
  } finally {
    t.close();
  }
});

test('the 402 challenge offers batch-settlement first, then exact, both USDC on Base for the tick price, to payTo, valid for 300 s', async () => {
  await withRealDoor(async (d) => {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(r.status, 402);
    const required = JSON.parse(Buffer.from(r.headers.get('payment-required')!, 'base64').toString()) as { accepts: Array<Record<string, unknown>> };
    assert.deepEqual(required.accepts.map((a) => a.scheme), ['batch-settlement', 'exact']);
    for (const a of required.accepts) {
      assert.equal(a.network, 'eip155:8453');
      assert.equal(a.asset, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
      assert.equal(a.amount, '5000');
      assert.equal((a.payTo as string).toLowerCase(), PAY_TO);
      assert.equal(a.maxTimeoutSeconds, 300);
    }
    const extra = required.accepts[0]!.extra as Record<string, unknown>;
    // The door's own claim key authorizes claims and refunds for payTo; the renter's channel is bound to it.
    assert.equal(extra.receiverAuthorizer, privateKeyToAccount(CLAIM_KEY).address);
    assert.equal(extra.withdrawDelay, 3600);
  });
});

test('DoorLedger: JSON file, bigint losses, atomic writes, reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, 'sub', 'ledger.json');
  const l = new DoorLedger(file);
  l.open({ leaseId: LEASE, offerId: OFFER_ID, createdAt: 5, offer: snapshotOffer(OFFER) });
  l.renterTick(LEASE, '0xpayer');
  l.hostTick(LEASE);
  l.loss(LEASE, 5000n, 'settle_failed', 7);
  l.stop(LEASE);
  // The loss is also the day's unpaid spend, kept beside the ledger.
  assert.deepEqual(readdirSync(join(dir, 'sub')).sort(), ['ledger.json', 'ledger.json.unpaid'], 'no temp file left behind');
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  assert.ok(JSON.stringify(raw).includes('"5000"'), 'bigint stored as a string');
  const again = new DoorLedger(file);
  assert.deepEqual(again.get(LEASE), {
    leaseId: LEASE, offerId: OFFER_ID, payer: '0xpayer', ticksPaidByRenter: 1, ticksPaidToHost: 1, losses: 5000n, lossKind: 'settle_failed', lossAt: 7, stopped: true, createdAt: 5, nextIndex: 1, hostReads: 0, offer: snapshotOffer(OFFER),
  });
  assert.deepEqual(offerOfSnapshot(again.get(LEASE)!.offer), OFFER, 'the snapshot round-trips the whole offer, bigints included');
  assert.equal(again.get('missing'), undefined);
});

test('DoorLedger: payment hashes are kept bounded, newest last, and compacted on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, 'ledger.json');
  const l = new DoorLedger(file, 3);
  const h = (n: number) => String(n).padStart(64, '0');
  for (let i = 1; i <= 10; i++) {
    assert.equal(l.hasPayment(h(i)), false);
    l.addPayment(h(i));
  }
  assert.equal(l.hasPayment(h(10)), true);
  assert.equal(l.hasPayment(h(1)), false, 'a hash past the bound is forgotten');
  const again = new DoorLedger(file, 3);
  assert.equal(again.hasPayment(h(10)), true);
  assert.equal(again.hasPayment(h(1)), false);
  assert.ok(readFileSync(`${file}.payments`, 'utf8').split('\n').filter(Boolean).length <= 7, 'file is compacted');
});

test('DoorLedger.unblock refuses anything that is not a lowercase-able 0x address', () => {
  const l = new DoorLedger(join(mkdtempSync(join(tmpdir(), 'ledger-')), 'ledger.json'));
  for (const bad of ['nope', '0xabc', '0x' + 'g'.repeat(40), '0x' + 'a'.repeat(41)]) assert.throws(() => l.unblock(bad, 1), /address/);
  l.unblock('0x' + 'AB'.repeat(20), 1);
});

test('R3-1: exactly one of payment-signature and x-payment, non-empty: an empty one beside a reused authorization is 400, not a way around the checks', async () => {
  const host = fakeHost({ open: counterOpen() });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const good = pay('0xaa1', '0xf1');
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': good })).status, 200);
    const gated = d.gate.length;
    host.calls.length = 0;
    for (const headers of [
      { 'payment-signature': '', 'x-payment': good },
      { 'payment-signature': good, 'x-payment': good },
      { 'payment-signature': good, 'x-payment': '' },
      { 'payment-signature': '' },
      { 'x-payment': '' },
    ]) {
      const r = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, headers);
      assert.equal(r.status, 400, JSON.stringify(Object.keys(headers)));
      assert.deepEqual(await r.json(), { error: 'bad_payment' });
    }
    assert.equal(d.gate.length, gated);
    assert.deepEqual(host.calls, []);
  } finally {
    d.close();
  }
});

test('R3-2: a payload carrying permit2Authorization, or a nonce or address that is not canonical hex, is 400 bad_payment', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    host.calls.length = 0;
    const auth = { from: pad('0xaa', 40), to: pad('2', 40), value: '5000', validAfter: '0', validBefore: '9999999999', nonce: pad('0x1', 64) };
    const permit2 = { from: pad('0xbb', 40), nonce: pad('0x2', 64), deadline: '9999999999' };
    for (const payload of [
      { authorization: auth, permit2Authorization: permit2 },
      { permit2Authorization: permit2 },
      { authorization: { ...auth, nonce: 12345 } },
      { authorization: { ...auth, nonce: '0x1' } },
      { authorization: { ...auth, nonce: '1'.repeat(64) } },
      { authorization: { ...auth, from: '0xabc' } },
    ]) {
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': b64({ x402Version: 2, payload }) });
      assert.equal(r.status, 400, JSON.stringify(Object.keys(payload)));
      assert.deepEqual(await r.json(), { error: 'bad_payment' });
    }
    assert.deepEqual(d.gate, []);
    assert.deepEqual(host.calls, []);
  } finally {
    d.close();
  }
});

test('R3-3: an authorization window that cannot outlast the verify-to-settle gap is 400 authorization_window before the gate', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    host.calls.length = 0;
    const now = nowSeconds();
    for (const window of [
      { validBefore: String(now + 100) }, // under the 110 s minimum
      { validBefore: String(now - 1) },
      { validAfter: String(now + 100) }, // not valid yet
    ]) {
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xcc1', '0xf2', 0, window) });
      assert.equal(r.status, 400, JSON.stringify(window));
      assert.deepEqual(await r.json(), { error: 'authorization_window' });
    }
    assert.deepEqual(d.gate, []);
    assert.deepEqual(host.calls, []);
    // The boundary and the usual client shape (valid from 10 minutes ago, 300 s to run) pass.
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xcc1', '0xf3', 0, { validBefore: String(now + 110), validAfter: String(now) }) })).status, 200);
  } finally {
    d.close();
  }
  const d2 = await start(fakeHost());
  try {
    await d2.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const now = nowSeconds();
    assert.equal((await d2.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xcc2', '0xf4', 0, { validAfter: String(now - 600), validBefore: String(now + 300) }) })).status, 200);
  } finally {
    d2.close();
  }
  const d3 = await start(fakeHost());
  try {
    await d3.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d3.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': b64({ payload: { authorization: { from: pad('1', 40), nonce: pad('1', 64) } } }) });
    assert.equal(r.status, 400, 'a window that is not numbers is a bad payment');
    assert.deepEqual(await r.json(), { error: 'bad_payment' });
  } finally {
    d3.close();
  }
});

test('R3-6: a verify failure releases the key, so an identical retry is allowed', async () => {
  const host = fakeHost();
  let verifies = false;
  const d = await start(host, { testHooks: { verify: () => verifies } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const h = pay('0xdd1', '0xf5');
    const first = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': h });
    assert.equal(first.status, 402);
    assert.equal(host.calls.filter((c) => c.startsWith('tick')).length, 0);
    assert.equal(d.ledger.hasPayment(keyOf('0xdd1', '0xf5')), false, 'only a verified key is persisted');
    verifies = true;
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': h })).status, 200);
    assert.equal(d.ledger.hasPayment(keyOf('0xdd1', '0xf5')), true);
  } finally {
    d.close();
  }
});

test('R3-6: concurrent identical authorizations on two leases reach the host once', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let hostTicks = 0;
  const host = fakeHost({
    open: counterOpen(),
    tick: async (_id, index) => {
      hostTicks++;
      await held;
      return { paidIntervals: index + 1, paidThrough: 31_000, duplicate: false };
    },
  });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const first = d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': pay('0xee1', '0xf6') });
    while (hostTicks === 0) await new Promise((r) => setTimeout(r, 2));
    const second = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xee1', '0xf6', 1) });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'payment_reused' });
    release();
    assert.equal((await first).status, 200);
    assert.equal(hostTicks, 1);
  } finally {
    d.close();
  }
});

test('N1: one authorization re-encoded two ways on two leases: the second is 409 payment_reused with zero host calls', async () => {
  const host = fakeHost({ open: counterOpen() });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': pay('0xAbC', '0xAA', 0) })).status, 200);
    const gated = d.gate.length;
    host.calls.length = 0;
    const r = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xAbC', '0xAA', 1) });
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'payment_reused' });
    assert.equal(d.gate.length, gated);
    assert.deepEqual(host.calls, []);
    // The legacy header spelling carries the same authorization.
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-payment': pay('0xabc', '0xaa', 1) })).status, 409);
  } finally {
    d.close();
  }
});

test('N1: a payment that does not decode to from and nonce is 400 bad_payment before the gate', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    host.calls.length = 0;
    for (const h of ['not base64 !!', b64({ payload: {} }), b64({ payload: { authorization: { from: '0x1' } } }), b64('text'), b64(null)]) {
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': h });
      assert.equal(r.status, 400, h);
      assert.deepEqual(await r.json(), { error: 'bad_payment' });
    }
    assert.deepEqual(d.gate, []);
    assert.deepEqual(host.calls, []);
  } finally {
    d.close();
  }
});

test('N2: a transient settlement failure is booked but never blocks; only the exact payer-fault codes do', async () => {
  for (const [reason, blocks, kind] of [
    ['facilitator unreachable', false, 'settle_failed_transient'],
    ['nonce too low', false, 'settle_failed_transient'],
    ['invalid_exact_evm_transaction_failed: bad signature from the facilitator wallet', false, 'settle_failed_transient'],
    ['insufficient funds for gas', false, 'settle_failed_transient'],
    ['invalid_exact_evm_payload_authorization_valid_before', false, 'settle_failed_transient'],
    ['invalid_exact_evm_insufficient_balance', true, 'settle_failed'],
    ['invalid_exact_evm_nonce_already_used', true, 'settle_failed'],
    ['invalid_exact_evm_signature', true, 'settle_failed'],
  ] as const) {
    const host = fakeHost({ open: counterOpen() });
    let fail = true;
    const d = await start(host, { testHooks: { settle: () => { if (fail) throw new Error(reason); } } });
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 402);
      assert.equal(d.ledger.get(LEASE_1)!.losses, 5000n, reason);
      assert.equal(d.ledger.get(LEASE_1)!.lossKind, kind, reason);
      assert.equal(d.ledger.get(LEASE_1)!.stopped, true);
      fail = false;
      const next = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
      assert.equal(next.status, blocks ? 403 : 200, reason);
    } finally {
      d.close();
    }
  }
});

test('N2: a block lapses 24 h after the loss, and unblock (even from another process) clears it', async () => {
  const host = fakeHost({ open: counterOpen() });
  const d = await start(host, { testHooks: { settle: () => { throw new Error(PAYER_FAULT); } } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const ADDR = '0x' + 'ab'.repeat(20);
    await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': ADDR });
    assert.equal(d.ledger.payerHasLoss(ADDR.toUpperCase(), d.clock.t + 23 * 3_600_000), true);
    assert.equal(d.ledger.payerHasLoss(ADDR, d.clock.t + 24 * 3_600_000 + 1), false, 'lapsed');
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': ADDR })).status, 403);
    // The operator command runs in another process: it writes the file the running door re-reads.
    new DoorLedger(join(d.dir, 'ledger.json')).unblock(ADDR, d.clock.t + 1);
    d.clock.t += 2;
    assert.equal(d.ledger.payerHasLoss(ADDR, d.clock.t), false);
    assert.notEqual((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': ADDR })).status, 403);
  } finally {
    d.close();
  }
});

test('I3: a host_refused loss counts against that host\'s daily loss budget, never the door-wide unpaid cap; past the budget the host is hidden', async () => {
  const host = fakeHost({ open: counterOpen() }, new HostError(500, 'boom'));
  const d = await start(host, { hostDailyLoss: 10_000n });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 0n, 'not the door-wide cap');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 5000n);
    // A finished lease between keeps the host listed under the two-failures rule; only the budget hides it.
    d.registry.leaseFinished(OFFER.hostId, 1);
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'listed');
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 10_000n);
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'hidden');
    assert.equal(d.ledger.unpaidToday(d.clock.t), 0n);
    // Kept across a restart, and a new UTC day starts at 0.
    const again = new DoorLedger(join(d.dir, 'ledger.json'));
    assert.equal(again.hostLossToday(OFFER.hostId, d.clock.t), 10_000n);
    assert.equal(again.hostLossToday(OFFER.hostId, d.clock.t + 86_400_000), 0n);
  } finally {
    d.close();
  }
});

test('I3: past the door-wide unpaid cap, host_refused losses alone never refuse other renters', async () => {
  const d = await start(fakeHost());
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    d.ledger.open({ leaseId: 'b'.repeat(32), offerId: OFFER_ID, createdAt: d.clock.t, offer: snapshotOffer(OFFER) });
    d.ledger.loss('b'.repeat(32), DAILY_UNPAID_CAP * 2n, 'host_refused', d.clock.t);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 0n);
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
  } finally {
    d.close();
  }
});

test('I5: a tick that timed out while carrying a deposit books the possible loss but is no host failure', async () => {
  const host = fakeHost({ tick: async () => { throw new DepositTimeoutError(); } });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: 'host_timeout' });
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.losses, 5000n);
    assert.equal(rec.stopped, true);
    assert.equal(rec.outcome, undefined);
    assert.equal(d.registry.get(OFFER.hostId)!.leases.hostFailed, 0);
  } finally {
    d.close();
  }
});

test('I5: a deposit timeout is door spend: it never counts against the host\'s loss budget or hides it; an ordinary host_refused still does', async () => {
  const host = fakeHost({ open: counterOpen() }, (n) => (n === 1 ? new DepositTimeoutError() : new HostError(500, 'boom')));
  // The budget is one tick: one host_refused tick reaches it.
  const d = await start(host, { hostDailyLoss: 5000n });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    const rec = d.ledger.get(LEASE_1)!;
    assert.equal(rec.losses, 5000n);
    assert.equal(rec.lossKind, 'deposit_timeout');
    assert.equal(rec.stopped, true);
    assert.equal(rec.ticksPaidByRenter, 0, 'the renter is not charged');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 0n);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 5000n, 'booked as the door\'s own spend');
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'listed');
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.get(LEASE_2)!.lossKind, 'host_refused');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 5000n);
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'hidden');
  } finally {
    d.close();
  }
});

test('I5: a deposit_timeout whose deposit lapsed unlanded is credited back out of the day\'s unpaid spend; the record stays, marked reversed', async () => {
  const host = fakeHost({ open: counterOpen() }, () => new DepositTimeoutError());
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    d.ledger.addUnpaid(1234n, d.clock.t);
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 6234n);
    d.ledger.depositLapsed(OFFER.hostId, d.clock.t + 5);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 1234n, 'back to its prior value');
    const rec = d.ledger.get(LEASE_1)!;
    assert.equal(rec.lossKind, 'deposit_timeout');
    assert.equal(rec.losses, 5000n);
    assert.equal(rec.lossReversedAt, d.clock.t + 5);
    // Once only.
    d.ledger.depositLapsed(OFFER.hostId, d.clock.t + 6);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 1234n);
    assert.equal(new DoorLedger(join(d.dir, 'ledger.json')).get(LEASE_1)!.lossReversedAt, d.clock.t + 5, 'kept across a restart');
    // Next day: a deposit signed after the timeout means the timed-out one resolved; a later lapse is not its.
    d.clock.t += 86_400_000;
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.get(LEASE_2)!.lossKind, 'deposit_timeout');
    assert.equal(d.ledger.unpaidToday(d.clock.t), 5000n);
    d.ledger.depositSigned(OFFER.hostId);
    d.ledger.depositLapsed(OFFER.hostId, d.clock.t + 5);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 5000n);
    assert.equal(d.ledger.get(LEASE_2)!.lossReversedAt, undefined);
  } finally {
    d.close();
  }
});

test('I5: a host\'s second deposit timeout in a UTC day counts against its loss budget and can hide it; the count resets daily and survives a restart', async () => {
  const host = fakeHost({ open: counterOpen() }, () => new DepositTimeoutError());
  const d = await start(host, { hostDailyLoss: 5000n });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.get(LEASE_1)!.lossKind, 'deposit_timeout');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 0n);
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'listed');
    assert.equal(d.ledger.depositTimeoutsToday(OFFER.hostId, d.clock.t), 1);
    assert.equal(new DoorLedger(join(d.dir, 'ledger.json')).depositTimeoutsToday(OFFER.hostId, d.clock.t), 1, 'kept across a restart');
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.get(LEASE_2)!.lossKind, 'host_refused');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 5000n);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 5000n, 'only the first is door spend');
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'hidden');
    assert.equal(d.ledger.depositTimeoutsToday(OFFER.hostId, d.clock.t), 2);
    // A new UTC day starts at 0, and its first deposit timeout is door spend again.
    const next = d.clock.t + 86_400_000;
    assert.equal(d.ledger.depositTimeoutsToday(OFFER.hostId, next), 0);
    assert.equal(new DoorLedger(join(d.dir, 'ledger.json')).depositTimeoutsToday(OFFER.hostId, next), 0);
    assert.equal(d.ledger.countDepositTimeout(OFFER.hostId, next), 1);
  } finally {
    d.close();
  }
});

test('I5: past the door-wide deposit_timeout sub-cap, another host\'s first deposit timeout of the day goes to that host\'s budget', async () => {
  const host = fakeHost({ open: counterOpen() }, () => new DepositTimeoutError());
  const d = await start(host, { hostDailyLoss: 5000n, depositTimeoutDailyCap: 5000n });
  try {
    // Another host's first deposit timeout today already used the whole sub-cap.
    const other = 'b'.repeat(32);
    d.ledger.open({ leaseId: other, offerId: `${'cd'.repeat(32)}:o`, createdAt: d.clock.t, offer: snapshotOffer({ ...OFFER, hostId: 'cd'.repeat(32) }) });
    d.ledger.loss(other, 5000n, 'deposit_timeout', d.clock.t);
    assert.equal(d.ledger.depositTimeoutSpendToday(d.clock.t), 5000n);
    assert.equal(new DoorLedger(join(d.dir, 'ledger.json')).depositTimeoutSpendToday(d.clock.t), 5000n, 'kept across a restart');
    assert.equal(d.ledger.depositTimeoutSpendToday(d.clock.t + 86_400_000), 0n, 'a new UTC day starts at 0');
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.depositTimeoutsToday(OFFER.hostId, d.clock.t), 1, 'its first of the day');
    assert.equal(d.ledger.get(LEASE_1)!.lossKind, 'host_refused');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 5000n);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 5000n, 'only the other host\'s door spend');
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'hidden');
  } finally {
    d.close();
  }
});

/** A kind 4 for the door's deps: `said` answers each question (true: the program gives the same), and every one is noted. */
function timeoutCore(inCharge: boolean, said: (ours: TimeoutAnswer) => boolean | Promise<boolean> = (ours) => ours === 'ok') {
  const asked: string[] = [];
  const core: TimeoutCore = {
    inCharge,
    ask: (host, spent, lost, cap, ours) => void asked.push(`ask ${host.slice(0, 4)} ${spent} ${lost} ${cap} ${ours}`),
    decide: async (host, spent, lost, cap, ours) => (asked.push(`decide ${host.slice(0, 4)} ${spent} ${lost} ${cap} ${ours}`), ours === 'ok' && (await said(ours))),
  };
  return { core, asked };
}

test('kind 4 in shadow: a deposit timeout is booked as before, and the program is told', async () => {
  const host = fakeHost({ open: counterOpen() }, () => new DepositTimeoutError());
  const k = timeoutCore(false, () => false);
  const d = await start(host, { timeouts: k.core });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.get(LEASE_1)!.lossKind, 'deposit_timeout', 'the door\'s own rule decides');
    assert.equal((await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.get(LEASE_2)!.lossKind, 'host_refused', 'a second of the day is the host\'s, and asks nothing');
    assert.deepEqual(k.asked, [`ask ${OFFER.hostId.slice(0, 4)} 0 5000 100000 ok`]);
  } finally {
    d.close();
  }
});

test('kind 4 in charge: on the program\'s yes a deposit timeout is the door\'s own wait, as before', async () => {
  const host = fakeHost({ tick: async () => { throw new DepositTimeoutError(); } });
  const k = timeoutCore(true);
  const d = await start(host, { timeouts: k.core });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
    assert.deepEqual([r.status, await r.json()], [502, { error: 'host_timeout' }]);
    const rec = d.ledger.get(LEASE)!;
    assert.deepEqual([rec.losses, rec.lossKind, rec.stopped], [5000n, 'deposit_timeout', true]);
    assert.equal(d.ledger.depositTimeoutSpendToday(d.clock.t), 5000n);
    assert.deepEqual(k.asked, [`decide ${OFFER.hostId.slice(0, 4)} 0 5000 100000 ok`]);
  } finally {
    d.close();
  }
});

test('kind 4 in charge, no yes: not booked as lost, neither the door\'s wait nor the host\'s fault; door spend, and an alert', async () => {
  const host = fakeHost({ tick: async () => { throw new DepositTimeoutError(); } });
  const held: string[] = [];
  const k = timeoutCore(true, () => (held.push('no'), false));
  const d = await start(host, { timeouts: k.core, hostDailyLoss: 5000n });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
    assert.deepEqual([r.status, await r.json()], [502, { error: 'host_timeout' }], 'the renter sees what it saw before');
    const rec = d.ledger.get(LEASE)!;
    assert.deepEqual([rec.losses, rec.lossKind, rec.stopped, rec.outcome], [0n, undefined, true, undefined], 'no loss booked; the lease stops as before');
    assert.equal(d.ledger.depositTimeoutSpendToday(d.clock.t), 0n, 'nothing against the day\'s deposit timeout cap');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 0n, 'nothing against the host');
    assert.equal(d.registry.get(OFFER.hostId)!.state, 'listed');
    assert.equal(d.registry.get(OFFER.hostId)!.leases.hostFailed, 0);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 5000n, 'the money it may have cost counts as the door\'s own spend, under the door\'s daily cap');
    assert.deepEqual(held, ['no']);
  } finally {
    d.close();
  }
});

test('kind 4 in charge: past the cap a deposit timeout is the host\'s, as before, and nothing is asked', async () => {
  const host = fakeHost({ tick: async () => { throw new DepositTimeoutError(); } });
  const k = timeoutCore(true);
  const d = await start(host, { timeouts: k.core, depositTimeoutDailyCap: 4999n });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 502);
    assert.equal(d.ledger.get(LEASE)!.lossKind, 'host_refused');
    assert.deepEqual(k.asked, []);
  } finally {
    d.close();
  }
});

test('kind 4 in charge: two hosts\' deposit timeouts at once cannot both pass the day\'s cap while the program is waited for', async () => {
  const second = { ...OFFER, hostId: 'cd'.repeat(32) };
  let opened = 0;
  const leases = ['1', '2'].map((n) => n.padStart(32, '0'));
  const ticks: Array<() => void> = [];
  const host = fakeHost({
    open: async (): Promise<OpenResult> => ({ leaseId: leases[opened++]!, state: 'awaiting_first_tick' }),
    // Both ticks fail together, once both are in flight.
    tick: () => new Promise<TickResult>((_, reject) => {
      ticks.push(() => reject(new DepositTimeoutError()));
      if (ticks.length === 2) for (const t of ticks) t();
    }),
  });
  const k = timeoutCore(true, () => new Promise((r) => setTimeout(() => r(true), 100)));
  const dir = mkdtempSync(join(tmpdir(), 'door-two-'));
  const d = await start(host, { timeouts: k.core, depositTimeoutDailyCap: 5000n, offers: async () => [OFFER, second], registry: listedRegistry(dir, [OFFER.hostId, second.hostId]) });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: `${second.hostId}:${second.id}`, urls: URLS });
    const both = await Promise.all(leases.map((l) => d.post(`/v1/leases/${l}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })));
    assert.deepEqual(both.map((r) => r.status), [502, 502]);
    assert.deepEqual(leases.map((l) => d.ledger.get(l)!.lossKind).sort(), ['deposit_timeout', 'host_refused']);
    assert.equal(d.ledger.depositTimeoutSpendToday(d.clock.t), 5000n, 'at the cap, not over it');
    assert.equal(k.asked.filter((a) => a.startsWith('decide')).length, 1, 'the second saw the first\'s booking: no cap, nothing asked');
  } finally {
    d.close();
  }
});

test('N3: a tick whose send timed out answers 502 host_timeout, books host_refused (it may have been paid) and stops the lease', async () => {
  const host = fakeHost({ tick: async () => { throw new SendTimeoutError(); } });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: 'host_timeout' });
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.losses, 5000n);
    assert.equal(rec.lossKind, 'host_refused');
    assert.equal(rec.stopped, true);
    assert.deepEqual(d.settled, []);
    assert.equal(d.ledger.payerHasLoss('0xabc', d.clock.t), false);
  } finally {
    d.close();
  }
});

test('a tick that had its price before, and is booked, costs nothing more and stops the lease', async () => {
  const timedOut = Object.assign(new SendTimeoutError(), { cost: 0n });
  for (const error of [Object.assign(new HostError(402, 'already_paid'), { cause: new TickAlreadyPaidError() }), timedOut]) {
    const d = await start(fakeHost({ tick: async () => { throw error; } }));
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
      assert.equal(r.status, 502);
      const rec = d.ledger.get(LEASE)!;
      assert.equal(rec.losses ?? 0n, 0n);
      assert.equal(rec.stopped, true);
      assert.deepEqual(d.settled, []);
    } finally {
      d.close();
    }
  }
});

test('a tick is said to be booked once its cost is in the ledger, and not when the ledger cannot be written', async () => {
  const counted: TickResult = { paidIntervals: 1, paidThrough: 2_000_000, duplicate: false };
  const cases: Array<[name: string, tick: () => Promise<TickResult>, nextIndex: number, losses: Micro, stopped: boolean]> = [
    ['counted', async () => counted, 1, 0n, false],
    ['duplicate', async () => ({ ...counted, duplicate: true }), 0, 5000n, true],
    ['refused', async () => { throw new HostError(500, 'boom'); }, 0, 5000n, true],
    ['timed out', async () => { throw new SendTimeoutError(); }, 0, 5000n, true],
    ['a deposit timed out', async () => { throw new DepositTimeoutError(); }, 0, 5000n, true],
  ];
  for (const inCharge of [false, true]) {
    for (const [name, tick, nextIndex, losses, stopped] of cases) {
      let spent = 0n;
      const told: unknown[] = [];
      const host = fakeHost({
        tick: async () => { spent += 5000n; return await tick(); },
        spent: () => spent,
        booked: (id, index) => { const l = d.ledger.get(id)!; told.push([id, index, l.nextIndex, l.losses, l.stopped]); },
      });
      const timeouts = { inCharge, ask: () => {}, decide: async () => (await new Promise((r) => setTimeout(r, 20)), true) } as unknown as NonNullable<DoorDeps['timeouts']>;
      const d = await start(host, { timeouts });
      try {
        await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
        await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
        assert.deepEqual(told, [[LEASE, 0, nextIndex, losses, stopped]], `${name}, ${inCharge}`);
      } finally {
        d.close();
      }
    }
  }
  let told = 0;
  const host = fakeHost({ booked: () => void told++ }, new HostError(500, 'boom'));
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    d.ledger.loss = () => { throw new Error('the disk is full'); };
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 500);
    assert.equal(told, 0);
  } finally {
    d.close();
  }
});

/** A door whose host calls go through the real httpHostApi and HostQueue, onto a scripted host behind fetch. */
async function queuedDoor() {
  const clock = { t: 1_000_000 };
  const paidTicks: string[] = [];
  const deadlines: Array<number | undefined> = [];
  const held = new Map<string, () => void>();
  let opens = 0;
  let queuedTicks = 0;
  const host: typeof fetch = async (input, init) => {
    const req = new Request(input as string | URL | Request, init);
    const path = new URL(req.url).pathname;
    if (req.method === 'POST' && path === '/v1/leases') {
      return Response.json({ leaseId: (++opens).toString(16).padStart(32, '0'), state: 'awaiting_first_tick' });
    }
    const id = path.split('/')[3]!;
    if (req.method === 'GET') return Response.json({ lease: { ...lease(), id } });
    const { index } = (await req.json()) as { index: number };
    paidTicks.push(id);
    if (id === LEASE_1 && index === 0) await new Promise<void>((r) => held.set(id, r));
    return Response.json({ paidIntervals: index + 1, paidThrough: 31_000, duplicate: false });
  };
  const account = privateKeyToAccount(('0x' + '11'.repeat(32)) as `0x${string}`);
  let charged = 0n;
  const payer: DoorPayer = {
    address: account.address, account, clearPendingDeposit: () => undefined, resyncAll: async () => undefined, channels: async () => [], resync: async () => undefined, chargedNow: () => charged,
    charged: async () => charged,
    paidFetch: (_o, price) => (async (input, init) => {
      const res = await host(input, init);
      if (res.ok) charged += price;
      return res;
    }) as typeof fetch,
  };
  const queue = new HostQueue();
  const d = await start(fakeHost(), {
    now: () => clock.t,
    api: (o) => {
      const a = httpHostApi({ ...o, url: 'https://host.example' }, { payer, queue, fetch: host, now: () => clock.t });
      // Each tick is a status read for the tick, then the tick: both are counted as they are called.
      return {
        ...a,
        status: (...args) => (args[1]?.priority === 'high' && queuedTicks++, a.status(...args)),
        tick: (...args) => (queuedTicks++, deadlines.push(args[2]?.deadline), a.tick(...args)),
      };
    },
  });
  return { d, clock, paidTicks, deadlines, held, queuedTicks: () => queuedTicks };
}

test('R4: a tick whose deadline passes while queued behind another send is skipped: 503 retry_later, no host call, no loss, nothing settled', async () => {
  const q = await queuedDoor();
  const { d, clock } = q;
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const t = clock.t / 1000;
    const first = d.post(`/v1/leases/${LEASE_1}/ticks`, { index: 0 }, { 'payment-signature': pay('0xd1', '0xd1', 0, { validBefore: String(t + 600) }) });
    while (!q.held.has(LEASE_1)) await new Promise((r) => setTimeout(r, 2));
    // Lease 2's authorization is good for 110 s: its sends must start by 95 s from now.
    const second = d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xd2', '0xd2', 0, { validBefore: String(t + 110) }) });
    // Lease 1's read and tick, then lease 2's read and its tick, which waits in the host's queue.
    while (q.queuedTicks() < 4) await new Promise((r) => setTimeout(r, 2));
    clock.t += 95_000;
    q.held.get(LEASE_1)!();
    assert.equal((await first).status, 200);
    const r = await second;
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { error: 'retry_later' });

    assert.deepEqual(q.paidTicks, [LEASE_1], 'the skipped tick never reached the host');
    assert.equal(q.deadlines[0], (t + 600) * 1000 - 15_000, 'a tick send carries validBefore minus 15 s');
    assert.deepEqual(d.settled.map((s) => s.leaseId), [LEASE_1], 'nothing settled for the skipped tick');
    const rec = d.ledger.get(LEASE_2)!;
    assert.equal(rec.losses, 0n);
    assert.equal(rec.ticksPaidToHost, 0);
    assert.equal(rec.ticksPaidByRenter, 0);
    assert.equal(rec.stopped, false);

    // The renter retries the same index with a fresh authorization.
    const t2 = clock.t / 1000;
    const retry = await d.post(`/v1/leases/${LEASE_2}/ticks`, { index: 0 }, { 'payment-signature': pay('0xd2', '0xd3', 0, { validBefore: String(t2 + 120) }) });
    assert.equal(retry.status, 200);
    assert.equal(d.ledger.get(LEASE_2)!.ticksPaidByRenter, 1);
  } finally {
    d.close();
  }
});

test('R4: the 31st tick POST in a minute from one IP answers 429 before the gate, and the window slides', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
    for (let i = 0; i < 29; i++) assert.equal((await d.post(`/v1/leases/${'b'.repeat(32)}/ticks`, { index: 0 })).status, 404);
    const gated = d.gate.length;
    host.calls.length = 0;
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 });
    assert.equal(r.status, 429);
    assert.deepEqual(await r.json(), { error: 'rate_limited' });
    assert.equal(d.gate.length, gated);
    assert.deepEqual(host.calls, []);
    d.clock.t += 60_001;
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 })).status, 200);
  } finally {
    d.close();
  }
});

// ---------------------------------------------------------------------------
// Final review fixes

test('F-C1: an offer priced over the door maxima (open 10000, status 1000, tick 50000) is neither listed nor opened', async () => {
  for (const over of [{ openPrice: 10_001n }, { statusPrice: 1_001n }, { tickPrice: 50_001n }]) {
    const host = fakeHost();
    const d = await start(host, { offers: async () => [{ ...OFFER, ...over }] });
    try {
      assert.deepEqual(await (await d.get('/v1/offers')).json(), [], JSON.stringify(over, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
      assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 404);
      assert.deepEqual(host.calls, []);
    } finally {
      d.close();
    }
  }
  const atMax = await start(fakeHost(), { offers: async () => [{ ...OFFER, openPrice: 10_000n, statusPrice: 1_000n, tickPrice: 50_000n }] });
  try {
    assert.equal(((await (await atMax.get('/v1/offers')).json()) as unknown[]).length, 1);
    assert.equal((await atMax.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 200);
  } finally {
    atMax.close();
  }
});

test('F-I1: POST routes refuse any content-type but application/json with 415, before any host call or gate', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
      const r = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS }, { 'content-type': type });
      assert.equal(r.status, 415, String(type));
      assert.deepEqual(await r.json(), { error: 'unsupported_media_type' });
    }
    assert.deepEqual(host.calls, []);
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS }, { 'content-type': 'application/json; charset=utf-8' })).status, 200);
    const t = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'content-type': 'text/plain' });
    assert.equal(t.status, 415);
    assert.deepEqual(d.gate, []);
  } finally {
    d.close();
  }
});

test('F-I1: at most 30 opens an hour across all IPs; the 31st answers 503 capacity with no host call, and the window slides', async () => {
  let n = 0;
  const host = fakeHost({ open: async () => ({ leaseId: (++n).toString(16).padStart(32, '0'), state: 'awaiting_first_tick' }) });
  const d = await start(host, { trustProxy: true });
  try {
    for (let i = 0; i < 30; i++) {
      const r = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS }, { 'x-forwarded-for': `10.0.${i % 5}.1` });
      assert.equal(r.status, 200, `open ${i}`);
    }
    const r = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS }, { 'x-forwarded-for': '10.9.9.9' });
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { error: 'capacity' });
    assert.equal(n, 30);
    d.clock.t += 3_600_001;
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS }, { 'x-forwarded-for': '10.9.9.9' })).status, 200);
  } finally {
    d.close();
  }
});

test('F-I1: rejected rent payments do not spend the door-wide open quota, and 503 capacity releases claimed payment and payer lock', async () => {
  let n = 0;
  const host = fakeHost({ open: async () => ({ leaseId: (++n).toString(16).padStart(32, '0'), state: 'awaiting_first_tick' }) });
  const d = await start(host, { trustProxy: true });
  try {
    // 30 locally rejected rent payments across 3 IPs must not consume any door-wide open slot.
    for (let i = 0; i < 30; i++) {
      const r = await d.post('/v1/rent', { urls: URLS }, { 'x-forwarded-for': `10.0.${i % 3}.1`, 'payment-signature': '' });
      assert.equal(r.status, 400, `rejected rent ${i}`);
      assert.deepEqual(await r.json(), { error: 'bad_payment' });
    }
    assert.equal(n, 0);
    // All 30 door-wide open slots are still available to legitimate opens.
    for (let i = 0; i < 30; i++) {
      const r = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS }, { 'x-forwarded-for': `10.1.${i % 5}.1` });
      assert.equal(r.status, 200, `legitimate open ${i}`);
    }
    assert.equal(n, 30);
    // The 31st rent hits 503 capacity after admitPayment, and must release both claimed paymentKey and renting lock.
    const auth = { from: pad('0xaa', 40), to: pad('2', 40), value: '5000', validAfter: '0', validBefore: '9999999999', nonce: pad('0x99', 64) };
    const sig = b64({ x402Version: 2, payload: { authorization: auth } });
    const over = await d.post('/v1/rent', { urls: URLS }, { 'x-forwarded-for': '10.9.9.9', 'payment-signature': sig });
    assert.equal(over.status, 503);
    assert.deepEqual(await over.json(), { error: 'capacity' });
    // Once the window slides, retrying the exact same authorization succeeds (neither 409 busy nor 409 payment_reused).
    d.clock.t += 3_600_001;
    const retry = await d.post('/v1/rent', { urls: URLS }, { 'x-forwarded-for': '10.9.9.9', 'payment-signature': sig });
    assert.equal(retry.status, 200);
    assert.equal(n, 31);
  } finally {
    d.close();
  }
});

test('F-I1: door spend no renter paid for (opens, reads) is counted per UTC day and kept across a restart; a host_refused loss is the host\'s', async () => {
  const host = fakeHost({}, new HostError(500, 'internal'), { open: 1000n, status: 100n });
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(d.ledger.unpaidToday(d.clock.t), 1000n, 'the open');
    await d.get(`/v1/leases/${LEASE}`);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 1100n, 'a free read');
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 502);
    assert.equal(d.ledger.unpaidToday(d.clock.t), 1100n + 100n, 'the read before the tick; the lost tick is the host\'s (I3)');
    assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), 5000n);
    assert.equal(new DoorLedger(join(d.dir, 'ledger.json')).unpaidToday(d.clock.t), 1200n);
    assert.equal(d.ledger.unpaidToday(d.clock.t + 86_400_000), 0n, 'a new UTC day starts at zero');
  } finally {
    d.close();
  }
});

test('F-I1: past 500000 micro-USDC of unpaid spend in a UTC day, opens, ticks and uncached reads answer 503 capacity', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.get(`/v1/leases/${LEASE}`);
    d.ledger.addUnpaid(500_000n, d.clock.t);
    host.calls.length = 0;
    const open = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(open.status, 503);
    assert.deepEqual(await open.json(), { error: 'capacity' });
    const tick = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(tick.status, 503);
    assert.deepEqual(await tick.json(), { error: 'capacity' });
    assert.deepEqual(d.gate, [], 'refused before the payment gate');
    d.clock.t += 6_000;
    const st = await d.get(`/v1/leases/${LEASE}`);
    assert.equal(st.status, 200, 'a cached status is still served');
    assert.equal((await d.get(`/v1/leases/${LEASE}/output/0`)).status, 404);
    assert.deepEqual(host.calls, [], 'no host call past the cap');
    // The next UTC day.
    d.clock.t += 86_400_000;
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
  } finally {
    d.close();
  }
  const fresh = await start(fakeHost());
  try {
    await fresh.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    fresh.ledger.addUnpaid(500_000n, fresh.clock.t);
    const r = await fresh.get(`/v1/leases/${LEASE}`);
    assert.equal(r.status, 503, 'nothing cached to serve');
    assert.deepEqual(await r.json(), { error: 'capacity' });
  } finally {
    fresh.close();
  }
});

test('F-I3: after the payment verifies the door reads the status fresh; a lease that just finished gets 409 and no host tick, no settle, no loss', async () => {
  for (const [state, error] of [['done', 'lease_done'], ['closed', 'not_running']] as const) {
    let now: 'running' | typeof state = 'running';
    const host = fakeHost({ status: async () => lease({ state: now }) });
    const d = await start(host);
    try {
      await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      await d.get(`/v1/leases/${LEASE}`);
      now = state; // the job finished inside the door's 5 s status cache
      host.calls.length = 0;
      const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xf1', `0x${state === 'done' ? 'f1' : 'f2'}`) });
      assert.equal(r.status, 409, state);
      assert.deepEqual(await r.json(), { error });
      assert.equal(d.gate.length, 1, 'the payment verified');
      assert.deepEqual(host.calls, ['status:tick'], 'one fresh read, no host tick');
      assert.deepEqual(d.settled, []);
      const rec = d.ledger.get(LEASE)!;
      assert.equal(rec.losses, 0n);
      assert.equal(rec.stopped, false);
      assert.equal(rec.ticksPaidToHost, 0);
    } finally {
      d.close();
    }
  }
});

test('F-I3: a tick reads the status once, fresh, even with a fresh cached status, then pays the host; a failed read pays no tick', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.get(`/v1/leases/${LEASE}`);
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
    assert.deepEqual(host.calls, ['open', 'status', 'status:tick', 'tick:0']);
  } finally {
    d.close();
  }
  const broken = fakeHost({ status: async () => { throw new HostError(500, 'internal'); } });
  const d2 = await start(broken);
  try {
    await d2.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d2.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(r.status, 502);
    assert.ok(!broken.calls.some((c) => c.startsWith('tick:')));
    assert.deepEqual(d2.settled, []);
    assert.equal(d2.ledger.get(LEASE)!.losses, 0n);
  } finally {
    d2.close();
  }
});

test('minor: a host tick answer with duplicate: true is 409 duplicate, nothing settles, and the door books the loss and stops the lease', async () => {
  const host = fakeHost({ tick: async (_id, index) => (host.calls.push(`tick:${index}`), { paidIntervals: 1, paidThrough: 31_000, duplicate: true }) });
  const d = await start(host, { api: () => ({ ...host.api, spent: (() => { let n = 0n; return () => (n += 5000n) - 5000n; })() }) });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'duplicate' });
    assert.deepEqual(d.settled, []);
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.ticksPaidByRenter, 0);
    assert.equal(rec.stopped, true);
    assert.equal(rec.lossKind, 'host_refused');
  } finally {
    d.close();
  }
});

test('paymentIdOf: a batch voucher is identified by its channel payer, channel id and cumulative amount', () => {
  const req = (h: string) => ({ headers: { 'payment-signature': h } }) as unknown as Parameters<typeof paymentIdOf>[0];
  assert.deepEqual(paymentIdOf(req(voucher('0xAB', '5000'))), { kind: 'batch', from: pad('0xab', 40), channelId: CHANNEL, maxClaimable: '5000' });
  // A deposit carries an EIP-3009 authorization with a window, like an exact payment; a voucher has none.
  assert.deepEqual(paymentIdOf(req(voucher('0xAB', '105000', 'deposit'))), { kind: 'batch', from: pad('0xab', 40), channelId: CHANNEL, maxClaimable: '105000', validAfter: 0, validBefore: 9999999999 });
  assert.equal(paymentIdOf(req(voucher('0xab', '105000', 'deposit', { deposit: { amount: '1', authorization: { permit2Authorization: {} } } }))), 'bad', 'a permit2 deposit');
  assert.equal(paymentIdOf(req(voucher('0xab', '105000', 'deposit', { deposit: { amount: '1', authorization: { erc3009Authorization: { validAfter: '0', validBefore: 'soon' } } } }))), 'bad', 'a non-numeric window');
  assert.equal(paymentIdOf(req(voucher('0xab', '5000', 'voucher', { authorization: { from: pad('0xab', 40) } }))), 'bad', 'a voucher beside an authorization');
  assert.equal(paymentIdOf(req(voucher('0xab', 'five'))), 'bad', 'a non-decimal amount');
  const exact = paymentIdOf(req(pay('0xa1', '0x01')));
  assert.equal(typeof exact === 'object' && exact.kind, 'exact');
});

test('a batch voucher re-sent for the next index is never payment_reused: the channel state is the authority, not the door', async () => {
  const d = await start(fakeHost());
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const v = voucher('0xab', '5000');
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': v })).status, 200);
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 }, { 'payment-signature': v })).status, 200);
    assert.equal(d.ledger.get(LEASE)?.payer, pad('0xab', 40), 'the channel payer is the ledger payer');
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 2 }, { 'payment-signature': pay('0xa1', '0x01') })).status, 200);
    const again = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 3 }, { 'payment-signature': pay('0xa1', '0x01') });
    assert.equal(again.status, 409, 'an exact authorization is still one payment');
    assert.deepEqual(await again.json(), { error: 'payment_reused' });
  } finally {
    d.close();
  }
});

test('a deposit whose authorization window cannot outlast verify-to-settle is 400 authorization_window, like an exact payment', async () => {
  const d = await start(fakeHost());
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const t = Math.floor(d.clock.t / 1000);
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': voucher('0xab', '105000', 'deposit', {}, { validBefore: String(t + MIN_WINDOW_SECONDS - 1) }) });
    assert.equal(r.status, 400);
    assert.deepEqual(await r.json(), { error: 'authorization_window' });
    assert.equal(d.gate.length, 0, 'refused before the gate');
    const ok = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': voucher('0xab', '105000', 'deposit', {}, { validBefore: String(t + MIN_WINDOW_SECONDS + 1) }) });
    assert.equal(ok.status, 200);
  } finally {
    d.close();
  }
});

test('isPayerFault: the batch codes for a payer with no balance or a bad signature count against the payer; a lapsed window does not', () => {
  for (const fault of ['invalid_batch_settlement_evm_insufficient_balance', 'invalid_batch_settlement_evm_receive_authorization_signature', 'invalid_batch_settlement_evm_voucher_signature']) assert.equal(isPayerFault(fault), true, fault);
  for (const transient of ['invalid_batch_settlement_evm_payload_authorization_valid_before', 'invalid_batch_settlement_evm_deposit_transaction_failed', 'invalid_batch_settlement_evm_rpc_read_failed']) assert.equal(isPayerFault(transient), false, transient);
});

test('facilitatorOffersBatch: true when /supported lists batch-settlement on the network, false when it does not or the facilitator is unreachable', async () => {
  const fac = (kinds: object[]) => createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(req.url?.startsWith('/supported') ? { kinds, extensions: [], signers: {} } : {})); }).listen(0, '127.0.0.1');
  const url = (s: ReturnType<typeof createServer>) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  const both = fac([{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }, { x402Version: 2, scheme: 'batch-settlement', network: 'eip155:8453' }]);
  const exactOnly = fac([{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }, { x402Version: 2, scheme: 'batch-settlement', network: 'eip155:84532' }]);
  await Promise.all([both, exactOnly].map((s) => new Promise((r) => s.once('listening', r))));
  try {
    assert.equal(await facilitatorOffersBatch(url(both), 'eip155:8453'), true);
    assert.equal(await facilitatorOffersBatch(url(exactOnly), 'eip155:8453'), false);
    assert.equal(await facilitatorOffersBatch('http://127.0.0.1:1', 'eip155:8453'), false);
  } finally {
    both.close();
    exactOnly.close();
  }
});

test('with batch not offered, the 402 lists exact only and the door still answers (never a 500)', async () => {
  const fac = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(req.url?.startsWith('/supported') ? { kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }], extensions: [], signers: {} } : {})); }).listen(0, '127.0.0.1');
  await new Promise((r) => fac.once('listening', r));
  const d = await start(fakeHost(), { x402: { payTo: PAY_TO, network: 'eip155:8453', facilitatorUrl: `http://127.0.0.1:${(fac.address() as AddressInfo).port}`, claimKey: CLAIM_KEY, channelDir: mkdtempSync(join(tmpdir(), 'ch-')) }, offerBatch: false });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 });
    assert.equal(r.status, 402);
    const required = JSON.parse(Buffer.from(r.headers.get('payment-required')!, 'base64').toString()) as { accepts: Array<Record<string, unknown>> };
    assert.deepEqual(required.accepts.map((a) => a.scheme), ['exact']);
  } finally {
    d.close();
    fac.close();
  }
});

test('a voucher on a channel whose payer asked to withdraw is 409 channel_withdrawing before the gate: the door will not pay a host for it', async () => {
  const d = await start(fakeHost(), { withdrawing: async (channelId) => channelId === CHANNEL });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const r = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': voucher('0xab', '5000') });
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'channel_withdrawing' });
    assert.equal(d.gate.length, 0);
    // An exact payment from the same payer is unaffected.
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': pay('0xab', '0x01') })).status, 200);
  } finally {
    d.close();
  }
});

test('tickGuard releases ticking when withdrawing() rejects so subsequent ticks are not stuck at 409 busy', async () => {
  let failOnce = true;
  const d = await start(fakeHost(), {
    withdrawing: async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('disk_io_error');
      }
      return false;
    },
  });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const first = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': voucher('0xab', '5000') });
    assert.equal(first.status, 500);
    // Lease must not be wedged in `ticking` (409 busy): retry succeeds.
    const retry = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'payment-signature': voucher('0xab', '5000') });
    assert.equal(retry.status, 200);
  } finally {
    d.close();
  }
});

test('GET /v1/offers carries the leases served per host, and GET /v1/recent lists paid leases newest first with a short id', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    const before = (await (await d.get('/v1/offers')).json()) as Array<{ leases: number; lastLeaseAt?: number }>;
    assert.equal(before[0]!.leases, 0);
    assert.equal(before[0]!.lastLeaseAt, undefined);
    assert.deepEqual(await (await d.get('/v1/recent')).json(), []);

    // An open alone is not a lease served.
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 200);
    assert.equal(((await (await d.get('/v1/offers')).json()) as Array<{ leases: number }>)[0]!.leases, 0);
    assert.deepEqual(await (await d.get('/v1/recent')).json(), []);

    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xAbC' })).status, 200);
    const after = (await (await d.get('/v1/offers')).json()) as Array<{ leases: number; lastLeaseAt?: number }>;
    assert.equal(after[0]!.leases, 1);
    assert.equal(after[0]!.lastLeaseAt, 1_000_000);

    const recent = (await (await d.get('/v1/recent')).json()) as Array<Record<string, unknown>>;
    assert.equal(recent.length, 1);
    assert.deepEqual(recent[0], { id: LEASE.slice(0, 8), createdAt: 1_000_000, ticks: 1, payer: '0xabc', state: 'running' });
    assert.ok(!JSON.stringify(recent).includes(LEASE), 'the full lease id is a capability and never listed');
    const cors = await fetch(`${d.base}/v1/recent`, { headers: { origin: 'https://elsewhere.example' } });
    assert.equal(cors.headers.get('access-control-allow-origin'), '*');
  } finally {
    d.close();
  }
});

test('readBudget: 40 free reads, 8 more per tick, and one per paid minute', () => {
  assert.equal(readBudget(0, 30), 40);
  assert.equal(readBudget(1, 30), 48);
  assert.equal(readBudget(2, 30), 57);
  assert.equal(readBudget(1, 3600), 108);
});

test('readBudget: a poisoned pre-bound interval is capped at one day', () => {
  assert.equal(readBudget(1, 1_000_000_000), 1488, 'one day of paid minutes, not ~16.7m reads');
  assert.equal(readBudget(1, 86_400), 1488);
});

// ---------------------------------------------------------------------------
// POST /v1/rent: open a lease and pay its first tick in one x402 call

test('rent: one call opens the lease and pays tick 0; the ledger counts the open, the host tick and the renter tick, and it settles once at the tick price', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    const r = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'x-test-payer': '0xabc' });
    assert.equal(r.status, 200);
    const body = (await r.json()) as Record<string, unknown>;
    assert.equal(body.leaseId, LEASE);
    assert.equal(body.paidIntervals, 1);
    assert.equal(body.paidThrough, 1_030_000, 'what the tick bought, not the earlier time the host names');
    assert.deepEqual(body.next, { path: `/v1/leases/${LEASE}/ticks`, index: 1 });
    assert.equal((body.offer as { offerId: string }).offerId, OFFER_ID);
    assert.deepEqual(host.calls, ['open', 'tick:0'], 'no status read: a lease just opened cannot have finished');
    assert.deepEqual(host.opened, [{ image: 'charter-job-fetch', args: { URLS: URLS.join(',') } }]);
    assert.deepEqual(d.settled, [{ leaseId: LEASE, price: 5000n }]);
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.offerId, OFFER_ID);
    assert.equal(rec.nextIndex, 1);
    assert.equal(rec.ticksPaidToHost, 1);
    assert.equal(rec.ticksPaidByRenter, 1);
    assert.equal(rec.payer, '0xabc');
    // The lease goes on through the tick route.
    assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 })).status, 200);
  } finally {
    d.close();
  }
});

test('rent and tick: a host tick answer cannot overwrite the door leaseId or state, and only its validated tick fields are shown', async () => {
  // A host is an untrusted operator: its tick answer carries a leaseId and state of its own, plus door fields
  // (next, offer) and junk. The rent answer once spread that answer after the door's leaseId/state, so a host
  // could tell the renter a paid, running lease was a different, closed one.
  const host = fakeHost({
    tick: async (_id, index) =>
      ({
        paidIntervals: index + 1,
        paidThrough: 31_000,
        duplicate: false,
        leaseId: 'b'.repeat(32),
        state: 'closed',
        next: { path: '/v1/leases/evil/ticks', index: 99 },
        offer: { offerId: 'evil' },
        note: 'host says hi',
      }) as TickResult,
  });
  const d = await start(host);
  try {
    const r = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'x-test-payer': '0xabc' });
    assert.equal(r.status, 200);
    const body = (await r.json()) as Record<string, unknown>;
    assert.equal(body.leaseId, LEASE, "the door's leaseId, not the host's");
    assert.equal(body.state, 'running', "the door's state, not the host's closed");
    assert.equal(body.paidIntervals, 1);
    assert.equal(body.paidThrough, 1_030_000, 'what the tick bought, not the earlier time the host names');
    assert.equal(body.duplicate, false);
    assert.deepEqual(body.next, { path: `/v1/leases/${LEASE}/ticks`, index: 1 });
    assert.equal((body.offer as { offerId: string }).offerId, OFFER_ID);
    assert.equal(body.note, undefined, 'no other host field rides along');
    // The tick route answers the host body too: the same shaping keeps it to the tick fields.
    const t = await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 });
    assert.equal(t.status, 200);
    assert.deepEqual(await t.json(), { paidIntervals: 2, paidThrough: 1_060_000, duplicate: false });
  } finally {
    d.close();
  }
  // A time of the wrong type is not shown as the host sent it: the hour was counted, and the door knows what it bought.
  const lying = fakeHost({
    tick: async () => ({ paidIntervals: 1, paidThrough: 'tomorrow', duplicate: false, leaseId: 'b'.repeat(32), state: 'closed' }) as unknown as TickResult,
  });
  const d2 = await start(lying);
  try {
    const r = await d2.post('/v1/rent', { offerId: OFFER_ID, urls: URLS });
    assert.equal(r.status, 200);
    const body = (await r.json()) as Record<string, unknown>;
    assert.equal(body.leaseId, LEASE);
    assert.equal(body.state, 'running');
    assert.equal(body.paidThrough, 1_030_000, 'what the tick bought, in place of a time that is no number');
  } finally {
    d2.close();
  }
});

/** What a host may answer 200 with that does not say it counted tick 0. */
const NOT_COUNTED: Array<[string, unknown]> = [
  ['an empty body', ''],
  ['a page', '<html>OK</html>'],
  ['null', null],
  ['a list', []],
  ['an empty object', {}],
  ['an error', { error: 'internal' }],
  ['a count that is no number', { paidIntervals: 'one', paidThrough: 31_000, duplicate: false }],
  ['a count that is not whole', { paidIntervals: 1.5, paidThrough: 31_000, duplicate: false }],
  ['a count without this tick', { paidIntervals: 0, paidThrough: 31_000, duplicate: false }],
  ['no word on duplicate', { paidIntervals: 1, paidThrough: 31_000 }],
  ['a duplicate that is no yes or no', { paidIntervals: 1, paidThrough: 31_000, duplicate: 'no' }],
];

for (const route of ['tick', 'rent'] as const) {
  test(`${route}: a host that answers 200 without saying it counted the tick has not sold it: the renter is not charged, and the host answers for it`, async () => {
    for (const [what, answer] of NOT_COUNTED) for (const took of [5000n, 0n]) {
      const about = `${what}, ${took} taken`;
      let spent = 0n;
      const host = fakeHost({ tick: async () => ((spent += took), answer as TickResult), spent: () => spent });
      const d = await start(host);
      try {
        if (route === 'tick') await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
        const r = route === 'tick'
          ? await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })
          : await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'x-test-payer': '0xabc' });
        assert.equal(r.status, 502, about);
        assert.equal(((await r.json()) as { error: string }).error, 'bad_host_answer', about);
        assert.deepEqual(d.settled, [], `${about}: the renter's payment does not settle`);
        const rec = d.ledger.get(LEASE)!;
        assert.deepEqual([rec.ticksPaidToHost, rec.ticksPaidByRenter], [0, 0], about);
        assert.equal(rec.losses, took, about);
        assert.equal(rec.lossKind, took > 0n ? 'host_refused' : undefined, about);
        assert.equal(d.ledger.hostLossToday(OFFER.hostId, d.clock.t), took, about);
        assert.equal(d.ledger.payerHasLoss('0xabc', d.clock.t), false, `${about}: not the renter's fault`);
      } finally {
        d.close();
      }
    }
  });
}

test('rent: with no offerId the door picks the cheapest listed offer that carries the job image', async () => {
  const pricey: Offer = { ...OFFER, id: 'o2', tickPrice: 9000n };
  const host = fakeHost();
  const d = await start(host, { offers: async () => [pricey, OFFER] });
  try {
    const r = await d.post('/v1/rent', { urls: URLS });
    assert.equal(r.status, 200);
    assert.equal(d.ledger.get(LEASE)!.offerId, OFFER_ID);
    assert.deepEqual(d.settled, [{ leaseId: LEASE, price: 5000n }]);
  } finally {
    d.close();
  }
});

test('rent: a large host is picked without an offerId for Rattle only, and by name for anything it runs', async () => {
  const large: Offer = { ...OFFER, hostId: 'cd'.repeat(32), id: 'big', tickPrice: 300_000n, images: ['charter-job-fetch', 'charter-job-rattle'], rattle: ['prove'] };
  const d = await start(fakeHost(), { offers: async () => [large], largeHosts: new Set([large.hostId]), registry: listedRegistry(mkdtempSync(join(tmpdir(), 'charter-large-')), [large.hostId]) });
  try {
    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 404);
    assert.deepEqual(d.settled, []);
    assert.equal((await d.post('/v1/rent', { rattle: { files: { 'src/main.rt': 'fn main() {}' } } })).status, 200);
    assert.deepEqual(d.settled.map((s) => s.price), [300_000n]);
  } finally {
    d.close();
  }
  const d2 = await start(fakeHost(), { offers: async () => [large], largeHosts: new Set([large.hostId]), registry: listedRegistry(mkdtempSync(join(tmpdir(), 'charter-large-')), [large.hostId]) });
  try {
    assert.equal((await d2.post('/v1/rent', { offerId: `${large.hostId}:big`, urls: URLS })).status, 200);
  } finally {
    d2.close();
  }
});

test('rent: a bad body, an unknown offer or an image the offer lacks is refused before the gate with no host call', async () => {
  const host = fakeHost();
  const d = await start(host);
  try {
    assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID })).status, 400);
    assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID, urls: ['ftp://x'] })).status, 400);
    assert.equal((await d.post('/v1/rent', { offerId: 'nope:o1', urls: URLS })).status, 404);
    const img = await d.post('/v1/rent', { offerId: OFFER_ID, python: { script: 'print(1)' } });
    assert.equal(img.status, 400);
    assert.deepEqual(await img.json(), { error: 'image_not_offered' });
    // No offer carries python, so with no offerId there is nothing to rent.
    assert.equal((await d.post('/v1/rent', { python: { script: 'print(1)' } })).status, 404);
    assert.deepEqual(d.gate, []);
    assert.deepEqual(host.calls, []);
  } finally {
    d.close();
  }
});

test('rent: a host open that fails answers 502 and nothing settles; a tick that fails after the open answers 502 with the leaseId, the lease kept for the tick route', async () => {
  const failOpen = fakeHost({ open: async () => { throw new HostError(500, 'boom'); } });
  const a = await start(failOpen);
  try {
    const r = await a.post('/v1/rent', { offerId: OFFER_ID, urls: URLS });
    assert.equal(r.status, 502);
    assert.deepEqual(a.settled, []);
    assert.equal(a.ledger.get(LEASE), undefined);
  } finally {
    a.close();
  }
  const failTick = fakeHost({}, (n) => (n === 1 ? new Error('network') : undefined));
  const b = await start(failTick);
  try {
    const r = await b.post('/v1/rent', { offerId: OFFER_ID, urls: URLS });
    assert.equal(r.status, 502);
    assert.equal(((await r.json()) as { leaseId?: string }).leaseId, LEASE);
    assert.deepEqual(b.settled, []);
    assert.equal(b.ledger.get(LEASE)!.ticksPaidByRenter, 0);
    // The renter pays tick 0 again through the tick route.
    assert.equal((await b.post(`/v1/leases/${LEASE}/ticks`, { index: 0 })).status, 200);
  } finally {
    b.close();
  }
});

test('rent: a boot that closes the lease at open answers 502 with its reason, no tick is paid and nothing settles', async () => {
  const host = fakeHost({ open: async () => ({ leaseId: LEASE, state: 'closed', closedReason: 'boot_failed', error: 'no disk' }) });
  const d = await start(host);
  try {
    const r = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS });
    assert.equal(r.status, 502);
    assert.deepEqual(await r.json(), { error: 'boot_failed', leaseId: LEASE, state: 'closed', closedReason: 'boot_failed', detail: 'no disk' });
    assert.ok(!host.calls.some((c) => c.startsWith('tick')));
    assert.deepEqual(d.settled, []);
  } finally {
    d.close();
  }
});

test('rent: a settlement failure after the host tick books the loss and stops the lease', async () => {
  const host = fakeHost();
  const d = await start(host, { testHooks: { settle: () => { throw new Error(PAYER_FAULT); } } });
  try {
    const r = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'x-test-payer': '0xabc' });
    assert.equal(r.status, 402);
    const rec = d.ledger.get(LEASE)!;
    assert.equal(rec.ticksPaidToHost, 1);
    assert.equal(rec.ticksPaidByRenter, 0);
    assert.equal(rec.losses, 5000n);
    assert.equal(rec.stopped, true);
  } finally {
    d.close();
  }
});

test('rent: a blocked payer is refused 403 after verify and before any open', async () => {
  const host = fakeHost({ open: counterOpen() });
  let fail = true;
  const d = await start(host, { testHooks: { settle: () => { if (fail) throw new Error(PAYER_FAULT); } } });
  try {
    assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'x-test-payer': '0xabc', 'payment-signature': pay('0xd1', '0x01') })).status, 402);
    fail = false;
    host.calls.length = 0;
    const r = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'x-test-payer': '0xABC', 'payment-signature': pay('0xd2', '0x02') });
    assert.equal(r.status, 403);
    assert.deepEqual(await r.json(), { error: 'payer_blocked' });
    assert.deepEqual(host.calls, [], 'no open for a blocked payer');
  } finally {
    d.close();
  }
});

test('rent: one exact authorization cannot rent twice, and a bad or short-lived payment is refused before the gate', async () => {
  const host = fakeHost({ open: counterOpen() });
  const d = await start(host);
  try {
    assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'payment-signature': pay('0xd1', '0x01') })).status, 200);
    host.calls.length = 0;
    const again = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'payment-signature': pay('0xd1', '0x01', 1) });
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'payment_reused' });
    assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'payment-signature': 'garbage' })).status, 400);
    const soon = String(Math.floor(1_000_000 / 1000) + 30);
    const short = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'payment-signature': pay('0xd3', '0x03', 0, { validBefore: soon }) });
    assert.equal(short.status, 400);
    assert.deepEqual(await short.json(), { error: 'authorization_window' });
    assert.deepEqual(host.calls, []);
  } finally {
    d.close();
  }
});

test('rent: the open rate limits refuse before the gate with no host call', async () => {
  const d = await start(fakeHost({ open: counterOpen() }));
  try {
    for (let i = 0; i < 10; i++) await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'payment-signature': pay('0xd1', `0x${(i + 1).toString(16)}`) });
    const r = await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS }, { 'payment-signature': pay('0xd1', '0xff') });
    assert.equal(r.status, 429, 'rent shares the per-IP open limit');
  } finally {
    d.close();
  }
});

test('rent, real gate: a bare probe (no body, no content type) gets the 402 challenge at the default offer price, and opens nothing', async () => {
  await withRealDoor(async (d) => {
    const bare = await fetch(d.base + '/v1/rent', { method: 'POST' });
    assert.equal(bare.status, 402);
    const required = JSON.parse(Buffer.from(bare.headers.get('payment-required')!, 'base64').toString()) as { accepts: Array<Record<string, unknown>>; extensions?: { bazaar?: unknown } };
    // Exact first: a rent is one call, and CDP's Bazaar refuses a resource whose first option is batch.
    assert.deepEqual(required.accepts.map((a) => a.scheme), ['exact', 'batch-settlement']);
    for (const a of required.accepts) assert.equal(a.amount, '5000');
    assert.ok(required.extensions?.bazaar, 'the rent route declares itself to the Bazaar too');
    assert.equal(bare.headers.get('access-control-allow-origin'), '*');
    // An empty JSON body is a probe too.
    assert.equal((await d.post('/v1/rent', {})).status, 402);
    // A full body gets the challenge for its offer.
    assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID, urls: URLS })).status, 402);
    // A body that is present and wrong is told so before it is asked to pay.
    assert.equal((await d.post('/v1/rent', { offerId: OFFER_ID })).status, 400);
    assert.equal(d.ledger.all().length, 0, 'no lease opened by any of it');
  });
});

test('GET /openapi.json describes the paid rent route for x402 indexes, with the free routes marked public', async () => {
  const d = await start(fakeHost());
  try {
    const r = await d.get('/openapi.json');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    const doc = (await r.json()) as {
      openapi: string;
      info: { title: string; version: string; 'x-guidance': string };
      paths: Record<string, Record<string, { 'x-payment-info'?: { price: Record<string, string>; protocols: unknown[] }; security?: unknown[]; requestBody?: unknown; responses: Record<string, unknown> }>>;
    };
    assert.match(doc.openapi, /^3\.1\./);
    assert.equal(doc.info.title, 'Charter');
    assert.match(doc.info['x-guidance'], /POST \/v1\/rent/);
    assert.match(doc.info['x-guidance'], /\/v1\/leases\/\{leaseId\}\/ticks/);
    assert.doesNotMatch(doc.info['x-guidance'], /home\.sleep/, 'sleep is off on this door');
    const rent = doc.paths['/v1/rent']!.post!;
    assert.deepEqual(rent['x-payment-info'], { price: { mode: 'fixed', currency: 'USD', amount: '0.005000' }, protocols: [{ x402: {} }] });
    assert.ok(rent.requestBody);
    assert.ok(rent.responses['200'] && rent.responses['402']);
    for (const [p, m] of [['/v1/offers', 'get'], ['/v1/leases', 'post'], ['/v1/leases/{leaseId}', 'get'], ['/v1/hosts', 'get'], ['/v1/hosts', 'post']] as const) {
      assert.deepEqual(doc.paths[p]![m]!.security, [], `${m} ${p} is public`);
      assert.equal(doc.paths[p]![m]!['x-payment-info'], undefined);
    }
    assert.equal(doc.paths['/v1/leases/{leaseId}/ticks'], undefined, 'the tick route is in the guidance, not probed: it needs a live lease');
    for (const [p, m] of [['/v1/grants', 'post'], ['/v1/grants', 'get'], ['/v1/grants/{id}', 'get']] as const) {
      assert.deepEqual(doc.paths[p]![m]!.security, [], `${m} ${p} is public`);
      assert.equal(doc.paths[p]![m]!['x-payment-info'], undefined);
    }
    const pitch = doc.paths['/v1/grants']!.post!;
    assert.ok(pitch.requestBody);
    assert.ok(pitch.responses['201'] && pitch.responses['400'] && pitch.responses['409'] && pitch.responses['429'] && pitch.responses['503']);
    assert.ok(doc.paths['/v1/grants']!.get!.responses['200']);
    const getGrant = doc.paths['/v1/grants/{id}']!.get!;
    assert.ok(getGrant.responses['200'] && getGrant.responses['403'] && getGrant.responses['404']);
    // The fund and keepHome objects always carry every field when present (src/door/grants.ts `readFundPublic`,
    // src/door/server.ts keepHome), so the doc must say so — generated clients would otherwise treat them as optional.
    type Schema = { content: { 'application/json': { schema: { properties: Record<string, { required?: string[] }> } } } };
    const grants200 = (doc.paths['/v1/grants']!.get!.responses['200'] as Schema).content['application/json'].schema;
    assert.deepEqual(grants200.properties.fund.required, ['address', 'balanceMicro', 'grantsLeft', 'open']);
    const grant200 = (getGrant.responses['200'] as Schema).content['application/json'].schema;
    assert.deepEqual(grant200.properties.keepHome.required, ['allowanceId', 'ownerToken', 'approveUrl', 'state', 'message']);
    for (const m of ['get', 'post'] as const) {
      const op = doc.paths['/v1/leases/{leaseId}/receipt']![m]!;
      assert.deepEqual(op.security, [], `${m} receipt is public`);
      assert.equal(op['x-payment-info'], undefined);
      assert.ok(op.responses['200']);
    }
    assert.ok(doc.paths['/v1/leases/{leaseId}/receipt']!.post!.requestBody);
  } finally {
    d.close();
  }
});

test('GET /openapi.json documents GET /v1/door and GET /v1/recent as free routes', async () => {
  const d = await start(fakeHost());
  try {
    const doc = (await (await d.get('/openapi.json')).json()) as {
      paths: Record<string, Record<string, {
        operationId?: string;
        security?: unknown[];
        'x-payment-info'?: unknown;
        responses: Record<string, { content: { 'application/json': { schema: {
          type?: string;
          properties?: Record<string, unknown>;
          required?: string[];
          items?: { type?: string; properties?: Record<string, unknown>; required?: string[] };
        } } } }>;
      }>>;
    };
    // /v1/door names the payee and the receipt signer an agent checks before paying (src/door/server.ts:520).
    const door = doc.paths['/v1/door']!.get!;
    assert.deepEqual(door.security, [], 'GET /v1/door is public');
    assert.equal(door['x-payment-info'], undefined);
    const door200 = door.responses['200']!.content['application/json'].schema;
    assert.deepEqual(door200.required, ['payTo', 'network']);
    for (const f of ['payTo', 'network', 'payer', 'receiptSigner', 'referral']) assert.ok(door200.properties![f], `door 200 carries ${f}`);
    // /v1/recent lists the 12 newest leases a renter paid for (src/door/server.ts:787).
    const recent = doc.paths['/v1/recent']!.get!;
    assert.deepEqual(recent.security, [], 'GET /v1/recent is public');
    assert.equal(recent['x-payment-info'], undefined);
    const recent200 = recent.responses['200']!.content['application/json'].schema;
    assert.equal(recent200.type, 'array');
    assert.deepEqual(recent200.items!.required, ['id', 'createdAt', 'ticks']);
    for (const f of ['id', 'createdAt', 'ticks', 'payer', 'state', 'landing']) assert.ok(recent200.items!.properties![f], `recent item carries ${f}`);
  } finally {
    d.close();
  }
});

test('GET /openapi.json requires a job for POST /v1/leases and lists its errors', async () => {
  const d = await start(fakeHost());
  try {
    const doc = (await (await d.get('/openapi.json')).json()) as {
      paths: Record<string, Record<string, {
        security?: unknown[];
        requestBody?: { content: { 'application/json': { schema: { required?: string[]; oneOf?: unknown } } } };
        responses: Record<string, { content: { 'application/json': { schema: { properties?: Record<string, unknown> } } } }>;
      }>>;
    };
    // A body with no job always 400s (src/door/server.ts:811-813, src/jobs.ts:77-93), so the doc must require exactly one of the three.
    const post = doc.paths['/v1/leases']!.post!;
    const body = post.requestBody!.content['application/json'].schema;
    assert.ok(body.required!.includes('offerId'));
    assert.deepEqual(body.oneOf, [{ required: ['python'] }, { required: ['rattle'] }, { required: ['urls'] }, { required: ['home'] }]);
    for (const code of ['200', '400', '404', '409', '429', '502', '503']) assert.ok(post.responses[code], `POST /v1/leases documents ${code}`);
    const props = post.responses['200']!.content['application/json'].schema.properties!;
    for (const f of ['leaseId', 'state', 'closedReason', 'error', 'referral']) assert.ok(props[f], `leases 200 carries ${f}`);
    // Reads can hit the free-read budget, capacity, or a silent host too (src/door/server.ts:1221-1225).
    for (const p of ['/v1/leases/{leaseId}', '/v1/leases/{leaseId}/output/{part}']) {
      for (const code of ['429', '502', '503']) assert.ok(doc.paths[p]!.get!.responses[code], `GET ${p} documents ${code}`);
    }
  } finally {
    d.close();
  }
});

test('GET /openapi.json names a reachable contact: the repo issues always, an email only when the door is given one', async () => {
  const plain = await start(fakeHost());
  try {
    const doc = (await (await plain.get('/openapi.json')).json()) as { info: { contact: { name: string; url: string; email?: string } } };
    assert.equal(doc.info.contact.url, 'https://github.com/drew-dot-com/charter/issues');
    assert.equal(doc.info.contact.email, undefined);
  } finally {
    plain.close();
  }
  const mailed = await start(fakeHost(), { contactEmail: 'ops@example.com' });
  try {
    const doc = (await (await mailed.get('/openapi.json')).json()) as { info: { contact: { email?: string } } };
    assert.equal(doc.info.contact.email, 'ops@example.com');
  } finally {
    mailed.close();
  }
});

test('GET /openapi.json prices rent as a range when the listed offers differ in price', async () => {
  const d = await start(fakeHost(), { offers: async () => [OFFER, { ...OFFER, id: 'o2', tickPrice: 9000n }] });
  try {
    const doc = (await (await d.get('/openapi.json')).json()) as { paths: Record<string, Record<string, { 'x-payment-info': { price: Record<string, string> } }>> };
    assert.deepEqual(doc.paths['/v1/rent']!.post!['x-payment-info'].price, { mode: 'dynamic', currency: 'USD', min: '0.005000', max: '0.009000' });
  } finally {
    d.close();
  }
});

test('a door given a request sink reports each request', async () => {
  const got: RequestEntry[] = [];
  const d = await start(fakeHost(), { requestSink: (e) => void got.push(e) });
  try {
    assert.equal((await d.get('/openapi.json?x=1')).status, 200);
    for (let i = 0; i < 100 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(got[0]?.p, '/openapi.json');
    assert.equal(got[0]?.s, 200);
    assert.equal(got[0]?.paid, false);
  } finally {
    d.close();
  }
});

test('GET /moltbook sends a reader on to the agents page', async () => {
  const d = await start(fakeHost());
  try {
    const r = await d.get('/moltbook');
    assert.equal(r.redirected, true);
    assert.equal(new URL(r.url).pathname, '/agents');
  } finally {
    d.close();
  }
});

test('the door opens and ticks a host over httpHostApi', async () => {
  // The host: its real HTTPS app (here plain HTTP on loopback) with a tick gate that asks no payment.
  const store = new LeaseStore();
  const started: string[] = [];
  const runner = {
    create: async () => undefined, start: async (id: string) => void started.push(id), exited: async () => 0, stop: async () => undefined,
    output: async () => Buffer.alloc(0), alive: async () => true, ready: async () => true,
  } as unknown as Runner;
  const hostGate: string[] = [];
  const key = ('0x' + '11'.repeat(32)) as `0x${string}`;
  const payer = doorPayer({ key, channelDir: mkdtempSync(join(tmpdir(), 'door-channels-')), depositFor: () => 100_000n, atRisk: () => 0n });
  let origin = '';
  const hostServer = hostHttpApp({
    store, runner, offer: OFFER, now: () => 1_000_000, door: () => payer.address, origin: () => origin,
    tickGate: stubGate(() => OFFER.tickPrice, { onGate: (id) => void hostGate.push(id) }), offerJson: () => ({}),
  }).listen(0, '127.0.0.1');
  await new Promise((r) => hostServer.once('listening', r));
  origin = `http://127.0.0.1:${(hostServer.address() as AddressInfo).port}`;
  const offer: Offer = { ...OFFER, url: origin };
  // The door: one httpHostApi for the host, built once and kept, as door main does.
  const built: Offer[] = [];
  let api: HostApi | undefined;
  const d = await start(fakeHost(), {
    offers: async () => [offer],
    api: (o) => (built.push(o), (api ??= httpHostApi(o, { payer, queue: new HostQueue(), fetch, now: () => 1_000_000 }))),
  });
  try {
    const opened = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(opened.status, 200);
    const { leaseId, state } = (await opened.json()) as { leaseId: string; state: string };
    assert.equal(state, 'awaiting_first_tick');
    assert.equal(store.get(leaseId)!.state, 'awaiting_first_tick', 'the host holds the lease the door opened');

    const t = await d.post(`/v1/leases/${leaseId}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' });
    assert.equal(t.status, 200);
    assert.deepEqual(await t.json(), { paidIntervals: 1, paidThrough: 1_000_000 + 30_000, duplicate: false });
    assert.deepEqual(hostGate, [leaseId], 'the host gated the tick the door sent');
    assert.deepEqual(d.gate, [leaseId], 'the door gated the renter');
    assert.deepEqual(started, [leaseId], 'tick 0 started the job');
    assert.equal(store.get(leaseId)!.state, 'running');
    const rec = d.ledger.get(leaseId)!;
    assert.equal(rec.ticksPaidToHost, 1);
    assert.equal(rec.ticksPaidByRenter, 1);
    assert.equal(rec.offer.url, origin, 'the lease snapshots where its host answers');
    assert.deepEqual(d.settled, [{ leaseId, price: OFFER.tickPrice }]);

    // Past the door's 5 s status cache, a read reaches the host.
    d.clock.t += 5_000;
    const s = await d.get(`/v1/leases/${leaseId}`);
    assert.equal(s.status, 200);
    assert.equal(((await s.json()) as { lease: { state: string; paidIntervals: number } }).lease.paidIntervals, 1);
    assert.ok(built.every((o) => o.url === origin && o.hostId === OFFER.hostId));
  } finally {
    d.close();
    hostServer.close();
  }
});

const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl you@host';
const H2 = 'cd'.repeat(32);
const HOME_TERMS = { diskGiB: 10, retentionDays: 7, slots: 2 };

/** A fake host that hands out a new lease id at each open, and records which host each call was built for. */
function multiHost(over: Partial<HostApi> = {}, tickFailure?: Error | ((n: number) => Error | undefined)) {
  let n = 0;
  const ids: string[] = [];
  const host = fakeHost(
    {
      open: async () => {
        const leaseId = (++n).toString(16).padStart(32, '0');
        ids.push(leaseId);
        return { leaseId, state: 'awaiting_first_tick' };
      },
      ...over,
    },
    tickFailure,
  );
  const built: Offer[] = [];
  return { host, ids, built, api: (o: Offer) => (built.push(o), host.api) };
}

test('a home re-open goes to the host that holds the home; home_host_gone while it is hidden; a named offer re-pins once it is dropped', async () => {
  const m = multiHost();
  const registry = listedRegistry(mkdtempSync(join(tmpdir(), 'reg-')), [OFFER.hostId, H2]);
  let prices = { h1: 9000n, h2: 5000n };
  const offers = async () => [
    { ...OFFER, images: ['charter-home'], home: HOME_TERMS, tickPrice: prices.h1 },
    { ...OFFER, hostId: H2, url: 'https://h2.example', images: ['charter-home'], home: HOME_TERMS, tickPrice: prices.h2 },
  ];
  const d = await start(m.host, { offers, api: m.api, registry });
  try {
    const first = await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } });
    assert.equal(first.status, 200);
    assert.equal(m.built.at(-1)!.hostId, H2, 'the cheaper host gets a new home');
    assert.equal(registry.homeHost(homeIdOf(normalizeSshKeys([KEY_A])!)), H2);

    // The other host is now far cheaper: the same keys still go where the disk is.
    prices = { h1: 1000n, h2: 5000n };
    d.clock.t += 61_000;
    const again = await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } });
    assert.equal(again.status, 200);
    assert.equal(m.built.at(-1)!.hostId, H2);
    d.clock.t += 61_000;
    const named = await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [KEY_A] } });
    assert.equal(named.status, 200);
    assert.equal(m.built.at(-1)!.hostId, H2, 'naming an offer on another host does not move a home off its disk');

    registry.probeResult(H2, false, d.clock.t);
    d.clock.t += 61_000;
    const gone = await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } });
    assert.equal(gone.status, 409);
    assert.deepEqual(await gone.json(), { error: 'home_host_gone' });
    // R11: while the holder is only hidden its disk may come back: a named offer is home_host_gone too.
    const hiddenNamed = await d.post('/v1/rent', { offerId: OFFER_ID, home: { sshKeys: [KEY_A] } });
    assert.equal(hiddenNamed.status, 409);
    assert.deepEqual(await hiddenNamed.json(), { error: 'home_host_gone' });
    const hiddenOpen = await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [KEY_A] } });
    assert.equal(hiddenOpen.status, 409);

    // Once the holder is dropped, naming an offer opens a fresh home there on purpose, and the home follows it.
    registry.probeResult(H2, false, d.clock.t + 1);
    registry.probeResult(H2, false, d.clock.t + 2);
    assert.equal(registry.get(H2)!.state, 'dropped');
    const homeId = homeIdOf(normalizeSshKeys([KEY_A])!);
    assert.equal((await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } })).status, 409, 'unnamed, still home_host_gone');
    const fresh = await d.post('/v1/rent', { offerId: OFFER_ID, home: { sshKeys: [KEY_A] } });
    assert.equal(fresh.status, 200);
    assert.equal(m.built.at(-1)!.hostId, OFFER.hostId);
    d.clock.t += 61_000;
    assert.equal(registry.homeHost(homeId), OFFER.hostId, 're-pinned to the host it opened on');
    const back = await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } });
    assert.equal(back.status, 200);
    assert.equal(m.built.at(-1)!.hostId, OFFER.hostId, 'later opens follow the new pin');
    // Other keys are a new home, and open where the ranking says.
    const other = await d.post('/v1/rent', { home: { sshKeys: [KEY_A.replace('IOMqq', 'IOMqr')] } });
    assert.equal(other.status, 200);
    assert.equal(m.built.at(-1)!.hostId, OFFER.hostId);
  } finally {
    d.close();
  }
});

test('Review Focus 3: a host raising tickPrice after open: the running lease still pays and charges the snapshot price; a new lease sees the new price', async () => {
  const m = multiHost();
  let price = 5000n;
  const d = await start(m.host, { offers: async () => [{ ...OFFER, tickPrice: price }], api: m.api });
  try {
    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 200);
    const [first] = m.ids;
    price = 9000n;
    d.clock.t += 61_000;
    assert.equal(((await (await d.get('/v1/offers')).json()) as Array<{ tickPrice: string }>)[0]!.tickPrice, '9000', 'the list shows the new price');
    const before = m.built.length;
    assert.equal((await d.post(`/v1/leases/${first}/ticks`, { index: 1 })).status, 200);
    assert.ok(m.built.slice(before).every((o) => o.tickPrice === 5000n), 'the host is paid the snapshot price');
    assert.deepEqual(d.settled.at(-1), { leaseId: first, price: 5000n }, 'the renter is charged the snapshot price');

    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 200);
    const second = m.ids[1]!;
    assert.equal(m.built.at(-1)!.tickPrice, 9000n);
    assert.deepEqual(d.settled.at(-1), { leaseId: second, price: 9000n });
    assert.equal(d.ledger.get(first)!.offer.tickPrice, '5000');
    assert.equal(d.ledger.get(second)!.offer.tickPrice, '9000');
  } finally {
    d.close();
  }
});

test('fee: renter pays tick + fee, host is paid tick', async () => {
  const m = multiHost();
  const d = await start(m.host, { api: m.api, fee: 300n });
  try {
    const list = (await (await d.get('/v1/offers')).json()) as Array<{ tickPrice: string }>;
    assert.equal(list[0]!.tickPrice, '5300', 'offers show what a renter pays');
    const rent = await d.post('/v1/rent', { urls: URLS });
    assert.equal(rent.status, 200);
    assert.equal(((await rent.json()) as { offer: { tickPrice: string } }).offer.tickPrice, '5300');
    const id = m.ids[0]!;
    assert.deepEqual(d.settled, [{ leaseId: id, price: 5300n }], 'the renter side: tick plus fee');
    assert.ok(m.built.every((o) => o.tickPrice === 5000n), 'the host side: the tick alone');
    assert.equal((await d.post(`/v1/leases/${id}/ticks`, { index: 1 })).status, 200);
    assert.deepEqual(d.settled.at(-1), { leaseId: id, price: 5300n });
    const st = (await (await d.get(`/v1/leases/${id}`)).json()) as { offer: { tickPrice: string } };
    assert.equal(st.offer.tickPrice, '5300');
  } finally {
    d.close();
  }
  // A fee change after open does not reach a running lease: the fee is the lease's, from its open.
  const m2 = multiHost();
  const d1 = await start(m2.host, { api: m2.api, fee: 300n });
  assert.equal((await d1.post('/v1/rent', { urls: URLS })).status, 200);
  d1.close();
  const d2 = await start(m2.host, { api: m2.api, fee: 900n, ledger: new DoorLedger(join(d1.dir, 'ledger.json')), dataDir: d1.dir });
  try {
    assert.equal((await d2.post(`/v1/leases/${m2.ids[0]}/ticks`, { index: 1 })).status, 200);
    assert.deepEqual(d2.settled, [{ leaseId: m2.ids[0], price: 5300n }]);
    // A loss is what the door paid the host, not what the renter owed.
    const shared = new DoorLedger(join(d1.dir, 'ledger.json'));
    const d3 = await start(m2.host, {
      api: m2.api, fee: 900n, ledger: shared, dataDir: d1.dir,
      testHooks: { settle: () => { throw new Error(PAYER_FAULT); } },
    });
    try {
      assert.equal((await d3.post(`/v1/leases/${m2.ids[0]}/ticks`, { index: 2 })).status, 402);
      assert.equal(shared.get(m2.ids[0]!)!.losses, 5000n);
    } finally {
      d3.close();
    }
  } finally {
    d2.close();
  }
});

test('a proven host over the capital cap shows funding waiting and is never picked', async () => {
  const m = multiHost();
  const registry = listedRegistry(mkdtempSync(join(tmpdir(), 'reg-')), [OFFER.hostId, H2]);
  const offers = async () => [{ ...OFFER, tickPrice: 1000n }, { ...OFFER, hostId: H2, url: 'https://h2.example', tickPrice: 9000n }];
  const d = await start(m.host, { offers, api: m.api, registry, fundingWaiting: (id) => id === OFFER.hostId });
  try {
    const list = (await (await d.get('/v1/offers')).json()) as Array<{ offerId: string; record: { funding?: string } }>;
    // Listed in the door's order: the host waiting for funding comes after the one it would pick.
    assert.deepEqual(list.map((o) => [o.offerId.slice(0, 4), o.record.funding]), [['cdcd', undefined], ['abab', 'waiting']]);
    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 200);
    assert.equal(m.built.at(-1)!.hostId, H2, 'the cheaper host waits for funding');
  } finally {
    d.close();
  }
});

test('lease outcomes reach the host record: opened, finished once, host failures, and a tested home', async () => {
  const states = new Map<string, Partial<Lease>>();
  const m = multiHost(
    { status: async (id) => lease({ id, ...states.get(id) }) },
    (n) => (n === 3 ? new HostError(500, 'boom') : undefined),
  );
  const registry = listedRegistry(mkdtempSync(join(tmpdir(), 'reg-')));
  const d = await start(m.host, { offers: async () => [{ ...OFFER, images: ['charter-job-fetch', 'charter-home'], home: HOME_TERMS }], api: m.api, registry });
  const rec = () => registry.get(OFFER.hostId)!;
  try {
    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 200);
    const [job] = m.ids;
    assert.equal(rec().leases.opened, 1);
    states.set(job!, { state: 'done', outputParts: 1 });
    d.clock.t += 5_000;
    await d.get(`/v1/leases/${job}`);
    d.clock.t += 5_000;
    await d.get(`/v1/leases/${job}`);
    assert.deepEqual(rec().leases, { opened: 1, finished: 1, hostFailed: 0, consecutiveHostFailed: 0 }, 'counted once');
    assert.equal(rec().intervalsPaid, 1);

    // A home that runs with access published after a paid tick: the host's homes work.
    assert.equal((await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } })).status, 200);
    const home = m.ids[1]!;
    assert.equal(rec().homeTested, false);
    states.set(home, { state: 'running', job: { image: 'charter-home', args: {} }, access: { ssh: { host: 'h.example', port: 2222, user: 'tenant' } } });
    d.clock.t += 5_000;
    await d.get(`/v1/leases/${home}`);
    assert.equal(rec().homeTested, true);

    // The host takes the door's money and fails the tick: a host failure.
    assert.equal((await d.post(`/v1/leases/${home}/ticks`, { index: 1 })).status, 502);
    assert.equal(rec().leases.hostFailed, 1);
    assert.equal(rec().state, 'listed', 'one failure does not hide a host');
  } finally {
    d.close();
  }
});

test('an unpaid lease reported done or max_intervals never credits finished or clears host failures', async () => {
  const states = new Map<string, Partial<Lease>>();
  const m = multiHost(
    { status: async (id) => lease({ id, ...states.get(id) }) },
    (n) => (n === 1 ? new HostError(500, 'boom') : undefined),
  );
  const registry = listedRegistry(mkdtempSync(join(tmpdir(), 'reg-')));
  const d = await start(m.host, { api: m.api, registry });
  const rec = () => registry.get(OFFER.hostId)!;
  try {
    // One real failed tick leaves consecutiveHostFailed at 1.
    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 502);
    assert.equal(rec().leases.finished, 0);
    assert.equal(rec().leases.consecutiveHostFailed, 1);

    // Free unpaid opens whose host claims done or max_intervals must not count as finished or reset consecutiveHostFailed.
    for (const fakeEnd of [{ state: 'done' as const, outputParts: 1 }, { state: 'closed' as const, closedReason: 'max_intervals' as const }]) {
      const open = await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      assert.equal(open.status, 200);
      const unpaidId = m.ids.at(-1)!;
      states.set(unpaidId, fakeEnd);
      assert.equal((await d.get(`/v1/leases/${unpaidId}`)).status, 200);
      assert.equal(rec().leases.finished, 0, `unpaid ${fakeEnd.state} must not credit finished`);
      assert.equal(rec().leases.consecutiveHostFailed, 1, 'unpaid lease must not clear consecutiveHostFailed');
    }

    // A genuinely paid lease that finishes does credit finished and clears consecutiveHostFailed.
    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 200);
    const paidId = m.ids.at(-1)!;
    states.set(paidId, { state: 'done', outputParts: 1 });
    d.clock.t += 5_000;
    assert.equal((await d.get(`/v1/leases/${paidId}`)).status, 200);
    assert.equal(rec().leases.finished, 1);
    assert.equal(rec().intervalsPaid, 1);
    assert.equal(rec().leases.consecutiveHostFailed, 0);
  } finally {
    d.close();
  }
});

test('a tick the door cannot fund answers 503 capacity and is no host failure', async () => {
  const m = multiHost({}, (n) => (n === 2 ? new CapitalCapError(OFFER.hostId) : undefined));
  const registry = listedRegistry(mkdtempSync(join(tmpdir(), 'reg-')));
  const d = await start(m.host, { api: m.api, registry });
  try {
    assert.equal((await d.post('/v1/rent', { urls: URLS })).status, 200);
    const r = await d.post(`/v1/leases/${m.ids[0]}/ticks`, { index: 1 });
    assert.equal(r.status, 503);
    assert.deepEqual(await r.json(), { error: 'capacity' });
    assert.equal(registry.get(OFFER.hostId)!.leases.hostFailed, 0);
    assert.equal(d.ledger.get(m.ids[0]!)!.stopped, false, 'the renter may tick again');
  } finally {
    d.close();
  }
});

test('R11: a home is pinned at its first paid host tick, not at an unpaid open', async () => {
  const m = multiHost();
  const registry = listedRegistry(mkdtempSync(join(tmpdir(), 'reg-')));
  const d = await start(m.host, { offers: async () => [{ ...OFFER, images: ['charter-home'], home: HOME_TERMS }], api: m.api, registry });
  try {
    const homeId = homeIdOf(normalizeSshKeys([KEY_A])!);
    const open = await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [KEY_A] } });
    assert.equal(open.status, 200);
    assert.equal(registry.homeHost(homeId), undefined, 'an open nobody paid for pins nothing');
    assert.equal((await d.post(`/v1/leases/${m.ids[0]}/ticks`, { index: 0 })).status, 200);
    assert.equal(registry.homeHost(homeId), OFFER.hostId);
  } finally {
    d.close();
  }
});


test('the read of a lease by its full id carries its opt-in code; the public list never does', async () => {
  const key = optinKey('0x' + '11'.repeat(32));
  const dir = mkdtempSync(join(tmpdir(), 'door-optin-'));
  const d = await start(fakeHost(), { social: { handle: 'charterbox', codes: new OptinCodes(join(dir, OPTIN_CODES_FILE), key) } });
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    await d.post(`/v1/leases/${LEASE}/ticks`, { index: 1 });
    const st = (await (await d.get(`/v1/leases/${LEASE}`)).json()) as { social: { optinCode: string; post: string } };
    const code = optinCodeOf(key, 'lease', LEASE);
    assert.equal(st.social.optinCode, code);
    assert.equal(st.social.post, `@charterbox ${code}`);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, OPTIN_CODES_FILE), 'utf8').trim()), { kind: 'lease', id: LEASE, hash: optinHash(code) });
    assert.ok(!(await (await d.get('/v1/recent')).text()).includes('charter-optin-'));
    assert.equal((await d.get('/v1/leases/' + 'f'.repeat(LEASE.length))).status, 404);
  } finally {
    d.close();
  }
});

test('without the social setting a lease read has no opt-in code', async () => {
  const d = await start(fakeHost());
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    const st = (await (await d.get(`/v1/leases/${LEASE}`)).json()) as Record<string, unknown>;
    assert.equal(st.social, undefined);
  } finally {
    d.close();
  }
});

// ---- Receipts ----

const RECEIPT_SIGNER = privateKeyToAccount(`0x${'33'.repeat(32)}`);
const sha256Hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const OUTPUT = Buffer.concat([Buffer.from('p0'), Buffer.from('p1')]);
const HOME_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl you@host';
const HOME_OFFER: Offer = { ...OFFER, images: ['charter-job-fetch', 'charter-home'], home: { diskGiB: 10, retentionDays: 30, slots: 2 } };
const CID_V1 = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
/** The same CID as the door signs it: version 1 in base16. */
const CID_V1_HEX = 'f01551220c7d01489080858c500065836c658f847a6ca67c4864619212be4f8200e4bbace';

/** A host whose lease is running until `state.now` is set to something else. */
function receiptHost(state: { now: Lease }, over: Partial<HostApi> = {}) {
  return fakeHost({ status: async () => state.now, ...over });
}
/** Opens a fetch job, pays tick 0 as `payer`, then lets the host report it done with two parts. */
async function finishedJob(d: Awaited<ReturnType<typeof start>>, state: { now: Lease }, payer = '0xabc') {
  assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS })).status, 200);
  assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': payer })).status, 200);
  state.now = DONE();
  d.clock.t += 60_000;
}
const runningHome = (over: Partial<Lease> = {}) => lease({ job: { image: 'charter-home', args: { SSH_KEYS: HOME_KEY } }, homeId: '0123456789abcdef', paidThrough: 5_000_000, ...over });
async function paidHome(d: Awaited<ReturnType<typeof start>>) {
  assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [HOME_KEY] } })).status, 200);
  assert.equal((await d.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 200);
}

test('receipt: the ledger keeps the image a lease was opened with', async () => {
  const d = await start(fakeHost());
  try {
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    assert.equal(d.ledger.get(LEASE)!.image, 'charter-job-fetch');
  } finally {
    d.close();
  }
});

test('receipt: a finished job gets a signed receipt over its whole output, with no lease id in it', async () => {
  const state = { now: lease() };
  const host = receiptHost(state);
  const d = await start(host, { receiptSigner: RECEIPT_SIGNER });
  try {
    await finishedJob(d, state);
    const r = await d.get(`/v1/leases/${LEASE}/receipt`);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(!text.includes(LEASE), 'the lease id reads the lease: it is never in a receipt');
    const s = JSON.parse(text) as SignedReceipt;
    assert.equal(await verifyReceipt(s), true);
    assert.equal(s.signer, RECEIPT_SIGNER.address);
    assert.deepEqual(s.receipt, {
      v: 1, kind: 'job', door: 'https://charterhome.dev', leaseRef: leaseRefOf(LEASE), hostId: OFFER.hostId, image: 'charter-job-fetch',
      ticksPaid: 1, intervalSeconds: OFFER.intervalSeconds, payer: '0xabc', sha256: sha256Hex(OUTPUT), bytes: OUTPUT.length, at: d.clock.t,
    });
  } finally {
    d.close();
  }
});

test('receipt: a job receipt is signed once, kept on disk mode 0600, and served again with no host call', async () => {
  const state = { now: lease() };
  const host = receiptHost(state);
  const d = await start(host, { receiptSigner: RECEIPT_SIGNER });
  try {
    await finishedJob(d, state);
    const first = await (await d.get(`/v1/leases/${LEASE}/receipt`)).text();
    const calls = host.calls.length;
    d.clock.t += 3_600_000;
    assert.equal(await (await d.get(`/v1/leases/${LEASE}/receipt`)).text(), first);
    assert.equal(host.calls.length, calls);
    assert.equal(host.calls.filter((c) => c.startsWith('part:')).length, 2);
    const file = join(d.dir, 'receipts', `${LEASE}.json`);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), JSON.parse(first));
  } finally {
    d.close();
  }
});

test('receipt: with every part already on disk the door signs after a restart with the host gone', async () => {
  const state = { now: lease() };
  const d = await start(receiptHost(state), { receiptSigner: RECEIPT_SIGNER });
  try {
    await finishedJob(d, state);
    assert.equal((await d.get(`/v1/leases/${LEASE}/output/0`)).status, 200);
    assert.equal((await d.get(`/v1/leases/${LEASE}/output/1`)).status, 200);
  } finally {
    d.close();
  }
  const gone = fakeHost({ status: async () => { throw new Error('gone'); }, outputPart: async () => { throw new Error('gone'); } });
  const d2 = await start(gone, { dataDir: d.dir, ledger: new DoorLedger(join(d.dir, 'ledger.json')), receiptSigner: RECEIPT_SIGNER });
  try {
    const r = await d2.get(`/v1/leases/${LEASE}/receipt`);
    assert.equal(r.status, 200);
    const s = (await r.json()) as SignedReceipt;
    assert.equal(s.receipt.sha256, sha256Hex(OUTPUT));
    assert.equal(await verifyReceipt(s), true);
    assert.equal(gone.calls.length, 0);
  } finally {
    d2.close();
  }
});

test('receipt: with a part missing and the host gone the door answers the failure and signs nothing', async () => {
  const state = { now: lease() };
  const d = await start(receiptHost(state), { receiptSigner: RECEIPT_SIGNER });
  try {
    await finishedJob(d, state);
    assert.equal((await d.get(`/v1/leases/${LEASE}/output/0`)).status, 200);
  } finally {
    d.close();
  }
  const gone = fakeHost({ status: async () => { throw new Error('gone'); }, outputPart: async () => { throw new Error('gone'); } });
  const d2 = await start(gone, { dataDir: d.dir, ledger: new DoorLedger(join(d.dir, 'ledger.json')), receiptSigner: RECEIPT_SIGNER });
  try {
    assert.equal((await d2.get(`/v1/leases/${LEASE}/receipt`)).status, 502);
    assert.equal(existsSync(join(d.dir, 'receipts', `${LEASE}.json`)), false);
  } finally {
    d2.close();
  }
  // The host answers the status but not the missing part: still nothing signed.
  const half = fakeHost({ status: async () => DONE(), outputPart: async () => { throw new HostError(500, 'output_unreadable'); } });
  const d3 = await start(half, { dataDir: d.dir, ledger: new DoorLedger(join(d.dir, 'ledger.json')), receiptSigner: RECEIPT_SIGNER });
  try {
    assert.equal((await d3.get(`/v1/leases/${LEASE}/receipt`)).status, 502);
    assert.equal(existsSync(join(d.dir, 'receipts', `${LEASE}.json`)), false);
  } finally {
    d3.close();
  }
});

test('receipt: a job receipt is refused for an unknown lease, a home, an unpaid lease, and a lease with no output', async () => {
  const state = { now: lease() };
  const d = await start(receiptHost(state), { receiptSigner: RECEIPT_SIGNER });
  try {
    assert.equal((await d.get(`/v1/leases/${'c'.repeat(32)}/receipt`)).status, 404);
    await d.post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
    state.now = DONE();
    const unpaid = await d.get(`/v1/leases/${LEASE}/receipt`);
    assert.equal(unpaid.status, 409);
    assert.deepEqual(await unpaid.json(), { error: 'unpaid' });
  } finally {
    d.close();
  }
  for (const now of [lease(), lease({ state: 'done' }), lease({ state: 'done', outputParts: 0 }), lease({ state: 'closed', closedReason: 'missed_tick' })]) {
    const s = { now: lease() };
    const d2 = await start(receiptHost(s), { receiptSigner: RECEIPT_SIGNER });
    try {
      await finishedJob(d2, s);
      s.now = now;
      const r = await d2.get(`/v1/leases/${LEASE}/receipt`);
      assert.equal(r.status, 409, JSON.stringify(now));
      assert.deepEqual(await r.json(), { error: 'no_output' });
      assert.equal(existsSync(join(d2.dir, 'receipts')), false);
    } finally {
      d2.close();
    }
  }
  const h = { now: runningHome() };
  const d3 = await start(receiptHost(h), { receiptSigner: RECEIPT_SIGNER, offers: async () => [HOME_OFFER] });
  try {
    await paidHome(d3);
    const r = await d3.get(`/v1/leases/${LEASE}/receipt`);
    assert.equal(r.status, 409);
    assert.equal(((await r.json()) as { error: string }).error, 'home_lease');
  } finally {
    d3.close();
  }
});

test('receipt: the payer is left out when it is the grant fund or the biller', async () => {
  for (const over of [{ fundAddress: '0xabc' }, { allowAddress: '0xabc' }] as Array<Partial<DoorDeps>>) {
    const state = { now: lease() };
    const d = await start(receiptHost(state), { receiptSigner: RECEIPT_SIGNER, ...over });
    try {
      await finishedJob(d, state, '0xABC');
      const s = (await (await d.get(`/v1/leases/${LEASE}/receipt`)).json()) as SignedReceipt;
      assert.equal('payer' in s.receipt, false);
      assert.equal(await verifyReceipt(s), true);
    } finally {
      d.close();
    }
  }
});

test('receipt: a running paid home gets a declared receipt for the hash it gives, and nothing is stored', async () => {
  const h = { now: runningHome() };
  const d = await start(receiptHost(h), { receiptSigner: RECEIPT_SIGNER, offers: async () => [HOME_OFFER], doorUrl: 'https://door.example/' });
  try {
    await paidHome(d);
    const hash = 'cd'.repeat(32);
    const r = await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash, cid: CID_V1, bytes: 12 });
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(!text.includes(LEASE));
    const s = JSON.parse(text) as SignedReceipt;
    assert.equal(await verifyReceipt(s), true);
    assert.deepEqual(s.receipt, {
      v: 1, kind: 'declared', door: 'https://door.example', leaseRef: leaseRefOf(LEASE), hostId: OFFER.hostId, image: 'charter-home',
      ticksPaid: 1, intervalSeconds: OFFER.intervalSeconds, payer: '0xabc', sha256: hash, bytes: 12, cid: CID_V1_HEX, at: d.clock.t,
    });
    const bare = (await (await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash })).json()) as SignedReceipt;
    assert.equal('cid' in bare.receipt || 'bytes' in bare.receipt, false);
    assert.equal(existsSync(join(d.dir, 'receipts')), false);
  } finally {
    d.close();
  }
});

test('receipt: a declared receipt is refused for a job, an unpaid or stopped home, and any body that is not exactly a hash', async () => {
  const hash = 'cd'.repeat(32);
  const j = { now: lease() };
  const d = await start(receiptHost(j), { receiptSigner: RECEIPT_SIGNER });
  try {
    assert.equal((await d.post(`/v1/leases/${'c'.repeat(32)}/receipt`, { sha256: hash })).status, 404);
    await finishedJob(d, j);
    const r = await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash });
    assert.equal(r.status, 409);
    assert.deepEqual(await r.json(), { error: 'not_a_home' });
  } finally {
    d.close();
  }
  const h = { now: runningHome() };
  const d2 = await start(receiptHost(h), { receiptSigner: RECEIPT_SIGNER, offers: async () => [HOME_OFFER] });
  try {
    await d2.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [HOME_KEY] } });
    const unpaid = await d2.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash });
    assert.equal(unpaid.status, 409);
    assert.deepEqual(await unpaid.json(), { error: 'unpaid' });
    assert.equal((await d2.post(`/v1/leases/${LEASE}/ticks`, { index: 0 }, { 'x-test-payer': '0xabc' })).status, 200);
    for (const bad of [{ sha256: hash, name: 'Charter endorses this' }, { sha256: hash.toUpperCase() }, { sha256: hash, cid: 'free text' }, { sha256: hash, cid: 'b' + 'thisdoorcertifiesthattheoutputwasverifiedcorrectbycharterx' }, { sha256: hash, bytes: -1 }, {}, [hash]]) {
      const b = await d2.post(`/v1/leases/${LEASE}/receipt`, bad);
      assert.equal(b.status, 400, JSON.stringify(bad));
      assert.deepEqual(await b.json(), { error: 'bad_request' });
    }
    for (const now of [runningHome({ paidThrough: d2.clock.t - 1 }), runningHome({ state: 'closed', closedReason: 'missed_tick' }), runningHome({ state: 'booting' }), runningHome({ paidThrough: undefined })]) {
      h.now = now;
      d2.clock.t += 60_000;
      const r = await d2.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash });
      assert.equal(r.status, 409, JSON.stringify(now));
      assert.deepEqual(await r.json(), { error: 'not_running' });
    }
  } finally {
    d2.close();
  }
});

test('receipt: a lease may declare 60 times an hour, then 429 until the hour turns', async () => {
  const h = { now: runningHome({ paidThrough: 50_000_000 }) };
  const d = await start(receiptHost(h), { receiptSigner: RECEIPT_SIGNER, offers: async () => [HOME_OFFER] });
  try {
    await paidHome(d);
    const hash = 'cd'.repeat(32);
    for (let i = 0; i < 60; i++) assert.equal((await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash })).status, 200, `declare ${i}`);
    const over = await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash });
    assert.equal(over.status, 429);
    assert.deepEqual(await over.json(), { error: 'rate_limited' });
    d.clock.t += 3_600_001;
    assert.equal((await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash })).status, 200);
  } finally {
    d.close();
  }
});

test('receipt: a rate-limited declare spends no paid host read', async () => {
  const h = { now: runningHome({ paidThrough: 50_000_000 }) };
  const host = receiptHost(h);
  const d = await start(host, { receiptSigner: RECEIPT_SIGNER, offers: async () => [HOME_OFFER] });
  try {
    await paidHome(d);
    const hash = 'cd'.repeat(32);
    // The clock moves past the 5 s status cache between declares, so each one
    // spends a paid host read when the rate limit is checked after the status read.
    for (let i = 0; i < 60; i++) {
      assert.equal((await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash })).status, 200, `declare ${i}`);
      d.clock.t += 30_000;
    }
    const reads = d.ledger.get(LEASE)!.hostReads;
    const statusCalls = host.calls.filter((c) => c === 'status').length;
    const over = await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: hash });
    assert.equal(over.status, 429);
    assert.deepEqual(await over.json(), { error: 'rate_limited' });
    assert.equal(d.ledger.get(LEASE)!.hostReads, reads, 'a refused declare must not spend a paid host read');
    assert.equal(host.calls.filter((c) => c === 'status').length, statusCalls, 'a refused declare must not call the host');
  } finally {
    d.close();
  }
});

test('receipt: /v1/door names the receipt signer; without one the routes do not exist', async () => {
  await withRealDoor(async (d) => {
    assert.deepEqual(await (await d.get('/v1/door')).json(), { payTo: PAY_TO, network: 'eip155:8453', receiptSigner: RECEIPT_SIGNER.address, homeTerms: RENTER_TERMS });
  }, { receiptSigner: RECEIPT_SIGNER });
  const state = { now: lease() };
  const d = await start(receiptHost(state));
  try {
    await finishedJob(d, state);
    assert.equal((await d.get(`/v1/leases/${LEASE}/receipt`)).status, 404);
    assert.equal((await d.post(`/v1/leases/${LEASE}/receipt`, { sha256: 'cd'.repeat(32) })).status, 404);
  } finally {
    d.close();
  }
});

test('a home is opened with WEB=0 when the door says it gets no web address, on a host that gives homes one', async () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  const id = homeIdOf(normalizeSshKeys([key])!);
  const terms = { diskGiB: 10, retentionDays: 7, slots: 6 };
  const asked: string[] = [];
  const run = async (home: Offer['home'], off: boolean) => {
    const host = fakeHost();
    const d = await start(host, { offers: async () => [{ ...OFFER, images: ['charter-home'], home }], webOff: (h: string) => (asked.push(h), off) });
    try {
      assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [key] } })).status, 200);
      return host.opened[0]!.args;
    } finally {
      await d.close();
    }
  };
  assert.deepEqual(await run({ ...terms, http: true }, true), { SSH_KEYS: key, WEB: '0' });
  assert.equal(asked.at(-1), id, 'asked by the home\'s id');
  assert.deepEqual(await run({ ...terms, http: true }, false), { SSH_KEYS: key }, 'any other home keeps its web address');
  assert.deepEqual(await run(terms, true), { SSH_KEYS: key }, 'a host with no web names is sent nothing new');
});

test('a grant home is opened with WEB=static on a host that can serve it, WEB=0 on one that cannot, and WEB=0 when blocked', async () => {
  const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  const terms = { diskGiB: 10, retentionDays: 7, slots: 6, http: true as const };
  const run = async (home: Offer['home'], webStatic: boolean) => {
    const host = fakeHost();
    const d = await start(host, { offers: async () => [{ ...OFFER, images: ['charter-home'], home }], webOff: () => true, webStatic: () => webStatic });
    try {
      assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, home: { sshKeys: [key] } })).status, 200);
      return host.opened[0]!.args.WEB;
    } finally {
      await d.close();
    }
  };
  assert.equal(await run({ ...terms, staticWeb: true }, true), 'static');
  assert.equal(await run(terms, true), '0', 'an older host would refuse WEB=static');
  assert.equal(await run({ ...terms, staticWeb: true }, false), '0', 'blocked');
});

test('output and receipt: a malformed host 200 part answers 502 bad_host_answer without poisoning disk or signing wrong bytes', async () => {
  const badAnswers: unknown[] = [
    '<html>maintenance</html>',
    { part: 1, parts: 2, data: Buffer.from('p0').toString('base64') },
    { part: 0, parts: 3, data: Buffer.from('p0').toString('base64') },
    { part: 0, parts: 2, data: 'not-base64!' },
  ];
  let idx = 0;
  const state = { now: lease() };
  const host = receiptHost(state, {
    outputPart: async (_id, part): Promise<OutputPart> => {
      if (idx < badAnswers.length) return badAnswers[idx++] as OutputPart;
      if (part === 1 && idx === badAnswers.length) {
        idx++;
        return { part: 0, parts: 2, data: Buffer.from('p0').toString('base64') };
      }
      return { part, parts: 2, data: Buffer.from(`p${part}`).toString('base64') };
    },
  });
  const d = await start(host, { receiptSigner: RECEIPT_SIGNER });
  try {
    await finishedJob(d, state);
    for (let i = 0; i < badAnswers.length; i++) {
      const r = await d.get(`/v1/leases/${LEASE}/output/0`);
      assert.equal(r.status, 502, `bad part ${i}`);
      assert.deepEqual(await r.json(), { error: 'bad_host_answer' });
      assert.equal(existsSync(join(d.dir, 'output', LEASE, '0.json')), false, 'bad part never cached on disk');
    }
    // Host recovers for part 0, then returns part 0 again when asked for part 1 during receipt signing.
    const ok0 = await d.get(`/v1/leases/${LEASE}/output/0`);
    assert.equal(ok0.status, 200);
    assert.deepEqual(await ok0.json(), { part: 0, parts: 2, data: Buffer.from('p0').toString('base64') });

    const badReceipt = await d.get(`/v1/leases/${LEASE}/receipt`);
    assert.equal(badReceipt.status, 502);
    assert.deepEqual(await badReceipt.json(), { error: 'bad_host_answer' });
    assert.equal(existsSync(join(d.dir, 'receipts', `${LEASE}.json`)), false);

    // Once part 1 is valid too, the receipt signs the true joined output.
    const goodReceipt = await d.get(`/v1/leases/${LEASE}/receipt`);
    assert.equal(goodReceipt.status, 200);
    const s = (await goodReceipt.json()) as SignedReceipt;
    assert.equal(s.receipt.sha256, sha256Hex(OUTPUT));
  } finally {
    d.close();
  }
});

test('a home that already has a running lease answers 409 home_in_use before payment; one the door has not seen running gets 409 from the host answer', async () => {
  let paidThrough = 0;
  const m = multiHost({ tick: async (_id, index) => ({ paidIntervals: index + 1, paidThrough, duplicate: false }) });
  const offers = async () => [{ ...OFFER, images: ['charter-home'], home: HOME_TERMS }];
  const d = await start(m.host, { offers, api: m.api });
  try {
    paidThrough = d.clock.t + 3_600_000;
    assert.equal((await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } })).status, 200);
    const opens = m.ids.length;
    d.clock.t += 61_000;
    const again = await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } });
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'home_in_use' });
    assert.equal(m.ids.length, opens, 'the host was not asked to open');
    // Other keys are another home.
    assert.equal((await d.post('/v1/rent', { home: { sshKeys: [KEY_A.replace('IOMqq', 'IOMqr')] } })).status, 200);
    // Once the paid time has run out, the same keys open the home again.
    d.clock.t = paidThrough + 1;
    paidThrough = d.clock.t + 3_600_000;
    assert.equal((await d.post('/v1/rent', { home: { sshKeys: [KEY_A] } })).status, 200);
  } finally {
    await d.close();
  }

  const refusing = multiHost({ open: async () => ({ leaseId: 'ab'.repeat(16), state: 'closed', closedReason: 'home_in_use' }) });
  const d2 = await start(refusing.host, { offers, api: refusing.api });
  try {
    const r = await d2.post('/v1/rent', { home: { sshKeys: [KEY_A] } });
    assert.equal(r.status, 409);
    assert.equal(((await r.json()) as { error: string }).error, 'home_in_use');
  } finally {
    await d2.close();
  }
});

test('POST /v1/leases takes a Rattle crate bigger than the other bodies may be, and only on a host that runs the job', async () => {
  const prover: Offer = { ...OFFER, images: ['charter-job-rattle'], rattle: ['prove'], job: { cpu: 4, memoryMiB: 4096 } };
  const host = fakeHost();
  const d = await start(host, { offers: async () => [prover] });
  const files = { 'src/main.rt': 'fn main() {}\n' + '// x\n'.repeat(9_000) };
  try {
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, rattle: { files } })).status, 200);
    assert.deepEqual(((await (await fetch(`${d.base}/v1/offers`)).json()) as { job?: unknown }[])[0]!.job, { cpu: 4, memoryMiB: 4096 });
    assert.deepEqual(host.opened, [{ image: 'charter-job-rattle', args: { FILES: JSON.stringify(files), PROVE: '1' } }]);
    assert.equal((await d.post('/v1/leases', { offerId: OFFER_ID, rattle: { files: { ...files, 'BUILD.bazel': '' } } })).status, 400);
    assert.equal((await d.post('/v1/hosts', { url: 'x'.repeat(40_000) })).status, 413);
  } finally {
    d.close();
  }
  const d2 = await start(fakeHost());
  try {
    assert.deepEqual(await (await d2.post('/v1/leases', { offerId: OFFER_ID, rattle: { files } })).json(), { error: 'image_not_offered' });
  } finally {
    d2.close();
  }
});
