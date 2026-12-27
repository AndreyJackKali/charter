// For tests: a key program as a process of its own that is killed right before its nth write under the data folder. It starts to count when it is told to, by
// CHARTER_KILL_AT from the first line on, or by a message once it is up.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const data = process.env.CHARTER_DATA_DIR!;
let left = Number(process.env.CHARTER_KILL_AT ?? 0) || Infinity;
const files = new Map<number, string>();
const step = (what: unknown): void => {
  const file = typeof what === 'number' ? files.get(what) : String(what);
  if (file?.startsWith(data) && --left <= 0) {
    process.kill(process.pid, 'SIGKILL');
    // Not one step more: the signal may take a moment.
    for (;;);
  }
};
type Fn = (...a: unknown[]) => unknown;
const before = (on: object, name: string): void => {
  const all = on as Record<string, Fn>;
  const was = all[name]!;
  all[name] = (...a) => (step(a[0]), was.apply(on, a));
};
const open = fs.openSync as Fn;
(fs as unknown as Record<string, Fn>).openSync = (...a) => {
  const fd = open(...a) as number;
  files.set(fd, String(a[0]));
  return fd;
};
for (const name of ['writeFileSync', 'appendFileSync', 'renameSync', 'writeSync', 'fsyncSync', 'ftruncateSync', 'unlinkSync']) before(fs, name);
for (const name of ['writeFile', 'appendFile', 'rename', 'unlink']) before(fs.promises, name);
syncBuiltinESMExports();
process.on('message', (n: number) => {
  left = n;
  process.send!('counting');
});
process.on('disconnect', () => process.exit(1));

const { startKeys } = await import('./server.js');
const { KEY } = await import('./test-door.js');
await startKeys(process.env, KEY);
process.send!('up');
