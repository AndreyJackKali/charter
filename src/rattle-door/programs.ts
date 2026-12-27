import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { rattlePageOn } from '../door/config.js';
import { HOSTS_FILE, HostRegistry } from '../door/hosts.js';
import { DoorLedger } from '../door/ledger.js';
import type { RequestSink } from '../door/reqlog.js';
import { doorApp } from '../door/server.js';
import { freePort } from '../rattle-base/serve.js';

/** The pages in Rattle (rattle/door/src/main.rt). x86-64 Linux with AVX2 only. */
export const DOOR_PROGRAM = fileURLToPath(new URL('../../rattle/bin/charter-door', import.meta.url));

/** The limits of the server, in the order of `--test-limits`. */
export interface Limits {
  connections: number;
  requests: number;
  headMs: number;
  idleMs: number;
  takenMs: number;
  leastRate: number;
  /** How long one secret of the request log is used. */
  dayMs: number;
}

/** Those that the program has by itself (`LIMITS` in rattle/door/src/main.rt). */
export const REAL: Limits = { connections: 128, requests: 1000, headMs: 10_000, idleMs: 125_000, takenMs: 30_000, leastRate: 8192, dayMs: 86_400_000 };

export const testLimits = (change: Partial<Limits>): string[] => {
  const it = { ...REAL, ...change };
  return ['--test-limits', ...[it.connections, it.requests, it.headMs, it.idleMs, it.takenMs, it.leastRate, it.dayMs].map(String)];
};

export interface Running {
  port: number;
  stop(): Promise<void>;
}

/** Lives as long as a test, or as a test file: `node:test` has `after` for that. */
type Until = Pick<TestContext, 'after'>;

/** What each has to end. The programs go before the folders: one that still runs would write its log to a folder while that is removed. */
const endings = new WeakMap<Until, { stops: (() => Promise<void>)[]; folders: string[] }>();
function ending(t: Until): { stops: (() => Promise<void>)[]; folders: string[] } {
  const there = endings.get(t);
  if (there) return there;
  const it: { stops: (() => Promise<void>)[]; folders: string[] } = { stops: [], folders: [] };
  endings.set(t, it);
  t.after(async () => {
    for (const stop of it.stops) await stop();
    for (const dir of it.folders) rmSync(dir, { recursive: true, force: true });
  });
  return it;
}

/** Has this end before the folders go. */
export function stopFirst(t: Until, stop: () => Promise<void>): void {
  ending(t).stops.push(stop);
}

/** A folder of its own, which goes at the end. */
export function folder(t: Until): string {
  const dir = mkdtempSync(join(tmpdir(), 'charter-pages-'));
  ending(t).folders.push(dir);
  return dir;
}

/** The website as scripts/build-web.mjs builds it, in a folder of its own: `npm test` runs before web/dist is built. */
export async function website(t: Until): Promise<string> {
  const dir = join(folder(t), 'dist');
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../scripts/build-web.mjs', import.meta.url)), dir]);
  return dir;
}

/** What `charter-door` with these arguments and no other variables than these writes, and its status. It is stopped after 10 seconds. */
export async function ran(args: string[], env: Record<string, string>): Promise<{ status: number | null; output: string; error: string }> {
  const child = spawn(DOOR_PROGRAM, args, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, killSignal: 'SIGKILL' });
  const said = { output: '', error: '' };
  child.stdout.on('data', (part: Buffer) => { said.output += part.toString(); });
  child.stderr.on('data', (part: Buffer) => { said.error += part.toString(); });
  const [status] = (await once(child, 'close')) as [number | null];
  return { status, ...said };
}

/** Starts `charter-door pages` on 127.0.0.1, with these settings beside the address, and with its own limits unless some are given. With no folder for it, it has no request log. */
export async function startPages(t: Until, env: Record<string, string>, limits?: Partial<Limits>): Promise<Running & { pid: number; said: () => string }> {
  const port = await freePort();
  const child = spawn(DOOR_PROGRAM, ['pages', ...(limits ? testLimits(limits) : [])], { env: { CHARTER_PAGES_ADDRESS: `127.0.0.1:${port}`, ...(env.CHARTER_PAGES_LOG_DIR ? {} : { CHARTER_REQUEST_LOG: 'off' }), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let error = '';
  child.stderr.on('data', (part: Buffer) => { error += part.toString(); });
  const ended = once(child, 'close');
  const stop = async (): Promise<void> => {
    child.kill('SIGKILL');
    await ended;
  };
  ending(t).stops.push(stop);
  // It says so once it listens.
  await Promise.race([once(child.stdout, 'data'), ended.then(([status]) => { throw new Error(`charter-door ended with ${String(status)}: ${error}`); })]);
  return { port, stop, pid: child.pid!, said: () => error };
}

/** The door in TypeScript on 127.0.0.1, with the same website and page as `startPages` has from these settings, and with stand-ins for the rest. With `requestSink` it stands behind one proxy, as in service. */
export async function startDoor(t: Until, env: Record<string, string>, requestSink?: RequestSink): Promise<Running> {
  const dataDir = folder(t);
  const never = (what: string) => (): never => { throw new Error(`no test of these asks for ${what}`); };
  const server = doorApp({
    offers: async () => [],
    api: never('a host'),
    registry: new HostRegistry(join(dataDir, HOSTS_FILE)),
    ledger: new DoorLedger(join(dataDir, 'ledger.json')),
    x402: 'free-for-tests',
    dataDir,
    webDir: env.CHARTER_PAGES_DIR!,
    rattlePage: rattlePageOn(env),
    ...(requestSink ? { requestSink, trustProxy: 1 } : {}),
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  const stop = async (): Promise<void> => {
    if (!server.listening) return;
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  };
  ending(t).stops.push(stop);
  return { port, stop };
}
