import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { seeded } from '../door/test-core.js';

/**
 * `charter-door pages` under load, for as many minutes as are given. soak.sh starts both, the program in half a CPU and 64 MiB. No test, and not run by `npm test`.
 *
 *     node --import tsx soak.ts <port> <folder of the website> <folder of the log> <folder of the program's cgroup> <minutes> [seed]
 *
 * `CLIENTS` clients ask without an end, each at a constant rate. Nine requests in ten are right, and status and body are compared with the file, byte for byte. The tenth is one that nobody
 * should send, on a connection of its own: a head that is no head, is too long or never ends, a folder with a long query that its answer escapes twice, a client that reads nothing, or leaves in the middle, a body, a method that is not there.
 * `KINDS` picks some of those. At most `MOST_SLOW` of those are slow at once, so that there is a place for the others.
 *
 * It ends with 1 if an answer was wrong, if a line of the log's two files at the end is not whole (those before are gone by then), if the program was killed or has threads or files left at the end, or by the rule for memory: the highest of the last third of the time is
 * at most 10% above the highest of the middle third. Memory is that of the container without its cache of files, which Linux takes back when it needs it.
 */
const [port, site, log, group, minutes] = [Number(process.argv[2]), process.argv[3]!, process.argv[4]!, process.argv[5]!, Number(process.argv[6])];
const seed = Number(process.argv[7] ?? Math.floor(Math.random() * 1e9));
const below = seeded(seed);
const pick = <T>(of: readonly T[]): T => of[below(of.length)]!;
const CLIENTS = 32;
/** Between two requests of one client. */
const EVERY_MS = 50;
const MOST_SLOW = 60;
/** A connection of the program ends after so many. */
const REQUESTS = 1000;
const LIMIT_MS = 20_000;

const KINDS = ['reader', 'head', 'noise', 'long', 'leaves', 'cut', 'body', 'method', 'fat', 'redirect'];
/** One in eight of the hostile is slow, in one of the two first ways. */
const kinds = process.env.KINDS === undefined ? KINDS : process.env.KINDS.split(',').filter((it) => KINDS.includes(it));
const [slowKinds, quickKinds] = [kinds.filter((it) => it === 'reader' || it === 'head'), kinds.filter((it) => it !== 'reader' && it !== 'head')];

const NOT_FOUND = Buffer.from('{"error":"not_found"}');
const files = (readdirSync(site, { recursive: true, withFileTypes: true })).filter((it) => it.isFile())
  .map((it) => relative(site, join(it.parentPath, it.name))).filter((it) => !it.split('/').some((name) => name.startsWith('.')) && !/^(rattle\.html|rattle-checks\.json)$/.test(it))
  .map((path) => ({ path, body: readFileSync(join(site, path)) }));

const did: Record<string, number> = {};
const count = (what: string): void => { did[what] = (did[what] ?? 0) + 1; };
const wrong: string[] = [];
const bad = (what: string): void => { count('wrong'); if (wrong.length < 20) wrong.push(`${new Date().toISOString()} ${what}`); };
const until = Date.now() + minutes * 60_000;
const goes = (): boolean => Date.now() < until;

class Client {
  got: Buffer[] = [];
  length = 0;
  isClosed = false;
  asked = 0;
  private wake: () => void = () => {};
  constructor(readonly socket: Socket) {
    socket.setNoDelay(true);
    socket.on('data', (part: Buffer) => { this.got.push(part); this.length += part.length; this.wake(); });
    socket.on('error', () => {});
    socket.on('close', () => { this.isClosed = true; this.wake(); });
  }
  static async open(): Promise<Client> {
    const socket = connect({ port, host: '127.0.0.1', localAddress: `127.0.${1 + below(200)}.${1 + below(250)}` });
    await once(socket, 'connect');
    return new Client(socket);
  }
  async more(): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      this.wake = () => { clearTimeout(timer); resolve(); };
    });
  }
  /** One answer, or undefined if the connection ended or was silent before it was whole. */
  async answer(isHead: boolean): Promise<{ status: number; head: string; body: Buffer } | undefined> {
    const end = Date.now() + LIMIT_MS;
    let need = Infinity;
    for (;;) {
      if (this.length > 0 && (need === Infinity || this.length >= need)) {
        const all = Buffer.concat(this.got);
        this.got = [all];
        const at = all.indexOf('\r\n\r\n');
        if (at >= 0) {
          const head = all.toString('latin1', 0, at);
          const status = Number(head.slice(9, 12));
          need = at + 4 + (isHead ? 0 : Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1] ?? 0));
          if (all.length >= need) {
            this.got = all.length > need ? [all.subarray(need)] : [];
            this.length = all.length - need;
            return { status, head: `${head}\r\n`, body: all.subarray(at + 4, need) };
          }
        }
      }
      if (this.isClosed || Date.now() > end) return undefined;
      await this.more();
    }
  }
}

