#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { parseReferral } from './door/referrals.js';
import { doorClient, type DoorClient } from './fund/door-client.js';
import { MAX_SCRIPT_BYTES, fetchJob, homeJob, HOME_IMAGES, isHomeImage, isScript, normalizeSshKeys, pythonJob, RATTLE_IMAGE, rattleJob } from './jobs.js';
import { parseRattle, runLine, verdictOf, type RattleResult } from './rattle-crate.js';
import { readCrate, type Crate } from './rattle-dir.js';
import type { HomeAccess, JobSpec, Lease, Micro } from './types.js';
import { tickLeadMs } from './lease.js';
import { asleep, parseSleep, type SleepRequest } from './sleep.js';
import { checkJob, getFile, homeProblem, putFile, runCommand, startJob, type HomeAt, type HomeSsh, type JobResult, type UseOpts } from './home-ssh.js';
import { publishIo, publishSite, SITE_DIR, type Published, type PublishTarget } from './publish.js';
import { ONION, cleanAccess, extraAccess, sshLine, validAccess } from './access.js';

export { sshLine };
import { DoorOfferMovedError, doorHostApi, leaseOfferOf, type DoorOffer } from './tenant/door-host-api.js';
import { FromMismatchError, continueLease, runLease, type LeaseEvent, type RunLeaseOpts, type RunLeaseResult } from './tenant/run-lease.js';

/** The door the CLI talks to unless --door or CHARTER_DOOR_URL names another. */
export const DEFAULT_DOOR = 'https://charterhome.dev';
/** The most one tick may cost unless CHARTER_MAX_TICK says otherwise: 0.02 USDC. */
const DEFAULT_MAX_TICK: Micro = 20_000n;

const USAGE = `usage:
  charter offers [--door <url>]
  charter rent [--offer <hostId>:<id>] (--urls <a,b> | --python <file.py> | --rattle <crate folder> [--unproved] | --home <keys file> [--image <home image>]) --max-intervals <n> [--referral <address>] [--door <url>] [--json]
  charter renew --lease <id> [--from <index>] --max-intervals <n> [--door <url>] [--json]
  charter status <leaseId> [--door <url>] [--json]
  charter sleep [<leaseId>] [--wake-in <time> | --wake-at <ISO time>] [--every <time> --awake <time>] [--door <url>] [--json]
  charter wake [<leaseId>] [--door <url>] [--json]
  charter publish <folder> --lease <id> [--identity <ssh private key file>] [--door <url>] [--json]
  charter exec <leaseId> '<command>' [--timeout <seconds> | --background] [--root] [--identity <ssh private key file>] [--accept-host-key <fingerprint>] [--door <url>] [--json]
  charter exec <leaseId> --job <id> [the same options]
  charter put <leaseId> <file> <path in the home> [--executable] [the same options]
  charter get <leaseId> <path in the home> <file> [--overwrite] [the same options]
  charter referral <address> [--door <url>] [--json]
  charter grant pitch --name <n> --keys <keys.pub> --pitch-file <file> [--image <home image>] [--link <https url>] [--door <url>] [--json]
  charter grant status <grantId> --token <grantToken> [--door <url>] [--json]
  charter address
the door is --door, else CHARTER_DOOR_URL, else ${DEFAULT_DOOR}
rent and renew pay the door over x402 (exact USDC on Base) from the hex key in the file CHARTER_KEY_FILE, at most
  CHARTER_MAX_TICK micro-USDC a tick (default ${DEFAULT_MAX_TICK} = 0.02 USDC); address prints that key's address
rent without --offer takes the first offer in the door's ranking that runs the job; a home always opens on the host that holds it
--rattle builds, proves and runs one Rattle crate: the code in the folder's src/ and the .antt files in its specs/, proofs/
  and lemmas/ (64 files and 64 KiB at most; a research preview). --unproved builds and runs it without the proof. Only a
  host whose offer says \`rattle prove\` takes one, and it may cost more than CHARTER_MAX_TICK allows until you raise that
--home takes one SSH public key per line, --image picks the home image (charter-home by default, charter-hermes,
  or charter-rattle-home with the Rattle toolchain, on a host whose images list it)
renew pays an open lease from the host's paid count on (--from, when given, must equal that count, or nothing is paid);
  while the door says an allowance or a grant pays the lease, renew pays nothing and waits, and pays once it no longer does
sleep stops a home, keeps its disk and port, and makes one paid hour last 12; a time is 30m, 8h or 7d. It wakes once at the
  time given, again every --every for --awake at a time, or with no time only when wake is run. Both are free and need no
  key file. Inside a home the lease is CHARTER_LEASE_ID, so plain \`charter sleep --wake-in 8h\` works there
publish puts a folder of static files on a home's web address over ssh and prints the address; it replaces what was
  published before (~/charter-public in the home), leaves out hidden files, and refuses symlinks; 20 MiB and 1000 files
  at most. It is free and needs no key file, only an ssh key the home was opened with
exec runs one command in a home and prints its output; it exits with the command's own code, or 124 when the time ran out
  (1 to 240 seconds, default 40). --background prints a job id at once, and --job prints that job's output so far.
  put and get copy one file (20 MiB at most) into or out of a home. All three are free and need no key file, only an ssh
  key the home was opened with. The home's host key is remembered in ~/.charter/known_homes, and a changed one stops the
  call. The host's operator can read everything sent
grant pitch pitches the grant fund for a home (30 days, paid by the fund) and grant status reads your own grant back;
  both are free and need no key file. pitch prints a grant token: keep it, it is the only way to read your lease id later`;

/** What the TOON payer took, refused by name so an old script stops at once instead of paying another way. */
const GONE_ENV = ['CHARTER_PAYER', 'CHARTER_OFFER_JSON'];

export interface CliDeps {
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Builds the door client (no key: it only reads). A seam for tests. */
  client: (o: { doorUrl: string; key?: `0x${string}`; maxTickMicro: Micro }) => Promise<DoorClient>;
  /** Sends a folder to a home (publish.ts). A seam for tests. */
  publish: (dir: string, to: PublishTarget, identity?: string) => Promise<Published>;
  /** This machine's side of exec, put and get: its folders and its ssh. A seam for tests. */
  home: Pick<HomeSsh, 'dir' | 'userHome' | 'spawn'>;
}

