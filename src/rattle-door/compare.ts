// Sends the same requests to two servers and says where their answers differ. Over raw sockets, since `fetch` and `node:http` would tidy a path first, and hide
// what a server sends beside the answer.
import { readdirSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

export interface Asked {
  method: string;
  target: string;
  headers?: [string, string][];
  body?: string;
}

export interface Answered {
  status: number;
  /** Sorted, with names in lower case, and without those of the connection and the clock. */
  headers: [string, string][];
  /** All that came after the head. Latin-1, so that each byte is one character. */
  body: string;
}

export interface Difference {
  asked: Asked;
  a: Answered;
  b: Answered;
}

/** Those say nothing of the page, and two servers may differ in them. */
const PASSED_OVER = new Set(['date', 'connection', 'keep-alive']);
const AT_ONCE = 16;
const LIMIT_MS = 20_000;

/** The bytes of a request that asks the server to close. */
export function written({ method, target, headers = [], body }: Asked, closes = true): Buffer {
  const lines = [`${method} ${target} HTTP/1.1`, 'Host: a.example', ...headers.map(([name, value]) => `${name}: ${value}`)];
  if (body !== undefined) lines.push(`Content-Length: ${Buffer.byteLength(body, 'latin1')}`);
  if (closes) lines.push('Connection: close');
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n${body ?? ''}`, 'latin1');
}

/** All that a server at `address`, `<host>:<port>`, sends for these bytes until it closes. */
export function sent(address: string, bytes: Uint8Array): Promise<Buffer> {
  const at = address.lastIndexOf(':');
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    const socket = connect(Number(address.slice(at + 1)), address.slice(0, at), () => socket.write(bytes));
    socket.setTimeout(LIMIT_MS, () => socket.destroy(new Error(`${address} did not close within ${LIMIT_MS} ms`)));
    socket.on('data', (part: Buffer) => parts.push(part));
    socket.on('error', reject);
    socket.on('close', () => resolve(Buffer.concat(parts)));
  });
}

/** Reads one answer. */
export function read(bytes: Buffer): Answered {
  const text = bytes.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  if (end < 0) throw new Error(`no whole head came: ${JSON.stringify(text.slice(0, 200))}`);
  const [first, ...lines] = text.slice(0, end).split('\r\n');
  const headers = lines.map((line): [string, string] => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]);
  return {
    status: Number(first!.split(' ')[1]),
    headers: headers.filter(([name]) => !PASSED_OVER.has(name)).sort(([a, x], [b, y]) => (`${a} ${x}` < `${b} ${y}` ? -1 : 1)),
    body: text.slice(end + 4),
  };
}

export const ask = async (address: string, asked: Asked): Promise<Answered> => read(await sent(address, written(asked)));

/** Asks both servers each request, and gives those that they answer in different ways. `a` and `b` are `<host>:<port>`. */
export async function compare(a: string, b: string, requests: Asked[]): Promise<Difference[]> {
  const found: Difference[] = [];
  const waiting = requests.values();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (const asked of waiting) {
      const [one, other] = await Promise.all([ask(a, asked), ask(b, asked)]);
      if (JSON.stringify(one) !== JSON.stringify(other)) found.push({ asked, a: one, b: other });
    }
  }));
  return found;
}

/** The names of the files of a built website. */
export const filesOf = (dir: string): string[] => (readdirSync(dir, { recursive: true }) as string[]).filter((name) => statSync(join(dir, name)).isFile()).sort();

/** The targets that lead to these files, and to those that come by another name. */
export const everyFile = (files: string[]): string[] => [
  ...files.flatMap((file) => [`/${file}`, ...(file.endsWith('.html') ? [`/${file.slice(0, -5)}`] : [])]),
  '/', '/?a=b', '/v1/rattle-checks', '/v1/rattle-checks?a', ...['x402list.txt', 'sealkeeper-claim.txt', 'agent-registration.json'].map((name) => `/.well-known/${name}`),
];

/** What a path may have that one server reads in another way than the next. */
const odd = ['..', '%2e%2e', '%2E.', '.', '%2e', '...', '%2f', '%5c', '..%5c', '..\\', '%00', '%', '%2', '%zz', '%ff', '%c3%a9', '%ed%a0%80', '%c0%af', '%25', '%252e%252e', '', '/', '.git', '%2egit', '.env', '~', ';a', ':', '%20', '%0a', '%0d%0aX:%20y', '+', '*'];
/** Paths that nobody links to. Some of them do lead to a page. */
export const HOSTILE_PATHS = [
  ...odd.flatMap((one) => [`/${one}`, `/${one}/`, `/${one}/index.html`, `/fonts/${one}`, `/fonts/${one}/LICENSE`, `/index.html${one}`, `/index.html/${one}`, `/agents${one}`, `/x/${one}/${one}/agents`, `/${one}rattle-checks.json`]),
  ...['/index.html/', '/agents/', '/agents.html/', '/robots.txt/', '/robots.txt/x', '/INDEX.HTML', '/Agents', '/AGENTS.html', '/Fonts', '/fonts/license', '/etc/passwd', '/../../../../etc/passwd', '/..%2f..%2f..%2fetc%2fpasswd', '/package.json', '/../package.json'],
  ...['/.well-known/X402LIST.TXT', '/.WELL-KNOWN/x402list.txt/', '/.well-known//x402list.txt', '/./.well-known/x402list.txt', '/.well-known%2fx402list.txt', '/%2ewell-known/x402list.txt', '/.well-known/x402list.txt//', '/V1/Rattle-Checks', '/v1/rattle-checks/', '/v1/rattle-checks//', '/v1//rattle-checks', '/v1/rattle%2dchecks', '//v1/rattle-checks', '/v1/../agents', '/v1/%ff'],
  `/${'a'.repeat(8000)}`, `/${'a/'.repeat(4000)}`, `/${'../'.repeat(2600)}agents`, `/${'./'.repeat(4000)}agents`, `/${'%61'.repeat(2600)}`, `/${'/'.repeat(8000)}agents`,
];
