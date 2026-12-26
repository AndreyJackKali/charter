// What clients of the pages may take: connections, time and memory (rattle/door/src/serving.rt). With the real numbers where that is quick, and with shorter times where
// it is not. The numbers of the program itself are `LIMITS` in rattle/door/src/main.rt.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { freePort } from '../rattle-base/serve.js';
import { read, sent, written, type Asked } from './compare.js';
import { folder, ran, REAL, startPages, testLimits, type Limits } from './programs.js';

const skip = coreRunsHere();
const MIB = 1024 * 1024;
/** More than Linux keeps of an answer that its client does not read. */
const LARGE = 16 * MIB;
/** More than a client that does not read has room for, and less than that and what Linux keeps for it here: so all of it is sent at once, and not taken. */
const MIDDLE = 180_000;

const robots = (closes: boolean): Buffer => written({ method: 'GET', target: '/robots.txt' }, closes);
const large: Asked = { method: 'GET', target: '/large.txt' };
const middle: Asked = { method: 'GET', target: '/middle.txt' };

async function start(t: TestContext, limits?: Partial<Limits>): Promise<{ port: number; pid: number }> {
  const dir = folder(t);
  for (const name of ['index.html', 'robots.txt']) writeFileSync(join(dir, name), 'a');
  writeFileSync(join(dir, 'large.txt'), '');
  truncateSync(join(dir, 'large.txt'), LARGE);
  writeFileSync(join(dir, 'middle.txt'), 'x'.repeat(MIDDLE));
  return startPages(t, { CHARTER_PAGES_DIR: dir }, limits);
}

interface Client {
  socket: Socket;
  /** What came so far, for one that reads. */
  text: () => string;
  /** How much was read so far. */
  bytes: () => number;
  /** Reads so many bytes more, for one that is `held`. */
  take: (count: number) => void;
  /** When it ended, in milliseconds since it was opened. */
  ended: Promise<number>;
}

/** A connection. It reads all that comes, or, if it is `held`, one byte and then what `take` says. */
async function open(t: TestContext, port: number, isHeld = false): Promise<Client> {
  const parts: Buffer[] = [];
  const room = Buffer.alloc(65_536);
  let bytes = 0;
  let left = isHeld ? 1 : Infinity;
  const socket = connect({
    port,
    host: '127.0.0.1',
    // Not `pause`, with which Node reads 64 KiB all the same, and Linux then makes more room for the next.
    onread: {
      buffer: () => room.subarray(0, Math.max(1, Math.min(left, room.length))),
      callback: (count) => {
        if (!isHeld) parts.push(Buffer.from(room.subarray(0, count)));
        bytes += count;
        left -= count;
        return left > 0;
      },
    },
  });
  t.after(() => socket.destroy());
  const begun = Date.now();
  const ended = new Promise<number>((resolve) => void socket.once('close', () => resolve(Date.now() - begun)));
  // One that is reset ends with this.
  socket.on('error', () => {});
  await once(socket, 'connect');
  const take = (count: number): void => {
    left = count;
    socket.resume();
  };
  return { socket, text: () => Buffer.concat(parts).toString('latin1'), bytes: () => bytes, take, ended };
}

/** What a new connection gets: the status, or nothing at all. */
async function tried(port: number): Promise<number | 'nothing'> {
  const socket = connect(port, '127.0.0.1');
  let bytes = 0;
  let status = 0;
  socket.on('error', () => {});
  socket.on('data', (part: Buffer) => { status ||= read(part).status; bytes += part.length; });
  socket.write(robots(true));
  // Not `once` of node:events, which takes a reset for its own error.
  await new Promise((resolve) => void socket.once('close', resolve));
  return bytes === 0 ? 'nothing' : status;
}

/** When a connection is served again, in milliseconds from now. */
async function isFreeAfter(port: number, mostMs: number): Promise<number> {
  const begun = Date.now();
  while ((await tried(port)) === 'nothing') {
    assert.ok(Date.now() - begun < mostMs, `no place within ${mostMs} ms`);
    await sleep(25);
  }
  return Date.now() - begun;
}

/**
 * A `held` one that has the place and asked for this. The one before it sees its connection end a moment before its place is free again, so this may be refused at first.
 */
