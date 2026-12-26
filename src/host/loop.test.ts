import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Lease } from '../types.js';
import { RunnerError, type Runner } from './runner.js';
import { BOOT_TIMEOUT_MS, DOCKER_WAIT_MS, homeSweep, homesFree, reconcile, windowTick, type LoopDeps } from './loop.js';
import { GRACE_MS, onTick } from '../lease.js';
import { LeaseStore } from './store.js';
import { HOME_RETENTION_MS, HOME_SHORT_RETENTION_MS, HomeStore, type HomeRecord } from './homes.js';
import { homeIdOf, homeJob, normalizeSshKeys } from '../jobs.js';

const T0 = 1_000_000;
const JOB = { image: 'charter-job-fetch', args: {} };
function lease(over: Partial<Lease> & { id: string }): Lease {
  return { offerId: 'o1', job: JOB, state: 'running', createdAt: T0, paidIntervals: 1, startedAt: T0, ...over };
}

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1';
const HOME_KEYS = normalizeSshKeys([KEY])!;
const HOME_JOB = homeJob(HOME_KEYS);
const HOME_ID = homeIdOf(HOME_KEYS);

function homeLease(over: Partial<Lease> & { id: string }): Lease {
  return lease({ job: HOME_JOB, homeId: HOME_ID, restarts: 0, paidThrough: T0 + 30_000, bootedAt: T0, ...over });
}

function homeStore(...recs: Array<Partial<HomeRecord> & { homeId: string }>): HomeStore {
  const s = new HomeStore();
  for (const r of recs) s.put({ port: 22000, createdAt: T0, paidOnce: false, ...r });
  return s;
}

function fakeRunner(over: Partial<Runner> = {}) {
  const stops: string[] = [];
  const r: Runner = {
    create: async () => undefined,
    start: async () => undefined,
    exited: () => new Promise<number>(() => undefined),
    stop: async (id) => void stops.push(id),
    output: async () => Buffer.alloc(0),
    alive: async () => true,
    ready: async () => true,
    ensureHome: async () => ({ homeId: '', port: 0, createdAt: 0, paidOnce: false }),
    publishHome: async () => undefined,
    retireHome: async () => undefined,
    homeAccess: async () => null,
    removeHome: async () => undefined,
    writePaidThrough: async () => undefined,
    ...over,
  };
  return { r, stops };
}

const tick = () => new Promise((r) => setImmediate(r));

test('windowTick closes a running lease past paidThrough + grace and stops the container once', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const { r, stops } = fakeRunner();
  let now = T0 + 30_000 + 10_000;
  const deps = { store, runner: r, now: () => now };

  await windowTick(deps);
  assert.equal(store.get('a')!.state, 'running', 'at the grace edge it is still running');
  assert.deepEqual(stops, []);

  now = T0 + 30_000 + 10_001;
  await windowTick(deps);
  assert.equal(store.get('a')!.state, 'closed');
  assert.equal(store.get('a')!.closedReason, 'missed_tick');
  await windowTick(deps);
  assert.deepEqual(stops, ['a']);
});

test('F-C3: windowTick gives the first tick 90 s after the container is created, then closes the lease', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', state: 'awaiting_first_tick', paidIntervals: 0, bootedAt: T0, startedAt: undefined }));
  const { r, stops } = fakeRunner();
  const deps = { store, runner: r, now: () => T0 + 10_001 };
  await windowTick(deps);
  assert.equal(store.get('a')!.state, 'awaiting_first_tick', 'ten seconds is too short for a wallet prompt');
  deps.now = () => T0 + 90_001;
  await windowTick(deps);
  assert.equal(store.get('a')!.closedReason, 'missed_tick');
  assert.deepEqual(stops, ['a']);
});

test('F-C3: windowTick never waits on a container that has not started (docker wait returns at once on a created one)', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'created', state: 'awaiting_first_tick', paidIntervals: 0, bootedAt: T0, startedAt: undefined }));
  store.put(lease({ id: 'starting', paidThrough: T0 + 30_000, bootedAt: T0, startedAt: undefined }));
  store.put(lease({ id: 'started', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const waited: string[] = [];
  const { r } = fakeRunner({ exited: (id) => { waited.push(id); return new Promise<number>(() => undefined); } });
  await windowTick({ store, runner: r, now: () => T0 + 1000 });
  assert.deepEqual(waited, ['started']);
  assert.equal(store.get('created')!.state, 'awaiting_first_tick');
  assert.equal(store.get('starting')!.state, 'running');
});

test('windowTick closes a lease stuck booting past the boot timeout as boot_failed', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', state: 'booting', paidIntervals: 0 }));
  const { r, stops } = fakeRunner();
  const deps = { store, runner: r, now: () => T0 + BOOT_TIMEOUT_MS };
  await windowTick(deps);
  assert.equal(store.get('a')!.state, 'booting');
  deps.now = () => T0 + BOOT_TIMEOUT_MS + 1;
  await windowTick(deps);
  assert.equal(store.get('a')!.state, 'closed');
  assert.equal(store.get('a')!.closedReason, 'boot_failed');
  assert.deepEqual(stops, ['a']);
});

