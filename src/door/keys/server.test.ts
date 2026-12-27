// The key program over its socket, with a door that is played here, a host and a Base that stand in.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { verifyDoorRequest } from '../../door-auth.js';
import { CAPITAL_FILE } from '../capital.js';
import { optinCodeOf, optinKey } from '../optin-codes.js';
import { offerFor, PRICE } from '../pay/test-host.js';
import { PAYOUTS_FILE } from '../referral-payouts.js';
import { leaseRefOf, verifyReceipt, type SignedReceipt } from '../receipts.js';
import { Answers, ANSWERS_FILE } from './answers.js';
import { EVENTS_AT_FILE, EVENTS_FILE } from './events.js';
import { startKeys, type KeyProgram } from './server.js';
import { ask, doorSide, HOST, KEY, LEASE, PAYER, SWEEP_TO, type DoorSide } from './test-door.js';
import { privateKeyToAccount } from 'viem/accounts';
import { CLAIM_KEY } from './test-door.js';
import type { Next } from './calls.js';

const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;

async function side(t: TestContext, before: (d: DoorSide) => void = () => {}, o: { reportMs?: number } = {}) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const d = await doorSide();
  d.writeHosts([{ hostId: HOST }]);
  d.writeLeases([{ leaseId: LEASE }]);
  before(d);
  let keys: KeyProgram;
  const start = async (): Promise<KeyProgram> => (keys = await startKeys(d.env, KEY, o));
  await start();
  t.after(async () => {
    await keys.stop();
    d.close();
  });
  return Object.assign(d, {
    keys: () => keys,
    restart: async () => (await keys.stop(), await start()),
    post: (path: string, body: unknown) => ask(d.socket, 'POST', path, body),
    events: () => readFileSync(join(d.data, EVENTS_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>),
    /** Until `is`, or for five seconds. */
    until: async (is: () => boolean) => {
      for (let i = 0; i < 1000 && !is(); i++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(is());
    },
  });
}
const nothingSigned = (d: DoorSide): void => assert.equal(d.hostOf(HOST).vouchers.length, 0);

test('the socket is for its user only, and the program says who it pays as', async (t) => {
  const d = await side(t);
  assert.equal(statSync(d.socket).mode & 0o777, 0o600);
  // Also in the moment before anything else is done about its mode, and with no other file made that way.
  const { listenOn } = await import('./server.js');
  const path = `${d.socket}.2`;
  const made = listenOn(path, {});
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setImmediate(r));
    assert.equal(process.umask() & 0o100, 0);
    if (existsSync(path)) assert.equal(statSync(path).mode & 0o077, 0);
  }
  (await made).close();
  assert.deepEqual((await ask(d.socket, 'GET', '/v1/who')).body, { payer: PAYER, claimAuthorizer: privateKeyToAccount(CLAIM_KEY).address });
  await assert.rejects(startKeys(d.env, KEY), /another key program answers/);
});

test('a tick is paid through the door, and the books say so', async (t) => {
  const d = await side(t);
  const kinds: string[] = [];
  const done = await d.tick({}, [], (n) => kinds.push(Object.keys(n)[0]!));
  assert.deepEqual(kinds, ['send', 'send', 'done']);
  assert.deepEqual(done, { cost: '5000', result: { paidIntervals: 1, paidThrough: 1_800_000_000_000, duplicate: false } });
  const { body } = await ask(d.socket, 'GET', '/v1/books');
  assert.deepEqual(body, { hosts: [{ hostId: HOST, deposited: '500000', charged: '5000', atRisk: '495000', waiting: false }], lastEvent: 1 });
  assert.deepEqual(d.events().map((e) => [e.n, e.kind, e.host, e.amount]), [[1, 'deposit_signed', HOST, '500000']]);
});

