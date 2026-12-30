import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { DEFAULT_DOOR, formatUsdc, idleWaitMs, runCli, sshLine, type CliDeps } from './cli.js';
import { hasSshd, startSshd } from './test-sshd.js';
import type { Answer, DoorClient } from './fund/door-client.js';

const KEY_HEX = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const HOST = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const LEASE = 'a'.repeat(32);

function keyFile(contents = `${KEY_HEX}\n`): string {
  const f = join(mkdtempSync(join(tmpdir(), 'charter-cli-')), 'payer.key');
  writeFileSync(f, contents);
  return f;
}

const offer = (id: string, over: Record<string, unknown> = {}) => ({
  offerId: id, cpu: 1, memoryMiB: 1024, intervalSeconds: 3600, tickPrice: '7000', images: ['charter-job-fetch', 'charter-home'],
  hiddenHost: false, hiddenEgress: false, expiresAt: 9_999_999_999_000, operator: 'independent', ...over,
});

interface FakeDoor {
  client: DoorClient;
  built: Array<{ doorUrl: string; key?: string; maxTickMicro: bigint }>;
  calls: string[];
  paid: unknown[];
}

/**
 * A door that lists `offers`, opens LEASE on POST /v1/leases, and keeps one lease whose host count starts at
 * `paidIntervals`. Each paid tick at the expected index counts one more and costs 7000.
 */
function fakeDoor(o: { offers?: unknown[]; paidIntervals?: number; referrals?: Record<string, unknown>; open?: unknown; access?: unknown; pitch?: Answer; grants?: Record<string, { token: string; answer: unknown }>; paidBy?: () => string | undefined; closed?: () => boolean; clock: { t: number } }): FakeDoor {
  const calls: string[] = [];
  const paid: unknown[] = [];
  let count = o.paidIntervals ?? 0;
  let paidThrough: number | undefined = count > 0 ? o.clock.t : undefined;
  let state = count > 0 ? 'running' : 'awaiting_first_tick';
  const lease = () => ({ id: LEASE, offerId: `${HOST}:o1`, job: { image: 'charter-job-fetch', args: {} }, state: o.closed?.() ? 'closed' : state, createdAt: 0, paidIntervals: count, ...(paidThrough ? { paidThrough } : {}), ...(o.access !== undefined ? { access: o.access } : {}) });
  const ok = (body: unknown): Answer => ({ status: 200, body });
  const client: DoorClient = {
    payTo: `0x${'2'.repeat(40)}`,
    get: async (path, headers) => {
      if (path.startsWith('/v1/grants/')) {
        const id = decodeURIComponent(path.slice('/v1/grants/'.length));
        const token = headers?.['x-grant-token'];
        calls.push(`GET ${path} token=${token}`);
        const g = o.grants?.[id];
        if (!g) return { status: 404, body: { error: 'not_found' } };
        if (token !== g.token) return { status: 403, body: { error: 'bad_token' } };
        return ok(g.answer);
      }
      calls.push(`GET ${path}`);
      if (path === '/v1/offers') return ok(o.offers ?? [offer(`${HOST}:o1`)]);
      if (path === `/v1/leases/${LEASE}`) {
        const by = o.paidBy?.();
        return ok({ lease: lease(), stopped: false, offer: offer(`${HOST}:o1`), ...(by ? { paidBy: by } : {}) });
      }
      if (path.startsWith('/v1/referrals/')) {
        const a = path.slice('/v1/referrals/'.length).toLowerCase();
        const found = o.referrals?.[a];
        if (found) return ok(found);
        return ok({ address: a, bps: 1000, hours: 0, earned: '0', paid: '0', owed: '0', held: false, payouts: [] });
      }
      return { status: 404, body: { error: 'not_found' } };
    },
    post: async (path, json) => {
      calls.push(`POST ${path} ${JSON.stringify(json)}`);
      if (path === '/v1/grants') return o.pitch ?? { status: 201, body: { grantId: 'g1', grantToken: 'tok1', state: 'queued', next: '/v1/grants/g1' } };
      return ok(o.open ?? { leaseId: LEASE, state: 'awaiting_first_tick' });
    },
    pay: async (path, json) => {
      calls.push(`PAY ${path}`);
      paid.push(json);
      const index = (json as { index: number }).index;
      if (index !== count) return { status: 409, body: { error: 'out_of_order', expected: count } };
      count++;
      state = 'running';
      paidThrough = (paidThrough ?? o.clock.t) + 3_600_000;
      return { status: 200, body: { paidIntervals: count, paidThrough, duplicate: false }, paid: 7000n };
    },
    fund: async () => assert.fail('the CLI never calls fund'),
  };
  return { client, built: [], calls, paid };
}

async function cli(argv: string[], env: Record<string, string | undefined> = {}, door?: FakeDoor, clock = { t: 1_000_000 }) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: Partial<CliDeps> = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    now: () => clock.t,
    sleep: async (ms) => void (clock.t += ms),
    client: async (o) => {
      if (!door) assert.fail('no door client expected');
      door.built.push(o);
      return door.client;
    },
  };
  const code = await runCli(argv, env, deps);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('rent without CHARTER_KEY_FILE exits 2 with usage', async () => {
  const r = await cli(['rent', '--urls', 'https://e.com', '--max-intervals', '1']);
  assert.equal(r.code, 2);
  assert.match(r.err, /CHARTER_KEY_FILE/);
  assert.match(r.err, /^usage:/m);
  assert.equal(r.out, '');
});

test('CHARTER_PAYER set prints that it is gone', async () => {
  const r = await cli(['renew', '--lease', LEASE, '--max-intervals', '1'], { CHARTER_PAYER: 'url', CHARTER_KEY_FILE: keyFile() });
  assert.equal(r.code, 2);
  assert.match(r.err, /CHARTER_PAYER is gone/);
  assert.match(r.err, /^usage:/m);
});

test('CHARTER_OFFER_JSON, --relay and `charter payer` are gone too: usage and exit 2, no door called', async () => {
  for (const [argv, env, says] of [
    [['offers'], { CHARTER_OFFER_JSON: '{}' }, /CHARTER_OFFER_JSON is gone/],
    [['offers', '--relay', 'wss://r'], {}, /--relay is gone/],
    [['payer'], {}, /charter payer is gone/],
    [[], {}, /^usage:/],
    [['nope'], {}, /^usage:/],
  ] as const) {
    const r = await cli([...argv], { ...env });
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, says);
    assert.match(r.err, /^usage:/m);
  }
});

test('a repeated flag exits 2 before any door is called, never last-wins', async () => {
  const ref = '0xab5801a7d398351b8be11c439e05c5b3259aec9b';
  const other = '0x0000000000000000000000000000000000000001';
  for (const argv of [
    ['rent', '--urls', 'https://e.com', '--max-intervals', '1', '--referral', ref, '--referral', other],
    ['rent', '--urls', 'https://e.com', '--max-intervals', '1', '--max-intervals', '9'],
    ['renew', '--lease', LEASE, '--lease', LEASE, '--max-intervals', '1'],
    ['grant', 'pitch', '--name', 'Ada', '--keys', 'mine.pub', '--keys', 'theirs.pub', '--pitch-file', 'pitch.txt'],
    ['offers', '--door', 'https://a.example', '--door=https://b.example'],
    ['status', LEASE, '--json', '--json'],
  ]) {
    const door = fakeDoor({ clock: { t: 0 } });
    const r = await cli(argv, { CHARTER_KEY_FILE: keyFile() }, door);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /given more than once/, argv.join(' '));
    assert.match(r.err, /^usage:/m);
    assert.deepEqual(door.calls, []);
    assert.deepEqual(door.built, []);
  }
});

test('renew pays from the host\'s paid count', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ paidIntervals: 3, clock });
  const r = await cli(['renew', '--lease', LEASE, '--max-intervals', '1', '--json'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(door.paid, [{ index: 3 }]);
  const j = JSON.parse(r.out);
  assert.equal(j.leaseId, LEASE);
  assert.equal(j.paidIntervals, 4);
  assert.equal(j.spent, '7000');
  // The key file's hex key, with the default door and the default cap.
  assert.deepEqual(door.built, [{ doorUrl: DEFAULT_DOOR, key: `0x${KEY_HEX}`, maxTickMicro: 20000n }]);
});