async function served(t: TestContext, port: number, asked: Asked): Promise<Client> {
  for (let n = 0; n < 100; n++) {
    const one = await open(t, port, true);
    one.socket.write(written(asked));
    const isRefused = one.ended.then(() => true);
    while (one.bytes() === 0) if (await Promise.race([isRefused, sleep(5).then(() => false)])) break;
    if (one.bytes() > 0) return one;
    await sleep(10);
  }
  throw new Error('no place');
}

test('with every connection taken the next is closed with no byte, and one is served again when a place is free', { skip }, async (t) => {
  // The real limit.
  const { port } = await start(t);
  const all: Client[] = [];
  for (let i = 0; i < REAL.connections; i++) {
    const one = await open(t, port);
    one.socket.write(robots(false));
    while (!one.text().endsWith('\r\n\r\na')) await sleep(1);
    all.push(one);
  }
  for (let i = 0; i < 20; i++) assert.equal(await tried(port), 'nothing');
  assert.equal((await ran(['health', String(port)], {})).status, 1);
  // Those that have a place keep it.
  all[5]!.socket.write(robots(true));
  await all[5]!.ended;
  assert.equal(all[5]!.text().split('HTTP/1.1 200 ').length, 3);
  await isFreeAfter(port, 2000);
  // As in `served`.
  await sleep(100);
  assert.equal((await ran(['health', String(port)], {})).status, 0);
});

test('the last request of a connection: its answer says so, and the connection ends', { skip }, async (t) => {
  // The real limit.
  const { port } = await start(t);
  const asked = Buffer.concat(Array.from({ length: REAL.requests + 1 }, () => robots(false)));
  const answers = (await sent(`127.0.0.1:${port}`, asked)).toString('latin1').split('HTTP/1.1 200 ').slice(1);
  assert.equal(answers.length, REAL.requests);
  assert.deepEqual(answers.flatMap((it, i) => (/^connection: close\r$/im.test(it) ? [i + 1] : [])), [REAL.requests]);
});

test('a head has to come in its time, however it is sent', { skip }, async (t) => {
  const { port } = await start(t, { headMs: 1000 });
  const [silent, slow, late] = [await open(t, port), await open(t, port), await open(t, port)];
  const bytes = robots(false);
  let at = 0;
  const each = setInterval(() => { if (at < bytes.length - 1) slow.socket.write(bytes.subarray(at, ++at)); }, 100);
  t.after(() => clearInterval(each));
  // One that is whole in time is answered.
  late.socket.write(bytes.subarray(0, 20));
  await sleep(600);
  late.socket.write(bytes.subarray(20));
  for (const one of [silent, slow]) {
    const ms = await one.ended;
    assert.ok(ms >= 900 && ms < 3000, String(ms));
    assert.equal(one.text(), '');
  }
  assert.match(late.text(), /^HTTP\/1\.1 200 /);
});

test('a connection may be idle between two requests, for so long', { skip }, async (t) => {
  const { port } = await start(t, { idleMs: 1000 });
  const one = await open(t, port);
  for (let i = 0; i < 3; i++) {
    one.socket.write(robots(false));
    await sleep(600);
  }
  assert.equal(one.text().split('HTTP/1.1 200 ').length, 4);
  const ms = await one.ended;
  // From the last request, which was sent after 1,200.
  assert.ok(ms >= 2100 && ms < 4000, String(ms));
  assert.ok(!/connection: close/i.test(one.text()));
});

/** Reads all that is there, and says how much that was with what came before. */
async function restOf(one: Client): Promise<number> {
  one.take(Infinity);
  await one.ended;
  return one.bytes();
}

test('who stops reading is cut off, and has its place no longer', { skip }, async (t) => {
  const { port } = await start(t, { connections: 1, takenMs: 1000 });
  const one = await open(t, port, true);
  one.socket.write(written(large));
  await sleep(200);
  assert.equal(await tried(port), 'nothing');
  const ms = await isFreeAfter(port, 4000);
  assert.ok(ms >= 600, String(ms));
  // What Linux had for it meanwhile, on both sides. On this side alone it would be some megabytes without a bound (KEPT_TO_SEND).
  const kept = await restOf(one);
  t.diagnostic(`${kept} bytes were kept for it`);
  assert.ok(kept > 0 && kept < MIB / 2, String(kept));
});

