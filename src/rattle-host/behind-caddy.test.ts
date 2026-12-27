// The whole host behind Caddy 2.10.2, with the site that install-host.sh writes for it: strangers whose requests do not end, or who do not read their
// answers, can't keep the door out.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type ClientHttp2Session, type IncomingHttpHeaders } from 'node:http2';
import { connect as connectTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signDoorRequest } from '../door-auth.js';
import { coreRunsHere } from '../door/test-core.js';
import { fetchJob, homeJob, pythonJob, rattleJob } from '../jobs.js';
import { crateProblem, MAX_RATTLE_BYTES } from '../rattle-crate.js';
import { caddy, freePort } from '../rattle-base/serve.js';
import { KEYS } from './leases.js';
import { DOOR, ORIGIN } from './programs.js';
import { World } from './world.js';

const skip = coreRunsHere() || (caddy() ? false : 'there is no caddy in PATH or CADDY');
/** The most bytes that either host reads of a body. */
const MOST = 160 * 1024;

const read = (name: string): string => readFileSync(new URL(`../../deploy/host/${name}`, import.meta.url), 'utf8');

/** The site that install-host.sh writes for the host, with its variables. */
function siteOf(): string {
  const script = read('install-host.sh');
  const site = script.slice(script.indexOf('\n$HOST_NAME {') + 1).split('\nCADDY\n')[0]!;
  assert.match(site, /^\$HOST_NAME \{[^]*reverse_proxy 127\.0\.0\.1:\$HOST_PORT/);
  return site;
}

/** A host with a paid home, and Caddy before it. The door goes through Caddy from then on. `change` is made in the site. */
async function behindCaddy(t: TestContext, change: (site: string) => string = (it) => it): Promise<{ w: World; id: string; session: ClientHttp2Session; hostPort: number }> {
  const w = await World.make(t, { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '4' });
  await w.start('ours');
  const { json } = await w.open(homeJob(KEYS[0]!));
  assert.equal((await w.tick(json.leaseId, 0)).status, 200, w.errors);

  const hostPort = w.port;
  const [port, dir] = [await freePort(), mkdtempSync(join(tmpdir(), 'host-caddy-'))];
  // With no TLS, so that no certificate is made.
  writeFileSync(join(dir, 'Caddyfile'), `{
  admin off
  auto_https off
  persist_config off
  servers {
    protocols h1 h2c
  }
}
${change(siteOf()).replace('$HOST_NAME {', `http://127.0.0.1:${port} {\n\tbind 127.0.0.1`).replace('$HOST_PORT', String(w.port))}
`);
  const child = spawn(caddy()!, ['run', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile'], { stdio: 'ignore', env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir } });
  const ended = once(child, 'close');
  // It writes to its folder while it runs, so that goes once it has ended.
  t.after(async () => {
    child.kill('SIGKILL');
    await ended;
    rmSync(dir, { recursive: true, force: true });
  });
  // `World` calls the port that this names, so from here on `w.port` is Caddy's.
  w.env.CHARTER_HOST_PORT = String(port);
  await w.until('Caddy answers', () => fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.ok, () => false));
  const session = connect(`http://127.0.0.1:${port}`, { settings: { initialWindowSize: 0 } });
  t.after(() => session.destroy());
  await once(session, 'connect');
  return { w, id: json.leaseId as string, session, hostPort };
}

/** Headers in the form of the door's, which anybody can make. */
const FORM = { 'x-charter-door-sig': `0x${'11'.repeat(64)}1b`, 'x-charter-door-ts': String(Date.now()) };

/** `n` requests on one connection, each of which holds back the last byte of its body. */
function hold(session: ClientHttp2Session, n: number, size: number, hasLength: boolean) {
  const all = Array.from({ length: n }, () => {
    const stream = session.request({ ':method': 'POST', ':path': '/v1/leases', 'content-type': 'application/json', ...FORM, ...(hasLength ? { 'content-length': size } : {}) });
    stream.on('error', () => {});
    stream.write(Buffer.alloc(size - 1, ' '));
    const it = { stream, status: 0 };
    stream.on('response', (headers: IncomingHttpHeaders & { ':status'?: number }) => { it.status = headers[':status']!; });
    return it;
  });
  return all;
}

/**
 * A paid tick that strangers did not keep out. Without `request_buffers` in the site they take every place of the host, and this is a 503 for "capacity" at once. The time is for a tick that
 * would wait for them. It has room, as a machine with much else to do has taken 3.8 s for one that nobody kept out.
 */
async function paidTick(w: World, id: string, index: number, what: string): Promise<void> {
  const from = performance.now();
  const { status, json } = await w.tick(id, index);
  const ms = Math.round(performance.now() - from);
  assert.equal(status, 200, `${what}: ${JSON.stringify(json)}`);
  assert.ok(ms < 8_000, `${what}: ${ms} ms`);
}

test('strangers with 200 requests that do not end keep no tick of the door out', { skip, timeout: 120_000 }, async (t) => {
  const { w, id, session } = await behindCaddy(t);
  const sizes: Array<[number, boolean]> = [[2, true], [2, false], [MOST, true], [MOST, false], [MOST + 1, true], [MOST + 1, false]];
  for (const [i, [size, hasLength]] of sizes.entries()) {
    const held = hold(session, 200, size, hasLength);
    await new Promise((resolve) => { setTimeout(resolve, 1_500); });
    await paidTick(w, id, i + 1, `bodies of ${size} bytes, ${hasLength ? 'with' : 'without'} a length`);
    // None was given up, and once one ends it is answered.
    assert.deepEqual(new Set(held.map((it) => it.status)), new Set([0]));
    held[0]!.stream.end(' ');
    await w.until('it is answered', () => held[0]!.status === (size > MOST ? 413 : 400));
    for (const { stream } of held) stream.destroy();
  }
  // Longer than any that the host reads. Some of them wait on this connection, whose window the others have filled.
  for (const [i, hasLength] of [true, false].entries()) {
    const held = hold(session, 200, MOST + 2, hasLength);
    await w.until('one is refused', () => held.some((it) => it.status === 413));
    await new Promise((resolve) => { setTimeout(resolve, 1_000); });
    await paidTick(w, id, sizes.length + 1 + i, `bodies that are too long, ${hasLength ? 'with' : 'without'} a length`);
    assert.ok(held.every((it) => it.status === 0 || it.status === 413));
    for (const { stream } of held) stream.destroy();
  }
});

/** The connections that a server on this port of 127.0.0.1 has open, from its own side. */
const openAt = (port: number): number => {
  const mine = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return readFileSync('/proc/net/tcp', 'utf8').split('\n').map((line) => line.trim().split(/\s+/)).filter((it) => it[1]?.endsWith(mine) && it[3] === '01').length;
};

test('strangers with 200 connections of HTTP/1.1 whose bodies do not end for over a minute keep no tick of the door out', { skip, timeout: 150_000 }, async (t) => {
  const { w, id, hostPort } = await behindCaddy(t);
  const from = performance.now();
  const now = (): number => (performance.now() - from) / 1_000;
  const headers = Object.entries(FORM).map(([name, value]) => `${name}: ${value}\r\n`).join('');
  const held = Array.from({ length: 200 }, () => {
    const socket = connectTcp(Number(w.env.CHARTER_HOST_PORT), '127.0.0.1');
    const it = { socket, isOpen: false, answer: '', answeredAt: 0, closedAt: 0 };
    socket.on('error', () => {});
    socket.on('connect', () => { it.isOpen = true; socket.write(`POST /v1/leases HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n${headers}Content-Length: 1000\r\n\r\n${' '.repeat(999)}`); });
    socket.on('data', (bytes) => { it.answeredAt ||= now(); it.answer += bytes.toString('latin1'); });
    socket.on('close', () => { it.closedAt = now(); });
    return it;
  });
  t.after(() => { for (const { socket } of held) socket.destroy(); });
  await w.until('all are connected', () => held.every((it) => it.isOpen));

  let most = 0;
  const looks = setInterval(() => { most = Math.max(most, openAt(hostPort)); }, 100);
  t.after(() => clearInterval(looks));
  for (const [i, at] of [2, 20, 29, 31, 40, 65].entries()) {
    await new Promise((resolve) => { setTimeout(resolve, at * 1_000 - now() * 1_000); });
    const [open, before] = [openAt(hostPort), performance.now()];
    await paidTick(w, id, i + 1, `after ${at} s`);
    t.diagnostic(`after ${at} s: a paid tick in ${Math.round(performance.now() - before)} ms; the host has ${open} connections; of the 200, answered ${held.filter((it) => it.answer !== '').length}, closed ${held.filter((it) => it.closedAt !== 0).length}`);
  }
  clearInterval(looks);
  const times = (of: number[]): string => (of.length === 0 ? 'none' : `${Math.min(...of).toFixed(1)} to ${Math.max(...of).toFixed(1)} s`);
  t.diagnostic(`the host's connections, at most: ${most}. Answered: ${times(held.map((it) => it.answeredAt).filter(Boolean))}, closed: ${times(held.map((it) => it.closedAt).filter(Boolean))}, with ${JSON.stringify([...new Set(held.map((it) => it.answer.replace(/Date: [^\r]*/, 'Date: ..')))])}`);
  // The looks see the ones of the ticks, so this count is one that works. 128 is the most that the host has.
  assert.ok(most >= 1 && most < 32, `${most} connections`);
});

test('strangers who do not read their answers hold no place', { skip, timeout: 120_000 }, async (t) => {
  const { w, id, session } = await behindCaddy(t);
  // The window of the session's streams is 0, so none of the bytes of a body may be sent to it.
  const held = ['/v1/offer', '/v1/health', '/nowhere', `/v1/leases/${id}`].flatMap((path) => Array.from({ length: 50 }, () => {
    const stream = session.request({ ':path': path });
    stream.on('error', () => {});
    return stream;
  }));
  await Promise.all(held.map((stream) => once(stream, 'response')));
  await paidTick(w, id, 1, 'answers that nobody reads');
});

test('a body that does not end is given up after its time, and a long answer is not', { skip, timeout: 60_000 }, async (t) => {
  const { w, id, session } = await behindCaddy(t, (site) => {
    assert.match(site, /read_timeout 30s/);
    return site.replace('read_timeout 30s', 'read_timeout 1s');
  });
  const held = hold(session, 50, 1_000, true);
  await w.until('each is given up', () => held.every((it) => it.status >= 400), 10_000);
  // Docker may take its time while the door waits.
  const { status, json } = await w.open(pythonJob('print(1)'));
  assert.deepEqual([status, json.state], [200, 'awaiting_first_tick']);
  w.town.hook = (call) => (call === 'start' ? new Promise((resolve) => { setTimeout(resolve, 3_000, undefined); }) : undefined);
  const from = performance.now();
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  assert.ok(performance.now() - from > 3_000);
  w.town.hook = undefined;
  await paidTick(w, id, 1, 'after it');
});

test('the largest requests that the door sends pass, and one of the most bytes that the host reads', { skip, timeout: 60_000 }, async (t) => {
  const { w } = await behindCaddy(t);
  // As JSON a crate may have MAX_RATTLE_BYTES. The job has it as a text, and the request has that as JSON: here each byte that can doubles.
  const files = (n: number) => ({ 'src/main.rt': `fn main() {}//${'\\'.repeat(n)}` });
  const room = Math.floor((MAX_RATTLE_BYTES - Buffer.byteLength(JSON.stringify(files(0)))) / 2);
  assert.equal(crateProblem(files(room)), undefined);
  assert.notEqual(crateProblem(files(room + 1)), undefined);
  const jobs = [rattleJob({ files: files(room), prove: true }), pythonJob('\u0001'.repeat(8 * 1024)), fetchJob(['https://a.example/']), homeJob(KEYS.flat())];
  const sizes: number[] = [];
  for (const job of jobs) {
    sizes.push(Buffer.byteLength(JSON.stringify({ job })));
    const { status, json } = await w.open(job);
    assert.deepEqual([status, typeof json.leaseId], [200, 'string'], `${sizes.at(-1)} bytes: ${JSON.stringify(json)}`);
  }
  t.diagnostic(`the bytes of these: ${sizes.join(', ')}`);
  assert.ok(Math.max(...sizes) > 2 * MAX_RATTLE_BYTES - 200 && Math.max(...sizes) < MOST);
  for (const [size, want] of [[MOST, 404], [MOST + 1, 413]] as const) {
    const [path, body] = [`/v1/leases/${'f'.repeat(32)}/wake`, `{"a":"${'x'.repeat(size - 8)}"}`];
    const auth = await signDoorRequest(DOOR, ORIGIN, 'POST', path, body, Date.now());
    const got = await fetch(`http://127.0.0.1:${w.port}${path}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body });
    assert.equal(got.status, want, `${size} bytes`);
  }
});

const hasJq = spawnSync('jq', ['--version']).status === 0;
test('switch-host.sh reads from a Caddy that runs what it does with slow requests', { skip: skip || (hasJq ? false : 'there is no jq'), timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'host-caddy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = read('switch-host.sh');
  const [asks, looks] = ['get() {', 'caddy_wrong() {'].map((it) => script.slice(script.indexOf(`\n${it}`) + 1));
  const ask = `declare -A E=([CHARTER_HOST_PORT]=7401); say() { echo "said: $1"; }; ${asks!.split('\n')[0]}\n${looks!.split('\n}\n')[0]}\n}\ncaddy_wrong 9>/dev/null; echo "why: $why"`;
  const env = { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir };
  const today = siteOf();
  const before = '$HOST_NAME {\n\treverse_proxy 127.0.0.1:$HOST_PORT\n}';
  for (const [site, want] of [[today, /^why: \n$/], [before, /^why: Caddy passes a request on /], [before.replace('$HOST_PORT', '7999'), /^said: not checked: .*\nwhy: \n$/]] as const) {
    // Another site before it, as that of the web names is.
    writeFileSync(join(dir, 'Caddyfile'), `{\n auto_https off\n persist_config off\n}\nhttp://web.example:8099 {\n reverse_proxy 127.0.0.1:7402\n}\n${site.replace('$HOST_NAME', 'http://host.example:8099').replace('$HOST_PORT', '7401')}\n`);
    execFileSync(caddy()!, ['validate', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile'], { stdio: 'ignore', env });
    const child = spawn(caddy()!, ['run', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile'], { stdio: 'ignore', env });
    try {
      for (let n = 0; n < 100 && !(await fetch('http://127.0.0.1:2019/config/').then((r) => r.ok, () => false)); n++) await new Promise((resolve) => { setTimeout(resolve, 50); });
      assert.match(execFileSync('bash', ['-c', ask], { encoding: 'utf8' }), want);
    } finally {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  }
});
