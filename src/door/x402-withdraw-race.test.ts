// Regression for the batch-withdraw race: a renter who calls initiateWithdraw directly on chain after
// tick 0 used to keep getting ticks accepted and hosts paid, because the door's withdrawing() check
// read only its local channel record, and vouchers on a known channel were verified locally
// (signature only) until the cached on-chain state aged past its TTL. Nothing in the claim manager
// syncs channel state from chain: withdrawRequestedAt reaches local storage only through a
// facilitator verify response.
//
// The door now sets onchainStateTtlMs 0 (main.ts), so every voucher is facilitator-verified and the
// record syncs before the handler runs; the handlers re-read withdrawing() after the gate and refuse
// before the host is paid. And selectClaimable claims a channel once it has been quiet past the
// withdraw delay minus two claim rounds, so a withdraw nobody synced cannot be finalized ahead of the
// claim (for an hourly lease the idle window alone outlasts the delay).
//
// Modeled on x402.test.ts: the real door, the real @x402/express middleware and schemes, a stub
// facilitator standing in for the chain-facing verifier. "Renter initiated withdraw on chain" is modeled
// as: the facilitator's on-chain view now reports withdrawRequestedAt > 0 (or, after finalize, balance 0),
// while the door's local record is untouched until the door next asks the facilitator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionResult, toFunctionSelector, verifyTypedData } from 'viem';
import { computeChannelId } from '@x402/evm/batch-settlement/client';
import { BatchSettlementEvmScheme } from '@x402/evm/batch-settlement/facilitator';
import { BATCH_SETTLEMENT_ADDRESS, voucherTypes, type FacilitatorEvmSigner } from '@x402/evm';
import { listedRegistry, OFFER } from '../tenant/test-host.js';
import type { HostApi, OpenResult, OutputPart, TickResult } from '../tenant/host-api.js';
import type { Lease, Micro } from '../types.js';
import { DoorLedger } from './ledger.js';
import { doorApp, type DoorDeps } from './server.js';
import { buildSchemes, WITHDRAW_DELAY_SECONDS, type X402Config } from '../x402/seller.js';
import { CLAIM_INTERVAL_SECONDS, idleMsFor, selectClaimable, REFUND_IDLE_MS } from '../x402/claims.js';

const NETWORK = 'eip155:8453';
const PAY_TO = '0x' + '2'.repeat(40);
const CLAIM_KEY = ('0x' + 'ab'.repeat(32)) as `0x${string}`;
const OFFER_ID = `${OFFER.hostId}:${OFFER.id}`;
const URLS = ['https://example.com/a'];
const TX = '0x' + '1'.repeat(64);
/** The default onchain-state TTL for withdrawDelay 3600 in @x402/evm: min(300s, max(30s, 3600s/3)) = 300s. */
const TTL_MS = 300_000;
const WITHDRAW_AT = 1_700_000_000;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64');
const unb64 = <T>(s: string): T => JSON.parse(Buffer.from(s, 'base64').toString()) as T;
const pad = (s: string, n: number) => '0x' + s.replace(/^0x/i, '').toLowerCase().padStart(n, '0');

interface Accepts {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}
interface Required {
  x402Version: number;
  error?: string;
  resource: unknown;
  accepts: Accepts[];
}

type VerifyAnswer = { isValid: boolean; invalidReason?: string; payer?: string; extra?: Record<string, unknown> };
type SettleAnswer = { success: boolean; errorReason?: string; transaction: string; network: string; payer?: string };

interface Facilitator {
  url: string;
  calls: Array<{ path: string; body: { x402Version: number; paymentPayload: Record<string, unknown>; paymentRequirements: Accepts } }>;
  verify: (body: Facilitator['calls'][number]['body']) => VerifyAnswer | Promise<VerifyAnswer>;
  settle: (body: Facilitator['calls'][number]['body']) => SettleAnswer;
  close: () => void;
}

