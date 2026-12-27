// How the payment code is tied to the door's records: what it reads through `DoorFacts` and writes through `KeyEvents`. The rules themselves are tested where they are.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { PAYOUTS_FILE, PayoutLog, REFERRAL_OPS_FILE } from '../referral-payouts.js';
import { REFERRALS_FILE, ReferralStore } from '../referrals.js';
import { payingSide, type DoorFacts, type KeyEvents } from './books.js';

const A = '0x' + 'a1'.repeat(20);
const B = '0x' + 'b2'.repeat(20);
const TX = '0x' + '7'.repeat(64);

/** A paying side over a real referral store, with a Base that nobody answers for. `told` has the events in order. */
function side(t: TestContext, before: (dataDir: string, store: ReferralStore) => void = () => {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-books-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const store = new ReferralStore(join(dataDir, REFERRALS_FILE));
  before(dataDir, store);
  const told: Array<[string, object]> = [];
  const facts: DoorFacts = { host: () => undefined, hosts: () => [], ticking: () => false, lastLeaseAt: () => undefined, intervals: () => [], referrers: () => store.all() };
  const events: KeyEvents = {
    depositSigned: (e) => void told.push(['depositSigned', e]),
    depositLapsed: (e) => void told.push(['depositLapsed', e]),
    paid: (e) => (told.push(['paid', e]), store.markPaid(e.address, e.amount, e.payoutId)),
    held: (e) => (told.push(['held', e]), store.hold(e.address, e.reason)),
    released: (e) => (told.push(['released', e]), store.release(e.address)),
    homeBound: (e) => (told.push(['homeBound', e]), store.setHome(e.homeId, e.address)),
  };
  const env = { CHARTER_DATA_DIR: dataDir, BASE_RPC_URL: 'http://127.0.0.1:9' };
  return { store, told, op: (o: object) => appendFileSync(join(dataDir, REFERRAL_OPS_FILE), JSON.stringify(o) + '\n'), paying: payingSide({ env, dataDir, key: generatePrivateKey(), facts, events, now: Date.now }) };
}

test("a payout run applies the operator's ops through the events, in the order of the file", async (t) => {
  let id = '';
  const s = side(t, (dataDir, store) => {
    store.accrue(A, 500n, 1);
    store.hold(B, 'transfer reverted');
    id = new PayoutLog(join(dataDir, PAYOUTS_FILE)).intent(A, 200n, 2);
  });
  s.op({ op: 'bind', homeId: 'h1', address: A });
  s.op({ op: 'resolve', id, as: 'sent', tx: TX });
  s.op({ op: 'release', address: B });
  s.op({ op: 'bind', homeId: 'h2', address: B });
  s.op({ op: 'unbind', homeId: 'h1' });
  await s.paying.payouts();
  assert.deepEqual(s.told, [
    ['homeBound', { homeId: 'h1', address: A }],
    ['paid', { address: A, amount: 200n, payoutId: id }],
    ['released', { address: B, reason: 'operator' }],
    ['homeBound', { homeId: 'h2', address: B }],
    ['homeBound', { homeId: 'h1' }],
  ]);
  assert.equal(s.store.homeReferrer('h1'), undefined);
  assert.equal(s.store.homeReferrer('h2'), B);
  assert.equal(s.store.get(A)?.paid, 200n);
  assert.equal(s.store.get(B)?.held, undefined);
  assert.equal(s.paying.payoutLog.get(id)?.state, 'sent');
  await s.paying.payouts();
  assert.equal(s.told.length, 5, 'each op counts once');
});

test('an open payout holds its address through the event, once', async (t) => {
  let id = '';
  const s = side(t, (dataDir, store) => {
    store.accrue(A, 500n, 1);
    id = new PayoutLog(join(dataDir, PAYOUTS_FILE)).intent(A, 200n, 2);
  });
  await s.paying.payouts();
  await s.paying.payouts();
  assert.deepEqual(s.told, [['held', { address: A, reason: `unresolved payout ${id}` }]]);
});

test('the claim key and the settings of the sweep are asked for at their first use, not before', (t) => {
  const { paying } = side(t);
  assert.throws(() => paying.claims, /CHARTER_CLAIM_KEY_FILE is required/);
  assert.throws(() => paying.startSweep(), /CHARTER_SWEEP_TO is required/);
});
