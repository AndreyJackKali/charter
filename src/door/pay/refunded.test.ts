// The books follow the chain: the door's money with a host is what its channels hold.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { CAPITAL_FILE, CapitalBook, capitalAtRisk } from '../capital.js';
import type { ChannelChain } from '../channel-chain.js';
import { HostQueue } from '../host-queue.js';
import { reapChannels, type HostRecord } from '../hosts.js';
import { doorPayer } from './payer.js';
import { offerFor, PRICE, readerOf, StandInHost, type Act, type Channels } from './test-host.js';
import { httpHostApi } from './tick.js';

const HOST = 'ab'.repeat(32);
const LEASE = '1'.repeat(32);
const DEPOSIT = 500_000n;

function door(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'charter-refunded-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const chain: Channels = new Map();
  const host = new StandInHost(chain);
  const key = generatePrivateKey();
  const capital = new CapitalBook(join(dir, CAPITAL_FILE));
  const clock = { t: Date.now() };
  const releases: bigint[] = [];
  const channelDir = join(dir, 'host-channels');
  let down = false;
  let unlisted = false;
  /** Runs while the reaper reads the chain. */
  let meanwhile = async (): Promise<void> => {};
  const start = () => {
    const payer = doorPayer({
      key, channelDir, depositFor: () => DEPOSIT, atRisk: (id) => locked(id), readContract: readerOf(chain), fetch: host.fetch, now: () => clock.t,
      onDeposit: (id, _c, amount) => capital.deposited(id, amount),
      onDepositLapsed: (id, _c, amount) => capital.withdrawn(id, amount),
      onClaimed: () => {},
    });
    const locked = capitalAtRisk(capital, (id) => payer.chargedNow(id));
    const api = httpHostApi(offerFor(HOST), { payer, queue: new HostQueue() });
    const reads: ChannelChain = {
      state: async (id) => {
        await meanwhile();
        if (down) throw new Error('rpc down');
        const [balance, totalClaimed] = chain.get(id) ?? [0n, 0n];
        return { balance, totalClaimed, withdrawInitiatedAt: 0 };
      },
      initiateWithdraw: async () => assert.fail('nothing is withdrawn'),
      finalizeWithdraw: async () => assert.fail('nothing is withdrawn'),
    };
    const cameBack = new Map<string, bigint>();
    const record = { hostId: HOST, url: 'https://host.example', state: 'listed', registeredAt: 1 } as HostRecord;
    const reap = (idle = false) => reapChannels({
      cameBack, registry: { all: () => {
        if (unlisted) throw new Error('not now');
        return [record];
      } }, payer, chain: reads, lastLeaseAt: () => (idle ? 1 : clock.t), ticking: () => !idle, now: () => clock.t, log: () => {},
      capital: { locked, deposited: (id) => capital.locked(id), withdrawn: (id, amount) => (releases.push(amount), capital.withdrawn(id, amount)) },
    });
    return { api, reap: () => reap(), reapIdle: () => reap(true), locked: () => locked(HOST) };
  };
  return {
    host, chain, clock, releases, start, folder: join(channelDir, HOST),
    /** As when another deposit is signed. */
    capitalMoves: () => capital.deposited(HOST, DEPOSIT),
    tick: (d: ReturnType<typeof start>, index: number, act: Act = 'pay') => (host.acts.push(act), d.api.tick(LEASE, index).catch(() => undefined)),
    /** The host claims what it charged and gives the rest back. */
    refund: () => void chain.set(host.channel, [host.charged, host.charged]),
    down: (is: boolean) => void (down = is),
    /** The records of the hosts do not read. */
    unlisted: (is: boolean) => void (unlisted = is),
    meanwhile: (run: () => Promise<void>) => void (meanwhile = run),
  };
}
const LATER = 3_600_000;

test('the books follow the chain when a channel holds less than was deposited, once', async (t) => {
  const d = door(t);
  const s = d.start();
  await d.tick(s, 0);
  await d.tick(s, 1);
  d.clock.t += LATER;
  await s.reap();
  assert.deepEqual(d.releases, [], 'nothing came back yet');
  d.refund();
  await s.reap();
  assert.deepEqual(d.releases, [], 'one look is not enough');
  await s.reap();
  await s.reap();
  await s.reap();
  assert.deepEqual(d.releases, [DEPOSIT - 2n * PRICE]);
  assert.equal(s.locked(), 0n);
  const again = d.start();
  await again.reap();
  await again.reap();
  assert.equal(d.releases.length, 1, 'also after a start');
});

test('a host that claims everything it was signed for gives nothing back', async (t) => {
  const d = door(t);
  const s = d.start();
  await d.tick(s, 0);
  d.host.claim();
  d.clock.t += LATER;
  await s.reap();
  await s.reap();
  assert.deepEqual(d.releases, []);
});

test('a part that came back is released as that part', async (t) => {
  const d = door(t);
  const s = d.start();
  await d.tick(s, 0);
  d.chain.set(d.host.channel, [200_000n, 0n]);
  d.clock.t += LATER;
  for (let i = 0; i < 4; i++) await s.reap();
  assert.deepEqual(d.releases, [300_000n]);
});

test('while a signed deposit may still land nothing is released, and once it landed or lapsed the books are right', async (t) => {
  for (const landed of [true, false]) {
    const d = door(t);
    d.host.lands = false;
    const s = d.start();
    await d.tick(s, 0, 'fail');
    await s.reap();
    // The same for a door that was started again and does not remember the deposit.
    await d.start().reap();
    assert.deepEqual(d.releases, []);
    assert.equal(s.locked(), DEPOSIT);
    if (landed) d.chain.set(d.host.channel, [DEPOSIT, 0n]);
    d.clock.t += LATER;
    await s.reap();
    await s.reap();
    assert.deepEqual(d.releases, [], 'a lapse is released by itself');
    assert.equal(s.locked(), landed ? DEPOSIT : 0n);
  }
});

