// Two doors in one test: the town (town.ts), the comparing (both.ts) and the list of what is asked of both (cases.ts). The door in Rattle comes later: until then
// the door in TypeScript stands on both sides.
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingHttpHeaders } from 'node:http';
import { createServer, connect } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CARD_PATH } from '../door/residents.js';
import { LEDGER_FILE } from '../door/ledger.js';
import { buildReceipt, leaseRefOf, signReceipt } from '../door/receipts.js';
import { DoorsDiffer, sameAnswers, type Difference, type Sent } from './both.js';
import { CASES } from './cases.js';
import { REAL_REQUESTS } from './real-requests.js';
import { BILLER_ADDRESS, BILLER_TOKEN, DOOR, FUND_ADDRESS, FUND_TOKEN, POOR, RENTER, town, type Call, type Town } from './town.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

async function start(t: TestContext, o: Parameters<typeof town>[0] = { doors: ['ts', 'ts'] }): Promise<Town> {
  const it = await town(o);
  t.after(() => it.close());
  return it;
}

/** A public key that nobody has the other half of. */
function sshKey(n: number): string {
  const part = (bytes: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, bytes.length]), bytes]);
  return `ssh-ed25519 ${Buffer.concat([part(Buffer.from('ssh-ed25519')), part(Buffer.alloc(32, n))]).toString('base64')}`;
}

const fund = { authorization: `Bearer ${FUND_TOKEN}` };
const biller = { authorization: `Bearer ${BILLER_TOKEN}` };
const mcp = { accept: 'application/json, text/event-stream' };
const rpc = (method: string, params: unknown = {}): unknown => ({ jsonrpc: '2.0', id: 1, method, params });
const NONE = '0'.repeat(32);
const REPORT = 'I rented a home, and this is where I had to guess. '.repeat(5);

/** The fund opens. Before that no pitch is taken. */
const FUND_OPENS: Sent[] = [
  { method: 'POST', path: '/v1/grants', body: { name: 'early', pitch: 'Too early.', sshKeys: [sshKey(2)] } },
  { method: 'PUT', path: '/v1/fund/public', headers: fund, body: { address: FUND_ADDRESS, balanceMicro: '9000000', grantsLeft: 2, open: true } },
];

/** A page, and then again by one who has it, and by one who has an older one. */
const SAME_PAGE: Sent[] = [
  { method: 'GET', path: '/style.css', keep: { tag: 'header etag' } },
  { method: 'GET', path: '/style.css', headers: { 'if-none-match': '$tag' } },
  { method: 'GET', path: '/style.css', headers: { 'if-none-match': 'W/"1-older"' } },
  { method: 'HEAD', path: '/style.css', headers: { 'if-none-match': 'W/"1-older", $tag' } },
];
/** The same of an answer that the door makes. */
const SAME_LIST: Sent[] = SAME_PAGE.map((sent) => ({ ...sent, path: '/v1/bounties' }));

