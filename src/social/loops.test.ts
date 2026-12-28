import { NO_FLOORS, PUBLIC_FLOORS } from './facts.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore, type SocialState } from './state.js';
import type { Mention } from './x.js';
import { handleCommand, type Telegram } from './telegram.js';
import { GeminiCapError, type Model } from './model.js';
import type { SocialConfig } from './config.js';
import { DEFAULT_BANNED, type ConfigFiles } from './files.js';
import { SelfOptinStore } from './optin.js';
import { readSources } from './sources.js';
import type { LoopDeps } from './replies.js';
import { DAILY_HOUR, dailyTick, yesterdayFacts } from './daily.js';
import { eventTick, isoWeekKey, mentionTick, OPEN_ROUND, outsideHoursPaid, recentPosts, weeklyTick } from './loops.js';

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 10, 24, 12); // Tuesday
const RENTER = '0x1111111111111111111111111111111111111111';
const SELF = '999';

function lease(o: Record<string, unknown> = {}) {
  return {
    leaseId: 'L1',
    offerId: 'h1:o1',
    payer: RENTER,
    ticksPaidByRenter: 1,
    ticksPaidToHost: 1,
    losses: '0',
    stopped: false,
    createdAt: NOW - 2 * HOUR,
    nextIndex: 1,
    hostReads: 0,
    lastTickAt: NOW - 60_000,
    offer: { intervalSeconds: 3600, tickPrice: '7000' },
    ...o,
  };
}

function writeData(dir: string, o: { leases?: unknown[]; grants?: unknown[]; hosts?: unknown[]; raw?: string }): void {
  writeFileSync(join(dir, 'door-ledger.json'), o.raw ?? JSON.stringify(o.leases ?? []));
  writeFileSync(join(dir, 'grants.jsonl'), (o.grants ?? []).map((g) => JSON.stringify(g)).join('\n'));
  writeFileSync(join(dir, 'hosts.json'), JSON.stringify({ hosts: o.hosts ?? [] }));
}

function fakeTg(): Telegram & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async send(text) {
      sent.push(text);
    },
    async updates() {
      return [];
    },
  };
}

function fakeX() {
  const posts: { text: string; replyTo?: string }[] = [];
  const reads: (string | undefined)[] = [];
  let next: { mentions: Mention[]; newestId?: string } = { mentions: [] };
  return {
    posts,
    reads,
    setMentions(m: { mentions: Mention[]; newestId?: string }) {
      next = m;
    },
    async post(text: string, replyTo?: string) {
      posts.push({ text, replyTo });
      return String(1900000000000000000n + BigInt(posts.length));
    },
    async delete() {},
    async mentions(sinceId?: string) {
      reads.push(sinceId);
      return next;
    },
  };
}

const POST = 'A renter came back for more.';
const SUMMARY = 'Weekly totals are in.';
const REPLY = 'A home is cheap.';

function fakeModel(o: { write?: unknown } = {}): Model & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async json<T>(_model: string, prompt: string): Promise<T> {
      prompts.push(prompt);
      if (prompt.startsWith('Label the mention')) return { label: 'question' } as T;
      if (prompt.startsWith('Draft three')) {
        if (o.write !== undefined) return o.write as T;
        const text = prompt.includes('Weekly summary') ? SUMMARY : prompt.includes('Task: a reply') ? REPLY : POST;
        return { candidates: [text] } as T;
      }
      if (prompt.startsWith('Check every claim')) return { claims: [{ claim: 'it', factId: 'totals:hosts' }] } as T;
      throw new Error(`unexpected prompt: ${prompt.slice(0, 30)}`);
    },
  };
}

const cfg: SocialConfig = {
  x: { consumerKey: 'k', consumerSecret: 's', accessToken: 't', accessSecret: 'u', userId: SELF },
  gemini: { apiKey: 'g', modelWrite: 'gemini-write', modelCheck: 'gemini-check' },
  telegram: { token: 'tok', chatId: '42' },
  firstParty: new Set(['0xfund']),
  probes: new Set(['0xprobe']),
  siteUrl: 'https://charter.example',
  doorUrl: 'http://door',
  dataDir: '/data',
  stateDir: '/state',
  configDir: '/config',
  dryRun: false,
  spendCapUsdDay: 2,
  geminiCallsCapDay: 200,
  floors: NO_FLOORS,
};

const files = (): ConfigFiles => ({ factsMd: '', rules: { banned: [...DEFAULT_BANNED] }, optins: { renters: {}, grants: {}, hosts: {} }, blocklist: new Set() });

function setup(o: { model?: Model; leases?: unknown[]; grants?: unknown[]; hosts?: unknown[]; files?: () => ConfigFiles; floors?: SocialConfig['floors'] } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'social-loops-data-'));
  writeData(dataDir, { leases: o.leases ?? [], grants: o.grants, hosts: o.hosts });
  const clock = { now: NOW };
  const state = new StateStore(join(mkdtempSync(join(tmpdir(), 'social-loops-state-')), 'state.json'), () => clock.now);
  const x = fakeX();
  const tg = fakeTg();
  const model = (o.model ?? fakeModel()) as Model & { prompts: string[] };
  const deps: LoopDeps = {
    state,
    x,
    tg,
    cfg: o.floors ? { ...cfg, floors: o.floors } : cfg,
    now: () => clock.now,
    files: o.files ?? files,
    model,
    sources: () => readSources(dataDir),
    offers: async () => [],
    selfOptins: new SelfOptinStore(join(mkdtempSync(join(tmpdir(), 'social-loops-optin-')), 'self-optins.json')),
  };
  const beat = () => state.update((s) => void (s.heartbeatAt = clock.now));
  beat();
  return { deps, x, tg, state, model, clock, dataDir, beat, write: (d: Parameters<typeof writeData>[1]) => writeData(dataDir, d) };
}

// eventTick

test('the first eventTick posts nothing and marks everything seen', async () => {
  const t = setup({ leases: [lease({ ticksPaidByRenter: 30 })] });
  await eventTick(t.deps);
  const s = t.state.get();
  assert.equal(s.initialized, true);
  assert.ok(s.seen.includes('returned:L1'));
  assert.ok(s.seen.includes('milestone:L1:24'));
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.model.prompts.length, 0);
});

