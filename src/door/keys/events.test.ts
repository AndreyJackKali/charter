// The log that the key program tells the door by: its numbers, what a crash leaves behind, and the TypeScript door that books what is left over.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bookedUpTo, bookLeftOver, EventLog, EVENTS_AT_FILE, EVENTS_FILE, logged, readEvents } from './events.js';
import { doorSide, HOST } from './test-door.js';

const CHANNEL = `0x${'c'.repeat(64)}`;
const A = `0x${'a1'.repeat(20)}`;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'charter-events-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const numbers = (dir: string): number[] => readEvents(dir).events.map((e) => e.n);

test('numbers go on after a restart, also after a torn last line', (t) => {
  const dir = folder(t);
  const file = join(dir, EVENTS_FILE);
  let log = new EventLog(dir, () => 5);
  logged(log).depositSigned({ hostId: HOST, channelId: CHANNEL, amount: 7n });
  logged(log).held({ address: A, reason: 'x' });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8').split('\n')[0]!), { n: 1, at: 5, kind: 'deposit_signed', host: HOST, channel: CHANNEL, amount: '7' });
  log = new EventLog(dir, () => 6);
  logged(log).released({ address: A, reason: 'operator' });
  const good = readFileSync(file, 'utf8');
  // Torn anywhere, also in the middle of a character, or whole but for its end.
  for (const torn of ['{', '{"n":4,"at":6,"kind":"home_bound","home":"h"}', Buffer.from([0x7b, 0xc3]), `{"n":4,"at":6,"kind":"payout_held","reason":"${'x'.repeat(300)}`]) {
    writeFileSync(file, good);
    appendFileSync(file, torn);
    assert.deepEqual(numbers(dir), [1, 2, 3]);
    log = new EventLog(dir, () => 7);
    assert.equal(log.last, 3);
    logged(log).homeBound({ homeId: 'home' });
    assert.deepEqual(numbers(dir), [1, 2, 3, 4]);
    assert.equal(readFileSync(file, 'utf8'), `${good}{"n":4,"at":7,"kind":"home_bound","home":"home"}\n`);
  }
});

test('a log with a gap, or with a line that is none, is not read past', (t) => {
  const dir = folder(t);
  const file = join(dir, EVENTS_FILE);
  const line = (n: number) => `${JSON.stringify({ n, at: 1, kind: 'home_bound', home: 'h' })}\n`;
  for (const bad of [line(1) + line(3), `${line(1)}nothing\n${line(2)}`, line(1) + line(1), '{"n":1,"at":1,"kind":"other"}\n', '{"n":1,"at":1,"kind":"payout_sent","address":"a","payout":"p","amount":"-1"}\n']) {
    writeFileSync(file, bad);
    assert.throws(() => new EventLog(dir, Date.now), /does not read/);
  }
});

test('a claim is written once for each amount, and a log that was lost does not start at a number that is booked', (t) => {
  const dir = folder(t);
  const claim = { hostId: HOST, channelId: CHANNEL, amount: 5n, upTo: 10n };
  logged(new EventLog(dir, () => 1)).claimedUnbooked(claim);
  logged(new EventLog(dir, () => 1)).claimedUnbooked(claim);
  assert.deepEqual(numbers(dir), [1]);
  // One that takes in what an earlier line has already says only the rest.
  logged(new EventLog(dir, () => 1)).claimedUnbooked({ ...claim, amount: 10n, upTo: 15n });
  logged(new EventLog(dir, () => 1)).claimedUnbooked({ ...claim, amount: 3n, upTo: 18n });
  assert.deepEqual(readEvents(dir).events.map((e) => (e.kind === 'claimed_unbooked' ? [e.amount, e.upTo] : e)), [['5', '10'], ['5', '15'], ['3', '18']]);
  rmSync(join(dir, EVENTS_FILE));
  writeFileSync(join(dir, EVENTS_AT_FILE), '3');
  logged(new EventLog(dir, () => 1)).held({ address: A, reason: 'x' });
  assert.deepEqual(numbers(dir), [4]);
});