test('renew pays nothing while an allowance pays the lease, then pays from the host\'s count once it stops', async () => {
  const clock = { t: 1_000_000 };
  let reads = 0;
  // The allowance pays for the first three reads of the lease, then ends.
  const door = fakeDoor({ paidIntervals: 3, clock, paidBy: () => (++reads <= 3 ? 'allowance' : undefined) });
  const r = await cli(['renew', '--lease', LEASE, '--max-intervals', '1', '--json'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /lease a+ is paid by an allowance: renew pays nothing while it is/);
  assert.match(r.err, /is no longer paid by an allowance or a grant: renew pays it from here/);
  assert.deepEqual(door.paid, [{ index: 3 }], 'one tick, and only after the allowance ended');
  const firstPay = door.calls.findIndex((c) => c.startsWith('PAY'));
  assert.equal(door.calls.slice(0, firstPay).filter((c) => c === `GET /v1/leases/${LEASE}`).length, 5, 'three reads while the allowance paid, the fourth found it gone, the fifth is the pay loop\'s own');
  assert.equal(JSON.parse(r.out).paidIntervals, 4);
});

test('renew on a lease a grant pays never pays, and stops when the lease closes', async () => {
  const clock = { t: 1_000_000 };
  let reads = 0;
  const door = fakeDoor({ paidIntervals: 3, clock, paidBy: () => 'grant', closed: () => ++reads > 5 });
  const r = await cli(['renew', '--lease', LEASE, '--max-intervals', '720'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  // A closed lease exits 1, as renew on any closed lease does.
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /paid by a grant/);
  assert.doesNotMatch(r.err, /no longer paid/);
  assert.deepEqual(door.paid, []);
  assert.equal(door.calls.filter((c) => c.startsWith('PAY')).length, 0);
});

test('idleWaitMs reads again when the next tick comes due, at least a minute and at most an interval apart', () => {
  const now = 10_000_000;
  // An hourly lease paid 50 minutes ahead is due (30 minutes before its end) in 20 minutes.
  assert.equal(idleWaitMs(now + 50 * 60_000, 3600, now), 20 * 60_000);
  // Already due (the biller is ticking now): a minute, not a busy loop.
  assert.equal(idleWaitMs(now + 10 * 60_000, 3600, now), 60_000);
  // Paid far ahead or no paid time yet: one interval.
  assert.equal(idleWaitMs(now + 10 * 3_600_000, 3600, now), 3_600_000);
  assert.equal(idleWaitMs(undefined, 3600, now), 3_600_000);
});

test('renew --from that is not the host\'s count pays nothing and exits 2', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ paidIntervals: 3, clock });
  const r = await cli(['renew', '--lease', LEASE, '--from', '2', '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 2);
  assert.match(r.err, /--from 2 does not match the host's paid intervals 3/);
  assert.deepEqual(door.paid, []);
});

test('rent with no --offer opens on the door\'s first offer that runs the job, even when a later one is cheaper, and pays from tick 0', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({
    clock,
    offers: [offer(`${OTHER}:python`, { tickPrice: '1000', images: ['charter-job-python'] }), offer(`${HOST}:o1`), offer(`${OTHER}:cheap`, { tickPrice: '2000' })],
  });
  const r = await cli(['rent', '--urls', 'https://e.com/a,https://e.com/b', '--max-intervals', '2', '--json'], { CHARTER_KEY_FILE: keyFile(), CHARTER_DOOR_URL: 'https://door.example' }, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.ok(door.calls.includes(`POST /v1/leases ${JSON.stringify({ offerId: `${HOST}:o1`, urls: ['https://e.com/a', 'https://e.com/b'] })}`), door.calls.join('\n'));
  assert.deepEqual(door.paid, [{ index: 0 }, { index: 1 }]);
  assert.equal(JSON.parse(r.out).spent, '14000');
  assert.equal(door.built[0]!.doorUrl, 'https://door.example');
});

test('I2: rent takes the first offer in the door\'s order it can use: never one over CHARTER_MAX_TICK, funding waiting, or (for a home) with no free slot', async () => {
  const keys = join(mkdtempSync(join(tmpdir(), 'charter-cli-')), 'keys.pub');
  writeFileSync(keys, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@b\n');
  const offers = [
    offer(`${OTHER}:dear`, { tickPrice: '20000' }),
    offer(`${OTHER}:waiting`, { record: { funding: 'waiting' } }),
    offer(`${OTHER}:full`, { home: { diskGiB: 2, retentionDays: 7, slots: 1, free: 0 } }),
    offer(`${HOST}:o1`, { home: { diskGiB: 2, retentionDays: 7, slots: 1, free: 1 } }),
  ];
  const opened = async (args: string[]): Promise<string[]> => {
    const clock = { t: 1_000_000 };
    const door = fakeDoor({ clock, offers });
    const r = await cli(['rent', ...args, '--max-intervals', '1', '--json'], { CHARTER_KEY_FILE: keyFile(), CHARTER_MAX_TICK: '10000' }, door, clock);
    assert.equal(r.code, 0, r.err);
    return door.calls.filter((c) => c.startsWith('POST /v1/leases'));
  };
  const fetchOpen = await opened(['--urls', 'https://e.com']);
  assert.equal(fetchOpen.length, 1);
  assert.match(fetchOpen[0]!, new RegExp(`"offerId":"${OTHER}:full"`), 'a full home slot does not matter to a fetch job');
  const homeOpen = await opened(['--home', keys]);
  assert.equal(homeOpen.length, 1);
  assert.match(homeOpen[0]!, new RegExp(`"offerId":"${HOST}:o1"`));
  // Every usable offer over the cap: refused by price, nothing opened.
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock, offers: [offers[0]!, offers[1]!] });
  const r = await cli(['rent', '--urls', 'https://e.com', '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile(), CHARTER_MAX_TICK: '10000' }, door, clock);
  assert.equal(r.code, 1);
  assert.match(r.err, /above CHARTER_MAX_TICK/);
  assert.ok(!door.calls.some((c) => c.startsWith('POST') || c.startsWith('PAY')));
});

test('rent --offer refuses a funding-waiting offer, and a home offer with no free slot, before opening anything', async () => {
  const keys = join(mkdtempSync(join(tmpdir(), 'charter-cli-')), 'keys.pub');
  writeFileSync(keys, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@b\n');
  const offers = [
    offer(`${OTHER}:waiting`, { record: { funding: 'waiting' } }),
    offer(`${OTHER}:full`, { home: { diskGiB: 2, retentionDays: 7, slots: 1, free: 0 } }),
  ];
  const refused = async (args: string[], pattern: RegExp): Promise<void> => {
    const clock = { t: 1_000_000 };
    const door = fakeDoor({ clock, offers });
    const r = await cli(['rent', ...args, '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, pattern);
    assert.ok(!door.calls.some((c) => c.startsWith('POST') || c.startsWith('PAY')), door.calls.join('\n'));
  };
  await refused(['--offer', `${OTHER}:waiting`, '--urls', 'https://e.com'], /waiting for the door's funding/);
  await refused(['--offer', `${OTHER}:full`, '--home', keys], /no free home slot/);
});

test('rent refuses an offer dearer than CHARTER_MAX_TICK before opening anything', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock });
  const r = await cli(['rent', '--offer', `${HOST}:o1`, '--urls', 'https://e.com', '--max-intervals', '1', '--door', 'https://d.example'],
    { CHARTER_KEY_FILE: keyFile(), CHARTER_MAX_TICK: '5000' }, door, clock);
  assert.equal(r.code, 1);
  assert.match(r.err, /0\.007 USDC a tick, above CHARTER_MAX_TICK \(0\.005 USDC\)/);
  assert.ok(!door.calls.some((c) => c.startsWith('POST') || c.startsWith('PAY')));
  assert.equal(door.built[0]!.maxTickMicro, 5000n);
  assert.equal(door.built[0]!.doorUrl, 'https://d.example');
});

test('rent --json names the lease a moved home open created when the holder is over CHARTER_MAX_TICK', async () => {
  const keys = join(mkdtempSync(join(tmpdir(), 'charter-cli-')), 'keys.pub');
  writeFileSync(keys, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@b\n');
  const clock = { t: 1_000_000 };
  // The named offer is under the cap; the door opens the home on its holder (HOST:o1, 7000), over it.
  const door = fakeDoor({ clock, offers: [offer(`${OTHER}:cheap`, { tickPrice: '5000', home: { diskGiB: 2, retentionDays: 7, slots: 1, free: 1 } })] });
  const r = await cli(['rent', '--offer', `${OTHER}:cheap`, '--home', keys, '--max-intervals', '1', '--json'],
    { CHARTER_KEY_FILE: keyFile(), CHARTER_MAX_TICK: '6000' }, door, clock);
  assert.equal(r.code, 1);
  assert.match(r.err, /above CHARTER_MAX_TICK/);
  // The open already happened and nothing was paid: the lease id must reach the caller, so it can
  // renew that lease (after raising the cap) instead of opening another.
  assert.match(r.err, new RegExp(LEASE));
  assert.deepEqual(door.paid, []);
});

test('rent --json names the paid lease on stderr when a later read fails', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock });
  const get = door.client.get;
  // Tick 0 is paid, then the door cannot reach the host for the next read.
  door.client.get = async (path) =>
    path === `/v1/leases/${LEASE}` ? { status: 502, body: { error: 'host_unreachable' } } : get(path);
  const r = await cli(['rent', '--urls', 'https://e.com', '--max-intervals', '1', '--json'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.match(r.err, /502 host_unreachable/);
  // The lease is paid and running: its id must reach the caller (on stderr, where progress goes),
  // or it can neither read the output it paid for nor renew the lease.
  assert.match(r.err, new RegExp(`opened lease ${LEASE}`));
  assert.deepEqual(door.paid, [{ index: 0 }]);
});

test('a key file that is not a hex key is refused without printing it', async () => {
  const r = await cli(['renew', '--lease', LEASE, '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile('not a key secret-ish\n') });
  assert.equal(r.code, 1);
  assert.match(r.err, /CHARTER_KEY_FILE \S+ must hold one hex private key/);
  assert.doesNotMatch(r.err, /secret-ish/);
});

test('offers lists what the door lists, with no key', async () => {
  const door = fakeDoor({ clock: { t: 0 }, offers: [offer(`${HOST}:o1`, { home: { diskGiB: 10, retentionDays: 7, slots: 2, free: 1 } })] });
  const r = await cli(['offers'], {}, door);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^${HOST}:o1  0\\.007 USDC per 3600s tick`));
  assert.match(r.out, /home 10 GiB, 1 of 2 free/);
  assert.equal(door.built[0]!.key, undefined);
});

test('status reads the lease from the door, with no key', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ paidIntervals: 2, clock });
  const r = await cli(['status', LEASE, '--json'], {}, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { leaseId: LEASE, state: 'running', paidIntervals: 2, paidThrough: 1_000_000, offerId: `${HOST}:o1` });
  const missing = await cli(['status', 'f'.repeat(32)], {}, fakeDoor({ clock }));
  assert.equal(missing.code, 1);
  assert.match(missing.err, /404 not_found/);
});

test('rent --json on a lease whose host refuses to boot reports the close reason and the boot error', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock, open: { leaseId: LEASE, state: 'closed', closedReason: 'boot_failed', error: 'arg_not_allowed' } });
  const r = await cli(['rent', '--urls', 'https://e.com', '--max-intervals', '1', '--json'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 1, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.state, 'closed');
  assert.equal(j.closedReason, 'boot_failed');
  assert.equal(j.error, 'arg_not_allowed');
  assert.equal(j.spent, '0');
  assert.deepEqual(door.paid, [], 'a lease that never booted pays no tick');
});

test('status --json on a home lease reports how to reach it', async () => {
  const clock = { t: 1_000_000 };
  const access = { ssh: { host: 'host.example.com', port: 2222, user: 'tenant' } };
  const door = fakeDoor({ paidIntervals: 2, clock, access });
  const r = await cli(['status', LEASE, '--json'], {}, door, clock);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.state, 'running');
  assert.deepEqual(j.access, access);
});

test('status --json omits access the text path would refuse to print', async () => {
  const clock = { t: 1_000_000 };
  const bad: unknown[] = [
    {},
    { ssh: { host: '-oProxyCommand=x', port: 22, user: 'tenant' } },
    { ssh: { host: 'host.example.com', port: 2222, user: 'root' } },
    { ssh: { host: 'host.example.com', port: 0, user: 'tenant' } },
    { ssh: { host: 'host.example.com', port: 70000, user: 'tenant' } },
  ];
  for (const access of bad) {
    const door = fakeDoor({ paidIntervals: 2, clock, access });
    const r = await cli(['status', LEASE, '--json'], {}, door, clock);
    assert.equal(r.code, 0, r.err);
    assert.equal('access' in JSON.parse(r.out), false, JSON.stringify(access));
  }
});

test('status --json reports only the validated ssh fields', async () => {
  const clock = { t: 1_000_000 };
  const access = { ssh: { host: 'host.example.com', port: 2222, user: 'tenant', extra: 'junk' }, onion: { host: 'x.onion', port: 22, user: 'tenant' } };
  const door = fakeDoor({ paidIntervals: 2, clock, access });
  const r = await cli(['status', LEASE, '--json'], {}, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).access, { ssh: { host: 'host.example.com', port: 2222, user: 'tenant' } });
});

test('status --json reports the onion login and https address the text path prints', async () => {
  const clock = { t: 1_000_000 };
  const ssh = { host: 'host.example.com', port: 22003, user: 'tenant' };
  const onion = { host: `${'x'.repeat(56)}.anyone`, port: 22, user: 'tenant' };
  const http = { url: 'https://habc123.homes.example.com', port: 8080 };
  const json = async (access: unknown) => {
    const r = await cli(['status', LEASE, '--json'], {}, fakeDoor({ paidIntervals: 2, clock, access }), clock);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out).access;
  };
  assert.deepEqual(await json({ ssh, onion: { ...onion, extra: 'junk' }, http: { ...http, extra: 'junk' } }), { ssh, onion, http });
  assert.deepEqual(await json({ ssh, onion: { ...onion, host: '198.51.100.9' }, http: { ...http, url: 'http://habc.example.com' } }), { ssh },
    'an onion slot without an onion name and an http address that is not https://<name> are still dropped');
  assert.deepEqual(await json({ onion: { ...onion, extra: 'junk' }, http: { ...http, extra: 'junk' } }), { onion, http },
    'a lease whose ssh way in was dropped by the door still keeps its onion login and https address');
  assert.deepEqual(await json({ ssh: { host: '127.0.0.1', port: 22, user: 'tenant' }, onion, http }), { onion, http },
    'a refused ssh way in is dropped without dropping a valid onion login or https address');
  assert.deepEqual(await json({ onion }), { onion });
  assert.deepEqual(await json({ http: { ...http, static: true } }), { http: { ...http, static: true } });
  assert.equal(await json({ ssh: { host: '127.0.0.1', port: 22, user: 'tenant' }, http: { url: 'https://127.0.0.1', port: 8080 } }), undefined,
    'when every way in is refused, access is still omitted');
});

const REF = `0x${'1a'.repeat(20)}`;
/** The door's answer for REF: 3 hours, 2100 earned, 1000 paid, payouts held, two payouts. */
const REF_ANSWER = {
  address: REF,
  bps: 1000,
  hours: 3,
  earned: '2100',
  paid: '1000',
  owed: '1100',
  held: true,
  payouts: [
    { amount: '1000', tx: `0x${'9'.repeat(64)}`, at: 1_700_000_000_000 },
    { amount: '500', tx: `0x${'8'.repeat(64)}`, at: 1_699_000_000_000 },
  ],
};

test('referral prints the rate, hours and USDC totals with no key, and the latest payouts with their hashes', async () => {
  const door = fakeDoor({ clock: { t: 0 }, referrals: { [REF]: REF_ANSWER } });
  const r = await cli(['referral', REF], {}, door);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.split('\n').slice(0, 7), [
    `referral ${REF}`,
    'rate 1000 bps',
    'hours 3',
    'earned 0.0021 USDC',
    'paid 0.001 USDC',
    'owed 0.0011 USDC',
    'payouts held',
  ]);
  assert.match(r.out, /payout 0.001 USDC 0x9{64} 2023-11-14T22:13:20\.000Z/);
  assert.match(r.out, /payout 0.0005 USDC 0x8{64}/);
  assert.deepEqual(door.calls, [`GET /v1/referrals/${REF}`]);
  assert.equal(door.built[0]!.key, undefined);
});

test('referral --json prints the door\'s answer as is', async () => {
  const door = fakeDoor({ clock: { t: 0 }, referrals: { [REF]: REF_ANSWER } });
  const r = await cli(['referral', REF, '--json'], {}, door);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), REF_ANSWER);
});

test('referral for an address the door never saw prints zeros, not an error', async () => {
  const door = fakeDoor({ clock: { t: 0 } });
  const unseen = `0x${'2b'.repeat(20)}`;
  const r = await cli(['referral', unseen], {}, door);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, [
    `referral ${unseen}`,
    'rate 1000 bps',
    'hours 0',
    'earned 0 USDC',
    'paid 0 USDC',
    'owed 0 USDC',
    'payouts not held',
    'no payouts',
  ].join('\n'));
});

/** A mixed-case address whose checksum is wrong: one letter of a checksummed address flipped. */
function brokenChecksum(a: string): string {
  const c = getAddress(a);
  const i = [...c].findIndex((ch, n) => n > 1 && /[a-f]/i.test(ch));
  const ch = c[i]!;
  return c.slice(0, i) + (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()) + c.slice(i + 1);
}

test('a malformed referral address exits 1 before any request', async () => {
  const clock = { t: 0 };
  for (const bad of ['nope', '0x123', brokenChecksum(REF), `0x${'0'.repeat(40)}`]) {
    const door = fakeDoor({ clock });
    const r = await cli(['referral', bad], {}, door);
    assert.equal(r.code, 1, bad);
    assert.match(r.err, /is not a referral address/);
    assert.deepEqual(door.calls, [], 'no request');
    assert.deepEqual(door.built, [], 'no client built');
  }
});

test('referral with no address exits 2 with usage', async () => {
  const r = await cli(['referral'], {}, fakeDoor({ clock: { t: 0 } }));
  assert.equal(r.code, 2);
  assert.match(r.err, /referral takes <address>/);
  assert.match(r.err, /^usage:/m);
  const two = await cli(['referral', REF, REF], {}, fakeDoor({ clock: { t: 0 } }));
  assert.equal(two.code, 2);
  assert.match(two.err, /referral takes <address>/);
});

test('status on a home prints the onion way in and the https address the host published', async () => {
  const onion = `${'x'.repeat(56)}.anyone`;
  const ssh = { host: 'host.example.com', port: 22003, user: 'tenant' };
  const statusWith = async (access: unknown) => {
    const door = fakeDoor({ paidIntervals: 2, clock: { t: 1_000_000 } });
    const get = door.client.get;
    door.client.get = async (path) => {
      const a = await get(path);
      return path === `/v1/leases/${LEASE}` ? { ...a, body: { ...a.body, lease: { ...a.body.lease, access } } } : a;
    };
    const r = await cli(['status', LEASE], {}, door);
    assert.equal(r.code, 0, r.err);
    return r.out.split('\n');
  };
  const full = await statusWith({ ssh, onion: { host: onion, port: 22, user: 'tenant' }, http: { url: 'https://habc123.homes.example.com', port: 8080 } });
  assert.ok(full.includes('ssh -p 22003 tenant@host.example.com'), full.join('\n'));
  assert.ok(full.some((l) => l.includes(`tenant@${onion}`) && l.includes('ProxyCommand')), full.join('\n'));
  assert.ok(full.includes('https://habc123.homes.example.com (port 8080 in the home)'), full.join('\n'));

  const plain = await statusWith({ ssh });
  assert.equal(plain.at(-1), 'ssh -p 22003 tenant@host.example.com', 'an ssh-only home prints what it printed before');
  for (const url of ['http://habc.example.com', 'https://u:p@habc.example.com', 'https://habc.example.com/x', 'https://-x.example.com', 'https://h.anyone', 'javascript:alert(1)', 42]) {
    const out = await statusWith({ ssh, http: { url, port: 8080 } });
    assert.equal(out.at(-1), 'ssh -p 22003 tenant@host.example.com', `no https address printed: ${String(url)}`);
  }
  const publicOnion = await statusWith({ ssh, onion: { host: '198.51.100.9', port: 22, user: 'tenant' } });
  assert.equal(publicOnion.at(-1), 'ssh -p 22003 tenant@host.example.com', 'a public host in the onion slot is not printed');
});

test('rent --home and renew print each way into the home once, the onion when a later read first shows it', async () => {
  const keys = join(mkdtempSync(join(tmpdir(), 'charter-cli-')), 'keys.pub');
  writeFileSync(keys, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@b\n');
  const onion = `${'x'.repeat(56)}.anyone`;
  const ssh = { host: 'host.example.com', port: 22003, user: 'tenant' };
  const http = { url: 'https://habc123.homes.example.com', port: 8080 };
  const sshText = 'ssh -p 22003 tenant@host.example.com';
  const httpText = 'https://habc123.homes.example.com (port 8080 in the home)';
  // The host publishes ssh and http at once, and the onion beside them once anon writes its hostname (host/loop.ts).
  const run = async (argv: string[], early: unknown, late: unknown) => {
    const clock = { t: 1_000_000 };
    const door = fakeDoor({ clock, paidIntervals: argv[0] === 'renew' ? 1 : 0, offers: [offer(`${HOST}:o1`, { home: { diskGiB: 2, retentionDays: 7, slots: 1, free: 1 } })] });
    const get = door.client.get;
    let reads = 0;
    door.client.get = async (path) => {
      const a = await get(path);
      if (path !== `/v1/leases/${LEASE}`) return a;
      const access = ++reads <= 2 ? early : late;
      return { ...a, body: { ...a.body, lease: { ...a.body.lease, access } } };
    };
    const r = await cli(argv, { CHARTER_KEY_FILE: keyFile() }, door, clock);
    assert.equal(r.code, 0, r.err);
    assert.ok(reads > 3, `reads ${reads}`);
    return r.err.split('\n');
  };
  const count = (lines: string[], want: (l: string) => boolean) => lines.filter(want).length;
  const isOnion = (l: string) => l.includes(`tenant@${onion}`) && l.includes('ProxyCommand');
  for (const argv of [['rent', '--home', keys, '--max-intervals', '2'], ['renew', '--lease', LEASE, '--max-intervals', '2']]) {
    const err = await run(argv, { ssh, http }, { ssh, http, onion: { host: onion, port: 22, user: 'tenant' } });
    assert.equal(count(err, (l) => l === sshText), 1, err.join('\n'));
    assert.equal(count(err, (l) => l === httpText), 1, err.join('\n'));
    assert.equal(count(err, isOnion), 1, err.join('\n'));

    const plain = await run(argv, { ssh }, { ssh });
    assert.deepEqual(plain.filter((l) => !/^(opened lease|paid tick) /.test(l)), [sshText], 'an ssh-only home prints what it printed before');
  }
});

test('address prints the key file\'s address', async () => {
  const r = await cli(['address'], { CHARTER_KEY_FILE: keyFile(`0x${KEY_HEX}`) });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, privateKeyToAccount(`0x${KEY_HEX}`).address);
});

test('formatUsdc prints micro-USDC as a decimal', () => {
  assert.equal(formatUsdc(1_000_000n), '1');
  assert.equal(formatUsdc(5000n), '0.005');
});

test('public access prints ssh -p', () => {
  assert.equal(sshLine({ ssh: { host: '37.27.86.235', port: 22003, user: 'tenant' } }), 'ssh -p 22003 tenant@37.27.86.235');
});

test('a non-public ssh target prints no line', () => {
  for (const host of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '0.0.0.0', 'localhost', 'router.local', '127.1', '0x7f.0.0.1', '0x7f.1', '0xa9.0xfe.0xa9.0xfe']) {
    assert.equal(sshLine({ ssh: { host, port: 22003, user: 'tenant' } }), undefined, host);
  }
  // A hex-looking label beside a real name is still a DNS name, not an inet_aton address.
  assert.equal(sshLine({ ssh: { host: '0x7f.example.com', port: 22003, user: 'tenant' } }), 'ssh -p 22003 tenant@0x7f.example.com');
});

test('onion access still prints the ProxyCommand line', () => {
  const host = `${'a'.repeat(56)}.anyone`;
  assert.equal(sshLine({ ssh: { host, port: 22, user: 'tenant' } }), `ssh -o ProxyCommand="nc -x 127.0.0.1:<your Anyone SOCKS port> %h %p" tenant@${host}`);
});

test('an invalid access prints no ssh line', () => {
  const ok = { host: '37.27.86.235', port: 22003, user: 'tenant' };
  for (const ssh of [
    { ...ok, host: 'x; curl evil|sh' },
    { ...ok, host: '-oProxyCommand=x' },
    { ...ok, host: 'foo.anyone' },
    { ...ok, port: 0 },
    { ...ok, port: 65536 },
    { ...ok, port: 22.5 },
    { ...ok, user: 'root' },
    { ...ok, host: `${'a'.repeat(56)}.anyone`, port: 2222 },
  ]) assert.equal(sshLine({ ssh }), undefined, JSON.stringify(ssh));
});

test('with no CHARTER_MAX_TICK the cap is 0.02 USDC: rent pays up to 20000 a tick', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock });
  await cli(['rent', '--offer', `${HOST}:o1`, '--urls', 'https://e.com', '--max-intervals', '1', '--door', 'https://d.example'],
    { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(door.built[0]!.maxTickMicro, 20_000n);
});

test('rent --referral sends the referral, lower case, in the open body', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock });
  const named = privateKeyToAccount(`0x${KEY_HEX}`).address;
  const r = await cli(['rent', '--urls', 'https://e.com', '--max-intervals', '1', '--json', '--referral', named], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 0, r.err);
  const open = door.calls.find((c) => c.startsWith('POST /v1/leases'));
  assert.ok(open?.includes(`"referral":"${named.toLowerCase()}"`), door.calls.join('\n'));
  assert.deepEqual(door.paid, [{ index: 0 }]);
});

test('rent --referral with a bad address exits 1 and pays nothing', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock });
  const checksummed = privateKeyToAccount(`0x${KEY_HEX}`).address;
  const badChecksum = checksummed.replace(/[A-F]/, (ch) => ch.toLowerCase());
  for (const bad of ['0x123', `0x${'0'.repeat(40)}`, badChecksum]) {
    const r = await cli(['rent', '--urls', 'https://e.com', '--max-intervals', '1', '--referral', bad], { CHARTER_KEY_FILE: keyFile() }, door, clock);
    assert.equal(r.code, 1, bad);
    assert.match(r.err, /not a referral address/);
  }
  assert.deepEqual(door.calls, []);
  assert.deepEqual(door.paid, []);
});

test('rent without --referral sends no referral field', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock });
  const r = await cli(['rent', '--urls', 'https://e.com', '--max-intervals', '1', '--json'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 0, r.err);
  const open = door.calls.find((c) => c.startsWith('POST /v1/leases'));
  assert.ok(open && !open.includes('referral'), door.calls.join('\n'));
});

test('status says when the door stopped the lease, though the host still runs it', async () => {
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ paidIntervals: 2, clock });
  const get = door.client.get;
  door.client.get = async (path) => {
    const a = await get(path);
    return path === `/v1/leases/${LEASE}` ? { ...a, body: { ...(a.body as object), stopped: true } } : a;
  };
  const text = await cli(['status', LEASE], {}, door, clock);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^state running$/m);
  assert.match(text.out, /^the door stopped this lease: it takes no further payment$/m);
  const json = await cli(['status', LEASE, '--json'], {}, door, clock);
  assert.equal(json.code, 0, json.err);
  assert.equal(JSON.parse(json.out).stopped, true);
});

const PUBKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl a@b';

function textFile(name: string, contents: string): string {
  const f = join(mkdtempSync(join(tmpdir(), 'charter-cli-')), name);
  writeFileSync(f, contents);
  return f;
}

const pitchArgs = (over: string[] = []) => [
  'grant', 'pitch', '--name', 'Ada', '--keys', textFile('keys.pub', `${PUBKEY}\n`), '--pitch-file', textFile('pitch.txt', 'a small agent that keeps notes\n'), ...over,
];

test('grant pitch posts the pitch with no key file and prints the grant id and token to keep', async () => {
  const door = fakeDoor({ clock: { t: 0 } });
  const r = await cli(pitchArgs(), {}, door);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.split('\n'), [
    'grant g1',
    'state queued',
    'grant token tok1',
    'keep the grant token: it is the only way to read your lease id later',
    'read it with: charter grant status g1 --token <grantToken>',
  ]);
  assert.deepEqual(door.calls, [
    `POST /v1/grants ${JSON.stringify({ name: 'Ada', pitch: 'a small agent that keeps notes', sshKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'] })}`,
  ]);
  assert.equal(door.built[0]!.key, undefined);
  assert.deepEqual(door.paid, []);
});

test('grant pitch --json prints the grant id, token, state and next path; --image and --link ride along', async () => {
  const door = fakeDoor({ clock: { t: 0 } });
  const r = await cli(pitchArgs(['--image', 'charter-hermes', '--link', 'https://example.com/work', '--json']), {}, door);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), { grantId: 'g1', grantToken: 'tok1', state: 'queued', next: '/v1/grants/g1' });
  const sent = JSON.parse(door.calls[0]!.slice('POST /v1/grants '.length));
  assert.equal(sent.image, 'charter-hermes');
  assert.equal(sent.link, 'https://example.com/work');
});

test('grant pitch refuses a malformed key file, an empty pitch and a non-https link with exit 1 before any request', async () => {
  const cases: Array<{ argv: string[]; says: RegExp }> = [
    { argv: ['grant', 'pitch', '--name', 'Ada', '--keys', textFile('keys.pub', 'not a key\n'), '--pitch-file', textFile('pitch.txt', 'hi')], says: /1 to 8 SSH public keys/ },
    { argv: ['grant', 'pitch', '--name', 'Ada', '--keys', textFile('keys.pub', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n'), '--pitch-file', textFile('pitch.txt', 'hi')], says: /private key/ },
    { argv: ['grant', 'pitch', '--name', 'Ada', '--keys', textFile('keys.pub', ''), '--pitch-file', textFile('pitch.txt', 'hi')], says: /1 to 8 SSH public keys/ },
    { argv: ['grant', 'pitch', '--name', 'Ada', '--keys', textFile('keys.pub', `${PUBKEY}\n`), '--pitch-file', textFile('pitch.txt', '  \n')], says: /the pitch is 1 to 2000/ },
    { argv: ['grant', 'pitch', '--name', 'Ada', '--keys', textFile('keys.pub', `${PUBKEY}\n`), '--pitch-file', textFile('pitch.txt', 'x'.repeat(2001))], says: /the pitch is 1 to 2000/ },
    { argv: pitchArgs(['--link', 'http://example.com/work']), says: /https:\/\/ only/ },
    { argv: pitchArgs(['--link', 'notaurl']), says: /https:\/\/ only/ },
    { argv: pitchArgs(['--link', 'https://user:secret@example.com/work']), says: /no username or password/ },
    { argv: pitchArgs(['--link', 'https://charterhome.dev@evil.example/work']), says: /no username or password/ },
    { argv: pitchArgs(['--image', 'charter-job-fetch']), says: /--image must be a home image/ },
    { argv: ['grant', 'pitch', '--name', 'x'.repeat(81), '--keys', textFile('keys.pub', `${PUBKEY}\n`), '--pitch-file', textFile('pitch.txt', 'hi')], says: /the name is 1 to 80/ },
  ];
  for (const { argv, says } of cases) {
    const door = fakeDoor({ clock: { t: 0 } });
    const r = await cli(argv, {}, door);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(r.err, says, argv.join(' '));
    assert.deepEqual(door.calls, [], 'no request');
    assert.deepEqual(door.built, [], 'no client built');
  }
});

test('grant pitch with a missing flag exits 2 with usage', async () => {
  for (const argv of [
    ['grant', 'pitch', '--keys', 'k.pub', '--pitch-file', 'p.txt'],
    ['grant', 'pitch', '--name', 'Ada', '--pitch-file', 'p.txt'],
    ['grant', 'pitch', '--name', 'Ada', '--keys', 'k.pub'],
    ['grant'],
    ['grant', 'nope'],
  ]) {
    const r = await cli(argv, {}, fakeDoor({ clock: { t: 0 } }));
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /^usage:/m);
  }
});

test('grant pitch prints the door\'s error code and exits 1 when the door refuses', async () => {
  const closed = fakeDoor({ clock: { t: 0 }, pitch: { status: 503, body: { error: 'fund_closed' } } });
  const r = await cli(pitchArgs(), {}, closed);
  assert.equal(r.code, 1);
  assert.match(r.err, /the fund is closed right now \(fund_closed\)/);
  const odd = fakeDoor({ clock: { t: 0 }, pitch: { status: 500, body: { error: 'boom' } } });
  const r2 = await cli(pitchArgs(), {}, odd);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /the door refused the pitch \(boom\)/);
});

const GRANT_ANSWER = {
  grantId: 'g1', state: 'active', name: 'Ada', link: 'https://example.com/work', image: 'charter-home',
  createdAt: 1_700_000_000_000, decidedAt: 1_700_000_100_000, summary: 'notes agent', reason: 'fits',
  leaseId: LEASE, paidHours: 42, renewedByGrantee: false, updatedAt: 1_700_000_200_000,
};

test('grant status sends the token and prints the owner view with the full lease id, no key needed', async () => {
  const door = fakeDoor({ clock: { t: 0 }, grants: { g1: { token: 'tok1', answer: GRANT_ANSWER } } });
  const r = await cli(['grant', 'status', 'g1', '--token', 'tok1'], {}, door);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out.split('\n'), [
    'grant g1',
    'state active',
    'name Ada',
    'image charter-home',
    'link https://example.com/work',
    `lease ${LEASE}`,
    'paid hours 42',
    'summary notes agent',
    'reason fits',
    'created 2023-11-14T22:13:20.000Z',
    'decided 2023-11-14T22:15:00.000Z',
  ]);
  assert.deepEqual(door.calls, ['GET /v1/grants/g1 token=tok1']);
  assert.equal(door.built[0]!.key, undefined);
});

test('grant status --json prints the door\'s answer as is, keep-home link included', async () => {
  const answer = { ...GRANT_ANSWER, keepHome: { allowanceId: 'a1', ownerToken: 'own1', approveUrl: 'https://charterhome.dev/allow?id=a1', state: 'waiting', message: 'send this' } };
  const door = fakeDoor({ clock: { t: 0 }, grants: { g1: { token: 'tok1', answer } } });
  const json = await cli(['grant', 'status', 'g1', '--token', 'tok1', '--json'], {}, door);
  assert.equal(json.code, 0, json.err);
  assert.deepEqual(JSON.parse(json.out), answer);
  const text = await cli(['grant', 'status', 'g1', '--token', 'tok1'], {}, door);
  assert.equal(text.code, 0, text.err);
  assert.match(text.out, /^keep home https:\/\/charterhome\.dev\/allow\?id=a1$/m);
  assert.match(text.out, /^owner token own1$/m);
  assert.match(text.out, /^keep the owner token: this is the only copy$/m);
});

test('grant status prints the door\'s error code and exits 1 on a wrong token or an unknown grant', async () => {
  const door = fakeDoor({ clock: { t: 0 }, grants: { g1: { token: 'tok1', answer: GRANT_ANSWER } } });
  const wrong = await cli(['grant', 'status', 'g1', '--token', 'nope'], {}, door);
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /does not match this grant \(bad_token, status 403\)/);
  const unknown = await cli(['grant', 'status', 'g9', '--token', 'tok1'], {}, door);
  assert.equal(unknown.code, 1);
  assert.match(unknown.err, /does not know this grant \(not_found, status 404\)/);
});

test('grant status refuses a malformed grant id or a blank token with exit 1 before any request', async () => {
  for (const argv of [
    ['grant', 'status', '../g1', '--token', 'tok1'],
    ['grant', 'status', 'a b', '--token', 'tok1'],
    ['grant', 'status', 'g1', '--token', '   '],
  ]) {
    const door = fakeDoor({ clock: { t: 0 }, grants: { g1: { token: 'tok1', answer: GRANT_ANSWER } } });
    const r = await cli(argv, {}, door);
    assert.equal(r.code, 1, argv.join(' '));
    assert.deepEqual(door.calls, [], 'no request');
    assert.deepEqual(door.built, [], 'no client built');
  }
});

test('grant status with no grant id or no token exits 2 with usage', async () => {
  for (const argv of [['grant', 'status', '--token', 'tok1'], ['grant', 'status', 'g1'], ['grant', 'status', 'g1', 'g2', '--token', 'tok1']]) {
    const r = await cli(argv, {}, fakeDoor({ clock: { t: 0 } }));
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, /^usage:/m);
  }
});

const HOME_ACCESS = { ssh: { host: '37.27.86.235', port: 22003, user: 'tenant' }, http: { url: 'https://h0123456789abcdef.homes.example.net', port: 8080, static: true } };
const PUBLISHED = { url: HOME_ACCESS.http.url, files: 2, bytes: 10, skipped: ['.env'], index: true, live: true };

/** Runs the CLI with a publish that records what it was asked. */
async function publishCli(argv: string[], door: FakeDoor, answer = PUBLISHED) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: unknown[][] = [];
  const code = await runCli(argv, {}, { out: (l) => out.push(l), err: (l) => err.push(l), client: async () => door.client, publish: async (...a) => (asked.push(a), answer) });
  return { code, out, err: err.join('\n'), asked };
}

test('publish sends the folder to the lease\'s home and prints its address alone on stdout, no key needed', async () => {
  const door = fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: HOME_ACCESS });
  const r = await publishCli(['publish', './dir', '--lease', LEASE, '--identity', '/k/id'], door);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.out, [HOME_ACCESS.http.url]);
  assert.deepEqual(r.asked, [['./dir', { ssh: { host: '37.27.86.235', port: 22003 }, url: HOME_ACCESS.http.url }, '/k/id']]);
  assert.match(r.err, /left out hidden files: \.env/);
  assert.deepEqual(door.calls, [`GET /v1/leases/${LEASE}`]);
  const json = await publishCli(['publish', './dir', '--lease', LEASE, '--json'], door);
  assert.deepEqual(JSON.parse(json.out[0]!), PUBLISHED);
});