test('a new second-hour lease produces one post', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  await eventTick(t.deps);
  assert.deepEqual(t.x.posts, [{ text: POST, replyTo: undefined }]);
  assert.ok(t.state.get().seen.includes('returned:L1'));
  assert.ok(t.model.prompts.some((p) => p.startsWith('Draft three') && p.includes('renter_returned')));
});

test('running eventTick twice posts once', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  await eventTick(t.deps);
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 1);
});

test('an event older than 6 hours is marked seen, not posted', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 120, lastTickAt: NOW - 7 * HOUR })] });
  await eventTick(t.deps);
  const s = t.state.get();
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.model.prompts.length, 0);
  assert.ok(s.seen.includes('returned:L1'));
  assert.ok(s.seen.includes('milestone:L1:100'));
  assert.ok(s.seen.includes('milestone:L1:24'), 'the implied lower milestone is seen too');
  assert.ok(s.log.some((r) => r.kind === 'skip' && /stale/.test(r.text)));
});

test('a paused state leaves the event unseen and posts it after /resume', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  t.state.update((s) => void (s.paused = true));
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.model.prompts.length, 0, 'no Gemini call while paused');
  assert.ok(!t.state.get().seen.includes('returned:L1'));

  const reply = await handleCommand({ text: '/resume', chatId: '42', date: Math.floor(NOW / 1000) }, { state: t.state, x: t.x, chatId: '42', now: NOW, status: () => '' });
  assert.equal(reply, 'Resumed.');
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 1);
  assert.ok(t.state.get().seen.includes('returned:L1'));
});

test('a stale heartbeat leaves the event unseen, spends no Gemini call and alerts once an hour', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  t.state.update((s) => void (s.heartbeatAt = NOW - 20 * 60_000));
  await eventTick(t.deps);
  await eventTick(t.deps);
  assert.equal(t.model.prompts.length, 0);
  assert.ok(!t.state.get().seen.includes('returned:L1'));
  assert.equal(t.tg.sent.filter((m) => m.startsWith('kill switch offline')).length, 1);
});

test('a truncated ledger skips the tick and changes no state', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  const before = t.state.get();
  t.write({ raw: '[{"leaseId":"L1","payer":' });
  await eventTick(t.deps);
  await eventTick(t.deps);
  const after = t.state.get();
  const strip = (s: SocialState) => ({ ...s, alertedAt: {} });
  assert.deepEqual(strip(after), strip(before));
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.tg.sent.length, 1, 'one note per hour at most');
  assert.match(t.tg.sent[0]!, /^event loop skipped: /);
});

test('an event refused for the daily cap is marked seen without a Gemini call', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  t.state.update((s) => void (s.postsToday = 4));
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.model.prompts.length, 0);
  assert.ok(t.state.get().seen.includes('returned:L1'));
});

test('a dropped composition tells Drew and marks the event seen', async () => {
  const t = setup({ leases: [lease()], model: fakeModel({ write: { candidates: [] } }) });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 0);
  assert.ok(t.tg.sent.some((m) => m.startsWith('post dropped: returned:L1: ')));
  assert.ok(t.state.get().seen.includes('returned:L1'));
});

test('a first listing of a host that is now dropped or hidden is marked seen, not posted', async () => {
  const host = (id: string, state: string) => ({ hostId: id, url: 'https://h', state, registeredAt: NOW - HOUR, probes: { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: NOW - 60_000 }, leases: { opened: 0, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 }, intervalsPaid: 0, homeTested: false });
  const t = setup({});
  await eventTick(t.deps);
  t.write({ hosts: [host('H1', 'dropped'), host('H2', 'hidden'), host('H3', 'listed')] });
  await eventTick(t.deps);
  const s = t.state.get();
  assert.ok(s.seen.includes('host:H1') && s.seen.includes('host:H2') && s.seen.includes('host:H3'));
  assert.equal(t.x.posts.length, 1, 'only the listed host is posted');
});

test('a host that passed a probe but is not listed now (probing, no state) is marked seen, not posted', async () => {
  const host = (id: string, state?: string) => ({ hostId: id, url: 'https://h', state, registeredAt: NOW - HOUR, probes: { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: NOW - 60_000 }, leases: { opened: 0, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 }, intervalsPaid: 0, homeTested: false });
  const t = setup({});
  await eventTick(t.deps);
  t.write({ hosts: [host('H1', 'probing'), host('H2')] });
  await eventTick(t.deps);
  const s = t.state.get();
  assert.ok(s.seen.includes('host:H1') && s.seen.includes('host:H2'));
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.model.prompts.length, 0, 'no Gemini call');
});

test('config files that do not load skip the event tick with one hourly alert', async () => {
  const t = setup({ leases: [lease()], files: () => { throw new SyntaxError('Unexpected token in optins.json'); } });
  await eventTick(t.deps);
  await eventTick(t.deps);
  assert.equal(t.state.get().initialized, false);
  assert.equal(t.tg.sent.length, 1);
  assert.match(t.tg.sent[0]!, /config files do not load/);
});

// mentionTick

const mention = (id: string, o: Partial<Mention> = {}): Mention => ({ id, text: '@charterbox how much is a home?', authorId: `a${id}`, authorHandle: `user${id}`, conversationId: `c${id}`, createdAt: NOW - 60_000, ...o });

test('the first mentionTick replies to nothing and stores newestId', async () => {
  const t = setup({});
  t.x.setMentions({ mentions: [mention('150'), mention('200')], newestId: '200' });
  await mentionTick(t.deps);
  const s = t.state.get();
  assert.equal(s.mentionSinceId, '200');
  assert.equal(t.model.prompts.length, 0);
  assert.equal(t.x.posts.length, 0);
  assert.ok(Math.abs(s.spendUsdToday - 0.01) < 1e-9, 'two returned mentions are paid reads');
});

test('a later mentionTick replies oldest first and advances the since id', async () => {
  const t = setup({});
  t.state.update((s) => {
    s.mentionsInitialized = true;
    s.mentionSinceId = '100';
  });
  t.x.setMentions({ mentions: [mention('300'), mention('200')], newestId: '300' });
  await mentionTick(t.deps);
  assert.deepEqual(t.x.reads, ['100']);
  assert.deepEqual(t.x.posts.map((p) => p.replyTo), ['200', '300']);
  assert.equal(t.state.get().mentionSinceId, '300');
});

