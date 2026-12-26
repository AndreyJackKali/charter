// The rules of leases and homes in Rattle (rattle/host/src/{lease,sleep,slots,kept}.rt), against src/lease.ts, src/sleep.ts and src/host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { coreRunsHere, seeded } from '../door/test-core.js';
import { allocatePort, HomeStore, isSweepDue, retentionMsOf, type HomeRecord } from '../host/homes.js';
import { closeAndStop, homesFree } from '../host/loop.js';
import { paidVerdict } from '../host/paid-rule.js';
import type { Runner } from '../host/runner.js';
import { openHandler } from '../host/server.js';
import { LeaseStore } from '../host/store.js';
import * as lease from '../lease.js';
import * as sleep from '../sleep.js';
import type { Lease, Offer } from '../types.js';
import { askHost } from './ask.js';
import { HOME_IDS, HOUR, KEYS, MINUTE, NOW, pick, randomHome, randomJob, randomLease, randomSleep, time, type Random } from './leases.js';

const skip = coreRunsHere();
const TOP = Number.MAX_SAFE_INTEGER;

type Step = [rule: string, ...args: unknown[]];
/** What a rule says, or null for one that only changes the lease, and the lease after it, or null if Rattle can't write it. */
type Done = [said: unknown, after: Lease | null];

const json = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

/** A schedule as `charter-host ask` has it. */
const triple = (s: sleep.SleepRequest | null | undefined): Array<number | null> | null => (s ? [s.wakeAt ?? null, s.everyMinutes ?? null, s.awakeMinutes ?? null] : null);
const schedule = (t: Array<number | null>): sleep.SleepRequest => ({
  ...(t[0] != null ? { wakeAt: t[0] } : {}), ...(t[1] != null ? { everyMinutes: t[1], awakeMinutes: t[2]! } : {}),
});

function tick(l: Lease, index: number, now: number, intervalMs: number): [string, Lease] {
  let r: ReturnType<typeof lease.onTick>;
  try {
    r = lease.onTick(l, index, now, intervalMs);
  } catch (e) {
    return [(e as lease.LeaseError).code, l];
  }
  if (r.duplicate) return ['counted', l];
  // The host in TypeScript asks kind 10 (src/host/paid-rule.ts). What it can't ask, or Rattle can't write, gets no yes.
  const from = l.paidThrough ?? now;
  const yes = Number.isSafeInteger(r.lease.paidThrough) && 'until' in paidVerdict(BigInt(from), BigInt(intervalMs), BigInt(sleep.hoursPerPaidHour(l)));
  return yes ? ['added', r.lease] : ['no_time', l];
}

/** Each rule in TypeScript, by the name that both have. */
const THEIRS: Record<string, (l: Lease, ...args: never[]) => [unknown, Lease]> = {
  onBooted: (l, now: number) => [null, lease.onBooted(l, now)],
  onBootFailed: (l) => [null, lease.onBootFailed(l)],
  onTick: tick,
  onJobExit: (l, parts: number) => [null, lease.onJobExit(l, parts)],
  onHomeRestarted: (l) => [null, lease.onHomeRestarted(l)],
  due: (l, now: number) => [lease.due(l, now), l],
  isLive: (l) => [lease.isLive(l), l],
  isHome: (l) => [lease.isHome(l), l],
  webOff: (l) => [lease.webOff(l), l],
  webStatic: (l) => [lease.webStatic(l), l],
  leaseTickPrice: (l, current: string) => [lease.leaseTickPrice(l, BigInt(current)).toString(), l],
  asleep: (l) => [sleep.asleep(l), l],
  hoursPerPaidHour: (l) => [sleep.hoursPerPaidHour(l), l],
  windowEnded: (l, now: number) => { const next = sleep.windowEnded(l, now); return [next !== l, next]; },
  fallAsleep: (l, now: number, s: Array<number | null> | null) => [null, s ? sleep.fallAsleep(l, now, schedule(s)) : sleep.fallAsleep(l, now)],
  reschedule: (l, s: Array<number | null>) => [null, l.sleep ? sleep.reschedule(l, schedule(s)) : l],
  awakeMsLeft: (l, now: number) => [sleep.awakeMsLeft(l, now), l],
  wokeUp: (l, now: number) => [null, sleep.wokeUp(l, now)],
  withoutInterval: (l, intervalMs: number) => {
    const next = sleep.withoutInterval(l, intervalMs);
    // Below nothing: TypeScript goes on with a negative number. The host calls this only after a tick was counted.
    return next.paidIntervals < 0 || next.paidThrough === undefined || next.paidThrough < 0 ? [false, l] : [true, next];
  },
  ticksNeeded: (l, now: number, intervalMs: number) => [sleep.ticksNeeded(l, now, intervalMs), l],
  boxLeft: (l) => [sleep.boxLeft(l), l],
  holdsBox: (l) => [sleep.holdsBox(l), l],
  wakeDue: (l, now: number) => [sleep.wakeDue(l, now), l],
  nextWake: (l, s: Array<number | null>, now: number) => [sleep.nextWake(schedule(s), now) ?? null, l],
  parseSleep: (l, body: unknown) => [triple(sleep.parseSleep(body)), l],
};
const RULES = Object.keys(THEIRS);

