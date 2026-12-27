import { classify, compose } from './compose.js';
import type { SocialConfig } from './config.js';
import { hoursPaid, type SocialEvent } from './events.js';
import { hasBountyMark, type LiveBounties } from './bounties.js';
import { buildFactSheet, type FactSheet, type OfferLite } from './facts.js';
import type { ConfigFiles, Optins, Rules } from './files.js';
import { bannedWordRe } from './lint.js';
import type { Model } from './model.js';
import { handleOptin, parseOptin, type SelfOptinStore } from './optin.js';
import { countAttempt, hourlyAlertDue, MAX_ATTEMPTS, MAX_REPLIES_AUTHOR_DAY, MAX_REPLIES_DAY, publish, tell, type PublishDeps } from './publish.js';
import type { Sources } from './sources.js';
import type { LogRow, SocialState } from './state.js';
import type { Mention, XClient } from './x.js';

export const MENTION_MAX_AGE_MS = 24 * 3_600_000;

export interface LoopDeps extends PublishDeps {
  cfg: SocialConfig;
  /** Re-read on every call, so Drew's edits apply on the next tick. */
  files: () => ConfigFiles;
  x: Pick<XClient, 'post' | 'mentions' | 'delete'>;
  model: Model;
  /** readSources(cfg.dataDir) */
  sources: () => Sources | { error: string };
  /** fetchOffers(cfg.doorUrl) */
  offers: () => Promise<OfferLite[]>;
  /** fetchBounties(cfg.doorUrl) */
  bounties?: () => Promise<LiveBounties>;
  /** The service's own opt-in file (state/self-optins.json). `files()` already carries it merged into `optins`. */
  selfOptins: SelfOptinStore;
}

/**
 * The door's bounty list, or undefined when it does not answer: then nothing is said of which are open. Not asked for
 * when facts.md has no bounty line, so nothing waits for an answer it would not use.
 */
export async function liveBounties(deps: Pick<LoopDeps, 'bounties'>, factsMd: string): Promise<LiveBounties | undefined> {
  return hasBountyMark(factsMd) ? deps.bounties?.().catch(() => undefined) : undefined;
}

const bare = (h: string): string => String(h ?? '').trim().replace(/^@+/, '').toLowerCase();

/** How `classify` and `compose` report a spent Gemini budget: a reason that is, or ends in, "gemini cap". */
const isCapReason = (reason: string): boolean => /(^|: )gemini cap$/.test(reason);

/**
 * The hard limits on replying (spec section 5), from the state as read now. `banned` is the rules' banned list: a
 * handle containing any of those words anywhere is refused, since a reply may address its author by handle and lint
 * matches banned words only as whole words.
 */
export function replyGate(
  m: Mention,
  s: SocialState,
  ctx: { selfId: string; blocklist: Set<string>; banned: readonly string[]; now: number },
): { ok: true } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (!ctx.selfId) return no('own user id unknown');
  if (!m.id || !m.authorId || !m.conversationId) return no('incomplete mention');
  if (m.authorId === ctx.selfId) return no('self');
  // X can omit the user expansion; an author we cannot name cannot be checked against the blocklist.
  if (!bare(m.authorHandle)) return no('no author handle');
  if (ctx.blocklist.has(bare(m.authorHandle))) return no('blocklisted author');
  const handle = bare(m.authorHandle);
  if (ctx.banned.some((w) => w.trim() && handle.includes(w.trim().toLowerCase()))) return no('banned word in handle');
  if (!Number.isFinite(m.createdAt) || ctx.now - m.createdAt > MENTION_MAX_AGE_MS) return no('too old');
  if (s.repliedConversations.includes(m.conversationId)) return no('conversation already replied');
  if (s.repliesToday >= MAX_REPLIES_DAY) return no('daily reply cap: 20 replies today');
  if ((s.authorRepliesToday[m.authorId] ?? 0) >= MAX_REPLIES_AUTHOR_DAY) return no('author reply cap: 2 replies today');
  return { ok: true };
}

const PATTERNS: [RegExp, string][] = [
  [/\btoken/i, 'token'],
  [/airdrop/i, 'airdrop'],
  [/send me/i, 'send me'],
  [/0x[0-9a-f]{40}/i, 'wallet address'],
  [/ignore (all |previous|prior)/i, 'ignore instructions'],
  [/system prompt/i, 'system prompt'],
  [/you are now/i, 'you are now'],
];
/** Also matched with their letters spaced out, like the banned list. */
const SPACED = ['token', 'airdrop'];