test('an event is on the disk before the payment header leaves', async (t) => {
  const d = await side(t);
  await d.tick({}, [], (n) => {
    if (!('send' in n) || !n.send.headers['payment-signature']) return;
    const { payload } = decodePaymentSignatureHeader(n.send.headers['payment-signature']) as unknown as { payload: { deposit: { amount: string } } };
    assert.deepEqual(d.events().map((e) => [e.kind, e.amount]), [['deposit_signed', payload.deposit.amount]]);
    assert.deepEqual(JSON.parse(readFileSync(join(d.data, CAPITAL_FILE), 'utf8')), { [HOST]: payload.deposit.amount });
  });
});

test('an unknown host, a price above the lease\'s own, and an index that the ledger is past sign nothing', async (t) => {
  const OTHER = 'cd'.repeat(32);
  const d = await side(t, (x) => {
    x.writeHosts([{ hostId: HOST, offer: offerFor(HOST) }, { hostId: 'ee'.repeat(32), state: 'dropped', offer: offerFor('ee'.repeat(32)) }]);
    x.writeLeases([{ leaseId: LEASE, nextIndex: 2 }, { leaseId: '2'.repeat(32), stopped: true }]);
  });
  const q = { hostId: HOST, leaseId: LEASE, index: 2, price: '5000' };
  const cases: Array<[object, number, string]> = [
    [{ ...q, hostId: OTHER }, 404, 'unknown_host'],
    [{ ...q, hostId: OTHER, leaseId: '3'.repeat(32), index: 0 }, 404, 'unknown_host'],
    [{ ...q, hostId: 'ee'.repeat(32), leaseId: '3'.repeat(32), index: 0 }, 404, 'unknown_host'],
    [{ ...q, price: '5001' }, 409, 'bad_price'],
    [{ ...q, price: '0' }, 409, 'bad_price'],
    [{ ...q, index: 1 }, 409, 'bad_index'],
    [{ ...q, index: 3 }, 409, 'bad_index'],
    [{ ...q, leaseId: '2'.repeat(32), index: 0 }, 409, 'lease_stopped'],
    // Not in the ledger: a probe, for its first tick alone and by the host's own offer.
    [{ ...q, leaseId: '3'.repeat(32), index: 1 }, 409, 'bad_index'],
    [{ ...q, leaseId: '3'.repeat(32), index: 0, price: '5001' }, 409, 'bad_price'],
    [{ ...q, price: 5000 }, 400, 'bad_request'],
    [{ ...q, url: 'https://other.example' }, 400, 'bad_request'],
    [{ ...q, leaseId: '../x' }, 400, 'bad_request'],
  ];
  for (const [body, status, error] of cases) assert.deepEqual(await d.post('/v1/ticks', body), { status, body: { error } }, JSON.stringify(body));
  nothingSigned(d);
  assert.equal(d.hostOf(HOST).asked, 0);
  assert.equal((await d.tick({ leaseId: '3'.repeat(32) })).cost, '5000', 'a probe');
});

test('no report for 70 seconds, a closed socket, and lost: true each count as sent, and perhaps paid', async (t) => {
  for (const how of ['silence', 'closed', 'lost'] as const) {
    const d = await side(t, undefined, { reportMs: how === 'silence' ? 300 : 70_000 });
    await d.tick({});
    d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }]);
    const a = (await d.post('/v1/ticks', { hostId: HOST, leaseId: LEASE, index: 1, price: '5000' })).body as unknown as Next;
    assert.ok('send' in a);
    const required = d.hostOf(HOST).answer(a.send.headers, a.send.body);
    if (how === 'closed') {
      // The door ends while the program works on its answer.
      const req = request({ socketPath: d.socket, method: 'POST', path: `/v1/ticks/${a.send.call}`, agent: false }).on('error', () => {});
      req.setHeader('content-length', Buffer.byteLength(JSON.stringify(required)));
      req.end(JSON.stringify(required), () => setTimeout(() => req.destroy(), 1));
      // The tick has ended once its answer is kept.
      await d.until(() => (JSON.parse(readFileSync(join(d.data, ANSWERS_FILE), 'utf8')) as Array<{ index: number }>).some((k) => k.index === 1));
    } else {
      const b = (await d.post(`/v1/ticks/${a.send.call}`, required)).body as unknown as Next;
      assert.ok('send' in b && b.send.headers['payment-signature']);
      if (how === 'silence') await new Promise((r) => setTimeout(r, 400));
      const c = (await d.post(`/v1/ticks/${b.send.call}`, { lost: true })).body;
      assert.deepEqual(c, { done: { cost: '5000', refused: 'no_answer' } }, how);
      // The same word again changes nothing.
      assert.deepEqual((await d.post(`/v1/ticks/${b.send.call}`, { lost: true })).body, c);
    }
    // Once: asked again it is the same answer, and nothing is signed.
    const again = { done: { cost: '5000', refused: 'no_answer' } };
    assert.deepEqual((await d.post('/v1/ticks', { hostId: HOST, leaseId: LEASE, index: 1, price: '5000' })).body, again, how);
    await d.restart();
    assert.deepEqual(await d.tick({ index: 1 }), again.done, how);
    assert.equal(d.hostOf(HOST).signed, PRICE, how);
  }
});

