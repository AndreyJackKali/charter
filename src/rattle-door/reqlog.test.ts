// The request log of `charter-door pages` (rattle/door/src/reqlog.rt), against that of the door in TypeScript (src/door/reqlog.ts).
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileRequestSink, REQUEST_LOG_MAX_BYTES, type RequestEntry } from '../door/reqlog.js';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { ask, read, sent, written, type Asked } from './compare.js';
import { folder, ran, startDoor, startPages, website, type Limits } from './programs.js';

const skip = coreRunsHere();
const LOG = 'requests-pages.jsonl';
/** What the program lets wait for the disk (`LOG` in rattle/door/src/main.rt). */
const MOST_WAITING = 500;
/** An id as the door has them: whoever knows one may read the lease. */
const ID = '0123456789abcdef0123456789abcdef';
/** A folder of a tmpfs of 64 KiB with nothing in it. */
const SMALL_DISK = process.env.RATTLE_SMALL_DISK;

/** A website of two files. */
function small(t: TestContext): string {
  const dir = folder(t);
  for (const name of ['index.html', 'robots.txt']) writeFileSync(join(dir, name), 'a');
  return dir;
}

type Logged = Awaited<ReturnType<typeof startPages>> & { dir: string; file: string };
async function start(t: TestContext, dir = folder(t), limits?: Partial<Limits>): Promise<Logged> {
  return { ...(await startPages(t, { CHARTER_PAGES_DIR: small(t), CHARTER_PAGES_LOG_DIR: dir }, limits)), dir, file: join(dir, LOG) };
}

const linesOf = (file: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1) : []);

/** The lines of a file once it has so many. A line is written a little after its answer. */
async function lines(file: string, count: number): Promise<string[]> {
  for (let i = 0; i < 200 && linesOf(file).length < count; i++) await sleep(10);
  // One too many would come by then.
  await sleep(50);
  const got = linesOf(file);
  assert.equal(got.length, count);
  return got;
}
const entries = async (file: string, count: number): Promise<RequestEntry[]> => (await lines(file, count)).map((line) => JSON.parse(line) as RequestEntry);

const robots = (headers: [string, string][] = []): Asked => ({ method: 'GET', target: '/robots.txt', headers });
const from = (address: string): Asked => robots([['X-Forwarded-For', address]]);

/** Sends requests one after another on one connection, and gives how many had a 200. */
async function many(port: number, asked: Asked[]): Promise<number> {
  const bytes = Buffer.concat(asked.map((it, i) => written(it, i === asked.length - 1)));
  return (await sent(`127.0.0.1:${port}`, bytes)).toString('latin1').split('HTTP/1.1 200 ').length - 1;
}

/** What one server logged of requests that were sent one after another, without what the clock and the secret say, which has to be in its form. */
function comparable(all: string[]): string[] {
  return all.map((line) => {
    const it = JSON.parse(line) as RequestEntry;
    assert.equal(line, JSON.stringify(it));
    assert.equal(new Date(it.t).toISOString(), it.t);
    assert.ok(Math.abs(Date.now() - Date.parse(it.t)) < 120_000, it.t);
    assert.ok(Number.isInteger(it.ms) && it.ms >= 0 && it.ms < 20_000, String(it.ms));
    assert.match(it.v ?? '', /^[0-9a-f]{10}$/);
    return JSON.stringify({ ...it, t: '', ms: 0, v: '' });
  });
}

