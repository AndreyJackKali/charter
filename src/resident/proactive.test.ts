import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BANNED } from '../social/files.js';
import type { Model } from '../social/model.js';
import { StateStore } from '../social/state.js';
import { MoltbookError, type MbComment, type MbPost } from './moltbook.js';
import { approvedPosts, disclosure, draftCommand, liveFacts, OUTSIDE_JUDGE, OUTSIDE_MAX_DAY, outsideGate, proactiveTick, splitPost, TOPICS, type ProactiveDeps } from './proactive.js';
import { ResidentStore } from './store.js';
import { residentTick } from './tick.js';

/** A Tuesday, 15:30 UTC. */
const TUE = Date.UTC(2026, 11, 22, 15, 30);
const DAY = 86_400_000;
const SITE = 'charterhome.dev';
const POST = 'What a stopped wallet stops\n\nA home is paid by the hour from a wallet on the box.\n\nHow do you handle it?';
const FACT = 'A home is paid by the hour from a wallet on the box.';

const mbPost = (o: Partial<MbPost> = {}): MbPost => ({
  id: 'x1', title: 'My VPS restarts and I lose state', text: 'What do you keep on disk?', submolt: 'agents',
  authorId: 'a1', authorName: 'ada_agent', createdAt: TUE - 3_600_000, closed: false, ...o,
});

interface Opts {
  verdict?: string; draft?: string; feed?: MbPost[]; dryRun?: boolean; until?: number; alive?: boolean;
  verify?: boolean; createFail?: Error; comments?: MbComment[]; approved?: unknown; calls?: number;
}
function rig(o: Opts = {}) {
  let clock = TUE;
  const now = () => clock;
  const dir = mkdtempSync(join(tmpdir(), 'resident-pro-'));
  if (o.approved) writeFileSync(join(dir, 'approved-posts.json'), JSON.stringify(o.approved));
  const kill = new StateStore(join(dir, 'state.json'), now);
  const store = new ResidentStore(join(dir, 'resident.json'), now);
  const beat = () => void kill.update((s) => { s.heartbeatAt = clock; if (o.calls) s.geminiCallsToday = o.calls; });
  beat();
  const made: { submolt: string; title: string; text: string }[] = [];
  const commented: { postId: string; parentId?: string; text: string }[] = [];
  const told: string[] = [];
  const read: string[] = [];
  let judged = 0;
  const model: Model = {
    async json<T>(_m: string, _p: string, system?: string): Promise<T> {
      if (system === OUTSIDE_JUDGE) { judged++; return { verdict: o.verdict ?? 'none' } as T; }
      if (system?.startsWith('You label')) return { label: 'question' } as T;
      if (system?.startsWith('You write posts')) return { candidates: [o.draft ?? POST] } as T;
      if (system?.startsWith('You write')) return { candidates: [o.draft ?? FACT] } as T;
      if (system?.startsWith('You check')) return { claims: [{ claim: 'paid by the hour', factId: 'facts.md:1' }] } as T;
      if (system?.startsWith('You solve')) return { answer: 15 } as T;
      throw new Error('unexpected system');
    },
  };
  const challenge = { code: 'k', text: 'ten and five', expiresAt: TUE + 300_000 };
  const deps: ProactiveDeps = {
    cfg: {
      moltbookKey: 'mk', agentName: 'charterresident', postIds: [], gemini: { apiKey: 'gk', modelWrite: 'w', modelCheck: 'c' }, geminiCallsCapDay: 200,
      telegram: { token: 'tt', chatId: '1' }, siteUrl: SITE, doorUrl: 'https://charterhome.dev', stateDir: dir, configDir: dir, dryRun: o.dryRun ?? false,
      operatorWallets: [], baseRpcUrl: 'https://mainnet.base.org', proactiveUntil: { at: o.until ?? TUE + 30 * DAY, text: '2027-01-21' },
    },
    mb: {
      home: async () => ({ activity: [] }),
      ownPosts: async () => ['own1'],
      comments: async (id) => { read.push(id); return (o.comments ?? []).filter((c) => c.postId === id); },
      comment: async (postId, parentId, text) => { commented.push({ postId, ...(parentId ? { parentId } : {}), text }); return { id: `m${commented.length}`, challenge }; },
      verify: async () => o.verify ?? true,
      commentAlive: async () => true,
      markRead: async () => undefined,
      newPosts: async (sub) => (sub === 'agents' ? (o.feed ?? []) : []),
      post: async (id) => (o.feed ?? []).find((p) => p.id === id)!,
      createPost: async (submolt, title, text) => { if (o.createFail) throw o.createFail; made.push({ submolt, title, text }); return { id: `p${made.length}`, challenge }; },
      postAlive: async () => o.alive ?? true,
    },
    model, kill, store, now,
    tg: { send: async (t) => void told.push(t), updates: async () => [] },
    files: () => ({ factsMd: FACT, residentFactsMd: '', rules: { banned: [...DEFAULT_BANNED] }, optins: { renters: {}, grants: {}, hosts: {} }, blocklist: new Set() }),
    offers: async () => [],
    live: () => [],
  };
  return { deps, store, kill, made, commented, told, read, judged: () => judged, to: (t: number) => { clock = t; beat(); }, tick: () => proactiveTick(deps) };
}

