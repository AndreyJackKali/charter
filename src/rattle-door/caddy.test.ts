// The two servers behind Caddy with deploy/door/Caddy.snippet: which of them a request goes to, and that a visitor gets a page while the one in Rattle is stopped,
// frozen, full, or not there.
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { connect as connectTwo } from 'node:http2';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { coreRunsHere } from '../door/test-core.js';
import { caddy, freePort } from '../rattle-base/serve.js';
import { everyFile, filesOf } from './compare.js';
import { folder, ran, REAL, startDoor, startPages, stopFirst, website, type Running } from './programs.js';

const skip = coreRunsHere() || (caddy() ? false : 'there is no caddy in PATH or CADDY');
const SNIPPET = readFileSync(new URL('../../deploy/door/Caddy.snippet', import.meta.url), 'utf8');
const [MAIN, RENT] = ['charterhome.dev', 'rent.charterhome.dev'] as const;
/** A line of the snippet that begins a site: its names. */
const SITE = /^[a-z0-9].*\{$/;
const namesOf = (line: string): string[] => line.slice(0, -2).split(', ');
/** The old names, for callers that still use them. */
const ALIASES = SNIPPET.split('\n').filter((line) => SITE.test(line)).flatMap(namesOf).filter((name) => name !== MAIN && name !== RENT);

type Until = Pick<TestContext, 'after'>;

const atTheEnd: (() => unknown)[] = [];
after(async () => { for (const stop of atTheEnd) await stop(); });
const file: Until = { after: (stop) => void atTheEnd.push(stop as () => unknown) };
let built: Promise<string> | undefined;
const site = (): Promise<string> => (built ??= website(file));

/** The snippet as it is, but on this port and without TLS, and with these addresses for the two names. */
function snippetOn(port: number, pages: string, door: string): string {
  const put = (text: string, from: RegExp, to: string): string => {
    assert.match(text, from);
    return text.replace(from, to);
  };
  const lines = put(SNIPPET, /charter-pages:3702/g, pages).replace(/charter-door:3701/g, door).split('\n');
  return lines.map((line) => (SITE.test(line) ? `${namesOf(line).map((name) => `http://${name}:${port}`).join(', ')} {\n\tbind 127.0.0.1` : line)).join('\n');
}

/** Caddy before these two, until the end of the test. */
async function startCaddy(t: Until, pages: string, door: string): Promise<number> {
  const [port, dir] = [await freePort(), folder(t)];
  // h2c, so that a test can have many requests on one connection, as browsers have over TLS.
  writeFileSync(join(dir, 'Caddyfile'), `{\n\tadmin off\n\tauto_https off\n\tpersist_config off\n\tservers {\n\t\tprotocols h1 h2c\n\t}\n}\n${snippetOn(port, pages, door)}`);
  const child = spawn(caddy()!, ['run', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile'], { stdio: ['ignore', 'ignore', 'pipe'], env: { HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir } });
  let said = '';
  child.stderr.on('data', (part: Buffer) => { said += part.toString(); });
  const ended = once(child, 'close');
  // It writes to its folder while it runs.
  stopFirst(t, async () => {
    child.kill('SIGKILL');
    await ended;
  });
  for (let n = 0; ; n++) {
    const isOpen = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); }).on('error', () => resolve(false));
    });
    if (isOpen) return port;
    if (n === 200 || child.exitCode !== null) throw new Error(`Caddy does not listen: ${said}`);
    await sleep(50);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The door's stand-in. It says that it is the door, and what it was asked, once it has the whole request, and after this time. An answer before the end of a body that is too long
 * could reach the visitor in the place of Caddy's 413. */
async function standIn(t: Until, ms = 0): Promise<string> {
  const server = createServer(async (req, res) => {
    req.resume();
    const isWhole = await new Promise<boolean>((resolve) => { req.on('end', () => resolve(true)).on('close', () => resolve(false)); });
    if (!isWhole) return;
    if (ms > 0) await sleep(ms);
    res.writeHead(200, { 'content-type': 'text/plain', 'x-who': 'door', 'x-asked': `${req.method} ${req.url}`, server: 'door' }).end('the door');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

interface Got {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  ms: number;
}

/** Asks Caddy, on a connection of its own. It fails if the answer is cut off. */
function ask(port: number, method: string, path: string, { host = MAIN, headers = {}, body, localAddress }: { host?: string; headers?: Record<string, string>; body?: string; localAddress?: string } = {}): Promise<Got> {
  const from = performance.now();
  return new Promise((resolve, reject) => {
    const req = request({ port, host: '127.0.0.1', method, path, agent: false, localAddress, headers: { host, ...(body === undefined || headers['transfer-encoding'] ? {} : { 'content-length': body.length }), ...headers }, timeout: 20_000 }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part: Buffer) => parts.push(part));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts), ms: performance.now() - from }));
    });
    req.on('timeout', () => req.destroy(new Error(`${method} ${path}: nothing for 20 s`)));
    req.on('error', reject);
    req.end(body);
  });
}

