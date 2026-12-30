/**
 * A stand-in for charter-mcp and the door behind it, over stdio: same tool names, same answer
 * shapes, no network and no payment. FAKE_SCENARIO picks the door's behaviour; every call is
 * appended to FAKE_CALL_LOG as one JSON line, with the environment the server was started with.
 */
import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const scenario = process.env.FAKE_SCENARIO ?? 'ok';
const logFile = process.env.FAKE_CALL_LOG!;
const LEASE = '0123456789abcdef0123456789abcdef';
const OPEN_TX = `0x${'a'.repeat(64)}`;
const EXTEND_TX = `0x${'b'.repeat(64)}`;
let leaseReads = 0;
let extended = false;
/** Lease reads since the extend: the door may count the extend a few seconds late. */
let readsSinceExtend = 0;
const SECRETS = ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY'];

const record = (tool: string, args: unknown) => appendFileSync(logFile, `${JSON.stringify({ tool, args, env: { hour: process.env.CHARTER_MAX_USDC_PER_HOUR ?? null, noNewKey: process.env.CHARTER_MCP_NO_NEW_KEY ?? null, modelKey: process.env.DEEPSEEK_API_KEY ?? null, secrets: SECRETS.filter((k) => k in process.env), keys: Object.keys(process.env).sort() } })}\n`);
const text = (o: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(o, null, 2) }] });
const fail = (m: string) => ({ content: [{ type: 'text' as const, text: `Error: ${m}` }], isError: true });

const price = scenario === 'expensive' ? '0.05' : '0.012';
const server = new McpServer({ name: 'charter', version: '0.10.0-fake' });

server.registerTool('charter_offers', { description: 'Free. The machines for rent on Charter right now.', inputSchema: {} }, async () => {
  record('charter_offers', {});
  if (scenario === 'offers-refused') return fail('GET /v1/offers answered 503');
  return text({
    offers: [{ offerId: 'fake:hel1-1', usdcPerInterval: price, intervalSeconds: scenario === 'half-hour' ? 1800 : 3600, images: ['charter-job-python', 'charter-home'], home: { diskGiB: 10, slots: 6, free: 4, tested: true }, record: { probesPassed: 10 } }],
    maxUsdcPerHour: process.env.CHARTER_MAX_USDC_PER_HOUR ?? '0.02',
    maxUsdcPerDay: '0.5',
    spentTodayUsdc: '0',
  });
});

server.registerTool('charter_wallet', { description: 'Free. The wallet this server pays Charter from.', inputSchema: {} }, async () => {
  record('charter_wallet', {});
  if (scenario === 'no-key') return text({ address: null, paidTools: 'off', why: 'no key at /nowhere and CHARTER_MCP_NO_NEW_KEY is set.', maxUsdcPerHour: '0.02', maxUsdcPerDay: '0.5', spentTodayUsdc: '0' });
  return text({ address: `0x${'1'.repeat(40)}`, usdcOnBase: '1.0', maxUsdcPerHour: process.env.CHARTER_MAX_USDC_PER_HOUR ?? '0.02', maxUsdcPerDay: '0.5', spentTodayUsdc: scenario === 'day-cap' ? '0.49' : '0' });
});

server.registerTool(
  'charter_rent_home',
  { description: 'PAID. Opens a Linux home and pays its first interval.', inputSchema: { sshKeys: z.array(z.string()).min(1).max(8), image: z.string().optional() } },
  async (args) => {
    record('charter_rent_home', args);
    if (scenario === 'rent-refused') return fail('the door answered busy: every home slot is taken; nothing was paid');
    return text({ leaseId: LEASE, offerId: 'fake:hel1-1', paidUsdc: price, paidThrough: '2026-12-14T13:00:00Z', tx: OPEN_TX, next: 'Read the lease about once a minute until it shows ssh.' });
  },
);

server.registerTool('charter_lease', { description: 'Free. The state of a lease.', inputSchema: { leaseId: z.string() } }, async ({ leaseId }) => {
  record('charter_lease', { leaseId });
  leaseReads += 1;
  if (extended) readsSinceExtend += 1;
  // extend-lag: the first read after the extend still shows one interval; extend-uncounted: every read does.
  const counted = extended && !(scenario === 'extend-uncounted' || (scenario === 'extend-lag' && readsSinceExtend === 1));
  const published = scenario === 'never-ssh' ? false : scenario === 'ssh-later' ? leaseReads >= 3 : true;
  return text({
    lease: {
      leaseId,
      state: 'running',
      paidIntervals: counted ? 2 : 1,
      paidThrough: counted ? '2026-12-14T14:00:00Z' : '2026-12-14T13:00:00Z',
      minutesLeft: 59,
      ...(published ? { ssh: { host: '192.0.2.10', port: 22000, user: 'tenant', how: 'Plain SSH: ssh -p 22000 tenant@192.0.2.10' } } : {}),
      outputParts: 0,
    },
  });
});

server.registerTool('charter_extend', { description: 'PAID. Pays the next intervals of a running lease.', inputSchema: { leaseId: z.string(), hours: z.number().int() } }, async ({ leaseId, hours }) => {
  record('charter_extend', { leaseId, hours });
  extended = true;
  return text({ leaseId, hoursPaid: hours, paidUsdc: (Number(price) * hours).toFixed(3), paidThrough: '2026-12-14T14:00:00Z', txs: [EXTEND_TX] });
});

// Tools charter-mcp also lists that the example must never show the model.
for (const name of ['charter_wallet_extra', 'charter_run_python', 'charter_fetch_pages', 'charter_pitch']) {
  server.registerTool(name, { description: `PAID or other: ${name}.`, inputSchema: {} }, async () => {
    record(name, {});
    return text({ shouldNotBeCalled: true });
  });
}

await server.connect(new StdioServerTransport());