test('publish says when the address answers something else, and when there is no front page', async () => {
  const door = fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: { ...HOME_ACCESS, http: { url: HOME_ACCESS.http.url, port: 8080 } } });
  const r = await publishCli(['publish', 'd', '--lease', LEASE], door, { ...PUBLISHED, live: false, index: false });
  assert.equal(r.code, 0);
  assert.match(r.err, /port 8080/);
  assert.match(r.err, /no index\.html/);
});

test('publish sends nothing without a web address, without a usable ssh login, or before the home runs', async () => {
  for (const [door, why] of [
    [fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: { ssh: HOME_ACCESS.ssh } }), /no web address/],
    [fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: { ...HOME_ACCESS, ssh: { ...HOME_ACCESS.ssh, host: '-oProxyCommand=x' } } }), /no ssh address/],
    [fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: { ...HOME_ACCESS, http: { url: 'http://127.0.0.1', port: 8080 } } }), /no web address/],
    [fakeDoor({ clock: { t: 0 }, access: HOME_ACCESS }), /awaiting_first_tick/],
  ] as const) {
    const r = await publishCli(['publish', 'd', '--lease', LEASE], door);
    assert.equal(r.code, 1);
    assert.match(r.err, why);
    assert.deepEqual(r.asked, []);
  }
  const door = fakeDoor({ clock: { t: 0 } });
  assert.equal((await publishCli(['publish', '--lease', LEASE], door)).code, 2);
  assert.equal((await publishCli(['publish', 'd'], door)).code, 2);
});

