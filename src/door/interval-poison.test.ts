// Regression for the intervalSeconds poison: a host offer with intervalSeconds = 10^9 used to pass
// offer validation (positive safe integer, no upper bound), pass the probe (the probe waits at most
// PROBE_MAX_WAIT_MS), and one free lease open wrote its snapshot into the door ledger forever (leases
// are never pruned). The claim timers compute their idle window as idleMsFor(every lease's
// intervalSeconds) — twice the longest — so one poisoned lease froze every batch claim and refund
// door-wide for ~63 years. Offers now refuse an interval past a day (MAX_INTERVAL_SECONDS), the door
// names that refusal, and idleMsFor caps at the same bound so a snapshot written before the bound
// existed cannot stretch the window past two days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Channel } from '@x402/evm/batch-settlement/server';
import { MAX_INTERVAL_SECONDS, offerFromJson, offerToJson } from '../offer.js';
import type { Offer } from '../types.js';
import { idleMsFor, selectClaimable, selectRefundable, REFUND_IDLE_MS } from '../x402/claims.js';
import { DoorLedger, snapshotOffer } from './ledger.js';
import { checkHostOffer } from './host-offers.js';
import { hostIdOf, normalizeHostUrl } from './hosts.js';
import { probeHost, PROBE_MAX_WAIT_MS, DEFAULT_PROBE_MAX_TICK } from './probe.js';
import type { HostApi, OpenResult, OutputPart, TickResult } from '../tenant/host-api.js';
import type { Lease, Micro } from '../types.js';

const POISON = 1_000_000_000;
const NOW = 1_000_000_000;
const DAY_MS = 86_400_000;
const CAPPED_IDLE_MS = 2 * MAX_INTERVAL_SECONDS * 1000;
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

test('idleMsFor: a 10^9-second interval is capped at twice a day, not ~63 years', () => {
  assert.equal(idleMsFor([3600, POISON]), CAPPED_IDLE_MS);
  assert.equal(idleMsFor([POISON]), CAPPED_IDLE_MS);
  assert.equal(idleMsFor([MAX_INTERVAL_SECONDS]), CAPPED_IDLE_MS, 'a day-long interval still gets its full window');
  assert.equal(idleMsFor([]), REFUND_IDLE_MS, 'control: no leases, the 10-minute floor');
  assert.equal(idleMsFor([30]), REFUND_IDLE_MS, 'control: short leases keep the floor');
  assert.equal(idleMsFor([3600]), 7_200_000, 'control: hourly leases keep twice the hour');
});

test('offer validation refuses intervalSeconds past a day: offerFromJson is null and checkHostOffer names the refusal', async () => {
  const url = 'https://host.example';
  const offer: Offer = {
    id: 'o-poison', hostId: hostIdOf(normalizeHostUrl(url)!), url, payTo: addr('3'), cpu: 1, memoryMiB: 1024,
    intervalSeconds: POISON, firstTickGraceSeconds: 90, tickPrice: 5000n, openPrice: 0n, statusPrice: 0n,
    images: ['charter-job-fetch'], hiddenHost: true, hiddenEgress: false, expiresAt: 9_999_999_999_000,
  };
  assert.equal(offerFromJson(offerToJson(offer)), null, 'offerFromJson refuses it (past MAX_INTERVAL_SECONDS)');

  const fetchStub = async () => new Response(offerToJson(offer), { status: 200, headers: { 'content-type': 'application/json' } });
  const checked = await checkHostOffer(normalizeHostUrl(url)!, fetchStub as typeof fetch);
  assert.deepEqual(checked, { refused: 'interval' }, 'checkHostOffer refuses it by name');

  // The boundary itself is a well-formed offer, but the door lists only an hourly tick.
  const atCap = { ...offer, intervalSeconds: MAX_INTERVAL_SECONDS };
  assert.equal(offerFromJson(offerToJson(atCap))!.intervalSeconds, MAX_INTERVAL_SECONDS);
  const fetchCap = async () => new Response(offerToJson(atCap), { status: 200, headers: { 'content-type': 'application/json' } });
  const checkedCap = await checkHostOffer(normalizeHostUrl(url)!, fetchCap as typeof fetch);
  assert.deepEqual(checkedCap, { refused: 'interval' }, 'a day-long interval parses but is not listed: a listed tick is one hour');
  const fetchHour = async () => new Response(offerToJson({ ...offer, intervalSeconds: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } });
  assert.ok(!('refused' in (await checkHostOffer(normalizeHostUrl(url)!, fetchHour as typeof fetch))), 'an hourly interval is accepted');
});