const isDoor = (it: Got): boolean => it.headers['x-who'] === 'door';

interface All {
  port: number;
  dir: string;
  door: string;
  pages: Awaited<ReturnType<typeof startPages>>;
}

async function start(t: Until): Promise<All> {
  const dir = await site();
  const [door, pages] = await Promise.all([standIn(t), startPages(t, { CHARTER_PAGES_DIR: dir, CHARTER_RATTLE_PAGE: 'on' })]);
  return { port: await startCaddy(t, `127.0.0.1:${pages.port}`, door), dir, door, pages };
}

/** Takes every place that the pages program has, with clients who say nothing. It cuts them off after 10 seconds. */
async function fill(t: Until, port: number): Promise<Socket[]> {
  const held = Array.from({ length: REAL.connections }, () => connect(port, '127.0.0.1').on('error', () => {}));
  t.after(() => { for (const socket of held) socket.destroy(); });
  await Promise.all(held.map((socket) => once(socket, 'connect')));
  for (let n = 0; n < 100; n++) if (await isFull(port)) return held;
  throw new Error('the program is not full');
}

/** Whether one more is closed at once. */
async function isFull(port: number): Promise<boolean> {
  const more = connect(port, '127.0.0.1').on('error', () => {});
  const isClosed = await Promise.race([once(more, 'close').then(() => true), sleep(100).then(() => false)]);
  more.destroy();
  return isClosed;
}

/** The three kinds of request that the pages program has, with what it says to each. */
const KINDS: [method: string, path: string, status: number][] = [['GET', '/agents', 200], ['HEAD', '/agents', 200], ['OPTIONS', '/v1/rattle-checks', 204]];

test('pages come from the Rattle program', { skip }, async (t) => {
  const { port, dir } = await start(t);
  const bytes = (name: string): Buffer => readFileSync(join(dir, name));
  assert.equal(ALIASES.length, 2);
  for (const [host, path, name] of [
    [MAIN, '/', 'home.html'], [RENT, '/', 'index.html'], ...ALIASES.map((alias) => [alias, '/', 'index.html'] as const), [MAIN, '/agents', 'agents.html'], [RENT, '/agents', 'agents.html'], [MAIN, '/app.js', 'app.js'], [MAIN, '/allow', 'allow.html'],
    [MAIN, '/.well-known/x402list.txt', 'well-known/x402list.txt'],
  ] as const) {
    const it = await ask(port, 'GET', path, { host });
    assert.deepEqual([it.status, isDoor(it)], [200, false], `${host}${path}`);
    assert.ok(it.body.equals(bytes(name)), `${host}${path} is ${name}`);
    const head = await ask(port, 'HEAD', path, { host });
    assert.deepEqual([head.status, isDoor(head), head.headers['content-length'], head.body.length], [200, false, String(statSync(join(dir, name)).size), 0]);
  }
  const checks = await ask(port, 'GET', '/v1/rattle-checks');
  assert.deepEqual([checks.status, isDoor(checks)], [200, false]);
  assert.ok(Array.isArray(JSON.parse(checks.body.toString())));
  const options = await ask(port, 'OPTIONS', '/v1/rattle-checks');
  assert.deepEqual([options.status, isDoor(options), options.headers['access-control-allow-origin']], [204, false, '*']);
  const none = await ask(port, 'GET', '/nothing');
  assert.deepEqual([none.status, isDoor(none)], [404, false]);
});

