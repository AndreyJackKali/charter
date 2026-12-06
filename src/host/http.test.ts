import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { signDoorRequest } from '../door-auth.js';
import { stubGate } from '../door/x402.js';
import { onJobExit } from '../lease.js';
import type { JobSpec, Offer } from '../types.js';
import type { Gate, TestHooks } from '../x402/seller.js';
import { hostHttpApp } from './http.js';
import type { Runner } from './runner.js';
import { LeaseStore } from './store.js';

const OFFER: Offer = {
  id: 'o1', hostId: 'ab'.repeat(32), url: 'https://host.example', payTo: `0x${'3'.repeat(40)}`, cpu: 1,
  memoryMiB: 1024, intervalSeconds: 30, firstTickGraceSeconds: 90, tickPrice: 5000n, openPrice: 0n, statusPrice: 0n, images: ['charter-job-fetch'],
  hiddenHost: false, hiddenEgress: false, expiresAt: 0,
};
const JOB: JobSpec = { image: 'charter-job-fetch', args: { URLS: 'https://example.com' } };
const T0 = 1_700_000_000_000;
const ORIGIN = 'https://host.example';
const DOOR = privateKeyToAccount(('0x' + '11'.repeat(32)) as `0x${string}`);
const OTHER = privateKeyToAccount(('0x' + '22'.repeat(32)) as `0x${string}`);
const OFFER_JSON = { offer: { id: 'o1', tickPrice: '5000' } };

function fakeRunner(output: Buffer = Buffer.alloc(0)) {
  const calls: string[] = [];
  const r: Runner = {
    create: async (id) => void calls.push(`create ${id}`),
    start: async (id) => void calls.push(`start ${id}`),
    exited: async () => 0,
    stop: async (id) => void calls.push(`stop ${id}`),
    output: async () => output,
    alive: async () => true,
    ready: async () => true,
    ensureHome: async () => ({ homeId: '', port: 0, createdAt: 0, paidOnce: false }),
    publishHome: async () => undefined,
    retireHome: async () => undefined,
    homeAccess: async () => null,
    removeHome: async () => undefined,
    writePaidThrough: async (homeId, at) => void calls.push(`paid-through ${homeId} ${at}`),
  };
  return { r, calls };
}