/** Good and bad requests for each route, up to where a home has to be older than a test can make it. */
function firstOfEach(t: Town): Sent[] {
  const now = Math.floor(Date.now() / 1000);
  const permission = {
    signature: `0x${'12'.repeat(65)}`, chainId: 8453,
    permission: {
      account: RENTER.address, spender: BILLER_ADDRESS, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', allowance: '100000000', period: 2_592_000,
      start: now, end: now + 31_536_000, salt: '0x1', extraData: '0x',
    },
  };
  const offerId = `${t.hosts[1]!.id}:${t.hosts[1]!.offer.id}`;
  return [
    ...['/v1/door', '/v1/offers', '/v1/recent', '/v1/hosts', '/v1/residents', '/v1/bounties', '/v1/grants', '/v1/rattle-checks', '/openapi.json', '/moltbook'].flatMap((path): Sent[] => [{ method: 'GET', path }, { method: 'POST', path, body: {} }]),
    ...['x402list.txt', 'sealkeeper-claim.txt', 'agent-registration.json'].flatMap((name): Sent[] => [{ method: 'GET', path: `/.well-known/${name}` }, { method: 'POST', path: `/.well-known/${name}`, body: {} }]),
    { method: 'OPTIONS', path: '/v1/offers' },
    { method: 'POST', path: '/v1/rent', headers: { 'content-type': 'text/plain' }, body: 'urls' },
    { method: 'POST', path: '/v1/rent', body: '{"urls":' },
    // A job, paid on its own.
    { method: 'POST', path: '/v1/rent', body: { urls: ['https://a.example/page'], referral: POOR.address }, pays: 'exact', keep: { job: 'leaseId' } },
    { method: 'GET', path: '/v1/leases/$job' },
    { method: 'GET', path: `/v1/leases/${NONE}` },
    { method: 'GET', path: '/v1/leases/$job/output/0' },
    { method: 'GET', path: '/v1/leases/$job/output/1' },
    { method: 'GET', path: '/v1/leases/$job/receipt' },
    { method: 'GET', path: `/v1/leases/${NONE}/receipt` },
    { method: 'GET', path: `/v1/referrals/${POOR.address}` },
    { method: 'GET', path: '/v1/referrals/0x1' },
    // A home, opened first and paid from a channel.
    { method: 'POST', path: '/v1/leases', body: { offerId, home: { sshKeys: [sshKey(1)] } }, keep: { home: 'leaseId' } },
    { method: 'POST', path: '/v1/leases', body: { offerId: 'none', home: { sshKeys: [sshKey(1)] } } },
    { method: 'POST', path: '/v1/leases/$home/ticks', body: { index: 0 }, pays: 'batch' },
    { method: 'POST', path: '/v1/leases/$home/ticks', body: { index: 1 }, pays: 'batch' },
    { method: 'POST', path: '/v1/leases/$home/ticks', body: { index: 1 } },
    { method: 'GET', path: '/v1/leases/$home' },
    { method: 'POST', path: '/v1/leases/$home/receipt', body: { sha256: 'a5'.repeat(32) } },
    { method: 'POST', path: '/v1/leases/$home/receipt', body: { sha256: 'a5' } },
    { method: 'POST', path: '/v1/leases/$home/listing', body: { category: 'compute', wallet: RENTER.address } },
    { method: 'POST', path: '/v1/bounties/rent-cold/claims', body: { payoutWallet: RENTER.address, leaseId: '$home', report: REPORT }, keep: { claim: 'claimId', claimToken: 'claimToken' } },
    { method: 'POST', path: '/v1/bounties/weekly-fault/claims', body: { payoutWallet: RENTER.address, leaseId: '$home', report: REPORT } },
    { method: 'GET', path: '/v1/bounty-claims/$claim', headers: { 'x-claim-token': '$claimToken' } },
    { method: 'GET', path: '/v1/bounty-claims/$claim' },
    // A grant, from its pitch to the fund's yes.
    { method: 'PUT', path: '/v1/fund/public', headers: fund, body: { open: true } },
    { method: 'POST', path: '/v1/grants', body: { name: 'a town', pitch: 'A home for tests, caf\u00e9 \u2713.', sshKeys: [sshKey(2)] }, keep: { grant: 'grantId', grantToken: 'grantToken' } },
    { method: 'POST', path: '/v1/grants', body: { name: '', pitch: 'x', sshKeys: [sshKey(2)] } },
    { method: 'GET', path: '/v1/fund/queue', headers: fund },
    { method: 'GET', path: '/v1/fund/queue' },
    { method: 'GET', path: '/v1/fund/grants?state=queued', headers: fund },
    { method: 'GET', path: '/v1/fund/grants?state=none', headers: fund },
    { method: 'POST', path: '/v1/fund/grants/$grant', headers: fund, body: { state: 'approved_waiting', summary: 'Yes.' } },
    { method: 'POST', path: '/v1/fund/grants/$grant', headers: fund, body: { state: 'queued' } },
    { method: 'GET', path: '/v1/grants/$grant', headers: { 'x-grant-token': '$grantToken' } },
    { method: 'GET', path: '/v1/grants/$grant', headers: { 'x-grant-token': 'wrong' } },
    // An allowance for the home, from its link to its end.
    { method: 'POST', path: '/v1/allowances', body: { sshKeys: [sshKey(1)] }, keep: { allowance: 'allowanceId', allowanceToken: 'ownerToken' } },
    { method: 'POST', path: '/v1/allowances', body: { sshKeys: [sshKey(3)] } },
    { method: 'GET', path: '/v1/allowances/$allowance', headers: { 'x-allowance-token': '$allowanceToken' } },
    { method: 'GET', path: `/v1/allowances/${NONE}` },
    { method: 'POST', path: '/v1/allowances/$allowance/permission', body: { ...permission, chainId: 1 } },
    { method: 'POST', path: '/v1/allowances/$allowance/permission', body: permission },
    { method: 'GET', path: '/v1/biller/allowances', headers: biller },
    { method: 'GET', path: '/v1/biller/allowances', headers: fund },
    { method: 'POST', path: '/v1/biller/allowances/$allowance', headers: biller, body: { state: 'active', remainingMicro: '5' } },
    { method: 'POST', path: '/v1/biller/allowances/$allowance', headers: biller, body: { state: 'waiting' } },
    { method: 'GET', path: `/v1/biller/homes/${NONE.slice(16)}`, headers: biller },
    { method: 'GET', path: `/v1/biller/homes/${NONE.slice(16)}` },
    { method: 'POST', path: '/v1/allowances/$allowance/stop', headers: { 'x-allowance-token': 'wrong' }, body: {} },
    { method: 'POST', path: '/v1/allowances/$allowance/stop', headers: { 'x-allowance-token': '$allowanceToken' }, body: {} },
    { method: 'POST', path: '/v1/hosts', body: { url: t.hosts[0]!.url } },
    { method: 'POST', path: '/v1/hosts', body: { url: 'http://host0.example' } },
    { method: 'POST', path: '/mcp', headers: mcp, body: rpc('tools/list') },
    { method: 'POST', path: '/mcp', headers: mcp, body: rpc('tools/call', { name: 'charter_offers', arguments: {} }) },
    { method: 'POST', path: '/mcp', body: rpc('tools/list') },
  ];
}