async function facilitator(): Promise<Facilitator> {
  const kinds: object[] = [
    { x402Version: 2, scheme: 'exact', network: NETWORK },
    { x402Version: 2, scheme: 'batch-settlement', network: NETWORK, extra: { experimental: true } },
  ];
  const f: Facilitator = {
    url: '',
    calls: [],
    verify: (b) => ({ isValid: true, payer: payerOf(b.paymentPayload) }),
    settle: (b) => ({ success: true, transaction: TX, network: NETWORK, payer: payerOf(b.paymentPayload) }),
    close: () => undefined,
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '';
      if (req.method === 'GET' && path.startsWith('/supported')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify({ kinds, extensions: [], signers: {} }));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Facilitator['calls'][number]['body'];
      f.calls.push({ path, body });
      void (async () => {
        const answer = path.startsWith('/verify') ? await f.verify(body) : path.startsWith('/settle') ? f.settle(body) : undefined;
        if (answer === undefined) {
          res.writeHead(404, { 'content-type': 'application/json' });
          return void res.end('{}');
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer));
      })();
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = () => void server.close();
  return f;
}

function payerOf(payload: Record<string, unknown>): string {
  const p = payload.payload as { authorization?: { from?: string }; channelConfig?: { payer?: string } };
  return (p.authorization?.from ?? p.channelConfig?.payer ?? '').toLowerCase();
}

function config(fac: Facilitator): X402Config {
  // onchainStateTtlMs 0 is what door/main.ts sets: every voucher is facilitator-verified.
  return { payTo: PAY_TO, network: NETWORK, facilitatorUrl: fac.url, claimKey: CLAIM_KEY, channelDir: join(mkdtempSync(join(tmpdir(), 'x402-')), 'channels'), onchainStateTtlMs: 0 };
}

function fakeHost() {
  const calls: string[] = [];
  let opens = 0;
  const api: HostApi = {
    open: async (): Promise<OpenResult> => (calls.push('open'), { leaseId: (++opens).toString(16).padStart(32, 'a'), state: 'awaiting_first_tick' }),
    tick: async (_id, index): Promise<TickResult> => (calls.push(`tick:${index}`), { paidIntervals: index + 1, paidThrough: Date.now() + 30_000, duplicate: false }),
    status: async (id, opts): Promise<Lease> => (calls.push(opts?.priority === 'high' ? 'status:tick' : 'status'), {
      id, offerId: OFFER.id, job: { image: 'charter-job-fetch', args: { URLS: URLS.join(',') } }, state: 'running', createdAt: 1_000, paidIntervals: 1, paidThrough: Date.now() + 30_000,
    }),
    output: async () => Buffer.alloc(0),
    outputPart: async (_id, part): Promise<OutputPart> => ({ part, parts: 1, data: '' }),
    spent: (): Micro => 0n,
  };
  return { api, calls };
}