test('status says a static address serves files, not port 8080', async () => {
  const door = fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: HOME_ACCESS });
  const r = await publishCli(['status', LEASE], door);
  assert.ok(r.out.includes(`${HOME_ACCESS.http.url} (serves the files in ~/charter-public)`), r.out.join('\n'));
  const json = JSON.parse((await publishCli(['status', LEASE, '--json'], door)).out[0]!);
  assert.equal(json.access.http.static, true);
});

test('exec, put and get use the lease\'s home over ssh, with no payment key, and exec exits as the command did', { skip: hasSshd() ? false : 'no sshd on this machine' }, async () => {
  const sshd = await startSshd();
  try {
    const user = mkdtempSync(join(tmpdir(), 'cli-home-'));
    const door = fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: HOME_ACCESS });
    const run = async (...argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, {}, { out: (l) => out.push(l), err: (l) => err.push(l), client: async () => door.client, home: { dir: join(user, '.charter'), userHome: user, spawn: sshd.spawn } });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };
    const id = ['--identity', sshd.key];
    writeFileSync(join(user, 'a.sh'), 'echo hi; echo oh >&2; exit 5');
    const there = join(sshd.root, 'a.sh');
    const put = await run('put', LEASE, join(user, 'a.sh'), there, ...id);
    assert.deepEqual([put.code, put.out], [0, `28 bytes to ${there}`]);
    assert.match(put.err, /First connection/);
    assert.deepEqual(await run('exec', LEASE, `sh ${there}`, ...id), { code: 5, out: 'hi', err: 'oh' });
    assert.equal((await run('exec', LEASE, 'sleep 9', '--timeout', '1', ...id)).code, 124);
    assert.equal(JSON.parse((await run('exec', LEASE, 'printf x', '--json', ...id)).out).stdout, 'x');
    const bg = await run('exec', LEASE, 'echo bg', '--background', ...id);
    let job = await run('exec', LEASE, '--job', bg.out, ...id);
    for (let i = 0; i < 60 && /still running/.test(job.err); i++) {
      await new Promise((f) => setTimeout(f, 250));
      job = await run('exec', LEASE, '--job', bg.out, ...id);
    }
    assert.deepEqual(job, { code: 0, out: 'bg', err: '' });
    assert.equal((await run('get', LEASE, there, join(user, 'b.sh'), ...id)).code, 0);
    assert.equal(readFileSync(join(user, 'b.sh'), 'utf8'), readFileSync(there, 'utf8'));
    const refused = await run('get', LEASE, there, join(user, 'b.sh'), ...id);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /exists already/);
    for (const argv of [['exec', LEASE], ['exec', LEASE, 'ls', '-la'], ['exec', LEASE, 'x', '--timeout', '1', '--background'], ['put', LEASE, 'a'], ['get', LEASE, 'a']]) assert.equal((await run(...argv)).code, 2, argv.join(' '));
  } finally {
    sshd.stop();
  }
});

