import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enforceWeb, WEB_BLOCKS_FILE, WebBlocks, webCommand, type WebLease } from './web-blocks.js';

const A = '0123456789abcdef';
const B = 'fedcba9876543210';
const T0 = 1_800_000_000_000;

test('WebBlocks: a block is kept in the file, seen by another instance, and lifted by unblock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webblocks-'));
  const file = join(dir, WEB_BLOCKS_FILE);
  const a = new WebBlocks(file);
  const b = new WebBlocks(file);
  assert.equal(a.blocked(A), false);
  a.set(A, true, T0);
  assert.equal(b.blocked(A), true);
  assert.equal(b.blocked(B), false);
  b.set(A, false, T0 + 1);
  assert.equal(a.blocked(A), false);
  assert.deepEqual(a.all(), [{ homeId: A, blocked: false, at: T0 + 1 }], 'a lifted block is remembered, so a running lease is turned on again');
  assert.deepEqual(readdirSync(dir), [WEB_BLOCKS_FILE], 'no temp file left');
});

test('webCommand: block, list and unblock a home id in the data dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webblocks-'));
  const env = { CHARTER_DATA_DIR: dir };
  const out: string[] = [];
  const run = (...args: string[]) => webCommand(args, env, () => T0, (m) => void out.push(m));
  assert.equal(run('block', A), 0);
  assert.equal(new WebBlocks(join(dir, WEB_BLOCKS_FILE)).blocked(A), true);
  assert.equal(run('list'), 0);
  assert.match(out.at(-1)!, new RegExp(A));
  assert.equal(run('unblock', A), 0);
  assert.equal(new WebBlocks(join(dir, WEB_BLOCKS_FILE)).blocked(A), false);
  for (const bad of [[], ['block'], ['block', 'xyz'], ['block', A.toUpperCase() + 'z'], ['drop', A]]) assert.equal(run(...bad), 2, bad.join(' '));
  assert.equal(webCommand(['block', A], {}, () => T0, () => undefined), 2, 'no data dir');
});

/** A fake of the hosts: records every web call, and fails those for the lease ids in `down`. */
function hosts(down = new Set<string>()) {
  const calls: Array<[string, boolean]> = [];
  const web = async (leaseId: string, on: boolean) => {
    if (down.has(leaseId)) throw new Error('host down');
    calls.push([leaseId, on]);
  };
  return { calls, web, down };
}

const lease = (leaseId: string, homeId: string, over: Partial<WebLease> = {}): WebLease => ({ leaseId, homeId, stopped: false, http: true, ...over });

test('enforceWeb: a blocked home\'s running lease is turned off once, and on again once the block is lifted', async () => {
  const blocks = new WebBlocks();
  const h = hosts();
  const applied = new Map<string, boolean>();
  const pass = () => enforceWeb({ blocks, leases: () => [lease('l1', A), lease('l2', B)], web: h.web, applied, onGrant: () => false });
  await pass();
  assert.deepEqual(h.calls, [], 'no block: nothing is sent');
  blocks.set(A, true, T0);
  await pass();
  await pass();
  assert.deepEqual(h.calls, [['l1', false]], 'sent once, and only for the blocked home');
  blocks.set(A, false, T0 + 1);
  await pass();
  await pass();
  assert.deepEqual(h.calls, [['l1', false], ['l1', true]]);
});

test('enforceWeb: skips a stopped lease and a host with no web names, never turns a grant home on, and retries a failed call', async () => {
  const blocks = new WebBlocks();
  blocks.set(A, true, T0);
  const h = hosts(new Set(['l1']));
  const applied = new Map<string, boolean>();
  const leases = () => [lease('l1', A), lease('l3', A, { stopped: true }), lease('l4', A, { http: false })];
  const pass = (onGrant = false) => enforceWeb({ blocks, leases, web: h.web, applied, onGrant: () => onGrant });
  await pass();
  assert.deepEqual(h.calls, [], 'the host was down; the others are skipped');
  h.down.clear();
  await pass();
  assert.deepEqual(h.calls, [['l1', false]], 'retried on the next pass');
  blocks.set(A, false, T0 + 1);
  await pass(true);
  assert.deepEqual(h.calls, [['l1', false]], 'a grant home stays off when its block is lifted');
});

test('enforceWeb: a lease its host says is over (409) is done with: not sent again, and not logged as a failure', async () => {
  const blocks = new WebBlocks();
  blocks.set(A, true, T0);
  const calls: string[] = [];
  const logs: string[] = [];
  const web = async (leaseId: string) => {
    calls.push(leaseId);
    if (leaseId === 'dead') throw Object.assign(new Error('host answered 409 not_live'), { status: 409 });
  };
  const applied = new Map<string, boolean>();
  const pass = () => enforceWeb({ blocks, leases: () => [lease('dead', A), lease('l1', A)], web, applied, onGrant: () => false, log: (m) => void logs.push(m) });
  await pass();
  await pass();
  assert.deepEqual(calls, ['dead', 'l1'], 'each asked once');
  assert.deepEqual(logs, ['web off for lease l1 (home 0123456789abcdef)'], 'only the live lease is reported');
});