test('a report for another call, a second report, and one after the 70 seconds change nothing', async (t) => {
  const d = await side(t, undefined, { reportMs: 400 });
  const paid = { status: 200, body: '{"paidIntervals":1,"paidThrough":1,"duplicate":false}' };
  assert.deepEqual(await d.post(`/v1/ticks/${'f'.repeat(32)}`, paid), { status: 404, body: { error: 'unknown_call' } });
  const first = (await d.post('/v1/ticks', { hostId: HOST, leaseId: LEASE, index: 0, price: '5000' })).body as unknown as Next;
  assert.ok('send' in first);
  assert.deepEqual((await d.post('/v1/ticks', { hostId: HOST, leaseId: LEASE, index: 0, price: '5000' })).body, { error: 'busy' });
  const said = d.hostOf(HOST).answer(first.send.headers, first.send.body);
  const second = (await d.post(`/v1/ticks/${first.send.call}`, said)).body as unknown as Next;
  assert.ok('send' in second);
  // The first call again, with other words: the same answer, and the second call is as open as before.
  assert.deepEqual((await d.post(`/v1/ticks/${first.send.call}`, paid)).body, second);
  await new Promise((r) => setTimeout(r, 500));
  const late = await d.post(`/v1/ticks/${second.send.call}`, d.hostOf(HOST).answer(second.send.headers, second.send.body));
  assert.deepEqual(late.body, { done: { cost: '5000', refused: 'no_answer' } });
  assert.equal(((await ask(d.socket, 'GET', '/v1/books')).body.hosts as Array<{ charged: string }>)[0]!.charged, '0', 'what came late is not in the books');
});

test('what a report may hold has a limit, and no field is taken that is not known', async (t) => {
  const d = await side(t);
  const first = (await d.post('/v1/ticks', { hostId: HOST, leaseId: LEASE, index: 0, price: '5000' })).body as unknown as Next;
  assert.ok('send' in first);
  const path = `/v1/ticks/${first.send.call}`;
  for (const body of [{}, { status: 99 }, { status: 200, body: 'x'.repeat(4097) }, { status: 200, required: 'x'.repeat(16_385) }, { status: 200, response: 'a\nb' }, { status: 200, more: 1 }, { lost: false }, { lost: true, status: 200 }]) {
    assert.deepEqual(await d.post(path, body), { status: 400, body: { error: 'bad_request' } }, JSON.stringify(body).slice(0, 60));
  }
  // By what it says of its length, before any of it is read.
  assert.equal(await new Promise((resolve) => {
    const req = request({ socketPath: d.socket, method: 'POST', path, agent: false, headers: { 'content-length': 70_000 } }, (res) => (resolve(res.statusCode), req.destroy())).on('error', () => {});
    req.flushHeaders();
  }), 413);
  assert.deepEqual(await d.post(path, '{'), { status: 400, body: { error: 'bad_request' } });
  assert.deepEqual((await d.post(path, { status: 500, body: '{"error":"boom"}' })).body, { done: { cost: '0', refused: 'host_error', status: 500 } });
});