async function realDoor(fac: Facilitator, over: Partial<DoorDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'door-'));
  const cfg = config(fac);
  const host = fakeHost();
  const ledger = new DoorLedger(join(dir, 'ledger.json'));
  const app = doorApp({
    offers: async () => [OFFER],
    api: () => host.api,
    registry: listedRegistry(dir),
    ledger,
    x402: cfg,
    webDir: join(dir, 'no-web'),
    dataDir: dir,
    ...over,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return {
    cfg, host, ledger, post,
    close: () => void server.close(),
    open: async (): Promise<string> => {
      const r = await post('/v1/leases', { offerId: OFFER_ID, urls: URLS });
      assert.equal(r.status, 200);
      return ((await r.json()) as { leaseId: string }).leaseId;
    },
    challenge: async (leaseId: string): Promise<Required> => {
      const r = await post(`/v1/leases/${leaseId}/ticks`, { index: 0 });
      assert.equal(r.status, 402);
      return unb64<Required>(r.headers.get('payment-required')!);
    },
  };
}

const renter = privateKeyToAccount(('0x' + 'cd'.repeat(32)) as `0x${string}`);

function channelOf(required: Required) {
  const batch = required.accepts.find((a) => a.scheme === 'batch-settlement')!;
  const channelConfig = {
    payer: renter.address, payerAuthorizer: renter.address, receiver: batch.payTo, receiverAuthorizer: batch.extra!.receiverAuthorizer as string,
    token: batch.asset, withdrawDelay: batch.extra!.withdrawDelay as number, salt: pad('0x5', 64),
  };
  return { accepted: batch, channelConfig, channelId: computeChannelId(channelConfig as never, NETWORK) as string };
}

async function voucher(required: Required, maxClaimable: bigint): Promise<string> {
  const { accepted, channelConfig, channelId } = channelOf(required);
  const signature = await renter.signTypedData({
    domain: { name: 'x402 Batch Settlement', version: '1', chainId: 8453, verifyingContract: BATCH_SETTLEMENT_ADDRESS },
    types: voucherTypes,
    primaryType: 'Voucher',
    message: { channelId: channelId as `0x${string}`, maxClaimableAmount: maxClaimable },
  });
  return b64({
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload: { type: 'voucher', channelConfig, voucher: { channelId, maxClaimableAmount: maxClaimable.toString(), signature } },
  });
}

const CHANNEL_STATE = { balance: '100000', totalClaimed: '0', withdrawRequestedAt: 0, refundNonce: '0' };

test('race: after tick 0, an on-chain withdraw the door has not synced stops tick 1 — the facilitator syncs it at verify, the handler refuses 409, the host is not paid, and the channel is claimable at once', async () => {
  const fac = await facilitator();
  const cfg = config(fac);
  const schemes = buildSchemes(cfg);
  const d = await realDoor(fac, { x402: cfg, schemes });
  try {
    const id = await d.open();
    const required = await d.challenge(id);
    const { channelId } = channelOf(required);
    // Tick 0: the facilitator syncs on-chain state; no withdraw requested yet.
    fac.verify = (b) => ({ isValid: true, payer: payerOf(b.paymentPayload), extra: { channelId, ...CHANNEL_STATE } });
    const first = await d.post(`/v1/leases/${id}/ticks`, { index: 0 }, { 'payment-signature': await voucher(required, 5000n) });
    assert.equal(first.status, 200, await first.text());
    assert.deepEqual(fac.calls.map((c) => c.path), ['/verify']);
    const rec0 = await schemes.batch.getStorage().get(channelId);
    assert.equal(rec0?.withdrawRequestedAt, 0);
    assert.equal(d.ledger.get(id)!.ticksPaidToHost, 1);

    // The renter now calls initiateWithdraw(full balance) directly on chain. On chain the channel is
    // withdrawing; the door's local record is untouched, and nothing syncs it (the claim manager reads
    // storage only). With onchainStateTtlMs 0 the next voucher cannot be verified locally: the
    // facilitator is asked, its answer carries withdrawRequestedAt into the record, and the handler's
    // post-gate recheck refuses the tick before the host is paid.
    fac.verify = (b) => ({ isValid: true, payer: payerOf(b.paymentPayload), extra: { channelId, ...CHANNEL_STATE, withdrawRequestedAt: WITHDRAW_AT } });
    const second = await d.post(`/v1/leases/${id}/ticks`, { index: 1 }, { 'payment-signature': await voucher(required, 10_000n) });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'channel_withdrawing' });
    assert.equal(fac.calls.length, 2, 'tick 1 was facilitator-verified: the on-chain withdraw synced at verify');
    assert.equal(d.host.calls.filter((c) => c.startsWith('tick')).length, 1, 'the host was not paid for tick 1 on a withdrawing channel');
    assert.equal(d.ledger.get(id)!.ticksPaidToHost, 1);
    assert.equal(d.ledger.get(id)!.ticksPaidByRenter, 1);
    const rec1 = await schemes.batch.getStorage().get(channelId);
    assert.equal(rec1?.withdrawRequestedAt, WITHDRAW_AT, 'the record learned the withdraw request at verify');

    // A claim round right now selects the channel: withdrawing channels are claimed at once.
    const claimable = selectClaimable(await schemes.batch.getStorage().list(), Date.now(), REFUND_IDLE_MS);
    assert.deepEqual(claimable.map((c) => c.channelId), [channelId], 'the claim fires on the next round, well inside the withdraw delay');
  } finally {
    d.close();
    fac.close();
  }
});

