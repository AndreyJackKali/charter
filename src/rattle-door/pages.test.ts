// The website in Rattle against the door in TypeScript: the same requests to both, on the same files.
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, readdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { freePort } from '../rattle-base/serve.js';
import { ask, compare, everyFile, filesOf, HOSTILE_PATHS, read, sent, written, type Answered, type Asked } from './compare.js';
import { folder, ran, startDoor, startPages, testLimits, website } from './programs.js';

const skip = coreRunsHere();

interface Both {
  dir: string;
  theirs: string;
  ours: string;
}

type Until = Pick<TestContext, 'after'>;

async function start(t: Until, dir: string, env: Record<string, string> = {}): Promise<Both> {
  const settings = { CHARTER_PAGES_DIR: dir, ...env };
  const [door, pages] = await Promise.all([startDoor(t, settings), startPages(t, settings)]);
  return { dir, theirs: `127.0.0.1:${door.port}`, ours: `127.0.0.1:${pages.port}` };
}

// One pair of servers for the tests that only read, with the page /rattle on. They go after the last test: `after` within a test would be the end of that one.
const atTheEnd: (() => unknown)[] = [];
after(async () => { for (const stop of atTheEnd) await stop(); });
const file: Until = { after: (stop) => void atTheEnd.push(stop as () => unknown) };
let shared: Promise<Both> | undefined;
const both = (): Promise<Both> => (shared ??= website(file).then((dir) => start(file, dir, { CHARTER_RATTLE_PAGE: 'on' })));

const get = (target: string, ...headers: [string, string][]): Asked => ({ method: 'GET', target, headers });
const header = (it: Answered, name: string): string | undefined => it.headers.find(([one]) => one === name)?.[1];

/** That both give the same answers, and that they are the ones that are meant. */
async function same({ theirs, ours }: Both, requests: [Asked, status: number][]): Promise<void> {
  assert.deepEqual(await compare(theirs, ours, requests.map(([asked]) => asked)), []);
  for (const [asked, status] of requests) assert.equal((await ask(ours, asked)).status, status, JSON.stringify(asked));
}

test('every file of web/dist', { skip }, async () => {
  const at = await both();
  const files = filesOf(at.dir);
  assert.ok(files.length > 25, files.join());
  const targets = everyFile(files);
  await same(at, targets.flatMap((target): [Asked, number][] => [[get(target), 200], [{ method: 'HEAD', target }, 200]]));
  // What the numbers rest on: the bytes are those of the file, and a type is not guessed.
  const page = await ask(at.ours, get('/agents'));
  assert.equal(page.body.length, statSync(join(at.dir, 'agents.html')).size);
  assert.equal(header(page, 'content-type'), 'text/html; charset=utf-8');
  assert.equal((await ask(at.ours, { method: 'HEAD', target: '/agents' })).body, '');
});

test('folders, and what is not there', { skip }, async () => {
  const at = await both();
  const folders = ['/fonts', '/openhuman', '/well-known', '//fonts', '///fonts', '/fonts%2f', '/./fonts', '/fonts?', '/fonts?a=b&c=%zz%4%%41"<x>\'`{}[]^|\\%', '/%66onts', '/%2e', '/x/..', '/fonts/.'];
  await same(at, [
    ...folders.flatMap((target): [Asked, number][] => [[get(target), 301], [{ method: 'HEAD', target }, 301]]),
    ...['/fonts/', '/nothing', '/nothing.html', '/fonts/nothing', '/v1', '/v1/', '/v1/nothing', '/V1/nothing', '/v10', '/.well-known/', '/.well-known/nothing', '/agents/', '/agents.htm'].map((target): [Asked, number] => [get(target), 404]),
    [{ method: 'HEAD', target: '/nothing' }, 404],
    [{ method: 'PUT', target: '/' }, 404],
    [{ method: 'DELETE', target: '/agents' }, 404],
    [{ method: 'OPTIONS', target: '/agents' }, 404],
  ]);
});