const defaultDeps: CliDeps = {
  out: (s) => console.log(s),
  err: (s) => console.error(s),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  client: (o) => doorClient(o),
  publish: (dir, to, identity) => publishSite(publishIo, dir, to, identity),
  home: { dir: join(homedir(), '.charter'), userHome: homedir() },
};

class UsageError extends Error {}

/**
 * parseArgs, but a repeated flag is a usage error instead of silently last-wins: `rent --referral A
 * --referral B` paid the referral share to B, `grant pitch --keys mine.pub --keys theirs.pub` pitched a
 * home for their keys, and a second --door quietly re-aimed every call. The same rule charter-mcp's CLI
 * and charter-x402's flags keep.
 */
function parseOnce<T extends Record<string, { type: 'string' | 'boolean' }>>(config: {
  args: string[];
  options: T;
  allowPositionals?: boolean;
  strict: true;
}): { values: { [K in keyof T]: T[K]['type'] extends 'boolean' ? boolean | undefined : string | undefined }; positionals: string[] } {
  const parsed = parseArgs({ ...config, tokens: true });
  const seen = new Set<string>();
  for (const t of parsed.tokens) {
    if (t.kind !== 'option') continue;
    if (seen.has(t.name)) throw new UsageError(`--${t.name} given more than once`);
    seen.add(t.name);
  }
  return parsed as never;
}

/** 1000000n -> "1", 5000n -> "0.005". */
export function formatUsdc(n: Micro): string {
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function positiveInt(v: string | undefined, flag: string): number {
  if (v === undefined || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))) {
    throw new UsageError(`${flag} is required and must be a positive integer`);
  }
  return Number(v);
}

function nonNegativeInt(v: string | undefined, flag: string): number {
  if (v === undefined || !/^(0|[1-9]\d*)$/.test(v) || !Number.isSafeInteger(Number(v))) {
    throw new UsageError(`${flag} must be a non-negative integer`);
  }
  return Number(v);
}

function required(v: string | undefined, flag: string): string {
  if (!v) throw new UsageError(`${flag} is required`);
  return v;
}

type Env = Record<string, string | undefined>;

function doorUrl(flag: string | undefined, env: Env): string {
  return flag ?? (env.CHARTER_DOOR_URL?.trim() || DEFAULT_DOOR);
}

function maxTick(env: Env): Micro {
  const raw = env.CHARTER_MAX_TICK?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MAX_TICK;
  if (!/^\d{1,18}$/.test(raw)) throw new UsageError('CHARTER_MAX_TICK must be micro-USDC, such as 10000');
  return BigInt(raw);
}

/** The hex private key in CHARTER_KEY_FILE (64 hex, 0x optional). The file's contents are never printed. */
function keyFrom(env: Env): `0x${string}` {
  const file = env.CHARTER_KEY_FILE?.trim();
  if (!file) throw new UsageError('CHARTER_KEY_FILE is not set: rent and renew pay from the hex Base key in that file');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`CHARTER_KEY_FILE ${file} could not be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  const m = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(text.trim());
  if (!m) throw new Error(`CHARTER_KEY_FILE ${file} must hold one hex private key (64 hex, 0x optional)`);
  return `0x${m[1]!.toLowerCase()}`;
}

/**
 * Progress to stderr, and each way into a home once: the ssh line the first time a read shows access, and
 * the onion login and https address (moreAccessLines) the first time a read shows each. The host publishes
 * the onion only once anon has written its hostname, so it can arrive reads after ssh. The opened lease's id
 * is said even with --json (stderr, so stdout stays one JSON line): if a later read or tick throws, the final
 * JSON never prints, and this is the only place the paid lease's id reaches the caller.
 */
function leaseProgress(d: CliDeps, json: boolean | undefined): (e: LeaseEvent) => void {
  let shown = false;
  const printed = new Set<string>();
  return (e) => {
    if (e.kind === 'opened') d.err(`opened lease ${e.leaseId}`);
    else if (e.kind === 'ticked' && !json) d.err(`paid tick ${e.index}`);
    else if (e.kind === 'status' && e.access) {
      if (!shown) {
        shown = true;
        const line = sshLine(e.access);
        if (line) {
          d.err(line);
          printed.add(line);
        } else d.err('the host sent an address that is not a valid ssh login; not printing it');
      }
      for (const extra of moreAccessLines(e.access)) {
        if (printed.has(extra)) continue;
        printed.add(extra);
        d.err(extra);
      }
    }
  };
}

/** Text a host sent, for a terminal: no control characters but tabs and newlines, so it cannot move the cursor or hide a line. */
const plain = (s: string): string => s.replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** A Rattle result as text: what Rattle reported and its message, then the program's output and how it ended. */
function rattleLines(r: RattleResult, leaseId: string): string[] {
  const block = (name: string, text: string, cut: boolean): string[] => [`--- ${name}${cut ? ' (first part only)' : ''}`, text === '' ? '(nothing)' : plain(text).replace(/\n$/, '')];
  const lines = [verdictOf(r), ...block('what the Rattle build printed', r.log, r.logTruncated)];
  if (r.run && !('error' in r.run)) {
    lines.push(...block('program stdout', r.run.stdout, r.run.stdoutTruncated));
    if (r.run.stderr !== '') lines.push(...block('program stderr', r.run.stderr, r.run.stderrTruncated));
  }
  lines.push(plain(runLine(r)));
  if (r.programBytes !== undefined) lines.push(`the program is ${r.programBytes} bytes, base64 in "program" of the job's output: free at GET ${leasePath(leaseId)}/output/0 and on`);
  return lines;
}

function printResult(d: CliDeps, r: RunLeaseResult, json: boolean | undefined): number {
  const output = r.output ? decodeOutput(r.output) : undefined;
  if (json) {
    d.out(
      JSON.stringify({
        leaseId: r.lease.id,
        state: r.lease.state,
        paidIntervals: r.lease.paidIntervals,
        spent: r.spent.toString(),
        ...(r.lease.closedReason ? { closedReason: r.lease.closedReason } : {}),
        ...(r.error ? { error: r.error } : {}),
        ...(output !== undefined ? { output } : {}),
      }),
    );
  } else {
    for (const line of leaseLines(r.lease)) d.out(line);
    d.out(`spent ${formatUsdc(r.spent)} USDC`);
    if (r.error) d.out(`boot error ${r.error}`);
    const rattle = parseRattle(output);
    if (rattle) for (const line of rattleLines(rattle, r.lease.id)) d.out(line);
    else if (output !== undefined) d.out(`output\n${typeof output === 'string' ? output : JSON.stringify(output, null, 2)}`);
  }
  return r.lease.state === 'closed' ? 1 : 0;
}

