import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Keeps the Hermes skill true to the command line it teaches. Hermes's own
 * skill linter checks the format at install time; these are the parts that
 * would drift when `mcp/src/cli.ts` changes under the skill — a renamed
 * command, a dropped flag, a version bump, a changed default cap.
 */

/** Hermes shows an agent only this many characters of a description. */
const DESC_LIMIT = 60;
const MARKETING = [
  'powerful', 'comprehensive', 'seamless', 'advanced', 'cutting-edge',
  'state-of-the-art', 'revolutionary', 'robust',
];

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, p), 'utf8');
const skill = read('charter-compute/SKILL.md');
const readme = read('README.md');
const cli = read('../../mcp/src/cli.ts');
const mcpVersion = JSON.parse(read('../../mcp/package.json')).version;
/** Places a `CHARTER_*` name the documents use may be read or documented. */
const envSources = [
  cli,
  read('../../docs/env.md'),
  read('../../jobs/home/home-user.sh'),
  read('../../jobs/hermes/hermes-home.sh'),
  read('../../README.md'),
  read('../../deploy/host/env.example'),
];

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, 'SKILL.md starts with a frontmatter block');
  const out = { raw: m[1] };
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_]+):(\s*)(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[3].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }
  return out;
}

function usageBlock() {
  const m = /export const USAGE = `([\s\S]*?)`;/.exec(cli);
  assert.ok(m, 'cli.ts still has `export const USAGE`');
  return m[1];
}

/** `command -> {flags, paid}` from the CLI's usage text. */
function usageCommands() {
  const out = new Map();
  let current;
  for (const line of usageBlock().split('\n')) {
    const start = /^ {2}charter-mcp(?: ([a-z-]+))?(.*)$/.exec(line);
    if (start) {
      current = start[1] ?? '';
      if (!out.has(current)) out.set(current, { flags: new Set(), paid: false });
    } else if (!(current !== undefined && /^ {10,}/.test(line))) {
      current = undefined;
    }
    if (current === undefined) continue;
    for (const f of line.matchAll(/--[a-z-]+/g)) out.get(current).flags.add(f[0]);
    if (/\bPAID,/.test(line)) out.get(current).paid = true;
  }
  return out;
}