test('each way that a tick is refused has its name', async (t) => {
  const d = await side(t, (x) => x.writeLeases([1, 2, 3, 4].map((n) => ({ leaseId: String(n).repeat(32) }))));
  const lease = (n: number) => ({ leaseId: String(n).repeat(32) });
  const brief = async (...a: Parameters<typeof d.tick>) => {
    const { cost, refused, status } = await d.tick(...a);
    return [cost, refused, status];
  };
  await d.tick(lease(1));
  assert.deepEqual(await brief(lease(2), ['over']), ['0', 'host_error', 409]);
  assert.deepEqual(await brief(lease(2), ['keep']), ['5000', 'voucher_kept', 402]);
  assert.deepEqual(await brief(lease(3), ['lost']), ['5000', 'no_answer', undefined]);
  assert.deepEqual(await brief({ ...lease(4), deadline: Date.now() + 1000 }), ['0', 'not_checked', undefined]);
});

test('wrong facts on the disk: the caps on all deposits together hold', async (t) => {
  const ids = Array.from({ length: 12 }, (_, i) => i.toString(16).padStart(2, '0').repeat(32));
  const d = await side(t, (x) => {
    Object.assign(x.env, { CHARTER_HOST_CAPITAL_CAP: '1000000', CHARTER_PROBE_CAPITAL_CAP: '1000000' });
    x.writeLeases(ids.map((hostId, i) => ({ leaseId: i.toString(16).repeat(32), hostId })));
  });
  const refused: Array<string | undefined> = [];
  for (const [i, hostId] of ids.entries()) {
    // The file calls the host proven, and knows of no other: each deposit is weighed as the first one.
    d.writeHosts([{ hostId }]);
    refused.push((await d.tick({ hostId, leaseId: i.toString(16).repeat(32) }, ['fail'])).refused);
  }
  const deposited = Object.values(JSON.parse(readFileSync(join(d.data, CAPITAL_FILE), 'utf8')) as Record<string, string>).reduce((sum, v) => sum + BigInt(v), 0n);
  assert.equal(deposited, 2_000_000n);
  assert.equal(refused.filter((r) => r === 'capital_cap').length, 8);
});

test('wrong facts on the disk: no more is sent than the day\'s cap, and the sweep has one address', async (t) => {
  const d = await side(t, (x) => Object.assign(x.env, { CHARTER_REFERRAL_DAILY_CAP: '1000000' }));
  d.writeReferrers({ [A]: { earned: 900_000n }, [B]: { earned: 900_000n } });
  await d.post('/v1/payouts', {});
  // The run has ended once both are in its log: until then another one that is asked for does nothing.
  await d.until(() => existsSync(join(d.data, PAYOUTS_FILE)) && (readFileSync(join(d.data, PAYOUTS_FILE), 'utf8').match(/"state":"sent"/g) ?? []).length === 2);
  assert.equal(d.base.transfers.length, 2);
  await d.keys().paying.payouts();
  d.writeReferrers({ [A]: { earned: 9_000_000n }, [B]: { earned: 9_000_000n } });
  await d.keys().paying.payouts();
  await d.restart();
  await d.keys().paying.payouts();
  assert.equal(d.base.transfers.reduce((sum, x) => sum + x.amount, 0n), 1_000_000n);
  assert.deepEqual(await d.post('/v1/sweep', { to: A }), { status: 400, body: { error: 'bad_request' } });
  assert.deepEqual(await d.post('/v1/payouts', { to: A }), { status: 400, body: { error: 'bad_request' } });
  assert.equal(d.base.transfers.length, 2);
  assert.deepEqual(await d.post('/v1/sweep', {}), { status: 200, body: {} });
  await d.until(() => d.base.transfers.length === 3);
  assert.equal(d.base.transfers[2]!.to, SWEEP_TO);
  // A payout run waits for the sweep to end: only then does Base go away.
  await d.keys().paying.payouts();
  assert.equal(d.base.transfers.length, 3);
});