async function setup(output?: Buffer, gate?: Gate) {
  const store = new LeaseStore();
  const { r, calls } = fakeRunner(output);
  const gated: string[] = [];
  const hooks: TestHooks = { onGate: (id) => void gated.push(id) };
  const app = hostHttpApp({
    store, runner: r, offer: OFFER, now: () => T0, log: () => undefined,
    door: () => DOOR.address, origin: () => ORIGIN, tickGate: gate ?? stubGate(() => OFFER.tickPrice, hooks), offerJson: () => OFFER_JSON,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((res) => server.once('listening', res));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** A request as the door sends it: signed over the host's origin, method, path with query, and body. */
  const signed = async (method: string, path: string, body?: unknown, o: { signer?: PrivateKeyAccount; sentBody?: string } = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const auth = await signDoorRequest(o.signer ?? DOOR, ORIGIN, method, path, text, T0);
    const headers: Record<string, string> = { ...auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: o.sentBody ?? text }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const plain = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { store, calls, gated, signed, plain, done: () => void server.close() };
}

test('GET /v1/offer needs no signature and returns the offer', async () => {
  const t = await setup();
  try {
    assert.deepEqual(await t.plain('GET', '/v1/offer'), { status: 200, body: OFFER_JSON });
    assert.deepEqual(await t.plain('GET', '/v1/health'), { status: 200, body: { ok: true } });
  } finally {
    t.done();
  }
});

test('open without a door signature is 401 not_door', async () => {
  const t = await setup();
  try {
    assert.deepEqual(await t.plain('POST', '/v1/leases', { job: JOB }), { status: 401, body: { error: 'not_door' } });
    assert.deepEqual(await t.signed('POST', '/v1/leases', { job: JOB }, { signer: OTHER }), { status: 401, body: { error: 'not_door' } });
    assert.deepEqual(await t.plain('GET', `/v1/leases/${'a'.repeat(32)}`), { status: 401, body: { error: 'not_door' } });
    assert.deepEqual(t.calls, []);
    assert.deepEqual(t.store.all(), []);
  } finally {
    t.done();
  }
});

test('open, tick 0, status, output through the signed app', async () => {
  const t = await setup(Buffer.from('hello'));
  try {
    const open = await t.signed('POST', '/v1/leases', { job: JOB });
    assert.equal(open.status, 200);
    assert.equal(open.body.state, 'awaiting_first_tick');
    const leaseId = open.body.leaseId as string;
    assert.match(leaseId, /^[0-9a-f]{32}$/);
    assert.deepEqual(t.calls, [`create ${leaseId}`], 'nothing runs before tick 0');

    const tick = await t.signed('POST', `/v1/leases/${leaseId}/ticks`, { index: 0 });
    assert.deepEqual(tick, { status: 200, body: { paidIntervals: 1, paidThrough: T0 + 30_000, duplicate: false } });
    assert.deepEqual(t.calls, [`create ${leaseId}`, `start ${leaseId}`]);
    assert.deepEqual(t.gated, [leaseId]);

    const status = await t.signed('GET', `/v1/leases/${leaseId}`);
    assert.equal(status.status, 200);
    assert.equal(status.body.lease.id, leaseId);
    assert.equal(status.body.lease.state, 'running');
    assert.equal(status.body.lease.paidIntervals, 1);

    t.store.put(onJobExit(t.store.get(leaseId)!, 1));
    const part = await t.signed('GET', `/v1/leases/${leaseId}/output/0`);
    assert.deepEqual(part, { status: 200, body: { part: 0, parts: 1, data: Buffer.from('hello').toString('base64') } });
  } finally {
    t.done();
  }
});

test('a tick for an unknown lease is 404 before the gate charges', async () => {
  const t = await setup();
  try {
    for (const id of ['b'.repeat(32), 'nope']) {
      assert.deepEqual(await t.signed('POST', `/v1/leases/${id}/ticks`, { index: 0 }), { status: 404, body: { error: 'not_found' } }, id);
    }
    assert.deepEqual(t.gated, [], 'the gate was never reached');
  } finally {
    t.done();
  }
});

test('a signature covers the query string, and a tampered body is 401', async () => {
  const t = await setup();
  try {
    const leaseId = (await t.signed('POST', '/v1/leases', { job: JOB })).body.leaseId as string;
    const withQuery = await t.signed('GET', `/v1/leases/${leaseId}?x=1`);
    assert.equal(withQuery.status, 200);
    assert.equal(withQuery.body.lease.id, leaseId);

    const tampered = await t.signed('POST', `/v1/leases/${leaseId}/ticks`, { index: 0 }, { sentBody: JSON.stringify({ index: 1 }) });
    assert.deepEqual(tampered, { status: 401, body: { error: 'not_door' } });
    assert.deepEqual(t.gated, []);
    assert.equal(t.store.get(leaseId)!.paidIntervals, 0);
  } finally {
    t.done();
  }
});

const HOME_JOB: JobSpec = { image: 'charter-home', args: { SSH_KEYS: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGCybLN+uR2D0AHDgkCC5SiNZgI8KaheAl04dWobvgrG' } };
const LID = 'a1'.repeat(16);
const NOPE = 'b2'.repeat(16);
const ACCESS = { ssh: { host: '37.27.86.235', port: 22000, user: 'tenant' }, http: { url: 'https://h.example', port: 8080 } };

test('the door turns a lease\'s web address off and on again: POST /v1/leases/:id/web', async () => {
  const t = await setup();
  try {
    t.store.put({ id: LID, offerId: 'o1', job: HOME_JOB, state: 'running', createdAt: T0, paidIntervals: 1, homeId: 'a'.repeat(16), access: ACCESS });
    const off = await t.signed('POST', `/v1/leases/${LID}/web`, { web: false });
    assert.deepEqual(off, { status: 200, body: { web: false } });
    assert.equal(t.store.get(LID)!.job.args.WEB, '0');
    assert.equal(t.store.get(LID)!.access ?? null, null, 'the stored address is dropped, so the next pass writes it again without https');
    const on = await t.signed('POST', `/v1/leases/${LID}/web`, { web: true });
    assert.deepEqual(on, { status: 200, body: { web: true } });
    assert.equal('WEB' in t.store.get(LID)!.job.args, false);
    assert.equal(t.store.get(LID)!.job.args.SSH_KEYS, HOME_JOB.args.SSH_KEYS, 'nothing else about the job changes');
  } finally {
    t.done();
  }
});

test('POST /v1/leases/:id/web is the door\'s alone, for a lease the host holds, with a yes or no', async () => {
  const t = await setup();
  try {
    t.store.put({ id: LID, offerId: 'o1', job: HOME_JOB, state: 'running', createdAt: T0, paidIntervals: 1, homeId: 'a'.repeat(16), access: ACCESS });
    assert.equal((await t.plain('POST', `/v1/leases/${LID}/web`, { web: false })).status, 401);
    assert.equal((await t.signed('POST', `/v1/leases/${LID}/web`, { web: false }, { signer: OTHER })).status, 401);
    assert.equal((await t.signed('POST', `/v1/leases/${NOPE}/web`, { web: false })).status, 404);
    assert.equal((await t.signed('POST', `/v1/leases/${LID}/web`, { web: 'no' })).status, 400);
    assert.deepEqual(t.store.get(LID)!.access, ACCESS, 'a refused call changes nothing');
  } finally {
    t.done();
  }
});

test('POST /v1/leases/:id/web on a lease that is over answers 409 not_live and changes nothing', async () => {
  const t = await setup();
  try {
    t.store.put({ id: LID, offerId: 'o1', job: HOME_JOB, state: 'closed', closedReason: 'missed_tick', createdAt: T0, paidIntervals: 0, homeId: 'a'.repeat(16) });
    assert.deepEqual(await t.signed('POST', `/v1/leases/${LID}/web`, { web: false }), { status: 409, body: { error: 'not_live' } });
    assert.equal('WEB' in t.store.get(LID)!.job.args, false);
  } finally {
    t.done();
  }
});

/**
 * A tick gate whose settlement fails, as the x402 middleware answers one: the handler runs and answers, and
 * its answer is then replaced by 402 with an empty body.
 */
const unsettled: Gate = (_req, res, next) => {
  const json = res.json.bind(res);
  res.json = ((_body: unknown) => {
    res.json = json;
    return res.status(402).json({});
  }) as typeof res.json;
  next();
};

/** The undo runs once the answer is out: wait for the store to show it. */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), 'the undo did not happen');
}

test('a first tick whose payment does not settle is undone: the job is stopped and the lease closes unpaid', async () => {
  const t = await setup(undefined, unsettled);
  try {
    const open = await t.signed('POST', '/v1/leases', { job: JOB });
    const leaseId = open.body.leaseId as string;
    const tick = await t.signed('POST', `/v1/leases/${leaseId}/ticks`, { index: 0 });
    assert.equal(tick.status, 402, 'the door is told the payment did not settle');
    await until(() => t.store.get(leaseId)!.state === 'closed');
    const l = t.store.get(leaseId)!;
    assert.equal(l.closedReason, 'missed_tick');
    assert.equal(l.paidIntervals, 0, 'no interval was paid');
    assert.equal(l.paidThrough, undefined);
    assert.deepEqual(t.calls, [`create ${leaseId}`, `start ${leaseId}`, `stop ${leaseId}`]);
  } finally {
    t.done();
  }
});

test('a later tick whose payment does not settle is undone: the lease runs on to the time it had paid for', async () => {
  const t = await setup(undefined, unsettled);
  try {
    const before = { id: LID, offerId: 'o1', job: HOME_JOB, state: 'running' as const, createdAt: T0 - 1000, paidIntervals: 1, paidThrough: T0 + 20_000, homeId: 'a'.repeat(16), access: ACCESS, startedAt: T0 - 900 };
    t.store.put(before);
    const tick = await t.signed('POST', `/v1/leases/${LID}/ticks`, { index: 1 });
    assert.equal(tick.status, 402);
    await until(() => t.calls.includes(`paid-through ${'a'.repeat(16)} ${T0 + 20_000}`));
    assert.deepEqual(t.store.get(LID), before, 'exactly as it was before the tick');
    assert.ok(!t.calls.some((c) => c.startsWith('stop')), 'nothing is stopped');
    assert.deepEqual(t.calls.filter((c) => c.startsWith('paid-through')), [`paid-through ${'a'.repeat(16)} ${T0 + 50_000}`, `paid-through ${'a'.repeat(16)} ${T0 + 20_000}`], 'the home is told its earlier paid time again');
  } finally {
    t.done();
  }
});

test('a tick that settles is not undone', async () => {
  const t = await setup();
  try {
    const open = await t.signed('POST', '/v1/leases', { job: JOB });
    const leaseId = open.body.leaseId as string;
    assert.equal((await t.signed('POST', `/v1/leases/${leaseId}/ticks`, { index: 0 })).status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(t.store.get(leaseId)!.state, 'running');
    assert.equal(t.store.get(leaseId)!.paidIntervals, 1);
    assert.ok(!t.calls.some((c) => c.startsWith('stop')));
  } finally {
    t.done();
  }
});