test('the API stays with the door', { skip }, async (t) => {
  const { port } = await start(t);
  const paths = ['/v1/offers', '/V1/offers', '/v1', '/v1/', '/mcp', '/mcp/', '/MCP', '/openapi.json', '/openapi.json/', '/moltbook', '/moltbook/', '/v1/leases/abc?a=b', '//v1/offers', '/v1%2foffers', '/%76%31/offers', '/v1/rattle-checks/', '/v1/rattle-checks/x', '/./mcp'];
  for (const host of [MAIN, RENT]) {
    for (const path of paths) {
      const it = await ask(port, 'GET', path, { host });
      assert.deepEqual([it.status, it.headers['x-asked']], [200, `GET ${path}`], `${host}${path}`);
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']) {
      for (const path of ['/', '/agents', '/v1/rent', '/mcp']) {
        const it = await ask(port, method, path, { host });
        assert.deepEqual([it.status, it.headers['x-asked']], [200, `${method} ${host === MAIN && path === '/' ? '/home' : path}`]);
      }
    }
  }
  assert.ok(isDoor(await ask(port, 'POST', '/v1/rattle-checks')));
});

test('the pages program is stopped: every page still comes, from the door', { skip }, async (t) => {
  const { port, dir, pages } = await start(t);
  assert.ok(!isDoor(await ask(port, 'GET', '/agents')));
  await pages.stop();
  const times: number[] = [];
  for (const [method, path] of [...KINDS, ...everyFile(filesOf(dir)).map((path) => ['GET', path] as const)]) {
    const it = await ask(port, method, path);
    assert.deepEqual([it.status, isDoor(it)], [200, true], `${method} ${path}`);
    times.push(it.ms);
  }
  // The landing page is /home at the door, on the one name only.
  assert.equal((await ask(port, 'GET', '/')).headers['x-asked'], 'GET /home');
  assert.equal((await ask(port, 'GET', '/', { host: RENT })).headers['x-asked'], 'GET /');
  assert.equal((await ask(port, 'GET', '/agents?a=%2f')).headers['x-asked'], 'GET /agents?a=%2f');
  t.diagnostic(`the first waits ${Math.round(times[0]!)} ms, of the ${times.length - 1} after it the slowest ${Math.round(Math.max(...times.slice(1)))} ms`);
  assert.ok(times[0]! < 1_000, String(times[0]));
});

test('the pages program is not there and the door is slow: each page still comes, as it would from the door alone', { skip }, async (t) => {
  const port = await startCaddy(t, `127.0.0.1:${await freePort()}`, await standIn(t, 2_500));
  for (let round = 0; round < 2; round++) {
    const all = await Promise.all([...KINDS, ...KINDS].map(([method, path]) => ask(port, method, path)));
    assert.deepEqual(all.map((it) => it.status), all.map(() => 200));
  }
});

test('the pages program is not there when Caddy starts: a page comes from the door', { skip }, async (t) => {
  const door = await standIn(t);
  // One that nobody listens on, and a name that nobody has.
  for (const pages of [`127.0.0.1:${await freePort()}`, 'charter-pages.invalid:3702']) {
    for (const [method, path] of KINDS) {
      const it = await ask(await startCaddy(t, pages, door), method, path);
      assert.deepEqual([it.status, isDoor(it)], [200, true], `${pages} ${method}`);
      t.diagnostic(`${pages}: ${method} waits ${Math.round(it.ms)} ms`);
      assert.ok(it.ms < 2_000);
    }
  }
});