test('windowTick leaves a paid running lease alone and waits on exited once', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  let waits = 0;
  const { r, stops } = fakeRunner({ exited: () => { waits++; return new Promise<number>(() => undefined); } });
  const deps = { store, runner: r, now: () => T0 + 5_000 };
  await windowTick(deps);
  await windowTick(deps);
  await windowTick(deps);
  assert.equal(waits, 1);
  assert.deepEqual(stops, []);
  assert.equal(store.get('a')!.state, 'running');
});

test('a failed docker wait is retried on the next tick instead of abandoning exit detection', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  let calls = 0;
  const { r } = fakeRunner({
    exited: async () => {
      calls++;
      if (calls === 1) throw new RunnerError('boot_failed', 'wait: boom');
      return 0;
    },
    output: async () => Buffer.alloc(0),
  });
  const deps = { store, runner: r, now: () => T0 + 1000 };
  await windowTick(deps);
  await tick();
  await tick();
  assert.equal(calls, 1);
  assert.equal(store.get('a')!.state, 'running', 'the first wait failed, so the lease is still running');
  await windowTick(deps);
  await tick();
  await tick();
  assert.equal(calls, 2, 'the next tick retries the wait');
  assert.equal(store.get('a')!.state, 'done');
  assert.equal(store.get('a')!.outputParts, 0);
});

test('a job exiting 0 makes the lease done with its output part count', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const { r } = fakeRunner({ exited: async () => 0, output: async () => Buffer.alloc(100 * 1024) });
  await windowTick({ store, runner: r, now: () => T0 + 1000 });
  await tick();
  await tick();
  assert.equal(store.get('a')!.state, 'done');
  assert.equal(store.get('a')!.outputParts, 3);
});

test('a finished job container is removed once its exit is recorded; its output stays readable', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  store.put(lease({ id: 'b', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const order: string[] = [];
  const { r, stops } = fakeRunner({
    exited: async (id) => (id === 'a' ? 0 : 3),
    output: async () => { order.push('output'); return Buffer.alloc(10); },
    stop: async (id) => { order.push(`stop ${id}`); stops.push(id); },
  });
  await windowTick({ store, runner: r, now: () => T0 + 1000 });
  for (let i = 0; i < 4; i++) await tick();
  assert.deepEqual([...stops].sort(), ['a', 'b']);
  assert.ok(order.indexOf('output') < order.indexOf('stop a'), 'output is read before the container goes');
  assert.equal(store.get('a')!.outputParts, 1);
});

test('a home container that exits is not removed by the exit watch', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  const { r, stops } = fakeRunner({ exited: async () => 0 });
  await windowTick({ store, runner: r, now: () => T0 + 1000, homes: homeStore({ homeId: HOME_ID }) });
  for (let i = 0; i < 4; i++) await tick();
  assert.deepEqual(stops, []);
});

test('a non-zero exit, or unreadable output, makes the lease done with 0 parts', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  store.put(lease({ id: 'b', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const { r } = fakeRunner({
    exited: async (id) => (id === 'a' ? 3 : 0),
    output: async () => { throw new RunnerError('bad_output', 'symlink'); },
  });
  await windowTick({ store, runner: r, now: () => T0 + 1000 });
  await tick();
  await tick();
  for (const id of ['a', 'b']) {
    assert.equal(store.get(id)!.state, 'done');
    assert.equal(store.get(id)!.outputParts, 0);
  }
});

test('an exit after the lease was closed changes nothing', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  let release!: (n: number) => void;
  const { r } = fakeRunner({ exited: () => new Promise<number>((res) => (release = res)) });
  const deps = { store, runner: r, now: () => T0 + 1000 };
  await windowTick(deps);
  store.put({ ...store.get('a')!, state: 'closed', closedReason: 'missed_tick' });
  release(137);
  await tick();
  await tick();
  assert.equal(store.get('a')!.state, 'closed');
});

test('reconcile closes a stored running lease whose container is gone as host_restart', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'gone', paidThrough: T0 + 30_000 }));
  store.put(lease({ id: 'alive', paidThrough: T0 + 30_000 }));
  store.put(lease({ id: 'boot', state: 'booting', paidIntervals: 0 }));
  store.put(lease({ id: 'wait', state: 'awaiting_first_tick', paidIntervals: 0, bootedAt: T0 }));
  store.put(lease({ id: 'fin', state: 'done', outputParts: 1 }));
  const asked: string[] = [];
  const { r } = fakeRunner({ alive: async (id) => { asked.push(id); return id === 'alive'; } });
  const { stops } = (() => ({ stops: [] as string[] }))();
  r.stop = async (id) => void stops.push(id);
  await reconcile({ store, runner: r, now: () => T0 });
  // A created container that never started is not running: it is closed and removed.
  assert.deepEqual(stops.sort(), ['boot', 'gone', 'wait']);
  assert.equal(store.get('gone')!.state, 'closed');
  assert.equal(store.get('gone')!.closedReason, 'host_restart');
  assert.equal(store.get('boot')!.closedReason, 'host_restart');
  assert.equal(store.get('wait')!.closedReason, 'host_restart');
  assert.equal(store.get('alive')!.state, 'running');
  assert.equal(store.get('fin')!.state, 'done');
  assert.ok(!asked.includes('fin'));
});

