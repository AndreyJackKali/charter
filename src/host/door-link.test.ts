import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:http';
import type { AddressInfo } from 'node:net';
import { doorWatch, hostRegistrar } from './door-link.js';

const DOOR_URL = 'https://door.example';
const PAYER = `0x${'ab'.repeat(20)}`;

test('doorWatch reads the payer from GET {door}/v1/door, keeps the last good one on a failure', async () => {
  const asked: string[] = [];
  let answer: () => Response = () => Response.json({ payTo: PAYER, network: 'eip155:8453', payer: PAYER });
  const w = doorWatch({ doorUrl: DOOR_URL, log: () => undefined, fetch: (async (u: string) => (asked.push(String(u)), answer())) as typeof fetch });
  assert.equal(w.door(), undefined);
  await w.refresh();
  assert.equal(w.door(), PAYER);
  assert.deepEqual(asked, [`${DOOR_URL}/v1/door`]);
  answer = () => new Response('down', { status: 502 });
  await w.refresh();
  assert.equal(w.door(), PAYER, 'a failed read keeps the address');
  answer = () => Response.json({ payer: 'not an address' });
  await w.refresh();
  assert.equal(w.door(), PAYER, 'a malformed answer keeps the address');
  w.stop();
});

test('hostRegistrar POSTs {url} to /v1/hosts and retries every minute until a 202', async () => {
  const sent: Array<{ url: string; body: unknown }> = [];
  const statuses = [404, 500, 202];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: () => undefined,
    fetch: (async (u: string, init: RequestInit) => {
      sent.push({ url: String(u), body: JSON.parse(String(init.body)) });
      return new Response('{}', { status: statuses.shift() ?? 202 });
    }) as typeof fetch,
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => void (t.cancelled = true);
    },
  });
  assert.equal(await r.register(), false);
  assert.deepEqual(sent, [{ url: `${DOOR_URL}/v1/hosts`, body: { url: 'https://host.example' } }]);
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 60_000);
  timers[0]!.fn();
  await new Promise((res) => setImmediate(res));
  assert.equal(sent.length, 2);
  timers[1]!.fn();
  await new Promise((res) => setImmediate(res));
  assert.equal(sent.length, 3);
  assert.equal(timers.length, 2, 'no retry after the 202');
  // A change (free home slots) registers again at once, replacing any retry waiting.
  statuses.push(500);
  assert.equal(await r.register(), false);
  assert.equal(await r.register(), true);
  assert.equal(timers[2]!.cancelled, true);
  r.stop();
});

test('hostRegistrar waits 10 minutes after a 429, and a change still registers at once', async () => {
  const statuses = [429, 429, 202];
  const timers: Array<{ ms: number; cancelled: boolean }> = [];
  const logs: string[] = [];
  const r = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: (m) => void logs.push(m),
    fetch: (async () => new Response('{}', { status: statuses.shift()! })) as unknown as typeof fetch,
    schedule: (_fn, ms) => {
      const t = { ms, cancelled: false };
      timers.push(t);
      return () => void (t.cancelled = true);
    },
  });
  assert.equal(await r.register(), false);
  assert.match(logs[0]!, /answered 429; trying again in 600 s/);
  assert.equal(await r.register(), false);
  assert.equal(await r.register(), true);
  assert.deepEqual(timers, [{ ms: 600_000, cancelled: true }, { ms: 600_000, cancelled: true }]);
  r.stop();
});

test('doorWatch and hostRegistrar attach a default AbortSignal to outbound fetches', async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const wDefault = doorWatch({
    doorUrl: DOOR_URL,
    log: () => undefined,
    fetch: (async (_u: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return Response.json({ payer: PAYER });
    }) as typeof fetch,
  });
  await wDefault.refresh();
  wDefault.stop();

  const rDefault = hostRegistrar({
    doorUrl: DOOR_URL,
    hostUrl: 'https://host.example',
    log: () => undefined,
    fetch: (async (_u: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response('{}', { status: 202 });
    }) as typeof fetch,
  });
  await rDefault.register();
  rDefault.stop();

  assert.equal(signals.length, 2);
  assert.ok(signals[0] instanceof AbortSignal, 'doorWatch passes a default AbortSignal');
  assert.ok(signals[1] instanceof AbortSignal, 'hostRegistrar passes a default AbortSignal');
});

test('doorWatch and hostRegistrar time out a door that accepts but never finishes answering', async (t) => {
  // On a busy machine a door that does answer needs its time too, and what gives up after `LIMIT` may be late.
  const [LIMIT, LATE] = [1_000, 10_000];
  let mode: 'ok' | 'hang-headers' | 'hang-body' = 'hang-headers';
  const sockets = new Set<Socket>();
  const srv = createServer((req, res) => {
    if (mode === 'ok' && req.url === '/v1/door') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ payer: PAYER }));
      return;
    }
    if (mode === 'hang-body') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
      res.write('{"payer":');
    }
    // Leave the request open without ending so only a client timeout unblocks the call.
  });
  srv.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    await new Promise<void>((res) => srv.close(() => res()));
  });
  const doorUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

  const within = async <T>(p: Promise<T>, ms: number): Promise<T | 'hung'> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<'hung'>((res) => {
          timer = setTimeout(() => res('hung'), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const watchLogs: string[] = [];
  const w = doorWatch({ doorUrl, timeoutMs: LIMIT, log: (m) => watchLogs.push(m) });
  assert.notEqual(await within(w.refresh(), LATE), 'hung', 'boot refresh returns instead of hanging when door never sends headers');
  assert.equal(w.door(), undefined);
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes('keeping none')));

  mode = 'ok';
  await w.refresh();
  assert.equal(w.door(), PAYER);

  mode = 'hang-body';
  watchLogs.length = 0;
  assert.notEqual(await within(w.refresh(), LATE), 'hung', 'refresh returns when door stalls mid-body after 200 headers');
  assert.equal(w.door(), PAYER, 'stalled body keeps last good payer');
  assert.ok(watchLogs.some((m) => m.includes('unreachable') && m.includes(`keeping ${PAYER}`)));
  w.stop();

  mode = 'hang-headers';
  const regLogs: string[] = [];
  const retries: number[] = [];
  const r = hostRegistrar({
    doorUrl,
    hostUrl: 'https://host.example',
    timeoutMs: LIMIT,
    log: (m) => regLogs.push(m),
    schedule: (_fn, ms) => {
      retries.push(ms);
      return () => undefined;
    },
  });
  assert.equal(await within(r.register(), LATE), false, 'register times out and resolves false instead of hanging');
  assert.deepEqual(retries, [60_000], 'timed-out registration still schedules the 1-minute retry');
  assert.ok(regLogs.some((m) => m.includes(`register with ${doorUrl} failed:`)));
  r.stop();
});