test('a folder with a target as long as a head may have, whose answer is up to six times as long', { skip }, async () => {
  const at = await both();
  const LONGEST = 16_384;
  /** A target that makes the head as long as may be. */
  const filled = (method: string, start: string, by: string, end = ''): Asked => {
    const room = LONGEST - written({ method, target: start + end }).length;
    const target = start + by.repeat(Math.floor(room / by.length)) + 'a'.repeat(start.includes('?') ? room % by.length : 0) + end;
    return { method, target };
  };
  const asked = ['GET', 'HEAD'].flatMap((method) => [
    ...['"', '&', "'", '<', '%', '%"', '%zz', 'a', '"&'].map((by) => filled(method, '/fonts?', by)),
    filled(method, '/', './', 'fonts'),
    filled(method, '//', '/', 'fonts'),
  ]);
  for (const it of asked.slice(0, 2)) assert.equal(written(it).length, LONGEST);
  await same(at, asked.map((it) => [it, 301]));
  assert.ok((await ask(at.ours, asked[1]!)).body.length > 80_000);
  // Not a folder: nothing of the target is repeated.
  await same(at, [[filled('GET', '/fonts/nothing?', '"'), 404], [filled('GET', '/nothing', '&'), 404], [filled('GET', '/agents?', '"'), 200], [filled('GET', '/fonts/', './', 'LICENSE'), 200]]);
});

test('files of other types, with times of any kind', { skip }, async (t) => {
  const dir = folder(t);
  mkdirSync(join(dir, 'a b', 'ü'), { recursive: true });
  const names = ['index.html', 'a.PNG', 'a.jpg', 'a.webp', 'a.ico', 'a.md', 'A.md', 'LICENSE', 'b.tar.html', 'empty.txt', 'a b/c d.txt', 'a b/index.html', 'a b/ü/é+%&.js', 'a b.html'];
  for (const name of names) writeFileSync(join(dir, name), name === 'empty.txt' ? '' : `this is ${name}`);
  const below = seeded(4);
  // Node rounds the time to a millisecond after it was a double: the edges of that, and any others from 2004 on.
  const edges = [0, 1, 499_877, 499_878, 499_999, 500_000, 500_001, 999_499_877, 999_499_878, 999_999_999];
  for (let i = 0; i < 300; i++) {
    const [seconds, nanos] = i < edges.length ? [1_798_290_000, edges[i]!] : [1_100_000_000 + below(1_000_000_000), below(1_000_000_000)];
    const name = `time-${i}.txt`;
    writeFileSync(join(dir, name), name);
    execFileSync('touch', ['-d', `@${seconds}.${String(nanos).padStart(9, '0')}`, join(dir, name)]);
    names.push(name);
  }
  for (const [name, time] of [['old.txt', '1970-01-01T00:00:00Z'], ['leap.txt', '2028-02-29T23:59:59Z'], ['late.txt', '2099-12-31T23:59:59Z']] as const) {
    writeFileSync(join(dir, name), name);
    execFileSync('touch', ['-d', time, join(dir, name)]);
    names.push(name);
  }
  const at = await start(t, dir);
  await same(at, names.map((name) => [get(`/${encodeURI(name).replaceAll('&', '%26')}`), 200]));
  await same(at, [[get('/a%20b'), 301], [get('/a%20b/'), 200], [get('/b.tar'), 404], [get('/empty.txt', ['Range', 'bytes=0-0']), 416], [get('/empty.txt', ['Range', 'bytes=-1']), 416], [get('/.well-known/x402list.txt'), 404], [get('/v1/rattle-checks'), 404]]);
});

