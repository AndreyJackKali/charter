import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOUNTIES, BountyStore, bountiesCommand, bountyById, bountyStatus, publicBounty, slotsOf, validateClaim } from './bounties.js';

const dir = () => mkdtempSync(join(tmpdir(), 'bounties-'));
const PAYOUT = '0x' + '77'.repeat(20);
const LEASE = 'a'.repeat(32);
const TX = '0x' + 'ee'.repeat(32);

test('bounty copy ships no em dashes and pays 30 USDC in all (rent-cold has 5 slots, watch-door 2)', () => {
  const text = JSON.stringify(BOUNTIES);
  assert.equal(text.includes('—'), false);
  assert.equal(BOUNTIES.reduce((s, b) => s + Number(b.payMicro) * slotsOf(b), 0), 30_000_000);
});

test('validateClaim lowercases the wallet and tx and keeps the checked url', () => {
  const v = validateClaim(bountyById('paid-inference')!, { payoutWallet: PAYOUT.toUpperCase().replace('0X', '0x'), leaseId: LEASE, txHash: TX.toUpperCase().replace('0X', '0x') });
  assert.ok(v.ok);
  assert.equal(v.claim.payoutWallet, PAYOUT);
  assert.equal(v.claim.txHash, TX);
  const w = validateClaim(bountyById('watch-door')!, { payoutWallet: PAYOUT, leaseId: LEASE, url: 'https://user:pw@example.test/' });
  assert.equal(w.ok, false);
});

test('the store survives a reload, pays once per bounty, and the command marks paid and rejected', () => {
  const d = dir();
  const file = join(d, 'bounty-claims.jsonl');
  let t = 1;
  const s = new BountyStore(file, () => t++);
  const a = s.add('paid-inference', { payoutWallet: PAYOUT, leaseId: LEASE, txHash: TX }, 'tok');
  const b = s.add('paid-inference', { payoutWallet: '0x' + '88'.repeat(20), leaseId: 'b'.repeat(32), txHash: TX }, 'tok2');
  assert.ok(s.tokenOk(a.claimId, 'tok'));
  assert.equal(s.tokenOk(a.claimId, 'tok2'), false);
  const out: string[] = [];
  const env = { CHARTER_DATA_DIR: d };
  assert.equal(bountiesCommand(['paid', a.claimId, '0x' + 'ab'.repeat(32)], env, () => 9, (m) => out.push(m)), 0);
  assert.equal(bountiesCommand(['paid', b.claimId, '0x' + 'cd'.repeat(32)], env, () => 9, (m) => out.push(m)), 1);
  assert.match(out.at(-1)!, /already paid/);
  assert.equal(bountiesCommand(['reject', b.claimId, 'taken', 'already'], env, () => 9, (m) => out.push(m)), 0);
  const again = new BountyStore(file, () => 10);
  assert.equal(again.get(a.claimId)!.state, 'paid');
  assert.equal(again.get(b.claimId)!.state, 'rejected');
  assert.equal(again.get(b.claimId)!.reason, 'taken already');
  assert.equal(bountiesCommand(['show', a.claimId], env, () => 9, (m) => out.push(m)), 0);
  assert.equal(out.at(-1)!.includes('tokenHash'), false);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 4);
});

test('rent-cold pays 5 different wallets, then is taken; a wallet is paid once', () => {
  const d = dir();
  const s = new BountyStore(join(d, 'bounty-claims.jsonl'), () => 5);
  const b = bountyById('rent-cold')!;
  const w = (i: number) => '0x' + String(i).repeat(40).slice(0, 40);
  const tx = (i: number) => '0x' + String(i).repeat(64).slice(0, 64);
  const claims = [1, 2, 3, 4, 5, 6].map((i) => s.add('rent-cold', { payoutWallet: w(i), leaseId: String(i).repeat(32).slice(0, 32), report: 'r' }, 't' + i));
  const twice = s.add('rent-cold', { payoutWallet: w(1), leaseId: 'f'.repeat(32), report: 'r' }, 'tt');
  s.markPaid(claims[0]!.claimId, tx(1));
  assert.throws(() => s.markPaid(twice.claimId, tx(9)), /already paid to wallet/);
  for (const i of [1, 2, 3]) s.markPaid(claims[i]!.claimId, tx(i + 1));
  assert.equal(bountyStatus(s, b, 0, 10), 'open');
  assert.equal(publicBounty(s, b, 0, 10).slotsLeft, 1);
  s.markPaid(claims[4]!.claimId, tx(5));
  assert.equal(bountyStatus(s, b, 0, 10), 'taken');
  assert.deepEqual(publicBounty(s, b, 0, 10).payoutTxs, [1, 2, 3, 4, 5].map(tx));
  assert.throws(() => s.markPaid(claims[5]!.claimId, tx(6)), /already paid to claim/);
});

test('watch-door is open again after its first payout, for a second wallet only', () => {
  const s = new BountyStore(join(dir(), 'bounty-claims.jsonl'), () => 5);
  const b = bountyById('watch-door')!;
  const claim = (n: string) => s.add('watch-door', { payoutWallet: '0x' + n.repeat(40), leaseId: n.repeat(32), url: 'https://example.test/log' + n }, 't' + n);
  const [first, second, third] = [claim('1'), claim('2'), claim('3')];
  const again = s.add('watch-door', { payoutWallet: '0x' + '1'.repeat(40), leaseId: 'f'.repeat(32), url: 'https://example.test/again' }, 'tt');
  s.markPaid(first!.claimId, '0x' + '1'.repeat(64));
  assert.equal(bountyStatus(s, b, 0, 10), 'open');
  assert.equal(publicBounty(s, b, 0, 10).slotsLeft, 1);
  assert.throws(() => s.markPaid(again.claimId, '0x' + '9'.repeat(64)), /already paid to wallet/);
  s.markPaid(second!.claimId, '0x' + '2'.repeat(64));
  assert.equal(bountyStatus(s, b, 0, 10), 'taken');
  assert.throws(() => s.markPaid(third!.claimId, '0x' + '3'.repeat(64)), /already paid to claim/);
});