/** Every `charter-mcp@<version> <command> [--flags]` a document shows. */
function shown(text, label) {
  const found = [];
  for (const m of text.matchAll(/charter-mcp@([\d.]+) ([a-z-]+)([^\n`]*)/g)) {
    found.push({
      version: m[1],
      command: m[2],
      flags: [...m[3].matchAll(/--[a-z-]+/g)].map((f) => f[0]),
      label,
    });
  }
  return found;
}

function filesUnder(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

test('the skill is a valid Hermes skill', () => {
  const fm = frontmatter(skill);
  assert.equal(fm.name, 'charter-compute', 'the name equals the directory Hermes installs it under');
  assert.match(fm.name, /^[a-z0-9][a-z0-9_-]*$/);
  assert.ok(
    fm.description.length <= DESC_LIMIT,
    `description is ${fm.description.length} characters, at most ${DESC_LIMIT} are shown`,
  );
  for (const word of MARKETING) {
    assert.ok(!fm.description.toLowerCase().includes(word), `description avoids "${word}"`);
  }
  assert.match(fm.version, /^\d+\.\d+\.\d+$/);
  assert.ok(fm.author && fm.author.length > 0);
  assert.equal(fm.license, 'MIT', 'integrations/ is MIT (integrations/LICENSE)');
  assert.match(read('../LICENSE'), /^MIT License/);
  for (const key of ['platforms', 'metadata']) assert.ok(fm[key] !== undefined, `frontmatter has ${key}`);
  assert.match(fm.raw, /^metadata:\n  hermes:\n    tags: /m, 'metadata.hermes carries tags');
  assert.match(skill, /^## When to Use$/m, 'Hermes asks for a `## When to Use` section');
  assert.ok(skill.length < 24_000, 'the body stays within the soft budget Hermes loads');
});

test('every command and flag shown exists in the CLI usage, at the published version', () => {
  const usage = usageCommands();
  const all = [...shown(skill, 'SKILL.md'), ...shown(readme, 'README.md')];
  assert.ok(all.length >= 12, 'the documents show the commands');
  for (const { version, command, flags, label } of all) {
    assert.equal(version, mcpVersion, `${label}: pins charter-mcp@${mcpVersion}`);
    assert.ok(usage.has(command), `${label}: \`${command}\` is a charter-mcp command`);
    for (const f of flags) {
      assert.ok(usage.get(command).flags.has(f), `${label}: \`${command}\` takes ${f}`);
    }
  }
});

test('the skill walks the whole flow: look, pay, collect, report', () => {
  const commands = new Set(shown(skill, 'SKILL.md').map((c) => c.command));
  for (const c of ['offers', 'wallet', 'run-python', 'run-rattle', 'fetch', 'rent-home',
    'lease', 'extend', 'sleep', 'wake', 'receipt', 'pitch', 'grant']) {
    assert.ok(commands.has(c), `the skill shows \`${c}\``);
  }
  const beforeSpend = skill.slice(0, skill.indexOf('## Pay for one job'));
  assert.equal(
    shown(beforeSpend, 'SKILL.md').map((c) => c.command).join(),
    'offers,wallet',
    'offers and wallet come first, in that order, before any paid command',
  );
  assert.ok(skill.includes('--image charter-hermes'), 'the skill names the charter-hermes image');
  assert.match(skill, /^## Report$/m);
  assert.match(skill, /leaseId/);
  assert.match(skill, /what was paid/i);
});

test('every command that costs money sits under a heading that says so', () => {
  const paid = [...usageCommands()].filter(([, v]) => v.paid).map(([k]) => k);
  assert.ok(paid.length >= 4, `the usage marks the paid commands (${paid.join(', ')})`);
  for (const command of paid) {
    const at = skill.indexOf(`charter-mcp@${mcpVersion} ${command}`);
    assert.ok(at >= 0, `the skill shows \`${command}\``);
    const headings = [...skill.slice(0, at).matchAll(/^## (.*)$/gm)];
    const heading = headings.at(-1)?.[1] ?? '';
    assert.match(heading, /pay/i, `\`${command}\` is shown under "${heading}", which says it pays`);
  }
});

test('the caps stated are the CLI defaults, and the agent is told not to change them', () => {
  const block = usageBlock();
  const stated = /At most ([\d.]+) USDC an hour and ([\d.]+) USDC a day/.exec(skill);
  assert.ok(stated, 'the skill states both caps');
  assert.equal(Number(stated[1]), Number(/CHARTER_MAX_USDC_PER_HOUR \(([\d.]+)\)/.exec(block)[1]));
  assert.equal(Number(stated[2]), Number(/CHARTER_MAX_USDC_PER_DAY \(([\d.]+)\)/.exec(block)[1]));
  assert.match(skill, /you do not change them/);
  for (const [, name] of `${skill}\n${readme}`.matchAll(/\b(CHARTER_[A-Z_]+)\b/g)) {
    assert.ok(envSources.some((s) => s.includes(name)), `${name} is read or documented in the repo`);
  }
});

test('the never-do rules are there, in the skill and in the README', () => {
  for (const [label, text] of [['SKILL.md', skill], ['README.md', readme]]) {
    assert.match(text, /^## Never$/m, `${label} has a Never section`);
    assert.match(text, /Never print the key file/, `${label}: never print the key file`);
    assert.match(text, /Never pay above the cap/, `${label}: never pay above the cap`);
  }
  assert.match(skill, /Two failures in a row mean stop and report/);
  assert.match(skill, /whoever\s+holds it can read the lease/i, 'the lease id goes to the operator');
});

test('the README installs the skill on a stock Hermes and in the Hermes home image', () => {
  assert.match(readme, /hermes skills install drew-dot-com\/charter\/integrations\/hermes\/charter-compute/);
  assert.match(readme, /hermes skills install https:\/\/raw\.githubusercontent\.com\/drew-dot-com\/charter\//);
  assert.match(readme, /~\/\.hermes\/skills/);
  assert.match(readme, /hermes skills list/);
  assert.match(readme, /jobs\/hermes\/Dockerfile/);
  assert.match(readme, /rent-home keys\.pub --image charter-hermes/);
  assert.match(readme, /HERMES_VERSION/);
  assert.match(readme, /CHARTER_ALLOW_IMAGES/);
});

test('no key or credential is committed under integrations/hermes', () => {
  for (const file of filesUnder(here)) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!/0x[0-9a-fA-F]{64}/.test(text), `${file} has no 32-byte hex value (a private key)`);
    assert.ok(!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text), `${file} has no PEM private key`);
  }
});