function leaseLines(l: Lease): string[] {
  const lines = [`lease ${l.id}`, `state ${l.state}${l.closedReason ? ` (${l.closedReason})` : ''}`, `paid intervals ${l.paidIntervals}`];
  if (l.paidThrough !== undefined) lines.push(`paid through ${new Date(l.paidThrough).toISOString()}`);
  if (l.state !== 'running') return lines;
  if (asleep(l)) lines.push(l.sleep!.wakeAt === undefined ? 'asleep until charter wake' : `asleep until ${new Date(l.sleep!.wakeAt).toISOString()}`);
  else if (l.sleep?.sleepAt !== undefined) lines.push(`sleeps again ${new Date(l.sleep.sleepAt).toISOString()}`);
  return lines;
}

function decodeOutput(b: Buffer): unknown {
  const text = b.toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The body of a 2xx answer to a free read, or an error naming the door's answer. */
async function read(c: DoorClient, path: string): Promise<any> {
  const a = await c.get(path);
  if (a.status < 200 || a.status >= 300) throw new Error(`the door answered ${a.status} ${String(a.body?.error ?? '')}`.trimEnd());
  return a.body;
}

const leasePath = (leaseId: string) => `/v1/leases/${encodeURIComponent(leaseId)}`;
const referralPath = (address: string) => `/v1/referrals/${encodeURIComponent(address)}`;

/** Refuses an offer dearer than the cap before anything is opened or paid. */
function checkPrice(o: DoorOffer, cap: Micro): void {
  const price = BigInt(o.tickPrice);
  if (price > cap) {
    throw new Error(`offer ${o.offerId} costs ${formatUsdc(price)} USDC a tick, above CHARTER_MAX_TICK (${formatUsdc(cap)} USDC): nothing paid`);
  }
}

async function offersCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values } = parseOnce({ args: rest, options: { door: { type: 'string' } }, strict: true });
  const c = await d.client({ doorUrl: doorUrl(values.door, env), maxTickMicro: maxTick(env) });
  const offers = (await read(c, '/v1/offers')) as DoorOffer[];
  if (offers.length === 0) {
    d.out('no listed offers');
    return 0;
  }
  for (const o of offers) {
    d.out(
      [
        o.offerId,
        `${formatUsdc(BigInt(o.tickPrice))} USDC per ${o.intervalSeconds}s tick`,
        `${o.cpu} cpu ${o.memoryMiB} MiB`,
        ...(o.job ? [`jobs ${o.job.cpu} cpu ${o.job.memoryMiB} MiB`] : []),
        `images ${o.images.join(',')}`,
        ...(o.rattle ? [`rattle ${o.rattle.join(',')}`] : []),
        ...(o.home ? [`home ${o.home.diskGiB} GiB, ${o.home.free ?? '?'} of ${o.home.slots} free`] : []),
        o.hiddenHost ? 'hidden host' : 'host not hidden',
        `expires ${new Date(o.expiresAt).toISOString()}`,
      ].join('  '),
    );
  }
  return 0;
}

/** The crate in the folder --rattle names, or an error that says what is wrong with it. Read before the key and the door. */
function crateOf(dir: string): Crate {
  try {
    return readCrate(dir);
  } catch (e) {
    throw new Error(`--rattle: ${e instanceof Error ? e.message : String(e)}; nothing was opened or paid`);
  }
}

