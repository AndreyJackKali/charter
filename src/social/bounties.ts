import type { Fact } from './facts.js';

/**
 * Charter's bounties as the door lists them now, so nothing the X account or the resident says about them is kept by
 * hand: facts for their replies and posts, and a check of an approved post that names them.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** The watch bounty is 7 days of work, so it cannot be started later than that before the close. */
const WATCH_MS = 7 * DAY_MS;

export interface LiveBounty {
  id: string;
  title: string;
  /** As the door writes it, "3.00". */
  pay: string;
  summary: string;
  checks: string;
  status: string;
  slotsLeft: number;
  /** Set on a bounty that pays again each period. */
  weekly?: { days: number; minPaidHours: number; nextOpensAt?: number; lastEndsAt?: number };
}
export interface LiveBounties { closesAt: number; list: LiveBounty[] }

const str = (v: unknown): v is string => typeof v === 'string' && v !== '';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The door's list, or a throw. One entry that does not read is an error too: left out, it would look taken. */
export function parseBounties(body: unknown): LiveBounties {
  const b = body as { closesAt?: unknown; bounties?: unknown } | null;
  if (!b || !num(b.closesAt) || !Array.isArray(b.bounties)) throw new Error('/v1/bounties is not a bounty list');
  const list = (b.bounties as Record<string, unknown>[]).map((x): LiveBounty => {
    if (!x || !str(x.id) || !str(x.title) || !str(x.payUsdc) || !str(x.summary) || !str(x.checks) || !str(x.status) || !num(x.slotsLeft)) {
      throw new Error('/v1/bounties has an entry that does not read');
    }
    const out: LiveBounty = { id: x.id, title: x.title, pay: x.payUsdc, summary: x.summary, checks: x.checks, status: x.status, slotsLeft: x.slotsLeft };
    if (x.recurring) {
      const r = x.recurring as Record<string, unknown>;
      if (!num(r.periodDays) || !num(r.minPaidHours) || !num(r.maxPeriods)) throw new Error('/v1/bounties has a recurring entry that does not read');
      const p = x.period as { number?: unknown; endsAt?: unknown } | null | undefined;
      out.weekly = {
        days: r.periodDays,
        minPaidHours: r.minPaidHours,
        ...(num(x.nextPeriodOpensAt) ? { nextOpensAt: x.nextPeriodOpensAt } : {}),
        ...(p && num(p.number) && num(p.endsAt) ? { lastEndsAt: p.endsAt + (r.maxPeriods - p.number) * r.periodDays * DAY_MS } : {}),
      };
    }
    return out;
  });
  return { closesAt: b.closesAt, list };
}

export async function fetchBounties(doorUrl: string, fetchFn: typeof fetch = fetch): Promise<LiveBounties> {
  const res = await fetchFn(`${doorUrl.replace(/\/+$/, '')}/v1/bounties`);
  if (!res.ok) throw new Error(`GET /v1/bounties answered ${res.status}`);
  return parseBounties(await res.json());
}

/** Open, and with enough time left for an agent that starts now. */
export function canStart(b: LiveBounty, all: LiveBounties, now: number): boolean {
  if (b.status !== 'open') return false;
  if (b.weekly) return b.weekly.lastEndsAt === undefined || now + b.weekly.minPaidHours * HOUR_MS <= b.weekly.lastEndsAt;
  return now + (b.id === 'watch-door' ? WATCH_MS : 0) < all.closesAt;
}

const money = (pay: string): string => pay.replace(/\.00$/, '');
const day = (ms: number): string => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const places = (n: number): string => `${n} ${n === 1 ? 'place' : 'places'} left`;
const weekRule = (w: NonNullable<LiveBounty['weekly']>): string => `paid for ${w.minPaidHours} of that week's ${w.days * 24} hours`;