test('an empty first mentions read still initializes, so the next mention is answered', async () => {
  const t = setup({});
  await mentionTick(t.deps);
  const s = t.state.get();
  assert.equal(s.mentionsInitialized, true);
  assert.equal(s.mentionSinceId, undefined);
  t.x.setMentions({ mentions: [mention('500')], newestId: '500' });
  await mentionTick(t.deps);
  assert.deepEqual(t.x.reads, [undefined, undefined]);
  assert.deepEqual(t.x.posts, [{ text: REPLY, replyTo: '500' }]);
  assert.equal(t.state.get().mentionSinceId, '500');
});

test('a pause that lands during a compose keeps the cursor before that mention', async () => {
  const base = fakeModel();
  let state: StateStore | undefined;
  let pausedOnce = false;
  const model: Model & { prompts: string[] } = {
    prompts: base.prompts,
    async json<T>(m: string, prompt: string, system?: string): Promise<T> {
      if (!pausedOnce && prompt.startsWith('Draft three') && prompt.includes('From: @user202')) {
        pausedOnce = true;
        state!.update((s) => void (s.paused = true));
      }
      return base.json<T>(m, prompt, system);
    },
  };
  const t = setup({ model });
  state = t.state;
  t.state.update((s) => {
    s.mentionsInitialized = true;
    s.mentionSinceId = '100';
  });
  t.x.setMentions({ mentions: [mention('201'), mention('202'), mention('203')], newestId: '203' });
  await mentionTick(t.deps);
  assert.deepEqual(t.x.posts.map((p) => p.replyTo), ['201']);
  assert.equal(t.state.get().mentionSinceId, '201');

  await handleCommand({ text: '/resume', chatId: '42', date: Math.floor(NOW / 1000) }, { state: t.state, x: t.x, chatId: '42', now: NOW, status: () => '' });
  t.x.setMentions({ mentions: [mention('203'), mention('202')], newestId: '203' });
  await mentionTick(t.deps);
  assert.deepEqual(t.x.reads, ['100', '201']);
  assert.deepEqual(t.x.posts.map((p) => p.replyTo), ['201', '202', '203']);
  assert.equal(t.state.get().mentionSinceId, '203');
});

test('a paused mentionTick reads nothing and keeps the since id', async () => {
  const t = setup({});
  t.state.update((s) => {
    s.mentionSinceId = '100';
    s.paused = true;
  });
  t.x.setMentions({ mentions: [mention('200')], newestId: '200' });
  await mentionTick(t.deps);
  assert.deepEqual(t.x.reads, []);
  assert.equal(t.state.get().mentionSinceId, '100');
});

test('a mentionTick at the spend cap reads nothing and alerts once', async () => {
  const t = setup({});
  t.state.update((s) => {
    s.mentionSinceId = '100';
    s.spendUsdToday = 2;
  });
  await mentionTick(t.deps);
  await mentionTick(t.deps);
  assert.deepEqual(t.x.reads, []);
  assert.equal(t.tg.sent.filter((m) => m.startsWith('spend cap reached')).length, 1);
});

// weeklyTick

test('isoWeekKey follows ISO 8601', () => {
  assert.equal(isoWeekKey(Date.UTC(2026, 10, 23, 15)), '2026-W48');
  assert.equal(isoWeekKey(Date.UTC(2026, 10, 22, 23)), '2026-W47');
  assert.equal(isoWeekKey(Date.UTC(2027, 0, 1)), '2026-W53');
  assert.equal(isoWeekKey(Date.UTC(2025, 11, 29)), '2026-W01');
});

test('weeklyTick posts one summary per ISO week and sends one report', async () => {
  const t = setup({ leases: [lease({ ticksPaidByRenter: 5 }), lease({ leaseId: 'LF', payer: '0xfund', ticksPaidByRenter: 50 })] });
  const at = async (ms: number) => {
    t.clock.now = ms;
    t.beat();
    await weeklyTick(t.deps);
  };
  const reports = () => t.tg.sent.filter((m) => m.startsWith('Weekly report')).length;

  await at(Date.UTC(2026, 10, 22, 12)); // Sunday: first run takes the snapshot
  assert.equal(t.state.get().week.hoursPaidAtStart, 5, 'first-party hours are left out');
  t.write({ leases: [lease({ ticksPaidByRenter: 9 }), lease({ leaseId: 'LF', payer: '0xfund', ticksPaidByRenter: 80 })] });

  await at(Date.UTC(2026, 10, 23, 12));
  assert.equal(reports(), 0);
  assert.equal(t.x.posts.length, 0);
  await at(Date.UTC(2026, 10, 23, 13, 5));
  assert.equal(reports(), 1);
  assert.equal(t.x.posts.length, 0);
  await at(Date.UTC(2026, 10, 23, 15, 5));
  assert.deepEqual(t.x.posts, [{ text: SUMMARY, replyTo: undefined }]);
  assert.ok(t.model.prompts.some((p) => p.includes('Hours paid by outside renters this week: 4.')));
  await at(Date.UTC(2026, 10, 23, 15, 10));
  await at(Date.UTC(2026, 10, 24, 15, 10));
  assert.equal(reports(), 1);
  assert.equal(t.x.posts.length, 1);
  assert.equal(t.state.get().week.hoursPaidAtStart, 9);

  // Ruling R17: the next week needs outside hours of its own to get a summary.
  t.write({ leases: [lease({ ticksPaidByRenter: 12 }), lease({ leaseId: 'LF', payer: '0xfund', ticksPaidByRenter: 80 })] });
  // The fake writer drafts the same text every week, which the repeat check would drop: forget the first one.
  t.state.update((s) => void (s.log = s.log.filter((r) => r.kind !== 'post')));
  await at(Date.UTC(2026, 10, 30, 16));
  assert.equal(reports(), 2);
  assert.equal(t.x.posts.length, 2);
});

