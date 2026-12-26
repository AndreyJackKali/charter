import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { privateKeyToAccount } from 'viem/accounts';
import { signDoorRequest } from '../door-auth.js';
import { stubGate } from '../door/x402.js';
import { homeIdOf, homeJob, normalizeSshKeys } from '../jobs.js';
import { GRACE_MS } from '../lease.js';
import type { Lease, Offer } from '../types.js';
import type { Gate } from '../x402/seller.js';
import { HomeStore, HOME_SHORT_RETENTION_MS } from './homes.js';
import { hostHttpApp } from './http.js';
import { homesFree, homeSweep, reconcile, windowTick, type LoopDeps } from './loop.js';
import { RunnerError, type Runner } from './runner.js';
import { LeaseStore } from './store.js';
import { homeWebLookup } from './web.js';

const HOUR = 3_600_000;
const MIN = 60_000;
const T0 = 1_700_000_000_000;
const ORIGIN = 'https://host.example';
const DOOR = privateKeyToAccount(('0x' + '11'.repeat(32)) as `0x${string}`);
const OFFER: Offer = {
  id: 'o1', hostId: 'ab'.repeat(32), url: ORIGIN, payTo: `0x${'3'.repeat(40)}`, cpu: 1, memoryMiB: 1024, intervalSeconds: 3600,
  firstTickGraceSeconds: 90, tickPrice: 11_000n, openPrice: 0n, statusPrice: 0n, images: ['charter-home'], hiddenHost: false, hiddenEgress: false, expiresAt: 0,
};
/** Distinct homes: each from its own key. */
const keysOf = (n: number) => normalizeSshKeys([`ssh-ed25519 ${Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('ssh-ed25519'), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, n)]).toString('base64')}`])!;
const idOf = (n: number) => String(n).repeat(32);