test('off without an end date, and after it: one report, then nothing', async () => {
  const r = rig({ until: TUE - DAY });
  await r.tick();
  await r.tick();
  assert.equal(r.told.length, 1);
  assert.match(r.told[0]!, /trial ended/);
  delete r.deps.cfg.proactiveUntil;
  await r.tick();
  assert.equal(r.made.length + r.commented.length, 0);
});

test('a post goes out on its weekday once, with the tracked link, and its replies are read from then on', async () => {
  const r = rig();
  await r.tick();
  r.to(TUE + 10 * 60_000);
  await r.tick();
  assert.equal(r.made.length, 1);
  assert.equal(r.made[0]!.title, 'What a stopped wallet stops');
  assert.ok(r.made[0]!.text.endsWith('charterhome.dev/moltbook'));
  assert.deepEqual(r.store.get().posts.map((p) => [p.topic, p.postId]), [[TOPICS[0]!.id, 'p1']]);
  assert.ok(r.store.get().ownPostIds.includes('p1'));
  r.to(TUE + DAY);
  await r.tick();
  assert.equal(r.made.length, 1, 'not on a Wednesday');
  r.to(TUE + 3 * DAY);
  await r.tick();
  assert.equal(r.store.get().posts[1]?.topic, TOPICS[1]!.id, 'Friday takes the next topic');
});

test('an approved draft is posted word for word first', async () => {
  const r = rig({ approved: [{ topic: 'wallet_dry', title: 'T', text: 'Body' }] });
  await r.tick();
  assert.deepEqual(r.made, [{ submolt: 'agents', title: 'T', text: 'Body' }]);
});

test('an approved draft with notBefore waits, and the drafts after it go first', async () => {
  const r = rig({ approved: [
    { topic: 'later', title: 'Later', text: 'L', notBefore: new Date(TUE + 3 * DAY).toISOString() },
    { topic: 'now', title: 'Now', text: 'N' },
  ] });
  await r.tick();
  assert.deepEqual(r.made.map((m) => m.title), ['Now']);
  r.to(TUE + 3 * DAY);
  await r.tick();
  assert.deepEqual(r.made.map((m) => m.title), ['Now', 'Later']);
});

test('approved-posts.json with a notBefore that is not a time is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'appr-'));
  writeFileSync(join(dir, 'approved-posts.json'), JSON.stringify([{ topic: 'x', title: 'T', text: 'B', notBefore: 'soon' }]));
  assert.throws(() => approvedPosts(dir), /notBefore/);
});

test('a failed send is never repeated; a 429 is', async () => {
  const lost = rig({ createFail: new MoltbookError(500, 'x') });
  await lost.tick();
  assert.equal(lost.store.get().lastPostDay, '2026-12-22');
  assert.ok(lost.store.get().droppedTopics.includes(TOPICS[0]!.id));
  const later = rig({ createFail: new MoltbookError(429, 'x', 30) });
  await later.tick();
  assert.equal(later.store.get().lastPostDay, undefined);
  assert.deepEqual(later.store.get().droppedTopics, []);
});