test('bound: a stale record re-syncs withdrawRequestedAt at verify — that tick is refused before the host is paid (the guard alone ran pre-sync), the next is 409 at the guard, and the channel is claimable', async () => {
  const fac = await facilitator();
  const cfg = config(fac);
  const schemes = buildSchemes(cfg);
  const d = await realDoor(fac, { x402: cfg, schemes });
  try {
    const id = await d.open();
    const required = await d.challenge(id);
    const { channelId } = channelOf(required);
    fac.verify = (b) => ({ isValid: true, payer: payerOf(b.paymentPayload), extra: { channelId, ...CHANNEL_STATE } });
    const first = await d.post(`/v1/leases/${id}/ticks`, { index: 0 }, { 'payment-signature': await voucher(required, 5000n) });
    assert.equal(first.status, 200, await first.text());

    // Renter initiated withdraw on chain; time passes beyond the onchain-state TTL (300 s for delay 3600).
    // Age the cached sync stamp to model that passage; the facilitator's on-chain view now reports the request.
    await schemes.batch.getStorage().updateChannel(channelId, (c) => (c ? { ...c, onchainSyncedAt: Date.now() - TTL_MS - 100_000 } : c));
    fac.verify = (b) => ({ isValid: true, payer: payerOf(b.paymentPayload), extra: { channelId, ...CHANNEL_STATE, withdrawRequestedAt: WITHDRAW_AT } });

    // Tick 1: the door's withdrawing() guard reads storage before the gate syncs it, but the handler
    // re-reads after the gate, so the sync-carrying tick is refused before the host is paid.
    const second = await d.post(`/v1/leases/${id}/ticks`, { index: 1 }, { 'payment-signature': await voucher(required, 10_000n) });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'channel_withdrawing' });
    assert.equal(fac.calls.length, 2, 'the stale record forced a facilitator verify');
    assert.equal(d.host.calls.filter((c) => c.startsWith('tick')).length, 1, 'the sync-carrying tick did not pay the host');
    const rec = await schemes.batch.getStorage().get(channelId);
    assert.equal(rec?.withdrawRequestedAt, WITHDRAW_AT, 'the record now knows');

    // The next tick (the refused one did not advance the index) is refused before the gate, and the channel is claimable at once.
    const third = await d.post(`/v1/leases/${id}/ticks`, { index: 1 }, { 'payment-signature': await voucher(required, 10_000n) });
    assert.equal(third.status, 409);
    assert.deepEqual(await third.json(), { error: 'channel_withdrawing' });
    assert.equal(fac.calls.length, 2, 'refused at the guard: no facilitator call');
    assert.equal(d.host.calls.filter((c) => c.startsWith('tick')).length, 1);
    const claimable = selectClaimable(await schemes.batch.getStorage().list(), Date.now(), REFUND_IDLE_MS);
    assert.deepEqual(claimable.map((c) => c.channelId), [channelId], 'once synced, the claim fires on the next round, well inside the withdraw delay');
  } finally {
    d.close();
    fac.close();
  }
});

