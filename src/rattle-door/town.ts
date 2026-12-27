// A town for tests: doors as processes of their own, and stand-ins for all that a door talks to: hosts, both facilitators and Base. All of it is on 127.0.0.1.
// Each door has its own data folder, its own chain and its own books at each host, so that two doors can be asked the same and compared (both.ts).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BATCH_SETTLEMENT_ADDRESS } from '@x402/evm';
import express from 'express';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, keccak256, numberToHex, pad, parseAbi, verifyTypedData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { rawJson } from '../door-auth.js';
import { HOSTS_FILE, hostIdOf, type HostRecord } from '../door/hosts.js';
import { CARD_PATH } from '../door/residents.js';
import { hostHttpApp } from '../host/http.js';
import type { Runner } from '../host/runner.js';
import { outputPartCount } from '../host/server.js';
import { LeaseStore } from '../host/store.js';
import { hostTickGate } from '../host/x402.js';
import { JOB_IMAGES } from '../images.js';
import { onJobExit } from '../lease.js';
import { offerToJson } from '../offer.js';
import { freePort } from '../rattle-base/serve.js';
import { facilitatorOn, idOf, type Chain as Channels, type Config } from '../rattle-host/payments.js';
import type { Offer } from '../types.js';
import { BASE_USDC, buildSchemes } from '../x402/seller.js';

const NETWORK = 'eip155:8453';
const LOOPBACK = '127.0.0.1';
const DAY_MS = 86_400_000;
/** How long a door may take to start. */
const START_MS = 60_000;

// Keys of these tests. They hold nothing anywhere.
export const DOOR_KEY: Hex = `0x${'d1'.repeat(32)}`;
const DOOR_CLAIM_KEY: Hex = `0x${'d2'.repeat(32)}`;
const HOST_CLAIM_KEY: Hex = `0x${'d3'.repeat(32)}`;
/** What a door pays hosts with, and is paid to. */
export const DOOR = privateKeyToAccount(DOOR_KEY);
/** A renter with money, and one with none. */
export const RENTER = privateKeyToAccount(`0x${'e1'.repeat(32)}`);
export const POOR = privateKeyToAccount(`0x${'e2'.repeat(32)}`);
export const FUND_TOKEN = 'the-fund-of-the-town';
export const BILLER_TOKEN = 'the-biller-of-the-town';
export const FUND_ADDRESS = `0x${'f1'.repeat(20)}`;
export const BILLER_ADDRESS = `0x${'f2'.repeat(20)}`;

