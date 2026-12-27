// The books follow the chain: each amount is booked once, whichever way the door comes to know of it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey } from 'viem/accounts';
import { SendTimeoutError } from '../../errors.js';
import { HostQueue } from '../host-queue.js';
import { DoorLedger, LEDGER_FILE, utcDay } from '../ledger.js';
import { HostError, type HostApi } from '../../tenant/host-api.js';
import { doorPayer, NotCheckedError } from './payer.js';
import { offerFor, PRICE, readerOf, StandInHost, type Channels } from './test-host.js';
import { httpHostApi } from './tick.js';

const HOST = 'ab'.repeat(32);
const LEASE = '1'.repeat(32);
const OTHER = '2'.repeat(32);

/** A door over one folder, which `start` starts again as main.ts does. `claimed` has what was booked for no tick. */
function door(t: TestContext) {
  const channelDir = mkdtempSync(join(tmpdir(), 'charter-claimed-'));
  t.after(() => rmSync(channelDir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const chain: Channels = new Map();
  const host = new StandInHost(chain);
  const key = generatePrivateKey();
  const claimed: Array<{ amount: bigint; upTo: bigint }> = [];
  const start = async (o: { fetch?: typeof fetch; timeoutMs?: number; dir?: string } = {}): Promise<HostApi> => {
    const payer = doorPayer({
      key, channelDir: o.dir ?? channelDir, depositFor: () => 500_000n, atRisk: () => 0n, readContract: readerOf(chain), fetch: o.fetch ?? host.fetch,
      onClaimed: (_host, _channel, amount, upTo) => void claimed.push({ amount, upTo }),
    });
    await payer.resyncAll();
    return httpHostApi(offerFor(HOST), { payer, queue: new HostQueue(), ...(o.timeoutMs ? { timeoutMs: o.timeoutMs, depositTimeoutMs: o.timeoutMs } : {}) });
  };
  /** Pays one tick, and gives what it cost and how it ended. */
  /** A tick whose cost is then booked, as the door does. `stops`: the door ends before it books it. */
  const tick = async (api: HostApi, lease: string, index: number, stops = false): Promise<[cost: bigint, how: string]> => {
    const before = api.spent();
    const how = await api.tick(lease, index).then(() => 'paid', (e: unknown) => (e instanceof HostError ? e.error : (e as Error).name));
    if (!stops) api.booked?.(lease, index);
    return [api.spent() - before, how];
  };
  return { host, chain, channelDir, claimed, start, tick };
}

test('the books follow the chain at the next start, once', async (t) => {
  const d = door(t);
  let api = await d.start();
  assert.deepEqual(await d.tick(api, LEASE, 0), [PRICE, 'paid']);
  d.host.acts.push('fail');
  assert.deepEqual(await d.tick(api, OTHER, 0), [0n, 'boom']);
  assert.deepEqual(d.claimed, []);
  d.host.claim();
  api = await d.start();
  assert.deepEqual(d.claimed, [{ amount: PRICE, upTo: 2n * PRICE }]);
  api = await d.start();
  assert.equal(d.claimed.length, 1, 'a second start books nothing');
  // The same tick again: it has had its price, and that is booked.
  assert.deepEqual(await d.tick(api, OTHER, 0), [0n, 'already_paid']);
  assert.equal(d.host.signed, 2n * PRICE);
  await d.start();
  assert.equal(d.claimed.length, 1);
});

test('the same, when the tick was tried again before the claim', async (t) => {
  const d = door(t);
  let api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('fail', 'fail');
  assert.deepEqual(await d.tick(api, OTHER, 0), [0n, 'boom']);
  assert.deepEqual(await d.tick(api, OTHER, 0), [0n, 'boom']);
  d.host.claim();
  api = await d.start();
  await d.start();
  assert.deepEqual(d.claimed, [{ amount: PRICE, upTo: 2n * PRICE }]);
});

test('a part that was claimed is booked, and the tick that is tried again books the rest', async (t) => {
  const d = door(t);
  let api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('fail');
  await d.tick(api, OTHER, 0);
  d.host.claim(1n);
  api = await d.start();
  assert.deepEqual(d.claimed, [{ amount: PRICE - 1n, upTo: 2n * PRICE - 1n }]);
  assert.deepEqual(await d.tick(api, OTHER, 0), [1n, 'already_paid']);
  d.host.claim();
  await d.start();
  assert.equal(d.claimed.length, 1);
});

test('a claim that is found while a tick runs is booked apart from what that tick costs', async (t) => {
  const d = door(t);
  const api = await d.start();
  // A first deposit, with an answer that says nothing of it. It is looked for on the chain at the next tick.
  d.host.acts.push('fail');
  assert.deepEqual(await d.tick(api, LEASE, 0), [0n, 'boom']);
  d.host.claim();
  assert.deepEqual(await d.tick(api, OTHER, 0), [PRICE, 'paid']);
  assert.deepEqual(d.claimed, [{ amount: PRICE, upTo: PRICE }]);
  assert.deepEqual(await d.tick(api, LEASE, 0), [0n, 'already_paid']);
  assert.equal(d.host.signed, 2n * PRICE);
});

test('a host that answers lease_done or an error and charges nothing: nothing is booked', async (t) => {
  const d = door(t);
  let api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('over', 'fail');
  assert.deepEqual(await d.tick(api, LEASE, 1), [0n, 'lease_done']);
  assert.deepEqual(await d.tick(api, OTHER, 0), [0n, 'boom']);
  assert.deepEqual(await d.tick(api, OTHER, 0), [PRICE, 'paid']);
  // It claims what it charged.
  d.chain.set(d.host.channel, [500_000n, d.host.charged]);
  api = await d.start();
  assert.deepEqual(await d.tick(api, OTHER, 1), [PRICE, 'paid']);
  assert.deepEqual(d.claimed, []);
});

for (const act of ['lost', 'drop', 'keep'] as const) {
  test(`a tick that was booked in full (${act}) and is claimed later is not booked twice`, async (t) => {
    const d = door(t);
    let api = await d.start();
    await d.tick(api, LEASE, 0);
    d.host.acts.push(act);
    assert.equal((await d.tick(api, OTHER, 0))[0], PRICE);
    d.host.claim();
    api = await d.start();
    assert.deepEqual(d.claimed, []);
    assert.equal((await d.tick(api, LEASE, 1))[1], 'paid');
    d.host.claim();
    await d.start();
    assert.deepEqual(d.claimed, []);
  });
}

test('the same for one whose time ran out, before the answer or in the middle of it', async (t) => {
  for (const how of ['no answer', 'half of one'] as const) {
    const d = door(t);
    await d.tick(await d.start(), LEASE, 0);
    const slow: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const said = d.host.answer(Object.fromEntries(req.headers), await req.text());
      if ('lost' in said) throw new Error('not asked for');
      if (said.status === 402) return new Response('{}', { status: 402, headers: { 'payment-required': said.required! } });
      if (how === 'half of one') return new Response(new ReadableStream({ start: (c) => void req.signal.addEventListener('abort', () => c.error(new Error('aborted'))) }), { status: 200 });
      return await new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    };
    assert.deepEqual(await d.tick(await d.start({ fetch: slow, timeoutMs: 300 }), OTHER, 0), [PRICE, 'SendTimeoutError'], how);
    await new Promise((r) => setTimeout(r, 20));
    d.host.claim();
    await d.start();
    assert.deepEqual(d.claimed, [], how);
  }
});

test('a tick that was booked in full and is paid when it is tried again costs nothing more', async (t) => {
  const d = door(t);
  let api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('drop');
  assert.equal((await d.tick(api, OTHER, 0))[0], PRICE);
  api = await d.start();
  assert.deepEqual(await d.tick(api, OTHER, 0), [0n, 'paid']);
  assert.equal(d.host.signed, 2n * PRICE);
  d.host.claim();
  await d.start();
  assert.deepEqual(d.claimed, []);
});

test('a tick that the host counted is booked, whatever it said of the charge', async (t) => {
  const d = door(t);
  const api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('silent');
  assert.deepEqual(await d.tick(api, OTHER, 0), [0n, 'paid']);
  d.host.claim();
  await d.start();
  assert.deepEqual(d.claimed, []);
});

test('a tick of which a claim is booked, tried again without an answer, costs nothing more', async (t) => {
  const d = door(t);
  let api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('fail');
  await d.tick(api, OTHER, 0);
  d.host.claim();
  const silent: typeof fetch = (input, init) => new Promise((_, reject) => new Request(input, init).signal.addEventListener('abort', () => reject(new Error('aborted'))));
  api = await d.start({ fetch: silent, timeoutMs: 100 });
  assert.equal(d.claimed.length, 1);
  await assert.rejects(api.tick(OTHER, 0), (e: unknown) => e instanceof SendTimeoutError && e.cost === 0n);
  assert.equal(api.spent(), 0n);
});

test('a channel record that was lost and is read from the chain again books nothing', async (t) => {
  const d = door(t);
  const api = await d.start();
  for (const index of [0, 1, 2]) await d.tick(api, LEASE, index);
  d.host.claim();
  rmSync(join(d.channelDir, HOST, 'client'), { recursive: true });
  await d.start();
  assert.deepEqual(d.claimed, []);
});

test('the books follow the chain in a folder that has no booked totals yet', async (t) => {
  const d = door(t);
  const api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('fail', 'fail');
  await d.tick(api, OTHER, 0);
  rmSync(join(d.channelDir, HOST, 'booked.json'));
  d.host.claim();
  const next = await d.start();
  assert.deepEqual(d.claimed, []);
  await d.tick(next, 'd'.repeat(32), 0);
  d.host.claim();
  await d.start();
  assert.deepEqual(d.claimed, [{ amount: PRICE, upTo: 3n * PRICE }]);
});

test("what was claimed counts against that host's day, once for each event", (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'charter-claimed-day-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, LEDGER_FILE);
  const now = Date.UTC(2026, 11, 27, 12);
  const ledger = new DoorLedger(file);
  ledger.hostClaimed(HOST, 5000n, now);
  assert.equal(ledger.hostLossToday(HOST, now), 5000n);
  assert.equal(ledger.unpaidToday(now), 0n, "not the door's own spend");
  ledger.hostClaimed(HOST, 4000n, now, 7);
  ledger.hostClaimed(HOST, 4000n, now, 7);
  assert.equal(ledger.hostLossToday(HOST, now), 9000n);
  const again = new DoorLedger(file);
  again.hostClaimed(HOST, 4000n, now, 7);
  assert.equal(again.hostLossToday(HOST, now), 9000n, 'also after a start');
  // One of an earlier day leaves today's count as it is.
  again.hostClaimed(HOST, 3000n, now - 86_400_000, 8);
  assert.equal(again.hostLossToday(HOST, now), 9000n);
  assert.notEqual(utcDay(now), utcDay(now - 86_400_000));
});

for (const act of ['one:500', 'one:402', 'one:200'] as const) {
  test(`a tick that was charged in part (${act}): the books follow the chain for the rest`, async (t) => {
    for (const again of ['never', 'before', 'after'] as const) {
      const d = door(t);
      let api = await d.start();
      await d.tick(api, LEASE, 0);
      d.host.acts.push(act);
      let booked = (await d.tick(api, OTHER, 0))[0];
      assert.equal(booked, 1n, again);
      if (again === 'before') {
        api = await d.start();
        booked += (await d.tick(api, OTHER, 0))[0];
        assert.equal(booked, PRICE);
      }
      d.host.claim();
      api = await d.start();
      if (again === 'after') booked += (await d.tick(api, OTHER, 0))[0];
      await d.start();
      assert.equal(booked + d.claimed.reduce((sum, c) => sum + c.amount, 0n), PRICE, again);
      assert.equal(d.host.signed, 2n * PRICE);
    }
  });
}

test('a tick that was charged in part and is then paid is booked by what was charged', async (t) => {
  const d = door(t);
  const api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('one:500');
  await d.tick(api, OTHER, 0);
  // Another tick takes over the part that was signed and not charged.
  assert.deepEqual(await d.tick(api, '3'.repeat(32), 0), [PRICE, 'paid']);
  d.host.claim();
  await d.start();
  assert.deepEqual(d.claimed, []);
  assert.equal(d.host.signed, 2n * PRICE + 1n);
});

for (const act of ['keep', 'lost', 'drop', 'pay', 'silent'] as const) {
  test(`the door ends before a tick (${act}) is booked: asked again, it is booked once`, async (t) => {
    for (const between of ['nothing', 'another tick', 'a claim'] as const) {
      const d = door(t);
      let api = await d.start();
      await d.tick(api, LEASE, 0);
      d.host.acts.push(act);
      await d.tick(api, OTHER, 0, true);
      if (between === 'a claim') d.host.claim();
      api = await d.start();
      if (between === 'another tick') assert.equal((await d.tick(api, '3'.repeat(32), 0))[1], 'paid');
      const [cost] = await d.tick(api, OTHER, 0);
      assert.equal(cost + d.claimed.reduce((sum, c) => sum + c.amount, 0n), PRICE, between);
      const told = d.claimed.length;
      d.host.claim();
      await d.start();
      assert.equal(d.claimed.length, told, between);
      assert.equal((await d.tick(await d.start(), OTHER, 0))[0], 0n, between);
    }
  });
}

test('a tick that is booked before an earlier one of another lease does not count for that one', async (t) => {
  const d = door(t);
  let api = await d.start();
  await d.tick(api, LEASE, 0);
  d.host.acts.push('lost');
  // Not booked when the door ends; the next one is.
  await d.tick(api, OTHER, 0, true);
  await d.tick(api, LEASE, 1);
  d.host.claim();
  api = await d.start();
  const [cost] = await d.tick(api, OTHER, 0);
  assert.equal(cost, PRICE);
});

test('booked totals that do not read count nothing as booked, and that is said', async (t) => {
  for (const bad of ['{"chan', '[]', '{"channels":{"0x1":5},"ticks":{}}', '{}']) {
    const d = door(t);
    const api = await d.start();
    await d.tick(api, LEASE, 0);
    d.host.acts.push('fail');
    await d.tick(api, OTHER, 0);
    d.host.claim();
    const file = join(d.channelDir, HOST, 'booked.json');
    writeFileSync(file, bad);
    const said = t.mock.method(console, 'error', () => {});
    await d.start();
    assert.ok(said.mock.calls.some((c) => String(c.arguments[0]).includes('booked.json')), bad);
    assert.deepEqual(d.claimed, [{ amount: PRICE, upTo: 2n * PRICE }], bad);
    assert.equal(readFileSync(`${file}.damaged`, 'utf8'), bad);
    await d.start();
    assert.equal(d.claimed.length, 1, bad);
  }
});

test('what a look at the chain moves while a tick begins is no part of its cost', async (t) => {
  const channelDir = mkdtempSync(join(tmpdir(), 'charter-claimed-race-'));
  t.after(() => rmSync(channelDir, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  // The tick begins a little earlier or later each time, over the whole of the look.
  for (let wait = 0; wait < 40; wait++) {
    const chain: Channels = new Map();
    const host = new StandInHost(chain);
    const claimed: bigint[] = [];
    const payer = doorPayer({
      key: generatePrivateKey(), channelDir: join(channelDir, String(wait)), depositFor: () => 500_000n, atRisk: () => 0n, readContract: readerOf(chain), fetch: host.fetch, onClaimed: (_h, _c, amount) => void claimed.push(amount),
    });
    const api = httpHostApi(offerFor(HOST), { payer, queue: new HostQueue() });
    await api.tick(LEASE, 0);
    api.booked?.(LEASE, 0);
    host.acts.push('fail');
    await assert.rejects(api.tick(OTHER, 0));
    api.booked?.(OTHER, 0);
    host.claim();
    const look = payer.resync(HOST, host.channel);
    for (let i = 0; i < wait; i++) await new Promise((r) => setImmediate(r));
    const before = api.spent();
    await api.tick(LEASE, 1);
    assert.equal(api.spent() - before, PRICE, `${wait}`);
    await look;
    assert.deepEqual(claimed, [PRICE], `${wait}`);
  }
});

/** Whether a request to a host carries a payment. */
const pays = (input: RequestInfo | URL, init?: RequestInit): boolean => (input instanceof Request ? input.headers : new Headers(init?.headers)).has('payment-signature');

/**
 * The door ends while a tick is with the host: `act` is what the host does with it, and the door never knows. Gives the folder as it stood at that moment, and a
 * door that starts on it again.
 */
async function cutOff(t: TestContext, act: 'pay' | 'fail' = 'pay') {
  const d = door(t);
  await d.tick(await d.start(), LEASE, 0);
  const left = mkdtempSync(join(tmpdir(), 'charter-cut-off-'));
  t.after(() => rmSync(left, { recursive: true, force: true }));
  d.host.acts.push(act);
  const api = await d.start({ fetch: async (input, init) => {
    const sends = pays(input, init);
    const said = await d.host.fetch(input, init);
    if (sends) cpSync(d.channelDir, left, { recursive: true });
    return said;
  } });
  await d.tick(api, OTHER, 0);
  assert.equal(d.host.signed, 2n * PRICE);
  return { ...d, left, start: (o: { fetch?: typeof fetch } = {}) => d.start({ ...o, dir: left }) };
}

test('a tick that the end of the door cut off, claimed: nobody answers for it', async (t) => {
  const d = await cutOff(t);
  d.host.claim();
  const said = t.mock.method(console, 'log', () => {});
  await d.start();
  await d.start();
  assert.deepEqual(d.claimed, []);
  assert.equal(said.mock.calls.filter((c) => String(c.arguments[0]).includes('had no answer when the door ended')).length, 1);
  // Its cost is still asked for once, by the tick itself.
  assert.deepEqual(await d.tick(await d.start(), OTHER, 0), [PRICE, 'already_paid']);
  assert.deepEqual(await d.tick(await d.start(), OTHER, 0), [0n, 'already_paid']);
  // What comes after it is booked as ever.
  d.host.acts.push('fail');
  await d.tick(await d.start(), LEASE, 1);
  d.host.claim();
  await d.start();
  assert.deepEqual(d.claimed, [{ amount: PRICE, upTo: 3n * PRICE }]);
});

test('the same, tried again before the claim: it is booked once', async (t) => {
  for (const act of ['pay', 'fail', 'lost'] as const) {
    const d = await cutOff(t);
    t.mock.method(console, 'log', () => {});
    d.host.acts.push(act);
    const [cost] = await d.tick(await d.start(), OTHER, 0);
    assert.equal(cost, act === 'fail' ? 0n : PRICE, act);
    d.host.claim();
    await d.start();
    await d.start();
    assert.deepEqual(d.claimed, [], act);
    assert.equal((await d.tick(await d.start(), OTHER, 0))[0], PRICE - cost, act);
    assert.equal(d.host.signed, 2n * PRICE, act);
  }
});

test('a tick that ended leaves no mark that it is under way, whatever the host answered', async (t) => {
  for (const act of ['pay', 'silent', 'fail', 'over', 'lost', 'drop', 'keep', 'one:500'] as const) {
    const d = door(t);
    const file = join(d.channelDir, HOST, 'booked.json');
    const seen: unknown[] = [];
    const api = await d.start({ fetch: (input, init) => {
      if (pays(input, init)) seen.push((JSON.parse(readFileSync(file, 'utf8')) as { sent: unknown }).sent);
      return d.host.fetch(input, init);
    } });
    await d.tick(api, LEASE, 0);
    d.host.acts.push(act);
    await d.tick(api, OTHER, 0, true);
    assert.deepEqual(seen, [{ [d.host.channel]: String(PRICE) }, { [d.host.channel]: String(2n * PRICE) }], act);
    assert.deepEqual((JSON.parse(readFileSync(file, 'utf8')) as { sent: unknown }).sent, {}, act);
  }
});

test('a call that ran out of time and ends late does not take off the mark of the next one', async (t) => {
  const d = door(t);
  const file = join(d.channelDir, HOST, 'booked.json');
  const sent = (): unknown => (JSON.parse(readFileSync(file, 'utf8')) as { sent: unknown }).sent;
  await d.tick(await d.start(), LEASE, 0);
  let end!: () => void;
  let paid = 0;
  let during: unknown;
  const api = await d.start({ timeoutMs: 300, fetch: async (input, init) => {
    if (!pays(input, init)) return d.host.fetch(input, init);
    // It does not hear that its time is over.
    if (++paid === 1) await new Promise<void>((r) => (end = r));
    else {
      end();
      await new Promise((r) => setTimeout(r, 50));
      during = sent();
    }
    return d.host.fetch(input, init);
  } });
  assert.equal((await d.tick(api, OTHER, 0))[1], 'SendTimeoutError');
  await d.tick(api, LEASE, 1);
  assert.notDeepEqual(during, {});
  assert.deepEqual(sent(), {});
});

test('a mark that cannot be written: nothing is signed or sent, and the tick may be tried again', async (t) => {
  const d = door(t);
  const api = await d.start();
  await d.tick(api, LEASE, 0);
  const tmp = join(d.channelDir, HOST, 'booked.json.tmp');
  mkdirSync(tmp);
  await assert.rejects(api.tick(OTHER, 0), NotCheckedError);
  assert.equal(d.host.vouchers.length, 1);
  assert.equal(api.spent(), PRICE);
  rmSync(tmp, { recursive: true });
  assert.deepEqual(await d.tick(api, OTHER, 0), [PRICE, 'paid']);
});

test("a fault of the door's disk at the first look at a host: nothing is signed, and it is not the host's", async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const [name, fault] of [['booked.json', (f: string) => mkdirSync(`${f}.tmp`)], ['ticks.json', (f: string) => writeFileSync(f, '{"0x')]] as const) {
    const d = door(t);
    const api = await d.start();
    const file = join(d.channelDir, HOST, name);
    mkdirSync(join(d.channelDir, HOST));
    fault(file);
    await assert.rejects(api.tick(LEASE, 0), NotCheckedError, name);
    assert.equal(d.host.asked + d.host.vouchers.length, 0, name);
    assert.equal(api.spent(), 0n, name);
    rmSync(name === 'booked.json' ? `${file}.tmp` : file, { recursive: true });
    assert.deepEqual(await d.tick(api, LEASE, 0), [PRICE, 'paid'], name);
  }
});