test('not modified', { skip }, async () => {
  const at = await both();
  for (const target of ['/', '/agents', '/app.js', '/fonts/LICENSE', '/v1/rattle-checks', '/.well-known/x402list.txt']) {
    const first = await ask(at.theirs, get(target));
    const tag = header(first, 'etag')!;
    const strong = tag.slice(2);
    const byName = target.startsWith('/v1') || target.startsWith('/.');
    const time = byName ? 'Sat, 26 Dec 2026 13:00:00 GMT' : header(first, 'last-modified')!;
    const before = new Date(Date.parse(time) - 1000).toUTCString();
    const later = new Date(Date.parse(time) + 1000).toUTCString();
    const none = 'If-None-Match';
    const since = 'If-Modified-Since';
    // Without `Last-Modified` a time alone says nothing.
    const fresh = byName ? 200 : 304;
    const cases: [headers: [string, string][], status: number][] = [
      [[[none, tag]], 304],
      [[[none, strong]], 304],
      [[[none, '"x"']], 200],
      [[[none, `"x", ${tag}`]], 304],
      [[[none, `"x" ,, ${strong} ,"y"`]], 304],
      [[[none, `"x",\t${tag}`]], 200],
      [[[none, '"x"'], [none, tag]], 304],
      [[[none, '*']], 304],
      [[[none, '*, "x"']], 200],
      [[[none, '']], 200],
      [[[none, `W/${tag}`]], 304],
      [[[none, tag.toUpperCase()]], 200],
      [[[since, time]], fresh],
      [[[since, later]], fresh],
      [[[since, before]], 200],
      [[[since, 'yesterday']], 200],
      [[[since, '']], 200],
      [[[since, before], [since, time]], 200],
      [[[since, time], [since, before]], fresh],
      [[[none, tag], [since, before]], 304],
      [[[none, '"x"'], [since, time]], 200],
      [[[none, tag], ['Cache-Control', 'no-cache']], 200],
      [[[none, tag], ['Cache-Control', 'max-age=0, no-cache ,x']], 200],
      [[[none, tag], ['Cache-Control', 'no-cached, max-age=0']], 304],
      [[[none, tag], ['Range', 'bytes=0-0']], 304],
    ];
    await same(at, cases.flatMap(([headers, status]): [Asked, number][] => [[get(target, ...headers), status], [{ method: 'HEAD', target, headers }, status]]));
    const it = await ask(at.ours, get(target, [none, tag]));
    assert.equal(it.body, '');
    for (const name of ['content-type', 'content-length', 'content-range', 'content-encoding', 'content-language']) assert.equal(header(it, name), undefined, name);
  }
});