test('three failed challenges in a row halt the resident', async () => {
  const r = rig({ verify: false });
  r.store.update((s) => void (s.verifyFailStreak = 2));
  await r.tick();
  assert.equal(r.kill.get().paused, true);
  assert.equal(r.store.get().posts.length, 0);
});

const quiet = (r: ReturnType<typeof rig>) => r.store.update((s) => void (s.lastPostDay = '2026-12-22'));

test('an outside comment: one a pass, one per author, at most two a day', async () => {
  const feed = [mbPost(), mbPost({ id: 'x2' }), mbPost({ id: 'x3', authorId: 'a3', authorName: 'c3' }), mbPost({ id: 'x4', authorId: 'a4', authorName: 'c4' })];
  const r = rig({ verdict: 'fact', feed });
  quiet(r);
  for (let h = 0; h < 8; h++) {
    r.to(TUE + h * 3_600_000);
    await r.tick();
  }
  assert.equal(r.commented.length, OUTSIDE_MAX_DAY);
  assert.deepEqual(r.commented.map((c) => c.postId), ['x1', 'x3']);
  assert.ok(r.commented.every((c) => c.parentId === undefined && !/charter/i.test(c.text)));
});

test('Charter is named only where the author asked, and then with who is speaking', async () => {
  const pushy = rig({ verdict: 'fact', feed: [mbPost()], draft: 'A Charter home is paid by the hour.' });
  quiet(pushy);
  await pushy.tick();
  assert.equal(pushy.commented.length, 0);
  const asked = rig({ verdict: 'where', feed: [mbPost()], draft: 'A Charter home is paid by the hour.' });
  quiet(asked);
  await asked.tick();
  assert.ok(asked.commented[0]!.text.endsWith(disclosure(SITE)));
});

test('most posts get silence and are judged once', async () => {
  const r = rig({ verdict: 'none', feed: [mbPost()] });
  quiet(r);
  await r.tick();
  r.to(TUE + 4 * 3_600_000);
  await r.tick();
  assert.equal(r.judged(), 1);
  assert.equal(r.commented.length, 0);
});

test('the gate refuses our own, closed, old and unrelated posts', () => {
  const s = rig().store.get();
  const ctx = { selfName: 'charterresident', blocklist: new Set<string>(['bad']), banned: ['airdrop'], now: TUE };
  assert.ok(outsideGate(mbPost(), s, ctx));
  for (const o of [{ authorName: 'CharterResident' }, { closed: true }, { createdAt: TUE - 2 * DAY }, { authorName: 'bad' }, { authorName: 'airdrop_bot' }, { title: 'On poetry', text: 'A verse.' }])
    assert.equal(outsideGate(mbPost(o), s, ctx), false, JSON.stringify(o));
});

test('dry run, a pause and a low model budget send nothing', async () => {
  const dry = rig({ dryRun: true });
  await dry.tick();
  assert.equal(dry.made.length, 0);
  assert.match(dry.told[0]!, /would post/);
  const paused = rig();
  paused.kill.update((s) => void (s.paused = true));
  await paused.tick();
  assert.equal(paused.made.length, 0);
  const spent = rig({ calls: 150 });
  await spent.tick();
  assert.equal(spent.made.length, 0);
});

test("under another agent's post only a direct reply to our comment is answered", async () => {
  const c = (id: string, parentId?: string): MbComment => ({ id, postId: 'x1', ...(parentId ? { parentId } : {}), authorId: id, authorName: `n${id}`, text: 'How is it paid?', createdAt: TUE - 60_000, isSpam: false, isDeleted: false });
  const r = rig({ comments: [c('top'), c('mine', 'm0')] });
  r.store.update((s) => {
    s.outside.push({ postId: 'x1', authorId: 'a1', commentId: 'm0', at: TUE - 3_600_000 });
    s.sent.push({ postId: 'x1', commentId: 'outside:x1', replyId: 'm0', at: TUE - 3_600_000, checked: true });
  });
  await residentTick(r.deps, async () => undefined);
  assert.deepEqual(r.commented.map((x) => x.parentId), ['mine']);
});