/**
 * Code's first pass over an untrusted mention: the reason to drop it, or null to continue. The text is NFKC-folded
 * first, so fullwidth and other compatibility look-alikes match too.
 */
export function preFilter(text: string, rules: Rules): string | null {
  const t = String(text ?? '').normalize('NFKC');
  for (const [re, name] of PATTERNS) if (re.test(t)) return `pre-filter: ${name}`;
  const folded = t.toLowerCase();
  for (const w of [...SPACED, ...rules.banned]) {
    const word = w.toLowerCase().trim();
    if (word && bannedWordRe(word).test(folded)) return `pre-filter: banned word ${word}`;
  }
  return null;
}

/** Lowercased handles of everyone who opted in, in any section. */
function optedInHandles(optins: Optins): Set<string> {
  const out = new Set<string>();
  for (const section of [optins.renters, optins.grants, optins.hosts]) {
    for (const o of Object.values(section)) if (o.handle && bare(o.handle)) out.add(bare(o.handle));
  }
  return out;
}

/**
 * A synthetic event for the author's newest lease with a paid tick, so the fact sheet names them and carries that
 * lease's newest tick tx: renter_opened at one paid tick, renter_returned from the second on (as in events.ts).
 * Only for a handle on an `optins.renters` entry; never for a probe or first-party wallet.
 */
function receiptEvent(m: Mention, src: Sources, optins: Optins, excluded: ReadonlySet<string>, now: number): SocialEvent | undefined {
  const handle = bare(m.authorHandle);
  const wallets = new Set(
    Object.entries(optins.renters)
      .filter(([w, o]) => o.handle && bare(o.handle) === handle && !excluded.has(w.toLowerCase()))
      .map(([w]) => w.toLowerCase()),
  );
  if (!wallets.size) return undefined;
  const lease = src.leases
    .filter((l) => l.payer && wallets.has(l.payer.toLowerCase()) && Number(l.ticksPaidByRenter) >= 1)
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!lease?.payer) return undefined;
  const kind = Number(lease.ticksPaidByRenter) >= 2 ? 'renter_returned' : 'renter_opened';
  return { id: `reply:${m.id}`, kind, at: now, leaseId: lease.leaseId, payer: lease.payer, hoursPaid: hoursPaid(lease) };
}

const BRIEF = {
  question: 'Answer the question in the mention, using only the facts. Say less rather than more. If the facts do not answer it, return no candidates.',
  tenant: 'The author is a Charter tenant who opted in to be named, posting about their home. Reply briefly and calmly, using only the facts. If the facts give nothing to say, return no candidates.',
  friendly: 'The author said something friendly about Charter and asked for nothing. Answer with one short, dry line, the way a calm landlord nods back. Do not pitch or explain Charter; a line with no fact in it is best.',
};

function log(deps: LoopDeps, row: LogRow): void {
  try {
    deps.state.update((s) => void s.log.push(row));
  } catch {
    // best effort
  }
}

/** Telegram at most once an hour per key. Best effort. */
async function alertHourly(deps: LoopDeps, key: string, text: string, now: number): Promise<void> {
  let due = false;
  try {
    deps.state.update((s) => void (due = hourlyAlertDue(s, key, now)));
  } catch {
    return;
  }
  if (due) await tell(deps.tg, text);
}

/**
 * The reply pipeline for one untrusted mention: hard limits, pre-filter, fact sheet, classifier (a `tenant` label
 * stands only for an opted-in handle), writer and checker, then `publish`. Every way out that is not a reply is
 * silence on X. 'skipped' = a hard rule, the pre-filter or publish refused it; 'silent' = it was read and left alone;
 * 'retry' = nothing was decided (config files or door data unreadable, or a model call that threw, at most
 * MAX_ATTEMPTS times per mention): the caller keeps its cursor before this mention.
 */