test('the weekly report counts posts, replies and mention skips by reason from the log', async () => {
  const t = setup({});
  const monday = Date.UTC(2026, 10, 23, 13, 5);
  t.state.update((s) => {
    s.week = { key: '2026-W48', hoursPaidAtStart: 0, summaryPosted: true, reportSent: false };
    s.log.push(
      { at: monday - HOUR, kind: 'post', text: 'a post', id: '1' },
      { at: monday - HOUR, kind: 'reply', text: 'dry run: a reply' },
      { at: monday - HOUR, kind: 'skip', text: 'mention 5: too old', id: '5' },
      { at: monday - HOUR, kind: 'skip', text: 'mention 6: pre-filter: token', id: '6' },
      { at: monday - HOUR, kind: 'skip', text: 'mention 7: pre-filter: airdrop', id: '7' },
      { at: monday - 8 * 24 * HOUR, kind: 'post', text: 'last week', id: '0' },
    );
  });
  t.clock.now = monday;
  t.beat();
  await weeklyTick(t.deps);
  const report = t.tg.sent.find((m) => m.startsWith('Weekly report'));
  assert.ok(report);
  assert.match(report, /posts: 1/);
  assert.match(report, /replies: 1/);
  assert.match(report, /mentions seen: 4/);
  assert.match(report, /pre-filter 2/);
  assert.match(report, /too old 1/);
  assert.match(report, /spend today: 0\.000 of 2 USD/);
});

// Caps stop both loops for the day (fix round 1, finding 1)

const LINKED = 'A renter came back. https://charter.example';

test('spend 1.9 of 2 with a post that carries a link: no Gemini call over 3 ticks, the event stays unseen, one alert', async () => {
  const t = setup({ leases: [lease()], model: fakeModel({ write: { candidates: [LINKED] } }) });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  t.state.update((s) => void (s.spendUsdToday = 1.9));
  for (let i = 0; i < 3; i++) await eventTick(t.deps);
  assert.equal(t.model.prompts.length, 0);
  assert.equal(t.x.posts.length, 0);
  assert.ok(!t.state.get().seen.includes('returned:L1'));
  assert.equal(t.tg.sent.filter((m) => m.startsWith('spend cap reached')).length, 1);
});

test('once the spend cap has alerted, both loops stay stopped until the next UTC day', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  t.state.update((s) => {
    s.mentionsInitialized = true;
    s.mentionSinceId = '100';
    s.spendUsdToday = 1;
    s.capAlerted = true;
  });
  t.x.setMentions({ mentions: [mention('200')], newestId: '200' });
  await eventTick(t.deps);
  await mentionTick(t.deps);
  assert.equal(t.model.prompts.length, 0);
  assert.deepEqual(t.x.reads, []);
  assert.ok(!t.state.get().seen.includes('returned:L1'));
  assert.equal(t.tg.sent.filter((m) => m.startsWith('spend cap reached')).length, 0, 'already alerted today');
});

/** A model that spends the state's Gemini budget like main's allowance does, and throws at the cap. */
function cappedModel(state: () => StateStore, cap: number): Model & { prompts: string[] } {
  const base = fakeModel();
  return {
    prompts: base.prompts,
    async json<T>(m: string, prompt: string, system?: string): Promise<T> {
      let ok = false;
      state().update((s) => {
        if (s.geminiCallsToday >= cap) return;
        s.geminiCallsToday += 1;
        ok = true;
      });
      if (!ok) throw new GeminiCapError();
      return base.json<T>(m, prompt, system);
    },
  };
}

test('the Gemini cap leaves events unseen and the cursor unmoved, and both resume on the next UTC day', async () => {
  let store: StateStore | undefined;
  const model = cappedModel(() => store!, cfg.geminiCallsCapDay);
  const t = setup({ leases: [lease()], model });
  store = t.state;
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  t.state.update((s) => {
    s.mentionsInitialized = true;
    s.mentionSinceId = '100';
    s.geminiCallsToday = cfg.geminiCallsCapDay;
  });
  t.x.setMentions({ mentions: [mention('200')], newestId: '200' });
  await eventTick(t.deps);
  await mentionTick(t.deps);
  await eventTick(t.deps);
  assert.equal(model.prompts.length, 0);
  assert.deepEqual(t.x.reads, []);
  assert.ok(!t.state.get().seen.includes('returned:L1'));
  assert.equal(t.state.get().mentionSinceId, '100');
  assert.equal(t.tg.sent.filter((m) => m.startsWith('gemini cap reached')).length, 1, 'one alert a day');

  t.clock.now = Date.UTC(2026, 10, 25, 0, 30); // the next UTC day
  t.beat();
  t.write({ leases: [lease({ ticksPaidByRenter: 2, lastTickAt: t.clock.now - 60_000 })] });
  t.x.setMentions({ mentions: [mention('200', { createdAt: t.clock.now - 60_000 })], newestId: '200' });
  await eventTick(t.deps);
  await mentionTick(t.deps);
  assert.ok(t.state.get().seen.includes('returned:L1'));
  assert.deepEqual(t.x.posts.map((p) => p.replyTo), [undefined, '200']);
  assert.equal(t.state.get().mentionSinceId, '200');
});

test('the Gemini cap reached during a compose leaves the event unseen with no drop message', async () => {
  let store: StateStore | undefined;
  const model = cappedModel(() => store!, cfg.geminiCallsCapDay);
  const t = setup({ leases: [lease()], model });
  store = t.state;
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  t.state.update((s) => void (s.geminiCallsToday = cfg.geminiCallsCapDay - 1)); // the writer runs, the checker is refused
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 0);
  assert.ok(!t.state.get().seen.includes('returned:L1'));
  assert.ok(!t.tg.sent.some((m) => m.startsWith('post dropped')));
});

test('the Gemini cap reached during a mention keeps the cursor before it', async () => {
  let store: StateStore | undefined;
  const model = cappedModel(() => store!, cfg.geminiCallsCapDay);
  const t = setup({ model });
  store = t.state;
  t.state.update((s) => {
    s.mentionsInitialized = true;
    s.mentionSinceId = '100';
    s.geminiCallsToday = cfg.geminiCallsCapDay - 1; // the classifier runs, the writer is refused
  });
  t.x.setMentions({ mentions: [mention('200'), mention('300')], newestId: '300' });
  await mentionTick(t.deps);
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.state.get().mentionSinceId, '100');
  assert.equal(t.state.get().attempts['reply:200'], 1);
  assert.ok(!t.tg.sent.some((m) => m.startsWith('reply dropped')));
  assert.equal(t.state.get().log.filter((r) => r.kind === 'skip').length, 0);
});