test('ranges', { skip }, async () => {
  const at = await both();
  for (const target of ['/llms.txt', '/fonts/ibm-plex-mono-latin-400-normal.woff2', '/favicon.svg']) {
    const first = await ask(at.theirs, get(target));
    const size = first.body.length;
    const tag = header(first, 'etag')!;
    const time = header(first, 'last-modified')!;
    const before = new Date(Date.parse(time) - 1000).toUTCString();
    const range = (text: string, ...more: [string, string][]): Asked => get(target, ['Range', text], ...more);
    const cases: [Asked, number][] = [
      [range('bytes=0-0'), 206],
      [range('bytes=-5'), 206],
      [range('bytes=5-'), 206],
      [range('bytes= 1 - 2 '), 206],
      [range(`bytes=0-${size - 1}`), 206],
      [range(`bytes=0-${size}`), 206],
      [range('bytes=0-99999999999999999999999999'), 206],
      [range(`bytes=${size - 1}-`), 206],
      [range(`bytes=-${size}`), 206],
      [range(`bytes=-${size + 1}`), 416],
      [range(`bytes=${size}-`), 416],
      [range('bytes=99999999999999999999999999-'), 416],
      [range('bytes=5-4'), 416],
      [range('bytes=-0'), 416],
      [range('bytes=0-1,4-5'), 200],
      [range('bytes=0-1,2-5'), 206],
      [range('bytes=4-5,0-9,3-4'), 206],
      [range(`bytes=0-1,${size}-`), 206],
      [range('bytes=0-1, 4-5'), 200],
      [range('bytes=0-1,x'), 200],
      [range('bytes=0-1,'), 200],
      [range('bytes=-'), 200],
      [range('bytes='), 200],
      [range('bytes=1-2-3'), 200],
      [range('bytes=a-b'), 200],
      [range('bytes=+1-2'), 200],
      [range('bytes'), 200],
      [range('lines=0-1'), 200],
      [range('Bytes=0-1'), 200],
      [range('bytes=0-1', ['Range', 'bytes=2-3']), 200],
      [range('bytes=0-1', ['If-Range', tag]), 206],
      [range('bytes=0-1', ['If-Range', tag.slice(2)]), 200],
      [range('bytes=0-1', ['If-Range', '"x"']), 200],
      [range('bytes=0-1', ['If-Range', `"x", ${tag}`]), 206],
      [range('bytes=0-1', ['If-Range', time]), 206],
      [range('bytes=0-1', ['If-Range', before]), 200],
      [range('bytes=0-1', ['If-Range', 'x']), 200],
      [range('bytes=0-1', ['If-Range', '']), 206],
      [range(`bytes=${size}-`, ['If-Range', '"x"']), 200],
      [get(target, ['If-Match', tag]), 200],
      [get(target, ['If-Match', tag.slice(2)]), 200],
      [get(target, ['If-Match', `"x", ${tag}`]), 200],
      [get(target, ['If-Match', '*']), 200],
      [get(target, ['If-Match', '"x"']), 412],
      [get(target, ['If-Match', ',']), 412],
      [get(target, ['If-Match', '"x"'], ['If-None-Match', tag]), 412],
      [get(target, ['If-Match', tag], ['If-Unmodified-Since', before]), 200],
      [get(target, ['If-Match', tag], ['If-None-Match', tag]), 304],
      [get(target, ['If-Unmodified-Since', time]), 200],
      [get(target, ['If-Unmodified-Since', before]), 412],
      [get(target, ['If-Unmodified-Since', 'x']), 200],
    ];
    await same(at, cases.flatMap(([asked, status]): [Asked, number][] => [[asked, status], [{ ...asked, method: 'HEAD' }, status]]));
  }
  const past = await ask(at.ours, get('/llms.txt', ['Range', 'bytes=99999999-']));
  assert.equal(header(past, 'content-range'), `bytes */${statSync(join(at.dir, 'llms.txt')).size}`);
  assert.equal(past.body, '{"error":"bad_request"}');
  // Those that come by name know no ranges.
  await same(at, ['/v1/rattle-checks', '/.well-known/x402list.txt'].flatMap((target): [Asked, number][] => [[get(target, ['Range', 'bytes=0-0']), 200], [get(target, ['If-Match', '"x"']), 200]]));
});

test('400 hostile paths', { skip }, async () => {
  const at = await both();
  // A space would end the target, and what came after it would not be asked for.
  for (const path of HOSTILE_PATHS) assert.ok(/^\/[\x21-\x7e]*$/.test(path), path);
  const targets = [...new Set(HOSTILE_PATHS)].flatMap((path) => [path, `${path}?a=../b%00&c="`]);
  assert.ok(targets.length >= 400, String(targets.length));
  assert.deepEqual(await compare(at.theirs, at.ours, targets.map((target) => get(target))), []);
  // Not all of them are 404, and none gives anything but a page.
  const answers: number[] = [];
  for (const target of targets) answers.push((await ask(at.ours, get(target))).status);
  const count = (status: number): number => answers.filter((it) => it === status).length;
  assert.ok(count(200) > 20 && count(301) > 20 && count(404) > 200, `${count(200)} ${count(301)} ${count(404)}`);
  assert.equal(count(200) + count(301) + count(404), answers.length);
});

test('scripts/compare-pages.ts says whether two servers give the same', { skip }, async (t) => {
  const at = await both();
  const script = async (...args: string[]): Promise<{ status: number | null; output: string }> => {
    const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../../scripts/compare-pages.ts', import.meta.url)), ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (part: Buffer) => { output += part.toString(); });
    const [status] = (await once(child, 'close')) as [number | null];
    return { status, output };
  };
  const alike = await script(at.theirs, at.ours, at.dir);
  assert.equal(alike.status, 0, alike.output);
  assert.match(alike.output, /^\d{4} requests: 0 answers differ, and 0 only in ETag or Last-Modified\n$/);
  // The same files with other times, as in an image that was built apart.
  const dir = join(folder(t), 'dist');
  cpSync(at.dir, dir, { recursive: true });
  for (const name of filesOf(dir)) execFileSync('touch', ['-d', '2026-01-02T03:04:05Z', join(dir, name)]);
  const other = await startPages(t, { CHARTER_PAGES_DIR: dir, CHARTER_RATTLE_PAGE: 'on' });
  const apart = await script(at.theirs, `127.0.0.1:${other.port}`, at.dir);
  assert.deepEqual([apart.status, /: 0 answers differ, and [1-9]\d* only in/.test(apart.output)], [1, true], apart.output);
  assert.equal((await script('--other-file-times', at.theirs, `127.0.0.1:${other.port}`, at.dir)).status, 0);
  // Without the page /rattle.
  const less = await startPages(t, { CHARTER_PAGES_DIR: dir });
  const wrong = await script('--other-file-times', at.theirs, `127.0.0.1:${less.port}`, at.dir);
  assert.equal(wrong.status, 1);
  assert.match(wrong.output, /^GET \/rattle\n/m);
});