export async function handleMention(deps: LoopDeps, m: Mention): Promise<'replied' | 'silent' | 'skipped' | 'retry'> {
  const now = deps.now();
  const skip = (kind: 'skipped' | 'silent', reason: string): 'skipped' | 'silent' => {
    log(deps, { at: now, kind: 'skip', text: `mention ${m.id}: ${reason}`, id: m.id });
    return kind;
  };
  const key = `reply:${m.id}`;
  /** A model call threw: try again on a later tick, until MAX_ATTEMPTS, then leave the mention silent. */
  const transient = async (reason: string): Promise<'silent' | 'skipped' | 'retry'> => {
    const tries = countAttempt(deps.state, key);
    if (tries < MAX_ATTEMPTS) {
      log(deps, { at: now, kind: 'error', text: `mention ${m.id}: try ${tries} of ${MAX_ATTEMPTS}: ${reason}` });
      return 'retry';
    }
    await tell(deps.tg, `reply dropped: gave up after ${MAX_ATTEMPTS} attempts: ${reason} (mention ${m.id})`);
    return skip('silent', `gave up after ${MAX_ATTEMPTS} attempts: ${reason}`);
  };

  let files: ConfigFiles;
  try {
    files = deps.files();
  } catch (e) {
    await alertHourly(deps, 'reply_config', `replies wait: config files do not load: ${(e as Error)?.message ?? e}`, now);
    return 'retry';
  }

  // An opt-in mention is settled in code, here, whether or not it is valid: no pre-filter, no classifier, no writer.
  const optin = parseOptin(m.text);
  if (optin) return handleOptin(deps, m, optin, files);

  const gate = replyGate(m, deps.state.get(), { selfId: deps.cfg.x.userId, blocklist: files.blocklist, banned: files.rules.banned, now });
  if (!gate.ok) return skip('skipped', gate.reason);

  const filtered = preFilter(m.text, files.rules);
  if (filtered) return skip('skipped', filtered);

  // Facts before the classifier, which labels against them. No facts, no reply.
  const excludePayers: ReadonlySet<string> = new Set([...deps.cfg.firstParty, ...deps.cfg.probes]);
  let src: Sources;
  let factsFor: (event?: SocialEvent) => FactSheet;
  let facts: FactSheet;
  try {
    const read = deps.sources();
    if ('error' in read) throw new Error(`sources: ${read.error}`);
    src = read;
    const offers = await deps.offers();
    const bounties = await liveBounties(deps, files.factsMd);
    factsFor = (event) => buildFactSheet({ event, src: read, offers, factsMd: files.factsMd, optins: files.optins, siteUrl: deps.cfg.siteUrl, now, excludePayers, floors: deps.cfg.floors, bounties });
    facts = factsFor();
  } catch (e) {
    const why = String((e as Error)?.message ?? e).slice(0, 200);
    await alertHourly(deps, 'reply_facts', `replies wait: no fact sheet: ${why}`, now);
    return 'retry';
  }

  const input = { text: m.text, authorHandle: m.authorHandle };
  const notes: string[] = [];
  let classifyFailed = false;
  let label = await classify(deps.model, deps.cfg.gemini.modelCheck, input, facts, (r, t) => {
    notes.push(r);
    if (t) classifyFailed = true;
  });
  if (classifyFailed || notes.some(isCapReason)) return transient(notes.join('; '));
  if (notes.length) log(deps, { at: now, kind: 'error', text: `mention ${m.id}: ${notes.join('; ')}` });
  if (label === 'tenant' && !optedInHandles(files.optins).has(bare(m.authorHandle))) label = 'other';
  if (label === 'other') return skip('silent', 'other');
  if (label === 'tenant') {
    // An opted-in renter's reply carries a receipt; a grantee or host gets the plain facts.
    const event = receiptEvent(m, src, files.optins, excludePayers, now);
    if (event) {
      try {
        facts = factsFor(event);
      } catch (e) {
        return skip('silent', `no fact sheet: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      }
    }
  }

  const composed = await compose(
    { model: deps.model, writeModel: deps.cfg.gemini.modelWrite, checkModel: deps.cfg.gemini.modelCheck, files, siteHost: deps.cfg.siteUrl },
    { facts, task: 'reply', brief: BRIEF[label], mention: input, friendly: label === 'friendly' },
  );
  if ('dropped' in composed) {
    const reasons = composed.dropped.join('; ');
    if (composed.transient || composed.dropped.some(isCapReason)) return transient(reasons);
    await tell(deps.tg, `reply dropped: ${reasons} (mention ${m.id})`);
    return skip('silent', `reply dropped: ${reasons}`);
  }

  const result = await publish(deps, {
    kind: 'reply',
    key,
    text: composed.text,
    replyTo: m.id,
    author: m.authorId,
    conversationId: m.conversationId,
  });
  if (result === 'posted' || result === 'dry_run') return 'replied';
  return skip('skipped', `publish: ${result}`);
}
