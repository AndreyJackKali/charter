// One door for one data folder, and no key program beside a door that has the keys itself: the image starts the door under two locks on /data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dockerfile = readFileSync(new URL('./Dockerfile', import.meta.url), 'utf8');
const cmd = JSON.parse(dockerfile.split('\n').filter((line) => line.startsWith('CMD ')).at(-1).slice(4));
const lock = (name) => ['flock', '--verbose', '--no-fork', '--nonblock', '--conflict-exit-code', '75', `/data/${name}.lock`];

test('the image starts the door under both locks, its own first', () => {
  assert.deepEqual(cmd, [...lock('door'), ...lock('keys'), 'node', 'dist/door/main.js']);
});

const missing = process.platform !== 'linux' ? 'Linux' : spawnSync('flock', ['--version']).error ? 'flock' : undefined;

test('two programs', { skip: missing && `needs ${missing}` }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), 'charter-locks-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  // The commands as they are, with another folder, and a program that only waits in place of the door's.
  const here = (args) => args.map((a) => a.replace('/data/', `${data}/`));
  const door = here(cmd.slice(0, -1));
  const keys = here([...lock('keys'), 'node']);
  const waits = ['-e', 'console.log("up"); setInterval(() => {}, 1000)'];
  const held = async (args) => {
    const p = spawn(args[0], [...args.slice(1), ...waits], { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => p.kill('SIGKILL'));
    await new Promise((r) => p.stdout.once('data', r));
    return async () => {
      const gone = new Promise((r) => p.once('exit', r));
      p.kill('SIGKILL');
      await gone;
    };
  };
  const ends = (args) => spawnSync(args[0], [...args.slice(1), '-e', '0']).status;
  let stop = await held(keys);
  assert.equal(ends(keys), 75, 'a second key program');
  assert.equal(ends(door), 75, 'a TypeScript door beside it');
  await stop();
  stop = await held(door);
  assert.equal(ends(keys), 75, 'a key program beside a TypeScript door');
  assert.equal(ends(door), 75, 'a second door');
  await stop();
  assert.equal(ends(keys), 0);
  assert.equal(ends(door), 0);
});

test('compose leaves the image to start the door', () => {
  const compose = readFileSync(new URL('./docker-compose.yml', import.meta.url), 'utf8');
  // The charter-door service: its name, then every line indented under it.
  const door = compose.match(/^  charter-door:\n(?:(?: {4}.*)?\n)+/m)?.[0];
  assert.match(door, /container_name: charter-door/);
  assert.doesNotMatch(door, /^ {4}(command|entrypoint):/m);
});