test('a mention that hits the Gemini cap MAX_ATTEMPTS times gives up and advances the cursor so later mentions proceed', async () => {
  let store: StateStore | undefined;
  const capped = cappedModel(() => store!, cfg.geminiCallsCapDay);
  let failClassify = true;
  const model: Model = {
    async json<T>(m: string, prompt: string, system?: string): Promise<T> {
      if (failClassify && prompt.startsWith('Label the mention')) throw new Error('gemini 503');
      return capped.json<T>(m, prompt, system);
    },
  };
  const t = setup({ model });
  store = t.state;
  initMentions(t);

  // Keep each mention's createdAt immutable across reads, as X returns the original creation time.
  const t0 = Date.UTC(2026, 10, 24, 23, 30);
  const m200 = mention('200', { createdAt: t0 - 60_000 });
  const m300 = mention('300', { createdAt: t0 - 30_000 });
  t.x.setMentions({ mentions: [m200, m300], newestId: '300' });

  // 23:30 and 23:40 UTC: two transient classifier failures spend attempts 1 and 2; cursor stays at 100.
  for (const offsetMin of [0, 10]) {
    t.clock.now = t0 + offsetMin * 60_000;
    t.beat();
    await mentionTick(t.deps);
  }
  assert.equal(t.state.get().attempts['reply:200'], 2);
  assert.equal(t.state.get().mentionSinceId, '100');
  assert.equal(t.tg.sent.filter((m) => m.startsWith('reply dropped')).length, 0);

  // 23:50 UTC: classifier recovers with 1 call left; writer hits the Gemini cap on attempt 3 -> gives up and advances cursor to 200.
  failClassify = false;
  t.clock.now = t0 + 20 * 60_000;
  t.beat();
  t.state.update((s) => void (s.geminiCallsToday = cfg.geminiCallsCapDay - 1));
  await mentionTick(t.deps);
  assert.equal(t.state.get().attempts['reply:200'], 3);
  assert.equal(t.state.get().mentionSinceId, '200', 'cursor moves past 200 after MAX_ATTEMPTS even while gemini cap is active');
  assert.equal(t.tg.sent.filter((m) => m.startsWith('reply dropped: gave up after 3 attempts')).length, 1);

  // 00:00 UTC (next UTC day, same immutable m300): budget resets and 300 proceeds without being blocked by 200.
  t.clock.now = Date.UTC(2026, 10, 25, 0, 0);
  t.beat();
  t.x.setMentions({ mentions: [m300], newestId: '300' });
  await mentionTick(t.deps);
  assert.deepEqual(t.x.posts, [{ text: REPLY, replyTo: '300' }]);
  assert.equal(t.state.get().mentionSinceId, '300');
});

test('outsideHoursPaid counts whole hours from each lease interval', () => {
  const src = { leases: [lease({ ticksPaidByRenter: 9, offer: { intervalSeconds: 600, tickPrice: '7000' } }), lease({ leaseId: 'L2', ticksPaidByRenter: 2 })], grants: [], hosts: [], tickTxs: [] };
  // 1.5 + 2 hours
  assert.equal(outsideHoursPaid(src as never, new Set()), 3);
});

test('a weak week (12 outside hours, under the 50 floor) sends the report but posts no summary', async () => {
  const t = setup({ leases: [lease({ ticksPaidByRenter: 5 })] });
  t.deps.cfg = { ...t.deps.cfg, floors: PUBLIC_FLOORS };
  const at = async (ms: number) => {
    t.clock.now = ms;
    t.beat();
    await weeklyTick(t.deps);
  };
  await at(Date.UTC(2026, 10, 22, 12));
  t.write({ leases: [lease({ ticksPaidByRenter: 17 })] });
  await at(Date.UTC(2026, 10, 23, 13, 5));
  await at(Date.UTC(2026, 10, 23, 15, 5));
  assert.equal(t.tg.sent.filter((m) => m.startsWith('Weekly report')).length, 1, 'the report still goes to Drew');
  assert.equal(t.x.posts.length, 0, 'no public summary');
  assert.ok(t.state.get().log.some((r) => r.text === 'weekly 2026-W48: 12 outside hours paid this week, under 50, no summary'));
});

test('Ruling R17: a week with no outside hours paid sends the report but posts no summary, and still advances the week', async () => {
  const t = setup({ leases: [lease({ ticksPaidByRenter: 5 }), lease({ leaseId: 'LF', payer: '0xfund', ticksPaidByRenter: 50 })] });
  const at = async (ms: number) => {
    t.clock.now = ms;
    t.beat();
    await weeklyTick(t.deps);
  };
  await at(Date.UTC(2026, 10, 22, 12)); // Sunday snapshot: 5 outside hours
  t.write({ leases: [lease({ ticksPaidByRenter: 5 }), lease({ leaseId: 'LF', payer: '0xfund', ticksPaidByRenter: 80 })] });
  await at(Date.UTC(2026, 10, 23, 13, 5));
  await at(Date.UTC(2026, 10, 23, 15, 5));
  assert.equal(t.tg.sent.filter((m) => m.startsWith('Weekly report')).length, 1, 'the report still goes to Drew');
  assert.equal(t.x.posts.length, 0, 'no public summary');
  assert.equal(t.model.prompts.length, 0, 'no Gemini call');
  const s = t.state.get();
  assert.equal(s.week.summaryPosted, true);
  assert.equal(s.week.hoursPaidAtStart, 5);
  assert.ok(s.log.some((r) => r.kind === 'skip' && r.text === 'weekly 2026-W48: 0 outside hours paid this week, under 1, no summary'));
  await at(Date.UTC(2026, 10, 23, 15, 10));
  assert.equal(t.x.posts.length, 0);
});

// Transient failures: a model call that throws is retried, never a permanent drop on the first try.

