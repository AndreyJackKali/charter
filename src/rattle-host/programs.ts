import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { privateKeyToAccount } from 'viem/accounts';
import { loadConfig } from '../host/config.js';
import { hostHttpApp } from '../host/http.js';
import { homesFree, OFFER_LIFETIME_MS } from '../host/loop.js';
import type { Runner } from '../host/runner.js';
import { LeaseStore } from '../host/store.js';
import { offerToJson } from '../offer.js';
import { freePort } from '../rattle-base/serve.js';
import { HOST_PROGRAM } from './ask.js';

/** The door of these tests. The key is for tests only and holds nothing. */
export const DOOR = privateKeyToAccount(`0x${'11'.repeat(32)}`);
export const ORIGIN = 'https://a.example';

/** The least that both hosts start with, but for a port and a data folder of their own. */
export const ENV: Readonly<Record<string, string>> = {
  CHARTER_HOST_URL: ORIGIN,
  CHARTER_HOST_PAY_TO: `0x${'ab'.repeat(20)}`,
  CHARTER_ALLOW_IMAGES: 'charter-job-python',
  CHARTER_CLAIM_KEY_FILE: '/there/is/no/such/file',
  CHARTER_CLAIM_ADDRESS: `0x${'cd'.repeat(20)}`,
  CHARTER_OFFER_ID: 'a',
};

export interface Running {
  port: number;
  dataDir: string;
  stop(): Promise<void>;
}

/** Starts `charter-host` with these arguments and variables. `ended` is its status and all that it wrote to its error output. */
export function startProgram(args: string[], env: Record<string, string>): { child: ReturnType<typeof spawn>; ended: Promise<{ status: number | null; error: string }> } {
  const child = spawn(HOST_PROGRAM, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let error = '';
  child.stderr.on('data', (part: Buffer) => { error += part.toString(); });
  const ended = new Promise<{ status: number | null; error: string }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, error }));
  });
  return { child, ended };
}

/**
 * The host in TypeScript and the one in Rattle, with the same settings (`env` over `ENV`) but for the port and the data folder,
 * and the same door: `DOOR`, or none that is known. Both go when the test ends.
 *
 * The first is the app that src/host/main.ts serves. That program itself needs Docker, a door and a facilitator that answer.
 */
export async function startHosts(t: TestContext, env: Record<string, string> = {}, isDoorKnown = true): Promise<{ theirs: Running; ours: Running }> {
  const settings = async (): Promise<Record<string, string>> => {
    const dataDir = mkdtempSync(join(tmpdir(), 'charter-host-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    return { ...ENV, ...env, CHARTER_HOST_PORT: String(await freePort()), CHARTER_DATA_DIR: dataDir };
  };
  const running = (it: Record<string, string>, stop: () => Promise<void>): Running => {
    t.after(stop);
    return { port: Number(it.CHARTER_HOST_PORT), dataDir: it.CHARTER_DATA_DIR!, stop };
  };

  const theirEnv = await settings();
  const cfg = loadConfig(theirEnv);
  const never = (what: string) => (): never => { throw new Error(`no test of these asks for ${what}`); };
  const store = new LeaseStore(join(cfg.dataDir, 'leases.json'));
  const app = hostHttpApp({
    store,
    runner: new Proxy({} as Runner, { get: (_, name) => never(`the runner's ${String(name)}`) }),
    offer: cfg.offer,
    now: Date.now,
    maxLeases: cfg.maxLeases,
    maxHomes: cfg.maxHomes,
    maxSleepers: cfg.maxSleepers,
    door: () => (isDoorKnown ? DOOR.address : undefined),
    origin: () => new URL(cfg.hostUrl).origin,
    tickGate: never('a payment'),
    // As src/host/main.ts does it, on a disk with room for all.
    offerJson: () => JSON.parse(offerToJson({ ...cfg.offer, expiresAt: Date.now() + OFFER_LIFETIME_MS, ...(cfg.offer.home ? { home: { ...cfg.offer.home, free: homesFree(store, cfg.maxHomes, cfg.maxLeases) } } : {}) })) as unknown,
  });
  const server = app.listen(cfg.port, '127.0.0.1');
  await once(server, 'listening');
  const theirs = running(theirEnv, async () => {
    if (!server.listening) return;
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });

  const ourEnv = await settings();
  // Imported here, since it needs ENV.
  const { Town } = await import('./town.js');
  const docker = ['--test-docker', (await Town.start(t)).socket];
  const { child, ended } = startProgram(['run', ...docker, ...(isDoorKnown ? ['--test-door', DOOR.address] : [])], ourEnv);
  const ours = running(ourEnv, async () => {
    child.kill('SIGKILL');
    await ended;
  });
  // It says so once it listens.
  await Promise.race([once(child.stdout!, 'data'), ended.then(({ status, error }) => { throw new Error(`charter-host ended with ${status}: ${error}`); })]);
  return { theirs, ours };
}

/** The status, and the JSON if there is any, that a server gives for a request sent as these bytes, which ask it to close. */
export async function exchange(port: number, bytes: Uint8Array): Promise<{ status: number; json: unknown }> {
  const socket = connect(port, '127.0.0.1');
  const parts: Buffer[] = [];
  socket.on('data', (part: Buffer) => parts.push(part));
  socket.write(bytes);
  await once(socket, 'close');
  const text = Buffer.concat(parts).toString();
  const end = text.indexOf('\r\n\r\n');
  const json = text.slice(end + 4);
  return { status: Number(text.split(' ')[1]), json: json === '' ? undefined : (JSON.parse(json) as unknown) };
}