for (const [method, path, status] of KINDS) {
  test(`the pages program is full: ${method} gets the door's answer`, { skip }, async (t) => {
    const { port, pages } = await start(t);
    const held = await fill(t, pages.port);
    const it = await ask(port, method, path);
    assert.deepEqual([it.status, isDoor(it)], [200, true]);
    t.diagnostic(`it waits ${Math.round(it.ms)} ms`);
    assert.ok(it.ms < 1_000);
    for (const socket of held) socket.destroy();
    await backTo(port, 15_000, method, path, status);
  });

  test(`the pages program is frozen: ${method} gets the door's answer within 4 seconds, and later that of the program again`, { skip }, async (t) => {
    const { port, pages } = await start(t);
    // One that Caddy has a connection to already, and then one without.
    await ask(port, method, path);
    await freeze(pages.pid);
    const it = await ask(port, method, path);
    assert.deepEqual([it.status, isDoor(it)], [200, true]);
    const next = await ask(port, method, path);
    t.diagnostic(`it waits ${Math.round(it.ms)} ms, the next ${Math.round(next.ms)} ms`);
    assert.ok(it.ms < 4_000 && next.ms < 1_000);
    process.kill(pages.pid, 'SIGCONT');
    await backTo(port, 15_000, method, path, status);
  });
}

// Behind Caddy is the door itself here (`doorApp`), with no host, no facilitator and no Base. So it reads the head and the body of the tick, looks for the lease, and says that it has none:
// the times are of the way there and back, and of its own work, not of a payment.
test('slow visitors hold the pages program and hundreds more ask: a tick at the door takes less than 25 ms more, in the middle', { skip }, async (t) => {
  const env = { CHARTER_PAGES_DIR: await site(), CHARTER_RATTLE_PAGE: 'on' };
  const [door, pages] = await Promise.all([startDoor(t, env, () => {}), startPages(t, env)]);
  const port = await startCaddy(t, `127.0.0.1:${pages.port}`, `127.0.0.1:${door.port}`);
  // Each from an address of its own, as the door limits how many one may send.
  const ticks = async (): Promise<{ median: number; slowest: number }> => {
    const all: number[] = [];
    for (let index = 1; index <= 200; index++) {
      const it = await ask(port, 'POST', `/v1/leases/${'a'.repeat(32)}/ticks`, { headers: { 'content-type': 'application/json', 'x-payment': 'e30='.repeat(200) }, body: JSON.stringify({ index }), localAddress: `127.0.1.${index}` });
      assert.deepEqual([it.status, JSON.parse(it.body.toString()).error], [404, 'not_found']);
      all.push(it.ms);
    }
    all.sort((a, b) => a - b);
    return { median: all[100]!, slowest: all.at(-1)! };
  };
  await ticks();
  const quiet = await ticks();
  await fill(t, pages.port);
  // These come by Caddy, which asks the door for them. They ask for the largest file and read nothing.
  const visitors = Array.from({ length: 300 }, () => connect(port, '127.0.0.1').on('error', () => {}));
  t.after(() => { for (const socket of visitors) socket.destroy(); });
  await Promise.all(visitors.map((socket) => once(socket, 'connect')));
  // 'readable' comes with the first bytes and takes no more than a buffer of them: each one has its answer under way before the ticks.
  const begun = visitors.map((socket) => once(socket, 'readable'));
  for (const socket of visitors) socket.write(`GET /allow.js HTTP/1.1\r\nHost: ${MAIN}\r\n\r\n`);
  await Promise.all(begun);
  const crowd = await ticks();
  assert.ok(await isFull(pages.port), 'the places were not taken to the end');
  t.diagnostic(`200 ticks: ${quiet.median.toFixed(1)} ms in the middle and ${quiet.slowest.toFixed(1)} at most when it is quiet, ${crowd.median.toFixed(1)} and ${crowd.slowest.toFixed(1)} with the crowd`);
  assert.ok(crowd.median < quiet.median + 25, `${crowd.median} ms, and ${quiet.median} when it is quiet`);
});

/** Stops the program, and waits until each of its threads has stopped: one that has not yet could begin an answer, and the rest of that would not come. */
async function freeze(pid: number): Promise<void> {
  process.kill(pid, 'SIGSTOP');
  const isStopped = (thread: string): boolean => / \(.*\) T /.test(readFileSync(`/proc/${pid}/task/${thread}/stat`, 'utf8'));
  for (let n = 0; !readdirSync(`/proc/${pid}/task`).every(isStopped); n++) {
    assert.ok(n < 500, 'the program did not stop');
    await sleep(10);
  }
}

