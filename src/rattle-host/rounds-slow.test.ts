import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { coreRunsHere } from '../door/test-core.js';
import { homeJob } from '../jobs.js';
import { KEYS } from './leases.js';
import { ORIGIN } from './programs.js';
import { plantBox } from './town.js';
import { World, short } from './world.js';

/** What takes a host a minute or more. All of it waits, so it runs side by side. */

const skip = coreRunsHere();
const LONG = { CHARTER_INTERVAL_SECONDS: '3600', CHARTER_MAX_LEASES: '5', CHARTER_MAX_HOMES: '4', CHARTER_HOME_SLEEP_MAX: '2' };
const box = (id: string): string => `charter-${id}`;
async function paidHome(w: World, key: number): Promise<string> {
  const { json } = await w.open(homeJob(KEYS[key]!));
  assert.equal(json.state, 'awaiting_first_tick', JSON.stringify(json) + w.errors);
  assert.equal((await w.tick(json.leaseId, 0)).status, 200);
  return json.leaseId as string;
}

test('side by side', { skip, concurrency: true, timeout: 400_000 }, async (t) => {
  await Promise.all([
    t.test('a disk is out of sight at a start: its paid lease stays open and is tried again, and the other homes are back at once', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const [a, b] = [await paidHome(w, 0), await paidHome(w, 1)];
      await w.kill();
      w.town.reboot();
      const disk = join(w.homesDir, w.lease(a).homeId!, 'disk.img');
      renameSync(disk, `${disk}.away`);
      await w.start('ours');
      assert.deepEqual([w.lease(a).state, w.lease(b).state, w.town.names(true)], ['running', 'running', [box(b)]]);
      assert.match(w.errors, new RegExp(`lease ${short(a)}: its home is not brought back: home ${short(w.lease(a).homeId!)} in .*: its disk is not there, and it was paid for`));
      const state = (): string | undefined => w.errors.match(/^charter-host: state: .*$/gm)?.at(-1);
      await w.until('it says that one is not up', () => state() === 'charter-host: state: the door is known, leases not up: 1');
      // It is still paid for. No more of it is sold while it is down: nobody is asked for money, and the same tick is good later.
      const asked = w.facilitator.calls.length;
      const no = [await w.tick(a, 1), await w.ask('POST', `/v1/leases/${a}/ticks`, { index: 1 })];
      assert.deepEqual(no.map((it) => [it.status, it.json]), Array(2).fill([503, { error: 'not_up' }]));
      assert.deepEqual([w.charged(), w.facilitator.calls.length, w.lease(a).paidIntervals], [2, asked, 1]);
      assert.equal((await w.tick(b, 1)).status, 200, 'the other home is up');
      await sleep(5_000);
      assert.equal(w.lease(a).state, 'running');
      renameSync(`${disk}.away`, disk);
      await w.until('A is back', () => w.town.names(true).includes(box(a)), 75_000);
      await w.until('it is on record as up', () => w.lease(a).restarts === 1);
      await w.until('it can be paid on', async () => (await w.tick(a, 1)).status === 200, 5_000);
      await w.until('and that all are', () => state() === 'charter-host: state: the door is known, leases not up: 0', 5_000);
      assert.deepEqual([w.lease(a).paidIntervals, w.charged(), w.wrongDisks(), w.town.twice], [2, 4, [], []]);
    }),
    t.test('a paid home that can\'t be brought back at a start: the TypeScript host closes its lease', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('theirs');
      const a = await paidHome(w, 0);
      await w.kill();
      w.town.reboot();
      // The disk of a home that was paid for: the mount of it fails, as one does whose file is damaged. This host would make a new one if it were away.
      w.town.hook = (call) => (call === 'start' ? 'can\'t mount' : undefined);
      await w.start('theirs');
      assert.deepEqual([w.lease(a).state, w.lease(a).closedReason], ['closed', 'host_restart']);
    }),
    t.test('Docker is not there at a start: after 2 minutes the host serves, judges nothing, and sees to the homes once Docker answers', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const [a, b] = [await paidHome(w, 0), (await w.open(homeJob(KEYS[1]!))).json.leaseId as string];
      await w.kill();
      w.town.reboot();
      w.town.isSilent = true;
      const began = Date.now();
      await w.start('ours');
      const took = Date.now() - began;
      assert.ok(took > 110_000 && took < 135_000, `${took} ms`);
      assert.match(w.errors, /Docker did not answer in 120 s: no lease is judged until it does/);
      assert.equal(w.lease(a).state, 'running');
      assert.deepEqual([(await w.tick(a, 1)).status, w.charged(), w.lease(a).paidIntervals], [503, 1, 1]);
      assert.equal((await w.open(homeJob(KEYS[2]!))).json.error, 'boot_failed');
      w.town.isSilent = false;
      await w.until('A is back', () => w.town.names(true).includes(box(a)));
      assert.deepEqual([w.lease(a).state, w.lease(b).closedReason], ['running', 'missed_tick'], 'the one that was never paid for ran out of time meanwhile');
      await w.until('A can be paid on', async () => (await w.tick(a, 1)).status === 200, 5_000);
      assert.deepEqual([w.lease(a).paidIntervals, w.charged()], [2, 2]);
      assert.deepEqual(w.wrongDisks(), []);
    }),
    t.test('a create that got no answer: the box that Docker made afterwards goes too', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const a = await paidHome(w, 0);
      let late = '';
      w.town.before = (it) => {
        const name = /containers\/create\?name=(charter-[0-9a-f]{32})$/.exec(it.path)?.[1];
        if (!name || late) return undefined;
        late = name;
        setTimeout(() => void w.town.create(name, it.body as never), 1_500);
        return { text: '' };
      };
      const said = (await w.open(homeJob(KEYS[1]!))).json;
      assert.deepEqual([said.state, said.closedReason, said.error], ['closed', 'boot_failed', 'boot_failed']);
      await w.until('it is made all the same', () => w.town.names().includes(late));
      // The keys may open again meanwhile, and then the late box goes first, since it has the volume.
      const again = (await w.open(homeJob(KEYS[1]!))).json;
      assert.equal(again.state, 'awaiting_first_tick', w.errors);
      assert.deepEqual(w.town.names(), [box(a), box(again.leaseId)].sort());
      // And with nobody who opens, by itself.
      const first = late;
      late = '';
      await w.open({ image: 'charter-job-python', args: { SCRIPT: 'a' } });
      await w.until('the second is made all the same', () => late !== first && w.town.names().includes(late));
      await w.until('it goes', () => !w.town.names().includes(late), 70_000);
    }),
    t.test('two boxes that should be gone, and the first removal hangs: the box that the second home got meanwhile is not taken for its old one', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const a = await paidHome(w, 0);
      await w.kill();
      const over = 'c'.repeat(32);
      writeFileSync(join(w.dataDir, 'leases.json'), JSON.stringify([w.lease(a), { ...w.lease(a), id: over, homeId: 'c'.repeat(16), state: 'closed', closedReason: 'missed_tick' }]));
      w.town.reboot();
      plantBox(w.town, over, false);
      // At the start neither goes, first the one that is over and 5 ms later A's, so 5 s later one round tries both again, in that order. The first of these
      // hangs. If a round fell between the two, which is seen by the time, the host starts again.
      const failed = new Map<string, number>();
      let isHanging = false;
      let go!: () => void;
      const held = new Promise<void>((resolve) => { go = resolve; });
      w.town.hook = async (call, name) => {
        if (call !== 'remove' || isHanging) return undefined;
        const last = failed.get(box(a));
        if (name === box(over) && last && Date.now() > last + 5_050) {
          isHanging = true;
          await held;
          return undefined;
        }
        if (name === box(a)) {
          await w.until('the other one failed', () => failed.has(box(over)));
          await sleep(5);
        }
        if (!failed.has(name)) failed.set(name, Date.now());
        return 'device or resource busy';
      };
      for (let n = 0; n < 5 && !isHanging; n++) {
        await w.kill();
        failed.clear();
        await w.start('ours');
        await w.until('one round tried both, or not', () => isHanging || Date.now() > failed.get(box(a))! + 6_500);
      }
      assert.ok(isHanging);
      // A is tried again a minute after the start.
      await w.until('A is back', () => w.lease(a).restarts === 1, 75_000);
      w.town.calls.length = 0;
      go();
      await w.until('the other box is gone', () => !w.town.names().includes(box(over)));
      await sleep(3_000);
      assert.deepEqual([w.town.calls.filter((c) => c.includes(a)), w.town.names(true)], [[], [box(a)]]);
    }),
    t.test('a removal that hangs at a start: the host serves after 2 minutes, and the other home is back', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const [a, b] = [await paidHome(w, 0), await paidHome(w, 1)];
      await w.kill();
      w.town.reboot();
      // Somebody else has the first device by now, so B's disk is on none that the old box of A may be on.
      const other = join(w.dataDir, 'other.img');
      writeFileSync(other, Buffer.alloc(1 << 20));
      w.town.attach(other);
      w.town.hook = (call, name) => (call === 'remove' && name === box(a) ? new Promise(() => undefined) : undefined);
      const began = Date.now();
      await w.start('ours');
      assert.ok(Date.now() - began < 135_000, `${Date.now() - began} ms`);
      await w.until('B is back', () => w.town.names(true).includes(box(b)), 10_000);
      assert.deepEqual([w.lease(a).state, (await w.tick(a, 1)).status], ['running', 503]);
    }),
    t.test('a wake whose create got no answer: the box that Docker makes afterwards goes, though a removal before that found nothing', async (t) => {
      const w = await World.make(t, LONG);
      await w.start('ours');
      const a = await paidHome(w, 0);
      await w.ask('POST', `/v1/leases/${a}/sleep`, {});
      await w.until('it sleeps', () => w.lease(a).sleep?.phase === 'asleep');
      let isLate = false;
      w.town.before = (it) => {
        if (isLate || !it.path.endsWith(`create?name=${box(a)}`)) return undefined;
        isLate = true;
        setTimeout(() => void w.town.create(box(a), it.body as never), 10_000);
        return { text: '' };
      };
      await w.ask('POST', `/v1/leases/${a}/wake`, {});
      await w.until('the wake failed', () => w.lease(a).sleep?.phase === 'asleep' && w.lease(a).sleep?.failures === 1);
      // So that no other wake comes to remove it.
      assert.equal((await w.ask('POST', `/v1/leases/${a}/sleep`, { wakeAt: Date.now() + 20 * 3_600_000, allowShort: true })).status, 200);
      await w.until('it is made all the same', () => w.town.names().includes(box(a)));
      await w.until('it goes', () => !w.town.names().includes(box(a)), 70_000);
      assert.equal(w.lease(a).sleep?.phase, 'asleep');
    }),
    t.test('a home waits for its disk until its paid time is over: then its lease ends, and its record is kept', async (t) => {
      const w = await World.make(t, { ...LONG, CHARTER_INTERVAL_SECONDS: '20' });
      await w.start('ours');
      const a = await paidHome(w, 0);
      await w.kill();
      w.town.reboot();
      const disk = join(w.homesDir, w.lease(a).homeId!, 'disk.img');
      renameSync(disk, `${disk}.away`);
      const { paidThrough } = w.lease(a);
      await w.start('ours');
      await w.until('it is over', () => w.lease(a).state === 'closed', 45_000);
      assert.ok(Date.now() >= paidThrough! + 10_000);
      assert.deepEqual([w.lease(a).closedReason, w.lease(a).paidIntervals, w.homes().map((h) => h.paidOnce)], ['missed_tick', 1, [true]]);
      assert.equal((await w.tick(a, 1)).status, 409);
      assert.equal(w.charged(), 1);
    }),
    t.test('registering is tried again after 60 seconds, and when the free places change', async (t) => {
      const w = await World.make(t, LONG);
      w.door.status = 503;
      await w.start('ours');
      await w.until('it registered', () => w.door.registered.length === 1);
      await sleep(50_000);
      assert.equal(w.door.registered.length, 1);
      w.door.status = 202;
      await w.until('it tried again', () => w.door.registered.length === 2, 15_000);
      const [first, second] = w.door.registered as [{ at: number; url: unknown }, { at: number }];
      assert.ok(second.at - first.at >= 59_000 && second.at - first.at < 64_000, `${second.at - first.at} ms`);
      assert.equal(first.url, ORIGIN);
      assert.match(w.errors, /register with https:\/\/door\.example answered 503; trying again in 60 s/);
      const free = (await w.ask('GET', '/v1/offer')).json.home.free as number;
      await paidHome(w, 0);
      assert.equal((await w.ask('GET', '/v1/offer')).json.home.free, free - 1);
      await w.until('it registers again', () => w.door.registered.length === 3, 65_000);
      await sleep(5_000);
      assert.equal(w.door.registered.length, 3);
    }),
    t.test('a door that takes no more registrations for now is left alone for 10 minutes', async (t) => {
      const w = await World.make(t, LONG);
      w.door.status = 429;
      await w.start('ours');
      await w.until('it registered', () => w.door.registered.length === 1);
      await sleep(70_000);
      assert.equal(w.door.registered.length, 1);
      assert.match(w.errors, /register with https:\/\/door\.example answered 429; trying again in 600 s/);
    }),
  ]);
});
