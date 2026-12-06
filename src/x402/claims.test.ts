import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryChannelStorage, type Channel } from '@x402/evm/batch-settlement/server';
import { hostX402Command, REFUND_IDLE_HOST_MS, REFUND_IDLE_MS, idleMsFor, selectClaimable, selectRefundable, startClaims, x402Command, type ClaimManager } from './claims.js';

const NOW = 1_000_000_000;
const addr = (c: string) => `0x${c.repeat(40)}` as `0x${string}`;

function channel(over: Partial<Channel> = {}): Channel {
  return {
    channelId: '0x' + 'c1'.repeat(32),
    channelConfig: { payer: addr('a'), payerAuthorizer: addr('b'), receiver: addr('2'), receiverAuthorizer: addr('d'), token: addr('e'), withdrawDelay: 3600, salt: '0x' + '0'.repeat(64) },
    chargedCumulativeAmount: '15000',
    signedMaxClaimable: '15000',
    signature: '0xsig',
    balance: '100000',
    totalClaimed: '0',
    withdrawRequestedAt: 0,
    refundNonce: 0,
    lastRequestTimestamp: NOW - REFUND_IDLE_MS,
    ...over,
  };
}

test('selectRefundable keeps an idle channel with an unspent balance', () => {
  assert.deepEqual(selectRefundable([channel()], NOW).map((c) => c.channelId), [channel().channelId]);
});

test('selectRefundable drops a channel whose balance is all charged (nothing to give back)', () => {
  assert.deepEqual(selectRefundable([channel({ balance: '15000' })], NOW), []);
});

test('selectRefundable drops a channel with a live pending request', () => {
  const live = channel({ pendingRequest: { pendingId: 'p', signedMaxClaimable: '20000', expiresAt: NOW + 1 } });
  assert.deepEqual(selectRefundable([live], NOW), []);
  const lapsed = channel({ pendingRequest: { pendingId: 'p', signedMaxClaimable: '20000', expiresAt: NOW - 1 } });
  assert.equal(selectRefundable([lapsed], NOW).length, 1);
});

test('selectRefundable drops a channel that paid a tick within the idle window (a lease may still be running)', () => {
  assert.deepEqual(selectRefundable([channel({ lastRequestTimestamp: NOW - REFUND_IDLE_MS + 1 })], NOW), []);
});

const silent: ClaimManager = {
  claim: async () => { throw new Error('not expected'); },
  refund: async () => { throw new Error('not expected'); },
  settle: async () => { throw new Error('not expected'); },
  start: () => {},
};

test('x402Command status lists one line per channel: id, balance, charged, claimed', async () => {
  const storage = new InMemoryChannelStorage();
  await storage.updateChannel(channel().channelId, () => channel({ totalClaimed: '5000' }));
  const out: string[] = [];
  assert.equal(await x402Command(['status'], silent, storage, () => NOW, (m) => out.push(m)), 0);
  assert.deepEqual(out, [`${channel().channelId} balance 100000 charged 15000 claimed 5000 idle 600 s`]);
});

test('x402Command status with no channels says so', async () => {
  const out: string[] = [];
  assert.equal(await x402Command(['status'], silent, new InMemoryChannelStorage(), () => NOW, (m) => out.push(m)), 0);
  assert.deepEqual(out, ['no channels']);
});

test('x402Command claim claims every channel now, prints each claim, then settles; a settle that fails (the claim not yet mined) still leaves the claim printed and exits 1', async () => {
  const calls: unknown[] = [];
  const m: ClaimManager = {
    ...silent,
    claim: async (opts) => { calls.push(opts); return [{ vouchers: 2, transaction: '0xclaim' }]; },
    settle: async () => ({ transaction: '0xsettle' }),
  };
  const out: string[] = [];
  assert.equal(await x402Command(['claim'], m, new InMemoryChannelStorage(), () => NOW, (msg) => out.push(msg)), 0);
  assert.deepEqual(calls, [{ idleSecs: 0 }]);
  assert.deepEqual(out, ['claimed 2 vouchers tx 0xclaim', 'settled tx 0xsettle']);
  const late: ClaimManager = { ...m, settle: async () => { throw new Error('Settle failed: invalid_batch_settlement_evm_nothing_to_settle'); } };
  const out2: string[] = [];
  assert.equal(await x402Command(['claim'], late, new InMemoryChannelStorage(), () => NOW, (msg) => out2.push(msg)), 1);
  assert.deepEqual(out2, ['claimed 2 vouchers tx 0xclaim', 'settle: Settle failed: invalid_batch_settlement_evm_nothing_to_settle (the claim may not be mined yet: run x402 settle in a minute)']);
  const nothing: ClaimManager = { ...m, claim: async () => [] };
  const out3: string[] = [];
  assert.equal(await x402Command(['claim'], nothing, new InMemoryChannelStorage(), () => NOW, (msg) => out3.push(msg)), 0);
  assert.deepEqual(out3, ['nothing to claim']);
});

