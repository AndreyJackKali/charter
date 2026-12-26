// Asks two servers for every page and for the hostile paths of src/rattle-door/pages.test.ts, by GET and HEAD, and says where they differ: charter-pages and the door, before Caddy sends
// visitors to the one in the place of the other. It only reads. The door writes each request to its log.
//
//   npx tsx scripts/compare-pages.ts [--other-file-times] <host:port> <host:port> [the folder with the website, or web/dist]
//
// It exits with 1 at a difference, and with 2 if it can't ask. ETag and Last-Modified have the time of a file in them. Two images built apart have the same files with other times: then
// --other-file-times has those two headers count as the same if both servers send them. How to run it on the server: docs/ops.md, "The pages in Rattle".
import { compare, everyFile, filesOf, HOSTILE_PATHS, type Answered, type Asked, type Difference } from '../src/rattle-door/compare.js';

const args = process.argv.slice(2);
const otherTimes = args[0] === '--other-file-times';
const [a, b, dir = 'web/dist'] = otherTimes ? args.slice(1) : args;
if (!a || !b || ![a, b].every((it) => /^[^/\s]+:\d+$/.test(it))) {
  console.error('usage: compare-pages.ts [--other-file-times] <host:port> <host:port> [folder]');
  process.exit(2);
}

const TIMED = new Set(['etag', 'last-modified']);
const withoutTimes = (it: Answered): string => JSON.stringify({ ...it, headers: it.headers.map(([name, value]) => [name, TIMED.has(name) ? '' : value]) });
const isOnlyTimes = (it: Difference): boolean => withoutTimes(it.a) === withoutTimes(it.b);

const paths = [...everyFile(filesOf(dir)), ...HOSTILE_PATHS.flatMap((path) => [path, `${path}?a=../b%00&c="`])];
const requests = [...new Set(paths)].flatMap((target): Asked[] => [{ method: 'GET', target }, { method: 'HEAD', target }]);
try {
  const all = await compare(a, b, requests);
  const times = all.filter(isOnlyTimes);
  const others = all.filter((it) => !isOnlyTimes(it));
  const short = (it: Answered): string => `${it.status} ${JSON.stringify(it.headers)} ${it.body.length} bytes`;
  for (const { asked, a: one, b: other } of others.slice(0, 20)) console.log(`${asked.method} ${asked.target.slice(0, 200)}\n  ${a}: ${short(one)}\n  ${b}: ${short(other)}`);
  console.log(`${requests.length} requests: ${others.length} answers differ${others.length > 20 ? ', of which 20 are above' : ''}, and ${times.length} only in ETag or Last-Modified`);
  process.exitCode = others.length > 0 || (times.length > 0 && !otherTimes) ? 1 : 0;
} catch (error) {
  console.error(`compare-pages: ${(error as Error).message}`);
  process.exitCode = 2;
}
