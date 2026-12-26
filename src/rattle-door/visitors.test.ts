// Many visitors at once, most of them slow, with the real limit of connections and shorter times (rattle/door/src/main.rt). What they take of a container's memory is measured by
// memory.sh, and 20 minutes of them by soak.ts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { folder, REAL, startPages } from './programs.js';

const skip = coreRunsHere();
const SLOW = 500;
/** For a head, and for a client to take something. */
const CUT_MS = 3_000;
const MOST_MS = 2_000;

async function start(t: TestContext): Promise<{ port: number; pid: number }> {
  const [dir, log] = [folder(t), folder(t)];
  for (const name of ['index.html', 'robots.txt']) writeFileSync(join(dir, name), 'a');
  mkdirSync(join(dir, 'fonts'));
  writeFileSync(join(dir, 'fonts', 'a.txt'), 'a');
  writeFileSync(join(dir, 'large.txt'), '');
  truncateSync(join(dir, 'large.txt'), 8 * 1024 * 1024);
  return startPages(t, { CHARTER_PAGES_DIR: dir, CHARTER_PAGES_LOG_DIR: log }, { headMs: CUT_MS, takenMs: CUT_MS });
}

/** What the program has now. */
function has(pid: number): { threads: number; files: number; kB: number } {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const of = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)![1]);
  return { threads: of('Threads'), files: readdirSync(`/proc/${pid}/fd`).length, kB: of('RssAnon') };
}

/** Whether a new connection gets the page. */
const tried = (port: number): Promise<boolean> => new Promise((resolve) => {
  const socket = connect(port, '127.0.0.1');
  let text = '';
  socket.on('error', () => {});
  socket.on('data', (part: Buffer) => { text += part.toString('latin1'); });
  socket.on('close', () => resolve(/^HTTP\/1\.1 200 [^]*\r\n\r\na$/.test(text)));
  socket.write('GET /robots.txt HTTP/1.1\r\nHost: a.example\r\nConnection: close\r\n\r\n');
});

/** How long it takes until the page comes. One who is refused a place asks again on a new connection, as Caddy asks the other door. */
async function pageAfter(port: number): Promise<{ ms: number; refused: number }> {
  const begun = Date.now();
  let refused = 0;
  while (!(await tried(port))) {
    refused++;
    assert.ok(Date.now() - begun < 20_000, 'no page came');
    await sleep(20);
  }
  return { ms: Date.now() - begun, refused };
}

/** So many who are slow: every other one sends a byte of its head now and then, and the others ask for a large file and read nothing. */
async function slow(t: TestContext, port: number, count: number): Promise<Socket[]> {
  const all = Array.from({ length: count }, (_, i) => {
    const socket = connect({ port, host: '127.0.0.1', onread: { buffer: Buffer.alloc(1), callback: () => false } });
    socket.on('error', () => {});
    socket.write(i % 2 ? 'GET /large.txt HTTP/1.1\r\nHost: a.example\r\n\r\n' : 'GET / HTTP/1.1\r\nHost: a.example\r\nX: ');
    return socket;
  });
  const each = setInterval(() => { for (let i = 0; i < count; i += 2) if (!all[i]!.destroyed) all[i]!.write('a'); }, 500);
  t.after(() => { clearInterval(each); for (const socket of all) socket.destroy(); });
  await sleep(500);
  return all;
}

test('beside as many slow connections as leave a place, a page comes at once', { skip }, async (t) => {
  const { port, pid } = await start(t);
  await slow(t, port, REAL.connections - 1);
  assert.ok(has(pid).threads >= REAL.connections, String(has(pid).threads));
  for (let i = 0; i < 10; i++) {
    const { ms, refused } = await pageAfter(port);
    assert.ok(ms < MOST_MS && refused <= 1, `${ms} ms, ${refused} refused`);
  }
});

test('500 slow connections, and a page still comes within 2 seconds', { skip }, async (t) => {
  const { port, pid } = await start(t);
  assert.equal(await tried(port), true);
  await sleep(100);
  const before = has(pid);
  let most = before;
  const looking = setInterval(() => {
    const now = has(pid);
    most = { threads: Math.max(most.threads, now.threads), files: Math.max(most.files, now.files), kB: Math.max(most.kB, now.kB) };
  }, 20);
  t.after(() => clearInterval(looking));

  const begun = Date.now();
  await slow(t, port, SLOW);
  // They have every place.
  assert.equal(await tried(port), false);
  const first = await pageAfter(port);
  const since = Date.now() - begun;
  t.diagnostic(`the first page came ${since} ms after them, with ${first.refused} connections refused before it`);
  // No later than 2 seconds after they are cut off.
  assert.ok(first.refused > 0 && since < CUT_MS + MOST_MS, String(since));
  // Those who read nothing have had their time too by then.
  await sleep(MOST_MS);
  for (let i = 0; i < 20; i++) {
    const { ms, refused } = await pageAfter(port);
    assert.ok(ms < MOST_MS && refused === 0, `${ms} ms, ${refused} refused`);
  }
  clearInterval(looking);
  t.diagnostic(`at most ${most.threads} threads, ${most.files} open files and ${most.kB} kB, and ${before.threads}, ${before.files} and ${before.kB} before`);
  // A thread and a file for each connection, and one file more for the connection that is refused and one for the log.
  assert.ok(most.threads <= before.threads + REAL.connections, String(most.threads));
  assert.ok(most.files <= before.files + REAL.connections + 2, String(most.files));
  assert.ok(most.kB < 32 * 1024, String(most.kB));
});

