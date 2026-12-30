/**
 * The example's real AI SDK loop and MCP client against a fake charter-mcp over stdio.
 * A scripted mock model stands in for the LLM. No network, no payment, no real key.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Experimental_StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { MockLanguageModelV4 } from 'ai/test';
import { MODEL_TOOLS, filterModelTools } from '../src/charter-agent.ts';
import { CHARTER_MCP, charterMcpEnv, main } from '../src/rent-home.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const FAKE = join(HERE, 'fake-charter-mcp.ts');
const LEASE = '0123456789abcdef0123456789abcdef';
const PAID = new Set(['charter_rent_home', 'charter_extend']);

type Call = { toolName: string; input: Record<string, unknown> };
type Results = { toolName: string; text: string }[];

/** A model that plays a fixed policy over the tool results it has seen so far. */
function scriptedModel(policy: (results: Results, step: number) => Call[]) {
  let step = 0;
  const offered: string[][] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (options: any) => {
      offered.push((options.tools ?? []).map((t: any) => t.name).sort());
      const results: Results = [];
      for (const m of options.prompt) {
        if (m.role !== 'tool') continue;
        for (const p of m.content) if (p.type === 'tool-result') results.push({ toolName: p.toolName, text: p.output.type === 'text' ? p.output.value : JSON.stringify(p.output.value) });
      }
      const calls = policy(results, step++);
      const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
      if (calls.length === 0) return { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] };
      return {
        content: calls.map((c, i) => ({ type: 'tool-call', toolCallId: `call-${step}-${i}`, toolName: c.toolName, input: JSON.stringify(c.input) })),
        finishReason: { unified: 'tool-calls', raw: undefined },
        usage,
        warnings: [],
      };
    },
  });
  return { model, steps: () => step, offered };
}

/** What a well-behaved model does: rent, read the lease until ssh shows, extend one hour. */
const goodPolicy = (results: Results): Call[] => {
  const last = results.at(-1);
  if (!results.some((r) => r.toolName === 'charter_rent_home')) return [{ toolName: 'charter_rent_home', input: {} }];
  if (last?.toolName === 'charter_extend' || last?.text.startsWith('Stopped') || last?.text.startsWith('Dry run')) return [];
  if (last?.toolName === 'charter_lease' && last.text.includes('"ssh"')) return [{ toolName: 'charter_extend', input: { leaseId: LEASE, hours: 1 } }];
  return [{ toolName: 'charter_lease', input: { leaseId: LEASE } }];
};

interface Run {
  code: number;
  out: string;
  err: string;
  calls: { tool: string; args: any; env: { hour: string | null; noNewKey: string | null; modelKey: string | null; secrets: string[]; keys: string[] } }[];
  offered: string[][];
  fetched: string[];
  modelSteps: number;
  evidence: string;
  sleeps: number[];
}

async function run(opts: { scenario?: string; argv?: string[]; env?: Record<string, string>; policy?: (r: Results, s: number) => Call[]; keyFile?: boolean } = {}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'charter-vercel-'));
  const log = join(dir, 'calls.jsonl');
  writeFileSync(log, '');
  const pub = join(dir, 'home.pub');
  writeFileSync(pub, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFake test\n');
  // A placeholder path only: the example never reads it, and the fake server has no wallet.
  const keyFile = join(dir, 'mcp.key');
  writeFileSync(keyFile, '');
  const evidence = join(dir, 'evidence.json');
  const { model, steps, offered } = scriptedModel(opts.policy ?? goodPolicy);
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const fetched: string[] = [];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    DEEPSEEK_API_KEY: 'sk-test-not-a-real-key',
    ...(opts.keyFile === false ? {} : { CHARTER_MCP_KEY_FILE: keyFile }),
    ...opts.env,
  };
  const code = await main(['--ssh-public-key-file', pub, '--evidence-file', evidence, '--poll-interval-seconds', '5', '--poll-timeout-seconds', '15', ...(opts.argv ?? [])], {
    env,
    model: { model, label: 'mock/scripted' },
    transport: (mcpEnv) =>
      new Experimental_StdioMCPTransport({
        command: process.execPath,
        args: ['--import', 'tsx', FAKE],
        cwd: ROOT,
        env: { ...mcpEnv, FAKE_SCENARIO: opts.scenario ?? 'ok', FAKE_CALL_LOG: log },
      }),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    // Stands in for the public Base RPC: every receipt read answers status 0x1.
    fetch: (async (_url: string, init: { body: string }) => {
      const { params } = JSON.parse(init.body);
      fetched.push(params[0]);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: opts.scenario === 'reverted' ? '0x0' : '0x1' } }));
    }) as unknown as typeof fetch,
  });
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { code, out: out.join('\n'), err: err.join('\n'), calls, modelSteps: steps(), offered, fetched, evidence: existsSync(evidence) ? readFileSync(evidence, 'utf8') : '', sleeps };
}