test('windowTick decides each lease from a fresh read: a tick paid during an earlier stop is kept', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  store.put(lease({ id: 'b', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const now = T0 + 30_000 + 10_001;
  const { r, stops } = fakeRunner({
    stop: async (id) => {
      stops.push(id);
      if (id === 'a') store.put(onTick(store.get('b')!, 1, now, 30_000).lease);
    },
  });
  await windowTick({ store, runner: r, now: () => now });
  assert.deepEqual(stops, ['a']);
  assert.equal(store.get('a')!.state, 'closed');
  assert.equal(store.get('b')!.state, 'running');
  assert.equal(store.get('b')!.paidIntervals, 2);
});

test('windowTick does not overwrite a landing written while it was stopping an earlier lease', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'a', paidThrough: T0 + 30_000, bootedAt: T0 }));
  store.put(lease({ id: 'b', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const { r } = fakeRunner({
    stop: async (id) => {
      if (id === 'a') store.put({ ...store.get('b')!, landing: { chain: 'solana', tx: 't', shared: true } });
    },
  });
  await windowTick({ store, runner: r, now: () => T0 + 30_000 + 10_001 });
  assert.equal(store.get('b')!.state, 'closed');
  assert.equal(store.get('b')!.landing?.tx, 't');
});

test('windowTick never watches a home\'s exit and fills its access once anon has the hostname', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  const homes = homeStore({ homeId: HOME_ID });
  const asked: string[] = [];
  let ready = false;
  let exits = 0;
  const { r } = fakeRunner({
    exited: () => { exits++; return new Promise<number>(() => undefined); },
    homeAccess: async (id) => {
      asked.push(id);
      return ready ? { ssh: { host: 'abc.anon', port: 22, user: 'tenant' } } : null;
    },
  });
  const deps: LoopDeps = { store, runner: r, homes, now: () => T0 + 1000 };
  await windowTick(deps);
  assert.equal(store.get('h')!.access ?? null, null, 'no hostname yet');
  ready = true;
  await windowTick(deps);
  assert.equal(store.get('h')!.access?.ssh.host, 'abc.anon');
  await windowTick(deps);
  assert.deepEqual(asked, [HOME_ID, HOME_ID], 'filled access is not asked again');
  assert.equal(store.get('h')!.state, 'running');
  assert.equal(exits, 0);
  assert.ok(!deps.watched!.has('h'));
});

test('windowTick refills a public home\'s access with its onion once anon has the hostname, only when the host publishes onions', async () => {
  const PUBLIC = { host: '37.27.86.235', port: 22000, user: 'tenant' };
  const ONION = { host: 'a'.repeat(56) + '.anyone', port: 22, user: 'tenant' };
  for (const onionBeside of [true, false]) {
    const store = new LeaseStore();
    store.put(homeLease({ id: 'h', paidThrough: T0 + 3_600_000 }));
    let hostname = false;
    let asked = 0;
    const { r } = fakeRunner({
      homeAccess: async () => {
        asked++;
        return { ssh: PUBLIC, ...(onionBeside && hostname ? { onion: ONION } : {}) };
      },
    });
    const deps: LoopDeps = { store, runner: r, homes: homeStore({ homeId: HOME_ID }), now: () => T0 + 1000, onionBeside };
    await windowTick(deps);
    assert.deepEqual(store.get('h')!.access, { ssh: PUBLIC }, 'the first pass stores the public address alone');
    if (onionBeside) {
      await windowTick(deps);
      assert.deepEqual(store.get('h')!.access, { ssh: PUBLIC }, 'no hostname yet: still the public address');
      hostname = true;
      await windowTick(deps);
      assert.deepEqual(store.get('h')!.access, { ssh: PUBLIC, onion: ONION }, 'the next pass adds the onion');
      const before = asked;
      await windowTick(deps);
      assert.equal(asked, before, 'an access with its onion is not asked again');
    } else {
      await windowTick(deps);
      await windowTick(deps);
      assert.equal(asked, 1, 'onion off: no refill after the first fill');
      assert.deepEqual(store.get('h')!.access, { ssh: PUBLIC });
    }
  }
});

test('windowTick publishes a running home\'s onion once per process, and retries a failed publish', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h', paidThrough: T0 + 3_600_000, access: { ssh: { host: 'abc.anon', port: 22, user: 'tenant' } } }));
  const homes = homeStore({ homeId: HOME_ID });
  const published: string[] = [];
  let fail = true;
  const logs: string[] = [];
  const { r } = fakeRunner({
    publishHome: async (id) => {
      published.push(id);
      if (fail) throw new Error('no_pid');
    },
  });
  let now = T0 + 1000;
  const deps = { store, runner: r, homes, now: () => now, log: (m: string) => void logs.push(m) };
  await windowTick(deps);
  // A window tick a second: the failed publish is tried, and logged, once a minute, not every second.
  for (let i = 0; i < 59; i++) {
    now += 1000;
    await windowTick(deps);
  }
  assert.deepEqual(published, [HOME_ID]);
  assert.equal(logs.filter((m) => /no_pid/.test(m)).length, 1);
  fail = false;
  now += 1000;
  await windowTick(deps);
  now += 1000;
  await windowTick(deps);
  assert.deepEqual(published, [HOME_ID, HOME_ID]);
});

