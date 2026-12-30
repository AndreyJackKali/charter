/**
 * A Vercel AI SDK agent that rents a Charter home through charter-mcp.
 *
 * The AI SDK's MCP client talks to charter-mcp over stdio. The model drives the tool loop
 * (rent -> lease -> extend), but every spend rule is checked here in code, before charter-mcp is
 * asked to pay:
 *
 * - charter_offers (free) is read first; a refusal, or no home offer at or under the tick-price cap,
 *   stops the run before any paid call;
 * - at most MAX_PAID_TICKS paid calls per run (one rent, one one-hour extend);
 * - no tick over MAX_TICK_MICRO micro-USDC, also passed to charter-mcp as CHARTER_MAX_USDC_PER_HOUR;
 * - charter-mcp's own hourly and daily caps still apply on top.
 */
import { createMCPClient, type MCPTransport } from '@ai-sdk/mcp';
import { generateText, isStepCount, tool, type LanguageModel, type StopCondition, type ToolSet } from 'ai';
import { z } from 'zod';

/** Paid calls allowed in one run: the rent and one extend. */
export const MAX_PAID_TICKS = 2;
/** Highest price of one interval this example pays: 0.02 USDC. */
export const MAX_TICK_MICRO = 20_000n;
export const HOME_IMAGE = 'charter-home';
/** The only charter-mcp tools the model is shown; every other tool charter-mcp lists is dropped. */
export const MODEL_TOOLS = ['charter_offers', 'charter_rent_home', 'charter_lease', 'charter_extend'] as const;

/** Keeps only MODEL_TOOLS from charter-mcp's tool list. */
export function filterModelTools<T extends { name: string }>(listed: readonly T[]): T[] {
  return listed.filter((t) => (MODEL_TOOLS as readonly string[]).includes(t.name));
}

const LEASE_ID = /^[0-9a-f]{32}$/;
const USDC = /^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/;

/** A refusal: by Charter, by charter-mcp, or by this example's own spend rules. Exit code 1. */
export class Refusal extends Error {
  constructor(
    message: string,
    /** What had been paid when the run stopped, so a partial run is never silent. */
    readonly paid: Partial<RentResult> = {},
  ) {
    super(message);
    this.name = 'Refusal';
  }
}