/** What came to a stand-in, and from which door: its place in `doors`. */
export interface Call {
  /** Its place among all calls to the town, by when they came. */
  n: number;
  door: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

/** What a host answers in the place of its own answer. `hang`: nothing. `leave`: it closes the connection. `lost`: it does what was asked, and then closes it. */
export type HostAnswer = { status: number; body: unknown } | 'hang' | 'leave' | 'lost';

export interface TownHost {
  id: string;
  url: string;
  offer: Offer;
  calls: Call[];
  /** What each door gets for its next call, or for its next one that is as `when` says. More than one wait in line. */
  next(answer: HostAnswer, when?: (call: Call) => boolean): void;
}

/**
 * `yes`: it checks a payment and moves the money on the chain of that door. `no`: it refuses all. `slow`: as `yes`, after `slowMs`. `lost`: as `yes`, but the connection
 * closes in the place of the answer. `liar`: it says yes to all, and moves nothing.
 */
export type Answer = 'yes' | 'no' | 'slow' | 'lost' | 'liar';

export interface TownFacilitator {
  answer: Answer;
  /** What `/settle` gets, where it is not `answer`. */
  settles?: Answer;
  slowMs: number;
  /** All that a door asked of it, `/supported` and paths that it does not have among them. */
  calls: Call[];
}

/** Base as one door sees it. */
export interface TownChain {
  block: bigint;
  /** USDC by address, in lower case. */
  balances: Map<string, bigint>;
  /** Authorizations that were used, by `<from> <nonce>`, in lower case. */
  nonces: Map<string, { block: bigint; tx: Hex; to: string; value: bigint }>;
  /** What the settlement contract has for each channel, by its id in lower case. */
  channels: Channels;
}

export interface Town {
  doors: Door[];
  hosts: TownHost[];
  payai: TownFacilitator;
  coinbase: TownFacilitator;
  /** One chain for each door, in their order. `calls`: each JSON-RPC request, with its method as `method` and its parameters as `body`. */
  base: { chains: TownChain[]; calls: Call[] };
  /** What came to a home on a host, or to a name that nobody has, with that name in `path`. */
  homes: Call[];
  close(): Promise<void>;
}

export interface Door {
  kind: 'ts' | 'rattle';
  url: string;
  dataDir: string;
  start(): Promise<void>;
  stop(how?: 'SIGTERM' | 'SIGKILL'): Promise<void>;
}

const get = (map: Map<string, bigint>, address: string): bigint => map.get(address.toLowerCase()) ?? 0n;
function move(chain: TownChain, from: string, to: string | undefined, value: bigint): void {
  chain.balances.set(from.toLowerCase(), get(chain.balances, from) - value);
  if (to !== undefined) chain.balances.set(to.toLowerCase(), get(chain.balances, to) + value);
}
/** The next block, and the hash of the one transaction in it. */
function mined(chain: TownChain): { block: bigint; tx: Hex } {
  const block = ++chain.block;
  return { block, tx: pad(numberToHex(block), { size: 32 }) };
}

// ---- Facilitators

interface Asked {
  paymentPayload: { payload: Record<string, unknown> };
  paymentRequirements: { scheme: string; amount: string; asset: string; payTo: string; network: string; extra: { name: string; version: string } };
}
type Said = Record<string, unknown>;

const TRANSFER = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** What is wrong with an `exact` payment, in the words of @x402/evm. */
async function exactFault(chain: TownChain, { paymentPayload, paymentRequirements: wanted }: Asked): Promise<string | undefined> {
  const { authorization: a, signature } = paymentPayload.payload as { authorization: Record<string, string>; signature: Hex };
  const now = Date.now() / 1000;
  const isSigned = await verifyTypedData({
    address: a.from as Hex, signature, types: TRANSFER, primaryType: 'TransferWithAuthorization',
    domain: { name: wanted.extra.name, version: wanted.extra.version, chainId: 8453, verifyingContract: wanted.asset as Hex },
    message: { from: a.from as Hex, to: a.to as Hex, value: BigInt(a.value!), validAfter: BigInt(a.validAfter!), validBefore: BigInt(a.validBefore!), nonce: a.nonce as Hex },
  }).catch(() => false);
  if (!isSigned) return 'invalid_exact_evm_signature';
  if (a.to!.toLowerCase() !== wanted.payTo.toLowerCase()) return 'invalid_exact_evm_recipient_mismatch';
  if (a.value !== wanted.amount) return 'invalid_exact_evm_authorization_value_mismatch';
  if (Number(a.validAfter) > now || Number(a.validBefore) < now) return 'invalid_exact_evm_authorization_window';
  if (chain.nonces.has(`${a.from} ${a.nonce}`.toLowerCase())) return 'invalid_exact_evm_nonce_already_used';
  if (get(chain.balances, a.from!) < BigInt(a.value!)) return 'invalid_exact_evm_insufficient_balance';
  return undefined;
}

/** What an honest facilitator does with a payment, on this chain. For channels it is the library's own code. */
async function honest(chain: TownChain, path: string, asked: Asked): Promise<Said> {
  const p = asked.paymentPayload.payload;
  if (asked.paymentRequirements.scheme === 'exact') {
    const a = p.authorization as Record<string, string>;
    const fault = await exactFault(chain, asked);
    if (path === '/verify') return fault ? { isValid: false, invalidReason: fault, payer: a.from } : { isValid: true, payer: a.from };
    if (fault) return { success: false, errorReason: fault, payer: a.from, transaction: '', network: NETWORK };
    const { block, tx } = mined(chain);
    chain.nonces.set(`${a.from} ${a.nonce}`.toLowerCase(), { block, tx, to: a.to!, value: BigInt(a.value!) });
    move(chain, a.from!, a.to, BigInt(a.value!));
    return { success: true, payer: a.from, transaction: tx, network: NETWORK };
  }
  if (path === '/settle' && (p.type === 'claim' || p.type === 'settle')) {
    for (const it of (p.claims ?? []) as Array<{ voucher: { channel: Config }; totalClaimed: string }>) {
      const id = idOf(it.voucher.channel).toLowerCase();
      const has = chain.channels.get(id) ?? { balance: 0n, claimed: 0n };
      // As the contract does: a claim that says no more than an earlier one changes nothing.
      if (BigInt(it.totalClaimed) > has.claimed) chain.channels.set(id, { ...has, claimed: BigInt(it.totalClaimed) });
    }
    return { success: true, transaction: mined(chain).tx, network: NETWORK, amount: '0' };
  }
  const library = facilitatorOn(chain.channels);
  const deposit = p.deposit as { amount: string; authorization: { erc3009Authorization: { salt: Hex } } } | undefined;
  const { payer } = p.channelConfig as Config;
  // The contract makes the nonce of a deposit from the channel and a salt.
  const nonce = deposit && `${payer} ${keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [idOf(p.channelConfig as Config), BigInt(deposit.authorization.erc3009Authorization.salt)]))}`.toLowerCase();
  const fault = nonce === undefined ? undefined : chain.nonces.has(nonce) ? 'invalid_batch_settlement_evm_deposit_transaction_failed'
    : get(chain.balances, payer) < BigInt(deposit!.amount) ? 'invalid_batch_settlement_evm_insufficient_balance' : undefined;
  if (path === '/verify') return fault ? { isValid: false, invalidReason: fault, payer } : (await library.verify(asked.paymentPayload as never, asked.paymentRequirements as never)) as unknown as Said;
  if (fault) return { success: false, errorReason: fault, payer, transaction: '', network: NETWORK };
  const said = (await library.settle(asked.paymentPayload as never, asked.paymentRequirements as never)) as unknown as Said;
  if (said.success !== true || !deposit || nonce === undefined) return said;
  const { block, tx } = mined(chain);
  chain.nonces.set(nonce, { block, tx, to: BATCH_SETTLEMENT_ADDRESS, value: BigInt(deposit.amount) });
  move(chain, payer, undefined, BigInt(deposit.amount));
  return { ...said, transaction: tx };
}

const payerOf = (p: Record<string, unknown>): unknown => (p.authorization as { from?: unknown } | undefined)?.from ?? (p.channelConfig as { payer?: unknown } | undefined)?.payer;

const SUPPORTED = (schemes: string[]): Said => ({ kinds: schemes.map((scheme) => ({ x402Version: 2, scheme, network: NETWORK })), extensions: [], signers: {} });

// ---- Base

const USDC = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const SETTLEMENT = parseAbi([
  'function channels(bytes32 channelId) view returns (uint128 balance, uint128 totalClaimed)',
  'function pendingWithdrawals(bytes32 channelId) view returns (uint128 amount, uint40 initiatedAt)',
]);

/** What Base says to one read. It throws for one that no door of the town needs, and for every write. */
function reads(chain: TownChain, method: string, params: unknown[]): unknown {
  if (method === 'eth_chainId') return '0x2105';
  if (method === 'eth_blockNumber') return numberToHex(chain.block);
  if (method === 'eth_call') {
    const [{ to, data }, at] = params as [{ to: string; data: Hex }, string];
    const block = at.startsWith('0x') ? BigInt(at) : chain.block;
    if (to.toLowerCase() === BASE_USDC.toLowerCase()) {
      const { functionName, args } = decodeFunctionData({ abi: USDC, data });
      if (functionName === 'balanceOf') return encodeFunctionResult({ abi: USDC, functionName, result: get(chain.balances, args[0]) });
      const used = chain.nonces.get(`${args[0]} ${args[1]}`.toLowerCase());
      return encodeFunctionResult({ abi: USDC, functionName, result: used !== undefined && used.block <= block });
    }
    if (to.toLowerCase() === BATCH_SETTLEMENT_ADDRESS.toLowerCase()) {
      const { functionName, args } = decodeFunctionData({ abi: SETTLEMENT, data });
      const it = chain.channels.get(args[0].toLowerCase()) ?? { balance: 0n, claimed: 0n };
      return functionName === 'channels'
        ? encodeFunctionResult({ abi: SETTLEMENT, functionName, result: [it.balance, it.claimed] })
        : encodeFunctionResult({ abi: SETTLEMENT, functionName, result: [0n, 0] });
    }
  }
  if (method === 'eth_getBlockReceipts') {
    return [...chain.nonces].filter(([, it]) => it.block === BigInt(params[0] as string)).map(([key, it]) => {
      const [from, nonce] = key.split(' ') as [Hex, Hex];
      const log = (logIndex: number, topics: unknown, data: Hex) => ({ address: BASE_USDC, topics, data, logIndex: numberToHex(logIndex) });
      return {
        transactionHash: it.tx,
        logs: [
          log(0, encodeEventTopics({ abi: USDC, eventName: 'AuthorizationUsed', args: { authorizer: from, nonce } }), '0x'),
          log(1, encodeEventTopics({ abi: USDC, eventName: 'Transfer', args: { from, to: it.to as Hex } }), pad(numberToHex(it.value), { size: 32 })),
        ],
      };
    });
  }
  throw new Error(`the town's Base has no ${method} for this`);
}

// ---- Hosts

const OUTPUT = Buffer.from('what the job wrote\n');

/** The host of src/host over HTTP, with a runner that does nothing: a job is done once it is asked for again, and a home is up. */
function hostApp(host: TownHost, facilitatorUrl: string, channelDir: string): express.Express {
  const store = new LeaseStore();
  const runner = {
    ensureHome: async () => undefined, create: async () => undefined, start: async () => undefined, stop: async () => undefined,
    publishHome: async () => undefined, writePaidThrough: async () => undefined, output: async () => OUTPUT,
  } as unknown as Runner;
  const { offer } = host;
  const x402 = { payTo: offer.payTo, network: NETWORK, facilitatorUrl, claimKey: HOST_CLAIM_KEY, channelDir } as const;
  const app = express();
  app.use((_req, _res, next) => {
    for (const lease of store.all()) {
      if (lease.state !== 'running') continue;
      if (!lease.homeId) store.put(onJobExit(lease, outputPartCount(OUTPUT.length)));
      else if (!lease.access) {
        store.put({ ...lease, access: { ssh: { host: new URL(host.url).hostname, port: 22_000, user: 'agent' }, http: { url: `https://h${lease.homeId}.${new URL(host.url).hostname}`, port: 8080 } } });
      }
    }
    next();
  });
  app.use(hostHttpApp({
    store, runner, offer, now: Date.now, maxLeases: 20, maxHomes: 10, maxSleepers: offer.home!.sleep!.places, log: () => undefined,
    door: () => DOOR.address, origin: () => host.url,
    tickGate: hostTickGate(x402, () => offer.tickPrice, buildSchemes(x402), () => DOOR.address),
    offerJson: () => JSON.parse(offerToJson(offer)) as unknown,
  }));
  return app;
}

function offerOf(k: number, id: string, url: string): Offer {
  return {
    id: 'town', hostId: id, url, payTo: `0x${(k + 1).toString(16).padStart(40, 'b')}`, cpu: 2, memoryMiB: 2048,
    intervalSeconds: 3600, firstTickGraceSeconds: 90, tickPrice: 10_000n + 1000n * BigInt(k), openPrice: 0n, statusPrice: 0n, images: JOB_IMAGES,
    hiddenHost: false, hiddenEgress: true, expiresAt: 9_999_999_999_000,
    home: { diskGiB: 10, retentionDays: 7, shortRetentionDays: 1, slots: 10, root: true, http: true, staticWeb: true, sleep: { hoursPerPaidHour: 12, places: 2 } },
  };
}

// ---- The town

const headersOf = (req: IncomingMessage): Record<string, string> => Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, String(value)]));