/** A host with a fake docker that tracks which boxes exist, its signed app, and its loop driven by hand. */
async function rig(o: { places?: number; maxHomes?: number; maxLeases?: number; file?: string; gate?: Gate; runner?: Partial<Runner>; t?: number } = {}) {
  const clock = { t: o.t ?? T0 };
  const store = new LeaseStore(o.file);
  const homes = new HomeStore();
  const boxes = new Map<string, 'created' | 'up'>();
  const calls: string[] = [];
  const logs: string[] = [];
  const paidFile: Array<[string, number]> = [];
  const runner: Runner = {
    create: async (id) => (calls.push(`create ${id[0]}`), void boxes.set(id, 'created')),
    start: async (id) => (calls.push(`start ${id[0]}`), void boxes.set(id, 'up')),
    exited: () => new Promise<number>(() => undefined),
    stop: async (id) => (calls.push(`stop ${id[0]}`), void boxes.delete(id)),
    output: async () => Buffer.alloc(0),
    alive: async (id) => boxes.get(id) === 'up',
    ready: async () => true,
    ensureHome: async (homeId) => ({ homeId, port: 22000, createdAt: 0, paidOnce: false }),
    publishHome: async () => undefined,
    retireHome: async () => undefined,
    homeAccess: async () => ({ ssh: { host: '1.2.3.4', port: 22000, user: 'tenant' } }),
    removeHome: async (homeId) => void calls.push(`remove ${homeId}`),
    writePaidThrough: async (homeId, at) => void paidFile.push([homeId, at]),
    ...o.runner,
  };
  const maxHomes = o.maxHomes ?? 2;
  const maxLeases = o.maxLeases ?? maxHomes;
  const newLoop = (): LoopDeps => ({ store, runner, homes, now: () => clock.t, intervalMs: HOUR, log: (m) => void logs.push(m), maxHomes, maxLeases, waking: new Map() });
  let loop = newLoop();
  const app = hostHttpApp({
    store, runner, homes, offer: OFFER, now: () => clock.t, log: (m) => void logs.push(m), maxLeases, maxHomes, maxSleepers: o.places ?? 2,
    door: () => DOOR.address, origin: () => ORIGIN, tickGate: o.gate ?? stubGate(() => OFFER.tickPrice), offerJson: () => ({}),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const auth = await signDoorRequest(DOOR, ORIGIN, method, path, text, clock.t);
    const res = await fetch(base + path, { method, headers: { ...auth, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: text }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  /** One pass of the loop, and every wake it started. */
  const pass = async (n = 1) => {
    for (let i = 0; i < n; i++) {
      await windowTick(loop);
      await Promise.all([...loop.waking!.values()]);
    }
  };
  return {
    clock, store, homes, boxes, calls, logs, paidFile, call, pass, base,
    loop: () => loop,
    /** The host process starts again: nothing it held in memory is left. */
    restart: async () => { loop = newLoop(); await reconcile(loop); },
    /** A running home with `hours` paid from now. */
    home: (n: number, hours: number, over: Partial<Lease> = {}) => {
      const keys = keysOf(n);
      const homeId = homeIdOf(keys);
      homes.put({ homeId, port: 22000 + n, createdAt: T0, paidOnce: false, shortHold: true });
      store.put({ id: idOf(n), offerId: 'o1', job: homeJob(keys), homeId, restarts: 0, access: null, state: 'running', createdAt: clock.t, bootedAt: clock.t, startedAt: clock.t, paidIntervals: hours, paidThrough: clock.t + hours * HOUR, ...over });
      if ((over.state ?? 'running') === 'running') boxes.set(idOf(n), 'up');
      return idOf(n);
    },
    sleep: (id: string, body: unknown = {}) => call('POST', `/v1/leases/${id}/sleep`, body),
    wake: (id: string) => call('POST', `/v1/leases/${id}/wake`, {}),
    get: (id: string) => store.get(id)!,
    close: () => void server.close(),
  };
}

test('a home sleeps and wakes on time: its box goes, the paid time runs at a twelfth, and nothing is paid', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 3);
    const r = await h.sleep(id, { wakeAt: T0 + 12 * HOUR });
    assert.equal(r.status, 200);
    assert.equal(r.body.lease.paidThrough, T0 + 36 * HOUR);
    await h.pass();
    assert.equal(h.get(id).sleep!.phase, 'asleep');
    assert.equal(h.boxes.has(id), false);

    h.clock.t = T0 + 12 * HOUR - 1;
    await h.pass();
    assert.equal(h.boxes.has(id), false, 'not a moment early');
    h.clock.t = T0 + 12 * HOUR;
    await h.pass();
    assert.equal(h.boxes.get(id), 'up');
    assert.equal(h.get(id).sleep, undefined);
    assert.equal(h.get(id).paidThrough, T0 + 14 * HOUR, 'twelve hours asleep used one of three');
    assert.equal(h.get(id).paidIntervals, 3);
    assert.equal(h.paidFile.at(-1)![1], T0 + 14 * HOUR, 'the box is told the awake time');
  } finally {
    h.close();
  }
});

test('sleep is off with no places, and full once they are taken', async () => {
  const off = await rig({ places: 0 });
  try {
    const id = off.home(1, 3);
    const before = off.get(id);
    assert.deepEqual(await off.sleep(id), { status: 409, body: { error: 'sleep_off' } });
    assert.deepEqual(off.get(id), before);
  } finally {
    off.close();
  }
  const h = await rig({ places: 1, maxHomes: 3 });
  try {
    const a = h.home(1, 3);
    const b = h.home(2, 3);
    assert.equal((await h.sleep(a, { wakeAt: T0 + HOUR, everyMinutes: 60, awakeMinutes: 10 })).status, 200);
    assert.deepEqual(await h.sleep(b), { status: 409, body: { error: 'sleep_full' } });
    await h.pass();
    h.clock.t = T0 + HOUR;
    await h.pass();
    assert.equal(h.get(a).sleep!.phase, 'awake');
    assert.equal((await h.sleep(b)).body.error, 'sleep_full', 'a repeating home keeps its place while awake');
    await h.wake(a);
    assert.equal(h.get(a).sleep, undefined, 'a wake by hand ends the schedule and gives the place back');
    assert.equal((await h.sleep(b)).status, 200);
  } finally {
    h.close();
  }
});

test('sleep refuses a lease that is not a started home, a bad body, and a wake the paid time cannot reach', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 1);
    assert.deepEqual(await h.sleep(id, { wakeAt: T0 + 24 * HOUR }), { status: 409, body: { error: 'not_enough_paid', ticksNeeded: 2 } });
    assert.equal(h.get(id).sleep, undefined);
    assert.equal((await h.sleep(id, { wakeAt: 'x' })).status, 400);
    assert.equal((await h.sleep(id, { wakeAt: T0 + 24 * HOUR, allowShort: true })).status, 200, 'an allowance will top it up');
    const starting = h.home(2, 1, { startedAt: undefined });
    assert.equal((await h.sleep(starting)).body.error, 'not_running');
    h.store.put({ ...h.get(starting), state: 'closed' });
    assert.equal((await h.sleep(starting)).body.error, 'not_running');
    assert.equal((await h.wake(starting)).body.error, 'not_running');
    h.store.put({ id: idOf(3), offerId: 'o1', job: { image: 'charter-job-python', args: {} }, state: 'running', createdAt: T0, startedAt: T0, paidIntervals: 1, paidThrough: T0 + HOUR });
    assert.equal((await h.sleep(idOf(3))).body.error, 'not_a_home');
    assert.equal((await h.sleep('f'.repeat(32))).status, 404);
    const plain = await fetch(`${h.base}/v1/leases/${id}/sleep`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(plain.status, 401, 'the door alone');
  } finally {
    h.close();
  }
});