function jobOf(values: { urls?: string; python?: string; rattle?: string; unproved?: boolean; home?: string; image?: string }, d: CliDeps): JobSpec {
  if ([values.urls, values.python, values.rattle, values.home].filter((v) => v !== undefined).length !== 1) {
    throw new UsageError('rent takes exactly one of --urls, --python, --rattle and --home');
  }
  if (values.unproved && values.rattle === undefined) throw new UsageError('--unproved goes with --rattle');
  if (values.image !== undefined && values.home === undefined) throw new UsageError('--image goes with --home');
  if (values.image !== undefined && !isHomeImage(values.image)) throw new UsageError(`--image must be a home image: ${HOME_IMAGES.join(', ')}`);
  if (values.home !== undefined) {
    const lines = readFileSync(values.home, 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
    const keys = normalizeSshKeys(lines);
    if (!keys) throw new UsageError('--home must name a file of 1 to 8 SSH public keys, one per line');
    return homeJob(keys, values.image);
  }
  if (values.python !== undefined) {
    const script = readFileSync(values.python, 'utf8');
    if (!isScript(script)) throw new UsageError(`--python must name a non-empty script of at most ${MAX_SCRIPT_BYTES} bytes`);
    return pythonJob(script);
  }
  if (values.rattle !== undefined) {
    const { files, skipped } = crateOf(values.rattle);
    if (skipped.length > 0) d.err(`left out of the crate: ${skipped.join(', ')}`);
    return rattleJob({ files, prove: !values.unproved });
  }
  return fetchJob(required(values.urls, '--urls').split(','));
}

/** Whether an offer runs the job: it lists the image and, for a Rattle job, its host also says it proves. A build with no proof is the same job. */
const runsJob = (o: DoorOffer, job: JobSpec): boolean => o.images.includes(job.image) && (job.image !== RATTLE_IMAGE || (Array.isArray(o.rattle) && o.rattle.includes('prove')));

/**
 * The offer named, or the first one in the door's order (its ranking) that runs the job and can be used: not over
 * `cap`, not waiting for the door's funding, and for a home, with a free slot. When every offer that runs the job
 * is over the cap, the first of those, so checkPrice says what it costs.
 */
function pickOffer(offers: DoorOffer[], job: JobSpec, ref: string | undefined, cap: Micro): DoorOffer {
  if (ref !== undefined) {
    const named = offers.find((o) => o.offerId === ref);
    if (!named) throw new Error(`the door lists no offer ${ref}`);
    if (job.image === RATTLE_IMAGE && !runsJob(named, job)) throw new Error(`offer ${ref} does not take Rattle jobs (its rattle list has no prove); nothing was opened or paid`);
    if (!named.images.includes(job.image)) throw new Error(`offer ${ref} does not list the ${job.image} image`);
    if (named.record?.funding === 'waiting') throw new Error(`offer ${ref} is waiting for the door's funding, so a lease on it cannot be paid; nothing was opened`);
    if (isHomeImage(job.image) && named.home?.free === 0) throw new Error(`offer ${ref} has no free home slot; nothing was opened`);
    return named;
  }
  const usable = offers.filter(
    (o) => runsJob(o, job) && o.record?.funding !== 'waiting' && !(isHomeImage(job.image) && o.home?.free === 0),
  );
  const first = usable.find((o) => BigInt(o.tickPrice) <= cap) ?? usable[0];
  if (!first && job.image === RATTLE_IMAGE) throw new Error('no host on sale takes Rattle jobs right now (an offer that does says rattle prove); nothing was opened or paid');
  if (!first) throw new Error(`the door lists no offer that runs ${job.image}`);
  return first;
}

async function rentCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values } = parseOnce({
    args: rest,
    options: {
      offer: { type: 'string' },
      urls: { type: 'string' },
      python: { type: 'string' },
      rattle: { type: 'string' },
      unproved: { type: 'boolean' },
      home: { type: 'string' },
      image: { type: 'string' },
      'max-intervals': { type: 'string' },
      referral: { type: 'string' },
      door: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  const referral = values.referral === undefined ? undefined : parseReferral(values.referral, []);
  if (referral === 'bad_referral') {
    throw new Error(`--referral ${values.referral} is not a referral address: a 0x address whose capitals match its checksum, and not the zero address; nothing was paid`);
  }
  const job = jobOf(values, d);
  const maxIntervals = positiveInt(values['max-intervals'], '--max-intervals');
  const cap = maxTick(env);
  const key = keyFrom(env);
  const c = await d.client({ doorUrl: doorUrl(values.door, env), key, maxTickMicro: cap });

  const offer = pickOffer((await read(c, '/v1/offers')) as DoorOffer[], job, values.offer, cap);
  checkPrice(offer, cap);
  const api = doorHostApi(c, offer.offerId, referral);
  const opts: RunLeaseOpts = { maxIntervals, now: d.now, sleep: d.sleep, onEvent: leaseProgress(d, values.json) };
  let r: RunLeaseResult;
  try {
    r = await runLease(api, leaseOfferOf(offer), job, opts);
  } catch (e) {
    if (!(e instanceof DoorOfferMovedError)) throw e;
    // Nothing is paid yet: the lease waits for its first tick on the host that holds the home.
    // Said on stderr even with --json: if the holder is over the cap, this is the only place the
    // opened lease's id reaches the caller.
    d.err(e.message);
    checkPrice(e.offer, cap);
    r = await continueLease(api, leaseOfferOf(e.offer), e.leaseId, opts);
  }
  return printResult(d, r, values.json);
}

/** At least this long between reads of a lease someone else pays: the biller ticks within a minute of due. */
const IDLE_MIN_MS = 60_000;

/**
 * How long renew waits before reading a lease someone else pays: until the next tick comes due (the same
 * lead it pays with), at least IDLE_MIN_MS and at most one interval.
 */
export function idleWaitMs(paidThrough: number | undefined, intervalSeconds: number, now: number): number {
  const intervalMs = intervalSeconds * 1000;
  const until = paidThrough === undefined ? intervalMs : paidThrough - tickLeadMs(intervalSeconds) - now;
  return Math.min(Math.max(until, IDLE_MIN_MS), Math.max(intervalMs, IDLE_MIN_MS));
}

async function renewCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values } = parseOnce({
    args: rest,
    options: {
      lease: { type: 'string' },
      from: { type: 'string' },
      'max-intervals': { type: 'string' },
      door: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  const leaseId = required(values.lease, '--lease');
  const from = values.from === undefined ? undefined : nonNegativeInt(values.from, '--from');
  const maxIntervals = positiveInt(values['max-intervals'], '--max-intervals');
  const cap = maxTick(env);
  const key = keyFrom(env);
  const c = await d.client({ doorUrl: doorUrl(values.door, env), key, maxTickMicro: cap });

  // The lease's offer, as the door snapshotted it at open, sets the price and the interval.
  type LeaseRead = { lease?: Lease; offer?: DoorOffer; paidBy?: unknown };
  let body = (await read(c, leasePath(leaseId))) as LeaseRead;
  const offer = body.offer;
  if (!offer) throw new Error(`the door names no offer for lease ${leaseId}`);
  checkPrice(offer, cap);
  // While an allowance or a grant pays this lease, renew pays nothing: a second payer would only race the
  // biller for the door's per-lease lock. It reads the lease again when the next tick comes due, and pays
  // from then on if nobody else does (an allowance that ended, say).
  const payer = (b: LeaseRead) => (b.paidBy === 'allowance' ? 'an allowance' : b.paidBy === 'grant' ? 'a grant' : undefined);
  let idle = payer(body);
  if (idle !== undefined) {
    d.err(`lease ${leaseId} is paid by ${idle}: renew pays nothing while it is, and reads the lease again when each tick comes due`);
    while ((idle = payer(body)) !== undefined) {
      const l = body.lease;
      if (l?.state === 'closed' || l?.state === 'done') break;
      await d.sleep(idleWaitMs(l?.paidThrough, offer.intervalSeconds, d.now()));
      body = (await read(c, leasePath(leaseId))) as LeaseRead;
    }
    if (body.lease?.state !== 'closed' && body.lease?.state !== 'done') d.err(`lease ${leaseId} is no longer paid by an allowance or a grant: renew pays it from here`);
  }
  // A home never reaches done, so this runs until --max-intervals or the lease closes.
  let r: RunLeaseResult;
  try {
    r = await continueLease(doorHostApi(c), leaseOfferOf(offer), leaseId, {
      ...(from !== undefined ? { from } : {}),
      maxIntervals,
      now: d.now,
      sleep: d.sleep,
      onEvent: leaseProgress(d, values.json),
    });
  } catch (e) {
    if (!(e instanceof FromMismatchError)) throw e;
    d.err(e.message);
    return 2;
  }
  return printResult(d, r, values.json);
}

/** The text lines for extraAccess: the onion ssh line and the https address. */
function moreAccessLines(a: HomeAccess): string[] {
  const { onion, http } = extraAccess(a);
  const lines: string[] = [];
  if (onion) lines.push(sshLine({ ssh: onion })!);
  if (http) lines.push(http.static ? `${http.url} (serves the files in ~/${SITE_DIR})` : `${http.url} (port ${http.port} in the home)`);
  return lines;
}

async function statusCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values, positionals } = parseOnce({
    args: rest,
    options: { door: { type: 'string' }, json: { type: 'boolean' } },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) throw new UsageError('status takes <leaseId>');
  const c = await d.client({ doorUrl: doorUrl(values.door, env), maxTickMicro: maxTick(env) });
  const { lease, offer, stopped } = (await read(c, leasePath(positionals[0]!))) as { lease: Lease; offer?: DoorOffer; stopped?: boolean };
  if (values.json) {
    const access = cleanAccess(lease.access);
    d.out(
      JSON.stringify({
        leaseId: lease.id,
        state: lease.state,
        ...(stopped === true ? { stopped: true } : {}),
        paidIntervals: lease.paidIntervals,
        ...(lease.paidThrough !== undefined ? { paidThrough: lease.paidThrough } : {}),
        ...(lease.closedReason ? { closedReason: lease.closedReason } : {}),
        ...(lease.sleep ? { sleep: lease.sleep } : {}),
        ...(offer ? { offerId: offer.offerId } : {}),
        ...(access ? { access } : {}),
      }),
    );
    return 0;
  }
  for (const line of leaseLines(lease)) d.out(line);
  // The host may still run the lease to its paid time, but the door refuses every further tick (409 stopped).
  if (stopped === true) d.out('the door stopped this lease: it takes no further payment');
  if (offer) d.out(`offer ${offer.offerId}, ${formatUsdc(BigInt(offer.tickPrice))} USDC per ${offer.intervalSeconds}s tick`);
  if (lease.access) {
    const line = sshLine(lease.access);
    if (line) d.out(line);
    for (const extra of moreAccessLines(lease.access)) d.out(extra);
  }
  return 0;
}

/** A length of time as 30m, 8h or 7d, in minutes. */
function minutes(v: string | undefined, flag: string): number | undefined {
  if (v === undefined) return undefined;
  const m = /^([1-9]\d{0,5})([mhd])$/.exec(v);
  if (!m) throw new UsageError(`${flag} takes a time such as 30m, 8h or 7d`);
  return Number(m[1]) * { m: 1, h: 60, d: 1440 }[m[2] as 'm' | 'h' | 'd'];
}

/** The door's own words for what a sleep or a wake can be refused with (the same table as charter-mcp). */
const SLEEP_ERRORS: Record<string, string> = {
  sleep_not_supported: "this home's host does not offer sleep (its offer has no home.sleep)",
  sleep_full: 'every sleep place on this host is taken; try again later',
  grant_home: 'a home paid by a grant cannot sleep',
  not_a_home: 'only a home can sleep',
  not_running: 'the lease is not a running, paid home',
  waking: 'the home is waking right now; ask again in a minute',
  rate_limited: 'a lease takes at most 12 sleep and wake calls an hour',
  not_found: 'the door does not know this lease, or does not offer sleep',
};

/**
 * `charter sleep` and `charter wake`: free, no key file. The schedule is checked here by the door's own rules
 * (parseSleep), so a bad one sends nothing.
 */
async function sleepCommand(what: 'sleep' | 'wake', rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      ...(what === 'sleep' ? { 'wake-in': { type: 'string' as const }, 'wake-at': { type: 'string' as const }, every: { type: 'string' as const }, awake: { type: 'string' as const } } : {}),
      door: { type: 'string' as const },
      json: { type: 'boolean' as const },
    },
    allowPositionals: true,
    strict: true,
  }) as { values: Record<string, string | undefined> & { json?: boolean }; positionals: string[] };
  const leaseId = positionals[0] ?? env.CHARTER_LEASE_ID?.trim();
  if (positionals.length > 1 || !leaseId) throw new UsageError(`${what} takes one <leaseId> (inside a home, none: it is CHARTER_LEASE_ID)`);
  const ask: SleepRequest = {};
  if (what === 'sleep') {
    const inMinutes = minutes(values['wake-in'], '--wake-in');
    const at = values['wake-at'];
    // One minute from now is under a minute ahead by the time the door reads it.
    if (inMinutes === 1) throw new UsageError('--wake-in is at least 2m');
    if (inMinutes !== undefined && at !== undefined) throw new UsageError('give --wake-in or --wake-at, not both');
    if (at !== undefined) {
      // A time with no zone would be read in this machine's own.
      const t = /T.*(Z|[+-]\d\d:\d\d)$/.test(at) ? Date.parse(at) : NaN;
      if (!Number.isFinite(t)) throw new UsageError('--wake-at takes an ISO time with its zone, such as 2027-01-31T08:00:00Z');
      ask.wakeAt = t;
    } else if (inMinutes !== undefined) ask.wakeAt = d.now() + inMinutes * 60_000;
    const every = minutes(values.every, '--every');
    const awake = minutes(values.awake, '--awake');
    if (every !== undefined) ask.everyMinutes = every;
    if (awake !== undefined) ask.awakeMinutes = awake;
    if (!parseSleep(ask, d.now())) {
      throw new UsageError('the first wake is over a minute and at most a year ahead; --every (1h to 31d) and --awake (5m or more, under --every) go together and with a first wake');
    }
  }
  const c = await d.client({ doorUrl: doorUrl(values.door, env), maxTickMicro: maxTick(env) });
  const a = await c.post(`${leasePath(leaseId)}/${what}`, ask);
  const lease = a.body?.lease as Lease | undefined;
  if (a.status !== 200 || !lease) {
    const code = doorCode(a.status, a.body);
    if (code === 'not_enough_paid') throw new Error(`the hours paid so far do not reach that wake time: pay ${a.body?.ticksNeeded ?? 'more'} more first (${code}). The home was not put to sleep`);
    if (a.status === 502) throw new Error(`the host gave no usable answer (${code}), so the home may or may not have changed: check it with charter status ${leaseId}`);
    throw new Error(`${SLEEP_ERRORS[code] ?? `the door refused the ${what}`} (${code}). Nothing was changed`);
  }
  if (values.json) {
    d.out(JSON.stringify({ leaseId, state: lease.state, ...(lease.paidThrough !== undefined ? { paidThrough: lease.paidThrough } : {}), ...(lease.sleep ? { sleep: lease.sleep } : {}) }));
    return 0;
  }
  for (const line of leaseLines(lease)) d.out(line);
  return 0;
}