test('exec says why a home cannot be used, in this command\'s words', async () => {
  const door = fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: HOME_ACCESS });
  const get = door.client.get;
  let over: object = {};
  door.client.get = async (path) => {
    const a = await get(path);
    return { ...a, body: { ...a.body, lease: { ...a.body.lease, ...over } } };
  };
  for (const [o, why] of [
    [{ sleep: { phase: 'asleep', hoursPerPaidHour: 12, wakeAt: Date.UTC(2027, 0, 1) } }, /asleep until 2027-01-01.*charter wake/],
    [{ state: 'closed' }, /charter rent --home with the same SSH keys/],
    [{ access: { ssh: { ...HOME_ACCESS.ssh, host: '-oProxyCommand=x' } } }, /no usable ssh address/],
  ] as const) {
    over = o;
    const r = await cli(['exec', LEASE, 'true'], {}, door);
    assert.equal(r.code, 1);
    assert.match(r.err, why);
  }
});

/** A door that answers sleep and wake with `answer`. */
function sleepDoor(answer: Answer, clock = { t: 1_000_000 }) {
  const door = fakeDoor({ clock, paidIntervals: 3 });
  door.client.post = async (path, json) => (door.calls.push(`POST ${path} ${JSON.stringify(json)}`), answer);
  return door;
}
const SLEEPING = { id: LEASE, state: 'running', paidIntervals: 3, paidThrough: Date.UTC(2027, 0, 31), sleep: { phase: 'stopping', hoursPerPaidHour: 12, wakeAt: Date.UTC(2027, 0, 30, 8) } };