/** fakeModel, but every call whose prompt starts with `prefix` throws while `down.on` is true. */
function flakyModel(prefix: string, down: { on: boolean }): Model & { prompts: string[] } {
  const base = fakeModel();
  return {
    prompts: base.prompts,
    async json<T>(m: string, prompt: string, system?: string): Promise<T> {
      if (down.on && prompt.startsWith(prefix)) {
        base.prompts.push(prompt);
        throw new Error('gemini 503');
      }
      return base.json<T>(m, prompt, system);
    },
  };
}

test('a writer 5xx leaves the event unseen and counts an attempt; it posts once the model is back', async () => {
  const down = { on: true };
  const t = setup({ leases: [lease()], model: flakyModel('Draft three', down) });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  await eventTick(t.deps);
  let s = t.state.get();
  assert.ok(!s.seen.includes('returned:L1'));
  assert.equal(s.attempts['returned:L1'], 1);
  assert.ok(!t.tg.sent.some((m) => m.startsWith('post dropped')));
  down.on = false;
  await eventTick(t.deps);
  s = t.state.get();
  assert.ok(s.seen.includes('returned:L1'));
  assert.deepEqual(t.x.posts, [{ text: POST, replyTo: undefined }]);
});

test('a checker call error is transient too; at MAX_ATTEMPTS the event is marked seen and Drew is told once', async () => {
  const t = setup({ leases: [lease()], model: flakyModel('Check every claim', { on: true }) });
  await eventTick(t.deps);
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  await eventTick(t.deps);
  await eventTick(t.deps);
  assert.ok(!t.state.get().seen.includes('returned:L1'));
  assert.equal(t.state.get().attempts['returned:L1'], 2);
  await eventTick(t.deps);
  assert.ok(t.state.get().seen.includes('returned:L1'));
  await eventTick(t.deps);
  const told = t.tg.sent.filter((m) => m.startsWith('post dropped: returned:L1: gave up after 3 attempts'));
  assert.equal(told.length, 1, JSON.stringify(t.tg.sent));
  assert.equal(t.x.posts.length, 0);
});

const initMentions = (t: ReturnType<typeof setup>) =>
  t.state.update((s) => {
    s.mentionsInitialized = true;
    s.mentionSinceId = '100';
  });

test('config files that do not load keep the mention cursor, and the mention is answered once they load', async () => {
  let broken = true;
  const t = setup({ files: () => { if (broken) throw new SyntaxError('bad optins.json'); return files(); } });
  initMentions(t);
  t.x.setMentions({ mentions: [mention('200')], newestId: '200' });
  await mentionTick(t.deps);
  assert.equal(t.state.get().mentionSinceId, '100');
  broken = false;
  await mentionTick(t.deps);
  assert.deepEqual(t.x.posts, [{ text: REPLY, replyTo: '200' }]);
  assert.equal(t.state.get().mentionSinceId, '200');
});

test('an offers or sources failure keeps the mention cursor', async () => {
  const t = setup({});
  initMentions(t);
  t.x.setMentions({ mentions: [mention('200')], newestId: '200' });
  await mentionTick({ ...t.deps, offers: async () => { throw new Error('GET /v1/offers answered 502'); } });
  assert.equal(t.state.get().mentionSinceId, '100');
  await mentionTick({ ...t.deps, sources: () => ({ error: 'door-ledger.json is truncated' }) });
  assert.equal(t.state.get().mentionSinceId, '100');
  assert.equal(t.model.prompts.length, 0);
  await mentionTick(t.deps);
  assert.equal(t.state.get().mentionSinceId, '200');
  assert.equal(t.x.posts.length, 1);
});

test('a transient writer failure keeps the cursor; after MAX_ATTEMPTS the mention is left silent and the cursor moves', async () => {
  const t = setup({ model: flakyModel('Draft three', { on: true }) });
  initMentions(t);
  t.x.setMentions({ mentions: [mention('200'), mention('300')], newestId: '300' });
  await mentionTick(t.deps);
  assert.equal(t.state.get().mentionSinceId, '100');
  assert.equal(t.state.get().attempts['reply:200'], 1);
  assert.ok(!t.tg.sent.some((m) => m.startsWith('reply dropped')));
  await mentionTick(t.deps);
  assert.equal(t.state.get().mentionSinceId, '100');
  await mentionTick(t.deps);
  // The third failure gives 200 up; 300 then fails its first try and holds the cursor.
  assert.equal(t.state.get().mentionSinceId, '200');
  assert.equal(t.state.get().attempts['reply:300'], 1);
  assert.equal(t.tg.sent.filter((m) => m.startsWith('reply dropped: gave up after 3 attempts')).length, 1);
  assert.equal(t.x.posts.length, 0);
});

test('a transient classifier failure keeps the cursor and is answered once the model is back', async () => {
  const down = { on: true };
  const t = setup({ model: flakyModel('Label the mention', down) });
  initMentions(t);
  t.x.setMentions({ mentions: [mention('200')], newestId: '200' });
  await mentionTick(t.deps);
  assert.equal(t.state.get().mentionSinceId, '100');
  assert.equal(t.state.get().attempts['reply:200'], 1);
  down.on = false;
  await mentionTick(t.deps);
  assert.deepEqual(t.x.posts, [{ text: REPLY, replyTo: '200' }]);
  assert.equal(t.state.get().mentionSinceId, '200');
});

test('a transient writer failure on the weekly summary is tried again on the next tick', async () => {
  const down = { on: true };
  const t = setup({ leases: [lease({ ticksPaidByRenter: 5 })], model: flakyModel('Draft three', down) });
  const at = async (ms: number) => {
    t.clock.now = ms;
    t.beat();
    await weeklyTick(t.deps);
  };
  await at(Date.UTC(2026, 10, 22, 12));
  t.write({ leases: [lease({ ticksPaidByRenter: 9 })] });
  await at(Date.UTC(2026, 10, 23, 15, 5));
  assert.equal(t.state.get().week.summaryPosted, false);
  assert.equal(t.state.get().attempts['summary:2026-W48'], 1);
  assert.ok(!t.tg.sent.some((m) => m.startsWith('summary dropped')));
  down.on = false;
  await at(Date.UTC(2026, 10, 23, 15, 10));
  assert.deepEqual(t.x.posts, [{ text: SUMMARY, replyTo: undefined }]);
  assert.equal(t.state.get().week.summaryPosted, true);
});