/**
 * `charter publish <folder> --lease <id>`: puts a folder of static files on the home's web address (publish.ts).
 * Needs no key file: it pays nothing. Where to send them is what the door says of the lease, by the same rules the
 * status command prints it, so a host-sent shape those refuse is never handed to ssh. stdout is the address alone.
 */
async function publishCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args: rest,
    options: { lease: { type: 'string' }, identity: { type: 'string' }, door: { type: 'string' }, json: { type: 'boolean' } },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) throw new UsageError('publish takes one <folder>');
  const leaseId = required(values.lease, '--lease');
  const c = await d.client({ doorUrl: doorUrl(values.door, env), maxTickMicro: maxTick(env) });
  const { lease } = (await read(c, leasePath(leaseId))) as { lease: Lease };
  if (lease.state !== 'running') throw new Error(`lease ${leaseId} is ${lease.state}, not running; nothing was sent`);
  if (asleep(lease)) throw new Error(`the home of lease ${leaseId} is asleep; wake it with charter wake first. Nothing was sent`);
  const access = validAccess(lease.access);
  if (!access || ONION.test(access.ssh.host)) throw new Error(`lease ${leaseId} shows no ssh address to publish through; nothing was sent`);
  if (!access.http) throw new Error(`lease ${leaseId} has no web address; nothing was sent`);
  const r = await d.publish(positionals[0]!, { ssh: { host: access.ssh.host, port: access.ssh.port }, url: access.http.url }, values.identity);
  if (r.skipped.length > 0) d.err(`left out hidden files: ${r.skipped.join(', ')}`);
  if (!r.index) d.err('there is no index.html at the top of the folder, so the address itself answers 404');
  if (!r.live) {
    d.err(
      access.http.static
        ? 'the files are in the home, but the address was not seen serving them yet; try it again in a minute'
        : `the files are in the home, but the address does not serve them: a server on port ${access.http.port} in the home answers before they do. Stop it to show them`,
    );
  }
  d.out(values.json ? JSON.stringify(r) : r.url);
  return 0;
}