test('the same 300 requests give the same lines in both logs', { skip }, async (t) => {
  const below = seeded(20261226);
  const pick = <T>(of: readonly T[]): T => of[below(of.length)]!;
  const encoded = (text: string): string => [...text].map((c) => (below(4) ? c : `%${c.charCodeAt(0).toString(16)}`)).join('');
  const hex = (length: number): string => Array.from({ length }, () => below(16).toString(16)).join('');
  const agent = (length: number): string => Array.from({ length }, () => String.fromCharCode(pick([() => 0x21 + below(0x5e), () => 0x20, () => 0x09, () => 0x80 + below(0x80)])())).join('');
  const paths = [
    () => pick(['/', '/robots.txt', '/agents', '/agents.html', '/llms.txt', '/fonts', '/nothing', '//a//b', '/v1/rattle-checks', '/%zz', '/%ff', '/a%2fb', '/"quoted"', '/back\\slash']),
    () => `/v1/leases/${pick([ID, encoded(ID), hex(31), hex(32), hex(48), `${hex(32)}g`, encoded(hex(40)), `${ID}%2f`])}${pick(['', '/', '/ticks', '/output/2'])}`,
    // The API answers 400 where a segment of its own can't be decoded. An id that is spelled in another way still is not here: Caddy sends nothing of the API to this
    // program (caddy.test.ts), and what the door hides of those is the door's own rule.
    () => `/x/${pick([`${hex(31)}%zz`, `%zz${hex(31)}`, `${hex(31)}%ff`])}`,
    // Cut after an id was taken out, and not before.
    () => `/${'x'.repeat(150 + below(60))}/${pick([ID, encoded(ID), hex(300)])}/${'y'.repeat(below(60))}`,
  ];
  const agents = [
    () => pick(['curl/8.0', '', 'Mozilla/5.0 (X11; Linux x86_64) "quoted" \\ back', '\u00c3\u00a9t\u00c3\u00a9', '\u00e9', '\u0080\u009f\u00a0\u00ff']),
    () => agent(below(20)),
    () => agent(190 + below(20)),
    () => 'b'.repeat(200 + below(8_000)),
  ];
  const referrers = ['', 'https://www.x402scan.com/some/page?q=secret', 'http://a.example:8080/x', 'https://a.example:443/', 'HTTPS://User:pass@A.Example/', 'not a url', 'a.example', '/relative', 'https://', 'http://a b/',
    'http://a.example:99999/', 'http://a.example:x/', 'android-app://com.google.Android.gm/', 'mailto:a@b.example', 'about:blank', 'http:a.example', 'https:\\\\a.example\\b', 'http://[::1]:80/', 'http://[1:0:0:2::]/', 'http://[::1/',
    'http://127.0.0.1:3000/', 'http://a%2eexample/', 'http://a%/', 'http://a.example.:80', 'http://a<b/', 'http://a|b/', 'x://A|b/', 'x:///y', 'data:text/html,x', 'http://a.example?x', 'http://a.example#x', '\u00e9', 'http://xn--bcher-kva.example/'];
  const requests = Array.from({ length: 300 }, (_, i): Asked => {
    const headers: [string, string][] = [['X-Forwarded-For', pick(['203.0.113.9', '198.51.100.7, 203.0.113.10', '2001:db8::1'])]];
    if (below(6)) headers.push([pick(['User-Agent', 'user-agent']), pick(agents)()]);
    // The first counts.
    if (!below(20)) headers.push(['User-Agent', 'second']);
    // Each of them once, whatever the seed.
    if (i < referrers.length || below(2)) headers.push(['Referer', referrers[i] ?? pick(referrers)]);
    if (!below(20)) headers.push(['Referer', 'https://second.example/']);
    // Express looks at this one first, and Node joins two of them.
    if (i >= referrers.length && !below(10)) headers.push(['Referrer', pick(['https://other.example/x', '', 'no'])]);
    if (i >= referrers.length && !below(20)) headers.push(['Referrer', 'https://third.example/x']);
    if (!below(8)) headers.push([pick(['PAYMENT-SIGNATURE', 'X-PAYMENT']), pick(['abc', ''])]);
    return { method: pick(['GET', 'GET', 'HEAD']), target: `${pick(paths)()}${pick(['', '', `?secret=${ID}`, '?', '?a?b/c'])}`, headers };
  });
  requests.push({ method: 'OPTIONS', target: '/v1/rattle-checks', headers: [['X-Forwarded-For', '203.0.113.9']] });

  const [theirs, ours, dist] = [folder(t), folder(t), await website(t)];
  const settings = { CHARTER_PAGES_DIR: dist, CHARTER_RATTLE_PAGE: 'on' };
  const door = await startDoor(t, settings, fileRequestSink(join(theirs, 'requests.jsonl')));
  const pages = await startPages(t, { ...settings, CHARTER_PAGES_LOG_DIR: ours });
  for (const asked of requests) await Promise.all([door, pages].map(({ port }) => ask(`127.0.0.1:${port}`, asked)));
  const [a, b] = [comparable(await lines(join(theirs, 'requests.jsonl'), requests.length)), comparable(await lines(join(ours, LOG), requests.length))];
  requests.forEach((asked, i) => assert.equal(b[i], a[i], JSON.stringify(asked)));
  // So that what is compared is there.
  for (const part of ['"p":"/v1/leases/:id/ticks"', '"ref":"www.x402scan.com"', '"ref":"com.google.Android.gm"', '"ref":"[::1]"', '"paid":true', '"s":404', '"s":301', '"s":204']) assert.ok(a.some((line) => line.includes(part)), part);
  // Its two files and no other, which nobody else may read.
  assert.deepEqual(readdirSync(ours), [LOG]);
  assert.equal(statSync(join(ours, LOG)).mode & 0o777, 0o600);
});