const tools = (r: Run) => r.calls.map((c) => c.tool);
const paidCalls = (r: Run) => r.calls.filter((c) => PAID.has(c.tool));

test('rents, reads the SSH address and extends one hour, printing the lease and both Base txs', async () => {
  const r = await run();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(tools(r), ['charter_offers', 'charter_wallet', 'charter_rent_home', 'charter_lease', 'charter_extend', 'charter_lease']);
  assert.deepEqual(r.calls[2]!.args.sshKeys, ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFakeFake test']);
  assert.deepEqual(r.calls[4]!.args, { leaseId: LEASE, hours: 1 });
  const A = `0x${'a'.repeat(64)}`;
  const B = `0x${'b'.repeat(64)}`;
  assert.deepEqual(r.fetched.sort(), [A, B]);
  assert.equal(
    r.out,
    [
      `leaseId:       ${LEASE}`,
      `open tx:       ${A}  https://basescan.org/tx/${A}`,
      `extend tx:     ${B}  https://basescan.org/tx/${B}`,
      'USDC paid:     0.024',
      'paidThrough:   2026-12-14T14:00:00Z',
      'ssh:           Plain SSH: ssh -p 22000 tenant@192.0.2.10',
      'receipt check: open status 0x1, extend status 0x1, paidIntervals: 2 -> ok',
    ].join('\n'),
  );
  assert.deepEqual(JSON.parse(r.evidence), {
    leaseId: LEASE,
    openTx: A,
    openTxUrl: `https://basescan.org/tx/${A}`,
    extendTx: B,
    extendTxUrl: `https://basescan.org/tx/${B}`,
    usdcPaid: '0.024',
    paidThrough: '2026-12-14T14:00:00Z',
    ssh: 'Plain SSH: ssh -p 22000 tenant@192.0.2.10',
    receiptCheck: { openTxStatus: '0x1', extendTxStatus: '0x1', paidIntervals: 2, ok: true },
  });
});

test('a reverted transaction fails the receipt check and exits 1', async () => {
  const r = await run({ scenario: 'reverted' });
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.evidence).receiptCheck.ok, false);
  assert.match(r.err, /receipt check did not pass/);
});

test('pins charter-mcp to exactly 0.10.0', () => {
  assert.deepEqual(CHARTER_MCP, ['-y', 'charter-mcp@0.10.0']);
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.deepEqual([...new Set(readme.match(/charter-mcp@[\w.]+/g))], ['charter-mcp@0.10.0']);
  const pkg = readFileSync(join(ROOT, 'package.json'), 'utf8');
  assert.deepEqual([...new Set(pkg.match(/charter-mcp@[\w.]+/g))], ['charter-mcp@0.10.0']);
});

test('the model is shown only charter_offers, charter_rent_home, charter_lease and charter_extend', async () => {
  assert.deepEqual(
    filterModelTools([{ name: 'charter_offers' }, { name: 'charter_wallet' }, { name: 'charter_run_python' }, { name: 'charter_rent_home' }, { name: 'charter_lease' }, { name: 'charter_extend' }, { name: 'charter_pitch' }]).map((t) => t.name),
    ['charter_offers', 'charter_rent_home', 'charter_lease', 'charter_extend'],
  );
  const r = await run();
  assert.equal(r.code, 0, r.err);
  assert.ok(r.offered.length > 0);
  for (const names of r.offered) assert.deepEqual(names, [...MODEL_TOOLS].sort());
  assert.ok(!r.calls.some((c) => ['charter_run_python', 'charter_fetch_pages', 'charter_pitch', 'charter_wallet_extra'].includes(c.tool)));
});

