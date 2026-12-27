import { classifyLead, compose } from './compose.js';
import { buildFactSheet, type FactSheet } from './facts.js';
import { alertHourly, blocked, loadFiles } from './loops.js';
import { countAttempt, MAX_ATTEMPTS, tell } from './publish.js';
import { liveBounties, preFilter, type LoopDeps } from './replies.js';
import type { SocialState } from './state.js';
import { costOf, XError, type Mention, type XClient } from './x.js';

export const LEADS_TICK_MS = 10 * 60_000;
export const LEAD_MAX_AGE_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;
/** X's smallest search page: a search is only made when the day's read budget can cover a full one. */
const PAGE = 10;

export type LeadsDeps = Omit<LoopDeps, 'x'> & { x: LoopDeps['x'] & Pick<XClient, 'search'> };

const bare = (h: string): string => String(h ?? '').trim().replace(/^@+/, '').toLowerCase();
const idNum = (id: string): bigint => (/^\d+$/.test(id) ? BigInt(id) : -1n);
const msg = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 200);

/**
 * Recent search only reaches back 7 days, and X refuses a `since_id` older than that with a 400. A quiet query never
 * moves its cursor, so it ages into that refusal; then the query is read again with no cursor (its last 7 days).
 */
async function searchFrom(
  x: LeadsDeps['x'],
  query: string,
  sinceId: string | undefined,
): Promise<{ posts: Mention[]; newestId?: string; cursorRefused: boolean }> {
  try {
    return { ...(await x.search(query, sinceId)), cursorRefused: false };
  } catch (e) {
    if (!sinceId || !(e instanceof XError) || e.status !== 400 || !/since_id/.test(e.message)) throw e;
    return { ...(await x.search(query, undefined)), cursorRefused: true };
  }
}

/** X's own compose page, opened as a reply to `postId` with `text` filled in. Drew posts it himself, by hand. */
export function intentUrl(postId: string, text: string): string {
  return `https://x.com/intent/post?in_reply_to=${encodeURIComponent(postId)}&text=${encodeURIComponent(text)}`;
}

/** What Drew gets: the stranger's post, the draft, and the link that opens X with the reply filled in. */
export function leadMessage(query: string, post: Mention, draft: string): string {
  return [
    `lead (search: ${query})`,
    `@${post.authorHandle}: ${post.text.replace(/\s+/g, ' ').slice(0, 300)}`,
    `https://x.com/i/status/${post.id}`,
    '',
    'draft reply:',
    draft,
    '',
    'To post it yourself, open this (logged in as the Charter account) and press Post:',
    intentUrl(post.id, draft),
  ].join('\n');
}

/** Why a found post is not even judged, or undefined. All in code, before any model call. */
export function leadGate(
  p: Mention,
  s: SocialState,
  ctx: { selfId: string; blocklist: Set<string>; banned: readonly string[]; now: number },
): string | undefined {
  if (!p.id || !p.authorId) return 'incomplete post';
  if (p.authorId === ctx.selfId) return 'self';
  const handle = bare(p.authorHandle);
  if (!handle) return 'no author handle';
  if (ctx.blocklist.has(handle)) return 'blocklisted author';
  if (ctx.banned.some((w) => w.trim() && handle.includes(w.trim().toLowerCase()))) return 'banned word in handle';
  if (!Number.isFinite(p.createdAt) || ctx.now - p.createdAt > LEAD_MAX_AGE_MS) return 'too old';
  if (s.leads.authors.includes(p.authorId)) return 'author already sent as a lead';
  return undefined;
}

/**
 * Every 10 minutes, acting once every `everyHours` (leads.json; no file, no loop). It only reads X and writes to
 * Drew: for each search query it reads the posts newer than the query's cursor (each charged as a read, within the
 * day's read budget), drops what the gate and the pre-filter refuse, asks the checker model whether the author is
 * looking for somewhere to run an agent, drafts a reply through the usual writer, lint and fact check, and sends
 * Drew the post, the draft and a link that opens X with the reply filled in. It never posts: X's API refuses a
 * reply to someone who has not mentioned or quoted the account, and an automated reply to a keyword search is
 * against X's automation rules. Paused, a dead kill switch or a cap: no read, and the run waits.
 */