test("a second payout run before the door has booked the first one's events", async (t) => {
  const d = await side(t, (x) => {
    x.writeReferrers({ [A]: { earned: 300_000n }, [B]: { earned: 200_000n } });
    appendFileSync(join(x.data, PAYOUTS_FILE), `${JSON.stringify({ state: 'intent', id: 'c'.repeat(32), to: B, amount: '200000', at: Date.now() })}\n`);
  });
  await d.keys().paying.payouts();
  await d.keys().paying.payouts();
  await d.restart();
  await d.keys().paying.payouts();
  assert.deepEqual(d.base.transfers, [{ to: A, amount: 300_000n }], 'nobody is paid twice, and a held address stays held');
  assert.deepEqual(d.events().map((e) => [e.n, e.kind, e.address]), [[1, 'payout_held', B], [2, 'payout_sent', A]]);
  // Earned more meanwhile, and still not booked: the difference alone.
  d.writeReferrers({ [A]: { earned: 450_000n }, [B]: { earned: 200_000n } });
  await d.keys().paying.payouts();
  assert.deepEqual(d.base.transfers.slice(1), [{ to: A, amount: 150_000n }]);
  // The door says it has booked them, and has not; then more than there are: this program's own log is still there.
  for (const at of ['3', '99']) {
    writeFileSync(join(d.data, EVENTS_AT_FILE), at);
    await d.keys().paying.payouts();
    await d.keys().paying.payouts();
    assert.equal(d.base.transfers.length, 2, at);
  }
});

test('the program looks itself whether a host is due', async (t) => {
  const OLD = 'cd'.repeat(32);
  const long = Date.now() - 8 * 86_400_000;
  const d = await side(t);
  const hosts = (at?: number) => d.writeHosts([{ hostId: HOST }, { hostId: OLD, ...(at ? { at } : {}) }]);
  hosts();
  d.writeLeases([{ leaseId: LEASE }, { leaseId: '2'.repeat(32), hostId: OLD }]);
  await d.tick({});
  await d.tick({ hostId: OLD, leaseId: '2'.repeat(32) });
  await d.post('/v1/reap', { due: [HOST, OLD] });
  assert.equal(d.base.withdrawals.size, 0, 'both are in use');
  // As after a week: this program's own memory of its ticks is gone with a restart.
  hosts(long);
  d.writeLeases([{ leaseId: LEASE }, { leaseId: '2'.repeat(32), hostId: OLD, at: long, nextIndex: 1 }]);
  await d.restart();
  await d.post('/v1/reap', { due: [HOST] });
  assert.equal(d.base.withdrawals.size, 0, 'not asked for the one that is due');
  await d.post('/v1/reap', { due: [HOST, OLD] });
  assert.deepEqual([...d.base.withdrawals.keys()], [d.hostOf(OLD).channel]);
  assert.equal((await d.post('/v1/reap', { due: ['x'] })).status, 400);
});

test('it signs a request to a host that the records know, and to no other', async (t) => {
  const d = await side(t);
  const { body } = await d.post('/v1/sign', { hostId: HOST, method: 'POST', path: '/v1/leases', body: '{"job":1}' });
  const headers = body.headers as Record<string, string>;
  const about = { headers, method: 'POST', path: '/v1/leases', body: '{"job":1}', door: PAYER, now: Date.now() };
  assert.equal(await verifyDoorRequest({ ...about, origin: `https://${HOST.slice(0, 8)}.example` }), true);
  assert.equal(await verifyDoorRequest({ ...about, origin: 'https://other.example' }), false);
  assert.equal((await d.post('/v1/sign', { hostId: 'cd'.repeat(32), method: 'GET', path: '/v1/x', body: '' })).status, 404);
  assert.equal((await d.post('/v1/sign', { hostId: HOST, method: 'GET', path: 'v1', body: '' })).status, 400);
});