/** Waits until the pages program answers this again. */
async function backTo(port: number, limit: number, method: string, path: string, status: number): Promise<void> {
  const from = performance.now();
  for (;;) {
    const it = await ask(port, method, path);
    if (!isDoor(it)) return assert.equal(it.status, status);
    assert.equal(it.status, 200);
    assert.ok(performance.now() - from < limit, `not used again within ${limit} ms`);
    await sleep(100);
  }
}

test('the pages program is killed in the middle of many requests: each gets a page', { skip, timeout: 60_000 }, async (t) => {
  const { port, dir, pages } = await start(t);
  const size = statSync(join(dir, 'agents.html')).size;
  const came = { pages: 0, door: 0, cut: 0 };
  let isOver = false;
  const visitors = Promise.all(Array.from({ length: 60 }, async (_, i) => {
    for (let n = i; !isOver; n++) {
      const [method, path] = KINDS[n % 3]!;
      try {
        const it = await ask(port, method, path);
        assert.ok(it.status === 200 || it.status === 204, `${method}: ${it.status}`);
        if (isDoor(it)) came.door++;
        else {
          came.pages++;
          if (method === 'GET') assert.equal(it.body.length, size);
        }
      } catch (error) {
        // An answer that had begun can't be begun again by another server.
        if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') throw error;
        came.cut++;
      }
    }
  }));
  await sleep(1_000);
  assert.ok(came.pages > 100 && came.door === 0, JSON.stringify(came));
  await pages.stop();
  await sleep(1_000);
  isOver = true;
  await visitors;
  t.diagnostic(JSON.stringify(came));
  assert.ok(came.door > 100 && came.cut <= 5, JSON.stringify(came));
});

/** The connections that a server on this port of 127.0.0.1 has open. */
const openAt = (port: number): number => {
  const mine = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return readFileSync('/proc/net/tcp', 'utf8').split('\n').map((line) => line.trim().split(/\s+/)).filter((it) => it[1]?.endsWith(mine) && it[3] === '01').length;
};

/** Sends these bytes to Caddy, and hangs up a little later. */
async function throwAt(port: number, bytes: string): Promise<void> {
  const socket = connect(port, '127.0.0.1').on('error', () => {});
  socket.resume().write(bytes, 'latin1');
  await sleep(150);
  socket.destroy();
}

/** The same with HTTP/2: a GET whose body begins with `part`, and then is ended, or taken back. */
async function throwTwo(port: number, headers: Record<string, string>, part: string, isEnded: boolean): Promise<void> {
  const session = connectTwo(`http://127.0.0.1:${port}`).on('error', () => {});
  const stream = session.request({ ':method': 'GET', ':path': '/agents', ':authority': `${MAIN}:${port}`, ...headers }, { endStream: false }).on('error', () => {});
  stream.resume().write(part);
  await sleep(isEnded ? 0 : 50);
  if (isEnded) stream.end();
  else stream.close(8);
  await sleep(150);
  session.destroy();
}