test('3,000 random requests', { skip }, async () => {
  const at = await both();
  const below = seeded(20261226);
  const one = <T>(of: T[]): T => of[below(of.length)]!;
  const files = filesOf(at.dir);
  const tags = await Promise.all(['/', '/llms.txt', '/v1/rattle-checks'].map(async (target) => header(await ask(at.theirs, get(target)), 'etag')!));
  const letters = [...'/.%?&"\'<>[]{}|\\^`~a1'];
  const damaged = (text: string): string => {
    const place = below(text.length + 1);
    return text.slice(0, place) + one([...letters, '%2e', '%2F', '../', './']) + text.slice(place + below(2));
  };
  const date = (): string => {
    const text = new Date(below(2) ? below(4_000_000_000) * 1000 : Date.now() + (below(400) - 200) * 86_400_000).toUTCString();
    return below(4) ? text : text.replace(/\d\d/, String(below(40)).padStart(2, '0')).replace(/\d\d:\d\d/, () => `${String(below(27)).padStart(2, '0')}:${String(below(64)).padStart(2, '0')}`);
  };
  const values: [string, () => string][] = [
    ['If-None-Match', () => Array.from({ length: 1 + below(3) }, () => one([...tags, tags[0]!.slice(2), '*', '"x"', '', 'W/"'])).join(one([',', ', ', ' , ']))],
    ['If-Match', () => one([...tags, '*', '"x"', `"x",${tags[0]!}`])],
    ['If-Modified-Since', date],
    ['If-Unmodified-Since', date],
    ['If-Range', () => (below(2) ? date() : one(tags))],
    ['Range', () => `bytes=${Array.from({ length: 1 + below(3) }, () => `${one(['', String(below(5000))])}-${one(['', String(below(5000))])}`).join()}`],
    ['Cache-Control', () => one(['no-cache', 'max-age=0', 'no-cache, no-store', 'x-no-cache'])],
  ];
  const requests = Array.from({ length: 3000 }, (): Asked => {
    let target = `/${below(3) ? one(files) : one(['', 'agents', 'fonts', 'v1/rattle-checks', '.well-known/x402list.txt', 'rattle', 'llms.txt'])}`;
    for (let n = below(3); n > 0; n--) target = `/${damaged(target.slice(1))}`;
    const headers = Array.from({ length: below(4) }, (): [string, string] => { const [name, value] = one(values); return [name, value()]; });
    return { method: one(['GET', 'GET', 'HEAD']), target, headers };
  });
  assert.deepEqual(await compare(at.theirs, at.ours, requests), []);
  // Each kind of answer came, so nothing was left out for want of a case.
  const came = new Set<number>();
  for (const asked of requests) came.add((await ask(at.ours, asked)).status);
  assert.deepEqual([...came].sort(), [200, 206, 301, 304, 404, 412, 416]);
});