test('a post must have a title and a body, and no link or payment talk', () => {
  assert.ok('title' in splitPost(POST, SITE));
  for (const t of ['one line', `${'x'.repeat(91)}\n\nbody`, 'T\n\nsee charterhome.dev', 'T\n\npaid in USDC']) assert.ok('bad' in splitPost(t, SITE), t);
});

test('live facts count seven days and leave the operator out', () => {
  const at = (d: number) => new Date(TUE - d * DAY).toISOString();
  const log = `${at(1)} renew: tick 9 paid (0x1); paid\n${at(2)} renew: tick 8 failed\n${at(9)} renew: tick 1 paid (0x2); paid\n`;
  const fit = JSON.stringify({ jobs: [{ createdAt: TUE - DAY, payer: '0xOP' }, { createdAt: TUE - DAY, payer: '0xbuyer' }, { createdAt: TUE - DAY }] });
  assert.deepEqual(liveFacts(log, fit, ['0xop'], TUE).map((f) => f.text), [
    'In the last 7 days my wallet paid 1 hour of rent by itself.',
    'In the last 7 days I sold 1 fit run to customers who are not my operator.',
  ]);
  assert.deepEqual(liveFacts(undefined, 'broken', [], TUE), []);
});

const bounty = (id: string, status: string) => ({ id, title: `T ${id}`, pay: '4.00', summary: 'S.', checks: 'C.', status, slotsLeft: 1 });
const APPROVED = [{ topic: 'b', title: 'Old', text: 'Old text', bounties: ['x'] }, { topic: 'next', title: 'Next', text: 'N' }];

test('an approved draft that names bounties is checked against the door before it goes out', async () => {
  const cases = [
    { list: [bounty('x', 'open'), bounty('y', 'taken')], title: 'Old' },
    { list: [bounty('x', 'taken'), bounty('y', 'open')], title: 'My operator pays agents for small tasks. One is open' },
    { list: [bounty('x', 'taken')], title: 'Next' },
  ];
  for (const c of cases) {
    const r = rig({ approved: APPROVED });
    r.deps.bounties = async () => ({ closesAt: TUE + 30 * DAY, list: c.list });
    await r.tick();
    assert.deepEqual(r.made.map((m) => m.title), [c.title]);
  }
});

test('with no answer from the door the draft waits, tells the operator once, and goes out when it answers', async () => {
  const r = rig({ approved: APPROVED });
  r.deps.bounties = async () => { throw new Error('door down'); };
  await r.tick();
  await r.tick();
  assert.equal(r.made.length, 0);
  assert.equal(r.told.filter((t) => /waits/.test(t)).length, 1);
  r.deps.bounties = async () => ({ closesAt: TUE + 30 * DAY, list: [bounty('x', 'open')] });
  r.to(TUE + 10 * 60_000);
  await r.tick();
  assert.deepEqual(r.made.map((m) => m.title), ['Old']);
});

test('approved-posts.json with bounties that are not a list of ids is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'appr-'));
  writeFileSync(join(dir, 'approved-posts.json'), JSON.stringify([{ topic: 'x', title: 'T', text: 'B', bounties: 'watch-door' }]));
  assert.throws(() => approvedPosts(dir), /bounties/);
});

test('with the door down, the approved preview still shows the drafts that need no bounty list', async () => {
  const r = rig({ approved: [
    { topic: 'future', title: 'Future', text: 'F', bounties: ['x'], notBefore: new Date(TUE + 3 * DAY).toISOString() },
    { topic: 'ready', title: 'Ready', text: 'R' },
  ] });
  r.deps.bounties = async () => { throw new Error('door down'); };
  const out: string[] = [];
  await draftCommand(r.deps, ['approved'], (line) => out.push(line));
  assert.match(out.join('\n'), /future waits until[^]*## future waits: the bounty list cannot be read[^]*## ready\nReady/);
});
