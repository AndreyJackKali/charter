// The clients of memory.sh: `rounds` times so many at once, 35 seconds apart, while those before are still open. `stalled` ones ask for a file and read nothing.
// `slow` ones send a byte of a head every second. `busy` ones ask 990 times for the file, each time with another head, and stay. Each head is nearly as long as may be, in many small
// headers, and those of the busy ones have any length up to that. `redirect` ones do as the busy ones, but ask for a folder with a query of 16,000 characters that the answer escapes twice:
// for them the file is that folder, such as /fonts. Beside them it asks for a small page every quarter of a second, each time on a connection of its own and, like Caddy with two doors,
// again when it gets no answer. It ends with how long that took.
//
//     node memory-clients.mjs <port> <stalled|slow|busy|redirect> <file> <count> <rounds>
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const [port, kind, file, count, rounds] = [Number(process.argv[2]), process.argv[3], process.argv[4], Number(process.argv[5]), Number(process.argv[6])];
const APART_MS = 35_000;
/** With the first line and its end that is under 16,384 bytes, and under 1,000 headers. */
const MANY = 'a: b\r\n'.repeat(990) + `c: ${'d'.repeat(10_200)}\r\n`;

/** Whether one connection got the page. */
const once = () => new Promise((resolve) => {
  const socket = connect(port, '127.0.0.1');
  let text = '';
  socket.on('error', () => {});
  socket.setTimeout(5_000, () => socket.destroy());
  socket.on('data', (part) => { text += part.toString('latin1'); });
  socket.on('close', () => resolve(text.startsWith('HTTP/1.1 200 ')));
  socket.write('GET /robots.txt HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n');
});

/** A head of any length, in any number of headers. */
const some = () => {
  let [left, text] = [Math.floor(Math.random() * 16_000), ''];
  const longest = 2 ** Math.ceil(Math.random() * 13);
  for (let i = 0; i < 990 && left > 10; i++) {
    const line = `a: ${'b'.repeat(Math.min(left - 5, Math.floor(Math.random() * longest)))}\r\n`;
    text += line;
    left -= line.length;
  }
  return `GET ${file} HTTP/1.1\r\nHost: a\r\n${text}\r\n`;
};
const redirect = () => `GET ${file}?${(Math.random() < 0.5 ? '"' : '&').repeat(16_000)} HTTP/1.1\r\nHost: a\r\n\r\n`;
/** Asks again and again, and reads what comes. */
const busy = async (head) => {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.on('connect', () => { open++; });
  socket.on('close', () => { open--; });
  let wake = () => {};
  socket.on('data', () => { answered++; wake(); });
  all.push(socket);
  for (let i = 0; i < 990 && !socket.destroyed; i++) {
    while (socket.writableLength > 65_536 && !socket.destroyed) await sleep(20);
    socket.write(head());
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      wake = () => { clearTimeout(timer); resolve(); };
    });
  }
};

let isOver = false;
const took = [];
let refused = 0;
const probing = (async () => {
  while (!isOver) {
    const begun = performance.now();
    while (!isOver && !(await once())) { refused++; await sleep(20); }
    if (!isOver) took.push(Math.round(performance.now() - begun));
    await sleep(250);
  }
})();

const all = [];
let open = 0;
let answered = 0;
const slowly = setInterval(() => { if (kind === 'slow') for (const socket of all) if (!socket.destroyed) socket.write('a'); }, 1_000);
for (let round = 1; round <= rounds; round++) {
  for (let i = 0; i < count; i++) {
    if (kind === 'busy' || kind === 'redirect') { void busy(kind === 'busy' ? some : redirect); continue; }
    const socket = connect({ port, host: '127.0.0.1', onread: { buffer: Buffer.alloc(1), callback: () => { answered++; return false; } } });
    socket.on('error', () => {});
    socket.on('connect', () => { open++; });
    socket.on('close', () => { open--; });
    socket.write(kind === 'slow' ? `GET / HTTP/1.1\r\nHost: a\r\n${MANY}X: ` : `GET ${file} HTTP/1.1\r\nHost: a\r\n${MANY}\r\n`);
    all.push(socket);
  }
  await sleep(3_000);
  console.log(`round ${round}: ${open} of ${all.length} are open, ${answered} got a byte`);
  await sleep(round < rounds ? APART_MS - 3_000 : 3_000);
}
isOver = true;
clearInterval(slowly);
await probing;
took.sort((a, b) => a - b);
console.log(`a page beside them: ${took.length} times, median ${took[took.length >> 1]} ms, longest ${took.at(-1)} ms, ${refused} connections had no answer`);
process.exit(0);
