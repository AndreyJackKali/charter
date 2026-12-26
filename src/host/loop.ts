import { due, isHome, isLive, onBootFailed, onHomeRestarted, onJobExit, webOff, webStatic } from '../lease.js';
import { asleep, awakeMsLeft, boxLeft, holdsBox, wakeDue, windowEnded, wokeUp } from '../sleep.js';
import type { Lease, SleepState } from '../types.js';
import { isSweepDue, sweepDue, type HomeStore } from './homes.js';
import { RunnerError, type Runner } from './runner.js';
import type { LeaseStore } from './store.js';

/** Size of one output slice a status call returns. Here, not in server.ts, so this file imports nothing from it. */
export const OUTPUT_PART_BYTES = 48 * 1024;

export function outputPartCount(bytes: number): number {
  return Math.ceil(bytes / OUTPUT_PART_BYTES);
}

/** A home whose onion publish failed is tried again, and logged, at most this often. */
export const HOME_PUBLISH_RETRY_MS = 60_000;

/** A lease may stay `booting` this long before it is closed `boot_failed`. */
export const BOOT_TIMEOUT_MS = 120_000;
/** The offer `GET /v1/offer` answers stays valid this long after the answer. */
export const OFFER_LIFETIME_MS = 45 * 60_000;
/** How often closed homes are checked against the retention rules. */
export const HOME_SWEEP_MS = 3_600_000;
/** How long reconcile waits for dockerd at boot, asking every DOCKER_POLL_MS. */
export const DOCKER_WAIT_MS = 120_000;
export const DOCKER_POLL_MS = 2_000;

/** After docker would not say that a sleeping home's box is gone, it is asked again this much later. */
export const SLEEP_STOP_RETRY_MS = 5_000;
/** A failed wake is tried again after this long, times the failures in a row, up to ten times it. */
export const WAKE_RETRY_MS = 60_000;