test('asking to sleep again changes the schedule and never stretches the paid time twice', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 3);
    await h.sleep(id);
    const through = h.get(id).paidThrough;
    await Promise.all([h.sleep(id), h.sleep(id, { wakeAt: T0 + 2 * HOUR }), h.sleep(id)]);
    assert.equal(h.get(id).paidThrough, through);
    assert.equal(h.get(id).sleep!.wakeAt, T0 + 2 * HOUR, 'an empty call keeps the schedule');
  } finally {
    h.close();
  }
});

test('concurrent wake calls, a due schedule and extra loop passes are one wake', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const h = await rig({ runner: {} });
  try {
    const id = h.home(1, 3);
    await h.sleep(id, { wakeAt: T0 + HOUR });
    await h.pass();
    h.calls.length = 0;
    const start = h.loop().runner.start;
    h.loop().runner.start = async (x) => { await held; await start(x); };
    h.clock.t = T0 + HOUR;
    await Promise.all([h.wake(id), h.wake(id), h.wake(id)]);
    await windowTick(h.loop());
    await windowTick(h.loop());
    await h.wake(id);
    assert.equal((await h.sleep(id)).body.error, 'waking');
    await windowTick(h.loop());
    release();
    await Promise.all([...h.loop().waking!.values()]);
    await h.pass(2);
    assert.equal(h.calls.filter((c) => c === 'create 1').length, 1);
    assert.equal(h.calls.filter((c) => c === 'start 1').length, 1);
    assert.equal(h.get(id).paidThrough, T0 + HOUR + 3 * HOUR - HOUR / 12);
    assert.equal(h.get(id).paidIntervals, 3);
  } finally {
    h.close();
  }
});

test('a failed wake keeps the sleep rate, removes its box, waits, and tries again', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 3);
    await h.sleep(id, { wakeAt: T0 + HOUR });
    await h.pass();
    const through = h.get(id).paidThrough;
    const start = h.loop().runner.start;
    h.loop().runner.start = async (x) => { h.boxes.set(x, 'up'); throw new RunnerError('boot_failed', 'a secret path'); };
    h.clock.t = T0 + HOUR;
    await h.pass(2);
    assert.equal(h.get(id).paidThrough, through, 'not billed');
    assert.equal(h.get(id).sleep!.phase, 'asleep');
    assert.equal(h.get(id).sleep!.wakeError, 'boot_failed', 'the code, never the detail');
    assert.equal(h.boxes.has(id), false);
    assert.ok(h.logs.some((m) => m.includes('a secret path')));
    h.calls.length = 0;
    await h.pass(3);
    assert.equal(h.calls.some((c) => c.startsWith('create')), false, 'not again at once');
    h.loop().runner.start = start;
    h.clock.t = T0 + HOUR + MIN;
    await h.pass();
    assert.equal(h.boxes.get(id), 'up');
    assert.equal(h.get(id).sleep, undefined);
  } finally {
    h.close();
  }
});