test('a home that misses its tick keeps its disk when it paid, loses it when it never paid', async () => {
  const keysB = normalizeSshKeys([KEY.replace(/1$/, '2')])!;
  const idB = homeIdOf(keysB);
  const store = new LeaseStore();
  store.put(homeLease({ id: 'paid', paidIntervals: 1 }));
  store.put(homeLease({
    id: 'unpaid', job: homeJob(keysB), homeId: idB, state: 'awaiting_first_tick', paidIntervals: 0,
    paidThrough: undefined, startedAt: undefined,
  }));
  const homes = homeStore({ homeId: HOME_ID }, { homeId: idB });
  const retired: string[] = [];
  const removed: string[] = [];
  const { r, stops } = fakeRunner({
    retireHome: async (id) => void retired.push(id),
    removeHome: async (id) => void removed.push(id),
  });
  const now = T0 + 90_001 + 30_000;
  await windowTick({ store, runner: r, homes, now: () => now });
  assert.deepEqual(stops.sort(), ['paid', 'unpaid']);
  assert.equal(store.get('paid')!.closedReason, 'missed_tick');
  assert.equal(store.get('unpaid')!.closedReason, 'missed_tick');
  assert.ok(retired.includes(HOME_ID));
  assert.deepEqual(removed, [idB]);
  assert.deepEqual(homes.get(HOME_ID), { homeId: HOME_ID, port: 22000, createdAt: T0, paidOnce: true, lastClosedAt: now, paidMs: 3_600_000 });
  assert.equal(homes.get(idB), undefined);
});

test('closing a home leaves its disk and onion alone while another live lease holds the same home', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'old', paidIntervals: 0, state: 'awaiting_first_tick', paidThrough: undefined, startedAt: undefined }));
  store.put(homeLease({ id: 'live', paidThrough: T0 + 10 * 60_000 }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  const calls: string[] = [];
  const { r } = fakeRunner({
    retireHome: async (id) => void calls.push(`retire ${id}`),
    removeHome: async (id) => void calls.push(`remove ${id}`),
  });
  await windowTick({ store, runner: r, homes, now: () => T0 + 90_001 });
  assert.equal(store.get('old')!.closedReason, 'missed_tick');
  assert.deepEqual(calls, []);
  assert.equal(homes.get(HOME_ID)!.lastClosedAt, undefined);
});

test('an anon error on close is logged and the tick goes on to the next lease', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  store.put(lease({ id: 'job', paidThrough: T0 + 30_000, bootedAt: T0 }));
  const homes = homeStore({ homeId: HOME_ID });
  const logs: string[] = [];
  const { r, stops } = fakeRunner({ retireHome: async () => { throw new Error('no_pid'); } });
  await windowTick({ store, runner: r, homes, now: () => T0 + 30_000 + GRACE_MS + 1, log: (m: string) => void logs.push(m) });
  assert.deepEqual(stops.sort(), ['h', 'job']);
  assert.equal(store.get('job')!.closedReason, 'missed_tick');
  assert.ok(logs.some((m) => /no_pid/.test(m)));
  assert.equal(homes.get(HOME_ID)!.paidOnce, true, 'the record is kept even when anon failed');
});

test('reconcile re-creates a paid home whose container is gone and counts the restart', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  const calls: string[] = [];
  const { r, stops } = fakeRunner({
    alive: async () => false,
    stop: async (id) => void calls.push(`stop ${id}`),
    ensureHome: async (id) => (calls.push(`ensureHome ${id}`), { homeId: id, port: 22000, createdAt: 0, paidOnce: true }),
    create: async (id, job) => void calls.push(`create ${id} ${job.image}`),
    start: async (id) => void calls.push(`start ${id}`),
    publishHome: async (id) => void calls.push(`publish ${id}`),
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000 });
  // The dead container goes first, so nothing pins the volume; then the disk is re-attached; then create.
  assert.deepEqual(calls, ['stop h', `ensureHome ${HOME_ID}`, 'create h charter-home', 'start h', `publish ${HOME_ID}`]);
  assert.deepEqual(stops, []);
  assert.equal(store.get('h')!.state, 'running');
  assert.equal(store.get('h')!.restarts, 1);
});

test('reconcile stamps startedAt when restarting a paid home whose startedAt was unset, so windowTick tends access', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h', startedAt: undefined }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  let tended = 0;
  const { r } = fakeRunner({
    alive: async () => false,
    ensureHome: async (id) => ({ homeId: id, port: 22000, createdAt: 0, paidOnce: true }),
    homeAccess: async () => (tended++, { onion: 'restarted.onion' }),
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000 });
  assert.equal(store.get('h')!.restarts, 1);
  assert.equal(store.get('h')!.startedAt, T0 + 1000);

  await windowTick({ store, runner: r, homes, now: () => T0 + 2000 });
  assert.equal(tended, 1);
  assert.deepEqual(store.get('h')!.access, { onion: 'restarted.onion' });
});