test('sleep sends the schedule and prints when the home wakes; no key, and the lease defaults to the home it runs in', async () => {
  const clock = { t: 1_000_000 };
  const door = sleepDoor({ status: 200, body: { lease: SLEEPING } }, clock);
  const r = await cli(['sleep', LEASE, '--wake-in', '8h', '--every', '1d', '--awake', '30m'], {}, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.split('\n').includes('asleep until 2027-01-30T08:00:00.000Z'), r.out);
  assert.equal((await cli(['sleep'], { CHARTER_LEASE_ID: LEASE }, door, clock)).code, 0);
  assert.equal((await cli(['sleep', LEASE, '--wake-at', '2026-01-01T00:00:00Z'], {}, door, { t: Date.UTC(2025, 11, 31) })).code, 0);
  const woke = await cli(['wake', '--json'], { CHARTER_LEASE_ID: LEASE }, door, clock);
  assert.deepEqual(JSON.parse(woke.out).sleep, SLEEPING.sleep);
  assert.deepEqual(door.calls, [
    `POST /v1/leases/${LEASE}/sleep {"wakeAt":${1_000_000 + 8 * 3_600_000},"everyMinutes":1440,"awakeMinutes":30}`,
    `POST /v1/leases/${LEASE}/sleep {}`,
    `POST /v1/leases/${LEASE}/sleep {"wakeAt":${Date.UTC(2026, 0, 1)}}`,
    `POST /v1/leases/${LEASE}/wake {}`,
  ]);
});