test('finalize race: if the renter finalizes before any post-withdraw sync, the door never learns withdrawRequestedAt — but the claim no longer waits for the idle window: it is due two claim rounds before the withdraw delay runs out', async () => {
  const fac = await facilitator();
  const cfg = config(fac);
  const schemes = buildSchemes(cfg);
  const d = await realDoor(fac, { x402: cfg, schemes });
  try {
    const id = await d.open();
    const required = await d.challenge(id);
    const { channelId } = channelOf(required);
    fac.verify = (b) => ({ isValid: true, payer: payerOf(b.paymentPayload), extra: { channelId, ...CHANNEL_STATE } });
    const first = await d.post(`/v1/leases/${id}/ticks`, { index: 0 }, { 'payment-signature': await voucher(required, 5000n) });
    assert.equal(first.status, 200, await first.text());
    const rec0 = await schemes.batch.getStorage().get(channelId);
    const lastTick = rec0!.lastRequestTimestamp;

    // The renter initiated withdraw and, the delay having run out with no tick in between to sync it,
    // finalized: on chain the channel balance is now 0. The real facilitator refuses the next voucher
    // with ErrChannelNotFound (state.balance === 0), and a refused verify writes nothing locally.
    await schemes.batch.getStorage().updateChannel(channelId, (c) => (c ? { ...c, onchainSyncedAt: Date.now() - TTL_MS - 100_000 } : c));
    fac.verify = (b) => ({ isValid: false, invalidReason: 'invalid_batch_settlement_evm_channel_not_found', payer: payerOf(b.paymentPayload) });
    const second = await d.post(`/v1/leases/${id}/ticks`, { index: 1 }, { 'payment-signature': await voucher(required, 10_000n) });
    assert.equal(second.status, 402);
    assert.equal(d.host.calls.filter((c) => c.startsWith('tick')).length, 1, 'no host payment for the refused tick');
    const rec1 = await schemes.batch.getStorage().get(channelId);
    assert.equal(rec1?.withdrawRequestedAt, 0, 'a refused verify never teaches the door about the withdraw');

    // The idle window alone would still be too late: for an hourly lease it is twice the interval —
    // longer than the withdraw delay. But selectClaimable also claims a channel quiet past the withdraw
    // delay minus two claim rounds (3600 s - 1200 s), so at the moment finalize becomes possible
    // (lastTick + 3600 s) the claim has already been selected, synced or not. Two rounds, not one:
    // selected at 2400 s quiet, the claim goes out by the next round (3000 s) — a full round of slack
    // before finalize opens, not seconds.
    const hourlyIdleMs = idleMsFor([3600]);
    assert.equal(hourlyIdleMs, 7_200_000);
    assert.ok(hourlyIdleMs > WITHDRAW_DELAY_SECONDS * 1000, 'idle window exceeds the withdraw delay for hourly leases');
    const atDeadline = selectClaimable([rec1!], lastTick + (WITHDRAW_DELAY_SECONDS - 2 * CLAIM_INTERVAL_SECONDS) * 1000, hourlyIdleMs);
    assert.equal(atDeadline.length, 1, 'claimable two rounds before the delay runs out');
    const atFinalize = selectClaimable([rec1!], lastTick + WITHDRAW_DELAY_SECONDS * 1000, hourlyIdleMs);
    assert.equal(atFinalize.length, 1, 'still claimable when the renter may finalize — the claim went out first');
    const beforeDeadline = selectClaimable([rec1!], lastTick + (WITHDRAW_DELAY_SECONDS - 2 * CLAIM_INTERVAL_SECONDS - 1) * 1000, hourlyIdleMs);
    assert.deepEqual(beforeDeadline, [], 'not claimed early: the deadline, not the idle window, is what fires');
  } finally {
    d.close();
    fac.close();
  }
});

// ---------------------------------------------------------------------------
// The real facilitator's verify, not the stub above.
//
// The tests above model the facilitator's answer. These two run @x402/evm's own
// BatchSettlementEvmScheme.verify — config validation, voucher signature recovery, the
// readChannelState multicall, the balance/claimed checks, and the response shaping that puts
// withdrawRequestedAt into `extra` are all the shipped facilitator code (2.28.0).
//
// What is modeled, honestly: the chain itself. This environment has no local EVM (no anvil/forge),
// the npm package ships no BatchSettlement bytecode, and there is no funded Base channel to read —
// so the one eth_call the facilitator makes (Multicall3 tryAggregate over channels /
// pendingWithdrawals / refundNonce) is answered at the signer boundary with the ABI-encoded return
// data the contract produces for the stated channel state. Everything above that boundary —
// including the multicall decoding with the real ABI — is the real facilitator. A live-chain run
// (deploy, deposit, initiateWithdraw, verify) was not done and is not claimed.
// ---------------------------------------------------------------------------