interface Right { text: string; isHead: boolean; status: number; body: Buffer }
function right(): Right {
  const { path, body } = pick(files);
  const isHead = !below(10);
  const line = (target: string, more = ''): string => `${isHead ? 'HEAD' : 'GET'} ${target} HTTP/1.1\r\nHost: a.example\r\nUser-Agent: soak/${'x'.repeat(below(300))}\r\nX-Forwarded-For: 203.0.113.${below(256)}\r\nReferer: https://a.example/x\r\n${more}\r\n`;
  const none = Buffer.alloc(0);
  const whole = (it: Buffer): Buffer => (isHead ? none : it);
  const kind = below(10);
  if (kind === 0) return { text: line(`/nothing/${below(1e9)}?${below(1e9)}`), isHead, status: 404, body: whole(NOT_FOUND) };
  if (kind === 1 && body.length > 1) {
    const from = below(body.length - 1);
    const to = from + below(body.length - from);
    return { text: line(`/${path}`, `Range: bytes=${from}-${to}\r\n`), isHead, status: 206, body: whole(body.subarray(from, to + 1)) };
  }
  if (kind === 2) return { text: line(`/${path}`, 'If-None-Match: *\r\n'), isHead, status: 304, body: none };
  return { text: line(`/${path}${below(2) ? '' : `?q=${below(1e9)}`}`), isHead, status: 200, body: whole(body) };
}

let slowNow = 0;
/** Holds its connection until the program ends it, and that has to be with no more than the start of an answer. */
async function slow(isReader: boolean): Promise<void> {
  slowNow++;
  try {
    const largest = files.reduce((a, b) => (b.body.length > a.body.length ? b : a));
    const socket = connect({ port, host: '127.0.0.1', onread: { buffer: Buffer.alloc(1), callback: () => false } });
    socket.on('error', () => {});
    const begun = Date.now();
    socket.write(isReader ? `GET /${largest.path} HTTP/1.1\r\nHost: a.example\r\n\r\n` : 'GET / HTTP/1.1\r\nHost: a.example\r\nX: ');
    const each = setInterval(() => { if (!isReader && !socket.destroyed) socket.write('a'); }, 1000);
    // Who reads nothing sees no end. So it leaves when its time is over.
    await Promise.race([new Promise((resolve) => void socket.once('close', resolve)), sleep(isReader ? 33_000 : 13_000)]);
    clearInterval(each);
    if (!isReader && !socket.destroyed) bad(`a head that never ends was let be for ${Date.now() - begun} ms`);
    socket.destroy();
  } finally {
    slowNow--;
  }
}

async function hostile(): Promise<void> {
  if (slowKinds.length && slowNow < MOST_SLOW && !below(8)) {
    const isReader = pick(slowKinds) === 'reader';
    count(isReader ? 'reads nothing' : 'never ends its head');
    void slow(isReader).catch((error: unknown) => bad(String(error)));
    return;
  }
  if (!quickKinds.length) return;
  const kind = pick(quickKinds);
  count(kind);
  const client = await Client.open();
  const it = right();
  const refused = async (text: string, status: number): Promise<void> => {
    client.socket.write(text, 'latin1');
    const got = await client.answer(false);
    if (got === undefined ? client.length > 0 : got.status !== status) bad(`${kind}: ${got?.status} for ${JSON.stringify(text.slice(0, 200))}`);
  };
  if (kind === 'noise') await refused(`${Array.from({ length: 1 + below(500) }, () => String.fromCharCode(1 + below(255))).join('')}\r\n\r\n`, 400);
  else if (kind === 'long') await refused(`GET / HTTP/1.1\r\nHost: a.example\r\nX: ${'a'.repeat(17_000 + below(50_000))}\r\n\r\n`, 400);
  else if (kind === 'method') await refused(`BREW /${'b'.repeat(below(8000))} HTTP/1.1\r\nHost: a.example\r\n\r\n`, 404);
  else if (kind === 'fat') await refused(`GET /robots.txt HTTP/1.1\r\nHost: a.example\r\n${'a: b\r\n'.repeat(990)}\r\n`, 200);
  else if (kind === 'redirect') {
    const [by, escaped, shown] = pick([['"', '%22', '%22'], ['&', '&', '&amp;']]);
    const count = 1 + below(16_000);
    client.socket.write(`GET /fonts?${by!.repeat(count)} HTTP/1.1\r\nHost: a.example\r\n\r\n`);
    const got = await client.answer(false);
    if (got && (got.status !== 301 || !got.head.includes(`\r\nLocation: /fonts/?${escaped!.repeat(count)}\r\n`) || !got.body.toString('latin1').includes(`>Redirecting to /fonts/?${shown!.repeat(count)}</pre>`))) bad(`redirect: ${got.status} with ${got.body.length} bytes for ${count} of ${by}`);
  } else if (kind === 'body') await refused(`POST /v1/rent HTTP/1.1\r\nHost: a.example\r\nContent-Length: 100000\r\n\r\n${'x'.repeat(below(100_000))}`, 404);
  else if (kind === 'cut') {
    client.socket.write(it.text.slice(0, below(it.text.length)));
    await sleep(below(20));
  } else {
    client.socket.write(it.text.repeat(5));
    if (below(2)) await client.more();
  }
  if (below(2)) client.socket.resetAndDestroy(); else client.socket.destroy();
}

