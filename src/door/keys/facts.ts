// What the key program knows of the door's records. It reads the door's files, each again when it changed, and never writes one.
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Offer } from '../../types.js';
import { LARGE_MAX_TICK } from '../config.js';
import { HOSTS_FILE, HostRegistry, leasesTicking } from '../hosts.js';
import { LEDGER_FILE, leasesIn, offerOfSnapshot, type DoorLease } from '../ledger.js';
import type { DoorFacts } from '../pay/books.js';
import { REFERRALS_FILE, ReferralStore, type ReferrerRecord } from '../referrals.js';
import { bookedUpTo, tell, type EventLog } from './events.js';

/** The largest file of the door that is read. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** A file of the door does not read. Nothing is signed on what it said before. */
export class FactsError extends Error {
  constructor(file: string, cause: unknown) {
    super(`${file} does not read`, { cause });
    this.name = 'FactsError';
  }
}

/** Which writing of a file this is: the door replaces a file whole, by a rename. */
function stampOf(file: string): string {
  try {
    const s = statSync(file, { bigint: true });
    if (s.size > BigInt(MAX_FILE_BYTES)) throw new Error('too large');
    return `${s.ino} ${s.mtimeNs} ${s.size}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
}

/** A file's text, or undefined when there is none. Its size is looked at before memory is taken for it. */
function textOf(file: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    const { size } = fstatSync(fd);
    if (size > MAX_FILE_BYTES) throw new Error('too large');
    const buf = Buffer.alloc(size);
    let done = 0;
    while (done < size) {
      const n = readSync(fd, buf, done, size - done, done);
      if (n === 0) break;
      done += n;
    }
    return buf.toString('utf8', 0, done);
  } finally {
    closeSync(fd);
  }
}

/** What `read` makes of a file, made again only when the file is another. */
function kept<T>(name: string, file: string, read: () => T): () => T {
  let had: { stamp: string; it: T } | undefined;
  return () => {
    try {
      const stamp = stampOf(file);
      // The stamp is taken before the file is read: one that is replaced meanwhile is read again the next time.
      if (had?.stamp !== stamp) had = { stamp, it: read() };
      return had.it;
    } catch (e) {
      had = undefined;
      throw new FactsError(name, e);
    }
  };
}

/** A tick that may be paid, on the offer it is paid by; or why it is not. */
export type TickFacts = { offer: Offer } | { refuse: 'unknown_host' | 'unknown_lease' | 'bad_price' | 'bad_index' | 'lease_stopped' };

export interface KeyFacts extends DoorFacts {
  lease(leaseId: string): DoorLease | undefined;
  leases(): DoorLease[];
  /** The address that calls to this host go to. */
  urlOf(hostId: string): string | undefined;
  /** Whether the records allow a tick at `price`. A lease that is not in the ledger is a probe: its first tick, by the host's own offer. */
  tick(q: { hostId: string; leaseId: string; index: number; price: bigint }): TickFacts;
}

export function keyFacts(o: {
  dataDir: string;
  log: Pick<EventLog, 'after' | 'last'>;
  /** What this program's own payout log has for an address: the sum of what was sent, and whether one is open, of which nobody knows yet. */
  payouts: (address: string) => { sent: bigint; open: boolean };
  /** Epoch ms of the last tick this program paid, or began to pay, to a host: the door writes its own record of it later. */
  lastTickAt: (hostId: string) => number | undefined;
  probeMaxTick: bigint;
  largeHosts: ReadonlySet<string>;
  now: () => number;
}): KeyFacts {
  const file = (name: string): string => join(o.dataDir, name);
  const registry = kept(HOSTS_FILE, file(HOSTS_FILE), () => new HostRegistry(file(HOSTS_FILE), { readOnly: true }));
  const ledger = kept(LEDGER_FILE, file(LEDGER_FILE), () => {
    const leases = leasesIn(textOf(file(LEDGER_FILE)) ?? '[]');
    return { leases, byId: new Map(leases.map((l) => [l.leaseId, l])) };
  });

  const referrers = (): Array<{ address: string } & ReferrerRecord> => {
    // This order: the door books an event in its records first and then says so. One that is counted twice for a moment only pays later.
    let store: ReferralStore;
    let at: number;
    try {
      at = bookedUpTo(o.dataDir);
      if (at > o.log.last) throw new Error(`event ${at} is said to be booked, and there are ${o.log.last}`);
      stampOf(file(REFERRALS_FILE));
      store = new ReferralStore(file(REFERRALS_FILE), { readOnly: true });
    } catch (e) {
      throw new FactsError(REFERRALS_FILE, e);
    }
    const none = (): void => {};
    const into = {
      depositSigned: none, depositLapsed: none, claimedUnbooked: none, homeBound: none,
      paid: (e: { address: string; amount: bigint; payoutId: string }) => store.markPaid(e.address, e.amount, e.payoutId),
      held: (e: { address: string; reason: string }) => store.hold(e.address, e.reason),
      released: (e: { address: string }) => store.release(e.address),
    };
    for (const e of o.log.after(at)) tell(e, into);
    return store.all().map((r) => {
      const { sent, open } = o.payouts(r.address);
      const paid = sent > r.paid ? sent : r.paid;
      return { ...r, paid, earned: r.earned > paid ? r.earned : paid, ...(open && r.held === undefined ? { held: 'a payout is open' } : {}) };
    });
  };

  return {
    host: (id) => registry().get(id),
    hosts: () => registry().all(),
    ticking: (hostId) => {
      const own = o.lastTickAt(hostId);
      // Until the door has written it down, as long as a tick may take.
      return (own !== undefined && o.now() - own < 10 * 60_000) || leasesTicking(ledger().leases, hostId, o.now());
    },
    lastLeaseAt: (hostId) => {
      let last = Math.max(registry().get(hostId)?.probes.lastAt ?? 0, o.lastTickAt(hostId) ?? 0);
      for (const l of ledger().leases) if (l.offer.hostId === hostId) last = Math.max(last, l.createdAt, l.lastTickAt ?? 0);
      return last || undefined;
    },
    intervals: () => ledger().leases.map((l) => l.offer.intervalSeconds),
    referrers,
    lease: (id) => ledger().byId.get(id),
    leases: () => ledger().leases,
    urlOf: (hostId) => registry().get(hostId)?.url ?? ledger().leases.find((l) => l.offer.hostId === hostId)?.offer.url,
    tick({ hostId, leaseId, index, price }) {
      const lease = ledger().byId.get(leaseId);
      if (lease) {
        const offer = offerOfSnapshot(lease.offer);
        if (offer.hostId !== hostId || !offer.url || !offer.payTo) return { refuse: 'unknown_host' };
        if (lease.stopped) return { refuse: 'lease_stopped' };
        if (index !== lease.nextIndex) return { refuse: 'bad_index' };
        return price > 0n && price <= offer.tickPrice ? { offer } : { refuse: 'bad_price' };
      }
      const host = registry().get(hostId);
      if (!host || host.state === 'dropped') return { refuse: 'unknown_host' };
      if (!host.offer) return { refuse: 'unknown_lease' };
      if (index !== 0) return { refuse: 'bad_index' };
      const most = o.largeHosts.has(hostId) ? LARGE_MAX_TICK : o.probeMaxTick;
      return price > 0n && price <= host.offer.tickPrice && price <= most ? { offer: { ...host.offer, hostId, url: host.url } } : { refuse: 'bad_price' };
    },
  };
}