/** The hosts that the program logs for these referrers. */
async function hosts(t: TestContext, referrers: string[]): Promise<(string | undefined)[]> {
  const { port, file } = await start(t);
  for (let i = 0; i < referrers.length; i += 500) await many(port, referrers.slice(i, i + 500).map((it) => robots([['Referer', it]])));
  return (await entries(file, referrers.length)).map((it) => it.ref);
}
function hostOf(referrer: string): string | undefined {
  try { return new URL(referrer).host || undefined; } catch { return undefined; }
}

test('3,000 random referrers have the host that `URL` gives', { skip }, async (t) => {
  const below = seeded(20261228);
  const pick = <T>(of: readonly T[]): T => of[below(of.length)]!;
  const parts = [
    ['http', 'https', 'HTTP', 'ws', 'wss', 'ftp', 'x', 'android-app', 'a+b.c-1', '1a', '', 'ht tp'], [':', ':', ':', ':', ''], ['//', '//', '//', '//', '/', '', '///', '\\\\', '/\\'],
    ['', '', '', 'u@', 'u:p@', '@', 'a@b@', 'u:p/@'], ['a.example', 'A.Example', 'b-c_d.example', 'localhost', '10.0.0.1', '[::1]', '[2001:DB8:0:0:1:0:0:1]', '[1::2::3]', '[::1', '', '..', 'a..b', 'a%41.example', 'a%2Fb', 'a%', 'a"b', "a'b", 'a^b', 'a>b', 'a\tb', '~$&!*(),;=+`{}', 'a.', '1.a'],
    ['', '', '', ':80', ':443', ':8080', ':21', ':', ':0', ':0080', ':65535', ':65536', ':8a', ':-1', '::', ':80:80'], ['', '/', '/p?q#f', '?q', '#f', '\\p', '/@x:1/'],
  ];
  // An address in another form than four plain numbers is a difference, below.
  const isOddNumber = (it: string): boolean => /^\d+(\.\d+){3}(:|$)/.test(hostOf(it.trim()) ?? '') && !it.includes(hostOf(it.trim())!.split(':')[0]!);
  const referrers = Array.from({ length: 3_200 }, () => parts.map(pick).join('')).filter((it) => it.trim() !== '' && !isOddNumber(it)).slice(0, 3_000);
  assert.equal(referrers.length, 3_000);
  const got = await hosts(t, referrers);
  referrers.forEach((it, i) => assert.equal(got[i], hostOf(it.trim()), JSON.stringify(it)));
  assert.ok(got.filter((it) => it !== undefined).length > 600);
});