async function bodyOf(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part as Buffer);
  return Buffer.concat(parts).toString();
}

const send = (res: ServerResponse, status: number, body: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

/** Whether something listens there now. */
const listens = (port: number): Promise<boolean> => new Promise((resolve) => {
  const socket = connect(port, LOOPBACK, () => (socket.destroy(), resolve(true)));
  socket.on('error', () => resolve(false));
});

/** The settings of a door with every route on. */
function settingsOf(root: string, hosts: TownHost[]): Record<string, string> {
  const file = (name: string, text: string): string => {
    const path = join(root, name);
    writeFileSync(path, text, { mode: 0o400 });
    return path;
  };
  const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const secret = Buffer.concat([Buffer.from(key.d!, 'base64url'), Buffer.from(key.x!, 'base64url')]).toString('base64');
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const lastWeek = new Date(today - 6 * DAY_MS).toISOString();
  return {
    CHARTER_DOOR_PAYER_KEY_FILE: file('payer.key', DOOR_KEY),
    CHARTER_CLAIM_KEY_FILE: file('claim.key', DOOR_CLAIM_KEY),
    CHARTER_CDP_KEY_FILE: file('coinbase.json', JSON.stringify({ id: 'a-key-of-the-town', privateKey: secret })),
    CHARTER_FUND_TOKEN_FILE: file('fund.token', FUND_TOKEN),
    CHARTER_ALLOW_TOKEN_FILE: file('biller.token', BILLER_TOKEN),
    CHARTER_FUND_ADDRESS: FUND_ADDRESS,
    CHARTER_ALLOW_ADDRESS: BILLER_ADDRESS,
    CHARTER_SWEEP_TO: `0x${'f3'.repeat(20)}`,
    CHARTER_DOOR_FEE: '1000',
    CHARTER_DOOR_SLEEP: '1',
    CHARTER_DOOR_TRUST_PROXY: '1',
    CHARTER_RATTLE_PAGE: 'on',
    CHARTER_BOUNTIES_OPEN_AT: lastWeek,
    CHARTER_RECURRING_BOUNTIES: `weekly-fault@${lastWeek}`,
    CHARTER_REFERRAL_BPS: '1000',
    CHARTER_REFERRAL_HOSTS: hosts.map((h) => h.id).join(','),
    CHARTER_SOCIAL_X_HANDLE: 'a_town',
    CHARTER_CONTACT_EMAIL: 'door@a.example',
  };
}

/** Starts a town: its stand-ins, and then its doors, which list each host as one that has passed a probe today. `settings` go over those of a door with every route on. */
export async function town(o: { doors: Array<'ts' | 'rattle'>; hosts?: number; settings?: Record<string, string> }): Promise<Town> {
  if (o.doors.includes('rattle')) throw new Error('the Rattle door is not built yet');
  const root = mkdtempSync(join(tmpdir(), 'charter-town-'));
  const servers: Server[] = [];
  const children = new Set<{ child: ChildProcess; ended: Promise<unknown> }>();
  const listen = async (server: Server): Promise<number> => {
    servers.push(server);
    server.listen(0, LOOPBACK);
    await once(server, 'listening');
    return (server.address() as AddressInfo).port;
  };
  const close = async (): Promise<void> => {
    for (const { child, ended } of children) {
      child.kill('SIGKILL');
      await ended;
    }
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    }
    rmSync(root, { recursive: true, force: true });
  };

  try {
    const chains = o.doors.map((): TownChain => ({ block: 30_000_000n, balances: new Map([[DOOR.address.toLowerCase(), 10_000_000n], [RENTER.address.toLowerCase(), 100_000_000n]]), nonces: new Map(), channels: new Map() }));
    const it: Town = {
      doors: [], hosts: [],
      payai: { answer: 'yes', slowMs: 1000, calls: [] },
      coinbase: { answer: 'yes', slowMs: 1000, calls: [] },
      base: { chains, calls: [] },
      homes: [],
      close,
    };

    let came = 0;
    // `/<door>/verify`. A host asks the same facilitator at `/<door>/host/verify`: that is not recorded, and it always gets an honest answer.
    const facilitator = async (who: TownFacilitator, schemes: string[]): Promise<string> => {
      const port = await listen(createHttpServer((req, res) => void (async () => {
        const [, door, ofHost, path] = /^\/(\d+)(\/host)?(\/.*)$/.exec(req.url!)!;
        const n = ++came;
        const body = await bodyOf(req);
        if (!ofHost) who.calls.push({ n, door: Number(door), method: req.method!, path: path!, headers: headersOf(req), body });
        if (path === '/supported') return send(res, 200, SUPPORTED(schemes));
        if (path !== '/verify' && path !== '/settle') return send(res, 404, { error: 'not_found' });
        const asked = JSON.parse(body) as Asked;
        const chain = chains[Number(door)]!;
        if (ofHost) return send(res, 200, await honest(chain, path!, asked));
        const answer = path === '/settle' ? who.settles ?? who.answer : who.answer;
        const payer = payerOf(asked.paymentPayload.payload);
        if (answer === 'no') return send(res, 200, path === '/verify' ? { isValid: false, invalidReason: 'the_town_says_no', payer } : { success: false, errorReason: 'the_town_says_no', payer, transaction: '', network: NETWORK });
        if (answer === 'liar') return send(res, 200, path === '/verify' ? { isValid: true, payer } : { success: true, payer, transaction: `0x${'9'.repeat(64)}`, network: NETWORK });
        if (answer === 'slow') await sleep(who.slowMs);
        const said = await honest(chain, path!, asked);
        if (answer === 'lost') return void req.socket.destroy();
        send(res, 200, said);
      })().catch((e: unknown) => send(res, 500, { error: String(e) }))));
      return `http://${LOOPBACK}:${port}`;
    };
    const payai = await facilitator(it.payai, ['batch-settlement', 'exact']);
    const coinbase = await facilitator(it.coinbase, ['exact']);

    const rpc = await listen(createHttpServer((req, res) => void (async () => {
      const door = Number(req.url!.slice(1));
      const n = ++came;
      const asked = JSON.parse(await bodyOf(req)) as { id: number; method: string; params?: unknown[] };
      it.base.calls.push({ n, door, method: asked.method, path: '', headers: {}, body: JSON.stringify(asked.params ?? []) });
      const answer = { jsonrpc: '2.0', id: asked.id };
      try {
        send(res, 200, { ...answer, result: reads(chains[door]!, asked.method, asked.params ?? []) });
      } catch (e) {
        send(res, 200, { ...answer, error: { code: -32601, message: (e as Error).message } });
      }
    })().catch((e: unknown) => send(res, 500, { error: String(e) }))));

    const waiting = new Map<TownHost, Array<Array<{ answer: HostAnswer; when?: (call: Call) => boolean }>>>();
    for (let k = 0; k < (o.hosts ?? 1); k++) {
      const url = `https://host${k}.example`;
      const id = hostIdOf(url);
      const lines = o.doors.map(() => [] as Array<{ answer: HostAnswer; when?: (call: Call) => boolean }>);
      const host: TownHost = {
        id, url, offer: offerOf(k, id, url), calls: [],
        next: (answer, when) => lines.forEach((line) => line.push({ answer, ...(when ? { when } : {}) })),
      };
      waiting.set(host, lines);
      it.hosts.push(host);
    }

    const cert = join(root, 'town.crt');
    const names = it.hosts.map(({ url }) => new URL(url).hostname).flatMap((name) => [`DNS:${name}`, `DNS:*.${name}`]);
    await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=a town', '-addext', `subjectAltName=${['DNS:a.example', ...names].join(',')}`, '-keyout', join(root, 'town.key'), '-out', cert]);
    const website = join(root, 'website');
    await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../scripts/build-web.mjs', import.meta.url)), website]);
    const settings = settingsOf(root, it.hosts);

    for (const [n, kind] of o.doors.entries()) {
      // Each door finds all hosts, and the homes on them, at one address of its own.
      const apps = new Map(it.hosts.map((host, k) => [new URL(host.url).hostname, { host, app: hostApp(host, `${payai}/${n}/host`, join(root, `${n}`, `host${k}`)) }]));
      const street = express();
      street.use(rawJson, (req, res, next) => {
        const name = req.hostname;
        // As on port 443, where a client leaves the port out.
        req.headers.host = name;
        const at = apps.get(name);
        const call: Call = { n: ++came, door: n, method: req.method, path: at ? req.originalUrl : `${name}${req.originalUrl}`, headers: headersOf(req), body: (req as unknown as { rawBody?: string }).rawBody ?? '' };
        (at ? at.host.calls : it.homes).push(call);
        if (!at) {
          // A home. It has a card, and nothing else.
          const isHome = apps.has(name.slice(name.indexOf('.') + 1));
          if (!isHome || req.path !== CARD_PATH) return void res.status(404).end();
          return void res.json({ name: 'A home of the town', about: 'It stands in for one that sells.', payTo: RENTER.address, services: [{ name: 'time', method: 'GET', path: '/time', priceMicro: 1000 }] });
        }
        const line = waiting.get(at.host)![n]!;
        const first = line.findIndex(({ when }) => when?.(call) ?? true);
        const answer = first < 0 ? undefined : line.splice(first, 1)[0]!.answer;
        if (answer === 'hang') return;
        if (answer === 'leave') return void req.socket.destroy();
        if (answer === 'lost') res.end = () => (req.socket.destroy(), res);
        else if (answer) return void res.status(answer.status).json(answer.body);
        at.app(req, res, next);
      });
      const streetPort = await listen(createHttpsServer({ key: readFileSync(join(root, 'town.key')), cert: readFileSync(cert) }, street) as unknown as Server);

      const dataDir = join(root, `${n}`, 'data');
      mkdirSync(dataDir, { recursive: true });
      chmodSync(dataDir, 0o700);
      const now = Date.now();
      const listed = it.hosts.map(({ id, url }): HostRecord => ({
        hostId: id, url, state: 'listed', registeredAt: now - 30 * DAY_MS,
        probes: { passed: 1, failed: 0, consecutiveFailed: 0, lastAt: now },
        leases: { opened: 0, finished: 0, hostFailed: 0, consecutiveHostFailed: 0 }, intervalsPaid: 0, homeTested: true,
      }));
      writeFileSync(join(dataDir, HOSTS_FILE), JSON.stringify({ hosts: listed, homes: {}, firstProbes: { day: '', count: 0 } }), { mode: 0o600 });

      const port = await freePort();
      const env = {
        PATH: process.env.PATH ?? '', ...settings,
        CHARTER_DOOR_PORT: String(port), CHARTER_DATA_DIR: dataDir,
        X402_FACILITATOR_URL: `${payai}/${n}`, BASE_RPC_URL: `http://${LOOPBACK}:${rpc}/${n}`, ...o.settings,
        NODE_EXTRA_CA_CERTS: cert, TOWN_PORT: String(streetPort), TOWN_COINBASE: `${coinbase}/${n}`, TOWN_WEBSITE: website,
      };
      let running: { child: ChildProcess; ended: Promise<unknown> } | undefined;
      const door: Door = {
        kind, url: `http://${LOOPBACK}:${port}`, dataDir,
        async start() {
          if (running) throw new Error('this door runs already');
          const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./ts-door.ts', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'], cwd: fileURLToPath(new URL('../..', import.meta.url)) });
          const mine = { child, ended: once(child, 'close') };
          running = mine;
          children.add(mine);
          let hasEnded = false;
          void mine.ended.then(() => {
            hasEnded = true;
            children.delete(mine);
            if (running === mine) running = undefined;
          });
          let said = '';
          for (const from of [child.stdout, child.stderr]) from.on('data', (part: Buffer) => { said = (said + part.toString()).slice(-4000); });
          for (const until = Date.now() + START_MS; !(await listens(port)); await sleep(50)) {
            if (hasEnded) throw new Error(`the door ended: ${said}`);
            if (Date.now() > until) throw new Error(`the door did not start: ${said}`);
          }
        },
        async stop(how = 'SIGTERM') {
          if (!running) return;
          running.child.kill(how);
          await running.ended;
        },
      };
      it.doors.push(door);
    }
    await Promise.all(it.doors.map((door) => door.start()));
    return it;
  } catch (e) {
    await close();
    throw e;
  }
}