test('charter-mcp gets only CHARTER_* and the runtime allowlist; API and cloud keys are stripped', async () => {
  const secrets = { OPENAI_API_KEY: 'sk-o', DEEPSEEK_API_KEY: 'sk-d', ANTHROPIC_API_KEY: 'sk-a', AWS_SECRET_ACCESS_KEY: 'aws', GITHUB_TOKEN: 'ghp', NPM_CONFIG_REGISTRY: 'x' };
  const allowed = { PATH: '/bin', HOME: '/h', NODE_EXTRA_CA_CERTS: '/ca', SSL_CERT_FILE: '/c', HTTP_PROXY: 'h', HTTPS_PROXY: 'hs', NO_PROXY: 'n', http_proxy: 'h', https_proxy: 'hs', no_proxy: 'n', CHARTER_DOOR_URL: 'https://door' };
  const env = charterMcpEnv({ ...secrets, ...allowed });
  for (const k of Object.keys(secrets)) assert.equal(k in env, false, k);
  assert.deepEqual(env, { ...allowed, CHARTER_MAX_USDC_PER_HOUR: '0.02', CHARTER_MCP_NO_NEW_KEY: '1' });

  // End to end: what the spawned server actually sees.
  const r = await run({ env: secrets });
  assert.equal(r.code, 0, r.err);
  for (const c of r.calls) assert.deepEqual(c.env.secrets, []);
  assert.ok(!r.calls[0]!.env.keys.includes('GITHUB_TOKEN'));
});

test('starts charter-mcp with the tick cap, no new key, and no model API key', async () => {
  const r = await run({ env: { CHARTER_MAX_USDC_PER_HOUR: '5' } });
  assert.equal(r.code, 0, r.err);
  for (const c of r.calls) assert.deepEqual([c.env.hour, c.env.noNewKey, c.env.modelKey], ['0.02', '1', null]);
  const lower = await run({ env: { CHARTER_MAX_USDC_PER_HOUR: '0.015' } });
  assert.equal(lower.calls[0]!.env.hour, '0.015');
});

test('a refused charter_offers stops the run before any paid call', async () => {
  const r = await run({ scenario: 'offers-refused' });
  assert.equal(r.code, 1);
  assert.deepEqual(tools(r), ['charter_offers']);
  assert.equal(r.modelSteps, 0);
  assert.match(r.err, /charter_offers refused, so nothing was paid: Error: GET \/v1\/offers answered 503/);
  assert.equal(r.evidence, '');
});