test('reconcile closes a home it cannot re-create as host_restart, keeping a paid disk', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  const removed: string[] = [];
  const { r, stops } = fakeRunner({
    alive: async () => false,
    start: async () => { throw new RunnerError('boot_failed', 'boom'); },
    removeHome: async (id) => void removed.push(id),
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000, log: () => undefined });
  assert.equal(store.get('h')!.closedReason, 'host_restart');
  // Once before the re-create, once on close; stop is docker rm -f, so the second is a no-op.
  assert.deepEqual(stops, ['h', 'h']);
  assert.deepEqual(removed, []);
  assert.equal(homes.get(HOME_ID)!.lastClosedAt, T0 + 1000);
});

test('reconcile closes a home whose paid time ran out during the outage without re-creating it', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  let creates = 0;
  const { r, stops } = fakeRunner({ alive: async () => false, create: async () => void creates++ });
  const now = T0 + 30_000 + GRACE_MS + 1;
  await reconcile({ store, runner: r, homes, now: () => now });
  assert.equal(store.get('h')!.state, 'closed');
  assert.equal(store.get('h')!.closedReason, 'missed_tick');
  assert.equal(creates, 0);
  assert.deepEqual(stops, ['h']);
  assert.equal(homes.get(HOME_ID)!.lastClosedAt, now);
});

test('reconcile keeps a home docker already brought back', async () => {
  const store = new LeaseStore();
  const before = homeLease({ id: 'h' });
  store.put(before);
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  const calls: string[] = [];
  const note = (name: string) => async () => void calls.push(name);
  const { r, stops } = fakeRunner({
    alive: async () => true, create: note('create'), start: note('start'), publishHome: note('publish'),
    retireHome: note('retire'), removeHome: note('remove'),
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000 });
  assert.deepEqual(calls, []);
  assert.deepEqual(stops, []);
  assert.deepEqual(store.get('h'), before);
});

test('reconcile closes a home still waiting on its first tick as a job is', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h', state: 'awaiting_first_tick', paidIntervals: 0, paidThrough: undefined, startedAt: undefined }));
  const homes = homeStore({ homeId: HOME_ID });
  const removed: string[] = [];
  let creates = 0;
  const { r, stops } = fakeRunner({
    alive: async () => false, create: async () => void creates++, removeHome: async (id) => void removed.push(id),
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000 });
  assert.equal(store.get('h')!.closedReason, 'host_restart');
  assert.equal(creates, 0);
  assert.deepEqual(stops, ['h']);
  assert.deepEqual(removed, [HOME_ID]);
  assert.equal(homes.get(HOME_ID), undefined);
});

test('homeSweep removes what sweepDue names and nothing live', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'live', homeId: 'live' }));
  const now = T0 + HOME_RETENTION_MS + 1;
  const homes = homeStore(
    { homeId: 'due', paidOnce: true, lastClosedAt: T0 },
    { homeId: 'live', paidOnce: false },
    { homeId: 'fresh', paidOnce: true, lastClosedAt: now - 1000 },
  );
  const removed: string[] = [];
  const { r } = fakeRunner({ removeHome: async (id) => void removed.push(id) });
  const ids = await homeSweep({ store, runner: r, homes, now: () => now });
  assert.deepEqual(ids, ['due']);
  assert.deepEqual(removed, ['due']);
  assert.deepEqual(homes.all().map((h) => h.homeId).sort(), ['fresh', 'live']);
});

test('homeSweep logs a failed removal, keeps the record, and returns only what it removed', async () => {
  const store = new LeaseStore();
  const homes = homeStore({ homeId: 'a' }, { homeId: 'b' });
  const logs: string[] = [];
  const { r } = fakeRunner({ removeHome: async (id) => { if (id === 'a') throw new Error('no_pid'); } });
  const ids = await homeSweep({ store, runner: r, homes, now: () => T0, log: (m: string) => void logs.push(m) });
  assert.deepEqual(ids, ['b']);
  assert.ok(homes.get('a'));
  assert.ok(logs.some((m) => /no_pid/.test(m)));
});

test('homeSweep skips a due home re-opened while an earlier removal is in flight', async () => {
  const store = new LeaseStore();
  const homes = homeStore({ homeId: 'a' }, { homeId: 'b' });
  const removed: string[] = [];
  const { r } = fakeRunner({
    removeHome: async (id) => {
      removed.push(id);
      // POST /v1/leases opens home 'b' while home 'a' is being removed.
      if (id === 'a') store.put(homeLease({ id: 'new-b', homeId: 'b', state: 'booting', paidIntervals: 0 }));
    },
  });
  const ids = await homeSweep({ store, runner: r, homes, now: () => T0 });
  assert.deepEqual(removed, ['a']);
  assert.deepEqual(ids, ['a']);
  assert.equal(homes.get('a'), undefined);
  assert.ok(homes.get('b'));
});

test('homeSweep keeps the record when a home is re-opened while its own removal runs', async () => {
  const store = new LeaseStore();
  const homes = homeStore({ homeId: 'a' });
  const logs: string[] = [];
  const { r } = fakeRunner({
    removeHome: async () => void store.put(homeLease({ id: 'new-a', homeId: 'a', state: 'booting', paidIntervals: 0 })),
  });
  const ids = await homeSweep({ store, runner: r, homes, now: () => T0, log: (m: string) => void logs.push(m) });
  assert.deepEqual(ids, []);
  assert.ok(homes.get('a'));
  assert.ok(logs.some((m) => /re-opened/.test(m)));
});