test('x402Command refund refunds only the refundable channels and prints each', async () => {
  const storage = new InMemoryChannelStorage();
  await storage.updateChannel(channel().channelId, () => channel());
  await storage.updateChannel('0x' + 'c2'.repeat(32), () => channel({ channelId: '0x' + 'c2'.repeat(32), balance: '15000' }));
  const ids: string[][] = [];
  const m: ClaimManager = { claimAndSettle: silent.claimAndSettle, refund: async (x) => { ids.push(x); return x.map((channel) => ({ channel, transaction: '0xrefund' })); } };
  const out: string[] = [];
  assert.equal(await x402Command(['refund'], m, storage, () => NOW, (msg) => out.push(msg)), 0);
  assert.deepEqual(ids, [[channel().channelId]]);
  assert.deepEqual(out, [`refunded ${channel().channelId} tx 0xrefund`]);
});

test('x402Command: anything else prints the usage and returns 2', async () => {
  const out: string[] = [];
  assert.equal(await x402Command(['bogus'], silent, new InMemoryChannelStorage(), () => NOW, (m) => out.push(m)), 2);
  assert.match(out[0]!, /usage: charter-door x402 status \| claim \| settle \| refund/);
});

test('selectClaimable: a channel with vouchers past what is claimed is claimed once idle, or at once when its payer asked to withdraw', () => {
  const idle = channel();
  const busy = channel({ lastRequestTimestamp: NOW - 1000 });
  const withdrawing = channel({ lastRequestTimestamp: NOW - 1000, withdrawRequestedAt: NOW - 5000 });
  const nothing = channel({ totalClaimed: '15000', withdrawRequestedAt: NOW - 5000 });
  assert.deepEqual(selectClaimable([idle, busy, withdrawing, nothing], NOW), [idle, withdrawing]);
});

test('selectClaimable: a channel quiet past the withdraw delay minus two claim rounds is claimed even when the idle window is longer (an hourly lease)', () => {
  // withdrawDelay 3600 s, claim rounds every 600 s: at 2400 s quiet the claim must go out this round,
  // before the payer could finalize a withdraw the door never synced. The margin is two rounds, not
  // one: selected at 2400 s, the claim is submitted by the next round (3000 s) at the latest — a full
  // round before finalize opens at 3600 s. The hourly idle window is 7200 s.
  const hourlyIdleMs = idleMsFor([3600]);
  const atDeadline = channel({ lastRequestTimestamp: NOW - 2_400_000 });
  const beforeDeadline = channel({ lastRequestTimestamp: NOW - 2_399_999 });
  // 2999.999 s quiet was outside the old one-round margin (3000 s) and is inside the two-round one.
  const insideWiderMargin = channel({ lastRequestTimestamp: NOW - 2_999_999 });
  assert.deepEqual(selectClaimable([atDeadline], NOW, hourlyIdleMs), [atDeadline]);
  assert.deepEqual(selectClaimable([beforeDeadline], NOW, hourlyIdleMs), []);
  assert.deepEqual(selectClaimable([insideWiderMargin], NOW, hourlyIdleMs), [insideWiderMargin]);
});

test('x402Command settle moves claimed funds to payTo and prints the transaction', async () => {
  let settles = 0;
  const m: ClaimManager = { ...silent, settle: async () => { settles++; return { transaction: '0xsettle' }; } };
  const out: string[] = [];
  assert.equal(await x402Command(['settle'], m, new InMemoryChannelStorage(), () => NOW, (msg) => out.push(msg)), 0);
  assert.equal(settles, 1);
  assert.deepEqual(out, ['settled tx 0xsettle']);
});

test('startClaims: a refund claims as it goes, so a settle follows every refund round; a settle failure is logged, not thrown', async () => {
  let config: Parameters<ClaimManager['start']>[0] | undefined;
  let settles = 0;
  const m: ClaimManager = { ...silent, start: (c) => { config = c; }, settle: async () => { settles++; if (settles === 2) throw new Error('nothing to settle'); return { transaction: '0xs' }; } };
  const timers: Array<() => void> = [];
  const log: string[] = [];
  startClaims(m, { log: (msg) => log.push(msg), idleMs: () => REFUND_IDLE_MS, schedule: (fn) => { timers.push(fn); return 0; } });
  assert.ok(config);
  config.onRefund!({ channel: '0xc1', transaction: '0xr1' });
  config.onRefund!({ channel: '0xc2', transaction: '0xr2' });
  assert.equal(timers.length, 1, 'one settle per refund round, not per channel');
  timers[0]!();
  await new Promise((r) => setImmediate(r));
  assert.equal(settles, 1);
  assert.ok(log.some((l) => l === 'x402 settled tx 0xs'), log.join('|'));
  config.onRefund!({ channel: '0xc3', transaction: '0xr3' });
  timers[1]!();
  await new Promise((r) => setImmediate(r));
  assert.equal(settles, 2);
  assert.ok(log.some((l) => l.startsWith('x402 settle after refund: nothing to settle')), log.join('|'));
});

test('idleMsFor: 10 minutes with no leases or 30 s leases, twice the longest interval otherwise', () => {
  assert.equal(idleMsFor([]), REFUND_IDLE_MS);
  assert.equal(idleMsFor([30, 30]), REFUND_IDLE_MS);
  assert.equal(idleMsFor([30, 3600]), 7_200_000);
});

