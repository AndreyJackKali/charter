// The rounds of the paying side: a timer's and one that was asked for are never two at once, and a stop waits for a payout run.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import type { HostRecord } from '../hosts.js';
import { payingSide } from './books.js';

const HOST = 'ab'.repeat(32);
const CHANNEL = `0x${'c'.repeat(64)}`;

/** A paying side whose Base takes every question and answers none until `answer()`: then each fails. */
async function side(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'charter-rounds-'));
  const held: Array<() => void> = [];
  let asked = 0;
  let open = false;
  const base = createServer((_req, res) => {
    asked++;
    const fail = (): void => void res.writeHead(400).end();
    if (open) fail();
    else held.push(fail);
  });
  base.listen(0, '127.0.0.1');
  await once(base, 'listening');
  t.after(() => {
    base.closeAllConnections();
    base.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  const config = join(dataDir, 'host-channels', HOST, 'config');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, `${CHANNEL}.json`), '{}');
  const claimKey = join(dataDir, 'claim.key');
  writeFileSync(claimKey, generatePrivateKey(), { mode: 0o400 });
  let rounds = 0;
  const host = { hostId: HOST, url: 'https://a.example', state: 'listed', registeredAt: 1 } as HostRecord;
  const facts = { host: () => host, hosts: () => (rounds++, [host]), ticking: () => false, lastLeaseAt: () => Date.now(), intervals: () => [], referrers: () => [] };
  const none = () => {};
  const events = { depositSigned: none, depositLapsed: none, paid: none, held: none, released: none, homeBound: none, claimedUnbooked: none };
  const env = { CHARTER_DATA_DIR: dataDir, BASE_RPC_URL: `http://127.0.0.1:${(base.address() as AddressInfo).port}`, CHARTER_CLAIM_KEY_FILE: claimKey, CHARTER_SWEEP_TO: `0x${'f3'.repeat(20)}` };
  const until = async (is: () => boolean): Promise<void> => {
    while (!is()) await new Promise((r) => setTimeout(r, 5));
  };
  const answer = (): void => {
    open = true;
    for (const fail of held.splice(0)) fail();
  };
  return { paying: payingSide({ env, dataDir, key: generatePrivateKey(), facts, events, now: Date.now }), rounds: () => rounds, asked: () => asked, until, answer };
}

test("a round of the reaper that was asked for and the timer's are never two at once", async (t) => {
  const s = await side(t);
  s.paying.startReaper();
  await s.until(() => s.asked() > 0);
  assert.equal(s.rounds(), 1);
  await s.paying.reap();
  assert.equal(s.rounds(), 1, "nothing while the timer's runs");
  s.answer();
  await s.until(() => {
    void s.paying.reap().catch(() => {});
    return s.rounds() > 1;
  });
  await s.paying.stop();
});

test("a sweep that was asked for and the timer's are never two at once", async (t) => {
  const s = await side(t);
  s.paying.startSweep();
  await s.until(() => s.asked() > 0);
  const before = s.asked();
  assert.equal(await s.paying.sweep(), null, "nothing while the timer's runs");
  assert.equal(s.asked(), before);
  s.answer();
  await s.paying.stop();
});

test('payouts wait for a sweep that is under way, and a sweep for payouts', async (t) => {
  const s = await side(t);
  const sweep = s.paying.sweep();
  await s.until(() => s.asked() > 0);
  const before = s.asked();
  let paid = false;
  const payouts = s.paying.payouts().then(() => (paid = true));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.asked(), before, 'the payouts have not read the balance yet');
  assert.equal(paid, false);
  s.answer();
  assert.equal(await sweep, null);
  await payouts;
  assert.ok(s.asked() > before);
});

test('stop() has nothing to wait for when no payouts are under way, and else ends after them', async (t) => {
  const idle = await side(t);
  assert.equal(idle.paying.stop(), undefined);
  const s = await side(t);
  let paid = false;
  const payouts = s.paying.payouts().then(() => (paid = true));
  await s.until(() => s.asked() > 0);
  const stopped = s.paying.stop();
  assert.ok(stopped instanceof Promise);
  let ended = false;
  void stopped.then(() => (ended = true));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(ended, false);
  s.answer();
  await stopped;
  assert.equal(paid, true);
  await payouts;
});