test('it signs a receipt that says what the ledger says', async (t) => {
  const d = await side(t, (x) => x.writeLeases([{ leaseId: LEASE, nextIndex: 2, paid: 2 }]));
  const receipt = {
    v: 1, kind: 'declared', door: 'https://door.example', leaseRef: leaseRefOf(LEASE), hostId: HOST, image: 'charter-job-fetch', ticksPaid: 2, intervalSeconds: 3600, payer: `0x${'9'.repeat(40)}`,
    sha256: 'a'.repeat(64), bytes: 5, at: Date.now(),
  };
  const { status, body } = await d.post('/v1/receipt', { receipt });
  assert.equal(status, 200);
  assert.equal(await verifyReceipt(body as unknown as SignedReceipt), true);
  assert.equal(body.signer, PAYER);
  for (const [other, word] of [[{ ticksPaid: 3 }, 'not_as_recorded'], [{ hostId: 'cd'.repeat(32) }, 'not_as_recorded'], [{ payer: A }, 'not_as_recorded'], [{ leaseRef: 'b'.repeat(64) }, 'unknown_lease'], [{ at: 1 }, 'bad_request'], [{ note: 'x' }, 'bad_request'], [{ door: 'https://a.example/x y' }, 'bad_request']] as const) {
    assert.equal((await d.post('/v1/receipt', { receipt: { ...receipt, ...other } })).body.error, word, JSON.stringify(other));
  }
});

test("an opt-in code is the one that today's door serves, and there is no word for Coinbase without its key", async (t) => {
  const d = await side(t);
  assert.deepEqual((await d.post('/v1/optin', { kind: 'lease', id: LEASE })).body, { code: optinCodeOf(optinKey(KEY), 'lease', LEASE) });
  assert.equal((await d.post('/v1/optin', { kind: 'other', id: LEASE })).status, 400);
  assert.equal((await d.post('/v1/coinbase', { path: '/verify' })).status, 404);
});

test('records of the door that do not read: nothing is signed until they do', async (t) => {
  const d = await side(t);
  await d.tick({});
  writeFileSync(join(d.data, 'door-ledger.json'), '[{');
  assert.deepEqual(await d.post('/v1/ticks', { hostId: HOST, leaseId: LEASE, index: 1, price: '5000' }), { status: 503, body: { error: 'facts_unreadable' } });
  d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }]);
  assert.equal((await d.tick({ index: 1 })).cost, String(PRICE));
});

test('the books follow the chain across a start of the program', async (t) => {
  const d = await side(t, (x) => x.writeLeases([{ leaseId: LEASE }, { leaseId: '2'.repeat(32) }]));
  await d.tick({});
  await d.tick({ leaseId: '2'.repeat(32) }, ['fail']);
  d.hostOf(HOST).claim();
  await d.restart();
  await d.restart();
  const claims = () => d.events().filter((e) => e.kind === 'claimed_unbooked');
  assert.deepEqual(claims().map((e) => [e.host, e.channel, e.amount]), [[HOST, d.hostOf(HOST).channel, '5000']]);
  assert.deepEqual(await d.tick({ leaseId: '2'.repeat(32) }).then((x) => [x.cost, x.refused]), ['0', 'already_paid']);
  await d.restart();
  assert.equal(claims().length, 1);
});

test('a tick that ended and was not booked by the door is answered as before, also after a start of either program', async (t) => {
  for (const act of ['pay', 'silent', 'keep', 'lost'] as const) {
    const d = await side(t);
    const first = await d.tick({}, [act]);
    assert.ok(first.result || first.cost === '5000', act);
    // The door knows nothing of it: its records are as they were.
    assert.deepEqual(await d.tick({}), first, act);
    await d.restart();
    assert.deepEqual(await d.tick({}), first, act);
    // It has its ledger written, and not yet its own note of it.
    d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }]);
    assert.deepEqual(await d.tick({}), first, act);
    assert.equal(d.hostOf(HOST).signed, PRICE, act);
    assert.equal(d.hostOf(HOST).vouchers.length, 1, act);
    // Another host's name does not get it.
    assert.equal((await d.post('/v1/ticks', { hostId: 'cd'.repeat(32), leaseId: LEASE, index: 0, price: '5000' })).status, 404, act);
    // The books are right whatever the door did.
    d.hostOf(HOST).claim();
    await d.restart();
    assert.ok(!d.events().some((e) => e.kind === 'claimed_unbooked'), act);
  }
});

