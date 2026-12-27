import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { rangeFields, rangeVerdict, type RangeAnswer, type RangeQuestion } from './tick-range-rule.js';

/** One tick a host may be paid for. */
export interface TickId {
  lease: string;
  index: number;
}

/** A voucher about to be signed for a tick. Every number is in micro-USDC. */
export interface TickVoucher {
  /** The tick price the door agreed to. */
  price: bigint;
  /** What the channel record says is charged: `voucher` less what the host asks. */
  charged: bigint;
  /** The highest voucher booked as spent without an answer, or 0. */
  unanswered: bigint;
  voucher: bigint;
}

type Range = [from: string, to: string];
interface Channel {
  /** The most any voucher here was signed on top of: at or below it, a range keeps its owner. */
  charged: string;
  /** Per lease, its last tick and the parts of the channel's total signed for that tick. */
  leases: Record<string, { index: number; ranges: Range[] }>;
}

const size = (rs: Range[]): bigint => rs.reduce((sum, [a, b]) => sum + BigInt(b) - BigInt(a), 0n);

/** `rs` without (from, to]. */
function without(rs: Range[], from: bigint, to: bigint): Range[] {
  return rs.flatMap(([x, y]) => {
    const [a, b] = [BigInt(x), BigInt(y)];
    const low: Range[] = a < from ? [[x, String(b < from ? b : from)]] : [];
    const high: Range[] = b > to ? [[String(a > to ? a : to), y]] : [];
    return [...low, ...high];
  });
}

/** A tick's parts by where they start. The rule wants them in order; a book written before it was a function may not have them so. */
const sorted = (rs: Range[]): Range[] => [...rs].sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));

/** The question `rangeVerdict` is asked about one more voucher for `tick` on `channelId`. Throws when the file holds what is not a number. */
function questionOf(all: Record<string, Channel>, channelId: string, tick: TickId, v: TickVoucher): RangeQuestion {
  const ch = Object.hasOwn(all, channelId) ? all[channelId]! : { charged: '0', leases: {} };
  const last = Object.hasOwn(ch.leases, tick.lease) ? ch.leases[tick.lease] : undefined;
  let elsewhere = 0n;
  let late: 0n | 1n = 0n;
  for (const other of Object.values(all)) {
    const l = Object.hasOwn(other.leases, tick.lease) ? other.leases[tick.lease]! : undefined;
    // The door pays a lease's ticks in order, so an earlier one is over.
    if (l && tick.index < l.index) late = 1n;
    if (l && l !== last && l.index === tick.index) elsewhere += size(l.ranges);
  }
  let floor = BigInt(ch.charged);
  for (const n of [v.charged, v.unanswered]) if (n > floor) floor = n;
  const parts = last && last.index === tick.index ? last.ranges : [];
  return { price: v.price, elsewhere, floor, voucher: v.voucher, late, mine: sorted(parts).map(([a, b]) => [BigInt(a), BigInt(b)] as const) };
}

/**
 * The decision as it was made before `rangeVerdict` existed: no limit on parts, any order, and step for step in the same order,
 * so a damaged file is refused or throws exactly where it did. Undefined: refused. Else the tick's parts once it is signed.
 */
function decideBefore(all: Record<string, Channel>, channelId: string, tick: TickId, v: TickVoucher): { floor: bigint; next: Range[] } | undefined {
  const ch = Object.hasOwn(all, channelId) ? all[channelId]! : { charged: '0', leases: {} };
  const last = Object.hasOwn(ch.leases, tick.lease) ? ch.leases[tick.lease] : undefined;
  let elsewhere = 0n;
  for (const other of Object.values(all)) {
    const l = Object.hasOwn(other.leases, tick.lease) ? other.leases[tick.lease]! : undefined;
    // The door pays a lease's ticks in order, so an earlier one is over.
    if (l && tick.index < l.index) return undefined;
    if (l && l !== last && l.index === tick.index) elsewhere += size(l.ranges);
  }
  let floor = BigInt(ch.charged);
  for (const n of [v.charged, v.unanswered]) if (n > floor) floor = n;
  const mine = last && last.index === tick.index ? last.ranges : [];
  const next = v.voucher > floor ? [...without(mine, floor, v.voucher), [String(floor), String(v.voucher)] as Range] : mine;
  return elsewhere + size(next) > v.price ? undefined : { floor, next };
}

/** What the book decides: by `rangeVerdict` when `strict` (CHARTER_CORE_RANGES=on), else as it did before. */
export interface RangeCheck {
  /** Absent only when not strict, and the file holds what no question can be built from: the book's own decision stands. */
  question?: RangeQuestion;
  /** `rangeVerdict`'s answer to it. */
  answer?: RangeAnswer;
  /** Whether the voucher may be signed and written down. */
  allows: boolean;
}

/** Strict: `rangeVerdict` decides. */
function strictly(question: RangeQuestion): RangeCheck & Required<Pick<RangeCheck, 'question' | 'answer'>> {
  const answer = rangeVerdict(question);
  return { question, answer, allows: 'take' in answer };
}

/** Not strict: the question and `rangeVerdict`'s answer, for the shadow record alone. Never throws. */
function asked(all: Record<string, Channel>, channelId: string, tick: TickId, v: TickVoucher): Pick<RangeCheck, 'question' | 'answer'> {
  try {
    const question = questionOf(all, channelId, tick, v);
    return { question, answer: rangeVerdict(question) };
  } catch {
    return {};
  }
}