function theirs(l: Lease, step: Step): Done {
  const [name, ...args] = step;
  const [said, after] = THEIRS[name]!(l, ...(args as never[]));
  const numbers = [after.paidThrough, after.sleep?.wakeAt, after.sleep?.sleepAt];
  return [said, numbers.every((n) => n === undefined || Number.isSafeInteger(n)) ? after : null];
}

/** A schedule that a request may bring. */
function randomSchedule(random: Random): Array<number | null> {
  const s = randomSleep(random);
  return [time(random), s.everyMinutes ?? null, s.awakeMinutes ?? null];
}

/** The times at which something about this lease changes, by name. */
function bounds(l: Lease): Array<[string, number]> {
  const s = l.sleep;
  const out: Array<[string, number | undefined]> = [
    ['first tick', l.bootedAt === undefined ? undefined : l.bootedAt + lease.FIRST_TICK_GRACE_MS],
    ['grace', l.paidThrough === undefined ? undefined : l.paidThrough + lease.GRACE_MS],
    ['paid', l.paidThrough],
    ['window', s?.sleepAt],
    ['wake', s?.wakeAt],
    ['retry', s?.retryAt],
    ['repeat', s?.wakeAt !== undefined && s.everyMinutes !== undefined ? s.wakeAt + 3 * s.everyMinutes * MINUTE : undefined],
  ];
  return out.filter((b): b is [string, number] => b[1] !== undefined);
}

const BODIES: Array<(random: Random) => unknown> = [
  () => ({}),
  (r) => ({ wakeAt: pick(r, [0, 1, -1, NOW, TOP, NOW + 0.5, '1', null, true]) }),
  (r) => ({ wakeAt: NOW, everyMinutes: pick(r, [59, 60, 61, 44_640, 44_641, 60.5, null]), awakeMinutes: pick(r, [4, 5, 58, 59, 60, 61, 44_639, 44_640, 5.5]) }),
  (r) => ({ awakeMinutes: 5 + r(55), everyMinutes: 60 + r(9), wakeAt: time(r) }),
  (r) => pick(r, [[], null, 'x', 7, { wakeAT: NOW }, { everyMinutes: 60 }, { awakeMinutes: 5 }, { everyMinutes: 60, awakeMinutes: 5 }, { wakeAt: NOW, everyMinutes: 60 }, { wakeAt: NOW, awakeMinutes: 5 }, { wakeAt: NOW, more: 1 }]),
];

function randomStep(random: Random, l: Lease, name: string, now: number): Step {
  const interval = random(4) ? HOUR : pick(random, [1000, 2000, 30_000, 86_400_000]);
  switch (name) {
    case 'onTick': return [name, pick(random, [l.paidIntervals, l.paidIntervals, l.paidIntervals, l.paidIntervals + 1, Math.max(0, l.paidIntervals - 1), 0, random(50)]), now, random(40) ? interval : pick(random, [0, TOP, TOP - NOW])];
    case 'onJobExit': return [name, random(9)];
    case 'leaseTickPrice': return [name, pick(random, ['0', '1', '10', '11', '12', '6999', '7000', '7001', '11000', '999999999999998', '1000000000000000', '18446744073709551615'])];
    case 'fallAsleep': return [name, now, random(2) ? null : randomSchedule(random)];
    case 'reschedule': return [name, random(3) ? randomSchedule(random) : [now, null, null]];
    case 'withoutInterval': return [name, interval];
    case 'ticksNeeded': return [name, now, interval];
    case 'nextWake': return [name, l.sleep ? triple(l.sleep) : randomSchedule(random), now];
    case 'parseSleep': return [name, pick(random, BODIES)(random)];
    case 'onBooted': case 'due': case 'windowEnded': case 'awakeMsLeft': case 'wokeUp': case 'wakeDue': return [name, now];
    default: return [name];
  }
}