test('a tick price over 0.02 USDC is refused before any paid call', async () => {
  const r = await run({ scenario: 'expensive' });
  assert.equal(r.code, 1);
  assert.deepEqual(tools(r), ['charter_offers']);
  assert.equal(r.modelSteps, 0);
  assert.match(r.err, /costs 0\.05 USDC per interval, over this example's cap of 0\.02; nothing was paid/);
});

test('a day cap that cannot cover both ticks is refused before any paid call', async () => {
  const r = await run({ scenario: 'day-cap' });
  assert.equal(r.code, 1);
  assert.deepEqual(paidCalls(r), []);
  assert.match(r.err, /day cap leaves 0\.01 USDC today; this run needs 0\.024/);
});

test('a wallet with no key is refused before any paid call', async () => {
  const r = await run({ scenario: 'no-key' });
  assert.equal(r.code, 1);
  assert.deepEqual(paidCalls(r), []);
  assert.match(r.err, /paid tools are off/);
});

test('a model that asks for more never gets past one rent and one one-hour extend', async () => {
  const greedy = (results: Results, step: number): Call[] => {
    const rent = { toolName: 'charter_rent_home', input: {} };
    const ext = (hours: number) => ({ toolName: 'charter_extend', input: { leaseId: LEASE, hours } });
    return [[rent, rent], [ext(1)], [{ toolName: 'charter_lease', input: { leaseId: LEASE } }], [ext(24)], [ext(1), ext(1)], [rent]][step] ?? [];
  };
  const r = await run({ policy: greedy });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(
    paidCalls(r).map((c) => [c.tool, c.args.hours ?? null]),
    [
      ['charter_rent_home', null],
      ['charter_extend', 1],
    ],
  );
});

test('waits between lease reads until the SSH address is published', async () => {
  const r = await run({ scenario: 'ssh-later' });
  assert.equal(r.code, 0, r.err);
  // Three reads by the model until ssh shows, then the code's read after the extend (counted at once).
  assert.equal(r.calls.filter((c) => c.tool === 'charter_lease').length, 4);
  assert.deepEqual(r.sleeps, [5000, 5000]);
  assert.deepEqual(tools(r).slice(-2), ['charter_extend', 'charter_lease']);
});

test('re-reads the lease after the extend until the door counts it (paidIntervals 1, then 2)', async () => {
  const r = await run({ scenario: 'extend-lag' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(tools(r).slice(-3), ['charter_extend', 'charter_lease', 'charter_lease']);
  assert.deepEqual(r.sleeps, [2000]);
  assert.match(r.err, /paidIntervals 1, the door has not counted the extend yet \(read 1 of 31\)/);
  const ev = JSON.parse(r.evidence);
  assert.equal(ev.paidThrough, '2026-12-14T14:00:00Z');
  assert.deepEqual(ev.receiptCheck, { openTxStatus: '0x1', extendTxStatus: '0x1', paidIntervals: 2, ok: true });
});

test('a lease that never counts the extend times out after ~60 s, exits 1 and still prints both txs', async () => {
  const r = await run({ scenario: 'extend-uncounted' });
  assert.equal(r.code, 1);
  assert.deepEqual(paidCalls(r).map((c) => c.tool), ['charter_rent_home', 'charter_extend']);
  assert.equal(tools(r).slice(tools(r).indexOf('charter_extend') + 1).filter((t) => t === 'charter_lease').length, 31);
  assert.deepEqual(r.sleeps, Array(30).fill(2000));
  assert.match(r.err, /the extend was paid, but the lease still showed paidIntervals 1 after 31 reads over 60 s/);
  assert.match(r.out, new RegExp(`open tx:\\s+0x${'a'.repeat(64)}`));
  assert.match(r.out, new RegExp(`extend tx:\\s+0x${'b'.repeat(64)}`));
  const ev = JSON.parse(r.evidence);
  assert.equal(ev.complete, false);
  assert.equal(ev.extendTx, `0x${'b'.repeat(64)}`);
  assert.equal(ev.receiptCheck.paidIntervals, 1);
  assert.equal(ev.receiptCheck.ok, false);
});

test('an SSH address that never appears stops after the rent, without paying the extension', async () => {
  const r = await run({ scenario: 'never-ssh' });
  assert.equal(r.code, 1);
  assert.deepEqual(paidCalls(r).map((c) => c.tool), ['charter_rent_home']);
  assert.match(r.err, /SSH address was not published after 4 reads; the extension was not paid/);
  const ev = JSON.parse(r.evidence);
  assert.equal(ev.complete, false);
  assert.equal(ev.leaseId, LEASE);
  assert.equal(ev.extendTx, null);
  assert.equal(ev.receiptCheck.ok, false);
});

test('a refused rent stops the run and pays nothing more', async () => {
  const r = await run({ scenario: 'rent-refused' });
  assert.equal(r.code, 1);
  assert.deepEqual(paidCalls(r).map((c) => c.tool), ['charter_rent_home']);
  assert.match(r.err, /charter_rent_home refused: Error: the door answered busy/);
});

test('--dry-run reads offers and wallet, runs the agent, and stops before the first paid call', async () => {
  const r = await run({ argv: ['--dry-run'], keyFile: false, scenario: 'no-key' });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(tools(r), ['charter_offers', 'charter_wallet']);
  const out = JSON.parse(r.out);
  assert.equal(out.dryRun, true);
  assert.equal(out.stoppedBefore.tool, 'charter_rent_home');
  assert.equal(out.usdcPerInterval, '0.012');
  assert.match(out.warnings[0], /paid tools are off/);
});

test('usage errors exit 2 before charter-mcp starts', async () => {
  const noKey = await run({ keyFile: false });
  assert.equal(noKey.code, 2);
  assert.match(noKey.err, /set CHARTER_MCP_KEY_FILE/);
  assert.deepEqual(noKey.calls, []);

  const inRepo = await run({ env: { CHARTER_MCP_KEY_FILE: join(ROOT, 'package.json') } });
  assert.equal(inRepo.code, 2);
  assert.match(inRepo.err, /inside the repository/);

  const priv = await run({ argv: ['--ssh-public-key-file', join(ROOT, 'package.json')] });
  assert.equal(priv.code, 2);
  assert.match(priv.err, /must be a \.pub file/);
});

test('refuses before any paid call when an affordable home offer bills shorter than an hour (#3864)', async () => {
  const r = await run({ scenario: 'half-hour' });
  assert.equal(r.code, 1);
  assert.match(r.err, /1800s.*under 3600s/);
  assert.deepEqual(paidCalls(r), []);
});