/**
 * Which tick each part of each of a host's channels was signed for, on disk. `tickVoucher` holds one attempt at a tick
 * to one price; this holds all of them together, across door restarts and whatever the channel record is moved to
 * in between: no tick ever owns more than its price over all the host's channels, and everything signed is owned by one
 * tick. So a host is never signed for more than one price for each tick it was asked for.
 *
 * A part signed for a tick and not charged moves to the next tick signed for it: only one of them can be charged.
 *
 * The same decision is `rangeVerdict` (kind 2 of charter-core), which also refuses more than MAX_RANGES parts for one tick,
 * or parts out of order. It decides only when `strict` (CHARTER_CORE_RANGES=on). Otherwise the book decides as it did before
 * the rule was a function, and `check` says where `rangeVerdict` would answer otherwise.
 */
export class TickRanges {
  constructor(
    private readonly file: string,
    private readonly o: { strict?: boolean } = {},
  ) {}

  /** Whether `take` would allow it. Changes nothing. */
  may(channelId: string, tick: TickId, v: TickVoucher): boolean {
    return this.check(channelId, tick, v).allows;
  }

  /** Writes down that `v` is signed for `tick`, or returns false: the tick has had its price. Throws when the disk fails: sign nothing then. */
  take(channelId: string, tick: TickId, v: TickVoucher): boolean {
    return this.record(channelId, tick, v).allows;
  }

  /** What the book decides for `v`, with the question `rangeVerdict` is asked and its answer. Changes nothing. */
  check(channelId: string, tick: TickId, v: TickVoucher): RangeCheck {
    const all = this.read();
    if (this.o.strict) return strictly(questionOf(all, channelId, tick, v));
    return { ...asked(all, channelId, tick, v), allows: decideBefore(all, channelId, tick, v) !== undefined };
  }

  /**
   * As `take`, with the whole check. With `agreed`, the question asked first (of charter-core in charge): a file that
   * says otherwise now throws, and nothing is written.
   */
  record(channelId: string, tick: TickId, v: TickVoucher, agreed?: RangeQuestion): RangeCheck {
    const all = this.read();
    if (!this.o.strict) {
      const before = decideBefore(all, channelId, tick, v);
      const told = { ...asked(all, channelId, tick, v), allows: before !== undefined };
      if (before) this.write(all, channelId, tick, v, before.floor, before.next);
      return told;
    }
    const question = questionOf(all, channelId, tick, v);
    if (agreed && rangeFields(agreed).join(' ') !== rangeFields(question).join(' ')) throw new Error(`the tick records of channel ${channelId} changed while the voucher was checked`);
    const told = strictly(question);
    if (!told.allows) return told;
    const { floor, voucher } = question;
    // Strict, the parts are kept in order; otherwise exactly as before.
    const mine: Range[] = question.mine.map(([a, b]) => [String(a), String(b)]);
    this.write(all, channelId, tick, v, floor, sorted(voucher > floor ? [...without(mine, floor, voucher), [String(floor), String(voucher)]] : mine));
    return told;
  }

  /** The parts signed for `tick`, by channel, as `[from, to]`. */
  partsOf(tick: TickId): Map<string, Array<readonly [from: bigint, to: bigint]>> {
    const out = new Map<string, Array<readonly [bigint, bigint]>>();
    for (const [channelId, ch] of Object.entries(this.read())) {
      const l = Object.hasOwn(ch.leases, tick.lease) ? ch.leases[tick.lease]! : undefined;
      if (l && l.index === tick.index && l.ranges.length > 0) out.set(channelId, l.ranges.map(([a, b]) => [BigInt(a), BigInt(b)] as const));
    }
    return out;
  }

  /** Each lease's last tick with a part signed on this channel, and those parts. */
  signedOn(channelId: string): Array<[tick: TickId, parts: Array<readonly [from: bigint, to: bigint]>]> {
    const all = this.read();
    if (!Object.hasOwn(all, channelId)) return [];
    return Object.entries(all[channelId]!.leases).flatMap(([lease, l]): Array<[TickId, Array<readonly [bigint, bigint]>]> => (
      l.ranges.length > 0 ? [[{ lease, index: l.index }, l.ranges.map(([a, b]) => [BigInt(a), BigInt(b)] as const)]] : []));
  }

  /** The highest total signed on each channel, as far as the book still has it. */
  tops(): Map<string, bigint> {
    const out = new Map<string, bigint>();
    for (const [channelId, ch] of Object.entries(this.read())) {
      let top = BigInt(ch.charged);
      for (const l of Object.values(ch.leases)) for (const [, b] of l.ranges) if (BigInt(b) > top) top = BigInt(b);
      out.set(channelId, top);
    }
    return out;
  }

  private write(all: Record<string, Channel>, channelId: string, tick: TickId, v: TickVoucher, floor: bigint, next: Range[]): void {
    const ch = Object.hasOwn(all, channelId) ? all[channelId]! : { charged: '0', leases: {} };
    if (v.voucher > floor) for (const l of Object.values(ch.leases)) l.ranges = without(l.ranges, floor, v.voucher);
    ch.leases[tick.lease] = { index: tick.index, ranges: next };
    if (v.charged > BigInt(ch.charged)) ch.charged = String(v.charged);
    all[channelId] = ch;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(all), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  private read(): Record<string, Channel> {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
    return JSON.parse(raw) as Record<string, Channel>;
  }
}