const askRules = async (cases: Array<{ l: Lease; steps: Step[] }>): Promise<Done[][]> =>
  (await askHost(cases.map(({ l, steps }) => ({ op: 'R', bytes: Buffer.from(JSON.stringify([l, steps])) })))).map((a) => {
    assert.ok(a.ok, a.bytes.toString());
    return JSON.parse(a.bytes.toString()) as Done[];
  });

/** How often each thing happened. */
class Tally {
  private readonly seen = new Map<string, number>();
  add(what: string): void { this.seen.set(what, (this.seen.get(what) ?? 0) + 1); }
  /** Fails unless each of these happened at least so often. */
  least(times: number, ...what: string[]): void {
    for (const it of what) assert.ok((this.seen.get(it) ?? 0) >= times, `${it}: ${this.seen.get(it) ?? 0} times, not ${times}`);
  }
}

/** A number, or a text that is none of a few words, counts as `some`. */
const kind = (said: unknown): string => (said === 0 ? '0' : typeof said === 'number' ? 'some' : Array.isArray(said) ? 'some' : String(said));

test('300,000 random leases through each rule match TypeScript, with times at each bound and one either side: 220,000 on the rules of one lease', { skip }, async () => {
  const random = seeded(6);
  const tally = new Tally();
  for (let round = 0; round < 22; round++) {
    const cases = Array.from({ length: 10_000 }, (_, i) => {
      const name = RULES[i % RULES.length]!;
      const l = randomLease(random);
      // Where a sum passes 2^53 - 1.
      if (random(30) === 0 && l.paidThrough !== undefined && ['onTick', 'withoutInterval', 'fallAsleep'].includes(name)) l.paidThrough = TOP - random(3);
      if (name === 'boxLeft' && random(4) === 0) { l.state = 'closed'; l.closedReason = 'missed_tick'; l.sleep = { ...randomSleep(random), phase: 'waking' }; }
      if (name === 'windowEnded' && random(2)) l.sleep = { ...randomSleep(random), phase: 'awake', sleepAt: time(random) };
      const at = random(4) && bounds(l).length > 0 ? pick(random, bounds(l)) : undefined;
      const off = random(3) - 1;
      const step = randomStep(random, l, name, Math.min(TOP, at ? at[1] + off : time(random)));
      return { l, name, steps: [step], where: at && step.includes(at[1] + off) ? `${at[0]} ${off}` : 'elsewhere' };
    });
    const got = await askRules(cases);
    cases.forEach(({ l, name, steps, where }, i) => {
      const [said, after] = json(theirs(l, steps[0]!)) as Done;
      const [ours] = got[i]!;
      if (!isDeepStrictEqual(ours, [said, after])) assert.deepEqual(ours, [said, after], `${JSON.stringify(steps)} on ${JSON.stringify(l)}`);
      const changed = after === null ? 'over' : isDeepStrictEqual(after, json(l)) ? 'same' : 'changed';
      tally.add(`${name} ${said === null ? changed : kind(said)}`);
      tally.add(`${name} at ${where}`);
    });
  }
  tally.least(100,
    ...['added', 'counted', 'not_running', 'out_of_order'].map((said) => `onTick ${said}`),
    ...['isLive', 'isHome', 'webOff', 'webStatic', 'asleep', 'boxLeft', 'holdsBox', 'wakeDue', 'windowEnded'].flatMap((name) => [`${name} true`, `${name} false`]),
    ...['onBooted', 'onBootFailed', 'onJobExit', 'reschedule'].flatMap((name) => [`${name} changed`, `${name} same`]),
    ...['onHomeRestarted', 'fallAsleep', 'wokeUp'].map((name) => `${name} changed`),
    ...['awakeMsLeft', 'ticksNeeded'].flatMap((name) => [`${name} 0`, `${name} some`]),
    'due missed_tick', 'due same', 'withoutInterval true', 'withoutInterval false', 'nextWake some', 'nextWake same', 'parseSleep some', 'parseSleep same',
    'leaseTickPrice 7000', 'leaseTickPrice 11', 'leaseTickPrice 18446744073709551615');
  tally.least(20, 'onTick no_time', 'fallAsleep over');
  const sides = (name: string, ...where: string[]) => where.flatMap((it) => [-1, 0, 1].map((off) => `${name} at ${it} ${off}`));
  tally.least(50, ...sides('due', 'first tick', 'grace'), ...sides('windowEnded', 'window', 'paid'), ...sides('wakeDue', 'wake', 'retry'),
    ...sides('nextWake', 'wake', 'repeat'), ...sides('fallAsleep', 'wake', 'repeat', 'paid'), ...sides('ticksNeeded', 'wake', 'paid'), ...sides('awakeMsLeft', 'paid'), ...sides('wokeUp', 'paid'));
});