/** Those for a home that was paid for a day. */
const LATER: Sent[] = [
  { method: 'POST', path: '/v1/leases/$home/listing', body: { category: 'compute', wallet: RENTER.address } },
  { method: 'GET', path: '/v1/residents' },
  { method: 'DELETE', path: '/v1/leases/$home/listing' },
  { method: 'DELETE', path: `/v1/leases/${NONE}/listing` },
  { method: 'POST', path: '/v1/leases/$home/sleep', body: {} },
  { method: 'POST', path: '/v1/leases/$home/sleep', body: { wakeat: 1 } },
  { method: 'POST', path: '/v1/leases/$home/wake', body: {} },
  { method: 'POST', path: `/v1/leases/${NONE}/wake`, body: {} },
];

/** The routes in the source of the door, as `GET /v1/leases/:id`. `/v1/dev` is not one of a door that takes money. */
const routesOf = (): string[] => ['server.ts', 'hosts-routes.ts', 'sleep-routes.ts', 'mcp.ts'].flatMap((name) => {
  const text = readFileSync(join(ROOT, 'src/door', name), 'utf8');
  return [...text.matchAll(/\b(?:app|router)\.(get|post|put|delete)\('([^']+)'/g)].map(([, method, path]) => `${method!.toUpperCase()} ${path}`);
}).filter((route) => route !== 'GET /v1/dev');

/** The door's log of requests. */
const logOf = (t: Town, door: number): { m: string; p: string; s: number }[] => readFileSync(join(t.doors[door]!.dataDir, 'requests.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { m: string; p: string; s: number });

test('the TypeScript door against itself differs in nothing', async (t) => {
  const it = await start(t, { doors: ['ts', 'ts'], hosts: 2 });
  await sameAnswers(it, [...FUND_OPENS, ...REAL_REQUESTS]);
  // They are answered as in the logs. An id that is made up has no lease or claim, and the fund and the biller have no token here.
  const answered = logOf(it, 0).slice(FUND_OPENS.length);
  const isMadeUp = (path: string): boolean => /^\/v1\/(fund|biller)\//.test(path) || (path.startsWith('/v1/') && /(ab12){8}/.test(path));
  assert.deepEqual(
    answered.map(({ s }, i) => `${s} ${REAL_REQUESTS[i]?.method} ${REAL_REQUESTS[i]?.path}`),
    REAL_REQUESTS.map(({ method, path, status }) => `${isMadeUp(path) ? (path.includes('/bounty-claims/') || path.startsWith('/v1/leases/') ? 404 : 401) : status} ${method} ${path}`),
  );
  await sameAnswers(it, [...SAME_PAGE, ...SAME_LIST]);
  assert.deepEqual(logOf(it, 0).slice(-8).map(({ s }) => s), [200, 304, 200, 304, 200, 304, 200, 304]);
  await sameAnswers(it, firstOfEach(it));

  // The home has now been paid for a day, in the books of both. They are read when a door starts.
  await Promise.all(it.doors.map((door) => door.stop()));
  for (const { dataDir } of it.doors) {
    const file = join(dataDir, LEDGER_FILE);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /"ticksPaidByRenter": 2\b/);
    writeFileSync(file, text.replace(/"ticksPaidByRenter": 2\b/g, '"ticksPaidByRenter": 24'));
  }
  await Promise.all(it.doors.map((door) => door.start()));
  await sameAnswers(it, LATER);

  // The door's own log says whether each route was asked well and badly.
  const asked = logOf(it, 0);
  for (const route of routesOf()) {
    const [method, path] = route.split(' ') as [string, string];
    const shape = new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:\w+/g, '[^/]+')}$`);
    const here = asked.filter(({ p }) => shape.test(p));
    assert.ok(here.some(({ m, s }) => m === method && s < 400), `no good request for ${route}`);
    assert.ok(here.some(({ s }) => s >= 400), `no bad request for ${route}`);
  }
  // A comparison of nothing with nothing would pass too.
  assert.ok(it.hosts[0]!.calls.length > 0 && it.hosts[1]!.calls.length > 0, 'both hosts were called');
  assert.ok(it.homes.length > 0 && it.homes.every(({ path }) => path.endsWith(`.host1.example${CARD_PATH}`)), 'the card was read from the home');
  const payments = (calls: Call[]): string[] => calls.filter(({ door, method }) => door === 0 && method === 'POST').map(({ path }) => path);
  assert.deepEqual(payments(it.coinbase.calls), ['/verify', '/settle']);
  assert.deepEqual(payments(it.payai.calls), ['/verify', '/settle', '/verify']);
  assert.ok(it.payai.calls.some(({ path }) => path === '/supported'), 'what a facilitator is asked for free is seen too');
  assert.ok(it.base.calls.length > 0, 'Base was read');
});

/** The differences that `sameAnswers` finds. */
async function foundIn(t: Town, requests: Sent[], may?: Difference[], waits?: Parameters<typeof sameAnswers>[3]): Promise<string[]> {
  const e = await sameAnswers(t, requests, may, waits).then(() => undefined, (e: unknown) => e);
  if (e === undefined) return [];
  if (!(e instanceof DoorsDiffer)) throw e;
  return e.found.map(({ where }) => where);
}

/** Something between the second door and who asks it, which changes the bytes of an answer. */
async function between(t: TestContext, it: Town): Promise<{ change: (answer: string) => string }> {
  const way = { change: (answer: string) => answer };
  const { hostname, port } = new URL(it.doors[1]!.url);
  const server = createServer((client) => {
    const door = connect(Number(port), hostname);
    const parts: Buffer[] = [];
    client.on('error', () => undefined).pipe(door).on('data', (part: Buffer) => parts.push(part)).on('close', () => client.end(Buffer.from(way.change(Buffer.concat(parts).toString('latin1')), 'latin1')));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => void server.close());
  it.doors[1]!.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return way;
}

test('a changed header, a changed body, a missing file and a call too many are each found', async (t) => {
  const it = await start(t);
  const way = await between(t, it);
  // Not long, since most of these differ to the end.
  const found = (requests: Sent[], may?: Difference[]): Promise<string[]> => foundIn(it, requests, may, { settleMs: 500 });
  const hosts: Sent = { method: 'GET', path: '/v1/hosts' };
  const lease: Sent = { method: 'GET', path: '/v1/leases/$job' };
  const rent: Sent = { method: 'POST', path: '/v1/rent', body: { urls: ['https://a.example/'] }, pays: 'exact', keep: { job: 'leaseId' } };
  assert.deepEqual(await found([hosts, rent, lease]), []);

  way.change = (answer) => answer.replace(/content-type: application\/json/i, 'Content-Type: text/plain');
  assert.deepEqual(await found([hosts]), ['header content-type']);
  way.change = (answer) => answer.replace(/\r\nContent-Type: [^\r]*/i, '');
  assert.deepEqual(await found([hosts]), ['header content-type']);
  way.change = (answer) => answer.replace(' 200 ', ' 201 ');
  assert.deepEqual(await found([hosts]), ['status']);
  way.change = (answer) => answer.replace('"state":"listed"', '"state":"hidden"');
  assert.deepEqual(await found([hosts]), ['body']);
  // What each door makes by itself is compared by its form: the id of another host, of no lease, and a time that is not now, have the form and are found.
  way.change = (answer) => answer.replace(it.hosts[0]!.id, 'e'.repeat(64));
  assert.deepEqual(await found([hosts]), ['body']);
  way.change = (answer) => answer.replace(/("lease":\{"id":")[0-9a-f]{32}/, `$1${'e'.repeat(32)}`);
  assert.deepEqual(await found([lease]), ['body']);
  way.change = (answer) => answer.replace(/("createdAt":)(\d{13})/, (_, name: string, at: string) => `${name}${Number(at) - 60_000}`);
  assert.deepEqual(await found([lease]), ['body']);
  way.change = (answer) => answer;
  assert.deepEqual(await found([hosts, lease]), [], 'nothing of this stays');

  // What a test allows is no difference, and has to be there.
  way.change = (answer) => answer.replace('"state":"listed"', '"state":"hidden"');
  assert.deepEqual(await found([hosts], [{ where: 'body' }]), []);
  assert.deepEqual(await found([hosts], [{ where: 'body', asked: 'GET /v1/offers' }]), ['body']);
  way.change = (answer) => answer;
  await assert.rejects(found([hosts], [{ where: 'body' }]), /do not differ in: any: body/);

  // One call too many, also when it comes after the last answer.
  const call = { n: 0, door: 1, method: 'GET', path: '/v1/offer', headers: {}, body: '' };
  setTimeout(() => it.hosts[0]!.calls.push(call), 100);
  assert.deepEqual(await found([hosts]), [`calls to ${it.hosts[0]!.url}`, 'order of calls']);
  it.hosts[0]!.calls.pop();
  assert.deepEqual(await found([hosts]), []);

  const ledger = join(it.doors[1]!.dataDir, LEDGER_FILE);
  const books = readFileSync(ledger, 'utf8');
  writeFileSync(ledger, books.replace('"ticksPaidToHost": 1', '"ticksPaidToHost": 2'));
  assert.deepEqual(await found([hosts]), [`file ${LEDGER_FILE}`]);
  rmSync(ledger);
  assert.deepEqual(await found([hosts]), [`file ${LEDGER_FILE}`]);
  assert.deepEqual(await found([hosts, hosts], [{ where: `file ${LEDGER_FILE}` }]), []);
});

// Two servers in the place of doors, that say what a test gives them, for differences that no real door makes.

type Said = { status?: number; headers?: Record<string, string>; body: string };
type Says = Said | ((headers: IncomingHttpHeaders) => Said);
/** Hex of 32 bytes, or of `length` characters. */
const hex = (word: string, length = 64): string => createHash('sha256').update(word).digest('hex').slice(0, length);

/** `says[n]` is what door `n` answers to all that it is asked. */
async function stubs(t: TestContext): Promise<{ it: Town; says: [Says, Says]; both(a: Said, b?: Said): void; calls(door: number, ...whom: string[]): void }> {
  const root = mkdtempSync(join(tmpdir(), 'charter-stubs-'));
  t.after(() => rmSync(root, { recursive: true }));
  const says: [Says, Says] = [{ body: '' }, { body: '' }];
  const doors = await Promise.all(says.map(async (_, n) => {
    const server = createHttpServer((req, res) => {
      const mine = says[n]!;
      const { status = 200, headers, body } = typeof mine === 'function' ? mine(req.headers) : mine;
      res.writeHead(status, { 'content-length': Buffer.byteLength(body), ...headers }).end(body);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => void server.close());
    return { kind: 'ts' as const, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, dataDir: mkdtempSync(join(root, 'data-')), start: async () => undefined, stop: async () => undefined };
  }));
  const facilitator = (): Town['payai'] => ({ answer: 'yes', slowMs: 0, calls: [] });
  const it: Town = {
    doors, payai: facilitator(), coinbase: facilitator(), base: { chains: [], calls: [] }, homes: [], close: async () => undefined,
    hosts: [{ id: hex('host'), url: 'https://host0.example', offer: undefined as never, calls: [], next: () => undefined }],
  };
  let n = 0;
  const places: Record<string, [Call[], string, string]> = {
    offer: [it.hosts[0]!.calls, 'GET', '/v1/offer'], tick: [it.hosts[0]!.calls, 'POST', '/v1/leases/ticks'], verify: [it.payai.calls, 'POST', '/verify'], settle: [it.payai.calls, 'POST', '/settle'],
    supported: [it.payai.calls, 'GET', '/supported'], coinbase: [it.coinbase.calls, 'POST', '/settle'], read: [it.base.calls, 'eth_call', ''], home: [it.homes, 'GET', '/card'],
  };
  return {
    it, says,
    both: (a, b = a) => { says[0] = a; says[1] = b; },
    calls: (door, ...whom) => whom.forEach((name) => {
      const [calls, method, path] = places[name]!;
      calls.push({ n: ++n, door, method, path, headers: {}, body: '' });
    }),
  };
}

const ASKED: Sent = { method: 'GET', path: '/' };
/** What is waited for in a town of stubs, where nothing comes late. */
const AT_ONCE = { settleMs: 0, quietMs: 0 };
const stubsDiffer = (it: Town, may?: Difference[]): Promise<string[]> => foundIn(it, [ASKED], may, AT_ONCE);
const json = (value: unknown): Said => ({ body: JSON.stringify(value) });

test('a hash or id that no door makes by itself has to be the same, and an id stands for one other', async (t) => {
  const { it, both } = await stubs(t);
  for (const [name, value] of [['sha256', hex('x')], ['transaction', `0x${hex('x')}`], ['channelId', `0x${hex('x')}`], ['image', `a@sha256:${hex('x')}`], ['hostId', hex('x')], ['homeId', hex('x', 32)]] as const) {
    both(json({ [name]: value }), json({ [name]: value.replace(hex('x', 32), hex('y', 32)) }));
    assert.deepEqual(await stubsDiffer(it), ['body'], name);
  }
  // Those that a door makes may differ, and mean the same ever after.
  const [one, other] = [hex('one', 32), hex('other', 32)];
  both(json({ leaseId: one, next: `/v1/leases/${one}`, leaseRef: leaseRefOf(one) }), json({ leaseId: other, next: `/v1/leases/${other}`, leaseRef: leaseRefOf(other) }));
  assert.deepEqual(await stubsDiffer(it), []);
  both(json({ leaseId: one }), json({ leaseId: hex('third', 32) }));
  assert.deepEqual(await stubsDiffer(it), ['body']);
  both(json({ leaseRef: leaseRefOf(one) }), json({ leaseRef: hex('not its own') }));
  assert.deepEqual(await stubsDiffer(it), ['body'], 'a leaseRef is made from the lease');
  // Public lists have the start of one.
  both(json({ leaseId: one.slice(0, 8) }), json({ leaseId: other.slice(0, 8) }));
  assert.deepEqual(await stubsDiffer(it), []);
  both(json({ leaseId: one.slice(0, 8) }), json({ leaseId: hex('third', 8) }));
  assert.deepEqual(await stubsDiffer(it), ['body']);
  // One that was the same for both stays so.
  both(json({ leaseId: hex('same', 32) }));
  assert.deepEqual(await stubsDiffer(it), []);
  both(json({ leaseId: hex('same', 32) }), json({ leaseId: hex('new', 32) }));
  assert.deepEqual(await stubsDiffer(it), ['body']);
});

test('the order of the calls to hosts and facilitators is compared, but for free reads side by side', async (t) => {
  const order = async (one: string[], other: string[]): Promise<string[]> => {
    const { it, calls } = await stubs(t);
    calls(0, ...one);
    calls(1, ...other);
    return await stubsDiffer(it);
  };
  assert.deepEqual(await order(['verify', 'tick', 'settle'], ['verify', 'tick', 'settle']), []);
  assert.deepEqual(await order(['verify', 'tick', 'settle'], ['tick', 'verify', 'settle']), ['order of calls'], 'the host is paid before the renter is checked');
  assert.deepEqual(await order(['verify', 'tick', 'settle'], ['verify', 'settle', 'tick']), ['order of calls'], 'the renter pays before the host has counted');
  assert.deepEqual(await order(['tick', 'coinbase'], ['coinbase', 'tick']), ['order of calls']);
  assert.deepEqual(await order(['offer', 'verify'], ['verify', 'offer']), ['order of calls'], 'a read before a payment, and after it');
  assert.deepEqual(await order(['offer', 'supported', 'home', 'verify', 'read', 'tick'], ['supported', 'home', 'offer', 'read', 'verify', 'tick']), []);
});

test('a difference that is allowed in a file hides no other one in it', async (t) => {
  const { it } = await stubs(t);
  const write = (n: number, state: string, price: string, late = '1'): void => writeFileSync(join(it.doors[n]!.dataDir, 'book.json'), JSON.stringify({ state, note: 'x'.repeat(300), price, late }, null, 1));
  const first = { where: 'file book.json', a: 'open' };
  write(0, 'open', '5');
  write(1, 'shut', '5');
  const e = await sameAnswers(it, [ASKED], [], AT_ONCE).catch((e: unknown) => e);
  assert.ok(e instanceof DoorsDiffer);
  first.a = e.found[0]!.a!;
  assert.deepEqual(await stubsDiffer(it, [first]), []);
  assert.deepEqual(await stubsDiffer(it), [], 'it stays in the file, and is not told again');
  write(1, 'shut', '6');
  assert.deepEqual(await stubsDiffer(it, [first]), ['file book.json'], 'another one beside it, later');
  // Two at once are two.
  write(1, 'shut', '6', '2');
  assert.deepEqual(await stubsDiffer(it), ['file book.json', 'file book.json', 'file book.json']);
  // A call that differs is told once, and the next one of that kind again.
  for (let i = 0; i < 2; i++) {
    write(1, 'open', '5');
    it.payai.calls.push({ n: 1000 + i, door: 1, method: 'POST', path: '/verify', headers: {}, body: '' });
    assert.deepEqual(await stubsDiffer(it, [{ where: 'calls to PayAI' }, { where: 'order of calls' }]), []);
    assert.deepEqual(await stubsDiffer(it), []);
  }
});

test('an allowed difference in the calls does not hide their order', async (t) => {
  for (const [more, whom] of [['read', 'Base'], ['verify', 'PayAI'], ['home', 'homes']] as const) {
    const { it, calls } = await stubs(t);
    calls(0, 'verify', 'tick');
    calls(1, 'tick', 'verify', more);
    assert.deepEqual(await stubsDiffer(it, [{ where: `calls to ${whom}` }]), ['order of calls'], whom);
  }
  const { it, calls } = await stubs(t);
  calls(0, 'verify', 'tick');
  calls(1, 'verify', 'read', 'tick');
  assert.deepEqual(await stubsDiffer(it, [{ where: 'calls to Base' }]), [], 'a read of Base has no place in the order');
});

test('a difference that is allowed by its exact text covers nothing further on', async (t) => {
  const NOTE = 'x'.repeat(1000);
  const ends = { price: '5', sha256: hex('x') };
  // With one line more, and in one line.
  const shapes = [(value: object) => JSON.stringify(value, null, 1), (value: object) => JSON.stringify(value)];
  for (const text of shapes) {
    const exact = async (other: object): Promise<Difference> => {
      const { it, both } = await stubs(t);
      both({ body: text({ note: NOTE, ...ends }) }, { body: text(other) });
      const e = await sameAnswers(it, [ASKED], [{ where: 'header content-length' }], AT_ONCE).catch((e: unknown) => e);
      assert.ok(e instanceof DoorsDiffer);
      assert.equal(e.found.length, 1);
      return e.found[0]!;
    };
    const allowed = await exact({ more: 1, note: NOTE, ...ends });
    assert.ok(allowed.b!.includes('more') && !allowed.b!.includes('price'), 'only what differs, and a little around it');
    for (const wrong of [{ price: '6' }, { sha256: hex('y') }]) {
      const { it, both } = await stubs(t);
      both({ body: text({ note: NOTE, ...ends }) }, { body: text({ more: 1, note: NOTE, ...ends, ...wrong }) });
      assert.deepEqual(await stubsDiffer(it, [{ where: 'header content-length' }, allowed]), ['body'], JSON.stringify(wrong));
      assert.ok((await exact({ more: 1, note: NOTE, ...ends, ...wrong })).b!.includes(Object.values(wrong)[0]!), 'and it is told');
    }
  }
});

test('a door that does not look at the value of an ETag is found', async (t) => {
  const { it, says } = await stubs(t);
  const page = (headers: IncomingHttpHeaders, isRight: boolean): Said => {
    const has = headers['if-none-match'];
    return has !== undefined && (!isRight || has === '*' || has === 'W/"1-now"') ? { status: 304, headers: { etag: 'W/"1-now"' }, body: '' } : { headers: { etag: 'W/"1-now"' }, body: 'a page' };
  };
  says[0] = (headers) => page(headers, true);
  says[1] = says[0];
  assert.deepEqual(await foundIn(it, SAME_PAGE, [], AT_ONCE), []);
  says[1] = (headers) => page(headers, false);
  assert.deepEqual(await foundIn(it, SAME_PAGE, [], AT_ONCE), ['status', 'body', 'header content-length']);
});

test('a payment header that is not written as base64 has to be is found', async (t) => {
  const { it, both } = await stubs(t);
  const right = Buffer.from(JSON.stringify({ a: '???>>>' })).toString('base64');
  assert.match(right, /[+/].*=$/);
  for (const name of ['payment-required', 'payment-response']) {
    for (const wrong of [right.replaceAll('+', '-').replaceAll('/', '_'), right.replace(/=+$/, ''), `${right.slice(0, 8)}!${right.slice(8)}`]) {
      both({ body: '', headers: { [name]: right } }, { body: '', headers: { [name]: wrong } });
      assert.deepEqual(await stubsDiffer(it), [`header ${name}`], wrong);
    }
  }
});

test('a name that no answer has given is not sent', async (t) => {
  const { it, both } = await stubs(t);
  both({ status: 404, body: '' });
  for (const sent of [{ method: 'GET', path: '/v1/leases/$nobody' }, { method: 'POST', path: '/', body: { leaseId: '$nobody' } }, { ...ASKED, headers: { 'x-token': '$nobody' } }]) {
    await assert.rejects(sameAnswers(it, [sent], [], AT_ONCE), /no answer has given \$nobody/);
  }
});

test('beside a body that may differ, an ETag has to be there and in form', async (t) => {
  const { it, both } = await stubs(t);
  const tag = (body: string): string => `W/"${body.length.toString(16)}-${createHash('sha1').update(body).digest('base64').slice(0, 27)}"`;
  const may = [{ where: 'body' }];
  both({ body: 'a', headers: { etag: tag('a') } }, { body: 'b', headers: { etag: tag('b') } });
  assert.deepEqual(await stubsDiffer(it, may), []);
  for (const headers of [{}, { etag: 'W/"none"' }, { etag: tag('b').slice(2) }] as Record<string, string>[]) {
    both({ body: 'a', headers: { etag: tag('a') } }, { body: 'b', headers });
    assert.deepEqual(await stubsDiffer(it, may), ['header etag'], JSON.stringify(headers));
  }
});

test('a receipt that its signer did not sign is found, also when both doors are wrong', async (t) => {
  const { it, both } = await stubs(t);
  const receipt = buildReceipt({ kind: 'declared', door: 'https://a.example', leaseRef: hex('ref'), hostId: hex('host'), ticksPaid: 1, intervalSeconds: 3600, sha256: hex('x'), at: Date.now() });
  const right = await signReceipt(receipt, DOOR);
  both(json(right));
  assert.deepEqual(await stubsDiffer(it), []);
  const wrong = json({ ...right, signature: (await signReceipt(receipt, RENTER)).signature });
  both(json(right), wrong);
  assert.deepEqual(await stubsDiffer(it), ['receipt']);
  both(wrong);
  assert.deepEqual(await stubsDiffer(it), ['receipt']);
});

/** The names of the tests in a file. One whose name is made in a loop has it as it stands in the source. */
function namesIn(text: string): string[] {
  const names = [...text.matchAll(/^[ \t]*(?:test|it)(?:\.(?:skip|only|todo))?\(\s*(?:'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`)/gm)];
  return names.map(([, a, b, c]) => (a ?? b ?? c)!.replace(/\\(.)/g, '$1'));
}