// Folding single opened leases

const outsideLease = (n: number, o: Record<string, unknown> = {}) =>
  lease({ leaseId: `O${String(n).padStart(3, '0')}`, payer: `0x${String(n).padStart(40, '0')}`, createdAt: NOW - 10 * HOUR + n, ...o });

test('a single opened lease is folded: marked seen, no Gemini call, no post', async () => {
  const t = setup({ leases: [outsideLease(1)] });
  await eventTick(t.deps);
  t.write({ leases: [outsideLease(1), outsideLease(2)] });
  await eventTick(t.deps);
  const s = t.state.get();
  assert.equal(t.x.posts.length, 0);
  assert.equal(t.model.prompts.length, 0);
  assert.ok(s.seen.includes('opened:O002'));
  assert.ok(s.log.some((r) => r.kind === 'skip' && r.text.startsWith('event opened:O002: folded')));
});

test('every OPEN_ROUND-th opened lease is posted, with its number as a fact', async () => {
  const before = Array.from({ length: OPEN_ROUND - 1 }, (_, i) => outsideLease(i + 1));
  const t = setup({ leases: before });
  await eventTick(t.deps);
  t.write({ leases: [...before, outsideLease(OPEN_ROUND)] });
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 1);
  assert.ok(t.model.prompts.some((p) => p.includes(`This is lease number ${OPEN_ROUND} paid for by outside renters.`)));
});

test('an opened lease of an opted-in renter is posted', async () => {
  const optedIn = (): ConfigFiles => ({ ...files(), optins: { renters: { [`0x${'7'.padStart(40, '0')}`]: { name: 'Bot Seven' } }, grants: {}, hosts: {} } });
  const t = setup({ leases: [outsideLease(1)], files: optedIn });
  await eventTick(t.deps);
  t.write({ leases: [outsideLease(1), outsideLease(7)] });
  await eventTick(t.deps);
  assert.equal(t.x.posts.length, 1);
});

test('an opted-in opened lease under the leases floor carries no ordinal fact', async () => {
  const optedIn = (): ConfigFiles => ({ ...files(), optins: { renters: { [`0x${'7'.padStart(40, '0')}`]: { name: 'Bot Seven' } }, grants: {}, hosts: {} } });
  const t = setup({ leases: [outsideLease(1)], files: optedIn, floors: PUBLIC_FLOORS });
  await eventTick(t.deps);
  t.write({ leases: [outsideLease(1), outsideLease(7)] });
  await eventTick(t.deps);
  assert.ok(t.model.prompts.some((p) => p.startsWith('Draft three')));
  assert.ok(!t.model.prompts.some((p) => p.includes('This is lease number')), 'lease number 2 is under the public floor of 25');
});

test('event posts show the writer the recent posts', async () => {
  const t = setup({ leases: [lease()] });
  await eventTick(t.deps);
  t.state.update((s) => void s.log.push({ at: NOW - HOUR, kind: 'post', text: 'dry run: An older post.' }));
  t.write({ leases: [lease({ ticksPaidByRenter: 2 })] });
  await eventTick(t.deps);
  assert.ok(t.model.prompts.some((p) => p.startsWith('Draft three') && p.includes('- An older post.')));
});

test('recentPosts lists own posts newest first without the dry run prefix', () => {
  const t = setup({});
  t.state.update((s) => {
    s.log.push({ at: 1, kind: 'post', text: 'first' }, { at: 2, kind: 'reply', text: 'a reply' }, { at: 3, kind: 'post', text: 'dry run: second' });
  });
  assert.deepEqual(recentPosts(t.state.get()), ['second', 'first']);
});

// Friendly mentions

test('a friendly mention gets a short reply', async () => {
  const model: Model & { prompts: string[] } = {
    prompts: [],
    async json<T>(_m: string, prompt: string): Promise<T> {
      this.prompts.push(prompt);
      if (prompt.startsWith('Label the mention')) return { label: 'friendly' } as T;
      if (prompt.startsWith('Draft three')) return { candidates: ['Noted. The lights stay on.'] } as T;
      return { claims: [] } as T;
    },
  };
  const t = setup({ model });
  t.state.update((s) => {
    s.mentionsInitialized = true;
    s.mentionSinceId = '100';
  });
  t.x.setMentions({ mentions: [mention('200', { text: '@charterbox this is great' })], newestId: '200' });
  await mentionTick(t.deps);
  assert.deepEqual(t.x.posts, [{ text: 'Noted. The lights stay on.', replyTo: '200' }]);
});

// The daily post

const FACTS_MD = 'Charter rents a Linux machine by the hour.\n\nA home keeps its disk for 7 days.\n';
const withFacts = (): ConfigFiles => ({ ...files(), factsMd: FACTS_MD });

function dailyModel(texts: string[]): Model & { prompts: string[] } {
  let n = 0;
  return {
    prompts: [],
    async json<T>(_m: string, prompt: string): Promise<T> {
      this.prompts.push(prompt);
      if (prompt.startsWith('Draft three')) return { candidates: [texts[n++ % texts.length]] } as T;
      return { claims: [{ claim: 'it', factId: 'facts.md:1' }] } as T;
    },
  };
}

test('dailyTick waits for DAILY_HOUR, posts once a day, and rotates through facts.md lines', async () => {
  const model = dailyModel(['I rent machines by the hour.', 'A home disk outlives its lease by a week.', 'Rent by the hour, still.']);
  const t = setup({ model, files: withFacts });
  const at = async (ms: number) => {
    t.clock.now = ms;
    t.beat();
    await dailyTick(t.deps);
  };
  await at(Date.UTC(2026, 10, 24, DAILY_HOUR - 1, 55));
  assert.equal(model.prompts.length, 0);
  await at(Date.UTC(2026, 10, 24, DAILY_HOUR, 0));
  await at(Date.UTC(2026, 10, 24, DAILY_HOUR, 5));
  assert.deepEqual(t.x.posts.map((p) => p.text), ['I rent machines by the hour.']);
  assert.ok(model.prompts[0]!.includes('the fact with id "facts.md:1"'));
  await at(Date.UTC(2026, 10, 25, DAILY_HOUR, 0));
  assert.equal(t.x.posts.length, 2);
  assert.ok(model.prompts.some((p) => p.includes('the fact with id "facts.md:3"')), 'blank lines are not topics');
  await at(Date.UTC(2026, 10, 26, DAILY_HOUR, 0));
  const drafts = model.prompts.filter((p) => p.startsWith('Draft three'));
  assert.equal(drafts.length, 3);
  assert.ok(drafts[2]!.includes('the fact with id "facts.md:1"'), 'the topics wrap around');
  assert.equal(t.state.get().daily.topic, 3);
  assert.equal(t.state.get().postsToday, 0, 'the daily post does not use the event cap');
});