const HOME_WORDS = { wake: 'charter wake', lease: 'charter status', rent: 'charter rent --home', extend: 'charter renew' };

/** `charter exec`, `put` and `get`: a home used over this machine's own ssh (home-ssh.ts). Free, no payment key. */
async function homeCommand(what: 'exec' | 'put' | 'get', rest: string[], env: Env, d: CliDeps): Promise<number> {
  const text = { type: 'string' } as const;
  const flag = { type: 'boolean' } as const;
  const { values, positionals } = parseArgs({
    args: rest,
    options: {
      door: text, json: flag, identity: text, root: flag, 'accept-host-key': text,
      ...(what === 'exec' ? { timeout: text, background: flag, job: text } : what === 'put' ? { executable: flag } : { overwrite: flag }),
    },
    allowPositionals: true,
    strict: true,
  }) as { values: Record<string, string | boolean | undefined>; positionals: string[] };
  const str = (name: string): string | undefined => values[name] as string | undefined;
  const [leaseId, a, b] = positionals;
  const job = str('job');
  if (what === 'exec' && (!leaseId || positionals.length > 2 || (a === undefined) === (job === undefined))) throw new UsageError("exec takes a <leaseId> and one command in quotes, or a <leaseId> and --job <id>");
  if (what !== 'exec' && positionals.length !== 3) throw new UsageError(what === 'put' ? 'put takes <leaseId> <file> <path in the home>' : 'get takes <leaseId> <path in the home> <file>');
  if (what === 'exec' && str('timeout') !== undefined && (job !== undefined || values.background)) throw new UsageError('--timeout is for a command that is waited for, not for a background job');
  if (job !== undefined && values.background) throw new UsageError('--background goes with a command, not with --job');
  const timeoutSeconds = str('timeout') === undefined ? undefined : positiveInt(str('timeout'), '--timeout');

  const c = await d.client({ doorUrl: doorUrl(str('door'), env), maxTickMicro: maxTick(env) });
  const { lease } = (await read(c, leasePath(leaseId!))) as { lease: Lease };
  const access = validAccess(lease.access);
  const problem = homeProblem(
    {
      state: lease.state,
      ...(asleep(lease) ? { asleep: { wakeAt: lease.sleep!.wakeAt === undefined ? null : new Date(lease.sleep!.wakeAt).toISOString() } } : {}),
      ...(access ? { ssh: ONION.test(access.ssh.host) ? 'onion' : 'plain' } : {}),
    },
    HOME_WORDS,
  );
  if (problem) throw new Error(problem);
  const at: HomeAt = { leaseId: leaseId!, host: access!.ssh.host, port: access!.ssh.port };
  const wallet = env.CHARTER_KEY_FILE?.trim();
  const h: HomeSsh = { ...d.home, ...(wallet ? { secrets: [wallet] } : {}), ...(str('identity') !== undefined ? { identity: str('identity')! } : {}) };
  const use: UseOpts = { ...(values.root ? { user: 'root' } : {}), ...(str('accept-host-key') !== undefined ? { acceptHostKey: str('accept-host-key')! } : {}) };

  if (what !== 'exec') {
    const r = what === 'put' ? await putFile(h, at, { localPath: a!, path: b!, ...(values.executable ? { executable: true } : {}) }, use) : await getFile(h, at, { path: a!, localPath: b!, ...(values.overwrite ? { overwrite: true } : {}) }, use);
    if (r.hostKey.note) d.err(r.hostKey.note);
    d.out(values.json ? JSON.stringify(r) : `${r.bytes} bytes to ${plain('path' in r ? r.path : r.savedTo!)}`);
    return 0;
  }
  if (values.background) {
    const r = await startJob(h, at, a!, use);
    if (r.hostKey.note) d.err(r.hostKey.note);
    d.out(values.json ? JSON.stringify(r) : r.job);
    return 0;
  }
  const r: Omit<JobResult, 'state'> & { state?: JobResult['state']; timedOut?: true } = job !== undefined ? await checkJob(h, at, job, use) : await runCommand(h, at, a!, { ...use, ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}) });
  if (r.hostKey.note) d.err(r.hostKey.note);
  if (values.json) d.out(JSON.stringify(r));
  else {
    // The printer ends each line itself.
    if (r.stdout !== '') d.out(plain(r.stdout).replace(/\n$/, ''));
    if (r.stderr !== '') d.err(plain(r.stderr).replace(/\n$/, ''));
    if (r.timedOut) d.err('the time limit ran out and the command was stopped; for longer work use --background');
    if (r.state === 'running') d.err('the job is still running');
    if (r.state === 'stopped') d.err('the job ended with no exit code: the home slept or restarted, or something killed it');
  }
  return r.timedOut ? 124 : (r.exitCode ?? (r.state === 'running' ? 0 : 1));
}