const took: number[] = [];
async function visitor(): Promise<void> {
  let kept: Client | undefined;
  await sleep(below(EVERY_MS));
  for (let due = Date.now(); goes(); due += EVERY_MS) {
    try {
      if (!below(10)) {
        count('hostile');
        await hostile();
      } else {
        count('right');
        const it = right();
        const begun = performance.now();
        // One who has no answer asks again, as Caddy asks the other door.
        for (let i = 0; ; i++) {
          if (!kept || kept.isClosed || kept.asked >= REQUESTS) {
            kept?.socket.destroy();
            kept = await Client.open();
          }
          kept.asked++;
          kept.socket.write(it.text);
          const got = await kept.answer(it.isHead);
          if (got) {
            if (got.status !== it.status || !got.body.equals(it.body)) bad(`${got.status} with ${got.body.length} bytes, and not ${it.status} with ${it.body.length}, for ${it.text.slice(0, 100)}`);
            break;
          }
          count('no answer');
          kept.socket.destroy();
          kept = undefined;
          if (i > 20) { bad('no answer 20 times'); break; }
          await sleep(20);
        }
        took.push(performance.now() - begun);
      }
    } catch (error) {
      bad(String(error));
    }
    const wait = due + EVERY_MS - Date.now();
    if (wait > 0) await sleep(wait);
    else if (wait < -30_000) { bad(`a client fell ${-wait} ms behind`); return; }
  }
  kept?.socket.destroy();
}

// ---- The program

const pid = readdirSync('/proc').find((it) => { try { return /^\d+$/.test(it) && readFileSync(`/proc/${it}/comm`, 'utf8') === 'charter-door\n'; } catch { return false; } })!;
function look(): { kB: number; own: number; threads: number; files: number } {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const of = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)![1]);
  const stat = readFileSync(join(group, 'memory.stat'), 'utf8');
  const file = Number(/^file (\d+)$/m.exec(stat)![1]);
  const all = Number(readFileSync(join(group, 'memory.current'), 'utf8'));
  return { kB: Math.round((all - file) / 1024), own: of('RssAnon'), threads: of('Threads'), files: readdirSync(`/proc/${pid}/fd`).length };
}

const before = look();
const began = Date.now();
console.log(JSON.stringify({ started: new Date().toISOString(), seed, minutes, files: files.length, before }));
const memory: { at: number; kB: number; own: number }[] = [];
async function watch(): Promise<void> {
  let next = 1;
  while (goes()) {
    const now = look();
    memory.push({ at: Date.now() - began, ...now });
    if (memory.length >= next * 60) {
      const last = memory.slice(-60);
      took.sort((a, b) => a - b);
      console.log(JSON.stringify({ minute: next, highest: Math.max(...last.map((it) => it.kB)), own: Math.max(...last.map((it) => it.own)), threads: now.threads, files: now.files, p50: took[took.length >> 1]?.toFixed(1), p99: took[Math.floor(took.length * 0.99)]?.toFixed(1), ...did }));
      took.length = 0;
      next++;
    }
    await sleep(1000);
  }
}
await Promise.all([watch(), ...Array.from({ length: CLIENTS }, visitor)]);
while (slowNow) await sleep(100);

const reasons: string[] = [...wrong];
let at = look();
for (let i = 0; i < 100 && (at.threads > before.threads || at.files > before.files); i++) { await sleep(100); at = look(); }
// One file is that of `before`, when nobody had written a line yet or somebody had: the log is not held open.
if (at.threads > before.threads || at.files > before.files) reasons.push(`${JSON.stringify(at)} are left, and there were ${JSON.stringify(before)}`);
const third = (n: number, of: 'kB' | 'own'): number => Math.max(0, ...memory.filter((it) => Math.min(2, Math.floor((3 * it.at) / (minutes * 60_000))) === n).map((it) => it[of]));
const thirds = { container: [0, 1, 2].map((n) => third(n, 'kB')), own: [0, 1, 2].map((n) => third(n, 'own')) };
for (const [name, [, middle, last]] of Object.entries(thirds)) if (last! > middle! * 1.1) reasons.push(`${name}: ${last} kB in the last third, and ${middle} in the middle one`);
const killed = Number(/^oom_kill (\d+)$/m.exec(readFileSync(join(group, 'memory.events'), 'utf8'))![1]);
if (killed) reasons.push(`killed ${killed} times`);
let lines = 0;
for (const name of readdirSync(log)) {
  for (const line of readFileSync(join(log, name), 'utf8').split('\n').slice(0, -1)) {
    lines++;
    try { JSON.parse(line); } catch { reasons.push(`a line of ${name} is not whole: ${line.slice(0, 200)}`); }
  }
}
console.log(JSON.stringify({ ended: new Date().toISOString(), passed: reasons.length === 0, reasons, wrong: did.wrong ?? 0, 'no answer': did['no answer'] ?? 0, ...did, thirds, peak: Math.round(Number(readFileSync(join(group, 'memory.peak'), 'utf8')) / 1024), after: at, logLines: lines, logFiles: readdirSync(log) }));
process.exit(reasons.length === 0 ? 0 : 1);