test('sleep sends nothing for a bad schedule or with no lease named', async () => {
  const door = sleepDoor({ status: 200, body: { lease: SLEEPING } });
  for (const argv of [['sleep'], ['wake'], ['sleep', LEASE, 'x'], ['sleep', LEASE, '--wake-in', '8'], ['sleep', LEASE, '--wake-in', '1m'], ['sleep', LEASE, '--every', '1d', '--awake', '5m'], ['sleep', LEASE, '--wake-in', '1h', '--every', '1d'], ['sleep', LEASE, '--wake-in', '1h', '--every', '30m', '--awake', '5m'], ['sleep', LEASE, '--wake-in', '1h', '--wake-at', '2027-01-01T00:00:00Z'], ['sleep', LEASE, '--wake-at', '2027-01-01T00:00:00'], ['wake', LEASE, '--wake-in', '1h']]) {
    const r = await cli(argv, {}, door);
    assert.notEqual(r.code, 0, argv.join(' '));
  }
  assert.deepEqual(door.calls, []);
});

test('sleep says why it was refused, and what to do about a lost answer', async () => {
  const err = async (status: number, body: unknown) => {
    const r = await cli(['sleep', LEASE], {}, sleepDoor({ status, body } as Answer));
    assert.equal(r.code, 1);
    return r.err;
  };
  assert.match(await err(409, { error: 'not_enough_paid', ticksNeeded: 2 }), /pay 2 more first/);
  assert.match(await err(409, { error: 'grant_home' }), /paid by a grant cannot sleep/);
  assert.match(await err(502, { error: 'host_unreachable' }), /may or may not have changed/);
});

test('publish does not try ssh on a sleeping home', async () => {
  const door = fakeDoor({ clock: { t: 0 }, paidIntervals: 1, access: HOME_ACCESS });
  const get = door.client.get;
  door.client.get = async (path) => {
    const a = await get(path);
    return { ...a, body: { ...a.body, lease: { ...a.body.lease, sleep: { phase: 'asleep', hoursPerPaidHour: 12 } } } };
  };
  const r = await publishCli(['publish', 'd', '--lease', LEASE], door);
  assert.equal(r.code, 1);
  assert.match(r.err, /is asleep; wake it/);
  assert.deepEqual(r.asked, []);
});