export async function leadsTick(deps: LeadsDeps): Promise<void> {
  const now = deps.now();
  const files = await loadFiles(deps, now);
  const cfg = files?.leads;
  if (!files || !cfg || cfg.queries.length === 0) return;

  const last = deps.state.get().leads.lastRunAt;
  if (last !== undefined && now - last >= 0 && now - last < cfg.everyHours * HOUR_MS) return;
  if (await blocked(deps, now)) return;

  let facts: FactSheet;
  try {
    const src = deps.sources();
    if ('error' in src) throw new Error(`sources: ${src.error}`);
    const offers = await deps.offers();
    const excludePayers = new Set([...deps.cfg.firstParty, ...deps.cfg.probes]);
    facts = buildFactSheet({ src, offers, factsMd: files.factsMd, optins: files.optins, siteUrl: deps.cfg.siteUrl, now, excludePayers, floors: deps.cfg.floors, bounties: await liveBounties(deps, files.factsMd) });
  } catch (e) {
    await alertHourly(deps, 'leads_facts', `leads wait: no fact sheet: ${msg(e)}`, now);
    return;
  }
  // The slot is spent only once the facts loaded: a failed facts load leaves
  // lastRunAt unset, so the next tick retries instead of waiting out everyHours.
  deps.state.update((s) => void (s.leads.lastRunAt = now));

  const skip = (p: Mention, reason: string): void => {
    deps.state.update((s) => void s.log.push({ at: now, kind: 'skip', text: `lead ${p.id}: ${reason}`, id: p.id }));
  };

  let searched = false;
  for (const query of cfg.queries) {
    const st = deps.state.get();
    if (st.leads.sentToday >= cfg.maxPerDay || st.leads.readsToday + PAGE > cfg.maxReadsPerDay) return;
    if (await blocked(deps, deps.now())) return;

    let r: Awaited<ReturnType<typeof searchFrom>>;
    try {
      r = await searchFrom(deps.x, query, st.leads.cursors[query]);
    } catch (e) {
      // No query read yet: the run never happened, so its slot is not spent either (as with a facts
      // failure above) and the next tick retries. Once a search has answered, the run stands.
      if (!searched) {
        deps.state.update((s) => {
          if (last === undefined) delete s.leads.lastRunAt;
          else s.leads.lastRunAt = last;
        });
      }
      throw e;
    }
    searched = true;
    const posts = [...r.posts].sort((a, b) => (idNum(a.id) < idNum(b.id) ? -1 : 1));
    const newest = r.newestId ?? posts[posts.length - 1]?.id;
    deps.state.update((s) => {
      s.spendUsdToday += costOf('read', { count: r.posts.length });
      s.leads.readsToday += r.posts.length;
      // The cursor is not moved to the page's newest id here: it advances below, one post at a time, only past a
      // post with a terminal outcome, so a post a transient model failure left undecided is read again next run.
      // A refused (too-old) cursor is still forgotten up front; handled posts set it again.
      if (r.cursorRefused) delete s.leads.cursors[query];
      // A query taken out of leads.json loses its cursor.
      for (const q of Object.keys(s.leads.cursors)) if (!cfg.queries.includes(q)) delete s.leads.cursors[q];
    });
    /** This post is settled: the next search starts after it. */
    const advance = (p: Mention): void => {
      if (/^\d+$/.test(p.id)) deps.state.update((s) => void (s.leads.cursors[query] = p.id));
    };
    /**
     * A model call threw, so nothing was decided about this post. Below MAX_ATTEMPTS the run stops with the cursor
     * before it and the next run tries again; at MAX_ATTEMPTS the post is given up and the cursor moves past it.
     * Returns true when the run must stop.
     */
    const transient = (p: Mention, reason: string): boolean => {
      const tries = countAttempt(deps.state, `lead:${p.id}`);
      if (tries < MAX_ATTEMPTS) {
        deps.state.update((s) => void s.log.push({ at: now, kind: 'error', text: `lead ${p.id}: try ${tries} of ${MAX_ATTEMPTS}: ${reason}`, id: p.id }));
        return true;
      }
      skip(p, `gave up after ${MAX_ATTEMPTS} attempts: ${reason}`);
      advance(p);
      return false;
    };

    for (const p of posts) {
      const s = deps.state.get();
      if (s.leads.sentToday >= cfg.maxPerDay) return;
      const refused = leadGate(p, s, { selfId: deps.cfg.x.userId, blocklist: files.blocklist, banned: files.rules.banned, now }) ?? preFilter(p.text, files.rules);
      if (refused) {
        skip(p, refused);
        advance(p);
        continue;
      }
      if (await blocked(deps, deps.now())) return;
      // The attempt count belongs to the post, but advance() only moves this query's cursor: a second query
      // matching a post already given up under another query must not judge it a fourth time.
      if ((s.attempts[`lead:${p.id}`] ?? 0) >= MAX_ATTEMPTS) {
        advance(p);
        continue;
      }

      const input = { text: p.text, authorHandle: p.authorHandle };
      let failed: string | undefined;
      let failedTransient = false;
      const isLead = await classifyLead(deps.model, deps.cfg.gemini.modelCheck, input, (reason, isTransient) => {
        failed = reason;
        failedTransient = isTransient === true;
      });
      if (failed) {
        // A judge call that threw is not a verdict: retry the post on a later run, up to MAX_ATTEMPTS.
        if (failedTransient) {
          if (transient(p, failed)) return;
          continue;
        }
        skip(p, failed);
        // The day's Gemini budget is gone: nothing more can be judged today, and the cursor stays before this post.
        if (failed.endsWith('gemini cap')) return;
        advance(p);
        continue;
      }
      if (!isLead) {
        // The text is kept so Drew can see what the judge turns down and tune leads.json.
        skip(p, `not a lead: @${bare(p.authorHandle)}: ${p.text.replace(/\s+/g, ' ').slice(0, 160)}`);
        advance(p);
        continue;
      }

      const composed = await compose(
        { model: deps.model, writeModel: deps.cfg.gemini.modelWrite, checkModel: deps.cfg.gemini.modelCheck, files, siteHost: deps.cfg.siteUrl },
        { facts, task: 'lead', brief: LEAD_BRIEF, mention: input },
      );
      if ('dropped' in composed) {
        const reasons = composed.dropped.join('; ');
        // A writer or checker call that threw is not a verdict on the draft: retry later, up to MAX_ATTEMPTS.
        if (composed.transient) {
          if (transient(p, `draft dropped: ${reasons}`)) return;
          continue;
        }
        skip(p, `draft dropped: ${reasons}`);
        if (composed.dropped.some((d) => d.endsWith('gemini cap'))) return;
        advance(p);
        continue;
      }

      // The author is recorded before the send, so a Telegram failure can never lead to a second pitch.
      deps.state.update((x) => {
        x.leads.authors.push(p.authorId);
        x.leads.sentToday += 1;
        x.log.push({ at: now, kind: 'lead', text: `@${bare(p.authorHandle)}: ${composed.text}`, id: p.id });
      });
      await tell(deps.tg, leadMessage(query, p, composed.text));
      advance(p);
    }
    // The whole page was handled: the cursor ends at the page's newest id, past any post the gate never saw.
    if (newest) deps.state.update((s) => void (s.leads.cursors[query] = newest));
  }
}

/** Trusted text written by code. */
const LEAD_BRIEF =
  'A stranger posted that they are looking for somewhere to run an AI agent. Draft a reply that Drew may post by hand. Say what Charter is, what a home costs, that it needs no signup if a fact says so, and give the site link.';