test('where the two logs differ', { skip }, async (t) => {
  // The first is what the door in TypeScript has.
  const referrers: [string, string | undefined, string | undefined][] = [
    ['http://b\u00fccher.example/', 'xn--bcher-kva.example', undefined],
    ['http://b%C3%BCcher.example/', 'xn--bcher-kva.example', undefined],
    ['x://b\u00fc/', 'b%C3%BC', undefined],
    ['http://1/', '0.0.0.1', undefined],
    ['http://0x7f.1/', '127.0.0.1', undefined],
    ['http://[::ffff:1.2.3.4]/', '[::ffff:102:304]', undefined],
    ['file://a.example/x', 'a.example', undefined],
    ['http://xn--a/', undefined, 'xn--a'],
    [`http://${'a'.repeat(256)}/`, 'a'.repeat(256), undefined],
    [`http://${'a'.repeat(255)}/`, 'a'.repeat(255), 'a'.repeat(255)],
  ];
  assert.deepEqual(referrers.map(([it]) => hostOf(it)), referrers.map(([, theirs]) => theirs));
  assert.deepEqual(await hosts(t, referrers.map(([it]) => it)), referrers.map(([, , ours]) => ours));

  // Node refuses a method that it does not know, and nobody logs that.
  const { port, file } = await start(t);
  await ask(`127.0.0.1:${port}`, { method: 'B'.repeat(300), target: '/' });
  // Neither logs a head that can't be read.
  assert.equal(read(await sent(`127.0.0.1:${port}`, Buffer.from('GET / HTTP/1.1\r\n\r\n'))).status, 400);
  assert.deepEqual((await entries(file, 1)).map(({ m, s }) => [m, s]), [['B'.repeat(20), 404]]);
});

test('no line has the client\'s address, the query or an id', { skip }, async (t) => {
  const { port, file } = await start(t);
  const encoded = [...ID].map((c) => `%${c.charCodeAt(0).toString(16)}`).join('');
  const secrets = ['203.0.113.9', '2001:db8::77', '127.0.0.1', ID, encoded, 'q-secret', 'body-secret', 'cookie-secret', 'page-secret', 'pay-secret'];
  const headers: [string, string][] = [['X-Forwarded-For', '2001:db8::77, 203.0.113.9'], ['Cookie', 'cookie-secret'], ['Referer', 'https://u:page-secret@a.example/page-secret?page-secret'], ['X-Payment', 'pay-secret'], ['User-Agent', 'x']];
  const targets = [`/robots.txt?q-secret`, `/v1/leases/${ID}`, `/${encoded}/x?${ID}`, `/${ID}/${ID}`, `/a?b=/${ID}`];
  for (const target of targets) await ask(`127.0.0.1:${port}`, { method: 'GET', target, headers });
  await ask(`127.0.0.1:${port}`, { method: 'POST', target: `/v1/leases/${ID}/ticks?q-secret`, headers, body: 'body-secret' });
  const got = await lines(file, targets.length + 1);
  for (const line of got) for (const secret of secrets) assert.ok(!line.includes(secret), `${secret} is in ${line}`);
  assert.deepEqual(got.map((line) => (JSON.parse(line) as RequestEntry).p), ['/robots.txt', '/v1/leases/:id', '/:id/x', '/:id/:id', '/a', '/v1/leases/:id/ticks']);
});

test('v is one code for one address within a day, and another for another, by the last address in X-Forwarded-For', { skip }, async (t) => {
  const { port, file } = await start(t);
  const asked = [from('203.0.113.9'), from('203.0.113.10'), from('203.0.113.10, 203.0.113.9'), from('203.0.113.9 ,'), robots([['X-Forwarded-For', '203.0.113.9'], ['X-Forwarded-For', '203.0.113.10']]), robots(), from('127.0.0.1')];
  for (const it of asked) await ask(`127.0.0.1:${port}`, it);
  const [a, b, last, trimmed, two, none, own] = (await entries(file, asked.length)).map((it) => it.v);
  assert.match(a!, /^[0-9a-f]{10}$/);
  assert.notEqual(a, b);
  assert.deepEqual([last, trimmed, two], [a, a, b]);
  // With none it is that of the connection, as in the other door.
  assert.equal(none, own);
  // Another process has another secret.
  const other = await start(t);
  await ask(`127.0.0.1:${other.port}`, from('203.0.113.9'));
  assert.notEqual((await entries(other.file, 1))[0]!.v, a);
});

test('v is another the next day', { skip }, async (t) => {
  const dayMs = 1_000;
  const { port, file } = await start(t, undefined, { dayMs });
  for (let i = 0; i < 40; i++) {
    await ask(`127.0.0.1:${port}`, from('203.0.113.9'));
    await sleep(80);
  }
  const codes = new Map<number, Set<string>>();
  for (const { t: at, v } of await entries(file, 40)) {
    const day = Math.floor(Date.parse(at) / dayMs);
    codes.set(day, (codes.get(day) ?? new Set()).add(v!));
  }
  assert.ok(codes.size >= 4, String(codes.size));
  for (const [day, those] of codes) assert.equal(those.size, 1, String(day));
  assert.equal(new Set([...codes.values()].flatMap((it) => [...it])).size, codes.size);
});