/** What openHandler makes of a job when these leases are there: why it closed the new one, or null. */
async function opened(leases: Lease[], like: Lease, now: number, maxLeases: number, maxHomes: number): Promise<string | null> {
  const store = new LeaseStore();
  leases.forEach((l) => store.put(l));
  const runner = { ensureHome: () => Promise.resolve(), create: () => Promise.resolve() } as unknown as Runner;
  let answer: { closedReason?: string } | undefined;
  const res = { json: (v: object) => { answer = v; }, status: (n: number) => assert.fail(`status ${n}`) };
  await openHandler({ store, runner, offer: { id: 'offer-1', tickPrice: 7000n } as Offer, now: () => now, maxLeases, maxHomes })({ body: { job: like.job } } as never, res as never, undefined as never);
  return answer!.closedReason ?? null;
}

/** The homes after closeAndStop closed one of these leases, whose other work is not looked at. */
async function closed(leases: Lease[], homes: HomeRecord[], l: Lease, intervalMs: number, now: number): Promise<HomeRecord[]> {
  const store = new LeaseStore();
  leases.forEach((it) => store.put(it));
  const records = new HomeStore();
  homes.forEach((it) => records.put(it));
  const nothing = () => Promise.resolve();
  await closeAndStop({ store, runner: { stop: nothing, retireHome: nothing, removeHome: nothing } as unknown as Runner, now: () => now, homes: records, intervalMs }, l, 'missed_tick', now);
  return records.all();
}