test('what is left over is told in order, and one that fails is told again', (t) => {
  const dir = folder(t);
  const log = logged(new EventLog(dir, () => 9));
  log.depositSigned({ hostId: HOST, channelId: CHANNEL, amount: 1n });
  log.paid({ address: A, amount: 2n, payoutId: 'p' });
  log.claimedUnbooked({ hostId: HOST, channelId: CHANNEL, amount: 3n, upTo: 4n });
  log.homeBound({ homeId: 'h', address: A });
  const told: Array<[string, object]> = [];
  let fails = true;
  const to = new Proxy({}, { get: (_x, name: string) => (e: object) => {
    if (name === 'claimedUnbooked' && fails) throw new Error('the disk is full');
    told.push([name, e]);
  } }) as Parameters<typeof bookLeftOver>[1];
  assert.throws(() => bookLeftOver(dir, to), /disk/);
  assert.equal(bookedUpTo(dir), 2);
  fails = false;
  assert.equal(bookLeftOver(dir, to), 2);
  assert.equal(bookLeftOver(dir, to), 0);
  assert.deepEqual(told, [
    ['depositSigned', { hostId: HOST, channelId: CHANNEL, amount: 1n }],
    ['paid', { address: A, amount: 2n, payoutId: 'p' }],
    ['claimedUnbooked', { hostId: HOST, channelId: CHANNEL, amount: 3n, upTo: 4n, event: 3, at: 9 }],
    ['homeBound', { homeId: 'h', address: A }],
  ]);
});

const freePort = (): Promise<number> => new Promise((resolve) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo;
    s.close(() => resolve(port));
  });
});

test('three events that no door has booked, then the TypeScript door starts: each is booked once, also after a second start', { timeout: 60_000 }, async (t) => {
  const d = await doorSide();
  t.after(() => d.close());
  // Probed a moment ago, so that no host is called; and nothing to sweep.
  d.writeHosts([{ hostId: HOST, at: Date.now() }]);
  d.writeReferrers({ [A]: { earned: 900n } });
  d.base.balances.clear();
  const log = logged(new EventLog(d.data, Date.now));
  log.paid({ address: A, amount: 400n, payoutId: 'e'.repeat(32) });
  log.held({ address: A, reason: 'transfer reverted' });
  log.claimedUnbooked({ hostId: HOST, channelId: CHANNEL, amount: 60_000n, upTo: 60_000n });
  const start = async (): Promise<void> => {
    const door = spawn(process.execPath, ['--import', 'tsx', new URL('../main.ts', import.meta.url).pathname], {
      env: { PATH: process.env.PATH, ...d.env, CHARTER_DOOR_PORT: String(await freePort()) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let said = '';
    await new Promise<void>((resolve, reject) => {
      const on = (b: Buffer): void => {
        said += String(b);
        if (said.includes('charter-door listening')) resolve();
      };
      door.stdout.on('data', on);
      door.stderr.on('data', on);
      door.once('exit', () => reject(new Error(said)));
    });
    const gone = new Promise((r) => door.once('exit', r));
    door.kill('SIGKILL');
    await gone;
  };
  for (const time of ['first', 'second']) {
    await start();
    const { referrers } = JSON.parse(readFileSync(join(d.data, 'referrals.json'), 'utf8')) as { referrers: Record<string, { paid: string; held: string }> };
    assert.deepEqual([referrers[A]!.paid, referrers[A]!.held], ['400', 'transfer reverted'], time);
    const losses = JSON.parse(readFileSync(join(d.data, 'door-ledger.json.hostloss'), 'utf8')) as { hosts: Record<string, string>; event: number };
    assert.deepEqual([losses.hosts, losses.event], [{ [HOST]: '60000' }, 3], time);
    const { hosts } = JSON.parse(readFileSync(join(d.data, 'hosts.json'), 'utf8')) as { hosts: Array<{ state: string }> };
    assert.equal(hosts[0]!.state, 'hidden', 'past its daily loss');
    assert.equal(bookedUpTo(d.data), 3);
  }
  assert.ok(!existsSync(join(d.data, `${EVENTS_AT_FILE}.tmp`)));
});