test('a connection holds no more for each request that was logged', { skip }, async (t) => {
  const { port, pid } = await start(t);
  let before = 0;
  // One after another, so that each line is written alone. They stay open.
  const all = await Promise.all(Array.from({ length: 10 }, async () => {
    const socket = connect(port, '127.0.0.1');
    // The program is stopped before this is closed, which may reset it.
    socket.on('error', () => {});
    t.after(() => socket.destroy());
    let got = '';
    socket.on('data', (part: Buffer) => { got += part.toString('latin1'); });
    for (let i = 0; i < REAL.requests - 1; i++) {
      // Each connection has by then what it takes to have one.
      if (i === 100) before = Math.max(before, has(pid).kB);
      got = '';
      socket.write('GET /robots.txt HTTP/1.1\r\nHost: a.example\r\n\r\n');
      // An answer may come in parts.
      while (!got.endsWith('\r\n\r\na')) await once(socket, 'data');
    }
    return socket;
  }));
  assert.ok(all.every((socket) => !socket.destroyed));
  const more = has(pid).kB - before;
  t.diagnostic(`${all.length} connections: ${more} kB more after ${REAL.requests - 1} requests than after 100`);
  // It was some megabytes when the threads of the connections made the room for the lines that wait.
  assert.ok(more < 1_000, `${more} kB`);
});

test('clients who ask very often, with heads of many lengths, take no more memory', { skip }, async (t) => {
  const { port, pid } = await start(t);
  let seed = 1;
  // The same each time (mulberry32), so that a failure can be seen again.
  const random = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let it = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    it = (it + Math.imul(it ^ (it >>> 7), 61 | it)) ^ it;
    return ((it ^ (it >>> 14)) >>> 0) / 2 ** 32;
  };
  const head = (): string => {
    let [left, text] = [Math.floor(random() * 16_000), ''];
    const longest = 2 ** Math.ceil(random() * 13);
    for (let i = 0; i < 990 && left > 10; i++) {
      const line = `a: ${'b'.repeat(Math.min(left - 5, Math.floor(random() * longest)))}\r\n`;
      text += line;
      left -= line.length;
    }
    return `GET /robots.txt HTTP/1.1\r\nHost: a.example\r\n${text}\r\n`;
  };
  const statuses = await Promise.all(Array.from({ length: REAL.connections }, async () => {
    const socket = connect(port, '127.0.0.1');
    // The program is stopped before this is closed, which may reset it.
    socket.on('error', () => {});
    t.after(() => socket.destroy());
    let got = '';
    socket.on('data', (part: Buffer) => { got += part.toString('latin1'); });
    const ended = once(socket, 'close');
    for (let i = 0; i < 50; i++) if (!socket.write(head())) await once(socket, 'drain');
    socket.write('GET /robots.txt HTTP/1.1\r\nHost: a.example\r\nConnection: close\r\n\r\n');
    await ended;
    return got.match(/HTTP\/1\.1 \d+/g);
  }));
  assert.ok(statuses.every((it) => it?.length === 51 && it.every((status) => status === 'HTTP/1.1 200')));
  const most = Number(/^VmHWM:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]);
  t.diagnostic(`at most ${most} kB`);
  // It was 46 MB when each connection made its own buffers.
  assert.ok(most < 32_000, `${most} kB`);
});

test('an answer that repeats a long target does not grow what a connection has', { skip }, async (t) => {
  const { port, pid } = await start(t);
  const all = await Promise.all(Array.from({ length: REAL.connections }, async () => {
    const socket = connect(port, '127.0.0.1');
    // The program is stopped before this is closed, which may reset it.
    socket.on('error', () => {});
    t.after(() => socket.destroy());
    await once(socket, 'connect');
    return socket;
  }));
  /** Each asks for it, and has the whole answer. They stay open. */
  const each = async (status: number, target: (i: number) => string): Promise<number> => {
    await Promise.all(all.map(async (socket, i) => {
      let got = '';
      const took = (part: Buffer): void => { got += part.toString('latin1'); };
      socket.on('data', took);
      socket.write(`GET ${target(i)} HTTP/1.1\r\nHost: a.example\r\n\r\n`);
      const isWhole = (): boolean => {
        const at = got.indexOf('\r\n\r\n');
        return at >= 0 && got.length >= at + 4 + Number(/content-length: (\d+)/i.exec(got)![1]);
      };
      while (!isWhole()) await once(socket, 'data');
      socket.off('data', took);
      assert.equal(got.slice(9, 12), String(status));
    }));
    await sleep(100);
    return has(pid).kB;
  };
  // By then each has used all of its buffers for what comes.
  const before = await each(404, () => `/nothing?${'a'.repeat(16_000)}`);
  let more = 0;
  for (let round = 0; round < 3; round++) more = (await each(301, (i) => `/fonts?${((i + round) % 2 ? '"' : '&').repeat(16_000)}`)) - before;
  t.diagnostic(`${all.length} connections: ${more} kB more`);
  // The part for answers, 20 KiB for each, is used now, and the allocator may have a page or two of 2 MiB at that moment. It was 23 MB when the answers were put together there.
  assert.ok(more < REAL.connections * 20 + 4_500, `${more} kB`);
});

test('after them the program has no more threads and open files than before', { skip }, async (t) => {
  const { port, pid } = await start(t);
  assert.equal(await tried(port), true);
  await sleep(100);
  const before = has(pid);
  for (let round = 0; round < 3; round++) {
    const all = await slow(t, port, SLOW);
    // One round is cut off by the program, and the others leave.
    if (round === 0) await sleep(2 * CUT_MS);
    for (const socket of all) socket.destroy();
  }
  let now = has(pid);
  for (let i = 0; i < 200 && (now.threads > before.threads || now.files > before.files); i++) {
    await sleep(50);
    now = has(pid);
  }
  assert.deepEqual([now.threads, now.files], [before.threads, before.files]);
});