test('homeSweep skips a due home whose retention was renewed while an earlier removal is in flight', async () => {
  const store = new LeaseStore();
  const now = T0 + HOME_RETENTION_MS + 1;
  const homes = homeStore(
    { homeId: 'a', paidOnce: true, lastClosedAt: T0 },
    { homeId: 'b', paidOnce: true, lastClosedAt: T0 },
  );
  const removed: string[] = [];
  const { r } = fakeRunner({
    removeHome: async (id) => {
      removed.push(id);
      if (id === 'a') homes.put({ ...homes.get('b')!, paidOnce: true, lastClosedAt: now - 1000 });
    },
  });
  const ids = await homeSweep({ store, runner: r, homes, now: () => now });
  assert.deepEqual(removed, ['a']);
  assert.deepEqual(ids, ['a']);
  assert.equal(homes.get('a'), undefined);
  assert.ok(homes.get('b'));
});

test('a returning home that paid before keeps its disk when its new lease never pays', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'back', state: 'awaiting_first_tick', paidIntervals: 0, paidThrough: undefined, startedAt: undefined }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true, lastClosedAt: T0 - 1000 });
  const removed: string[] = [];
  const { r } = fakeRunner({ removeHome: async (id) => void removed.push(id) });
  await windowTick({ store, runner: r, homes, now: () => T0 + 90_001 });
  assert.equal(store.get('back')!.closedReason, 'missed_tick');
  assert.deepEqual(removed, []);
  assert.equal(homes.get(HOME_ID)!.lastClosedAt, T0 - 1000, 'the paid retention clock is not reset by an unpaid lease');
});

test('a home re-opened while its unpaid lease was being stopped keeps its disk and record', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'old', state: 'awaiting_first_tick', paidIntervals: 0, paidThrough: undefined, startedAt: undefined }));
  const homes = homeStore({ homeId: HOME_ID });
  const calls: string[] = [];
  const { r } = fakeRunner({
    // The server sees the old lease closed and opens a new one before stop returns.
    stop: async () => void store.put(homeLease({ id: 'new', state: 'booting', paidIntervals: 0, createdAt: T0 + 90_001 })),
    retireHome: async (id) => void calls.push(`retire ${id}`),
    removeHome: async (id) => void calls.push(`remove ${id}`),
  });
  await windowTick({ store, runner: r, homes, now: () => T0 + 90_001 });
  assert.equal(store.get('old')!.closedReason, 'missed_tick');
  assert.deepEqual(calls, []);
  assert.ok(homes.get(HOME_ID));
});

test('a home re-opened while removeHome runs keeps its record in the loop\'s store', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'old', state: 'awaiting_first_tick', paidIntervals: 0, paidThrough: undefined, startedAt: undefined }));
  const homes = homeStore({ homeId: HOME_ID });
  const logs: string[] = [];
  const { r } = fakeRunner({
    removeHome: async () => void store.put(homeLease({ id: 'new', state: 'booting', paidIntervals: 0 })),
  });
  await windowTick({ store, runner: r, homes, now: () => T0 + 90_001, log: (m: string) => void logs.push(m) });
  assert.ok(homes.get(HOME_ID));
  assert.ok(logs.some((m) => /re-opened/.test(m)));
});

test('an unpaid home close lets removeHome retire the onion: no separate retire', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'u', state: 'awaiting_first_tick', paidIntervals: 0, paidThrough: undefined, startedAt: undefined }));
  const homes = homeStore({ homeId: HOME_ID });
  const calls: string[] = [];
  const { r } = fakeRunner({
    retireHome: async (id) => void calls.push(`retire ${id}`),
    removeHome: async (id) => void calls.push(`remove ${id}`),
  });
  await windowTick({ store, runner: r, homes, now: () => T0 + 90_001 });
  assert.deepEqual(calls, [`remove ${HOME_ID}`]);
});

test('reconcile closes a booting home whose container is gone as host_restart', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h', state: 'booting', paidIntervals: 0, paidThrough: undefined, startedAt: undefined, bootedAt: undefined }));
  const homes = homeStore({ homeId: HOME_ID });
  let creates = 0;
  const { r, stops } = fakeRunner({ alive: async () => false, create: async () => void creates++ });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000 });
  assert.equal(store.get('h')!.closedReason, 'host_restart');
  assert.equal(creates, 0);
  assert.deepEqual(stops, ['h']);
  assert.equal(homes.get(HOME_ID), undefined);
});

test('reconcile closes a home whose disk cannot be re-attached as host_restart without creating it', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  let creates = 0;
  const { r, stops } = fakeRunner({
    alive: async () => false,
    ensureHome: async () => { throw new RunnerError('boot_failed', 'losetup: no free loop device'); },
    create: async () => void creates++,
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000, log: () => undefined });
  assert.equal(store.get('h')!.closedReason, 'host_restart');
  assert.equal(creates, 0);
  // Once before the re-create, once on close; stop is docker rm -f, so the second is a no-op.
  assert.deepEqual(stops, ['h', 'h']);
  assert.equal(homes.get(HOME_ID)!.lastClosedAt, T0 + 1000);
});