test('the page /rattle is hidden unless CHARTER_RATTLE_PAGE is on', { skip }, async (t) => {
  const { dir, ...on } = await both();
  const spellings = ['/rattle', '/rattle/', '/rattle?x=1', '/rattle.html', '/rattle.HTML', '/Rattle', '/rattle%2Ehtml', '/%72attle', '//rattle.html', '/./rattle', '/x/../rattle', '/rattle-checks.json', '/rattle-checks.json/', '/%2f/rattle-checks%2ejson', '/v1/rattle-checks', '/v1/rattle-checks/', '/V1/RATTLE-CHECKS', '/v1/./rattle-checks'];
  for (const value of [undefined, 'off', 'ON', ' on ']) {
    const at = await start(t, dir, value === undefined ? {} : { CHARTER_RATTLE_PAGE: value });
    const requests = spellings.flatMap((target): Asked[] => [get(target), { method: 'HEAD', target }]);
    assert.deepEqual(await compare(at.theirs, at.ours, requests), [], String(value));
    if (value === ' on ') continue;
    for (const target of spellings) assert.equal((await ask(at.ours, get(target))).status, 404, target);
    await same(at, [[get('/agents'), 200], [{ method: 'OPTIONS', target: '/v1/rattle-checks' }, 204]]);
  }
  const shown = await Promise.all(spellings.map(async (target) => (await ask(on.ours, get(target))).status));
  assert.ok(shown.filter((status) => status === 200).length >= 9, shown.join());
});

test('OPTIONS /v1/rattle-checks', { skip }, async () => {
  const at = await both();
  await same(at, ['/v1/rattle-checks', '/v1/rattle-checks/', '/V1/rattle-checks?a'].map((target) => [{ method: 'OPTIONS', target, headers: [['Origin', 'https://a.example'], ['Access-Control-Request-Method', 'GET']] }, 204]));
  const it = await ask(at.ours, { method: 'OPTIONS', target: '/v1/rattle-checks' });
  assert.equal(header(it, 'access-control-allow-origin'), '*');
  assert.equal(header(it, 'access-control-allow-methods'), 'GET, POST, OPTIONS');
  assert.equal(header(it, 'access-control-allow-headers'), 'Content-Type, PAYMENT-SIGNATURE, X-PAYMENT');
  assert.equal(header(it, 'content-length'), undefined);
  assert.equal(it.body, '');
});

test('several requests on one connection, and none takes the end of one for the start of the next', { skip }, async () => {
  const at = await both();
  const tag = header(await ask(at.ours, get('/agents')), 'etag')!;
  const requests: [Asked, number][] = [
    [get('/agents', ['If-None-Match', tag]), 304],
    [{ method: 'HEAD', target: '/agents' }, 200],
    [{ method: 'OPTIONS', target: '/v1/rattle-checks' }, 204],
    [get('/robots.txt'), 200],
    [get('/fonts'), 301],
    [get('/nothing'), 404],
    [get('/llms.txt', ['Range', 'bytes=0-3'], ['User-Agent', 'caf\xe9']), 206],
  ];
  for (const address of [at.theirs, at.ours]) {
    let rest = await sent(address, Buffer.concat(requests.map(([asked], i) => written(asked, i === requests.length - 1))));
    for (const [asked, status] of requests) {
      const it = read(rest);
      assert.equal(it.status, status, JSON.stringify(asked));
      const length = asked.method === 'GET' ? Number(header(it, 'content-length') ?? 0) : 0;
      rest = rest.subarray(rest.length - it.body.length + length);
    }
    assert.equal(rest.length, 0);
  }
});