test('the probe alone would tolerate intervalSeconds 10^9 (its wait is capped): the offer refusal above is what keeps such a host unlisted', async () => {
  assert.equal(PROBE_MAX_WAIT_MS, 300_000);
  assert.equal(Math.min(POISON * 1000, PROBE_MAX_WAIT_MS), PROBE_MAX_WAIT_MS, 'the probe wait is capped, so a huge interval does not stall it');
  const nonce = 'ab'.repeat(16); // a probe nonce is 16 to 128 lowercase hex digits
  const digest = createHash('sha256').update(nonce).digest('hex');
  const api: HostApi = {
    open: async (): Promise<OpenResult> => ({ leaseId: 'a'.repeat(32), state: 'awaiting_first_tick' }),
    tick: async (_id, index): Promise<TickResult> => ({ paidIntervals: index + 1, paidThrough: Date.now() + 30_000, duplicate: false }),
    status: async (id): Promise<Lease> => ({
      id, offerId: 'o-poison', job: { image: 'charter-job-python', args: {} }, state: 'done', createdAt: 1_000,
      paidIntervals: 1, paidThrough: Date.now() + 30_000, outputParts: 1,
    }) as Lease,
    output: async () => Buffer.alloc(0),
    outputPart: async (_id, part): Promise<OutputPart> => ({ part, parts: 1, data: Buffer.from(digest).toString('base64') }),
    spent: (): Micro => 0n,
  };
  const offer: Offer = {
    id: 'o-poison', hostId: 'ab'.repeat(32), url: 'https://host.example', payTo: addr('3'), cpu: 1, memoryMiB: 1024,
    intervalSeconds: POISON, firstTickGraceSeconds: 90, tickPrice: 5000n, openPrice: 0n, statusPrice: 0n,
    images: ['charter-job-python'], hiddenHost: true, hiddenEgress: false, expiresAt: 9_999_999_999_000,
  };
  const result = await probeHost(api, offer, { nonce, probeMaxTick: DEFAULT_PROBE_MAX_TICK, now: () => Date.now(), sleep: async () => undefined });
  assert.deepEqual(result, { passed: true }, 'the probe itself still passes it; listing is stopped at the offer check');
});

test('a poisoned snapshot already in the ledger cannot stretch the window past two days, even after a reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  const file = join(dir, 'door-ledger.json');
  const ledger = new DoorLedger(file);
  const poisonOffer: Offer = {
    id: 'o-poison', hostId: 'ab'.repeat(32), url: 'https://host.example', payTo: addr('3'), cpu: 1, memoryMiB: 1024,
    intervalSeconds: POISON, firstTickGraceSeconds: 90, tickPrice: 5000n, openPrice: 0n, statusPrice: 0n,
    images: ['charter-job-fetch'], hiddenHost: true, hiddenEgress: false, expiresAt: 9_999_999_999_000,
  };
  // A snapshot written before the bound existed (or by any path that bypasses offer parsing).
  ledger.open({ leaseId: 'a'.repeat(32), offerId: `${poisonOffer.hostId}:${poisonOffer.id}`, createdAt: NOW, offer: snapshotOffer(poisonOffer) });
  assert.equal(idleMsFor(ledger.all().map((l) => l.offer.intervalSeconds)), CAPPED_IDLE_MS);
  ledger.open({ leaseId: 'b'.repeat(32), offerId: `${poisonOffer.hostId}:o-hourly`, createdAt: NOW, offer: snapshotOffer({ ...poisonOffer, id: 'o-hourly', intervalSeconds: 3600 }) });
  assert.equal(idleMsFor(ledger.all().map((l) => l.offer.intervalSeconds)), CAPPED_IDLE_MS);
  // Leases are never pruned: a fresh ledger over the same file (a door restart) is still capped.
  const reloaded = new DoorLedger(file);
  assert.equal(reloaded.all().length, 2);
  assert.equal(idleMsFor(reloaded.all().map((l) => l.offer.intervalSeconds)), CAPPED_IDLE_MS);
});

test('with the capped window, a channel idle past two days is claimed and refunded; the poison no longer freezes it', () => {
  const cappedIdleMs = idleMsFor([POISON]);
  const idleThreeDays = channel({ lastRequestTimestamp: NOW - 3 * DAY_MS });
  // Unclaimed vouchers (15000 charged, 0 claimed) and unspent balance (100000 - 15000): both due.
  assert.deepEqual(selectClaimable([idleThreeDays], NOW, cappedIdleMs).map((c) => c.channelId), [idleThreeDays.channelId], 'claimable under the capped window');
  assert.deepEqual(selectRefundable([idleThreeDays], NOW, cappedIdleMs).map((c) => c.channelId), [idleThreeDays.channelId], 'refundable under the capped window');
  // A channel idle for a day is still inside a day-long lease's window: its refund waits for the
  // window, as intended. Its claim does not wait: selectClaimable's withdraw-deadline clause
  // (quiet past withdrawDelay - two claim rounds) fires first, so a withdraw nobody synced cannot be
  // finalized ahead of the claim. Claiming early only moves what the signed voucher already covers.
  const idleADay = channel({ lastRequestTimestamp: NOW - DAY_MS });
  assert.deepEqual(selectClaimable([idleADay], NOW, cappedIdleMs).map((c) => c.channelId), [idleADay.channelId], 'claimable via the withdraw deadline, not the idle window');
  assert.deepEqual(selectRefundable([idleADay], NOW, cappedIdleMs), [], 'inside the two-day window: the refund waits');
  assert.deepEqual(selectClaimable([idleADay], NOW, REFUND_IDLE_MS).map((c) => c.channelId), [idleADay.channelId], 'control: claimable under the default window');
});