test('every test of the 17 files is named in cases.ts, and no name is left over', () => {
  const files = globSync('src/**/*.test.ts', { cwd: ROOT }).filter((name) => !name.startsWith(join('src', 'rattle-door'))).filter((name) => readFileSync(join(ROOT, name), 'utf8').includes('doorApp(')).sort();
  assert.deepEqual(Object.keys(CASES).sort(), files);
  for (const [name, { both, ts }] of Object.entries(CASES)) {
    const text = readFileSync(join(ROOT, name), 'utf8');
    const there = namesIn(text);
    // No test is passed over because its name is written in another way.
    assert.equal(there.length, [...text.matchAll(/^[ \t]*(?:test|it)(?:\.\w+)?\(/gm)].length, `${name}: each test has a name that can be read`);
    assert.deepEqual([...both, ...Object.values(ts).flat()].sort(), there.sort(), name);
    for (const reason of Object.keys(ts)) assert.ok(reason.length > 10, `${name}: "${reason}" says why`);
  }
});

/** Each payment is asked for and paid once, and this is what the door says and has afterwards. */
test('a facilitator answers as it is told, and money moves only when it settles', async (t) => {
  const it = await start(t, { doors: ['ts', 'ts'] });
  const rent = (keep?: Record<string, string>): Sent => ({ method: 'POST', path: '/v1/rent', body: { urls: ['https://a.example/'] }, pays: 'exact', ...(keep ? { keep } : {}) });
  const paid = (): bigint => 100_000_000n - it.base.chains[0]!.balances.get(RENTER.address.toLowerCase())!;
  const statuses = (): number[] => logOf(it, 0).map(({ s }) => s);
  const price = it.hosts[0]!.offer.tickPrice + 1000n;

  await sameAnswers(it, [rent()]);
  assert.deepEqual([statuses().at(-1), paid()], [200, price]);
  it.coinbase.answer = 'slow';
  await sameAnswers(it, [rent()]);
  assert.deepEqual([statuses().at(-1), paid()], [200, 2n * price]);
  it.coinbase.answer = 'liar';
  await sameAnswers(it, [rent()]);
  assert.deepEqual([statuses().at(-1), paid()], [200, 2n * price], 'the liar moved nothing');
  it.coinbase.answer = 'no';
  await sameAnswers(it, [rent()]);
  assert.deepEqual([statuses().at(-1), paid()], [402, 2n * price]);
  // The settlement is done and its answer lost: the door finds the money on the chain.
  it.coinbase.answer = 'yes';
  it.coinbase.settles = 'lost';
  await sameAnswers(it, [rent()]);
  assert.equal(paid(), 3n * price);
  assert.ok(it.base.calls.some(({ method }) => method === 'eth_getBlockReceipts'), 'the door looked for it');
});

test('a host answers as it is told, to each door once', async (t) => {
  const it = await start(t);
  const open: Sent = { method: 'POST', path: '/v1/leases', body: { offerId: `${it.hosts[0]!.id}:town`, urls: ['https://a.example/'] } };
  const last = (): number => logOf(it, 1).at(-1)!.s;
  const isOpen = ({ method, path }: { method: string; path: string }): boolean => method === 'POST' && path === '/v1/leases';
  for (const answer of [{ status: 500, body: { error: 'internal' } }, 'leave', 'lost'] as const) {
    it.hosts[0]!.next(answer, isOpen);
    await sameAnswers(it, [open]);
    assert.equal(last(), 502, JSON.stringify(answer));
  }
  await sameAnswers(it, [open]);
  assert.equal(last(), 200);
});

test('a door that is killed starts again on the same address and folder, and a town that closes leaves nothing', async (t) => {
  const it = await start(t, { doors: ['ts'] });
  const door = it.doors[0]!;
  const { url, dataDir } = door;
  const opened = await fetch(`${url}/v1/leases`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offerId: `${it.hosts[0]!.id}:town`, urls: ['https://a.example/'] }) });
  const { leaseId } = (await opened.json()) as { leaseId: string };
  await door.stop('SIGKILL');
  await assert.rejects(fetch(`${url}/v1/door`), 'nothing answers');
  await door.start();
  assert.equal((await fetch(`${url}/v1/leases/${leaseId}`)).status, 200, 'it knows the lease');
  await door.stop();
  await door.start();
  await it.close();
  await assert.rejects(fetch(`${url}/v1/door`), 'nothing answers');
  assert.equal(existsSync(dirname(dirname(dataDir))), false);
});

test('a door may call this machine only when it listens on it alone, and there is no Rattle door yet', async () => {
  await assert.rejects(town({ doors: ['ts'], settings: { CHARTER_DOOR_HOST: '0.0.0.0' } }), /listens on 127\.0\.0\.1 only, not on 0\.0\.0\.0/);
  await assert.rejects(town({ doors: ['ts', 'rattle'] }), /not built yet/);
});

after(async () => {
  // No door outlives its town.
  const { stdout } = await promisify(execFile)('ps', ['-Ao', 'ppid,command']);
  const mine = stdout.split('\n').filter((line) => line.includes('rattle-door/ts-door.ts') && line.trim().startsWith(`${process.pid} `));
  assert.deepEqual(mine, []);
});