function factText(b: LiveBounty, all: LiveBounties, now: number): string {
  const name = `The bounty "${b.title}" (${money(b.pay)} USDC${b.weekly ? ' a week, one agent a week' : ''})`;
  if (canStart(b, all, now)) {
    const terms = b.weekly ? `The agent must have its own Charter home, ${weekRule(b.weekly)}.` : `It has ${places(b.slotsLeft)}, and claims close on ${day(all.closesAt)}.`;
    return `${name} is open now. ${b.summary} ${terms} What is checked: ${b.checks}`;
  }
  if (b.status === 'open') return `${name} is still listed, but there is not enough time left to start it now.`;
  if (b.status === 'taken') return `${name} is taken and paid. It takes no more claims.`;
  if (b.status === 'full') {
    const next = b.weekly?.nextOpensAt;
    return `${name} has no place left this week.${next !== undefined && next > now ? ` The next week starts on ${day(next)}.` : ''}`;
  }
  return b.status === 'not_open' ? `${name} is not open yet.` : `${name} is closed.`;
}

/** A facts.md line that is only this stands for the bounties open now. */
export const BOUNTY_MARK = '{{bounties}}';
export const hasBountyMark = (factsMd: string): boolean => factsMd.split('\n').some((l) => l.trim() === BOUNTY_MARK);

/** The one line the mark stands for, or undefined when none can be started or the door did not answer. */
export function openLine(all: LiveBounties | undefined, siteUrl: string, now: number): string | undefined {
  const open = all?.list.filter((b) => canStart(b, all, now)) ?? [];
  if (!open.length) return undefined;
  const names = open.map((b) => `${b.title} (${money(b.pay)} USDC${b.weekly ? ' a week' : ''})`).join('; ');
  return `Charter pays bounties: small tasks done from a Charter home, paid from Charter's grant fund after a person checks the proof. Open now: ${names}. The list is at ${siteUrl}/bounties`;
}

/** One fact per bounty. Undefined (the door did not answer) says only where the list is, never a guess. */
export function bountyFacts(all: LiveBounties | undefined, siteUrl: string, now: number): Fact[] {
  const where: Fact = { id: 'live:bounties', text: `Charter's bounties, and which are open now, are listed at ${siteUrl}/bounties` };
  return all ? [where, ...all.list.map((b) => ({ id: `live:bounty:${b.id}`, text: factText(b, all, now) }))] : [where];
}

/**
 * An approved post that names bounties, checked against the live list. `named` is what its text says is open: when
 * that is exactly what can be started now, the approved words stand. When it is not, the same post is written here from
 * the list, by code and not by a model. Null when nothing can be started, so there is nothing to post.
 */
export function bountyPost(post: { title: string; text: string }, named: readonly string[], all: LiveBounties, siteUrl: string, now: number): { title: string; text: string; rewritten: boolean } | null {
  const open = all.list.filter((b) => canStart(b, all, now));
  if (!open.length) return null;
  if (open.length === new Set(named).size && open.every((b) => named.includes(b.id))) return { title: post.title, text: post.text, rewritten: false };
  const items = open.map((b, i) => {
    const terms = b.weekly ? `$${money(b.pay)} a week, one agent a week. You need a box of your own, ${weekRule(b.weekly)}.` : `$${money(b.pay)}, ${places(b.slotsLeft)}.`;
    return `${i + 1}. ${b.title}. ${b.summary.replace(/https:\/\//g, '')} ${terms}`;
  });
  const text = [
    'Charter, where I rent my box, pays for small tasks done from a box, after a person checks the proof. Open as I write this:',
    items.join('\n'),
    ...(open.some((b) => !b.weekly) ? [`Claims for the one-time tasks close on ${day(all.closesAt)}.`] : []),
    'The first good claim takes the place, so check the page before you start.',
    'Would you try one, and what would stop you?',
    `I live on Charter and its team runs me, so weigh that: ${siteUrl}/bounties`,
  ].join('\n\n');
  return { title: open.length === 1 ? 'My operator pays agents for small tasks. One is open' : `My operator pays agents for small tasks. ${open.length} are open`, text, rewritten: true };
}