/** The three view functions readChannelState reads, copied from @x402/evm's batchSettlementABI. */
const CHANNELS_ABI = [{ type: 'function', name: 'channels', inputs: [{ name: 'channelId', type: 'bytes32' }], outputs: [{ name: 'balance', type: 'uint128' }, { name: 'totalClaimed', type: 'uint128' }], stateMutability: 'view' }] as const;
const PENDING_WITHDRAWALS_ABI = [{ type: 'function', name: 'pendingWithdrawals', inputs: [{ name: 'channelId', type: 'bytes32' }], outputs: [{ name: 'amount', type: 'uint128' }, { name: 'initiatedAt', type: 'uint40' }], stateMutability: 'view' }] as const;
const REFUND_NONCE_ABI = [{ type: 'function', name: 'refundNonce', inputs: [{ name: 'channelId', type: 'bytes32' }], outputs: [{ name: '', type: 'uint256' }], stateMutability: 'view' }] as const;

interface ChainChannelState {
  balance: bigint;
  totalClaimed: bigint;
  withdrawAmount: bigint;
  withdrawInitiatedAt: bigint;
  refundNonce: bigint;
}

/**
 * A FacilitatorEvmSigner whose only chain access is the read the facilitator's verify makes: the
 * Multicall3 tryAggregate eth_call. It dispatches each inner call by selector and returns the
 * ABI-encoded result the BatchSettlement contract returns for `state()`; any other call throws, so
 * the test fails if verify ever reads or writes anything else. Signature checks never reach the
 * signer here (an EOA payerAuthorizer is recovered locally by the facilitator).
 */
function chainBoundarySigner(state: () => ChainChannelState): FacilitatorEvmSigner {
  const bySelector = new Map<string, () => `0x${string}`>([
    [toFunctionSelector(CHANNELS_ABI[0]), () => encodeFunctionResult({ abi: CHANNELS_ABI, functionName: 'channels', result: [state().balance, state().totalClaimed] })],
    [toFunctionSelector(PENDING_WITHDRAWALS_ABI[0]), () => encodeFunctionResult({ abi: PENDING_WITHDRAWALS_ABI, functionName: 'pendingWithdrawals', result: [state().withdrawAmount, state().withdrawInitiatedAt] })],
    [toFunctionSelector(REFUND_NONCE_ABI[0]), () => encodeFunctionResult({ abi: REFUND_NONCE_ABI, functionName: 'refundNonce', result: state().refundNonce })],
  ]);
  const refuse = (what: string) => async (): Promise<never> => { throw new Error(`chain boundary: facilitator verify must not ${what}`); };
  return {
    getAddresses: () => ['0x' + 'f'.repeat(40) as `0x${string}`],
    readContract: async ({ functionName, args }) => {
      if (functionName !== 'tryAggregate') throw new Error(`chain boundary: unexpected read ${functionName}`);
      const calls = (args as [boolean, Array<{ target: string; callData: `0x${string}` }>])[1];
      return calls.map((c) => {
        const produce = bySelector.get(c.callData.slice(0, 10));
        if (!produce) throw new Error(`chain boundary: unexpected inner call ${c.callData.slice(0, 10)}`);
        return { success: true, returnData: produce() };
      });
    },
    verifyTypedData: async (a) => verifyTypedData(a as never),
    writeContract: refuse('write'),
    sendTransaction: refuse('send a transaction'),
    waitForTransactionReceipt: refuse('wait for a receipt'),
    getCode: async () => undefined,
  };
}