test('300,000 random leases through each rule match TypeScript: 80,000 on the rules of many leases, of homes and of new leases', { skip }, async () => {
  const random = seeded(66);
  const tally = new Tally();
  const KINDS = ['refusal', 'homesFree', 'close', 'allocatePort', 'retentionMsOf', 'isSweepDue', 'newLease'];
  for (let round = 0; round < 8; round++) {
    const cases = await Promise.all(Array.from({ length: 10_000 }, async (_, i): Promise<{ name: string; args: unknown[]; want: unknown }> => {
      const name = KINDS[i % KINDS.length]!;
      const leases = Array.from({ length: random(7) }, () => randomLease(random));
      const wakes = leases.flatMap((l) => (l.sleep?.wakeAt ? [l.sleep.wakeAt, l.sleep.retryAt ?? l.sleep.wakeAt] : []));
      const now = random(2) && wakes.length ? pick(random, wakes) + random(3) - 1 : time(random);
      const [max, maxHomes] = [1 + random(6), 1 + random(5)];
      switch (name) {
        case 'refusal': {
          const l = { ...randomLease(random), job: randomJob(random) };
          l.job = { image: l.job.image, args: l.job.args };
          const keys = l.job.args.SSH_KEYS;
          if (keys) l.homeId = HOME_IDS[KEYS.findIndex((k) => k.join('\n') === keys)]!;
          else delete l.homeId;
          return { name, args: [leases, l, now, max, maxHomes], want: await opened(leases, l, now, max, maxHomes) };
        }
        case 'homesFree': {
          const store = new LeaseStore();
          leases.forEach((l) => store.put(l));
          const fit = random(2) ? random(6) : null;
          return { name, args: [leases, maxHomes, max, fit, now], want: homesFree(store, maxHomes, max, fit ?? undefined, now) };
        }
        case 'close': {
          // A lease of the last two may be of the same home, and live.
          const l = { ...randomLease(random), job: { image: 'charter-home', args: {} }, homeId: pick(random, HOME_IDS), paidIntervals: 1 + random(30) };
          const homes = HOME_IDS.filter(() => random(4)).map((id) => randomHome(random, id));
          const known = homes.find((it) => it.homeId === l.homeId);
          if (known && random(4) === 0) known.lastClosedAt = now;
          const intervalMs = pick(random, [HOUR, 1000]);
          const want = await closed([...leases, l], homes, l, intervalMs, now);
          // A listed difference: a paid time that is there is never made less.
          for (const it of want) if (it.paidMs !== undefined) it.paidMs = Math.max(it.paidMs, homes.find((was) => was.homeId === it.homeId)?.paidMs ?? 0);
          return { name, args: [homes, [...leases, l], l.homeId, intervalMs, now, l.id], want };
        }
        case 'allocatePort': {
          const count = random(3) ? random(9) : 98 + random(4);
          const homes = Array.from({ length: count }, (_, n) => ({ ...randomHome(random), ...(count > 9 || random(3) ? { port: 22_000 + n } : {}) }));
          let want: number | null;
          try { want = allocatePort(homes.map((it) => it.port)); } catch { want = null; }
          return { name, args: [homes], want };
        }
        case 'retentionMsOf': { const home = randomHome(random); return { name, args: [home], want: retentionMsOf(home) }; }
        case 'isSweepDue': {
          const home = randomHome(random);
          const isHeld = random(5) === 0;
          const end = (home.lastClosedAt ?? NOW) + pick(random, [24 * HOUR, 7 * 24 * HOUR, retentionMsOf(home)]) + random(3) - 1;
          return { name, args: [home, isHeld, end], want: isSweepDue(home, new Set(isHeld ? [home.homeId] : []), end) };
        }
        default: {
          const like = randomLease(random);
          const homeId = random(3) ? pick(random, HOME_IDS) : null;
          let want: Lease | null;
          try { want = lease.newLease(like.id, { id: 'offer-1', tickPrice: 7000n } as Offer, like.job, now, homeId ?? undefined); } catch { want = null; }
          return { name, args: [like.id, 'offer-1', '7000', like, now, homeId], want };
        }
      }
    }));
    // A close is two rules: whether another lease has the home, and then the mark.
    const got = await askHost(cases.flatMap(({ name, args }) => {
      const ask = (...it: unknown[]) => ({ op: 'S', bytes: Buffer.from(JSON.stringify(it)) });
      return name === 'close' ? [ask('isHomeHeld', args[1], args[2], args[5]), ask('markPaidClosed', ...args.slice(0, 5))] : [ask(name, ...args)];
    }));
    let at = 0;
    const next = (): unknown => {
      const a = got[at++]!;
      assert.ok(a.ok, a.bytes.toString());
      return JSON.parse(a.bytes.toString()) as unknown;
    };
    for (const { name, args, want } of cases) {
      let ours = next();
      if (name === 'close') {
        const isHeld = ours as boolean;
        const [isKnown, homes] = next() as [boolean, HomeRecord[]];
        assert.equal(isKnown, (args[0] as HomeRecord[]).some((it) => it.homeId === args[2]));
        tally.add(`close held ${isHeld}`);
        tally.add(`close known ${isKnown}`);
        ours = isHeld ? args[0] : homes;
      }
      const theirs = json(want);
      if (!isDeepStrictEqual(ours, theirs)) assert.deepEqual(ours, theirs, `${name} ${JSON.stringify(args)}`);
      if (name === 'refusal') tally.add(`refusal ${want} ${'SSH_KEYS' in (args[1] as Lease).job.args ? 'home' : 'job'}`);
      else tally.add(`${name} ${name === 'newLease' ? (want === null ? 'null' : lease.isHome(want as Lease) ? 'home' : 'job') : want}`);
    }
  }
  tally.least(200, 'refusal null home', 'refusal null job', 'refusal busy home', 'refusal busy job', 'refusal home_in_use home', 'homesFree 0', 'homesFree 1', 'homesFree 3',
    'close held true', 'close held false', 'close known true', 'close known false', 'allocatePort 22000', 'allocatePort 22005', 'allocatePort 22099', 'allocatePort null',
    'retentionMsOf 86400000', 'retentionMsOf 604800000', 'isSweepDue true', 'isSweepDue false', 'newLease null', 'newLease home', 'newLease job');
});