test('where the two differ, as rattle/README.md lists it', { skip }, async () => {
  const at = await both();
  const time = Date.parse(header(await ask(at.theirs, get('/agents')), 'last-modified')!);
  const [, day, month, year, clock] = new Date(time).toUTCString().split(' ') as [string, string, string, string, string];
  const cases: [Asked, theirs: number, ours: number][] = [
    // A date in another form than that of HTTP.
    ...[new Date(time).toISOString(), `${day}-${month}-${year.slice(2)} ${clock} GMT`, `${month} ${day} ${clock} ${year} GMT`, `${day} ${month} ${year} ${clock} GMT`].flatMap((text): [Asked, number, number][] => [
      [get('/agents', ['If-Modified-Since', text]), 304, 200],
      [get('/agents', ['Range', 'bytes=0-0'], ['If-Range', text]), 206, 200],
    ]),
    [get('/agents', ['If-Unmodified-Since', '2001-01-01']), 412, 200],
    // JavaScript takes U+00A0 for a space.
    [get('/agents', ['Range', 'bytes=0-0\xa0']), 206, 200],
    [get('/agents', ['If-None-Match', '*'], ['Cache-Control', 'no-cache\xa0']), 200, 304],
    // A body, which is not read here.
    [{ ...get('/agents'), body: 'x' }, 400, 200],
    [{ ...get('/agents'), body: `"${'x'.repeat(40_000)}"` }, 413, 200],
    // What Caddy never sends here.
    [{ method: 'POST', target: '/agents' }, 415, 404],
    [{ method: 'OPTIONS', target: '/v1/offers' }, 204, 404],
    [get('/v1/offers'), 200, 404],
    [get('/openapi.json'), 200, 404],
    [get('/moltbook'), 302, 404],
    [get('/mcp'), 405, 404],
    // Heads that rattle/base refuses.
    [get('/agents#a'), 200, 400],
    [get('http://a.example/agents'), 200, 400],
    [get('/agents', ['X', 'x'.repeat(17_000)]), 431, 400],
  ];
  for (const [asked, theirs, ours] of cases) {
    const what = JSON.stringify(asked).slice(0, 200);
    assert.equal((await ask(at.theirs, asked)).status, theirs, `theirs: ${what}`);
    assert.equal((await ask(at.ours, asked)).status, ours, `ours: ${what}`);
  }
});