test('reconcile closes a home whose re-create fails as host_restart without starting it', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h' }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  let starts = 0;
  const { r, stops } = fakeRunner({
    alive: async () => false,
    create: async () => { throw new RunnerError('boot_failed', 'no image'); },
    start: async () => void starts++,
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000, log: () => undefined });
  assert.equal(store.get('h')!.closedReason, 'host_restart');
  assert.equal(starts, 0);
  // Once before the re-create, once on close; stop is docker rm -f, so the second is a no-op.
  assert.deepEqual(stops, ['h', 'h']);
  assert.equal(homes.get(HOME_ID)!.lastClosedAt, T0 + 1000);
});

test('reconcile waits for docker and, if it never answers, judges no lease', async () => {
  const store = new LeaseStore();
  const before = homeLease({ id: 'h' });
  store.put(before);
  store.put(lease({ id: 'j', paidThrough: T0 + 30_000 }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  const calls: string[] = [];
  const note = (n: string) => async () => void calls.push(n);
  let clock = T0;
  const slept: number[] = [];
  const logs: string[] = [];
  const { r, stops } = fakeRunner({
    ready: async () => false,
    alive: async () => { calls.push('alive'); return false; },
    create: note('create'), start: note('start'), ensureHome: async () => { calls.push('ensureHome'); return homes.get(HOME_ID)!; },
  });
  await reconcile({
    store, runner: r, homes, now: () => clock, log: (m) => void logs.push(m),
    sleep: async (ms) => { slept.push(ms); clock += ms; },
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(stops, []);
  assert.deepEqual(store.get('h'), before);
  assert.equal(store.get('j')!.state, 'running');
  assert.ok(slept.every((ms) => ms === 2000));
  assert.ok(clock - T0 >= DOCKER_WAIT_MS && clock - T0 <= DOCKER_WAIT_MS + 2000);
  assert.ok(logs.some((m) => /docker/.test(m)));
});

test('reconcile proceeds once docker answers after two misses', async () => {
  const store = new LeaseStore();
  store.put(lease({ id: 'gone', paidThrough: T0 + 30_000 }));
  let asks = 0;
  let sleeps = 0;
  const { r, stops } = fakeRunner({ ready: async () => ++asks > 2, alive: async () => false });
  await reconcile({ store, runner: r, now: () => T0, sleep: async () => void sleeps++ });
  assert.equal(asks, 3);
  assert.equal(sleeps, 2);
  assert.equal(store.get('gone')!.closedReason, 'host_restart');
  assert.deepEqual(stops, ['gone']);
});

test('reconcile leaves a lease alone when alive says docker is unavailable', async () => {
  const store = new LeaseStore();
  const before = homeLease({ id: 'h' });
  store.put(before);
  store.put(lease({ id: 'gone', paidThrough: T0 + 30_000 }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: true });
  let creates = 0;
  const logs: string[] = [];
  const { r, stops } = fakeRunner({
    alive: async (id) => {
      if (id === 'h') throw new RunnerError('docker_unavailable', 'Cannot connect to the Docker daemon');
      return false;
    },
    create: async () => void creates++,
  });
  await reconcile({ store, runner: r, homes, now: () => T0 + 1000, log: (m) => void logs.push(m) });
  assert.deepEqual(store.get('h'), before);
  assert.equal(creates, 0);
  assert.equal(store.get('gone')!.closedReason, 'host_restart');
  assert.deepEqual(stops, ['gone']);
  assert.ok(logs.some((m) => m.includes('h') && /docker/.test(m)));
});

test('homesFree counts only live home leases', () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'h1' }));
  store.put(homeLease({ id: 'h2', state: 'closed', closedReason: 'host_restart' }));
  store.put(lease({ id: 'j1', job: { image: 'python:3.12', args: {} } }));
  assert.equal(homesFree(store, 2, 9), 1);
  assert.equal(homesFree(store, 1, 9), 0);
  assert.equal(homesFree(store, 0, 9), 0);
  assert.equal(homesFree(store, 4, 9, 1), 1, 'no more than the disks that fit');
  assert.equal(homesFree(store, 4, 9, 0), 0);
  assert.equal(homesFree(store, 2, 9, 9), 1, 'and no more than the slots');
});

test('homesFree counts no home that a job has taken the lease slot of', () => {
  const store = new LeaseStore();
  for (const id of ['h1', 'h2', 'h3', 'h4', 'h5']) store.put(homeLease({ id }));
  assert.equal(homesFree(store, 6, 6), 1);
  store.put(lease({ id: 'j1', job: { image: 'python:3.12', args: {} } }));
  assert.equal(homesFree(store, 6, 6), 0, 'five homes and a job fill six lease slots');
  assert.equal(homesFree(store, 6, 5), 0, 'never below 0');
  assert.equal(homesFree(store, 6, 7), 1);
});

