// What the key program tells the door, as a log on the disk: the door books each line in its own records, in order, and says how far it is.
import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { KeyEvents } from '../pay/books.js';

/** The log, in the data dir. The key program alone writes it. */
export const EVENTS_FILE = 'key-events.jsonl';
/** The number of the last event that the door has booked. The door alone writes it. */
export const EVENTS_AT_FILE = 'key-events.at';

/** The largest log that is read. */
const MAX_LOG_BYTES = 256 * 1024 * 1024;

/** Amounts are decimal strings in micro-USDC. */
type What =
  | { kind: 'deposit_signed' | 'deposit_lapsed'; host: string; channel: string; amount: string }
  /** What the chain shows as claimed on a channel beyond its booked total. `upTo`: the channel's total up to which all is booked now. */
  | { kind: 'claimed_unbooked'; host: string; channel: string; amount: string; upTo: string }
  | { kind: 'payout_sent'; address: string; amount: string; payout: string }
  | { kind: 'payout_held' | 'payout_released'; address: string; reason: string }
  /** No address: the home is bound to nobody. */
  | { kind: 'home_bound'; home: string; address?: string };

/** `n` is one more than that of the line before. `at` is epoch ms. */
export type KeyEvent = { n: number; at: number } & What;

/** The fields of each kind that are text, and those that are amounts. */
const FIELDS: Record<What['kind'], { text: string[]; amounts: string[] }> = {
  deposit_signed: { text: ['host', 'channel'], amounts: ['amount'] },
  deposit_lapsed: { text: ['host', 'channel'], amounts: ['amount'] },
  claimed_unbooked: { text: ['host', 'channel'], amounts: ['amount', 'upTo'] },
  payout_sent: { text: ['address', 'payout'], amounts: ['amount'] },
  payout_held: { text: ['address', 'reason'], amounts: [] },
  payout_released: { text: ['address', 'reason'], amounts: [] },
  home_bound: { text: ['home'], amounts: [] },
};

function eventOf(line: string): KeyEvent | undefined {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof e !== 'object' || e === null || !Number.isSafeInteger(e.n) || !Number.isSafeInteger(e.at)) return undefined;
  const f = typeof e.kind === 'string' && Object.hasOwn(FIELDS, e.kind) ? FIELDS[e.kind as What['kind']] : undefined;
  if (!f || !f.text.every((k) => typeof e[k] === 'string') || !f.amounts.every((k) => typeof e[k] === 'string' && /^\d+$/.test(e[k]))) return undefined;
  if (e.address !== undefined && typeof e.address !== 'string') return undefined;
  return e as unknown as KeyEvent;
}

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * The events of the log, and the length in bytes of its whole lines. A last line with no end was cut short by a crash: nothing that
 * rests on it went out, so it does not count. Any other line that does not read, or a number that does not follow, throws.
 */
export function readEvents(dataDir: string): { events: KeyEvent[]; bytes: number } {
  const file = join(dataDir, EVENTS_FILE);
  let raw: Buffer;
  try {
    if (statSync(file).size > MAX_LOG_BYTES) throw new Error(`${EVENTS_FILE} is too large to read`);
    raw = readFileSync(file);
  } catch (e) {
    if (missing(e)) return { events: [], bytes: 0 };
    throw e;
  }
  const bytes = raw.lastIndexOf(0x0a) + 1;
  const events: KeyEvent[] = [];
  for (const line of raw.subarray(0, bytes).toString('utf8').split('\n').slice(0, -1)) {
    const e = eventOf(line);
    const last = events.at(-1)?.n;
    if (!e || (last !== undefined && e.n !== last + 1)) throw new Error(`${EVENTS_FILE} does not read after event ${last ?? 0}`);
    events.push(e);
  }
  return { events, bytes };
}

/** The number of the last event that the door has booked; 0 before the first. */
export function bookedUpTo(dataDir: string): number {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, EVENTS_AT_FILE), 'utf8').trim();
  } catch (e) {
    if (missing(e)) return 0;
    throw e;
  }
  if (!/^\d{1,15}$/.test(raw)) throw new Error(`${EVENTS_AT_FILE} is no number`);
  return Number(raw);
}