test('kept answers of one host that cannot be noted at the start change nothing for another, and are noted at the next one', async (t) => {
  const OTHER = 'cd'.repeat(32);
  const [L2, L3] = ['2'.repeat(32), '3'.repeat(32)];
  for (const how of ['the tick book does not read', 'the booked totals cannot be written'] as const) {
    const d = await side(t, (x) => {
      x.writeHosts([{ hostId: HOST }, { hostId: OTHER }]);
      x.writeLeases([{ leaseId: LEASE }, { leaseId: L2, hostId: OTHER }, { leaseId: L3 }]);
    });
    const file = (host: string, name: string): string => join(d.data, 'host-channels', host, name);
    const ticks = [{}, { hostId: OTHER, leaseId: L2 }];
    for (const q of ticks) await d.tick(q);
    d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }, { leaseId: L2, hostId: OTHER, nextIndex: 1 }, { leaseId: L3 }]);
    const before = [HOST, OTHER].map((host) => readFileSync(file(host, 'booked.json')));
    const kept = [await d.tick({ index: 1 }, ['one:500']), await d.tick({ ...ticks[1], index: 1 }, ['silent'])];
    assert.deepEqual(kept.map((k) => k.cost), ['1', '0']);
    await d.keys().stop();
    // As when the program ended between the kept answers and the booked totals.
    [HOST, OTHER].forEach((host, i) => writeFileSync(file(host, 'booked.json'), before[i]!));
    for (const host of [HOST, OTHER]) d.hostOf(host).claim();
    const [name, fault] = how === 'the tick book does not read' ? ['ticks.json', ''] : ['booked.json', undefined];
    const was = readFileSync(file(HOST, name));
    if (fault !== undefined) writeFileSync(file(HOST, name), fault);
    else {
      rmSync(file(HOST, name));
      mkdirSync(`${file(HOST, name)}.tmp`);
    }
    const claims = () => d.events().filter((e) => e.kind === 'claimed_unbooked').map((e) => [e.host, e.amount]);
    const charged = (host: string): string => (JSON.parse(readFileSync(file(host, `client/${d.hostOf(host).channel}.json`), 'utf8')) as { chargedCumulativeAmount: string }).chargedCumulativeAmount;
    const said = t.mock.method(console, 'error', () => {});
    await d.restart();
    assert.equal(said.mock.calls.filter((c) => String(c.arguments[0]).includes('is not noted as booked')).length, 2, `${how}: one line for each answer`);
    assert.deepEqual(claims(), [], how);
    assert.equal(charged(HOST), String(PRICE + 1n), `${how}: its record stays as it was, for the next look`);
    assert.equal(charged(OTHER), String(2n * PRICE), `${how}: the other host's channel is looked at`);
    // The fault is over, and this program goes on: nothing of that host is booked or signed on records it could not follow.
    if (fault === undefined) rmSync(`${file(HOST, name)}.tmp`, { recursive: true });
    writeFileSync(file(HOST, name), was);
    await assert.rejects(d.keys().paying.payer.resync(HOST, d.hostOf(HOST).channel));
    const vouchers = d.hostOf(HOST).vouchers.length;
    assert.deepEqual(await d.tick({ leaseId: L3 }), { cost: '0', refused: 'not_checked' }, how);
    assert.equal(d.hostOf(HOST).vouchers.length, vouchers, how);
    assert.deepEqual(claims(), [], how);
    assert.deepEqual([await d.tick({ index: 1 }), await d.tick({ ...ticks[1], index: 1 })], kept, how);
    // At the next start all is noted, and the rest of the tick that was charged in part is booked.
    await d.restart();
    await d.restart();
    assert.deepEqual(claims(), [[HOST, String(PRICE - 1n)]], how);
    assert.equal((await d.tick({ leaseId: L3 })).cost, String(PRICE), `${how}: and that host is paid again`);
  }
});