test('startClaims refunds and claims by the idle window it is given, read on each round', () => {
  let config: Parameters<ClaimManager['start']>[0] | undefined;
  const m: ClaimManager = { ...silent, start: (c) => { config = c; } };
  let idle = REFUND_IDLE_MS;
  startClaims(m, { log: () => undefined, idleMs: () => idle, schedule: () => 0 });
  assert.ok(config);
  // Idle 11 minutes, unspent balance and unclaimed vouchers: refundable and claimable at the default window.
  const quiet = channel({ lastRequestTimestamp: NOW - 11 * 60_000 });
  const ctx = { now: NOW } as Parameters<NonNullable<typeof config.selectRefundChannels>>[1];
  assert.deepEqual(config.selectRefundChannels!([quiet], ctx), [quiet]);
  assert.deepEqual(config.selectClaimChannels!([quiet], ctx), [quiet]);
  // The first hourly lease opens: the window becomes two hours and the same channel is left alone.
  idle = idleMsFor([3600]);
  assert.deepEqual(config.selectRefundChannels!([quiet], ctx), []);
  assert.deepEqual(config.selectClaimChannels!([quiet], ctx), []);
});

test('x402Command refund uses the idle window it is given', async () => {
  const storage = new InMemoryChannelStorage();
  const quiet = channel({ lastRequestTimestamp: NOW - 11 * 60_000 });
  await storage.updateChannel(quiet.channelId, () => quiet);
  const refunded: string[][] = [];
  const m: ClaimManager = { ...silent, refund: async (x) => { refunded.push(x); return x.map((channel) => ({ channel, transaction: '0xr' })); } };
  const out: string[] = [];
  assert.equal(await x402Command(['refund'], m, storage, () => NOW, (msg) => out.push(msg), () => idleMsFor([3600])), 0);
  assert.deepEqual(refunded, []);
  assert.deepEqual(out, ['nothing to refund']);
  assert.equal(await x402Command(['refund'], m, storage, () => NOW, () => undefined), 0);
  assert.deepEqual(refunded, [[quiet.channelId]]);
});

test('selectRefundable keeps a channel idle under REFUND_IDLE_HOST_MS', () => {
  const day = 86_400_000;
  const sixDays = channel({ lastRequestTimestamp: NOW - 6 * day });
  const eightDays = channel({ lastRequestTimestamp: NOW - 8 * day });
  assert.equal(REFUND_IDLE_HOST_MS, 7 * day);
  assert.deepEqual(selectRefundable([sixDays, eightDays], NOW, REFUND_IDLE_HOST_MS), [eightDays]);
});

test('I1: startClaims with a refund window claims by the short window and refunds only after the long one', () => {
  let config: Parameters<ClaimManager['start']>[0] | undefined;
  const m: ClaimManager = { ...silent, start: (c) => { config = c; } };
  // A host: claims by its own interval, refunds the door's deposit after a quiet week.
  startClaims(m, { log: () => undefined, idleMs: () => idleMsFor([30]), refundIdleMs: () => REFUND_IDLE_HOST_MS, schedule: () => 0 });
  assert.ok(config);
  const quiet = channel({ lastRequestTimestamp: NOW - 11 * 60_000 });
  const ctx = { now: NOW } as Parameters<NonNullable<typeof config.selectRefundChannels>>[1];
  assert.deepEqual(config.selectClaimChannels!([quiet], ctx), [quiet], 'claimed after 10 quiet minutes');
  assert.deepEqual(config.selectRefundChannels!([quiet], ctx), [], 'the deposit is not refunded for a week');
  const week = channel({ lastRequestTimestamp: NOW - REFUND_IDLE_HOST_MS });
  assert.deepEqual(config.selectRefundChannels!([week], ctx), [week]);
});

test('I1: charter-host x402 status | claim; anything else prints its usage', async () => {
  const storage = new InMemoryChannelStorage();
  await storage.updateChannel(channel().channelId, () => channel());
  const out: string[] = [];
  assert.equal(await hostX402Command(['status'], silent, storage, () => NOW, (msg) => out.push(msg)), 0);
  assert.deepEqual(out, [`${channel().channelId} balance 100000 charged 15000 claimed 0 idle 600 s`]);
  const claims: unknown[] = [];
  const m: ClaimManager = { ...silent, claim: async (o) => (claims.push(o), [{ vouchers: 3, transaction: '0xc' }]), settle: async () => ({ transaction: '0xs' }) };
  out.length = 0;
  assert.equal(await hostX402Command(['claim'], m, storage, () => NOW, (msg) => out.push(msg)), 0);
  assert.deepEqual(claims, [{ idleSecs: 0 }]);
  assert.deepEqual(out, ['claimed 3 vouchers tx 0xc', 'settled tx 0xs']);
  for (const bad of [['refund'], ['settle'], [], ['claim', 'x']]) {
    out.length = 0;
    assert.equal(await hostX402Command(bad, m, storage, () => NOW, (msg) => out.push(msg)), 2);
    assert.deepEqual(out, ['usage: charter-host x402 status | claim']);
  }
});