test('a listed difference: the paid time of a home never gets less, as when an operator took its old leases out of leases.json', { skip }, async () => {
  const home: HomeRecord = { homeId: HOME_IDS[0]!, port: 22_000, createdAt: NOW, paidOnce: true, lastClosedAt: NOW, shortHold: true, paidMs: 30 * HOUR };
  const l = { ...randomLease(seeded(7)), state: 'closed' as const, homeId: home.homeId, paidIntervals: 1, job: { image: 'charter-home', args: {} } };
  const mark = async (homes: HomeRecord[], leases: Lease[]): Promise<HomeRecord> => {
    const [a] = await askHost([{ op: 'S', bytes: Buffer.from(JSON.stringify(['markPaidClosed', homes, leases, home.homeId, HOUR, NOW + HOUR])) }]);
    assert.ok(a!.ok, a!.bytes.toString());
    return (JSON.parse(a!.bytes.toString()) as [boolean, HomeRecord[]])[1][0]!;
  };
  const after = await mark([home], [l]);
  assert.deepEqual([after.paidMs, after.lastClosedAt, retentionMsOf(after)], [30 * HOUR, NOW + HOUR, 7 * 24 * HOUR]);
  assert.equal((await mark([{ ...home, paidMs: 0 }], [l])).paidMs, HOUR);
  // The other host counts the leases that are left, and keeps the disk for a day.
  const [theirs] = await closed([l], [home], l, HOUR, NOW + HOUR);
  assert.deepEqual([theirs!.paidMs, retentionMsOf(theirs!)], [HOUR, 24 * HOUR]);
});

test('2,000 random chains of 50 steps match', { skip }, async () => {
  const random = seeded(50);
  const tally = new Tally();
  // The rules that change a lease, those of a home's life more often.
  const CHANGE = [...Array<string>(8).fill('onTick'), 'withoutInterval', 'windowEnded', 'windowEnded', 'fallAsleep', 'reschedule', 'wokeUp', 'wokeUp', 'onHomeRestarted', 'awakeMsLeft', 'ticksNeeded', 'due', 'wakeDue'];
  const chains = Array.from({ length: 2000 }, () => {
    const start = lease.onBooted(lease.newLease('a'.repeat(32), { id: 'offer-1', tickPrice: 7000n } as Offer, randomJob(random, random(8) > 0), NOW, HOME_IDS[0]), NOW + 5000);
    const steps: Step[] = [];
    const want: Done[] = [];
    let [l, now] = [start, NOW + 6000];
    while (steps.length < 50) {
      now += pick(random, [0, 1, MINUTE, MINUTE, HOUR, 5 * HOUR]);
      const ahead = bounds(l).filter(([, at]) => at > now);
      if (random(3) === 0 && ahead.length) now = pick(random, ahead)[1];
      let name = steps.length === 0 ? 'onTick' : random(200) ? pick(random, CHANGE) : 'onJobExit';
      if (l.sleep?.phase === 'awake' && l.sleep.sleepAt !== undefined && random(3) === 0) {
        now = Math.max(now, l.sleep.sleepAt - random(2));
        name = 'windowEnded';
      }
      now = Math.min(now, TOP);
      const step = randomStep(random, l, name, now);
      // Only an awake home is told to sleep, and only one asleep wakes or gets another schedule, as in src/host.
      if (['fallAsleep', 'reschedule', 'wokeUp'].includes(step[0]) && sleep.asleep(l) === (step[0] === 'fallAsleep')) continue;
      const done = theirs(l, step);
      steps.push(step);
      want.push(done);
      if (done[1] === null) break;
      l = done[1];
      tally.add(`${step[0]} ${done[0]}`);
      if (sleep.asleep(l)) tally.add('asleep');
    }
    return { l: start, steps, want };
  });
  const got = await askRules(chains);
  chains.forEach(({ l, steps, want }, i) => assert.deepEqual(got[i], json(want), JSON.stringify([l, steps])));
  assert.ok(chains.filter((c) => c.steps.length === 50).length > 1900);
  tally.least(200, 'windowEnded true', 'onJobExit null');
  tally.least(1000, 'onTick added', 'onTick counted', 'withoutInterval true', 'fallAsleep null', 'wokeUp null', 'reschedule null', 'asleep');
});