export interface LoopDeps {
  store: LeaseStore;
  runner: Runner;
  now: () => number;
  /** Lease ids whose `runner.exited` is already being awaited. Created on first use. */
  watched?: Set<string>;
  /** Required once any home lease exists. */
  homes?: HomeStore;
  /** The length of one paid interval, for a home's total paid time. Default: an hour. */
  intervalMs?: number;
  /** Home ids whose onion conf this process has written. Created on first use. */
  published?: Set<string>;
  /** When a failed onion publish was last tried, per home. Created on first use. */
  publishTriedAt?: Map<string, number>;
  /**
   * The host publishes `access.onion` beside a public `access.ssh` (CHARTER_HOME_PUBLIC_HOST with CHARTER_HOME_ONION=1).
   * The public address is known at once, before anon writes the hostname, so a stored access without `onion` is read again.
   */
  onionBeside?: boolean;
  /** The host's slots, as the open handler counts them: a sleeping home wakes only into a free one. Default: no limit. */
  maxHomes?: number;
  maxLeases?: number;
  /** Wakes under way in this process, by lease id. Created on first use. */
  waking?: Map<string, Promise<void>>;
  log?: (msg: string) => void;
  /** Injectable for tests. Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Home slots a new renter can have: no more than the lease slots left (`maxLeases`), which jobs take too, and no
 * more than the new disks that fit (`disksFit`); never below 0. A sleeping home holds none, until it is due to wake.
 */
export function homesFree(store: LeaseStore, maxHomes: number, maxLeases: number, disksFit = Infinity, now = Date.now()): number {
  const held = store.all().filter((l) => isLive(l) && (holdsBox(l) || wakeDue(l, now)));
  return Math.max(0, Math.min(disksFit, maxHomes - held.filter(isHome).length, maxLeases - held.length));
}

function liveHomeIds(deps: LoopDeps): Set<string> {
  const ids = new Set<string>();
  for (const l of deps.store.all()) if (isLive(l) && l.homeId) ids.add(l.homeId);
  return ids;
}

function heldByOther(deps: LoopDeps, leaseId: string, homeId: string): boolean {
  return deps.store.all().some((l) => l.id !== leaseId && isLive(l) && l.homeId === homeId);
}

/**
 * Marks a paid home retained before its lease becomes non-live (or before retiring its onion), so
 * a concurrent homeSweep — or a sweep after a crash mid-stop — never sees a closed paid home with
 * `paidOnce: false` and deletes its disk instead of keeping it for its hold.
 * The paid time is summed from the leases, which are never pruned, so marking one close twice counts it once.
 */
function markPaidClosed(deps: LoopDeps, homeId: string, now: number): boolean {
  const rec = deps.homes?.get(homeId);
  if (!rec) return false;
  if (!rec.paidOnce || rec.lastClosedAt !== now) {
    const intervals = deps.store.all().reduce((n, l) => (l.homeId === homeId ? n + l.paidIntervals : n), 0);
    const paidMs = intervals * (deps.intervalMs ?? 3_600_000);
    deps.homes!.put({ ...rec, paidOnce: true, lastClosedAt: now, paidMs });
  }
  return true;
}

/** Anon or docker trouble with one home is logged, never thrown: it must not stall the loop. */
async function tryHome(deps: LoopDeps, what: string, f: () => Promise<void>): Promise<boolean> {
  try {
    await f();
    return true;
  } catch (e) {
    deps.log?.(`home ${what} failed: ${String(e)}`);
    return false;
  }
}

/**
 * After a home lease closed and its container stopped: remove a home that never paid, or drop a
 * paid one's onion and keep its disk for the retention time. The server may open a new lease on the
 * same home as soon as the old one is written closed, so liveness is read again after every await.
 */
async function releaseHome(deps: LoopDeps, l: Lease, now: number): Promise<void> {
  const homeId = l.homeId;
  if (!homeId) return;
  const heldElsewhere = () => liveHomeIds(deps).has(homeId);
  if (heldElsewhere()) return;
  deps.published?.delete(homeId);
  const rec = deps.homes?.get(homeId);
  if (l.paidIntervals === 0) {
    // A returning home that paid on an earlier lease keeps its disk; only a never-paid one goes.
    if (rec?.paidOnce) return;
    // removeHome retires the onion itself; no await sits between the check above and this call.
    const ok = await tryHome(deps, `remove ${homeId}`, () => deps.runner.removeHome(homeId));
    if (!ok) return;
    if (heldElsewhere()) {
      deps.log?.(`home ${homeId}: re-opened while it was being removed; record kept`);
      return;
    }
    deps.homes?.delete(homeId);
    return;
  }
  if (!markPaidClosed(deps, homeId, now)) {
    deps.log?.(`home ${homeId}: no record to mark closed`);
  }
  await tryHome(deps, `retire ${homeId}`, () => deps.runner.retireHome(homeId));
}

/**
 * Close, stop, and for a home release it. Exported for the tick handler, so a home whose container
 * cannot start on tick 0 is released the same way; that tick never settles, so it closes unpaid.
 */
export async function closeAndStop(deps: LoopDeps, l: Lease, reason: NonNullable<Lease['closedReason']>, now: number): Promise<void> {
  if (isHome(l) && l.homeId && l.paidIntervals > 0 && !heldByOther(deps, l.id, l.homeId)) {
    markPaidClosed(deps, l.homeId, now);
  }
  const closed = close(deps, l, reason);
  await stop(deps, l.id);
  if (isHome(closed)) await releaseHome(deps, closed, now);
}

/**
 * A running home: write its onion conf once per process, and fill in its address once the host has one. With
 * `onionBeside`, an access stored before anon wrote the hostname is read again each pass until it carries `onion`
 * (homeAccess only reads the hostname file; nothing is sent to anon).
 */
async function tendHome(deps: LoopDeps, l: Lease): Promise<void> {
  const homeId = l.homeId;
  if (!homeId) return;
  const published = (deps.published ??= new Set());
  const triedAt = (deps.publishTriedAt ??= new Map());
  const last = triedAt.get(homeId);
  // Once a minute, not every second: a broken anon would otherwise fill the log.
  if (!published.has(homeId) && deps.homes?.get(homeId) && (last === undefined || deps.now() - last >= HOME_PUBLISH_RETRY_MS)) {
    triedAt.set(homeId, deps.now());
    if (await tryHome(deps, `publish ${homeId}`, () => deps.runner.publishHome(homeId))) {
      published.add(homeId);
      triedAt.delete(homeId);
    }
  }
  const refill = l.access != null && deps.onionBeside === true && !l.access.onion;
  if (l.access == null || refill) {
    let access = null;
    try {
      access = await deps.runner.homeAccess(homeId);
    } catch (e) {
      deps.log?.(`home ${homeId}: access unreadable: ${String(e)}`);
    }
    // Re-read: a tick may have been paid while anon was asked. A refill is written only once it adds the onion.
    const cur = deps.store.get(l.id);
    if (access && cur?.state === 'running' && (cur.access == null || (access.onion && !cur.access.onion))) {
      // A lease with its web address off (webOff) is told of no https address.
      if (webOff(cur)) delete access.http;
      else if (webStatic(cur) && access.http) access.http = { ...access.http, static: true };
      deps.store.put({ ...cur, access });
    }
  }
}

/** Changes the sleep record of a live lease still in `phase`; a lease that moved on meanwhile is left alone. */
function patchSleep(deps: LoopDeps, id: string, phase: SleepState['phase'], patch: Partial<SleepState>): boolean {
  const cur = deps.store.get(id);
  if (!cur || !isLive(cur) || cur.sleep?.phase !== phase) return false;
  deps.store.put({ ...cur, sleep: { ...cur.sleep, ...patch } });
  return true;
}

/** Puts every home whose awake window has ended to sleep, before anything judges its paid time. */
function endWindows(deps: LoopDeps): void {
  for (const l of deps.store.all()) {
    const next = isHome(l) && l.startedAt !== undefined ? windowEnded(l, deps.now()) : l;
    if (next !== l) deps.store.put(next);
  }
}

/**
 * One step of a home's sleep. True when its box is not up, so there is nothing else to tend. The lease runs at the
 * sleep rate from the moment it is told to sleep, and holds its slot until docker says the box is gone.
 */
async function tendSleep(deps: LoopDeps, l: Lease): Promise<boolean> {
  const s = l.sleep;
  if (!s) return false;
  const now = deps.now();
  if (s.phase === 'awake') return false;
  // No wake of this process: the host stopped in the middle of one. Its box may be up, and was never billed.
  if (s.phase === 'waking' && !deps.waking?.has(l.id)) patchSleep(deps, l.id, 'waking', { phase: 'stopping' });
  if (s.phase !== 'stopping' || (s.retryAt !== undefined && now < s.retryAt)) return true;
  await stop(deps, l.id);
  let gone = false;
  try {
    gone = !(await deps.runner.alive(l.id));
  } catch (e) {
    deps.log?.(`home lease ${l.id}: not known to be stopped for sleep: ${String(e)}`);
  }
  const t = deps.now();
  if (!gone) patchSleep(deps, l.id, 'stopping', { retryAt: t + SLEEP_STOP_RETRY_MS });
  else patchSleep(deps, l.id, 'stopping', { phase: 'asleep', retryAt: s.failures ? t + WAKE_RETRY_MS * Math.min(s.failures, 10) : undefined });
  return true;
}

/** Removes the box of a lease that closed while it was waking, once this process is not starting it, and only then frees the home. */
async function clearLeftBox(deps: LoopDeps, l: Lease): Promise<void> {
  if (deps.waking?.has(l.id) || (l.sleep!.retryAt !== undefined && deps.now() < l.sleep!.retryAt)) return;
  await stop(deps, l.id);
  let gone = false;
  try {
    gone = !(await deps.runner.alive(l.id));
  } catch (e) {
    deps.log?.(`home lease ${l.id}: closed, its box not known to be gone: ${String(e)}`);
  }
  const { sleep, ...rest } = deps.store.get(l.id)!;
  deps.store.put(gone ? rest : { ...rest, sleep: { ...sleep!, retryAt: deps.now() + SLEEP_STOP_RETRY_MS } });
}

/** Starts every due wake a free slot allows, earliest wake time first. The wakes run on: the loop does not wait for them. */
function startWakes(deps: LoopDeps): void {
  const waking = (deps.waking ??= new Map());
  const due = deps.store.all().filter((l) => isLive(l) && wakeDue(l, deps.now())).sort((a, b) => a.sleep!.wakeAt! - b.sleep!.wakeAt!);
  for (const { id } of due) {
    const boxes = deps.store.all().filter((l) => isLive(l) && holdsBox(l));
    if (boxes.length >= (deps.maxLeases ?? Infinity) || boxes.filter(isHome).length >= (deps.maxHomes ?? Infinity)) return;
    // Counted and claimed with no await in between, so a slot is never given twice.
    if (!patchSleep(deps, id, 'asleep', { phase: 'waking', retryAt: undefined })) continue;
    waking.set(id, wake(deps, id).finally(() => waking.delete(id)));
  }
}

/** Makes and starts a `waking` home's box. Only once it has started does the lease go back to the full rate. */
async function wake(deps: LoopDeps, id: string): Promise<void> {
  const l = deps.store.get(id)!;
  const homeId = l.homeId!;
  // Its paid time can run out at any await below. The closed lease keeps `waking`, and the window tick removes the box.
  const over = () => {
    const cur = deps.store.get(id);
    return !cur || !isLive(cur) || cur.sleep?.phase !== 'waking';
  };
  const tellBox = (through: number) => deps.runner.writePaidThrough(homeId, through).catch((e) => deps.log?.(`home ${homeId}: paid time not written: ${String(e)}`));
  try {
    await deps.runner.stop(id);
    await deps.runner.ensureHome(homeId);
    if (over()) return;
    await deps.runner.create(id, l.job);
    // The box reads this as it starts: the awake time, not the stretched one.
    await tellBox(deps.now() + awakeMsLeft(deps.store.get(id)!, deps.now()));
    if (over()) return;
    await deps.runner.start(id);
  } catch (e) {
    deps.log?.(`home lease ${id}: wake failed, not billed: ${String(e)}`);
    const failures = (deps.store.get(id)?.sleep?.failures ?? 0) + 1;
    // `stopping` again: whatever was made is removed before the next try.
    patchSleep(deps, id, 'waking', { phase: 'stopping', failures, wakeError: e instanceof RunnerError ? e.code : 'boot_failed' });
    return;
  }
  if (over()) return;
  const up = wokeUp(deps.store.get(id)!, deps.now());
  deps.store.put(up);
  await tellBox(up.paidThrough!);
}

function close(deps: LoopDeps, l: Lease, reason: NonNullable<Lease['closedReason']>): Lease {
  const closed: Lease = { ...l, state: 'closed', closedReason: reason };
  deps.store.put(closed);
  return closed;
}

async function stop(deps: LoopDeps, id: string): Promise<void> {
  try {
    await deps.runner.stop(id);
  } catch (e) {
    deps.log?.(`stop ${id} failed: ${String(e)}`);
  }
}

async function partsFor(deps: LoopDeps, id: string): Promise<number> {
  try {
    return outputPartCount((await deps.runner.output(id)).length);
  } catch (e) {
    // bad_output, or no result.json: the lease is done with nothing to read back.
    deps.log?.(`output for ${id} unreadable: ${String(e)}`);
    return 0;
  }
}

/** Wait once for the container to exit; a lease still open then becomes `done`. */
function watchExit(deps: LoopDeps, id: string): void {
  void (async () => {
    let code: number;
    try {
      code = await deps.runner.exited(id);
    } catch (e) {
      // A failed `docker wait` is not a finished container: the wait threw on a non-zero docker
      // exit or unparseable output, not only when the container is gone. Drop the id from the
      // watched set so the next tick starts a fresh wait instead of abandoning exit detection
      // forever and leaving the lease `running` until it closes as `missed_tick`. A closed lease
      // is never re-watched, so dropping it here is safe when the container really is gone.
      deps.watched?.delete(id);
      deps.log?.(`exit watch ${id} failed: ${String(e)}; retrying next tick`);
      return;
    }
    const parts = code === 0 ? await partsFor(deps, id) : 0;
    const cur = deps.store.get(id);
    if (!cur) return;
    const next = onJobExit(cur, parts);
    if (next !== cur) deps.store.put(next);
    // The output lives in the host's own out dir, not the container: an exited job's container holds
    // nothing anyone reads, so remove it (and the old image it pins) instead of keeping it forever.
    await stop(deps, id);
  })();
}

/**
 * Runs every second: closes unpaid and stuck leases, and starts exit watches on started containers.
 * Ticks arrive while this awaits `stop`, so each lease is re-read, and judged
 * against a fresh clock, right before it is decided; the write goes before the await.
 */
export async function windowTick(deps: LoopDeps): Promise<void> {
  endWindows(deps);
  const watched = (deps.watched ??= new Set());
  for (const { id } of deps.store.all()) {
    const l = deps.store.get(id);
    if (!l) continue;
    const now = deps.now();
    if (boxLeft(l)) {
      await clearLeftBox(deps, l);
      continue;
    }
    if (l.state === 'booting') {
      if (now > l.createdAt + BOOT_TIMEOUT_MS) {
        const failed = onBootFailed(l);
        deps.store.put(failed);
        await stop(deps, id);
        if (isHome(failed)) await releaseHome(deps, failed, now);
      }
      continue;
    }
    if (l.state !== 'awaiting_first_tick' && l.state !== 'running') continue;
    const reason = due(l, now);
    if (reason !== null) {
      await closeAndStop(deps, l, reason, now);
      continue;
    }
    if (isHome(l)) {
      // A home's exit is not the end of its lease: no exit watch, only its onion and address.
      if (l.state === 'running' && l.startedAt !== undefined && !(await tendSleep(deps, l))) await tendHome(deps, l);
      continue;
    }
    // Only a started container is watched: `docker wait` on one that is only created returns at once.
    if (l.state === 'running' && l.startedAt !== undefined && !watched.has(id)) {
      watched.add(id);
      watchExit(deps, id);
    }
  }
  startWakes(deps);
}

/**
 * Once at boot: a lease whose container is not running after a restart is closed, and its container
 * (one that was only created, or never made) is removed. A paid running home is brought back instead.
 */
export async function reconcile(deps: LoopDeps): Promise<void> {
  // The host is a user unit, so it cannot be ordered after docker.service: at boot it may start first.
  if (!(await waitForDocker(deps))) {
    deps.log?.(`reconcile: docker did not answer in ${DOCKER_WAIT_MS / 1000} s; no lease judged, the next host start tries again`);
    return;
  }
  endWindows(deps);
  for (const l of deps.store.all()) {
    // A home at the sleep rate has no box to bring back: the window tick sees to whatever is left of one.
    if (!isLive(l) || asleep(l)) continue;
    let alive: boolean;
    try {
      alive = await deps.runner.alive(l.id);
    } catch (e) {
      if (!(e instanceof RunnerError && e.code === 'docker_unavailable')) throw e;
      // No answer is not a dead container: a paid home must not be closed for docker's slowness.
      deps.log?.(`reconcile: lease ${l.id} left as it is, docker unavailable: ${e.message}`);
      continue;
    }
    if (alive) continue;
    const now = deps.now();
    if (isHome(l) && l.state === 'running') {
      await restartHome(deps, l, now);
      continue;
    }
    await closeAndStop(deps, l, 'host_restart', now);
  }
}

/** Polls `docker info` until it answers or DOCKER_WAIT_MS has passed. */
async function waitForDocker(deps: LoopDeps): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const until = deps.now() + DOCKER_WAIT_MS;
  for (;;) {
    if (await deps.runner.ready()) return true;
    if (deps.now() >= until) return false;
    await sleep(DOCKER_POLL_MS);
  }
}