test('a deposit that the record shows before this reader of the chain does is not taken for money that came back', async (t) => {
  const d = door(t);
  d.host.lands = false;
  const s = d.start();
  await d.tick(s, 0);
  await s.reap();
  await s.reap();
  assert.deepEqual(d.releases, []);
});

test('a deposit that is signed while the chain is read: nothing is released on what was read before', async (t) => {
  const d = door(t);
  const s = d.start();
  await d.tick(s, 0);
  d.clock.t += LATER;
  d.refund();
  let once = true;
  d.meanwhile(async () => {
    if (!once) return;
    once = false;
    d.capitalMoves();
  });
  await s.reap();
  assert.deepEqual(d.releases, []);
});

test('a chain that cannot be read changes nothing', async (t) => {
  const d = door(t);
  const s = d.start();
  await d.tick(s, 0);
  d.refund();
  d.clock.t += LATER;
  d.down(true);
  await s.reap();
  assert.deepEqual(d.releases, []);
  d.down(false);
  await s.reap();
  // A round that cannot read is no second look.
  d.down(true);
  await s.reap();
  d.down(false);
  await s.reap();
  assert.deepEqual(d.releases, []);
  await s.reap();
  assert.deepEqual(d.releases, [DEPOSIT - PRICE]);
});

test('a reader of the chain that is behind for one round releases nothing', async (t) => {
  const d = door(t);
  const s = d.start();
  await d.tick(s, 0);
  d.clock.t += LATER;
  for (let i = 0; i < 2; i++) {
    d.chain.set(d.host.channel, [0n, 0n]);
    await s.reap();
    d.chain.set(d.host.channel, [DEPOSIT, 0n]);
    await s.reap();
  }
  assert.deepEqual(d.releases, []);
  assert.equal(s.locked(), DEPOSIT - PRICE);
});

test('two rounds that show different amounts: the smaller one is released', async (t) => {
  for (const [first, second] of [[0n, 200_000n], [200_000n, 0n]] as const) {
    const d = door(t);
    const s = d.start();
    await d.tick(s, 0);
    d.clock.t += LATER;
    d.chain.set(d.host.channel, [first, 0n]);
    await s.reap();
    d.chain.set(d.host.channel, [second, 0n]);
    await s.reap();
    assert.deepEqual(d.releases, [300_000n]);
  }
});

test('after a start it takes two rounds again', async (t) => {
  const d = door(t);
  const s = d.start();
  await d.tick(s, 0);
  d.clock.t += LATER;
  d.refund();
  await s.reap();
  const again = d.start();
  await again.reap();
  assert.deepEqual(d.releases, []);
  await again.reap();
  assert.deepEqual(d.releases, [DEPOSIT - PRICE]);
});

test('while a channel is known and was not read, nothing is released, for a host in use or not', async (t) => {
  const other = `0x${'7'.repeat(64)}`;
  for (const idle of [false, true]) {
    const d = door(t);
    const s = d.start();
    await d.tick(s, 0);
    d.clock.t += LATER;
    d.refund();
    // A record of a channel, and no config that names it.
    const record = join(d.folder, 'client', `${other}.json`);
    writeFileSync(record, JSON.stringify({ balance: '400000', chargedCumulativeAmount: '0' }));
    const reap = idle ? s.reapIdle : s.reap;
    for (let i = 0; i < 3; i++) await reap();
    assert.deepEqual(d.releases, [], `${idle}`);
    rmSync(record);
    await reap();
    await reap();
    assert.equal(d.releases.length, 1, `${idle}`);
  }
});

test('the same for a channel that only the tick book or the mark of a withdrawal names', async (t) => {
  const other = `0x${'7'.repeat(64)}`;
  const files = { 'ticks.json': { [other]: { charged: '5', leases: {} } }, 'withdrawing.json': [other] };
  for (const [name, holds] of Object.entries(files)) {
    const d = door(t);
    const s = d.start();
    await d.tick(s, 0);
    d.clock.t += LATER;
    d.refund();
    const file = join(d.folder, name);
    const was = name === 'ticks.json' ? `${file}.was` : undefined;
    if (was) renameSync(file, was);
    writeFileSync(file, JSON.stringify(holds));
    for (let i = 0; i < 3; i++) await s.reap();
    assert.deepEqual(d.releases, [], name);
    if (was) renameSync(was, file);
    else rmSync(file);
    await s.reap();
    await s.reap();
    assert.equal(d.releases.length, 1, name);
  }
});

test('a round that ends before it gets to a host is no look at it, and the count starts again', async (t) => {
  for (const how of ['the hosts', 'the channels'] as const) {
    const d = door(t);
    const s = d.start();
    await d.tick(s, 0);
    d.clock.t += LATER;
    d.refund();
    await s.reap();
    const bad = join(d.folder, 'config', `0x${'7'.repeat(64)}.json`);
    if (how === 'the hosts') d.unlisted(true);
    else writeFileSync(bad, '{');
    await assert.rejects(s.reap());
    d.unlisted(false);
    rmSync(bad, { force: true });
    await s.reap();
    assert.deepEqual(d.releases, [], how);
    await s.reap();
    assert.deepEqual(d.releases, [DEPOSIT - PRICE], how);
  }
});