test('a tick that is taken back leaves the count and the time from before it, and after the first one the time that it started from', { skip }, async () => {
  const random = seeded(7);
  const leases = Array.from({ length: 5000 }, () => ({ ...randomLease(random), state: 'running' as const }));
  const got = await askRules(leases.map((l) => ({ l, steps: [['onTick', l.paidIntervals, NOW, HOUR], ['withoutInterval', HOUR]] })));
  leases.forEach((l, i) => assert.deepEqual(got[i]![1], [true, json({ ...l, paidThrough: l.paidThrough ?? NOW })]));
});

test('mayOpen at each count around its limits', { skip }, async () => {
  const cases = [0, 1, 2, 3].flatMap((live) => [0, 1, 2, 3].flatMap((max) => [0, 1, 2, 3].flatMap((homes) => [0, 1, 2, 3].flatMap((maxHomes) => [true, false].map((isHome) => [live, max, homes, maxHomes, isHome] as const)))));
  const got = await askHost(cases.map((it) => ({ op: 'S', bytes: Buffer.from(JSON.stringify(['mayOpen', ...it])) })));
  cases.forEach(([live, max, homes, maxHomes, isHome], i) => assert.equal(got[i]!.bytes.toString(), String(live < max && (!isHome || homes < maxHomes))));
});

test('where a rule differs from TypeScript: what JavaScript would round, and a number that is written in another way', { skip }, async () => {
  const l: Lease = { ...randomLease(seeded(1)), state: 'running', paidIntervals: 3, paidThrough: NOW };
  delete l.sleep;
  const one = async (from: Lease, ...step: Step): Promise<Done> => (await askRules([{ l: from, steps: [step] }]))[0]![0]!;
  // Paid time over 2^53 - 1: TypeScript goes on with a rounded number.
  assert.deepEqual(await one({ ...l, paidThrough: TOP }, 'onTick', 3, NOW, HOUR), ['no_time', json({ ...l, paidThrough: TOP })]);
  assert.ok(lease.onTick({ ...l, paidThrough: TOP }, 3, NOW, HOUR).lease.paidThrough! > TOP);
  assert.deepEqual(await one({ ...l, paidIntervals: TOP }, 'onTick', TOP, NOW, HOUR), ['no_time', json({ ...l, paidIntervals: TOP })]);
  assert.deepEqual(await one({ ...l, paidThrough: TOP }, 'fallAsleep', NOW, null), [null, null]);
  // Nothing to take back: TypeScript goes below 0, or leaves a count with no time.
  assert.deepEqual(await one({ ...l, paidIntervals: 0 }, 'withoutInterval', HOUR), [false, json({ ...l, paidIntervals: 0 })]);
  assert.equal(sleep.withoutInterval({ ...l, paidIntervals: 0 }, HOUR).paidIntervals, -1);
  assert.deepEqual(await one({ ...l, paidThrough: 1 }, 'withoutInterval', HOUR), [false, json({ ...l, paidThrough: 1 })]);
  const { paidThrough: _none, ...untimed } = l;
  assert.deepEqual(await one(untimed, 'withoutInterval', HOUR), [false, json(untimed)]);
  assert.equal(sleep.withoutInterval(untimed, HOUR).paidIntervals, 2);
  // 1e3 is 1000 in JavaScript.
  for (const text of ['{"wakeAt":1e3}', '{"wakeAt":1000.0}']) {
    const [a] = await askHost([{ op: 'R', bytes: Buffer.from(`[${JSON.stringify(l)},[["parseSleep",${text}]]]`) }]);
    assert.equal((JSON.parse(a!.bytes.toString()) as Done[])[0]![0], null);
    assert.deepEqual(sleep.parseSleep(JSON.parse(text)), { wakeAt: 1000 });
  }
});
