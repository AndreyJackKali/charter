// For tests: the door's part beside a key program: its folder with the records it writes, its questions over the socket, and the host it carries calls to.
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import type { Offer } from '../../types.js';
import { HOSTS_FILE, type HostRecord } from '../hosts.js';
import { LEDGER_FILE, snapshotOffer } from '../ledger.js';
import { offerFor, StandInHost, type Act, type Said } from '../pay/test-host.js';
import { REFERRALS_FILE } from '../referrals.js';
import type { Done, Next } from './calls.js';
import { testBase, type TestBase } from './test-base.js';

export const KEY = `0x${'11'.repeat(32)}` as const;
export const CLAIM_KEY = `0x${'22'.repeat(32)}` as const;
export const PAYER = privateKeyToAccount(KEY).address;
export const SWEEP_TO = `0x${'f3'.repeat(20)}`;
export const HOST = 'ab'.repeat(32);
export const LEASE = '1'.repeat(32);

export interface Answer { status: number; body: Record<string, unknown> }

/** One question over the socket. */
export function ask(socket: string, method: string, path: string, body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({ socketPath: socket, method, path, agent: false, headers: { 'content-length': Buffer.byteLength(text) } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (p: Buffer) => parts.push(p)).on('error', reject).on('end', () => {
        try {
          resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown> });
        } catch (e) {
          reject(e as Error);
        }
      });
    });
    req.on('error', reject).end(text);
  });
}

export interface LeaseFacts { leaseId: string; hostId?: string; nextIndex?: number; stopped?: boolean; offer?: Offer; paid?: number; at?: number }
export interface ReferrerFacts { earned: bigint; paid?: bigint; held?: string; lastPayoutId?: string }

/** The door's folder, a Base of its own, and one host for each id. */
export async function doorSide() {
  const dir = mkdtempSync(join(tmpdir(), 'charter-keys-'));
  const data = join(dir, 'data');
  mkdirSync(data);
  const keyFile = join(dir, 'payer.key');
  const claimFile = join(dir, 'claim.key');
  writeFileSync(keyFile, KEY, { mode: 0o400 });
  writeFileSync(claimFile, CLAIM_KEY, { mode: 0o400 });
  const base: TestBase = await testBase();
  base.balances.set(PAYER.toLowerCase(), 100_000_000n);
  const hosts = new Map<string, StandInHost>();
  const hostOf = (id: string): StandInHost => {
    if (!hosts.has(id)) hosts.set(id, new StandInHost(base.channels));
    return hosts.get(id)!;
  };
  // Short, whatever the temporary folder is called: a socket's path has a limit.
  const socket = join(mkdtempSync('/tmp/ck-'), 'keys.sock');
  const bigints = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? { $bigint: v.toString() } : v);
  return {
    dir, data, base, socket, hostOf,
    env: {
      CHARTER_DATA_DIR: data, CHARTER_DOOR_PAYER_KEY_FILE: keyFile, CHARTER_CLAIM_KEY_FILE: claimFile, CHARTER_KEYS_SOCKET: socket, CHARTER_SWEEP_TO: SWEEP_TO,
      BASE_RPC_URL: base.url, X402_FACILITATOR_URL: 'http://127.0.0.1:9', CHARTER_REFERRAL_BPS: '1000', CHARTER_REFERRAL_MIN_PAYOUT: '100000',
    } as Record<string, string>,
    writeHosts(list: Array<{ hostId: string; proven?: boolean; state?: HostRecord['state']; offer?: Offer; at?: number }>) {
      const rows = list.map((h) => ({
        hostId: h.hostId, url: `https://${h.hostId.slice(0, 8)}.example`, state: h.state ?? 'listed', registeredAt: h.at ?? 1, ...(h.offer ? { offer: h.offer } : {}),
        probes: { passed: h.proven === false ? 0 : 1, failed: 0, consecutiveFailed: 0, ...(h.at === undefined ? {} : { lastAt: h.at }) },
        leases: { opened: 0, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 }, intervalsPaid: 0, homeTested: false,
      }));
      writeFileSync(join(data, 'h.tmp'), JSON.stringify({ hosts: rows, homes: {}, firstProbes: { day: '', count: 0 } }, bigints));
      replace(data, 'h.tmp', HOSTS_FILE);
    },
    writeLeases(list: LeaseFacts[]) {
      const rows = list.map((l) => {
        const hostId = l.hostId ?? HOST;
        const at = l.at ?? Date.now();
        return {
          leaseId: l.leaseId, offerId: `${hostId}:o1`, ticksPaidByRenter: l.paid ?? 0, ticksPaidToHost: l.nextIndex ?? 0, losses: '0', stopped: l.stopped ?? false, createdAt: at, nextIndex: l.nextIndex ?? 0,
          hostReads: 0, offer: snapshotOffer(l.offer ?? offerFor(hostId, `https://${hostId.slice(0, 8)}.example`)), image: 'charter-job-fetch', payer: `0x${'9'.repeat(40)}`,
          ...(l.nextIndex ? { lastTickAt: at } : {}),
        };
      });
      writeFileSync(join(data, 'l.tmp'), JSON.stringify(rows));
      replace(data, 'l.tmp', LEDGER_FILE);
    },
    writeReferrers(all: Record<string, ReferrerFacts>) {
      const referrers = Object.fromEntries(Object.entries(all).map(([a, r]) => [a, { hours: 1, ...r, earned: String(r.earned), paid: String(r.paid ?? 0n) }]));
      writeFileSync(join(data, 'r.tmp'), JSON.stringify({ referrers, homes: {} }));
      replace(data, 'r.tmp', REFERRALS_FILE);
    },
    /** Pays a tick as the door would: asks, carries each call to the host, reports, until it is done. `seen` is told each step before it is answered. */
    async tick(q: { hostId?: string; leaseId?: string; index?: number; price?: bigint; deadline?: number }, acts: Act[] = [], seen: (n: Next, said?: Said) => void = () => {}): Promise<Done> {
      const hostId = q.hostId ?? HOST;
      hostOf(hostId).acts.push(...acts);
      const { hostId: _h, price = 5000n, leaseId = LEASE, index = 0, ...rest } = q;
      let a = await ask(socket, 'POST', '/v1/ticks', { hostId, leaseId, index, price: String(price), ...rest });
      for (;;) {
        if (a.status !== 200) throw new Error(`${a.status} ${String(a.body.error)}`);
        const next = a.body as unknown as Next;
        if ('done' in next) return seen(next), next.done;
        const said = hostOf(hostId).answer(next.send.headers, next.send.body);
        seen(next, said);
        a = await ask(socket, 'POST', `/v1/ticks/${next.send.call}`, said);
      }
    },
    close() {
      base.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(join(socket, '..'), { recursive: true, force: true });
    },
  };
}
export type DoorSide = Awaited<ReturnType<typeof doorSide>>;

const replace = (dir: string, from: string, to: string): void => renameSync(join(dir, from), join(dir, to));
