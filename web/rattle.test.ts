import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderChecks, type Check, CLOSING } from './rattle.js';
import { buildRattlePage } from '../scripts/rattle-page.mjs';

const read = (f: string) => readFileSync(new URL(f, import.meta.url), 'utf8');
const rows: Check[] = JSON.parse(read('../docs/rattle-checks.json'));
const COMMIT = JSON.parse(read('../core/bin/built.json')).rattle as string;

const row = (over: Partial<Check>): Check => ({
  id: 'x', rule: 'A rule.', state: 'typescript', source: 'src/x.ts', says: 'It says.', doesNotSay: '', ...over,
});
const proved = (over: Partial<Check> = {}): Check =>
  row({ id: 'p', rule: 'Proved rule.', state: 'proved', kind: 1, setting: 'CHARTER_CORE', spec: 'core/specs/Tick.antt', says: 'Rattle checked this rule.', doesNotSay: 'It does not say more.', ...over });

const HEADINGS = ['Rules Rattle has checked', 'Rattle, with no proof', 'Still TypeScript', 'Done by hand'];
const STATES: Check['state'][] = ['proved', 'rattle', 'typescript', 'by_hand'];

test('the four headings appear in order', () => {
  const html = renderChecks([row({ state: 'by_hand' }), row({ state: 'typescript' }), row({ state: 'rattle' }), proved()], COMMIT);
  const at = HEADINGS.map((h) => html.indexOf(`>${h}<`));
  assert.ok(at.every((i) => i >= 0), String(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
});

test('a section with no rows is left out', () => {
  const html = renderChecks([proved()], COMMIT);
  assert.match(html, /Rules Rattle has checked/);
  for (const h of HEADINGS.slice(1)) assert.doesNotMatch(html, new RegExp(h));
});

test('a proved row with no spec link throws, naming the row', () => {
  assert.throws(() => renderChecks([proved({ id: 'no-spec', spec: undefined })], COMMIT), /no-spec/);
  assert.throws(() => renderChecks([proved({ id: 'empty-spec', spec: '' })], COMMIT), /empty-spec/);
});

test('a proved row with no compiler commit throws, naming the row; other rows need none', () => {
  assert.throws(() => renderChecks([proved({ id: 'no-commit' })]), /no-commit/);
  assert.throws(() => renderChecks([proved({ id: 'no-commit' })], ''), /no-commit/);
  assert.match(renderChecks([row({ rule: 'TS rule.' })]), /TS rule\./);
});

test('a proved row with no setting throws, naming the row', () => {
  assert.throws(() => renderChecks([proved({ id: 'no-setting', setting: undefined })], COMMIT), /no-setting/);
});

test('a rule of the host in Rattle says that it is always on there, and names no setting; it cannot have both', () => {
  const html = renderChecks([proved({ setting: undefined, alwaysOn: true })], COMMIT);
  assert.match(html, /part of the host in Rattle and is always on there\. A host that runs the TypeScript version does not have it\./);
  assert.doesNotMatch(html, /only while the setting/);
  assert.throws(() => renderChecks([proved({ id: 'both', alwaysOn: true })], COMMIT), /both/);
});

test('one compiler built both programs, so the commit the page shows is right for the host too', () => {
  assert.equal(JSON.parse(read('../rattle/bin/built.json')).rattle, COMMIT);
});

test('a proved row names its setting, and says whose commit is shown', () => {
  const html = renderChecks([proved()], COMMIT);
  assert.match(html, /only while the setting <code>CHARTER_CORE<\/code> is <code>on<\/code>/);
  assert.match(html, /commit of the Rattle compiler that built the program/);
});

test('the page says near its top where the checked rules are switched on, and that a check decides only while its setting is on, and does not promise a check on every row', () => {
  const page = read('./rattle.html');
  const top = page.slice(0, page.indexOf('<!--checks-->'));
  assert.match(top, /switched on in Charter's own door, grant fund, allowance biller and hosts\..*decides only while that setting is on.*someone else chooses for itself/);
  assert.doesNotMatch(top, /what the check says/);
  assert.doesNotMatch(top, /Anthropic/);
});

test('a proved row shows rule, says, doesNotSay, a GitHub spec link and the binary commit', () => {
  const html = renderChecks([proved()], COMMIT);
  assert.match(html, /Proved rule\./);
  assert.match(html, /Rattle checked this rule\./);
  assert.match(html, /It does not say more\./);
  assert.match(html, /href="https:\/\/github\.com\/drew-dot-com\/charter\/blob\/main\/core\/specs\/Tick\.antt"/);
  assert.ok(html.includes(COMMIT));
});

test('typescript and by_hand rows show rule and says, with no spec link', () => {
  const html = renderChecks([row({ rule: 'TS rule.', says: 'TS says.', spec: 'core/specs/Nope.antt' }), row({ state: 'by_hand', rule: 'Hand rule.', says: 'Hand says.' })], COMMIT);
  assert.match(html, /TS rule\./);
  assert.match(html, /Hand says\./);
  assert.doesNotMatch(html, /href=/);
  assert.doesNotMatch(html, /does not say/i);
});

test('every value from the JSON is escaped', () => {
  const html = renderChecks([proved({ rule: '<img src=x onerror=1>', says: '"quoted" & <b>', doesNotSay: "<script>alert(1)</script>", spec: 'core/specs/a"b.antt' })], COMMIT);
  assert.doesNotMatch(html, /<img|<b>|<script/);
  assert.doesNotMatch(html, /a"b/);
});

test('the real file renders: no em dash, no count, no date, no banned claims, Anthropic only in the closing', () => {
  const html = renderChecks(rows, COMMIT) + read('./rattle.html') + read('./rattle.ts');
  const text = renderChecks(rows, COMMIT).replaceAll(COMMIT, '');
  assert.doesNotMatch(html, /\u2014/);
  assert.doesNotMatch(text, /\b\d+\s+(of\s+\w+\s+)?(rules?|checks?|rows?|proofs?)\b/i);
  assert.doesNotMatch(text, /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen)\s+(rules?|checks?|proofs?)\b/i);
  assert.doesNotMatch(text, /\b(20\d\d|updated|as of|last checked)\b/i);
  assert.doesNotMatch(text, /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/);
  assert.doesNotMatch(text, /proved door|verified|certified|secure/i);
  // Anthropic is named only by the fixed closing paragraph, to disclaim affiliation.
  assert.doesNotMatch(text.slice(0, text.lastIndexOf('<p>')), /Anthropic/);
});

test('the fixed closing paragraph is present word for word', () => {
  assert.equal(CLOSING, "Rattle is a research preview from Anthropic, and its authors say not to use it to verify untrusted code. Charter is not affiliated with Anthropic. A rule on this page was checked for the numbers the program is sent; the records behind those numbers are kept by code that Rattle has not proved. No proof here says anything about speed, timing, or Rattle's own bugs.");
  assert.ok(renderChecks([proved()], COMMIT).includes(CLOSING.replace("'", '&#39;')) || renderChecks([proved()], COMMIT).includes(CLOSING));
});

test('page shell: title, door CSP', () => {
  const page = read('./rattle.html');
  assert.match(page, /<title>All in on Rattle: what Rattle checks in Charter<\/title>/);
  assert.doesNotMatch(page, /<style|style=|<script(?![^>]*src=)|data:font/i);
});

const text = (html: string) => html.replaceAll('&#39;', "'").replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

test('the built page carries the whole list in its HTML, with no script to run', async () => {
  const out = mkdtempSync(join(tmpdir(), 'rattle-page-'));
  await buildRattlePage(fileURLToPath(new URL('../', import.meta.url)), out);
  const html = readFileSync(join(out, 'rattle.html'), 'utf8');
  const at = HEADINGS.filter((_, i) => rows.some((r) => r.state === STATES[i])).map((h) => html.indexOf(`<h2>${h}</h2>`));
  assert.ok(at.length > 0 && at.every((i) => i >= 0), String(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  const first = rows.find((r) => r.state === 'proved')!;
  assert.ok(text(html).includes(first.rule));
  assert.ok(text(html).includes(first.says));
  assert.ok(text(html).includes(CLOSING));
  assert.ok(html.includes(`<code>${COMMIT}</code>`));
  assert.doesNotMatch(html, /<script|<!--checks-->|Loading/i);
  const visible = html.replaceAll(COMMIT, '');
  assert.doesNotMatch(visible, /\u2014/);
  assert.doesNotMatch(visible, /\b\d+\s+(of\s+\w+\s+)?(rules?|checks?|rows?|proofs?)\b/i);
  assert.doesNotMatch(visible, /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen)\s+(rules?|checks?|proofs?)\b/i);
  assert.doesNotMatch(visible, /\b(20\d\d|updated|as of|last checked)\b/i);
  assert.doesNotMatch(visible, /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/);
  assert.equal(readFileSync(join(out, 'rattle-checks.json'), 'utf8'), read('../docs/rattle-checks.json'));
});

// Then a machine that has just built the one takes the website of the other from there, with the same file times, and an ETag is the same from both servers.
test('the images of the door and of charter-pages build the website with the same lines', () => {
  const stage = (file: string): string[] => {
    const lines = read(`../deploy/${file}/Dockerfile`).split('\n').filter((line) => line !== '' && !line.startsWith('#'));
    const [from, next] = lines.flatMap((line, at) => (line.startsWith('FROM ') ? [at] : []));
    return lines.slice(from, next);
  };
  assert.match(stage('door')[0]!, / AS build$/);
  assert.ok(stage('door').some((line) => line.startsWith('RUN npm run build')));
  assert.deepEqual(stage('pages'), stage('door'));
});

// Every image that runs `npm run build` builds the web from what it copies in, and .dockerignore decides what it may copy.
test('every image that runs npm run build has the files the page is built from', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const files = ['deploy', 'jobs'].flatMap((d) => readdirSync(join(root, d), { recursive: true, encoding: 'utf8' }).map((f) => join(d, f)))
    .filter((f) => /(^|\/)Dockerfile[^/]*$/.test(f) && !f.includes('node_modules'));
  const built = files.filter((f) => /^RUN npm run build/m.test(readFileSync(join(root, f), 'utf8')));
  assert.deepEqual(built.sort(), ['deploy/allow/Dockerfile', 'deploy/door/Dockerfile', 'deploy/fund/Dockerfile', 'deploy/pages/Dockerfile']);
  for (const file of built) {
    const dockerfile = readFileSync(join(root, file), 'utf8');
    const buildStage = dockerfile.slice(0, dockerfile.indexOf('RUN npm run build'));
    for (const f of ['docs/rattle-checks.json', 'core/bin/built.json']) assert.ok(buildStage.includes(`COPY ${f} `), `${file}: ${f}`);
  }
  const ignore = read('../.dockerignore').split('\n');
  assert.ok(!ignore.includes('docs'));
  assert.ok(ignore.indexOf('!docs/rattle-checks.json') > ignore.indexOf('docs/*'));
});