test('no request of a visitor, however odd, has Caddy pass over the program or the door for the others', { skip, timeout: 240_000 }, async (t) => {
  const { port, dir, pages } = await start(t);
  const head = (...lines: string[]): string => [`GET /agents HTTP/1.1`, `Host: ${MAIN}`, ...lines, '', ''].join('\r\n');
  const odd: [name: string, () => Promise<void>][] = [
    ['a body', () => throwAt(port, `${head('Content-Length: 1')}x`)],
    ['a body that does not come', () => throwAt(port, head('Content-Length: 5'))],
    ['a body that is cut off', () => throwAt(port, `${head('Content-Length: 5')}x`)],
    ['a body in chunks', () => throwAt(port, `${head('Transfer-Encoding: chunked')}1\r\nx\r\n0\r\n\r\n`)],
    ['a chunk that is none', () => throwAt(port, `${head('Transfer-Encoding: chunked')}zz\r\n`)],
    ['chunks that are cut off', () => throwAt(port, `${head('Transfer-Encoding: chunked')}5\r\nx`)],
    ['Expect', () => throwAt(port, head('Expect: 100-continue'))],
    ['Expect, with a body', () => throwAt(port, head('Expect: 100-continue', 'Content-Length: 5'))],
    ['Upgrade', () => throwAt(port, head('Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA=='))],
    ['a long head', () => throwAt(port, head(`X-Long: ${'x'.repeat(40_000)}`))],
    ['bytes over 0x7f', () => throwAt(port, head('X-Odd: \xe9\xff\t.'))],
    ['a visitor who has gone at once', async () => { connect(port, '127.0.0.1').on('error', () => {}).end(head()).destroySoon(); await sleep(150); }],
    ['HTTP/2: a body', () => throwTwo(port, {}, 'x', true)],
    ['HTTP/2: a body that is taken back', () => throwTwo(port, {}, 'x', false)],
    ['HTTP/2: a body with its length', () => throwTwo(port, { 'content-length': '1' }, 'x', true)],
    ['HTTP/2: a body longer than its length', () => throwTwo(port, { 'content-length': '1' }, 'xxxx', true)],
    ['HTTP/2: a body shorter than its length', () => throwTwo(port, { 'content-length': '5' }, 'x', true)],
    ['HTTP/2: a body with its length that is taken back', () => throwTwo(port, { 'content-length': '5' }, 'x', false)],
  ];
  const size = statSync(join(dir, 'agents.html')).size;
  const wrong: string[] = [];
  for (const [name, send] of odd) {
    await send();
    const it = await ask(port, 'GET', '/agents');
    if (it.status !== 200 || isDoor(it) || it.body.length !== size) { wrong.push(`${name}: ${it.status} from ${isDoor(it) ? 'the door' : 'nobody'}`); await sleep(10_500); }
  }
  await pages.stop();
  for (const [name, send] of odd) {
    await Promise.all(Array.from({ length: 3 }, send));
    const it = await ask(port, 'GET', '/agents');
    if (it.status !== 200) { wrong.push(`${name}, with the program stopped: ${it.status}`); await sleep(10_500); }
  }
  assert.deepEqual(wrong, []);
});

test('a GET with a body goes to the door, as before', { skip }, async (t) => {
  const { port } = await start(t);
  assert.ok(isDoor(await ask(port, 'GET', '/agents', { body: 'x' })));
  assert.ok(isDoor(await ask(port, 'GET', '/v1/rattle-checks', { headers: { 'transfer-encoding': 'chunked' }, body: 'x' })));
});

test('after a crowd, the connections that Caddy keeps leave the pages program most of its places', { skip }, async (t) => {
  const { port, pages } = await start(t);
  for (let round = 0; round < 3; round++) {
    for (const host of [MAIN, RENT]) {
      for (const path of ['/allow.js', '/v1/rattle-checks']) {
        const all = await Promise.all(Array.from({ length: 100 }, () => ask(port, 'GET', path, { host })));
        assert.ok(all.every((it) => it.status === 200));
      }
    }
  }
  await sleep(500);
  const open = openAt(pages.port);
  t.diagnostic(`${open} connections are kept`);
  assert.ok(open > 0 && open <= 40, String(open));
  assert.equal((await ran(['health', String(pages.port)], {})).status, 0);
});

test('one visitor with 200 requests at once, who reads nothing: others get their pages', { skip }, async (t) => {
  const { port, pages } = await start(t);
  const session = connectTwo(`http://127.0.0.1:${port}`, { settings: { initialWindowSize: 0 } });
  t.after(() => session.destroy());
  await once(session, 'connect');
  for (let i = 0; i < 200; i++) session.request({ ':path': '/allow.js', ':authority': `${MAIN}:${port}` }).on('error', () => {});
  await sleep(1_500);
  t.diagnostic(`the program has ${openAt(pages.port)} connections`);
  for (const [method, path] of KINDS) {
    const it = await ask(port, method, path);
    assert.ok(it.status === 200 || it.status === 204, `${method}: ${it.status}`);
    t.diagnostic(`${method} from ${isDoor(it) ? 'the door' : 'the program'} after ${Math.round(it.ms)} ms`);
    assert.ok(it.ms < 4_000);
  }
});