test('windowTick stores no https address for a home lease opened with WEB=0', async () => {
  const store = new LeaseStore();
  const base = homeLease({ id: 'h' });
  store.put({ ...base, job: { ...base.job, args: { ...base.job.args, WEB: '0' } } });
  store.put(homeLease({ id: 'g', homeId: 'b'.repeat(16) }));
  store.put({ ...base, id: 's', homeId: 'c'.repeat(16), job: { ...base.job, args: { ...base.job.args, WEB: 'static' } } });
  const homes = homeStore({ homeId: HOME_ID });
  const SSH = { host: '37.27.86.235', port: 22000, user: 'tenant' };
  const { r } = fakeRunner({ homeAccess: async () => ({ ssh: SSH, http: { url: 'https://h.example', port: 8080 } }) });
  await windowTick({ store, runner: r, homes, now: () => T0 + 1000 });
  assert.deepEqual(store.get('h')!.access, { ssh: SSH }, 'WEB=0: SSH only');
  assert.deepEqual(store.get('g')!.access, { ssh: SSH, http: { url: 'https://h.example', port: 8080 } }, 'any other home keeps its https address');
  assert.deepEqual(store.get('s')!.access, { ssh: SSH, http: { url: 'https://h.example', port: 8080, static: true } }, 'WEB=static: the address, marked static');
});

test('homeSweep running during stop or retireHome cannot delete a newly paid home\'s disk', async () => {
  for (const phase of ['stop', 'retireHome'] as const) {
    const store = new LeaseStore();
    store.put(homeLease({ id: 'paid', paidIntervals: 1 }));
    const homes = homeStore({ homeId: HOME_ID, paidOnce: false });
    const removed: string[] = [];
    const now = T0 + 30_000 + GRACE_MS + 1;
    let sweptDuringAwait: string[] | undefined;
    let deps!: LoopDeps;
    const { r } = fakeRunner({
      stop: async () => {
        if (phase === 'stop') sweptDuringAwait = await homeSweep(deps);
      },
      retireHome: async () => {
        if (phase === 'retireHome') sweptDuringAwait = await homeSweep(deps);
      },
      removeHome: async (id) => void removed.push(id),
    });
    deps = { store, runner: r, homes, now: () => now };

    await windowTick(deps);
    assert.deepEqual(sweptDuringAwait, [], `sweep during ${phase} must not remove a paid home`);
    assert.deepEqual(removed, [], `removeHome must not be called during ${phase}`);
    assert.deepEqual(homes.get(HOME_ID), { homeId: HOME_ID, port: 22000, createdAt: T0, paidOnce: true, lastClosedAt: now, paidMs: 3_600_000 });
  }
});

test('a paid home is marked paidOnce before its lease is written closed, surviving a crash mid-stop', async () => {
  const store = new LeaseStore();
  store.put(homeLease({ id: 'paid', paidIntervals: 1 }));
  const homes = homeStore({ homeId: HOME_ID, paidOnce: false });
  const now = T0 + 30_000 + GRACE_MS + 1;
  let recordAtStop: HomeRecord | undefined;
  let leaseStateAtStop: string | undefined;
  const { r } = fakeRunner({
    stop: async () => {
      leaseStateAtStop = store.get('paid')!.state;
      recordAtStop = homes.get(HOME_ID);
      // Simulate process exit / crash before stop returns.
      await new Promise<void>(() => undefined);
    },
  });
  const deps: LoopDeps = { store, runner: r, homes, now: () => now };

  void windowTick(deps);
  await tick();
  assert.equal(leaseStateAtStop, 'closed');
  assert.deepEqual(recordAtStop, { homeId: HOME_ID, port: 22000, createdAt: T0, paidOnce: true, lastClosedAt: now, paidMs: 3_600_000 });

  // A sweep after restart keeps the disk for HOME_RETENTION_MS, then removes it once due.
  const removed: string[] = [];
  const afterRestart = fakeRunner({ removeHome: async (id) => void removed.push(id) }).r;
  assert.deepEqual(await homeSweep({ store, runner: afterRestart, homes, now: () => now + HOME_RETENTION_MS - 1 }), []);
  assert.deepEqual(removed, []);
  assert.deepEqual(await homeSweep({ store, runner: afterRestart, homes, now: () => now + HOME_RETENTION_MS }), [HOME_ID]);
  assert.deepEqual(removed, [HOME_ID]);
});

test('a closing home is marked with the paid time of all its leases, and a short stay is swept after a day', async () => {
  const now = T0 + 30_000 + GRACE_MS + 1;
  for (const [earlier, kept] of [[22, HOME_SHORT_RETENTION_MS], [23, HOME_RETENTION_MS]] as const) {
    const store = new LeaseStore();
    store.put(homeLease({ id: 'before', state: 'closed', closedReason: 'unpaid', paidIntervals: earlier }));
    store.put(homeLease({ id: 'other', homeId: 'other', state: 'closed', closedReason: 'unpaid', paidIntervals: 500 }));
    store.put(homeLease({ id: 'last', state: 'running', paidIntervals: 1 }));
    const homes = homeStore({ homeId: HOME_ID, shortHold: true, paidOnce: true, lastClosedAt: T0 - 1000, paidMs: earlier * 3_600_000 });
    const { r } = fakeRunner({ removeHome: async () => undefined });
    await windowTick({ store, runner: r, homes, intervalMs: 3_600_000, now: () => now });
    assert.equal(homes.get(HOME_ID)!.paidMs, (earlier + 1) * 3_600_000);
    assert.deepEqual(await homeSweep({ store, runner: r, homes, now: () => now + kept - 1 }), []);
    assert.deepEqual(await homeSweep({ store, runner: r, homes, now: () => now + kept }), [HOME_ID]);
  }
});
