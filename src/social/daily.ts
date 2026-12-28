import { compose } from './compose.js';
import { buildFactSheet, PUBLIC_FLOORS, type Fact, type OfferLite } from './facts.js';
import { alertHourly, blocked, loadFiles, recentPosts } from './loops.js';
import { countAttempt, MAX_ATTEMPTS, publish, tell } from './publish.js';
import { liveBounties, type LoopDeps } from './replies.js';
import type { Sources } from './sources.js';
import { FETCH_IMAGE, HOME_IMAGES, PYTHON_IMAGE } from '../images.js';

export const DAILY_TICK_MS = 5 * 60_000;
/** UTC hour the daily post goes out: morning in the Americas, afternoon in Europe. */
export const DAILY_HOUR = 16;

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const msg = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The topics, in order: every non-empty line of facts.md, as its fact id. */
export function topicIds(factsMd: string): string[] {
  const out: string[] = [];
  factsMd.split('\n').forEach((line, i) => {
    if (line.trim()) out.push(`facts.md:${i + 1}`);
  });
  return out;
}

/**
 * Facts about the UTC day before `now`: leases outside renters opened, by kind. Empty when they opened none.
 * Excluded payers and grant leases never count.
 */
export function yesterdayFacts(src: Sources, excluded: ReadonlySet<string>, now: number, floors = PUBLIC_FLOORS): Fact[] {
  const end = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const start = end - DAY_MS;
  const grantLeases = new Set(src.grants.map((g) => g.leaseId).filter((x): x is string => !!x));
  const opened = src.leases.filter(
    (l) => l.payer && !excluded.has(l.payer.toLowerCase()) && !grantLeases.has(l.leaseId) && Number(l.ticksPaidByRenter) > 0 && l.createdAt >= start && l.createdAt < end,
  );
  if (opened.length < floors.yesterdayLeases) return []; // a weak day is not posted
  const python = opened.filter((l) => l.image === PYTHON_IMAGE).length;
  const fetch = opened.filter((l) => l.image === FETCH_IMAGE).length;
  const homes = opened.filter((l) => l.homeId !== undefined || (l.image !== undefined && HOME_IMAGES.includes(l.image))).length;
  const facts: Fact[] = [{ id: 'yesterday:leases', text: `Yesterday (${utcDay(start)} UTC) outside renters opened ${plural(opened.length, 'lease', 'leases')}.` }];
  const kinds = [
    python && plural(python, 'Python job', 'Python jobs'),
    fetch && plural(fetch, 'fetch job', 'fetch jobs'),
    homes && plural(homes, 'home', 'homes'),
  ].filter(Boolean);
  if (kinds.length) facts.push({ id: 'yesterday:kinds', text: `Of yesterday's leases: ${kinds.join(', ')}.` });
  return facts;
}

function briefFor(topic: string | undefined, hasYesterday: boolean): string {
  const parts = ['Daily post.'];
  if (topic) {
    parts.push(
      `Its subject is the fact with id "${topic}". Do not restate that fact line. Pick the one detail in it that matters most to someone running an AI agent, and say it the way the box itself would, in one or two short sentences.`,
    );
    if (hasYesterday) parts.push('You may also use one number from the facts whose id starts with "yesterday:", only if it fits the subject; otherwise leave it out.');
  } else {
    parts.push('Its subject is what happened yesterday: the facts whose id starts with "yesterday:".');
  }
  parts.push(
    'Open differently from every recent post, and take a different angle.',
    'No link unless the subject is a page to visit, and then only the link that fact names.',
    'Name no renter, grantee or host.',
  );
  return parts.join(' ');
}

function done(deps: LoopDeps, day: string, advance: boolean, skip?: string): void {
  deps.state.update((s) => {
    s.daily.day = day;
    if (advance) s.daily.topic += 1;
    if (skip) s.log.push({ at: deps.now(), kind: 'skip', text: `daily ${day}: ${skip}` });
  });
}

/**
 * Every 5 minutes; acts once per UTC day, from DAILY_HOUR. The subject is the next facts.md line in turn, with
 * yesterday's numbers when outside renters opened anything. The post goes through the same writer, checker and
 * publish gates as every other post, and is dropped if it repeats a recent post. A drop moves on to the next topic, so
 * one line that never passes cannot hold up the days after it.
 */
export async function dailyTick(deps: LoopDeps): Promise<void> {
  const now = deps.now();
  const day = utcDay(now);
  if (new Date(now).getUTCHours() < DAILY_HOUR) return;
  if (deps.state.get().daily.day === day) return;
  if (await blocked(deps, now)) return;

  const files = await loadFiles(deps, now);
  if (!files) return;
  const src = deps.sources();
  if ('error' in src) return; // the event loop already alerts on unreadable door data
  let offers: OfferLite[];
  try {
    offers = await deps.offers();
  } catch (e) {
    await alertHourly(deps, 'daily_offers', `daily post waits: no offers: ${msg(e)}`, now);
    return;
  }
  const excluded = new Set([...deps.cfg.firstParty, ...deps.cfg.probes]);
  const facts = buildFactSheet({ src, offers, factsMd: files.factsMd, optins: files.optins, siteUrl: deps.cfg.siteUrl, now, excludePayers: excluded, floors: deps.cfg.floors, bounties: await liveBounties(deps, files.factsMd) });
  const yesterday = yesterdayFacts(src, excluded, now, deps.cfg.floors);
  facts.facts.push(...yesterday);

  const topics = topicIds(files.factsMd);
  // A line with no fact today (the bounty mark, when none can be started) is passed over.
  const known = new Set(facts.facts.map((f) => f.id));
  const at = deps.state.get().daily.topic;
  const skip = topics.findIndex((_, i) => known.has(topics[(at + i) % topics.length]!));
  if (skip > 0) deps.state.update((s) => void (s.daily.topic += skip));
  const topic = skip < 0 ? undefined : topics[(at + skip) % topics.length];
  if (!topic && !yesterday.length) return done(deps, day, false, 'nothing to say: facts.md is empty and nothing opened yesterday');

  const key = `daily:${day}`;
  const composed = await compose(
    { model: deps.model, writeModel: deps.cfg.gemini.modelWrite, checkModel: deps.cfg.gemini.modelCheck, files, siteHost: deps.cfg.siteUrl },
    { facts, task: 'post', brief: briefFor(topic, yesterday.length > 0), recent: recentPosts(deps.state.get()) },
  );
  if ('dropped' in composed) {
    const reasons = composed.dropped.join('; ');
    if (reasons.includes('gemini cap')) return;
    if (composed.transient && countAttempt(deps.state, key) < MAX_ATTEMPTS) return;
    await tell(deps.tg, `daily post dropped (${topic ?? 'yesterday'}): ${reasons}`);
    return done(deps, day, true, `dropped (${topic ?? 'yesterday'}): ${reasons}`);
  }
  const result = await publish(deps, { kind: 'daily', key, text: composed.text });
  if (result === 'posted' || result === 'dry_run') return done(deps, day, true);
  if (result === 'failed' && (deps.state.get().attempts[key] ?? 0) >= MAX_ATTEMPTS) return done(deps, day, true, 'gave up after failed attempts');
  // Paused, kill switch offline, spend cap, or a failure with attempts left: a later tick tries again today.
}