test('an answer that cannot be written is not given, and is given once it can', async (t) => {
  const d = await side(t);
  const file = join(d.data, ANSWERS_FILE);
  // Nothing can be written in its place.
  mkdirSync(`${file}.tmp`);
  await assert.rejects(d.tick({}), /500 internal/);
  await assert.rejects(d.tick({}), /500 internal/);
  assert.equal(d.hostOf(HOST).vouchers.length, 1);
  rmSync(`${file}.tmp`, { recursive: true });
  assert.equal((await d.tick({})).cost, '5000');
  assert.equal(d.hostOf(HOST).vouchers.length, 1);
  await d.restart();
  assert.equal((await d.tick({})).cost, '5000');
});

test('a refusal that cost nothing is not kept: the tick may be paid later', async (t) => {
  const d = await side(t);
  assert.deepEqual(await d.tick({}, ['fail']), { cost: '0', refused: 'host_error', status: 500 });
  assert.equal((await d.tick({})).cost, '5000');
});

test('answers go when the ledger shows a later tick, or after a week when the lease waits for nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-answers-'));
  try {
    const clock = { t: 1_000_000 };
    const leases = new Map<string, { nextIndex: number; stopped: boolean }>();
    const open = () => new Answers(dir, (id) => leases.get(id), () => clock.t);
    const done = { cost: '5000', refused: 'no_answer' as const };
    let answers = open();
    const has = (id: string, index: number) => answers.get(HOST, id, index) !== undefined;
    for (const id of ['paid', 'waits', 'last', 'stopped', 'gone']) answers.keep(HOST, id, 3, done, () => {});
    leases.set('paid', { nextIndex: 5, stopped: false });
    leases.set('waits', { nextIndex: 3, stopped: false });
    leases.set('last', { nextIndex: 4, stopped: false });
    leases.set('stopped', { nextIndex: 3, stopped: true });
    answers.keep(HOST, 'next', 0, done, () => {});
    leases.set('next', { nextIndex: 0, stopped: false });
    answers = open();
    assert.deepEqual(['paid', 'waits', 'last', 'stopped', 'gone', 'next'].map((id) => has(id, id === 'next' ? 0 : 3)), [false, true, true, true, true, true]);
    clock.t += 7 * 86_400_000 + 1;
    answers.keep(HOST, 'now', 0, done, () => {});
    answers = open();
    assert.deepEqual(['waits', 'last', 'stopped', 'gone', 'next', 'now'].map((id) => has(id, id.startsWith('n') ? 0 : 3)), [true, false, false, false, true, true]);
    writeFileSync(join(dir, ANSWERS_FILE), '{"');
    assert.throws(open, /does not read/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('asked to stop, it takes no payout run and no sweep any more, and ends those that it took', { timeout: 60_000 }, async (t) => {
  const d = await side(t);
  d.base.mode = 'hold';
  await d.post('/v1/sweep', {});
  await d.until(() => d.base.transfers.length === 1);
  // Owed since then: the run waits for the sweep to end.
  d.writeReferrers({ [A]: { earned: 300_000n } });
  assert.equal((await d.post('/v1/payouts', {})).status, 200);
  let stopped = false;
  const stop = d.keys().stop().then(() => (stopped = true));
  assert.deepEqual(await d.post('/v1/payouts', {}), { status: 503, body: { error: 'stopping' } });
  assert.deepEqual(await d.post('/v1/sweep', {}), { status: 503, body: { error: 'stopping' } });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(stopped, false);
  d.base.mode = 'yes';
  await stop;
  assert.deepEqual(d.base.transfers.map((x) => x.to), [SWEEP_TO, A]);
  assert.match(readFileSync(join(d.data, PAYOUTS_FILE), 'utf8'), /"state":"sent"/);
});
