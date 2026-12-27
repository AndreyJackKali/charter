// How each tick ended that had a cost or a result, kept on the disk until the door has it in its books: asked again, the key program says the same.
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TickId } from '../tick-ranges.js';
import type { Done } from './calls.js';

/** In the data dir. The key program alone writes it. */
export const ANSWERS_FILE = 'key-answers.json';
/** The largest file that is read. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** An answer that no lease waits for any more is still kept this long: a door that was down may ask for it. */
const KEEP_MS = 7 * 86_400_000;

interface Kept {
  host: string;
  lease: string;
  index: number;
  at: number;
  done: Done;
  /** What was booked for the tick in all when it had ended, in micro-USDC. */
  booked: string;
}

const keyOf = (lease: string, index: number): string => `${lease}:${index}`;

export class Answers {
  private readonly all = new Map<string, Kept>();
  /** Those that are not on the disk yet, with what is to be told once they are. */
  private readonly unsaved = new Map<string, () => void>();

  /** `dataDir` undefined: in memory alone. `leaseOf`: what the door's ledger has of a lease now; it may throw. `bookedOf`: what is booked for a tick now. */
  constructor(private readonly dataDir: string | undefined, private readonly leaseOf: (leaseId: string) => { nextIndex: number; stopped: boolean } | undefined, private readonly now: () => number, private readonly bookedOf: (host: string, tick: TickId) => bigint = () => 0n) {
    if (dataDir === undefined) return;
    try {
      const file = join(dataDir, ANSWERS_FILE);
      if (statSync(file).size > MAX_FILE_BYTES) throw new Error('too large');
      for (const k of JSON.parse(readFileSync(file, 'utf8')) as Kept[]) {
        if (typeof k.host !== 'string' || typeof k.lease !== 'string' || !Number.isSafeInteger(k.index) || !Number.isSafeInteger(k.at) || !/^\d+$/.test(k.done.cost) || !/^\d+$/.test(k.booked)) throw new Error('not an answer');
        this.all.set(keyOf(k.lease, k.index), k);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`${ANSWERS_FILE} does not read`, { cause: e });
    }
  }

  /** How this tick of this host ended, if that is kept. Throws while it cannot be written. */
  get(host: string, lease: string, index: number): Done | undefined {
    const kept = this.all.get(keyOf(lease, index));
    if (kept?.host !== host) return undefined;
    if (this.unsaved.has(keyOf(lease, index))) this.save();
    return kept.done;
  }

  /** Keeps how a tick ended; `saved` is called once that is on the disk. Throws when it cannot be written: it is kept in memory then, and `get` tries again. */
  keep(host: string, lease: string, index: number, done: Done, saved: () => void): void {
    this.all.set(keyOf(lease, index), { host, lease, index, at: this.now(), done, booked: String(this.bookedOf(host, { lease, index })) });
    this.unsaved.set(keyOf(lease, index), saved);
    this.save();
  }

  /** Each tick whose answer is kept, with what was booked for it when it had ended. */
  booked(): Array<{ host: string; tick: TickId; all: bigint }> {
    return [...this.all.values()].map((k) => ({ host: k.host, tick: { lease: k.lease, index: k.index }, all: BigInt(k.booked) }));
  }

  /** Whether the door may still ask for it. */
  private needed(k: Kept): boolean {
    try {
      const lease = this.leaseOf(k.lease);
      // A later tick was paid, so this one is in the ledger and the door is past it.
      if (lease && lease.nextIndex > k.index + 1) return false;
      // The ledger still waits for this very tick.
      if (lease && !lease.stopped && lease.nextIndex <= k.index) return true;
    } catch {
      return true;
    }
    // The last tick of a lease, one of a lease that was stopped, or a probe's.
    return this.now() - k.at <= KEEP_MS;
  }

  private save(): void {
    for (const [key, k] of this.all) if (!this.unsaved.has(key) && !this.needed(k)) this.all.delete(key);
    if (this.dataDir !== undefined) {
      const file = join(this.dataDir, ANSWERS_FILE);
      const text = Buffer.from(JSON.stringify([...this.all.values()]));
      const fd = openSync(`${file}.tmp`, 'w', 0o600);
      try {
        let done = 0;
        while (done < text.length) done += writeSync(fd, text, done);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(`${file}.tmp`, file);
      const dir = openSync(dirname(file), 'r');
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
    const saved = [...this.unsaved.values()];
    this.unsaved.clear();
    for (const tell of saved) tell();
  }
}