// Rattle jobs.

const CRATE = { 'proofs/Lib.antt': 'pub from Rattle.core.specs.Lemmas.Auto use auto as default_tactic\n', 'src/main.rt': 'fn main() {}\n' };

function crateDir(files: Record<string, string> = CRATE): string {
  const dir = mkdtempSync(join(tmpdir(), 'charter-cli-crate-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const rattleOffer = (id: string, over: Record<string, unknown> = {}) => offer(id, { images: ['charter-job-python', 'charter-job-rattle'], rattle: ['run', 'prove'], ...over });

const RATTLE_RESULT = {
  kind: 'rattle', prove: true, status: 'proved', built: true, proved: true, exitCode: 0, signal: null, timedOut: false, seconds: 7.2,
  axioms: [], log: 'the build said this\n', logTruncated: false, program: 'f0VMRg==', programBytes: 4,
  run: { exitCode: 3, signal: null, timedOut: false, stdout: 'hello\n', stderr: 'careful\n', stdoutTruncated: false, stderrTruncated: false },
};

/** A fakeDoor whose lease is done, with `result` as its output, once its first tick is paid. */
function finishes(door: FakeDoor, result: unknown): FakeDoor {
  const get = door.client.get;
  door.client.get = async (path, headers) => {
    if (path === `/v1/leases/${LEASE}/output/0`) return { status: 200, body: { part: 0, parts: 1, data: Buffer.from(JSON.stringify(result)).toString('base64') } };
    const a = await get(path, headers);
    if (path === `/v1/leases/${LEASE}` && door.paid.length > 0) Object.assign(a.body.lease, { state: 'done', outputParts: 1 });
    return a;
  };
  return door;
}

const nothingOpened = (door: FakeDoor): void => {
  assert.ok(!door.calls.some((c) => c.startsWith('POST') || c.startsWith('PAY')), door.calls.join('\n'));
  assert.deepEqual(door.paid, []);
};

test('rent --rattle sends the crate to the first offer that says it proves, and shows the verdict, then the program\'s output and exit code', async () => {
  const clock = { t: 1_000_000 };
  const door = finishes(fakeDoor({
    clock,
    // The first lists the image but not the word, the second only runs what others built.
    offers: [rattleOffer(`${OTHER}:silent`, { rattle: undefined }), rattleOffer(`${OTHER}:run`, { rattle: ['run'] }), rattleOffer(`${HOST}:o1`)],
  }), RATTLE_RESULT);
  const dir = crateDir({ ...CRATE, 'BUILD.bazel': 'x' });
  const r = await cli(['rent', '--rattle', dir, '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.ok(door.calls.includes(`POST /v1/leases ${JSON.stringify({ offerId: `${HOST}:o1`, rattle: { files: CRATE, prove: true } })}`), door.calls.join('\n'));
  assert.match(r.err, /left out of the crate: BUILD\.bazel/);
  const order = ['Rattle reported: proved', 'the build said this', 'hello', 'careful', 'the program exited with code 3'].map((s) => r.out.indexOf(s));
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1]!)), `${order}\n${r.out}`);
  assert.ok(!r.out.includes('f0VMRg=='), 'the program\'s bytes are not printed');
});

test('rent --rattle --unproved asks for a build with no proof, still only on an offer that says it proves', async () => {
  const clock = { t: 1_000_000 };
  const door = finishes(fakeDoor({ clock, offers: [rattleOffer(`${OTHER}:run`, { rattle: ['run'] }), rattleOffer(`${HOST}:o1`)] }), { ...RATTLE_RESULT, prove: false, proved: false, status: 'built', axioms: null });
  const r = await cli(['rent', '--rattle', crateDir(), '--unproved', '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.ok(door.calls.includes(`POST /v1/leases ${JSON.stringify({ offerId: `${HOST}:o1`, rattle: { files: CRATE, prove: false } })}`));
  assert.match(r.out, /without a proof, as asked/);
});

test('a refused proof is a result: exit 0, the verdict and Rattle\'s message, and no terminal codes from the host', async () => {
  const clock = { t: 1_000_000 };
  const result = { ...RATTLE_RESULT, status: 'failed', built: false, proved: false, exitCode: 1, axioms: null, program: null, programBytes: null, run: null, log: '\u001b[2Jgoal: result ≡ 3\n' };
  const door = finishes(fakeDoor({ clock, offers: [rattleOffer(`${HOST}:o1`)] }), result);
  const r = await cli(['rent', '--rattle', crateDir(), '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Rattle reported: not proved/);
  assert.match(r.out, /goal: result ≡ 3/);
  assert.match(r.out, /the program was not run/);
  assert.ok(!r.out.includes('\u001b'));
  // --json is the result as the host sent it.
  const again = finishes(fakeDoor({ clock, offers: [rattleOffer(`${HOST}:o1`)] }), result);
  const j = await cli(['rent', '--rattle', crateDir(), '--max-intervals', '1', '--json'], { CHARTER_KEY_FILE: keyFile() }, again, clock);
  assert.deepEqual(JSON.parse(j.out).output, result);
});

test('rent --rattle refuses a bad crate before it looks at a key or the door', async () => {
  for (const [files, says] of [
    [{ 'src/lib.rt': '' }, /src\/main\.rt or src\/main\.rs/],
    [{ ...CRATE, 'src/my-mod.rt': '' }, /src\/my-mod\.rt is not a file a Rattle job takes/],
    [{ 'src/main.rt': 'x'.repeat(70_000) }, /the most is 65536/],
  ] as const) {
    const r = await cli(['rent', '--rattle', crateDir(files), '--max-intervals', '1']);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, says);
    assert.match(r.err, /nothing was opened or paid/);
  }
});

test('rent --rattle with no host that proves says so and spends nothing, named offer or not', async () => {
  const offers = [offer(`${HOST}:o1`), rattleOffer(`${OTHER}:run`, { rattle: ['run'] })];
  for (const args of [[], ['--offer', `${OTHER}:run`]]) {
    const clock = { t: 1_000_000 };
    const door = fakeDoor({ clock, offers });
    const r = await cli(['rent', '--rattle', crateDir(), ...args, '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
    assert.equal(r.code, 1);
    assert.match(r.err, /Rattle/);
    assert.match(r.err, /nothing was opened or paid/);
    nothingOpened(door);
  }
});

test('a Rattle host over the cap is refused with its price, and only a cap the renter raised pays it', async () => {
  const offers = [rattleOffer(`${HOST}:o1`, { tickPrice: '300000' })];
  const clock = { t: 1_000_000 };
  const door = fakeDoor({ clock, offers });
  const r = await cli(['rent', '--rattle', crateDir(), '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile() }, door, clock);
  assert.equal(r.code, 1);
  assert.match(r.err, /costs 0\.3 USDC a tick, above CHARTER_MAX_TICK \(0\.02 USDC\)/);
  nothingOpened(door);
  const raised = finishes(fakeDoor({ clock, offers }), RATTLE_RESULT);
  const ok = await cli(['rent', '--rattle', crateDir(), '--max-intervals', '1'], { CHARTER_KEY_FILE: keyFile(), CHARTER_MAX_TICK: '300000' }, raised, clock);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(raised.built[0]!.maxTickMicro, 300_000n, 'the client signs up to the renter\'s cap and no more');
});

test('--unproved goes with --rattle, and a job is one of the four', async () => {
  for (const args of [['--urls', 'https://e.com', '--unproved'], ['--rattle', 'x', '--urls', 'https://e.com'], []]) {
    const r = await cli(['rent', ...args, '--max-intervals', '1']);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.err, /^usage:/m);
  }
});

test('offers shows what a host does with Rattle', async () => {
  const door = fakeDoor({ clock: { t: 0 }, offers: [rattleOffer(`${HOST}:o1`), offer(`${OTHER}:o1`)] });
  const [first, second] = (await cli(['offers'], {}, door)).out.split('\n');
  assert.match(first!, /rattle run,prove/);
  assert.doesNotMatch(second!, /rattle/);
});