test('refused at start, by name', { skip }, async (t) => {
  const { dir } = await both();
  const env = { CHARTER_PAGES_ADDRESS: `127.0.0.1:${await freePort()}`, CHARTER_PAGES_DIR: dir, CHARTER_REQUEST_LOG: 'off' };
  const refused = async (what: Record<string, string>, says: RegExp): Promise<void> => {
    const { status, output, error } = await ran(['pages'], what);
    assert.equal(status, 1, error);
    assert.equal(output, '');
    assert.match(error, says);
  };
  const made = (fill: (at: string) => void): Record<string, string> => {
    const at = folder(t);
    writeFileSync(join(at, 'index.html'), 'a');
    fill(at);
    return { ...env, CHARTER_PAGES_DIR: at };
  };
  await refused({ ...env, CHARTER_PAGE_DIR: 'secret-value' }, /^charter-door: CHARTER_PAGE_DIR is not a setting of charter-door pages\n$/);
  await refused({ ...env, CHARTER_DOOR_KEY_FILE: 'secret-value' }, /^charter-door: CHARTER_DOOR_KEY_FILE is not a setting of charter-door pages\n$/);
  await refused({ ...env, CHARTER_RATTLE_PAGES: '' }, /CHARTER_RATTLE_PAGES is not a setting/);
  await refused({ CHARTER_PAGES_ADDRESS: env.CHARTER_PAGES_ADDRESS }, /CHARTER_PAGES_DIR is not set/);
  await refused({ ...env, CHARTER_PAGES_DIR: ' ' }, /CHARTER_PAGES_DIR is not set/);
  await refused({ CHARTER_PAGES_DIR: dir }, /CHARTER_PAGES_ADDRESS is not set/);
  for (const address of ['3702', 'localhost:3702', '127.0.0.1', '127.0.0.1:65536']) await refused({ ...env, CHARTER_PAGES_ADDRESS: address }, /CHARTER_PAGES_ADDRESS must be/);
  await refused({ ...env, CHARTER_PAGES_DIR: folder(t) }, /CHARTER_PAGES_DIR has no index\.html/);
  await refused({ ...env, CHARTER_PAGES_DIR: join(dir, 'nothing') }, /CHARTER_PAGES_DIR: can't read the folder/);

  await refused(made((at) => symlinkSync('/etc/hostname', join(at, 'name.txt'))), /CHARTER_PAGES_DIR: there is a symbolic link \/name\.txt/);
  await refused(made((at) => { mkdirSync(join(at, 'a')); symlinkSync('/etc', join(at, 'a', '.b')); }), /symbolic link \/a\/\.b/);
  await refused(made((at) => execFileSync('mkfifo', [join(at, 'pipe')])), /neither a file nor a folder \/pipe/);
  const sized = (at: string, name: string, size: number): void => { writeFileSync(join(at, name), ''); truncateSync(join(at, name), size); };
  await refused(made((at) => sized(at, 'large.txt', 16 * 1024 * 1024 + 1)), /over 16 MiB in one file, or 64 MiB in all, with \/large\.txt/);
  // With index.html that is one byte over.
  await refused(made((at) => { for (const name of ['a', 'b', 'c', 'd']) sized(at, `${name}.txt`, 16 * 1024 * 1024); }), /64 MiB in all/);
  await refused(made((at) => { for (let i = 0; i < 2000; i++) writeFileSync(join(at, `${i}.txt`), ''); }), /more than 2000 files/);
  await refused(made((at) => { for (let i = 0; i < 2001; i++) mkdirSync(join(at, `${i}`)); }), /more than 2000 folders/);
  await refused(made((at) => { cpSync(dir, at, { recursive: true }); writeFileSync(join(at, 'well-known', 'x402list.txt'), Buffer.from([0xff])); }), /not UTF-8 \/well-known\/x402list\.txt/);

  // A file whose type nobody has said, where the other door may have one.
  for (const name of ['a.pdf', 'a.map', 'a.', 'license', 'Makefile']) {
    await refused(made((at) => { mkdirSync(join(at, 'x')); writeFileSync(join(at, 'x', name), ''); }), new RegExp(`^charter-door: CHARTER_PAGES_DIR: no type is known for the ending of /x/${name.replace('.', '\\.')}\n$`));
  }

  // Taken: every setting, names of other programs, a hidden file, and as much as there may be.
  const full = made((at) => { sized(at, 'large.txt', 16 * 1024 * 1024); for (let i = 0; i < 1998; i++) writeFileSync(join(at, `${i}.txt`), ''); mkdirSync(join(at, '.git')); writeFileSync(join(at, '.git', 'x'), ''); });
  const pages = await startPages(t, { CHARTER_PAGES_DIR: full.CHARTER_PAGES_DIR!, CHARTER_RATTLE_PAGE: 'off', CHARTER_REQUEST_LOG: 'off', CHARTER_PAGES_LOG_DIR: '/nothing', PATH: '/bin', DOOR_KEY: 'x' });
  assert.equal((await ask(`127.0.0.1:${pages.port}`, get('/large.txt'))).body.length, 16 * 1024 * 1024);
  assert.equal((await ran(['pages'], { ...env, CHARTER_PAGES_ADDRESS: `127.0.0.1:${pages.port}` })).error, "charter-door: CHARTER_PAGES_ADDRESS: can't listen there\n");
});

test('charter-door health <port>', { skip }, async (t) => {
  const { ours, dir } = await both();
  const health = async (port: number | string): Promise<number | null> => (await ran(['health', String(port)], {})).status;
  assert.equal(await health(ours.split(':')[1]!), 0);
  assert.equal(await health(await freePort()), 1);
  // One that answers, but has no robots.txt.
  const bare = folder(t);
  writeFileSync(join(bare, 'index.html'), 'a');
  assert.equal(await health((await startPages(t, { CHARTER_PAGES_DIR: bare })).port), 1);
  // One that is silent.
  const silent = createServer(() => {}).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => silent.close());
  const before = Date.now();
  assert.equal(await health((silent.address() as AddressInfo).port), 1);
  assert.ok(Date.now() - before >= 2900 && Date.now() - before < 8000, String(Date.now() - before));
  for (const args of [[], ['page'], ['pages', 'x'], ['pages', '--test-limits'], ['pages', '--test-limits', '1', '1', '1', '1', '1', 'x'], ['pages', ...testLimits({}), '1'], ['health'], ['health', 'x'], ['health', '65536'], ['health', '1', '2']]) {
    const { status, error } = await ran(args, { CHARTER_PAGES_DIR: dir });
    assert.equal(status, 2, args.join(' '));
    assert.match(error, /^usage: charter-door pages/);
  }
});
