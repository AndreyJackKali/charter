// Asks two doors of a town the same, and says where they differ: in the answer, in the files after it, and in what they asked of hosts, facilitators and Base.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { computeChannelId, createBatchSettlementEIP3009DepositPayload } from '@x402/evm/batch-settlement/client';
import { ExactEvmScheme } from '@x402/evm/exact/client';
import type { PaymentRequirements } from '@x402/core/types';
import { optinCodeOf, optinHash, optinKey, OPTIN_PREFIX } from '../door/optin-codes.js';
import { leaseRefOf, verifyReceipt, type SignedReceipt } from '../door/receipts.js';
import { headerOf, signVoucher } from '../rattle-host/payments.js';
import { ask, type Answered } from './compare.js';
import { DOOR_KEY, RENTER, type Call, type Town } from './town.js';

/** One request, for both doors. `$name` in its path, headers or body stands for what an earlier answer of the same door had, and one that none had is an error. */
export interface Sent {
  method: string;
  path: string;
  /** The User-Agent. None is sent for ''. */
  agent?: string;
  headers?: Record<string, string>;
  /** Text as it is, or a value that is sent as JSON. With a body goes `content-type: application/json`, unless `headers` has another. */
  body?: unknown;
  /** Names for fields of the JSON in the answer, such as `{ lease: 'leaseId' }`, or for a header of it: `{ tag: 'header etag' }`. */
  keep?: Record<string, string>;
  /** Asked without a payment first, and then again with one by RENTER for what the first door asks. Both doors get the same payment. */
  pays?: 'exact' | 'batch';
}

/** Where two doors differ. In `may`, one without `asked`, `a` or `b` stands for any. */
export interface Difference {
  /** `POST /v1/rent` */
  asked?: string;
  /**
   * `status`, `body`, `header <name>`, `receipt`, `file <name>`, `calls to <whom>` or `order of calls`. The last is told beside the one before: a call too many
   * changes the order too, unless it is to Base.
   */
  where: string;
  a?: string;
  b?: string;
}

export class DoorsDiffer extends Error {
  constructor(readonly found: Difference[]) {
    const short = (text = ''): string => (text.length > 400 ? `${text.slice(0, 400)} (and ${text.length - 400} more characters, in \`found\`)` : text);
    super(['The doors differ:', ...found.map((d) => `${d.asked}: ${d.where}\n  a: ${short(d.a)}\n  b: ${short(d.b)}`)].join('\n'));
  }
}

/** How far apart the clocks of two doors may be. They are asked at the same time. */
const CLOCK_MS = 10_000;

export interface Waits {
  /** How long the files and calls of both may take to be the same after an answer. */
  settleMs?: number;
  /** How long is waited after the last answer for a call or a change that is too many. Longer for what a timer does. */
  quietMs?: number;
}

// ---- Comparing by form

/** What each door makes by itself: signatures, ids, times. The names say how each is compared: times and spans may be `CLOCK_MS` apart. */
const MADE = new RegExp([
  /(?<signature>\b0x[0-9a-f]{130}\b)/,
  /(?<id>\b0x[0-9a-f]{64}\b|\b[0-9a-f]{64}\b|\b[0-9a-f]{48}\b|\b[0-9a-f]{32}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b)/,
  // The start of a lease id, as public lists have it.
  /(?<start>(?<="leaseId": ?")[0-9a-f]{8}(?="))/,
  // A visitor code of the request log.
  /(?<code>(?<="v":")[0-9a-f]{10}(?="))/,
  /(?<iso>\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z)/,
  /(?<ms>\b1[6-9]\d{11}\b)/,
  /(?<seconds>\b1[6-9]\d{8}\b)/,
  // How long an answer took, in the request log, and how long a home slept, in the ledger.
  /(?<span>(?<="(?:ms|slept)": ?)\d+)/,
].map((it) => it.source).join('|'), 'g');