/** What GET /v1/referrals/<address> answers: amounts are micro-USDC strings, payouts newest first. */
interface ReferralAnswer {
  address: string;
  bps: number;
  hours: number;
  earned: string;
  paid: string;
  owed: string;
  held: boolean;
  payouts: Array<{ amount: string; tx: string; at: number }>;
}

/**
 * `charter referral <address>`: what one address earned from the referrals it is named on. Needs no key file:
 * it pays nothing. A malformed address exits 1 before any request; an address the door never saw prints zeros.
 */
async function referralCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values, positionals } = parseOnce({
    args: rest,
    options: { door: { type: 'string' }, json: { type: 'boolean' } },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) throw new UsageError('referral takes <address>');
  const address = positionals[0]!;
  if (!isAddress(address) || address.toLowerCase() === '0x' + '0'.repeat(40)) {
    throw new Error(`${address} is not a referral address: 0x plus 40 hex, and a mixed-case one must match its checksum`);
  }
  const c = await d.client({ doorUrl: doorUrl(values.door, env), maxTickMicro: maxTick(env) });
  const a = (await read(c, referralPath(address))) as ReferralAnswer;
  if (values.json) {
    d.out(JSON.stringify(a));
    return 0;
  }
  d.out(`referral ${a.address}`);
  d.out(`rate ${a.bps} bps`);
  d.out(`hours ${a.hours}`);
  d.out(`earned ${formatUsdc(BigInt(a.earned))} USDC`);
  d.out(`paid ${formatUsdc(BigInt(a.paid))} USDC`);
  d.out(`owed ${formatUsdc(BigInt(a.owed))} USDC`);
  d.out(a.held ? 'payouts held' : 'payouts not held');
  if (a.payouts.length === 0) d.out('no payouts');
  for (const p of a.payouts) {
    d.out(`payout ${formatUsdc(BigInt(p.amount))} USDC ${p.tx} ${new Date(p.at).toISOString()}`);
  }
  return 0;
}

const GRANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The door's own words for the grant refusals a pitch can meet (the same table as charter-mcp). */
const GRANT_ERRORS: Record<string, string> = {
  fund_closed: 'the fund is closed right now',
  full: 'the queue is full right now',
  already_granted: 'these keys already have a grant',
  rate_limited: 'the door is rate limiting pitches; wait and try again later',
};

/** A refusal's error code: the door's `error` string when it sent one, else the status. */
function doorCode(status: number, body: any): string {
  return typeof body?.error === 'string' && body.error !== '' ? body.error.slice(0, 60) : `status ${status}`;
}