test('a wake on a full host waits at the sleep rate, ahead of new renters, and takes the slot that frees', async () => {
  const h = await rig({ maxHomes: 1 });
  try {
    const a = h.home(1, 3);
    await h.sleep(a, { wakeAt: T0 + HOUR });
    assert.equal(homesFree(h.store, 1, Infinity, Infinity, h.clock.t), 0, 'the slot is held until the box is gone');
    await h.pass();
    assert.equal(homesFree(h.store, 1, Infinity, Infinity, h.clock.t), 1, 'a sleeping home holds no slot');
    const b = h.home(2, 2);
    h.clock.t = T0 + HOUR;
    await h.pass(2);
    assert.equal(h.boxes.has(a), false);
    assert.equal(h.get(a).paidThrough, T0 + 36 * HOUR, 'waiting costs the sleep rate');
    h.store.put({ ...h.get(b), state: 'closed' });
    h.boxes.delete(b);
    const open = await h.call('POST', '/v1/leases', { job: homeJob(keysOf(3)) });
    assert.equal(open.body.closedReason, 'busy', 'the waiting home goes first');
    assert.equal(homesFree(h.store, 1, Infinity, Infinity, h.clock.t), 0);
    await h.pass();
    assert.equal(h.boxes.get(a), 'up');
  } finally {
    h.close();
  }
});

test('two homes due for one slot: the earlier wake time goes first, and only one wakes', async () => {
  const h = await rig({ maxHomes: 2 });
  try {
    const a = h.home(1, 5);
    const b = h.home(2, 5);
    await h.sleep(a, { wakeAt: T0 + 2 * HOUR });
    await h.sleep(b, { wakeAt: T0 + HOUR });
    await h.pass();
    h.home(3, 9);
    h.clock.t = T0 + 3 * HOUR;
    await h.pass(3);
    assert.deepEqual([h.boxes.has(a), h.boxes.has(b)], [false, true]);
  } finally {
    h.close();
  }
});

test('a sleeping home counts in no lease limit but its keys stay in use', async () => {
  const h = await rig({ maxHomes: 1, maxLeases: 1 });
  try {
    const a = h.home(1, 3);
    await h.sleep(a);
    await h.pass();
    assert.equal((await h.call('POST', '/v1/leases', { job: homeJob(keysOf(1)) })).body.closedReason, 'home_in_use', 'its disk must never be mounted twice');
    assert.equal((await h.call('POST', '/v1/leases', { job: homeJob(keysOf(2)) })).body.state, 'awaiting_first_tick');
  } finally {
    h.close();
  }
});

test('the host restarts mid-sleep, mid-stop and mid-wake: no lost home, no early box, no billing', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'sleep-')), 'leases.json');
  const h = await rig({ file });
  try {
    const id = h.home(1, 3);
    await h.sleep(id, { wakeAt: T0 + 12 * HOUR });
    // Before the box was removed.
    await h.restart();
    assert.equal(h.get(id).state, 'running');
    await h.pass();
    assert.equal(h.boxes.has(id), false);
    // Asleep.
    h.calls.length = 0;
    await h.restart();
    await h.pass();
    assert.deepEqual(h.calls, [], 'a sleeping home is not brought back by a restart');
    assert.equal(h.get(id).paidThrough, T0 + 36 * HOUR);
    // As it wakes: the box is up but the wake was never written.
    h.clock.t = T0 + 12 * HOUR;
    h.store.put({ ...h.get(id), sleep: { ...h.get(id).sleep!, phase: 'waking' } });
    h.boxes.set(id, 'up');
    await h.restart();
    assert.equal(h.get(id).paidThrough, T0 + 36 * HOUR);
    await h.pass(2);
    assert.equal(h.boxes.get(id), 'up');
    assert.equal(h.get(id).paidThrough, T0 + 14 * HOUR);
    assert.equal(h.get(id).paidIntervals, 3);
  } finally {
    h.close();
  }
});