/**
 * What stands before an id that a door or its host makes by itself: only there may two doors have ids that were not seen before and differ. Elsewhere one has to be
 * the same, or in the place of the other. The nonce and the salt are those of signed payments and requests.
 */
const NEW_ID = /(?:\b(?:leaseId|grantId|claimId|allowanceId|claimToken|grantToken|ownerToken|salt|nonce)\\?": ?\\?"|"lease":\{"id":"|"kind":"(?:lease|grant)","id":")$/;

const CODES = optinKey(DOOR_KEY);
/** What a door makes from an id or a token: the reference in a receipt, the hash of a token, and the codes to be named by, with their hashes. */
const madeFrom = (id: string): string[] => {
  const codes = (['lease', 'grant'] as const).map((kind) => optinCodeOf(CODES, kind, id));
  return [leaseRefOf(id), createHash('sha256').update(id).digest('hex'), ...codes.map((code) => code.slice(OPTIN_PREFIX.length)), ...codes.map(optinHash)];
};

/** What this module knows of a town between two calls. */
interface Known {
  /** Ids that one door made, and those of the other in their place, both ways. */
  pairs: [Map<string, string>, Map<string, string>];
  /** What `keep` kept, for each door. */
  kept: [Record<string, string>, Record<string, string>];
  /** How many calls of each door to each stand-in were compared so far. */
  compared: Map<string, [number, number]>;
  /** Files with a difference that a test allowed, and a hash of what both had then. It stays in them, and is told again when either changes. */
  allowed: Map<string, string>;
  /** What RENTER has signed for so far on its channel to the doors. */
  signed: bigint;
  requests: number;
}
const towns = new WeakMap<Town, Known>();

/** Notes that `x` of the one door is `y` of the other. False where either stands for something else already. */
function pair([there, back]: Known['pairs'], x: string, y: string): boolean {
  if ((there.get(x) ?? y) !== y || (back.get(y) ?? x) !== x) return false;
  there.set(x, y);
  back.set(y, x);
  return true;
}
function knownOf(t: Town): Known {
  const has = towns.get(t);
  if (has) return has;
  const it: Known = { pairs: [new Map(), new Map()], kept: [{}, {}], compared: new Map(), allowed: new Map(), signed: 0n, requests: 0 };
  for (const { id } of t.hosts) pair(it.pairs, id, id);
  towns.set(t, it);
  return it;
}

type Mark = { kind: string; text: string };
function marksOf(text: string): { between: string[]; marks: Mark[] } {
  const between: string[] = [];
  const marks: Mark[] = [];
  let at = 0;
  for (const found of text.matchAll(MADE)) {
    const [kind] = Object.entries(found.groups!).find(([, value]) => value !== undefined)!;
    between.push(text.slice(at, found.index));
    marks.push({ kind, text: found[0] });
    at = found.index + found[0].length;
  }
  between.push(text.slice(at));
  return { between, marks };
}

const timeOf = ({ kind, text }: Mark): number => (kind === 'iso' ? Date.parse(text) : Number(text) * (kind === 'seconds' ? 1000 : 1));

/** Whether both are the same but for ids, times and signatures. An id of one door has to stand for the same id of the other wherever it is. */
function isSame(it: { pairs: Known['pairs'] }, a: string, b: string): boolean {
  const one = marksOf(a);
  const other = marksOf(b);
  if (one.marks.length !== other.marks.length || one.between.some((text, i) => text !== other.between[i])) return false;
  // Nothing is kept of texts that are not the same.
  const pairs: Known['pairs'] = [new Map(), new Map()];
  const has = (x: string, y: string): boolean => it.pairs.every((known, n) => known.get([x, y][n]!) === [y, x][n]) || pairs[0].get(x) === y;
  const isPaired = (x: string, y: string): boolean => has(x, y) || (it.pairs[0].get(x) === undefined && it.pairs[1].get(y) === undefined && pair(pairs, x, y));
  const old: [string, string][] = [];
  for (const [i, x] of one.marks.entries()) {
    const y = other.marks[i]!;
    if (x.kind !== y.kind) return false;
    if (x.kind === 'signature') continue;
    const before = one.between[i]!;
    if (x.kind === 'code' || (x.kind === 'id' && NEW_ID.test(before))) {
      if (has(x.text, y.text)) continue;
      if (!isPaired(x.text, y.text)) return false;
      if (x.kind === 'id') for (const [n, made] of madeFrom(x.text).entries()) if (!isPaired(made, madeFrom(y.text)[n]!)) return false;
    } else if (x.kind === 'id') old.push([x.text, y.text]);
    else if (x.kind === 'start') {
      const known = [...it.pairs[0], ...pairs[0]].filter(([id]) => id.startsWith(x.text));
      if (known.length > 0 ? !known.some(([, id]) => id.startsWith(y.text)) : x.text !== y.text) return false;
    } else if (Math.abs(timeOf(x) - timeOf(y)) > CLOCK_MS) return false;
  }
  if (!old.every(([x, y]) => (x === y ? isPaired(x, y) : has(x, y)))) return false;
  for (const [x, y] of pairs[0]) pair(it.pairs, x, y);
  return true;
}

/** The end that both have. */
function sameTail(a: string, b: string): string {
  let n = 0;
  while (n < a.length && n < b.length && a.at(-1 - n) === b.at(-1 - n)) n++;
  return a.slice(a.length - n);
}

/** How long the start and the end are that both have, but for ids, times and signatures: for each text, since a time may be written shorter in one. */
function sameEnds(it: { pairs: Known['pairs'] }, a: string, b: string): { start: [number, number]; end: [number, number] } {
  const [one, other] = [marksOf(a), marksOf(b)];
  const start: [number, number] = [0, 0];
  const end: [number, number] = [0, 0];
  const add = (to: [number, number], x: string, y: string): void => {
    to[0] += x.length;
    to[1] += y.length;
  };
  // Text up to a mark, and the mark.
  const part = ({ between, marks }: typeof one, i: number): string => (between[i] ?? '') + (marks[i]?.text ?? '');
  const last = Math.max(one.marks.length, other.marks.length);
  let i = 0;
  for (; i <= last && isSame(it, part(one, i), part(other, i)); i++) add(start, part(one, i), part(other, i));
  // All of it is the same piece by piece, and yet not as a whole: nothing is said to be the same.
  if (i > last) return { start: [0, 0], end };
  const [x, y] = [one.between[i] ?? '', other.between[i] ?? ''];
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  add(start, x.slice(0, n), y.slice(0, n));
  for (let k = 0; ; k++) {
    const [p, q] = [one.marks.length - k, other.marks.length - k];
    // Not into what is at the start already.
    const [u, v] = [one.between[p]!.slice(p === i ? n : 0), other.between[q]!.slice(q === i ? n : 0)];
    const tail = sameTail(u, v);
    add(end, tail, tail);
    if (tail.length < u.length || tail.length < v.length || p <= i || q <= i) return { start, end };
    // What stands before a mark says what it is.
    const before = sameTail(one.between[p - 1]!, other.between[q - 1]!);
    if (!isSame(it, before + one.marks[p - 1]!.text, before + other.marks[q - 1]!.text)) return { start, end };
    add(end, one.marks[p - 1]!.text, other.marks[q - 1]!.text);
  }
}

/** All from the first place where they differ to the last, and a little around it. So one who allows it by its text has seen all of it. */
function around(it: { pairs: Known['pairs'] }, a: string, b: string): { a: string; b: string } {
  const { start, end } = sameEnds(it, a, b);
  const [x, y] = [a, b].map((text, n) => text.slice(Math.max(0, start[n]! - 60), text.length - end[n]! + 60)) as [string, string];
  return { a: x, b: y };
}

/** Of texts with as many lines, one difference for each line that differs. */
function differs(it: Known, where: string, a: string | undefined, b: string | undefined): Difference[] {
  if (a === undefined || b === undefined) return a === b ? [] : [{ where, a: a ?? 'none', b: b ?? 'none' }];
  if (isSame(it, a, b)) return [];
  const [one, other] = [a.split('\n'), b.split('\n')];
  // What stands for what in texts that differ is not kept.
  const apart = { pairs: it.pairs.map((known) => new Map(known)) as Known['pairs'] };
  const lines = one.length === other.length ? one.flatMap((line, i): [string, string][] => (isSame(apart, line, other[i]!) ? [] : [[line, other[i]!]])) : [];
  return (lines.length > 0 ? lines : [[a, b] as const]).map(([x, y]) => ({ where, ...around(apart, x, y) }));
}

// ---- Answers

/** What is in it, or undefined where it is not written as it has to be: another alphabet, no padding, or something between. */
function decoded(text: string, as: 'base64' | 'base64url'): string | undefined {
  const inside = Buffer.from(text, as).toString();
  return Buffer.from(inside).toString(as) === text ? inside : undefined;
}

/** Headers that carry JSON in base64: what is in them is compared. Of a token for Coinbase, its signature is left out. */
function opened(name: string, value: string): string {
  if (/^(payment-(required|response|signature)|x-payment(-response)?)$/.test(name)) return decoded(value, 'base64') ?? value;
  const parts = /^Bearer ([\w-]+)\.([\w-]+)\.[\w-]+$/.exec(value)?.slice(1).map((part) => decoded(part, 'base64url'));
  // Its nonce is made for each.
  return parts?.every((part) => part !== undefined) ? `Bearer ${parts.map((part) => part.replace(/("nonce":")[0-9a-f]+"/, '$1*"')).join(' ')}` : value;
}

/** An ETag of Express, made from a body with other ids: whether it is that of the body that came. A failed settlement leaves the one of the body it replaced. */
const etagOf = (tag: string, body: string): string =>
  tag.replace(/-([\w+/]{27})"$/, (_, hash: string) => (createHash('sha1').update(body, 'latin1').digest('base64').startsWith(hash) ? '-<of this body>"' : '-<of another body>"'));

const ETAG = /^W\/"[0-9a-f]+-[\w+/]{27}"$/;

function answersDiffer(it: Known, a: Answered, b: Answered): Difference[] {
  const body = differs(it, 'body', a.body, b.body);
  const found = [...differs(it, 'status', String(a.status), String(b.status)), ...body];
  const of = (answer: Answered, name: string): string | undefined => {
    const values = answer.headers.filter(([n]) => n === name).map(([, value]) => opened(name, value));
    if (values.length === 0) return undefined;
    return values.join('\n');
  };
  for (const name of new Set([...a.headers, ...b.headers].map(([n]) => n))) {
    const [one, other] = [of(a, name), of(b, name)];
    // Of another body there is another one. It still has to be there, and look like one.
    if (name === 'etag' && body.length > 0) found.push(...differs(it, 'header etag', one?.replace(ETAG, '<an ETag>'), other?.replace(ETAG, '<an ETag>')));
    else if (name === 'etag' && one !== other) found.push(...differs(it, 'header etag', one && etagOf(one, a.body), other && etagOf(other, b.body)));
    else found.push(...differs(it, `header ${name}`, one, other));
  }
  return found;
}

/** A receipt in an answer that its `signer` did not sign. Signatures are not compared, so this is looked at in each door. */
async function receiptsDiffer(answers: Answered[]): Promise<Difference[]> {
  const [a, b] = await Promise.all(answers.map(async ({ body }) => {
    const signed = /^\{.*"signer"/s.test(body) ? (JSON.parse(body) as Partial<SignedReceipt>) : {};
    if (typeof signed.signer !== 'string') return 'none';
    return (await verifyReceipt(signed as SignedReceipt)) ? 'signed' : 'not signed by its signer';
  })) as [string, string];
  return a !== b || a.startsWith('not') ? [{ where: 'receipt', a, b }] : [];
}

// ---- Files

function filesOf(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of (readdirSync(dir, { recursive: true }) as string[]).sort()) {
    try {
      const { mode } = lstatSync(join(dir, name));
      const isFolder = (mode & 0o170000) === 0o040000;
      files.set(name, `${isFolder ? 'folder' : 'file'} ${(mode & 0o777).toString(8)}\n${isFolder ? '' : readFileSync(join(dir, name), 'latin1')}`);
    } catch (e) {
      // It went between the two reads: a file that is written beside its place and moved.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return files;
}

/** A difference that is found behind an answer. `both`: of a file, a hash of what the two doors have. */
type Behind = Difference & { both?: string };

/** Each with a hash of both files, for `Known.allowed`. */
function filesDiffer(it: Known, t: Town): Behind[] {
  const [one, other] = t.doors.map((door) => filesOf(door.dataDir)) as [Map<string, string>, Map<string, string>];
  const found: Behind[] = [];
  const left = new Set(other.keys());
  const alone: string[] = [];
  const tell = (where: string, a: string | undefined, b: string | undefined, how: () => Difference[]): void => {
    const both = createHash('sha256').update(JSON.stringify([a, b])).digest('hex');
    if (it.allowed.get(where) !== both) found.push(...how().map((d) => ({ ...d, both })));
  };
  const meet = (a: string, b: string): void => {
    left.delete(b);
    tell(`file ${a}`, one.get(a), other.get(b), () => differs(it, `file ${a}`, one.get(a), other.get(b)));
  };
  // First those whose names are known, then those with an id that no answer has told.
  for (const name of one.keys()) {
    const there = name.replace(MADE, (mark) => it.pairs[0].get(mark) ?? mark);
    if (left.has(there)) meet(name, there);
    else alone.push(name);
  }
  for (const name of alone) {
    const there = [...left].find((b) => isSame(it, name, b));
    if (there !== undefined) meet(name, there);
    else tell(`file ${name}`, one.get(name), undefined, () => [{ where: `file ${name}`, a: 'there', b: 'none' }]);
  }
  for (const name of left) tell(`file ${name}`, undefined, other.get(name), () => [{ where: `file ${name}`, a: 'none', b: 'there' }]);
  return found;
}

// ---- Calls

/** Those say how a call came, and not what it asks. */
const CARRIAGE = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'user-agent', 'accept', 'accept-encoding', 'accept-language', 'sec-fetch-mode']);

const textOf = (call: Call): string => {
  const headers = Object.entries(call.headers).filter(([name]) => !CARRIAGE.has(name)).sort(([a], [b]) => (a < b ? -1 : 1));
  return [`${call.method} ${call.path}`, ...headers.map(([name, value]) => `${name}: ${opened(name, value)}`), call.body].join('\n');
};

/** Of a list of calls, whom each was for. Free reads that stand side by side may come in any order, as when the door asks all hosts for their offers. */
function orderOf(calls: { whom: string; call: Call }[]): string {
  const said: string[] = [];
  const reads: string[] = [];
  const flush = (): void => void said.push(...reads.splice(0).sort());
  for (const { whom, call } of calls) {
    const line = `${call.method} ${whom} ${call.path.replace(MADE, '<id>')}`;
    if (call.method === 'GET') reads.push(line);
    else {
      flush();
      said.push(line);
    }
  }
  flush();
  return said.join(', ');
}

/** Compares the calls that came since the last time: those to each, and the order of all but the reads of Base. `isDone`: those are not looked at again, also when they differ. */
function callsDiffer(it: Known, t: Town, isDone = false): Difference[] {
  const found: Difference[] = [];
  const places: [string, Call[]][] = [...t.hosts.map((host): [string, Call[]] => [host.url, host.calls]), ['homes', t.homes], ['PayAI', t.payai.calls], ['Coinbase', t.coinbase.calls], ['Base', t.base.calls]];
  const news = places.map(([whom, calls]) => ({
    whom, from: it.compared.get(whom) ?? [0, 0],
    of: [0, 1].map((n) => calls.filter(({ door }) => door === n).slice((it.compared.get(whom) ?? [0, 0])[n])),
  }));
  for (const { whom, of } of news) {
    // Reads of Base go out side by side, so they come in any order.
    const [one, other] = of.map((calls) => (whom === 'Base' ? calls.map(textOf).sort() : calls.map(textOf))) as [string[], string[]];
    found.push(...Array.from({ length: Math.max(one.length, other.length) }, (_, i) => differs(it, `calls to ${whom}`, one[i], other[i])).flat());
  }
  const [a, b] = [0, 1].map((n) => orderOf(news.filter(({ whom }) => whom !== 'Base').flatMap(({ whom, of }) => of[n]!.map((call) => ({ whom, call }))).sort((x, y) => x.call.n - y.call.n))) as [string, string];
  if (a !== b) found.push({ where: 'order of calls', a, b });
  if (found.length === 0 || isDone) for (const { whom, from, of } of news) it.compared.set(whom, [from[0]! + of[0]!.length, from[1]! + of[1]!.length]);
  return found;
}

/** Files and calls, once they are the same or have had the time for it. */
async function behindDiffer(it: Known, t: Town, settleMs: number): Promise<Behind[]> {
  for (const until = Date.now() + settleMs; ; await sleep(20)) {
    const found = [...filesDiffer(it, t), ...callsDiffer(it, t)];
    if (found.length === 0 || Date.now() >= until) return found;
  }
}

// ---- Asking

type Required = { accepts: PaymentRequirements[]; resource: unknown; extensions?: unknown };

/**
 * RENTER's payment for what the doors ask, `required` being what each said: one signature, and around it what each door asked for, which names its own lease. On the
 * channel, the first one deposits enough for 50 of these.
 */
async function paymentsFor(it: Known, how: 'exact' | 'batch', required: Required[]): Promise<string[]> {
  const of = ({ accepts }: Required): PaymentRequirements => accepts.find(({ scheme }) => scheme === (how === 'exact' ? 'exact' : 'batch-settlement'))!;
  const accepted = of(required[0]!);
  const payload = how === 'exact' ? (await new ExactEvmScheme(RENTER).createPaymentPayload(2, accepted)).payload : await fromChannel(it, accepted);
  return required.map((each) => headerOf({ x402Version: 2, resource: each.resource, accepted: of(each), ...(each.extensions ? { extensions: each.extensions } : {}), payload }));
}

async function fromChannel(it: Known, accepted: PaymentRequirements): Promise<unknown> {
  const config = {
    payer: RENTER.address, payerAuthorizer: RENTER.address, receiver: accepted.payTo, receiverAuthorizer: accepted.extra!.receiverAuthorizer as string,
    token: accepted.asset, withdrawDelay: accepted.extra!.withdrawDelay as number, salt: `0x${'5'.padStart(64, '0')}`,
  };
  const price = BigInt(accepted.amount);
  const isFirst = it.signed === 0n;
  it.signed += price;
  if (isFirst) return (await createBatchSettlementEIP3009DepositPayload(RENTER, 2, accepted, config as never, (price * 50n).toString(), it.signed.toString())).payload;
  const channelId = computeChannelId(config as never, accepted.network);
  return { type: 'voucher', channelConfig: config, voucher: { channelId, maxClaimableAmount: it.signed.toString(), signature: await signVoucher(RENTER, channelId, it.signed) } };
}

/** Asks both doors at once. */
async function askBoth(it: Known, t: Town, sent: Sent, payments?: string[]): Promise<[Answered, Answered]> {
  // Each request comes from a client of its own, unless it says which.
  const n = ++it.requests;
  const text = sent.body === undefined ? undefined : typeof sent.body === 'string' ? sent.body : JSON.stringify(sent.body);
  const headers = {
    'x-forwarded-for': `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
    ...(sent.agent ? { 'user-agent': sent.agent } : {}),
    ...(text === undefined ? {} : { 'content-type': 'application/json' }),
    ...sent.headers,
  };
  for (const { groups, 0: mark } of [sent.path, text ?? '', ...Object.values(sent.headers ?? {})].join('\n').matchAll(MADE)) if (groups!.id) pair(it.pairs, mark, mark);
  return await Promise.all(t.doors.map((door, i) => {
    const filled = (value: string): string => value.replace(/\$([a-zA-Z]+)/g, (whole, name: string) => {
      const kept = it.kept[i as 0 | 1][name];
      if (kept === undefined) throw new Error(`no answer has given ${whole}`);
      return kept;
    });
    return ask(new URL(door.url).host, {
      method: sent.method, target: filled(sent.path),
      headers: Object.entries({ ...headers, ...(payments ? { 'payment-signature': payments[i]! } : {}) }).map(([name, value]) => [name, filled(value)]),
      ...(text === undefined ? {} : { body: Buffer.from(filled(text)).toString('latin1') }),
    });
  })) as [Answered, Answered];
}

function fieldOf({ headers, body }: Answered, name: string): string {
  const value = name.startsWith('header ') ? headers.find(([n]) => n === name.slice(7))?.[1] : name.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], JSON.parse(body));
  if (typeof value !== 'string') throw new Error(`no text at ${name} in ${body.slice(0, 200)}`);
  return value;
}

/**
 * Sends each request to both doors of the town, one after the other, and compares status, headers, body, the files after it, and the calls to hosts, facilitators and Base.
 * It throws `DoorsDiffer` at the first request where they differ in more than `may` allows, and at the end when something in `may` was the same after all.
 */
export async function sameAnswers(t: Town, requests: Sent[], may: Difference[] = [], { settleMs = 3000, quietMs = 300 }: Waits = {}): Promise<void> {
  if (t.doors.length !== 2) throw new Error('two doors are compared');
  const it = knownOf(t);
  const used = new Set<Difference>();
  const judge = (asked: string, all: Difference[]): void => {
    const found = all.map(({ where, a, b }) => ({ asked, where, a, b }));
    const bad = found.filter((d) => {
      const by = may.find((m) => m.where === d.where && (m.asked ?? asked) === asked && (m.a ?? d.a) === d.a && (m.b ?? d.b) === d.b);
      if (by) used.add(by);
      return !by;
    });
    if (bad.length > 0) throw new DoorsDiffer(bad);
  };
  const behind = async (asked: string): Promise<void> => {
    const found = await behindDiffer(it, t, settleMs);
    judge(asked, found);
    for (const { where, both } of found) if (both !== undefined) it.allowed.set(where, both);
    if (found.length > 0) callsDiffer(it, t, true);
  };
  for (const sent of requests) {
    const asked = `${sent.method} ${sent.path}`;
    let answers = await askBoth(it, t, sent);
    judge(asked, [...answersDiffer(it, ...answers), ...(await receiptsDiffer(answers))]);
    if (sent.pays) {
      const required = answers.map(({ status, headers, body }) => {
        const terms = headers.find(([name]) => name === 'payment-required')?.[1];
        if (status !== 402 || terms === undefined) throw new Error(`${asked} was asked for no payment: ${status} ${body}`);
        return JSON.parse(opened('payment-required', terms)) as Required;
      });
      await behind(asked);
      answers = await askBoth(it, t, sent, await paymentsFor(it, sent.pays, required));
      judge(asked, [...answersDiffer(it, ...answers), ...(await receiptsDiffer(answers))]);
    }
    for (const [name, field] of Object.entries(sent.keep ?? {})) answers.forEach((answer, i) => { it.kept[i as 0 | 1][name] = fieldOf(answer, field); });
    await behind(asked);
  }
  await sleep(quietMs);
  await behind('after the last request');
  const same = may.filter((m) => !used.has(m));
  if (same.length > 0) throw new Error(`the doors do not differ in: ${same.map((m) => `${m.asked ?? 'any'}: ${m.where}`).join(', ')}`);
}