test('real facilitator: BatchSettlementEvmScheme.verify returns withdrawRequestedAt read from chain state (and 0 when no withdraw was initiated)', async () => {
  const fac = await facilitator();
  const d = await realDoor(fac);
  try {
    const id = await d.open();
    const required = await d.challenge(id);
    const { accepted } = channelOf(required);
    const payload = unb64<Record<string, unknown>>(await voucher(required, 5000n));

    // On chain: the channel holds 100000, nothing claimed, and the payer initiated a withdraw of the
    // full balance at WITHDRAW_AT. The facilitator reads that state itself (multicall + decode) and
    // its answer must carry withdrawRequestedAt — this is the field the door's record syncs from.
    const scheme = new BatchSettlementEvmScheme(chainBoundarySigner(() => ({
      balance: 100_000n, totalClaimed: 0n, withdrawAmount: 100_000n, withdrawInitiatedAt: BigInt(WITHDRAW_AT), refundNonce: 0n,
    })));
    const answer = await scheme.verify(payload as never, accepted as never);
    assert.equal(answer.isValid, true, JSON.stringify(answer));
    assert.equal(answer.extra?.withdrawRequestedAt, WITHDRAW_AT, 'the real facilitator verify carries the on-chain withdraw request');
    assert.equal(answer.extra?.balance, '100000');
    assert.equal(answer.extra?.totalClaimed, '0');
    assert.equal(answer.extra?.refundNonce, '0');

    // Same channel, no withdraw initiated: the field comes back 0, so the door does not refuse.
    const quiet = new BatchSettlementEvmScheme(chainBoundarySigner(() => ({
      balance: 100_000n, totalClaimed: 0n, withdrawAmount: 0n, withdrawInitiatedAt: 0n, refundNonce: 0n,
    })));
    const quietAnswer = await quiet.verify(payload as never, accepted as never);
    assert.equal(quietAnswer.isValid, true, JSON.stringify(quietAnswer));
    assert.equal(quietAnswer.extra?.withdrawRequestedAt, 0);
  } finally {
    d.close();
    fac.close();
  }
});

test('real facilitator: the door learns withdrawRequestedAt from BatchSettlementEvmScheme.verify over HTTP — tick 1 is refused 409 and the host is not paid', async () => {
  const fac = await facilitator();
  const cfg = config(fac);
  const schemes = buildSchemes(cfg);
  const d = await realDoor(fac, { x402: cfg, schemes });
  try {
    const id = await d.open();
    const required = await d.challenge(id);
    const { channelId } = channelOf(required);

    // The HTTP facilitator is the real scheme; only its chain read is modeled (see chainBoundarySigner).
    let chain: ChainChannelState = { balance: 100_000n, totalClaimed: 0n, withdrawAmount: 0n, withdrawInitiatedAt: 0n, refundNonce: 0n };
    const scheme = new BatchSettlementEvmScheme(chainBoundarySigner(() => chain));
    fac.verify = (b) => scheme.verify(b.paymentPayload as never, b.paymentRequirements as never) as unknown as Promise<VerifyAnswer>;

    // Tick 0: the real facilitator verifies the voucher against chain state with no withdraw pending.
    const first = await d.post(`/v1/leases/${id}/ticks`, { index: 0 }, { 'payment-signature': await voucher(required, 5000n) });
    assert.equal(first.status, 200, await first.text());
    const rec0 = await schemes.batch.getStorage().get(channelId);
    assert.equal(rec0?.withdrawRequestedAt, 0);
    assert.equal(d.ledger.get(id)!.ticksPaidToHost, 1);

    // The renter initiates withdraw on chain. Nothing tells the door; the next voucher's facilitator
    // verify is the first place the request can surface — and now it is the real facilitator surfacing it.
    chain = { ...chain, withdrawAmount: 100_000n, withdrawInitiatedAt: BigInt(WITHDRAW_AT) };
    const second = await d.post(`/v1/leases/${id}/ticks`, { index: 1 }, { 'payment-signature': await voucher(required, 10_000n) });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'channel_withdrawing' });
    assert.equal(d.host.calls.filter((c) => c.startsWith('tick')).length, 1, 'the host was not paid for tick 1 on a withdrawing channel');
    const rec1 = await schemes.batch.getStorage().get(channelId);
    assert.equal(rec1?.withdrawRequestedAt, WITHDRAW_AT, 'the record learned the withdraw request from the real facilitator verify');

    const claimable = selectClaimable(await schemes.batch.getStorage().list(), Date.now(), REFUND_IDLE_MS);
    assert.deepEqual(claimable.map((c) => c.channelId), [channelId], 'the claim fires on the next round, well inside the withdraw delay');
  } finally {
    d.close();
    fac.close();
  }
});