function sync(file: string): void {
  const fd = openSync(file, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The key program's end of the log. Each event is on the disk when the call returns. */
export class EventLog {
  private readonly file: string;
  /** Where the next line goes. */
  private end: number;
  private n: number;
  /** Those that the door may not have booked yet. */
  private open: KeyEvent[];
  /** By channel, the highest total that a `claimed_unbooked` was written for. */
  private readonly claimedUpTo = new Map<string, bigint>();

  constructor(private readonly dataDir: string, private readonly now: () => number) {
    this.file = join(dataDir, EVENTS_FILE);
    const { events, bytes } = readEvents(dataDir);
    const at = bookedUpTo(dataDir);
    this.end = bytes;
    // Never a number that the door takes for one it has booked, should the log itself be lost.
    this.n = Math.max(events.at(-1)?.n ?? 0, at);
    this.open = events.filter((e) => e.n > at);
    for (const e of events) this.note(e);
  }

  /** The number of the last event. */
  get last(): number {
    return this.n;
  }

  /** The events after number `at`, in order. */
  after(at: number): KeyEvent[] {
    if (this.open.length > 0 && this.open[0]!.n <= at) this.open = this.open.filter((e) => e.n > at);
    return [...this.open];
  }

  add(what: What): void {
    if (what.kind === 'claimed_unbooked') {
      // Asked again after a stop between a line and the record that rests on it: only what no line has yet.
      const rest = BigInt(what.upTo) - (this.claimedUpTo.get(what.channel) ?? 0n);
      if (rest <= 0n) return;
      if (rest < BigInt(what.amount)) what = { ...what, amount: String(rest) };
    }
    const e = { n: this.n + 1, at: this.now(), ...what } as KeyEvent;
    const line = Buffer.from(`${JSON.stringify(e)}\n`);
    const fresh = this.end === 0;
    if (fresh) mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const fd = openSync(this.file, fresh ? 'w' : 'r+', 0o600);
    try {
      // Whatever a crash or a full disk left behind the last whole line goes first.
      ftruncateSync(fd, this.end);
      let done = 0;
      while (done < line.length) done += writeSync(fd, line, done, line.length - done, this.end + done);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (fresh) sync(this.dataDir);
    this.end += line.length;
    this.n = e.n;
    this.open.push(e);
    this.note(e);
  }

  private note(e: KeyEvent): void {
    if (e.kind === 'claimed_unbooked') this.claimedUpTo.set(e.channel, BigInt(e.upTo));
  }
}

/** What the payment code says, as lines of the log. */
export function logged(log: Pick<EventLog, 'add'>): KeyEvents {
  return {
    depositSigned: (e) => log.add({ kind: 'deposit_signed', host: e.hostId, channel: e.channelId, amount: String(e.amount) }),
    depositLapsed: (e) => log.add({ kind: 'deposit_lapsed', host: e.hostId, channel: e.channelId, amount: String(e.amount) }),
    claimedUnbooked: (e) => log.add({ kind: 'claimed_unbooked', host: e.hostId, channel: e.channelId, amount: String(e.amount), upTo: String(e.upTo) }),
    paid: (e) => log.add({ kind: 'payout_sent', address: e.address.toLowerCase(), amount: String(e.amount), payout: e.payoutId }),
    held: (e) => log.add({ kind: 'payout_held', address: e.address.toLowerCase(), reason: e.reason }),
    released: (e) => log.add({ kind: 'payout_released', address: e.address.toLowerCase(), reason: e.reason }),
    homeBound: (e) => log.add({ kind: 'home_bound', home: e.homeId, ...(e.address === undefined ? {} : { address: e.address.toLowerCase() }) }),
  };
}

/** One line of the log, as the call that it was made from. */
export function tell(e: KeyEvent, to: KeyEvents): void {
  switch (e.kind) {
    case 'deposit_signed': return to.depositSigned({ hostId: e.host, channelId: e.channel, amount: BigInt(e.amount) });
    case 'deposit_lapsed': return to.depositLapsed({ hostId: e.host, channelId: e.channel, amount: BigInt(e.amount) });
    case 'claimed_unbooked': return to.claimedUnbooked({ hostId: e.host, channelId: e.channel, amount: BigInt(e.amount), upTo: BigInt(e.upTo), event: e.n, at: e.at });
    case 'payout_sent': return to.paid({ address: e.address, amount: BigInt(e.amount), payoutId: e.payout });
    case 'payout_held': return to.held({ address: e.address, reason: e.reason });
    case 'payout_released': return to.released({ address: e.address, reason: e.reason });
    case 'home_bound': return to.homeBound({ homeId: e.home, ...(e.address === undefined ? {} : { address: e.address }) });
  }
}

/** Books in the door's records what the key program wrote and no door has booked yet. Returns how many. For the TypeScript door, at its start. */
export function bookLeftOver(dataDir: string, to: KeyEvents): number {
  const at = bookedUpTo(dataDir);
  const left = readEvents(dataDir).events.filter((e) => e.n > at);
  const file = join(dataDir, EVENTS_AT_FILE);
  for (const e of left) {
    // Booked first: one that is booked again after a stop between the two changes nothing.
    tell(e, to);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(`${file}.tmp`, 'w', 0o600);
    try {
      writeSync(fd, String(e.n));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(`${file}.tmp`, file);
  }
  return left.length;
}