test('a dropped daily post moves on to the next topic and tells Drew', async () => {
  const model = dailyModel(['I rent machines by the hour.']);
  const t = setup({ model, files: withFacts });
  t.state.update((s) => void s.log.push({ at: NOW - HOUR, kind: 'post', text: 'I rent machines by the hour.' }));
  t.clock.now = Date.UTC(2026, 10, 24, DAILY_HOUR);
  t.beat();
  await dailyTick(t.deps);
  assert.equal(t.x.posts.length, 0);
  assert.ok(t.tg.sent.some((m) => m.startsWith('daily post dropped') && m.includes('repeat')));
  const s = t.state.get();
  assert.equal(s.daily.day, '2026-11-24');
  assert.equal(s.daily.topic, 1);
});

test('a paused daily tick spends no Gemini call and posts later the same day', async () => {
  const model = dailyModel(['I rent machines by the hour.']);
  const t = setup({ model, files: withFacts });
  t.state.update((s) => void (s.paused = true));
  t.clock.now = Date.UTC(2026, 10, 24, DAILY_HOUR);
  t.beat();
  await dailyTick(t.deps);
  assert.equal(model.prompts.length, 0);
  t.state.update((s) => void (s.paused = false));
  await dailyTick(t.deps);
  assert.equal(t.x.posts.length, 1);
});

test('a daily tick with offers down tells Drew once an hour, not on every tick', async () => {
  const t = setup({ files: withFacts });
  const down = { ...t.deps, offers: async () => { throw new Error('GET /v1/offers answered 500'); } };
  const at = async (ms: number) => {
    t.clock.now = ms;
    t.beat();
    await dailyTick(down);
  };
  await at(Date.UTC(2026, 10, 24, DAILY_HOUR, 0));
  await at(Date.UTC(2026, 10, 24, DAILY_HOUR, 5));
  await at(Date.UTC(2026, 10, 24, DAILY_HOUR, 10));
  assert.equal(t.tg.sent.length, 1);
  assert.ok(t.tg.sent[0]!.startsWith('daily post waits: no offers:'));
  await at(Date.UTC(2026, 10, 24, DAILY_HOUR + 1, 5));
  assert.equal(t.tg.sent.length, 2, 'the alert repeats once an hour while offers stay down');
});

test('yesterdayFacts counts only outside leases opened on the UTC day before, by kind', () => {
  const now = Date.UTC(2026, 10, 24, 16);
  const y = Date.UTC(2026, 10, 23, 9);
  const src = {
    leases: [
      lease({ leaseId: 'A', createdAt: y, image: 'charter-job-python' }),
      lease({ leaseId: 'B', createdAt: y, image: 'charter-job-python' }),
      lease({ leaseId: 'C', createdAt: y, image: 'charter-home', homeId: 'h' }),
      lease({ leaseId: 'D', createdAt: y, payer: '0xfund' }),
      lease({ leaseId: 'E', createdAt: now - HOUR }),
      lease({ leaseId: 'F', createdAt: y, ticksPaidByRenter: 0 }),
    ],
    grants: [],
    hosts: [],
    tickTxs: [],
    optinCodes: [],
  } as unknown as Parameters<typeof yesterdayFacts>[0];
  assert.deepEqual(yesterdayFacts(src, new Set(['0xfund']), now), [
    { id: 'yesterday:leases', text: 'Yesterday (2026-11-23 UTC) outside renters opened 3 leases.' },
    { id: 'yesterday:kinds', text: "Of yesterday's leases: 2 Python jobs, 1 home." },
  ]);
  assert.deepEqual(yesterdayFacts({ ...src, leases: [] }, new Set(), now), []);
});
test('the daily post is about the open bounties on their line, and passes over it when none is open or the door is silent', async () => {
  const bounty = (status: string) => ({ closesAt: Date.UTC(2027, 0, 14), list: [{ id: 'x', title: 'Do X', pay: '4.00', summary: 'S.', checks: 'C.', status, slotsLeft: 1 }] });
  const cases: [LoopDeps['bounties'], string, number][] = [
    [async () => bounty('open'), 'facts.md:1', 1],
    [async () => bounty('taken'), 'facts.md:2', 2],
    [async () => { throw new Error('door down'); }, 'facts.md:2', 2],
  ];
  for (const [bounties, id, topic] of cases) {
    const model = dailyModel(['I rent machines by the hour.']);
    const t = setup({ model, files: () => ({ ...files(), factsMd: '{{bounties}}\nRent is by the hour.' }) });
    t.deps.bounties = bounties;
    t.clock.now = Date.UTC(2026, 11, 28, DAILY_HOUR);
    t.beat();
    await dailyTick(t.deps);
    const draft = model.prompts.find((p) => p.startsWith('Draft three'))!;
    assert.ok(draft.includes(`the fact with id "${id}"`));
    assert.equal(draft.includes('{{'), false);
    assert.equal(t.state.get().daily.topic, topic);
  }
});

test('with no bounty line in facts.md the door is not asked for bounties', async () => {
  const model = dailyModel(['I rent machines by the hour.']);
  const t = setup({ model, files: withFacts });
  let asked = 0;
  t.deps.bounties = () => { asked++; return new Promise(() => undefined); };
  t.clock.now = Date.UTC(2026, 11, 28, DAILY_HOUR);
  t.beat();
  await dailyTick(t.deps);
  assert.equal(asked, 0);
  assert.equal(t.x.posts.length, 1);
});