test('the file rolls once past 5 MiB, and one old file is kept', { skip }, async (t) => {
  const dir = folder(t);
  const [file, old] = [join(dir, LOG), join(dir, `${LOG}.1`)];
  const before = `${JSON.stringify({ p: 'x'.repeat(1000) })}\n`.repeat(Math.floor(REQUEST_LOG_MAX_BYTES / 1009) - 1);
  assert.ok(before.length < REQUEST_LOG_MAX_BYTES - 1000);
  writeFileSync(file, before);
  writeFileSync(old, 'older\n');
  const { port } = await start(t, dir);
  // More than there is room for.
  assert.equal(await many(port, Array.from({ length: 400 }, () => from('203.0.113.9'))), 400);
  for (let i = 0; i < 100 && linesOf(old).length + linesOf(file).length < before.split('\n').length - 1 + 400; i++) await sleep(20);
  const [first, second] = [readFileSync(old, 'utf8'), readFileSync(file, 'utf8')];
  assert.ok(first.startsWith(before));
  assert.ok(first.length <= REQUEST_LOG_MAX_BYTES && first.length + second.split('\n')[0]!.length + 1 > REQUEST_LOG_MAX_BYTES, String(first.length));
  const all = (first.slice(before.length) + second).split('\n').slice(0, -1);
  assert.equal(all.length, 400);
  for (const line of all) assert.equal((JSON.parse(line) as RequestEntry).p, '/robots.txt');
  assert.deepEqual(readdirSync(dir).sort(), [LOG, `${LOG}.1`]);
  // It goes on when somebody takes the file away.
  renameSync(file, join(dir, 'taken'));
  await ask(`127.0.0.1:${port}`, robots());
  await lines(file, 1);
});

test('a file that ends in a part of a line is cut back to its last whole line', { skip }, async (t) => {
  const whole = `${JSON.stringify({ p: '/before' })}\n`;
  const cases: [there: string, kept: string][] = [
    [`${whole}${whole}{"t":"2026-12-26T13:0`, whole + whole],
    [`${whole}${'\0'.repeat(100_000)}`, whole],
    ['{"t":"2026', ''],
    [whole, whole],
    // No line of this log is so long, and no more of the file is read. It is left there, and ended.
    [`${whole}${'x'.repeat(300_000)}`, `${whole}${'x'.repeat(300_000)}\n`],
  ];
  for (const [there, kept] of cases) {
    const dir = folder(t);
    writeFileSync(join(dir, LOG), there);
    const { port, file, said } = await start(t, dir);
    for (let i = 0; i < 2; i++) assert.equal((await ask(`127.0.0.1:${port}`, robots())).status, 200);
    for (let i = 0; i < 100 && linesOf(file).filter((line) => line.includes('robots.txt')).length < 2; i++) await sleep(20);
    const got = readFileSync(file, 'utf8');
    assert.equal(got.slice(0, kept.length), kept);
    const added = got.slice(kept.length).split('\n');
    assert.deepEqual([added.length, added.at(-1)], [3, '']);
    for (const line of added.slice(0, -1)) assert.equal((JSON.parse(line) as RequestEntry).p, '/robots.txt');
    assert.equal(said(), '');
  }
});

test('a folder that can\'t be written does not change an answer', { skip: skip || (process.getuid?.() === 0 && 'root may write everything') }, async (t) => {
  const dir = folder(t);
  chmodSync(dir, 0o500);
  for (const at of [dir, join(dir, 'nothing')]) {
    const { port, said } = await start(t, at);
    assert.equal(await many(port, Array.from({ length: 50 }, () => robots())), 50);
    await sleep(100);
    // It says so, and not for each line.
    assert.match(said(), /^charter-door pages: \d+ lines of the request log were dropped\n$/);
  }
  assert.deepEqual(readdirSync(dir), []);
});