export function usdcToMicro(v: string): bigint {
  if (!USDC.test(v)) throw new Error(`not a USDC amount: ${v}`);
  const [whole, frac = ''] = v.split('.');
  return BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

export function microToUsdc(m: bigint): string {
  const s = (m % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${m / 1_000_000n}${s ? `.${s}` : ''}`;
}

export interface SshWay {
  host: string;
  port: number;
  user: string;
  how: string;
}

export interface RentResult {
  leaseId: string;
  offerId: string;
  paidThrough: string;
  /** Base transaction that paid the first interval (from charter_rent_home). */
  openTx: string | null;
  /** Base transaction that paid the extension (from charter_extend). */
  extendTx: string | null;
  paidUsdc: string;
  ssh: SshWay;
  /** paidIntervals from the charter_lease reads after the extend, repeated until the door counts it; 2 on a complete run. */
  paidIntervals: number | null;
}

export interface DryRunResult {
  dryRun: true;
  offerId: string;
  usdcPerInterval: string;
  wallet: { address: string | null; usdcOnBase: unknown; maxUsdcPerHour: unknown; maxUsdcPerDay: unknown; spentTodayUsdc: unknown };
  /** The paid call the agent asked for, which was not made. */
  stoppedBefore: { tool: 'charter_rent_home'; input: unknown };
  warnings: string[];
}

export interface AgentOptions {
  model: LanguageModel;
  transport: MCPTransport;
  sshPublicKey: string;
  dryRun?: boolean;
  /** Wait between lease reads while the SSH address is not published. */
  pollIntervalMs?: number;
  /** Give up waiting for the SSH address after this long; the extension is then not paid. */
  pollTimeoutMs?: number;
  /** Wait between the free lease reads after the extend, until the door counts it. Default 2 s. */
  settleIntervalMs?: number;
  /** Give up waiting for the door to count the extend after this long. Default 60 s. */
  settleTimeoutMs?: number;
  maxSteps?: number;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

interface ToolText {
  refused: boolean;
  text: string;
  json: any;
}

/** charter-mcp answers a tool with JSON text, or with `Error: ...` text and isError on a refusal. */
export function readToolResult(result: object): ToolText {
  const r = result as { content?: unknown; isError?: unknown };
  const parts = Array.isArray(r.content) ? r.content : [];
  const text = parts
    .filter((p: any) => p?.type === 'text' && typeof p.text === 'string')
    .map((p: any) => p.text as string)
    .join('\n')
    .trim();
  const refused = r.isError === true || /^Error:/.test(text);
  let json: any = null;
  if (!refused) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { refused, text, json };
}

export interface HomeOffer {
  offerId: string;
  micro: bigint;
  intervalSeconds: number;
}

/** Home offers charter-mcp could rent: runs charter-home, has a home, a free slot, a funded host. */
export function homeOffers(offersJson: any): HomeOffer[] {
  const list = Array.isArray(offersJson?.offers) ? offersJson.offers : [];
  const out: HomeOffer[] = [];
  for (const o of list) {
    if (!Array.isArray(o?.images) || !o.images.includes(HOME_IMAGE)) continue;
    if (!o.home || o.home.free === 0) continue;
    if (o.record?.funding === 'waiting') continue;
    if (typeof o.usdcPerInterval !== 'string' || !USDC.test(o.usdcPerInterval)) continue;
    const intervalSeconds = typeof o.intervalSeconds === 'number' && Number.isSafeInteger(o.intervalSeconds) && o.intervalSeconds > 0 ? o.intervalSeconds : 0;
    out.push({ offerId: String(o.offerId), micro: usdcToMicro(o.usdcPerInterval), intervalSeconds });
  }
  return out;
}

const SYSTEM = `You rent a Linux home on Charter for the user, using only the tools given.
Do exactly this, one tool call at a time:
1. Call charter_rent_home once. (charter_offers is free if you want to see prices first; the code has already checked them.)
2. Call charter_lease with the leaseId it returned. Repeat charter_lease until the lease shows an "ssh" address.
3. Call charter_extend with that leaseId and hours 1.
4. Reply with one short line: the leaseId and the ssh "how" line.
Never rent twice. Never extend more than once. If a tool answers with an error or a refusal, stop and say why.`;

export async function runCharterAgent(opts: AgentOptions): Promise<RentResult | DryRunResult> {
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const pollIntervalMs = opts.pollIntervalMs ?? 60_000;
  const maxLeaseReads = Math.max(1, Math.floor((opts.pollTimeoutMs ?? 600_000) / pollIntervalMs) + 1);
  const dryRun = opts.dryRun === true;

  const client = await createMCPClient({ transport: opts.transport, name: 'charter-vercel-ai-sdk' });
  try {
    const call = async (name: string, args: Record<string, unknown> = {}) => readToolResult(await client.callTool({ name, arguments: args }));

    // 1. Free preflight, in code. Nothing below runs if charter_offers is refused.
    const offers = await call('charter_offers');
    if (offers.refused || offers.json === null) throw new Refusal(`charter_offers refused, so nothing was paid: ${offers.text.slice(0, 300)}`);
    const homes = homeOffers(offers.json);
    if (homes.length === 0) throw new Refusal('no home offer with a free slot is on sale right now; nothing was paid');
    const affordable = homes.filter((h) => h.micro <= MAX_TICK_MICRO);
    if (affordable.length === 0) {
      const cheapest = homes.reduce((a, b) => (b.micro < a.micro ? b : a));
      throw new Refusal(`the cheapest home costs ${microToUsdc(cheapest.micro)} USDC per interval, over this example's cap of ${microToUsdc(MAX_TICK_MICRO)}; nothing was paid`);
    }
    const subHour = affordable.find((h) => h.intervalSeconds < 3600);
    if (subHour) {
      throw new Refusal(`home offer ${subHour.offerId} bills every ${subHour.intervalSeconds}s (under 3600s), so its tick price cannot pass the ${microToUsdc(MAX_TICK_MICRO)} USDC per-hour cap; nothing was paid`);
    }
    // charter-mcp picks the host, within the cap passed to it; plan for the dearest one it could pick.
    const plan = affordable.reduce((a, b) => (b.micro > a.micro ? b : a));
    const runCost = plan.micro * BigInt(MAX_PAID_TICKS);
    log(`offers: ${affordable.length} home offer(s) at or under ${microToUsdc(MAX_TICK_MICRO)} USDC; up to ${microToUsdc(plan.micro)} per interval, ${microToUsdc(runCost)} for this run`);

    const wallet = await call('charter_wallet');
    if (wallet.refused || wallet.json === null) throw new Refusal(`charter_wallet refused, so nothing was paid: ${wallet.text.slice(0, 300)}`);
    const w = wallet.json;
    const problems: string[] = [];
    if (!w.address) problems.push(`charter-mcp has no wallet key, so its paid tools are off: ${String(w.why ?? '')}`.trim());
    if (typeof w.usdcOnBase === 'string' && USDC.test(w.usdcOnBase) && usdcToMicro(w.usdcOnBase) < runCost) {
      problems.push(`the wallet holds ${w.usdcOnBase} USDC; this run needs ${microToUsdc(runCost)}`);
    }
    if (typeof w.maxUsdcPerDay === 'string' && typeof w.spentTodayUsdc === 'string' && USDC.test(w.maxUsdcPerDay) && USDC.test(w.spentTodayUsdc)) {
      const left = usdcToMicro(w.maxUsdcPerDay) - usdcToMicro(w.spentTodayUsdc);
      if (left < runCost) problems.push(`charter-mcp's day cap leaves ${microToUsdc(left > 0n ? left : 0n)} USDC today; this run needs ${microToUsdc(runCost)} (CHARTER_MAX_USDC_PER_DAY)`);
    }
    if (typeof w.maxUsdcPerHour === 'string' && USDC.test(w.maxUsdcPerHour) && usdcToMicro(w.maxUsdcPerHour) > MAX_TICK_MICRO) {
      throw new Refusal(`charter-mcp's hourly cap is ${w.maxUsdcPerHour} USDC, over this example's ${microToUsdc(MAX_TICK_MICRO)}; refusing to run`);
    }
    if (problems.length > 0 && !dryRun) throw new Refusal(`${problems.join('; ')}. Nothing was paid.`);
    log(`wallet: ${w.address ?? 'none'}, ${String(w.usdcOnBase ?? 'unknown')} USDC on Base, caps ${String(w.maxUsdcPerHour)}/hour ${String(w.maxUsdcPerDay)}/day, ${String(w.spentTodayUsdc)} spent today`);

    // 2. The agent. Tool descriptions come from charter-mcp; execution goes through the guards below.
    const listed = filterModelTools((await client.listTools()).tools);
    const describe = (name: string) => {
      const t = listed.find((x) => x.name === name);
      if (!t) throw new Refusal(`charter-mcp does not offer ${name}; nothing was paid`);
      return t.description ?? name;
    };

    const s = {
      paidTicks: 0,
      rentAsked: false,
      extendAsked: false,
      leaseReads: 0,
      stop: false,
      fatal: null as string | null,
      wouldRent: null as unknown,
      leaseId: null as string | null,
      offerId: '',
      paidThrough: '',
      openTx: null as string | null,
      extendTx: null as string | null,
      paidMicro: 0n,
      ssh: null as SshWay | null,
      extended: false,
      paidIntervals: null as number | null,
    };
    const stopRun = (why: string) => {
      s.fatal = why;
      s.stop = true;
      return `Stopped: ${why}`;
    };
    const paidSoFar = (): Partial<RentResult> => ({
      ...(s.leaseId ? { leaseId: s.leaseId, offerId: s.offerId, paidThrough: s.paidThrough } : {}),
      openTx: s.openTx,
      extendTx: s.extendTx,
      paidUsdc: microToUsdc(s.paidMicro),
      ...(s.ssh ? { ssh: s.ssh } : {}),
      paidIntervals: s.paidIntervals,
    });
    const takeTick = (): string | null => {
      if (s.paidTicks + 1 > MAX_PAID_TICKS) return `this run already made ${s.paidTicks} paid call(s), the most it may make`;
      s.paidTicks += 1;
      return null;
    };
    const tickPaid = (paidUsdc: unknown, ticks: number): string | null => {
      if (typeof paidUsdc !== 'string' || !USDC.test(paidUsdc)) return null;
      const m = usdcToMicro(paidUsdc);
      s.paidMicro += m;
      return m > MAX_TICK_MICRO * BigInt(ticks) ? `charter-mcp reports ${paidUsdc} USDC paid, over the cap of ${microToUsdc(MAX_TICK_MICRO)} per interval` : null;
    };

    const tools: ToolSet = {
      charter_offers: tool({
        description: describe('charter_offers'),
        inputSchema: z.object({}),
        execute: async () => (await call('charter_offers')).text,
      }),
      charter_rent_home: tool({
        description: `${describe('charter_rent_home')}\nIn this run the SSH key is already set; call it with no arguments.`,
        inputSchema: z.object({}),
        execute: async (input) => {
          if (s.rentAsked) return 'Refused by the example: the home is already rented in this run. Do not rent again.';
          s.rentAsked = true;
          if (dryRun) {
            s.wouldRent = input;
            s.stop = true;
            log('dry run: the agent asked for charter_rent_home; stopping before the first paid call');
            return 'Dry run: stopped before the first paid call. Nothing was paid.';
          }
          const over = takeTick();
          if (over) return stopRun(over);
          log('paying: charter_rent_home (one interval)');
          const r = await call('charter_rent_home', { sshKeys: [opts.sshPublicKey], image: HOME_IMAGE });
          if (r.refused || r.json === null) return stopRun(`charter_rent_home refused: ${r.text.slice(0, 300)}`);
          if (!LEASE_ID.test(String(r.json.leaseId))) return stopRun('charter_rent_home answered without a leaseId');
          s.leaseId = r.json.leaseId;
          s.offerId = String(r.json.offerId ?? '');
          s.paidThrough = String(r.json.paidThrough ?? '');
          s.openTx = typeof r.json.tx === 'string' ? r.json.tx : null;
          const bad = tickPaid(r.json.paidUsdc, 1);
          if (bad) return stopRun(bad);
          log(`rented: lease ${s.leaseId}, paid ${String(r.json.paidUsdc)} USDC, tx ${s.openTx ?? 'not reported'}`);
          return r.text;
        },
      }),
      charter_lease: tool({
        description: describe('charter_lease'),
        inputSchema: z.object({ leaseId: z.string().describe('the leaseId charter_rent_home returned') }),
        execute: async ({ leaseId }) => {
          if (!s.leaseId) return 'Refused by the example: rent the home first.';
          if (leaseId !== s.leaseId) return `Refused by the example: this run's lease is ${s.leaseId}.`;
          if (s.leaseReads >= maxLeaseReads) return stopRun(`the SSH address was not published after ${s.leaseReads} reads; the extension was not paid`);
          if (s.leaseReads > 0 && !s.ssh) await sleep(pollIntervalMs);
          s.leaseReads += 1;
          const r = await call('charter_lease', { leaseId: s.leaseId });
          if (r.refused || r.json === null) return r.text; // free; a 429 or a blip is worth another read
          const l = r.json.lease ?? {};
          if (l.state === 'done' || l.state === 'closed') return stopRun(`the lease is ${String(l.closedReason ?? l.state)}; the extension was not paid`);
          if (l.ssh?.host) {
            s.ssh = { host: String(l.ssh.host), port: Number(l.ssh.port), user: String(l.ssh.user), how: String(l.ssh.how) };
            if (typeof l.paidThrough === 'string') s.paidThrough = l.paidThrough;
            log(`lease: ssh published (${s.ssh.how})`);
          } else {
            log(`lease: ${String(l.state)}, no ssh address yet (read ${s.leaseReads} of ${maxLeaseReads})`);
          }
          return r.text;
        },
      }),
      charter_extend: tool({
        description: `${describe('charter_extend')}\nIn this run, pay exactly one interval: hours 1.`,
        inputSchema: z.object({ leaseId: z.string(), hours: z.number().int() }),
        execute: async ({ leaseId, hours }) => {
          if (!s.leaseId) return 'Refused by the example: rent the home first.';
          if (leaseId !== s.leaseId) return `Refused by the example: this run's lease is ${s.leaseId}.`;
          if (!s.ssh) return 'Refused by the example: read the lease with charter_lease until it shows the SSH address first.';
          if (hours !== 1) return 'Refused by the example: this run pays exactly one more interval. Call again with hours 1.';
          if (s.extendAsked) return 'Refused by the example: the lease is already extended in this run.';
          s.extendAsked = true;
          const over = takeTick();
          if (over) return stopRun(over);
          log('paying: charter_extend (one interval)');
          const r = await call('charter_extend', { leaseId: s.leaseId, hours: 1 });
          if (r.refused || r.json === null) return stopRun(`charter_extend refused: ${r.text.slice(0, 300)}`);
          const txs: unknown[] = Array.isArray(r.json.txs) ? r.json.txs : [];
          s.extendTx = typeof txs[0] === 'string' ? txs[0] : null;
          if (typeof r.json.paidThrough === 'string') s.paidThrough = r.json.paidThrough;
          const bad = tickPaid(r.json.paidUsdc, 1);
          if (bad) return stopRun(bad);
          if (r.json.hoursPaid !== 1) return stopRun(`charter_extend paid ${String(r.json.hoursPaid)} intervals, not 1${r.json.stopped ? ` (${String(r.json.stopped)})` : ''}`);
          s.extended = true;
          s.stop = true;
          log(`extended: paid through ${s.paidThrough}, tx ${s.extendTx ?? 'not reported'}`);
          return r.text;
        },
      }),
    };

    const stopped: StopCondition<ToolSet> = () => s.stop;
    const result = await generateText({
      model: opts.model,
      system: SYSTEM,
      prompt: 'Rent a Charter home, wait for its SSH address, then pay one more hour.',
      tools,
      stopWhen: [isStepCount(opts.maxSteps ?? 8 + maxLeaseReads), stopped],
    });
    log(`agent: ${result.steps.length} step(s)${result.text ? `, said: ${result.text.slice(0, 200)}` : ''}`);

    if (s.fatal) throw new Refusal(s.fatal, paidSoFar());
    if (dryRun) {
      if (s.wouldRent === null) throw new Refusal('dry run: the agent finished without asking for charter_rent_home');
      return {
        dryRun: true,
        offerId: plan.offerId,
        usdcPerInterval: microToUsdc(plan.micro),
        wallet: { address: w.address ?? null, usdcOnBase: w.usdcOnBase ?? null, maxUsdcPerHour: w.maxUsdcPerHour, maxUsdcPerDay: w.maxUsdcPerDay, spentTodayUsdc: w.spentTodayUsdc },
        stoppedBefore: { tool: 'charter_rent_home', input: s.wouldRent },
        warnings: problems,
      };
    }
    if (!s.leaseId || !s.ssh || !s.extended) {
      throw new Refusal(`the agent stopped before ${!s.leaseId ? 'renting' : !s.ssh ? 'the SSH address was read' : 'extending'}`, paidSoFar());
    }
    // Free reads after the extend, for the receipt check. The door can take a few seconds to count
    // the extend, so read until the lease shows both intervals paid, or give up after settleTimeoutMs.
    const settleIntervalMs = opts.settleIntervalMs ?? 2_000;
    const settleReads = Math.max(1, Math.floor((opts.settleTimeoutMs ?? 60_000) / settleIntervalMs) + 1);
    for (let read = 1; read <= settleReads; read++) {
      if (read > 1) await sleep(settleIntervalMs);
      const after = await call('charter_lease', { leaseId: s.leaseId });
      const afterLease = after.json?.lease ?? {};
      if (typeof afterLease.paidIntervals === 'number') s.paidIntervals = afterLease.paidIntervals;
      if (s.paidIntervals !== null && s.paidIntervals >= MAX_PAID_TICKS) {
        if (typeof afterLease.paidThrough === 'string') s.paidThrough = afterLease.paidThrough;
        break;
      }
      log(`lease after extend: paidIntervals ${String(s.paidIntervals)}, the door has not counted the extend yet (read ${read} of ${settleReads})`);
    }
    if (s.paidIntervals === null || s.paidIntervals < MAX_PAID_TICKS) {
      throw new Refusal(
        `the extend was paid, but the lease still showed paidIntervals ${String(s.paidIntervals)} after ${settleReads} reads over ${((settleReads - 1) * settleIntervalMs) / 1000} s; check the lease and both txs by hand`,
        paidSoFar(),
      );
    }
    log(`lease after extend: paidIntervals ${s.paidIntervals}, paid through ${s.paidThrough}`);
    return {
      leaseId: s.leaseId,
      offerId: s.offerId,
      paidThrough: s.paidThrough,
      openTx: s.openTx,
      extendTx: s.extendTx,
      paidUsdc: microToUsdc(s.paidMicro),
      ssh: s.ssh,
      paidIntervals: s.paidIntervals,
    };
  } finally {
    await client.close();
  }
}