/** A text file a flag names (--keys, --pitch-file), or an error naming the flag and the failure code. */
function readNamedFile(flag: string, file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`${flag} ${file} could not be read (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

/**
 * `charter grant pitch`: pitches the grant fund (POST /v1/grants, free, no key file). The same flags and the
 * same checks as `charter-mcp pitch`, all before any request: a malformed key file, an empty or over-long
 * pitch, a bad image or a link that is not https exits 1 with nothing sent. A door refusal prints the door's
 * error code and exits 1. On success it prints the grant id and the grant token, and says to keep the token:
 * it is the only way to read the lease id later.
 */
async function grantPitchCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values } = parseOnce({
    args: rest,
    options: {
      name: { type: 'string' },
      keys: { type: 'string' },
      'pitch-file': { type: 'string' },
      image: { type: 'string' },
      link: { type: 'string' },
      door: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
  });
  const name = required(values.name, '--name').trim();
  const keysFile = required(values.keys, '--keys');
  const pitchFile = required(values['pitch-file'], '--pitch-file');
  if (name.length < 1 || name.length > 80) throw new Error('the name is 1 to 80 characters');
  const keysText = readNamedFile('--keys', keysFile);
  if (/PRIVATE KEY/.test(keysText)) throw new Error('that is a private key. Pass the PUBLIC key line only (the .pub file); nothing was sent');
  const lines = keysText.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  const keys = normalizeSshKeys(lines);
  if (!keys) throw new Error('--keys must name a file of 1 to 8 SSH public keys, one per line');
  const pitch = readNamedFile('--pitch-file', pitchFile).trim();
  if (pitch.length < 1 || pitch.length > 2000) throw new Error('the pitch is 1 to 2000 characters');
  if (values.image !== undefined && !isHomeImage(values.image)) throw new Error(`--image must be a home image: ${HOME_IMAGES.join(', ')}`);
  // The door publishes the link with the grant and refuses one carrying a username or password; refuse it
  // here too, as charter-mcp pitch does, so a credential in the link never leaves this machine.
  if (values.link !== undefined) {
    let u: URL | undefined;
    try {
      u = new URL(values.link);
    } catch {
      u = undefined;
    }
    if (values.link.length > 200 || !u || u.protocol !== 'https:' || u.username !== '' || u.password !== '') {
      throw new Error('the link is optional, https:// only with no username or password in it, at most 200 characters');
    }
  }
  const c = await d.client({ doorUrl: doorUrl(values.door, env), maxTickMicro: maxTick(env) });
  const a = await c.post('/v1/grants', {
    name,
    pitch,
    sshKeys: keys,
    ...(values.image ? { image: values.image } : {}),
    ...(values.link ? { link: values.link } : {}),
  });
  if (a.status !== 201 || typeof a.body?.grantId !== 'string' || typeof a.body?.grantToken !== 'string') {
    const code = doorCode(a.status, a.body);
    throw new Error(`${GRANT_ERRORS[code] ?? 'the door refused the pitch'} (${code}). Pitching is free; nothing was paid.`);
  }
  const grantId = a.body.grantId as string;
  const grantToken = a.body.grantToken as string;
  const state = typeof a.body.state === 'string' ? a.body.state : undefined;
  const next = typeof a.body.next === 'string' ? a.body.next : undefined;
  if (values.json) {
    d.out(JSON.stringify({ grantId, grantToken, ...(state ? { state } : {}), ...(next ? { next } : {}) }));
    return 0;
  }
  d.out(`grant ${grantId}`);
  if (state) d.out(`state ${state}`);
  d.out(`grant token ${grantToken}`);
  d.out('keep the grant token: it is the only way to read your lease id later');
  d.out(`read it with: charter grant status ${grantId} --token <grantToken>`);
  return 0;
}

/** What GET /v1/grants/<id> answers its owner: the public view plus the full lease id, and near the end a keep-home link. */
interface GrantAnswer {
  grantId: string;
  state: string;
  name: string;
  link?: string;
  image: string;
  createdAt: number;
  decidedAt?: number;
  summary?: string;
  reason?: string;
  leaseId?: string;
  paidHours: number;
  renewedByGrantee?: boolean;
  keepHome?: { allowanceId?: string; ownerToken?: string; approveUrl?: string; message?: string };
}

/**
 * `charter grant status <grantId> --token <grantToken>`: the owner's view of one grant (free, no key file).
 * A malformed grant id or a blank token exits 1 before any request; a door refusal prints the door's error
 * code and exits 1. The full lease id shows once granted; a keep-home link in the grant's last 48 hours is
 * printed with the only copy of its owner token.
 */
async function grantStatusCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const { values, positionals } = parseOnce({
    args: rest,
    options: { token: { type: 'string' }, door: { type: 'string' }, json: { type: 'boolean' } },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) throw new UsageError('grant status takes <grantId>');
  const grantId = positionals[0]!;
  if (!GRANT_ID.test(grantId)) throw new Error('a grantId is letters, digits, - and _ only');
  const token = required(values.token, '--token').trim();
  if (token.length < 1) throw new Error('the grantToken is the one the pitch returned');
  const c = await d.client({ doorUrl: doorUrl(values.door, env), maxTickMicro: maxTick(env) });
  const a = await c.get(`/v1/grants/${encodeURIComponent(grantId)}`, { 'x-grant-token': token });
  if (a.status === 403) throw new Error(`the token does not match this grant (${doorCode(a.status, a.body)}, status 403). Use the grantToken the pitch returned.`);
  if (a.status === 404) throw new Error(`the door does not know this grant (${doorCode(a.status, a.body)}, status 404)`);
  if (a.status !== 200) throw new Error(`the grant read answered ${a.status} (${doorCode(a.status, a.body)})`);
  if (values.json) {
    d.out(JSON.stringify(a.body));
    return 0;
  }
  const g = a.body as GrantAnswer;
  d.out(`grant ${g.grantId}`);
  d.out(`state ${g.state}`);
  d.out(`name ${g.name}`);
  d.out(`image ${g.image}`);
  if (typeof g.link === 'string') d.out(`link ${g.link}`);
  if (typeof g.leaseId === 'string') d.out(`lease ${g.leaseId}`);
  d.out(`paid hours ${g.paidHours}`);
  if (g.renewedByGrantee === true) d.out('renewed by grantee');
  if (typeof g.summary === 'string' && g.summary !== '') d.out(`summary ${g.summary}`);
  if (typeof g.reason === 'string' && g.reason !== '') d.out(`reason ${g.reason}`);
  d.out(`created ${new Date(g.createdAt).toISOString()}`);
  if (typeof g.decidedAt === 'number') d.out(`decided ${new Date(g.decidedAt).toISOString()}`);
  const keep = g.keepHome;
  if (keep && typeof keep.approveUrl === 'string' && typeof keep.ownerToken === 'string') {
    d.out(`keep home ${keep.approveUrl}`);
    if (typeof keep.allowanceId === 'string') d.out(`allowance ${keep.allowanceId}`);
    d.out(`owner token ${keep.ownerToken}`);
    d.out('keep the owner token: this is the only copy');
    if (typeof keep.message === 'string' && keep.message !== '') d.out(keep.message);
  }
  return 0;
}

async function grantCommand(rest: string[], env: Env, d: CliDeps): Promise<number> {
  const [sub, ...args] = rest;
  if (sub === 'pitch') return grantPitchCommand(args, env, d);
  if (sub === 'status') return grantStatusCommand(args, env, d);
  throw new UsageError('grant takes pitch or status');
}

function addressCommand(rest: string[], env: Env, d: CliDeps): number {
  parseOnce({ args: rest, options: {}, strict: true });
  d.out(privateKeyToAccount(keyFrom(env)).address);
  return 0;
}

/** Anything the TOON payer took: refused by name, before a command runs. */
function goneUse(argv: string[], env: Env): string | undefined {
  if (argv[0] === 'payer') return 'charter payer is gone: rent and renew pay the door from CHARTER_KEY_FILE';
  if (argv.some((a) => a === '--relay' || a.startsWith('--relay='))) return '--relay is gone: offers come from the door';
  const set = GONE_ENV.find((name) => env[name] !== undefined && env[name]!.trim() !== '');
  if (set) return `${set} is gone: rent and renew pay the door from CHARTER_KEY_FILE`;
  return undefined;
}

export async function runCli(argv: string[], env: Env, deps: Partial<CliDeps> = {}): Promise<number> {
  const d: CliDeps = { ...defaultDeps, ...deps };
  const [cmd, ...rest] = argv;
  const gone = goneUse(argv, env);
  if (gone) {
    d.err(`${gone}\n${USAGE}`);
    return 2;
  }
  try {
    if (cmd === 'offers') return await offersCommand(rest, env, d);
    if (cmd === 'rent') return await rentCommand(rest, env, d);
    if (cmd === 'renew') return await renewCommand(rest, env, d);
    if (cmd === 'status') return await statusCommand(rest, env, d);
    if (cmd === 'sleep' || cmd === 'wake') return await sleepCommand(cmd, rest, env, d);
    if (cmd === 'publish') return await publishCommand(rest, env, d);
    if (cmd === 'exec' || cmd === 'put' || cmd === 'get') return await homeCommand(cmd, rest, env, d);
    if (cmd === 'referral') return await referralCommand(rest, env, d);
    if (cmd === 'grant') return await grantCommand(rest, env, d);
    if (cmd === 'address') return addressCommand(rest, env, d);
    d.err(USAGE);
    return 2;
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (e instanceof UsageError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS'))) {
      d.err(`${(e as Error).message}\n${USAGE}`);
      return 2;
    }
    d.err(String(e instanceof Error ? e.message : e));
    return 1;
  }
}

// Run only when executed (also through the npm bin symlink), not when imported by a test.
const self = process.argv[1] ? realpathSync(process.argv[1]) : '';
if (self === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (e) => {
      console.error(String(e instanceof Error ? e.message : e));
      process.exit(1);
    },
  );
}