test('a place is free only when nothing is left of an answer that was sent and not taken', { skip }, async (t) => {
  // On the last answer of a connection, and on one that may go on, long before it has been idle for too long.
  await Promise.all([true, false].map(async (closes) => {
    const { port } = await start(t, { connections: 1, takenMs: 2500 });
    const one = await open(t, port, true);
    one.socket.write(written(middle, closes));
    await sleep(2000);
    assert.equal(await tried(port), 'nothing');
    await isFreeAfter(port, 6000);
    // It was reset, so Linux has nothing more for it.
    const got = await restOf(one);
    assert.ok(got > 0 && got < MIDDLE, String(got));
  }));
});

test('who takes its time, or says early that it sends no more, gets all of it, and who leaves frees its place at once', { skip }, async (t) => {
  const { port } = await start(t, { connections: 1 });
  const late = await open(t, port, true);
  late.socket.end(written(middle));
  await sleep(1500);
  assert.ok((await restOf(late)) > MIDDLE);
  await isFreeAfter(port, 1000);
  for (const asked of [middle, large]) {
    const one = await served(t, port, asked);
    await sleep(300);
    assert.equal(await tried(port), 'nothing');
    one.socket.resetAndDestroy();
    await isFreeAfter(port, 1500);
  }
});

test('who reads slower than the least rate is cut off, though it never stops, and who is faster gets all of it', { skip }, async (t) => {
  /** Reads `count` bytes every 50 ms. */
  const reads = async (limits: Partial<Limits>, count: number): Promise<{ port: number; one: Client }> => {
    const { port } = await start(t, { connections: 1, takenMs: 3000, ...limits });
    const one = await open(t, port, true);
    const each = setInterval(() => one.take(count), 50);
    t.after(() => clearInterval(each));
    one.socket.write(written(large));
    return { port, one };
  };
  const leastRate = MIB / 8;
  const [slow, same, fast] = await Promise.all([
    // 50 kB a second.
    reads({ leastRate }, 2500),
    // The same client, where only the rate is another.
    reads({}, 2500),
    // 2.6 MB a second, so that it takes 6 seconds.
    reads({ leastRate }, MIB / 8),
  ]);
  const ms = await isFreeAfter(slow.port, 15_000);
  assert.ok(ms >= 3000, String(ms));
  await sleep(1000);
  assert.equal(await tried(same.port), 'nothing');
  assert.ok((await fast.one.ended) > 4000);
  assert.ok(fast.one.bytes() > LARGE, String(fast.one.bytes()));
  assert.ok(slow.one.bytes() < LARGE);
});

test('clients who do not read cost no copy of the file', { skip }, async (t) => {
  // As many as may be, with the real limits.
  const { port, pid } = await start(t);
  const kB = (): number => Number(/^RssAnon:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]);
  const before = kB();
  for (let i = 0; i < REAL.connections; i++) (await open(t, port, true)).socket.write(written(large));
  await sleep(1000);
  assert.equal(await tried(port), 'nothing');
  const more = kB() - before;
  t.diagnostic(`${REAL.connections} clients: ${more} kB more`);
  // One copy would be 16,384.
  assert.ok(more < 16_000, `${more} kB`);
});

test('--test-limits gives no client more than the program itself, and serves this machine alone', { skip }, async (t) => {
  const dir = folder(t);
  writeFileSync(join(dir, 'index.html'), 'a');
  const port = await freePort();
  const env = (address: string): Record<string, string> => ({ CHARTER_PAGES_DIR: dir, CHARTER_PAGES_ADDRESS: `${address}:${port}` });
  const more = (Object.keys(REAL) as (keyof Limits)[]).map((name): Partial<Limits> => ({ [name]: REAL[name] + (name === 'leastRate' ? -1 : 1) }));
  for (const change of more) {
    const { status, output, error } = await ran(['pages', ...testLimits(change)], env('127.0.0.1'));
    assert.deepEqual([status, output, error], [1, '', 'charter-door: --test-limits: one lets a client have more than the real one\n'], JSON.stringify(change));
  }
  const { status, output, error } = await ran(['pages', ...testLimits({})], env('0.0.0.0'));
  assert.deepEqual([status, output, error], [1, '', 'charter-door: CHARTER_PAGES_ADDRESS must be one of this machine with --test-limits\n']);
});