test('a full disk does not change an answer, and leaves no part of a line', { skip: skip || (SMALL_DISK ? false : 'needs RATTLE_SMALL_DISK') }, async (t) => {
  const file = join(SMALL_DISK!, LOG);
  after(() => writeFileSync(file, ''));
  const { port, said } = await start(t, SMALL_DISK);
  // About twice what fits.
  const ua: [string, string][] = [['User-Agent', 'u'.repeat(200)]];
  for (let i = 0; i < 4; i++) assert.equal(await many(port, Array.from({ length: 100 }, () => robots(ua))), 100);
  await sleep(100);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.endsWith('\n') && text.length > 30_000, String(text.length));
  for (const line of text.split('\n').slice(0, -1)) JSON.parse(line);
  assert.match(said(), /lines of the request log were dropped/);
  // With room again it goes on.
  writeFileSync(file, '');
  await ask(`127.0.0.1:${port}`, robots());
  await lines(file, 1);
});

test('nobody waits for a disk that does not answer, and what waits for it is bounded', { skip }, async (t) => {
  const dir = folder(t);
  // Nobody reads it, so whoever opens it to write waits.
  execFileSync('mkfifo', [join(dir, LOG)]);
  const { port, pid, said } = await start(t, dir);
  const kB = (): number => Number(/^RssAnon:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]);
  let before = 0;
  const all = 20_000;
  const begun = Date.now();
  for (let i = 0; i < all / 1000; i++) {
    assert.equal(await many(port, Array.from({ length: 1000 }, () => robots([['User-Agent', 'u'.repeat(200)]]))), 1000);
    // By then as many wait as may, and each buffer was used.
    if (i === 0) before = kB();
  }
  const ms = Date.now() - begun;
  const more = kB() - before;
  t.diagnostic(`${all} requests in ${ms} ms, ${more} kB more after the first 1,000`);
  // They would take 6 MB.
  assert.ok(more < 1_500, `${more} kB`);
  let text = '';
  const reader = createReadStream(join(dir, LOG), 'utf8').on('data', (part) => { text += part; });
  for (let i = 0; i < 100 && !said(); i++) await sleep(20);
  await sleep(100);
  // Had nobody opened it to write, its open would wait without end. This ends that.
  closeSync(openSync(join(dir, LOG), 'r+'));
  reader.destroy();
  const got = text.split('\n').slice(0, -1);
  for (const line of got) JSON.parse(line);
  // Those that waited, and the one or few that the writer had taken before.
  assert.ok(got.length > 0 && got.length <= 2 * MOST_WAITING, String(got.length));
  assert.equal(said(), `charter-door pages: ${all - got.length} lines of the request log were dropped\n`);
});

test('CHARTER_REQUEST_LOG=off writes nothing, and without it a folder has to be named', { skip }, async (t) => {
  const [dir, dist] = [folder(t), small(t)];
  const { port } = await startPages(t, { CHARTER_PAGES_DIR: dist, CHARTER_PAGES_LOG_DIR: dir, CHARTER_REQUEST_LOG: ' off ' });
  assert.equal(await many(port, Array.from({ length: 20 }, () => robots())), 20);
  await sleep(200);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(await ran(['pages'], { CHARTER_PAGES_ADDRESS: '127.0.0.1:1', CHARTER_PAGES_DIR: dist }), { status: 1, output: '', error: 'charter-door: CHARTER_PAGES_LOG_DIR is not set\n' });
});

test('who leaves before the answer is taken gets no line', { skip }, async (t) => {
  const dir = folder(t);
  const dist = small(t);
  writeFileSync(join(dist, 'large.txt'), Buffer.alloc(8 * 1024 * 1024));
  const { port } = await startPages(t, { CHARTER_PAGES_DIR: dist, CHARTER_PAGES_LOG_DIR: dir });
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(written({ method: 'GET', target: '/large.txt' }));
  await new Promise((resolve) => socket.once('data', resolve));
  socket.resetAndDestroy();
  await sleep(300);
  await ask(`127.0.0.1:${port}`, robots());
  assert.deepEqual((await entries(join(dir, LOG), 1)).map((it) => it.p), ['/robots.txt']);
});