/** A running home whose container is gone: re-create it while it is paid, close it once it is not. */
async function restartHome(deps: LoopDeps, l: Lease, now: number): Promise<void> {
  const reason = due(l, now);
  if (reason !== null) return closeAndStop(deps, l, reason, now);
  try {
    // docker's own restart may have left a dead container holding the volume: remove it first, so the
    // volume can be re-pointed. Then, after a host reboot, re-attach the disk before creating again.
    await deps.runner.stop(l.id);
    if (l.homeId) await deps.runner.ensureHome(l.homeId);
    await deps.runner.create(l.id, l.job);
    await deps.runner.start(l.id);
  } catch (e) {
    deps.log?.(`home lease ${l.id}: restart failed: ${String(e)}`);
    return closeAndStop(deps, l, 'host_restart', now);
  }
  deps.store.put({ ...onHomeRestarted(l), startedAt: l.startedAt ?? now });
  const homeId = l.homeId;
  if (homeId && (await tryHome(deps, `publish ${homeId}`, () => deps.runner.publishHome(homeId)))) {
    (deps.published ??= new Set()).add(homeId);
  }
}

/**
 * Removes every home the retention rules say is done with. Returns the removed ids.
 * `POST /v1/leases` can re-open a home while an earlier removal or its own runs, so liveness and
 * retention are read again before each removal and before deleting the record.
 */
export async function homeSweep(deps: LoopDeps): Promise<string[]> {
  if (!deps.homes) return [];
  const removed: string[] = [];
  for (const rec of sweepDue(deps.homes, liveHomeIds(deps), deps.now())) {
    const cur = deps.homes.get(rec.homeId);
    if (!cur || !isSweepDue(cur, liveHomeIds(deps), deps.now())) continue;
    if (await tryHome(deps, `remove ${rec.homeId}`, () => deps.runner.removeHome(rec.homeId))) {
      const live = liveHomeIds(deps);
      const after = deps.homes.get(rec.homeId);
      if (live.has(rec.homeId) || (after !== undefined && !isSweepDue(after, live, deps.now()))) {
        deps.log?.(`home ${rec.homeId}: re-opened while it was being removed; record kept`);
        continue;
      }
      deps.homes.delete(rec.homeId);
      removed.push(rec.homeId);
    }
  }
  return removed;
}