test('docker trouble while falling asleep: the slot stays held and the stop is tried again', async () => {
  const h = await rig({ maxHomes: 1 });
  try {
    const id = h.home(1, 3);
    const { stop, alive } = h.loop().runner;
    h.loop().runner.stop = async () => undefined;
    await h.sleep(id);
    await h.pass();
    assert.equal(h.get(id).sleep!.phase, 'stopping');
    h.loop().runner.alive = async () => { throw new RunnerError('docker_unavailable'); };
    h.clock.t += MIN;
    await h.pass();
    assert.equal(h.get(id).sleep!.phase, 'stopping');
    assert.equal(homesFree(h.store, 1, Infinity, Infinity, h.clock.t), 0);
    h.loop().runner.stop = stop;
    h.loop().runner.alive = alive;
    h.clock.t += MIN;
    await h.pass();
    assert.equal(h.get(id).sleep!.phase, 'asleep');
  } finally {
    h.close();
  }
});

test('a home that runs out asleep closes as any lease does and its disk gets the usual hold', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 1);
    await h.sleep(id);
    await h.pass();
    h.clock.t = T0 + 12 * HOUR + GRACE_MS;
    await h.pass();
    await homeSweep(h.loop());
    assert.equal(h.get(id).state, 'running');
    h.clock.t += 1;
    await h.pass();
    assert.equal(h.get(id).closedReason, 'missed_tick');
    const rec = h.homes.get(h.get(id).homeId!)!;
    assert.deepEqual([rec.paidOnce, rec.lastClosedAt, rec.paidMs], [true, h.clock.t, HOUR]);
    h.clock.t += HOME_SHORT_RETENTION_MS - 1;
    assert.deepEqual(await homeSweep(h.loop()), []);
    h.clock.t += 1;
    assert.deepEqual(await homeSweep(h.loop()), [rec.homeId]);
  } finally {
    h.close();
  }
});

test('a lease that closes while its box is starting leaves no box behind', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 1);
    await h.sleep(id, { wakeAt: T0 + HOUR });
    await h.pass();
    const start = h.loop().runner.start;
    h.loop().runner.start = async (x) => { h.store.put({ ...h.get(id), state: 'closed', closedReason: 'missed_tick' }); await start(x); };
    h.clock.t = T0 + HOUR;
    await h.pass(2);
    assert.equal(h.get(id).state, 'closed');
    assert.equal(h.boxes.has(id), false);
  } finally {
    h.close();
  }
});

test('a lease that closes mid-wake holds its keys until its box is gone, across a crash of the host', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 1);
    await h.sleep(id, { wakeAt: T0 + HOUR });
    await h.pass();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const start = h.loop().runner.start;
    h.loop().runner.start = async (x) => { await held; await start(x); };
    h.clock.t = T0 + HOUR;
    await windowTick(h.loop());
    const wake = h.loop().waking!.get(id)!;
    await new Promise((r) => setImmediate(r));
    h.clock.t = T0 + 13 * HOUR;
    await windowTick(h.loop());
    assert.equal(h.get(id).state, 'closed');
    const open = () => h.call('POST', '/v1/leases', { job: homeJob(keysOf(1)) });
    assert.equal((await open()).body.closedReason, 'home_in_use', 'a second box on the same disk');
    // The box comes up, and the host dies before it can look again.
    release();
    await wake;
    h.boxes.set(id, 'up');
    await h.restart();
    h.loop().runner.start = start;
    await h.pass();
    assert.equal(h.boxes.has(id), false, 'no box outlives its lease');
    assert.equal((await open()).body.state, 'awaiting_first_tick');
  } finally {
    h.close();
  }
});

test('a repeating schedule wakes, sleeps after its window, and wakes again; an early sleep keeps it', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 10);
    await h.sleep(id, { wakeAt: T0 + HOUR, everyMinutes: 60, awakeMinutes: 12 });
    await h.pass();
    h.clock.t = T0 + HOUR;
    await h.pass();
    assert.equal(h.boxes.get(id), 'up');
    h.clock.t = T0 + HOUR + 12 * MIN;
    await h.pass(2);
    assert.equal(h.boxes.has(id), false, 'a hung job cannot keep it awake');
    // One hour asleep is 5 minutes, then 12 minutes awake.
    assert.equal(h.get(id).paidThrough, h.clock.t + 12 * (10 * HOUR - 17 * MIN));
    h.clock.t = T0 + 2 * HOUR;
    await h.pass();
    assert.equal(h.boxes.get(id), 'up');
    h.clock.t += MIN;
    assert.equal((await h.sleep(id)).status, 200);
    assert.equal(h.get(id).sleep!.wakeAt, T0 + 3 * HOUR);
  } finally {
    h.close();
  }
});