test('the headers that Caddy adds are on pages and API as before', { skip }, async (t) => {
  const { port, pages } = await start(t);
  const policy = (sources: string): string => `default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'${sources}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`;
  const usual = policy('');
  const allow = policy(' https://keys.coinbase.com https://rpc.wallet.coinbase.com https://chain-proxy.wallet.coinbase.com https://mainnet.base.org');
  const residents = policy(' https:');
  const look = async (door: boolean): Promise<void> => {
    for (const host of [MAIN, RENT]) {
      for (const [path, wanted, isApi] of [
        ['/', usual, false], ['/agents', usual, false], ['/app.js', usual, false], ['/nothing', usual, false], ['/v1/rattle-checks', usual, false], ['/v1/offers', usual, true], ['/mcp', usual, true],
        ['/allow', allow, false], ['/allow.html', allow, false], ['/allow.js', allow, false], ['/residents', residents, false], ['/residents.html', residents, false], ['/residents.js', residents, false],
      ] as const) {
        const it = await ask(port, 'GET', path, { host });
        assert.equal(isDoor(it), isApi || door, path);
        assert.deepEqual(
          ['content-security-policy', 'strict-transport-security', 'x-content-type-options', 'referrer-policy', 'permissions-policy', 'server'].map((name) => it.headers[name]),
          [wanted, 'max-age=31536000; includeSubDomains', 'nosniff', 'strict-origin-when-cross-origin', 'camera=(), microphone=(), geolocation=()', undefined], `${host}${path}`);
      }
    }
  };
  await look(false);
  // The limit of a body is still before both.
  assert.equal((await ask(port, 'POST', '/v1/rent', { body: 'x'.repeat(64_001) })).status, 413);
  await pages.stop();
  await look(true);
});

test('an error of the door stays what it was: a 502 for the API, and nothing is asked twice', { skip }, async (t) => {
  const pages = await startPages(t, { CHARTER_PAGES_DIR: await site() });
  const asked: string[] = [];
  const server = createServer((req, res) => { asked.push(`${req.method} ${req.url}`); if (req.url === '/v1/answers') res.writeHead(503, { 'x-who': 'door' }).end('mine'); else res.destroy(); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const port = await startCaddy(t, `127.0.0.1:${pages.port}`, `127.0.0.1:${(server.address() as AddressInfo).port}`);
  for (const [method, path] of [['GET', '/v1/offers'], ['POST', '/v1/rent'], ['GET', '/mcp'], ['POST', '/']] as const) {
    asked.length = 0;
    const it = await ask(port, method, path);
    assert.deepEqual([it.status, it.body.length, asked.length], [502, 0, 1], path);
    assert.match(String(it.headers['content-security-policy']), /connect-src 'self';/);
  }
  const own = await ask(port, 'GET', '/v1/answers');
  assert.deepEqual([own.status, own.body.toString()], [503, 'mine']);
});

test('a visitor sees no difference between the program and the door in TypeScript', { skip }, async (t) => {
  const dir = await site();
  const env = { CHARTER_PAGES_DIR: dir, CHARTER_RATTLE_PAGE: 'on' };
  const [door, pages]: Running[] = await Promise.all([startDoor(t, env), startPages(t, env)]);
  const [at, away] = [`127.0.0.1:${door!.port}`, `127.0.0.1:${pages!.port}`];
  const [withPages, without] = [await startCaddy(t, away, at), await startCaddy(t, `127.0.0.1:${await freePort()}`, at)];
  const seen = async (port: number, path: string, encoding: string, tag?: string): Promise<unknown> => {
    const { status, headers: { date: _, connection: __, 'keep-alive': ___, via: ____, ...headers }, body } = await ask(port, 'GET', path, { headers: { 'accept-encoding': encoding, ...(tag ? { 'if-none-match': tag } : {}) } });
    return { status, headers, body: body.toString('base64') };
  };
  for (const path of [...everyFile(filesOf(dir)), '/nothing', '/fonts', '/fonts/']) {
    for (const encoding of ['identity', 'gzip', 'zstd, gzip']) {
      const one = await seen(withPages, path, encoding) as { headers: IncomingHttpHeaders };
      assert.deepEqual(one, await seen(without, path, encoding), `${path} ${encoding}`);
      const tag = one.headers.etag;
      if (tag) assert.deepEqual(await seen(withPages, path, encoding, tag), await seen(without, path, encoding, tag), `${path} ${encoding} again`);
    }
  }
});