test('a host that was down when an awake window ended bills the home asleep from its end, and closes nothing for it', async () => {
  // One hour paid is judged as run out at the awake rate; ten hours are only billed wrong.
  for (const hours of [1, 10]) for (const how of ['restart', 'pass'] as const) {
    const h = await rig();
    try {
      const id = h.home(1, hours);
      await h.sleep(id, { wakeAt: T0 + HOUR, everyMinutes: 1440, awakeMinutes: 12 });
      await h.pass();
      h.clock.t = T0 + HOUR;
      await h.pass();
      assert.equal(h.get(id).sleep!.phase, 'awake');
      const end = T0 + HOUR + 12 * MIN;
      assert.equal(h.get(id).sleep!.sleepAt, end);
      h.clock.t = end + 3 * HOUR;
      await h[how]();
      // One hour asleep is 5 minutes, then 12 minutes awake.
      assert.equal(h.get(id).paidThrough, end + 12 * (hours * HOUR - 17 * MIN), how);
      assert.equal(h.get(id).state, 'running');
      await h.pass(2);
      assert.equal(h.get(id).sleep!.phase, 'asleep');
      assert.equal(h.get(id).sleep!.wakeAt, T0 + 25 * HOUR);
      assert.equal(h.boxes.has(id), false);
    } finally {
      h.close();
    }
  }
});

test('a tick paid asleep adds twelve hours; one that does not settle is taken back even if the home woke meanwhile', async () => {
  let fail = false;
  let between: () => Promise<void> = async () => undefined;
  const ok = stubGate(() => OFFER.tickPrice);
  // A gate whose settlement fails after the handler has answered, as a real one's can.
  const gate: Gate = async (req, res, next) => {
    if (!fail) return ok(req, res, next);
    const json = res.json.bind(res);
    await new Promise<void>((done) => {
      res.json = ((b: unknown) => {
        void between().then(() => { res.status(402); json({ error: 'settle_failed', b }); done(); });
        return res;
      }) as typeof res.json;
      next();
    });
  };
  const h = await rig({ gate });
  try {
    const id = h.home(1, 3);
    await h.sleep(id);
    await h.pass();
    const paid = await h.call('POST', `/v1/leases/${id}/ticks`, { index: 3 });
    assert.deepEqual(paid, { status: 200, body: { paidIntervals: 4, paidThrough: T0 + 48 * HOUR, duplicate: false } });
    fail = true;
    between = async () => { await h.wake(id); await h.pass(); };
    assert.equal((await h.call('POST', `/v1/leases/${id}/ticks`, { index: 4 })).status, 402);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.boxes.get(id), 'up');
    assert.equal(h.get(id).paidIntervals, 4);
    assert.equal(h.get(id).paidThrough, T0 + 4 * HOUR, 'exactly the four hours that were paid');
  } finally {
    h.close();
  }
});

test('a sleeping home\'s web address says so and when it wakes, and asking wakes nothing', async () => {
  const h = await rig();
  try {
    const id = h.home(1, 3);
    await h.sleep(id, { wakeAt: T0 + HOUR });
    await h.pass();
    const before = JSON.stringify(h.store.all());
    const look = homeWebLookup(h.store, h.homes)(h.get(id).homeId!);
    assert.deepEqual(look, { asleep: true, wakeAt: T0 + HOUR });
    await h.pass();
    assert.equal(JSON.stringify(h.store.all()), before);
    h.store.put({ ...h.get(id), job: { ...h.get(id).job, args: { ...h.get(id).job.args, WEB: '0' } } });
    assert.equal(homeWebLookup(h.store, h.homes)(h.get(id).homeId!), 'off');
  } finally {
    h.close();
  }
});
