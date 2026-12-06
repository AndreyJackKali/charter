import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, mkdir, readdir, readFile, writeFile, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from '../exec.js';
import { dockerRunner, RunnerError, type HomeRunnerOpts } from './runner.js';
import { homeIdOf, homeJob, normalizeSshKeys } from '../jobs.js';
import { HomeStore } from './homes.js';

type Call = { args: string[]; env: Record<string, string> };

function fake(reply: (args: string[]) => { code: number; stdout?: string; stderr?: string } = () => ({ code: 0 })) {
  const calls: Call[] = [];
  const exec: Exec = async (args, env) => {
    calls.push({ args, env });
    const r = reply(args);
    return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { exec, calls };
}

async function outRoot() {
  return mkdtemp(join(tmpdir(), 'charter-runner-'));
}

const JOB = { image: 'charter-job-fetch', args: { URLS: 'https://example.com,https://example.org' } };

test('create refuses an image not on the allow list and never calls docker', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'] });
  await assert.rejects(
    r.create('l1', { image: 'evil:latest', args: {} }),
    (e: unknown) => e instanceof RunnerError && e.code === 'image_not_allowed',
  );
  assert.equal(calls.length, 0);
});

test('F-C3: create emits docker create (nothing runs yet) with the limits, the out mount, and the job args as env', async () => {
  const { exec, calls } = fake(() => ({ code: 0, stdout: 'abc123\n' }));
  const root = await outRoot();
  const r = dockerRunner({ exec, outRoot: root, allow: ['charter-job-fetch'] });
  await r.create('l1', JOB);
  assert.equal(calls.length, 1);
  const a = calls[0]!.args;
  assert.equal(a[0], 'create');
  assert.ok(!a.includes('run') && !a.includes('-d'));
  const has = (...seq: string[]) =>
    assert.ok(
      a.some((_, i) => seq.every((s, j) => a[i + j] === s)),
      `argv missing ${seq.join(' ')}: ${a.join(' ')}`,
    );
  has('--name', 'charter-l1');
  has('--cpus', '1');
  has('--memory', '1g');
  has('--pids-limit', '256');
  has('--read-only');
  has('--tmpfs', '/tmp');
  // F-C4: no capabilities, and nothing in the container can gain more.
  has('--cap-drop', 'ALL');
  has('--security-opt', 'no-new-privileges');
  has('-v', `${join(root, 'l1')}:/out`);
  has('-e', 'URLS=https://example.com,https://example.org');
  assert.equal(a[a.length - 1], 'charter-job-fetch');
  assert.ok(!a.includes('--add-host'));
  assert.ok(!a.some((x) => x.startsWith('CHARTER_PROXY')));
  assert.ok((await stat(join(root, 'l1'))).isDirectory());
});

test('F-C3: start emits docker start charter-<id>, and a failure rejects boot_failed', async () => {
  let code = 0;
  const { exec, calls } = fake(() => ({ code, stderr: 'oops' }));
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'] });
  await r.start('l1');
  assert.deepEqual(calls[0]!.args, ['start', 'charter-l1']);
  code = 1;
  await assert.rejects(r.start('l1'), (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed');
  await assert.rejects(r.start('../x'), (e: unknown) => e instanceof RunnerError && e.code === 'bad_input');
});

test('start with a proxy adds host-gateway and rewrites a loopback proxy host', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({
    exec,
    outRoot: await outRoot(),
    allow: ['charter-job-fetch'],
    proxy: 'socks5://127.0.0.1:9050',
  });
  await r.create('l1', JOB);
  const a = calls[0]!.args;
  const i = a.indexOf('--add-host');
  assert.equal(a[i + 1], 'host.docker.internal:host-gateway');
  assert.ok(a.includes('CHARTER_PROXY=socks5://host.docker.internal:9050'));
});

test('start with a non-loopback proxy passes it through unchanged', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({
    exec,
    outRoot: await outRoot(),
    allow: ['charter-job-fetch'],
    proxy: 'socks5://proxy.internal:1080',
  });
  await r.create('l1', JOB);
  assert.ok(calls[0]!.args.includes('CHARTER_PROXY=socks5://proxy.internal:1080'));
});

test('a host with a job DNS address hands it to a proxied job, so names resolve there and not at the host\'s resolvers', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({
    exec,
    outRoot: await outRoot(),
    allow: ['charter-job-fetch'],
    proxy: 'socks5://172.17.0.1:9150',
    jobDns: '172.17.0.1',
  });
  await r.create('l1', JOB);
  const a = calls[0]!.args;
  const i = a.indexOf('--dns');
  assert.ok(i > 0);
  assert.equal(a[i + 1], '172.17.0.1');
  assert.ok(i < a.indexOf(JOB.image), 'a docker flag, so before the image');
});

test('without a job DNS address a proxied job gets no --dns flag', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'], proxy: 'socks5://172.17.0.1:9150' });
  await r.create('l1', JOB);
  assert.ok(!calls[0]!.args.includes('--dns'));
});

test('the python job has no network, so a job DNS address is not handed to it', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({
    exec,
    outRoot: await outRoot(),
    allow: ['charter-job-python'],
    proxy: 'socks5://172.17.0.1:9150',
    jobDns: '172.17.0.1',
  });
  await r.create('l1', { image: 'charter-job-python', args: { SCRIPT: 'print(1)' } });
  assert.ok(!calls[0]!.args.includes('--dns'));
});

test('a docker failure rejects create', async () => {
  const { exec } = fake(() => ({ code: 125, stderr: 'no such image' }));
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'] });
  await assert.rejects(r.create('l1', JOB), (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed');
});

test('create rejects a lease id or arg name that could escape', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'] });
  await assert.rejects(r.create('../x', JOB), (e: unknown) => e instanceof RunnerError && e.code === 'bad_input');
  const r2 = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'], allowArgs: ['A=B'] });
  await assert.rejects(
    r2.create('l1', { image: 'charter-job-fetch', args: { 'A=B': 'x' } }),
    (e: unknown) => e instanceof RunnerError && e.code === 'bad_input',
  );
  assert.equal(calls.length, 0);
});

test('create refuses tenant args outside the allow list, before any docker call', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({
    exec,
    outRoot: await outRoot(),
    allow: ['charter-job-fetch'],
    proxy: 'socks5://proxy.internal:1080',
  });
  for (const k of ['CHARTER_PROXY', 'NODE_OPTIONS', 'LD_PRELOAD', 'PLAYWRIGHT_BROWSERS_PATH']) {
    await assert.rejects(
      r.create('l1', { image: 'charter-job-fetch', args: { URLS: 'https://example.com', [k]: 'x' } }),
      (e: unknown) => e instanceof RunnerError && e.code === 'arg_not_allowed',
      k,
    );
  }
  assert.equal(calls.length, 0);
  await r.create('l1', JOB);
  assert.equal(calls.length, 1);
});

test('allowArgs widens what a tenant may set', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'], allowArgs: ['URLS', 'MODE'] });
  await r.create('l1', { image: 'charter-job-fetch', args: { URLS: 'https://example.com', MODE: 'fast' } });
  assert.ok(calls[0]!.args.includes('MODE=fast'));
});

const PY = { image: 'charter-job-python', args: { SCRIPT: 'print(1)\nprint(2)' } };

test('the python job gets no network and no proxy, even on a host that has one', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({
    exec,
    outRoot: await outRoot(),
    allow: ['charter-job-fetch', 'charter-job-python'],
    proxy: 'socks5://127.0.0.1:9050',
  });
  await r.create('l1', PY);
  const a = calls[0]!.args;
  const i = a.indexOf('--network');
  assert.equal(a[i + 1], 'none');
  assert.ok(!a.includes('--add-host'));
  assert.ok(!a.some((x) => x.startsWith('CHARTER_PROXY')));
  assert.ok(a.includes('SCRIPT=print(1)\nprint(2)'));
  assert.equal(a[a.length - 1], 'charter-job-python');
});

test('the python job keeps the v1 limits and adds a capped /tmp, no swap and a per-file size cap', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-python'] });
  await r.create('l1', PY);
  const a = calls[0]!.args;
  const has = (...seq: string[]) =>
    assert.ok(a.some((_, i) => seq.every((s, j) => a[i + j] === s)), `argv missing ${seq.join(' ')}: ${a.join(' ')}`);
  has('--cpus', '1');
  has('--memory', '1g');
  has('--memory-swap', '1g');
  has('--pids-limit', '256');
  has('--read-only');
  has('--cap-drop', 'ALL');
  has('--security-opt', 'no-new-privileges');
  has('--tmpfs', '/tmp:size=64m');
  has('--ulimit', 'fsize=8388608');
  // The wrapper's own 600 s cap was built for 30 s intervals; the paid time ends the job now.
  has('-e', 'CHARTER_WALL_SECONDS=2592000');
});

test('the fetch job gets no wall cap variable', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'] });
  await r.create('l1', JOB);
  assert.ok(!calls[0]!.args.some((x) => x.startsWith('CHARTER_WALL_SECONDS')));
});

test('the fetch job keeps its v1 network: no --network flag, the proxy handed in', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch'], proxy: 'socks5://127.0.0.1:9050' });
  await r.create('l1', JOB);
  assert.ok(!calls[0]!.args.includes('--network'));
  assert.ok(calls[0]!.args.includes('CHARTER_PROXY=socks5://host.docker.internal:9050'));
});

test('the python job refuses URLS, a script past 8 KiB, and a NUL, before any docker call', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-python'] });
  const refused = (args: Record<string, string>, code: string) =>
    assert.rejects(
      r.create('l1', { image: 'charter-job-python', args }),
      (e: unknown) => e instanceof RunnerError && e.code === code,
    );
  await refused({ URLS: 'https://example.com' }, 'arg_not_allowed');
  await refused({ SCRIPT: 'x'.repeat(8 * 1024 + 1) }, 'bad_input');
  await refused({ SCRIPT: 'print(1)\0' }, 'bad_input');
  assert.equal(calls.length, 0);
  await r.create('l1', { image: 'charter-job-python', args: { SCRIPT: 'x'.repeat(8 * 1024) } });
  assert.equal(calls.length, 1);
});

test('a runtime, such as gVisor, applies to every job', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-job-fetch', 'charter-job-python'], runtime: 'runsc' });
  await r.create('l1', PY);
  await r.create('l2', JOB);
  for (const c of calls) assert.equal(c.args[c.args.indexOf('--runtime') + 1], 'runsc');
});

test('stop emits docker rm -f charter-<id>', async () => {
  const { exec, calls } = fake();
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: [] });
  await r.stop('l1');
  assert.deepEqual(calls[0]!.args, ['rm', '-f', 'charter-l1']);
});

test('exited resolves with the exit code from docker wait', async () => {
  const { exec, calls } = fake(() => ({ code: 0, stdout: '2\n' }));
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: [] });
  assert.equal(await r.exited('l1'), 2);
  assert.deepEqual(calls[0]!.args, ['wait', 'charter-l1']);
});

test('alive reads State.Running and is false when the container is gone', async () => {
  let reply = { code: 0, stdout: 'true\n' };
  const { exec, calls } = fake(() => reply);
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: [] });
  assert.equal(await r.alive('l1'), true);
  assert.deepEqual(calls[0]!.args, ['inspect', '-f', '{{.State.Running}}', 'charter-l1']);
  reply = { code: 0, stdout: 'false\n' };
  assert.equal(await r.alive('l1'), false);
  // Exactly what Docker 29.1.3 on toon2 prints for a removed container.
  reply = { code: 1, stdout: '', stderr: 'error: no such object: charter-l1\n' } as typeof reply;
  assert.equal(await r.alive('l1'), false);
});

test('alive is false on "No such container" and throws docker_unavailable when the daemon does not answer', async () => {
  let reply: { code: number; stdout?: string; stderr?: string } = { code: 1, stderr: 'Error response from daemon: No such container: charter-l1' };
  const { exec } = fake(() => reply);
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: [] });
  assert.equal(await r.alive('l1'), false);
  reply = { code: 1, stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' };
  await assert.rejects(r.alive('l1'), (e: unknown) => e instanceof RunnerError && e.code === 'docker_unavailable');
  // Exit 0 with anything but true or false is not an answer either.
  reply = { code: 0, stdout: '' };
  await assert.rejects(r.alive('l1'), (e: unknown) => e instanceof RunnerError && e.code === 'docker_unavailable');
});

test('ready is false when docker info does not answer within the timeout', async () => {
  const exec: Exec = (args) => (args[0] === 'info' ? new Promise(() => undefined) : Promise.resolve({ code: 0, stdout: '', stderr: '' }));
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: [], readyTimeoutMs: 20 });
  assert.equal(await r.ready(), false);
});

test('ready runs docker info and is true only on exit 0', async () => {
  let code = 0;
  const { exec, calls } = fake(() => ({ code }));
  const r = dockerRunner({ exec, outRoot: await outRoot(), allow: [] });
  assert.equal(await r.ready(), true);
  assert.deepEqual(calls[0]!.args, ['info']);
  code = 1;
  assert.equal(await r.ready(), false);
});

test('output reads result.json from the lease out dir', async () => {
  const { exec } = fake();
  const root = await outRoot();
  await mkdir(join(root, 'l1'), { recursive: true });
  await writeFile(join(root, 'l1', 'result.json'), '{"pages":[]}');
  const r = dockerRunner({ exec, outRoot: root, allow: [] });
  assert.equal((await r.output('l1')).toString(), '{"pages":[]}');
});

test('output refuses a symlinked result.json', async () => {
  const { exec } = fake();
  const root = await outRoot();
  await mkdir(join(root, 'l1'), { recursive: true });
  const secret = join(root, 'secret.txt');
  await writeFile(secret, 'host secret');
  await symlink(secret, join(root, 'l1', 'result.json'));
  const r = dockerRunner({ exec, outRoot: root, allow: [] });
  await assert.rejects(r.output('l1'), (e: unknown) => e instanceof RunnerError && e.code === 'bad_output');
});

test('output refuses an oversize result.json and accepts one at the cap', async () => {
  const { exec } = fake();
  const root = await outRoot();
  await mkdir(join(root, 'l1'), { recursive: true });
  const r = dockerRunner({ exec, outRoot: root, allow: [] });
  await writeFile(join(root, 'l1', 'result.json'), Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
  await assert.rejects(r.output('l1'), (e: unknown) => e instanceof RunnerError && e.code === 'bad_output');
  await writeFile(join(root, 'l1', 'result.json'), Buffer.alloc(8 * 1024 * 1024, 0x20));
  assert.equal((await r.output('l1')).length, 8 * 1024 * 1024);
});

test('output refuses a result.json that is a directory', async () => {
  const { exec } = fake();
  const root = await outRoot();
  await mkdir(join(root, 'l1', 'result.json'), { recursive: true });
  const r = dockerRunner({ exec, outRoot: root, allow: [] });
  await assert.rejects(r.output('l1'), (e: unknown) => e instanceof RunnerError && e.code === 'bad_output');
});

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGx1bWFueXJhbmRvbWJ5dGVzMTIzNDU2Nzg5MDEyMzQ1 edison@air';
const KEYS = normalizeSshKeys([KEY])!;
const HOME_ID = homeIdOf(KEYS);
const HOME = homeJob(KEYS);
const GIB = 1024 ** 3;

async function homeSetup(free = 10 * GIB, mkfsCode: () => number = () => 0, rmGate?: Promise<void>, allow: string[] = ['charter-home']) {
  const root = await mkdtemp(join(tmpdir(), 'charter-home-'));
  const homesDir = join(root, 'homes');
  const kills: Array<[number, string]> = [];
  const tools: string[] = [];
  // Volumes docker knows about, by name to device; inspect succeeds only after create.
  const volumes = new Map<string, string>();
  // The exit code of `docker run` (the seed of a root home's system folders).
  const runCode = { value: 0 };
  const { exec: fakeExec, calls } = fake((args) => {
    if (args[0] === 'run') return { code: runCode.value, stderr: runCode.value === 0 ? '' : 'seed: no space left on device' };
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const dev = volumes.get(args[args.length - 1]!);
      return dev === undefined ? { code: 1 } : { code: 0, stdout: `${dev}\n` };
    }
    if (args[0] === 'volume' && args[1] === 'create') {
      const dev = args.find((a) => a.startsWith('device='))!.slice('device='.length);
      volumes.set(args[args.length - 1]!, dev);
    }
    if (args[0] === 'volume' && args[1] === 'rm') volumes.delete(args[args.length - 1]!);
    return { code: 0 };
  });
  // Loop devices by image file, like the kernel's: attach takes the next free number.
  const loops = new Map<string, string>();
  const loopLog: string[] = [];
  let nextLoop = 0;
  const losetup: Exec = async (args) => {
    loopLog.push(`losetup ${args.join(' ')}`);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (args[0] === '-j') {
      const dev = loops.get(args[1]!);
      return ok(dev ? `${dev}: [2049]:12 (${args[1]})\n` : '');
    }
    if (args[0] === '--find') {
      const dev = `/dev/loop${nextLoop++}`;
      loops.set(args[2]!, dev);
      return ok(`${dev}\n`);
    }
    if (args[0] === '-d') for (const [f, d] of loops) if (d === args[1]) loops.delete(f);
    return ok();
  };
  // A held `volume rm` lets a test keep a removal mid-flight.
  const exec: Exec = async (args, env) => {
    if (rmGate && args[0] === 'volume' && args[1] === 'rm') await rmGate;
    return fakeExec(args, env);
  };
  const homes = new HomeStore();
  const pidFile = join(root, 'anon.pid');
  await writeFile(pidFile, '4242\n');
  const home: HomeRunnerOpts = {
    homesDir,
    network: 'charter-home',
    gateway: '172.19.0.1',
    socksPort: 9050,
    httpPort: 9080,
    homes,
    anon: { hsDir: join(root, 'hs.d'), homesDir, pidFile, kill: (pid, sig) => void kills.push([pid, sig]), readComm: async () => 'anon' },
    tools: {
      // Like the real truncate, it leaves the file behind, so a second ensureHome sees the disk.
      truncate: async (args) => {
        tools.push(`truncate ${args.join(' ')}`);
        await writeFile(args[args.length - 1]!, '');
        return { code: 0, stdout: '', stderr: '' };
      },
      mkfs: async (args) => {
        tools.push(`mkfs ${args.join(' ')}`);
        const code = mkfsCode();
        return { code, stdout: '', stderr: code === 0 ? '' : 'mkfs: bad superblock' };
      },
      losetup,
    },
    doorUrl: 'https://door.example',
    freeBytes: async () => free,
    now: () => 1_700_000_000_000,
  };
  const r = dockerRunner({ exec, outRoot: join(root, 'out'), allow, runtime: 'runsc', home });
  return { r, calls, tools, kills, homes, home, homesDir, root, volumes, loops, loopLog, runCode };
}

test('create for a home puts the box on its network with its disk, its port and its env, and nothing of a job\'s', async () => {
  const t = await homeSetup();
  const rec = await t.r.ensureHome(HOME_ID);
  assert.equal(rec.port, 22000);
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  const a = t.calls[0]!.args;
  const has = (...seq: string[]) =>
    assert.ok(a.some((_, i) => seq.every((s, j) => a[i + j] === s)), `argv missing ${seq.join(' ')}: ${a.join(' ')}`);
  has('--network', 'charter-home');
  has('--dns', '172.19.0.1');
  has('-p', '127.0.0.1:22000:2222');
  has('--mount', `type=volume,src=charter-home-${HOME_ID},dst=/home/tenant`);
  has('-v', `${join(t.homesDir, HOME_ID, 'charter')}:/charter:ro`);
  has('-v', `${join(t.homesDir, HOME_ID, 'charter', 'resolv.conf')}:/etc/resolv.conf:ro`);
  has('--pids-limit', '512');
  has('--restart', 'unless-stopped');
  has('--tmpfs', '/tmp:size=256m');
  has('--tmpfs', '/run');
  has('--runtime', 'runsc');
  has('--read-only');
  has('--cap-drop', 'ALL');
  has('-e', 'HTTP_PROXY=http://172.19.0.1:9080');
  has('-e', 'HTTPS_PROXY=http://172.19.0.1:9080');
  has('-e', 'ALL_PROXY=socks5h://172.19.0.1:9050');
  has('-e', 'NO_PROXY=127.0.0.1,localhost');
  has('-e', 'NODE_USE_ENV_PROXY=1');
  has('-e', 'CHARTER_LEASE_ID=l1');
  has('-e', `CHARTER_HOME_ID=${HOME_ID}`);
  has('-e', 'CHARTER_PAID_THROUGH_FILE=/charter/paid-through');
  has('-e', 'CHARTER_DOOR_URL=https://door.example');
  assert.ok(!a.some((x) => x.startsWith('CHARTER_OFFER_JSON=') || x.startsWith('CHARTER_CONNECTOR_URL=')), 'no TOON payer variables');
  has('-e', `SSH_KEYS=${KEYS.join('\n')}`);
  assert.equal(a[a.length - 1], 'charter-home');
  assert.ok(!a.some((x) => x.endsWith(':/out')));
  assert.ok(!a.includes('--add-host'));
  assert.ok(!a.some((x) => x.startsWith('CHARTER_PROXY')));
  assert.equal(a.filter((x) => x === '--pids-limit').length, 1);
  assert.equal(a.indexOf('--network'), a.indexOf('--dns') - 2);
});

const ROOT_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETUID', 'SETGID', 'KILL', 'SYS_CHROOT'];

test('on a root host a new home is recorded as layout 2 and its disk is formatted for root', async () => {
  const t = await homeSetup();
  t.home.root = true;
  const rec = await t.r.ensureHome(HOME_ID);
  assert.equal(rec.layout, 2);
  assert.equal(t.homes.get(HOME_ID)?.layout, 2);
  const disk = join(t.homesDir, HOME_ID, 'disk.img');
  assert.deepEqual(t.tools, [`truncate -s 2G ${disk}`, `mkfs -F -q -m 0 -E root_owner=0:0 ${disk}`]);
});

test('create for a root home seeds the image\'s system onto the disk once, then runs the box as root on five folders of it', async () => {
  const t = await homeSetup();
  t.home.root = true;
  await t.r.ensureHome(HOME_ID);
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  const vol = `charter-home-${HOME_ID}`;
  // First the seed: the image's own script run once as root, no network, the whole volume at /disk.
  // On docker's own runtime: it runs nothing of the tenant's, and gVisor makes the copy five times slower.
  assert.deepEqual(t.calls[0]!.args, [
    'run', '--rm', '--network', 'none', '--user', '0', '--read-only',
    '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER', '--cap-add', 'FSETID',
    '--security-opt', 'no-new-privileges', '--cpus', '1', '--memory', '1g', '--pids-limit', '256',
    '--mount', `type=volume,src=${vol},dst=/disk`,
    '--entrypoint', '/app/seed.sh', 'charter-home', 'charter-home',
  ]);
  assert.deepEqual(t.homes.get(HOME_ID)?.sys, ['charter-home']);

  const a = t.calls[1]!.args;
  assert.equal(a[0], 'create');
  const has = (...seq: string[]) =>
    assert.ok(a.some((_, i) => seq.every((s, j) => a[i + j] === s)), `argv missing ${seq.join(' ')}: ${a.join(' ')}`);
  has('--user', '0');
  has('--runtime', 'runsc');
  has('--read-only');
  has('--cap-drop', 'ALL');
  has('--security-opt', 'no-new-privileges');
  for (const cap of ROOT_CAPS) has('--cap-add', cap);
  assert.equal(a.filter((x) => x === '--cap-add').length, ROOT_CAPS.length);
  has('--mount', `type=volume,src=${vol},dst=/home/tenant,volume-subpath=home`);
  has('--mount', `type=volume,src=${vol},dst=/root,volume-subpath=root`);
  has('--mount', `type=volume,src=${vol},dst=/usr,volume-subpath=sys/charter-home/usr`);
  has('--mount', `type=volume,src=${vol},dst=/etc,volume-subpath=sys/charter-home/etc`);
  has('--mount', `type=volume,src=${vol},dst=/var,volume-subpath=sys/charter-home/var`);
  // The old single mount of the whole disk at the tenant's home is gone.
  assert.ok(!a.includes(`type=volume,src=${vol},dst=/home/tenant`));
  has('-e', 'CHARTER_HOME_ROOT=1');
  has('--network', 'charter-home');
  has('-p', '127.0.0.1:22000:2222');
  has('-v', `${join(t.homesDir, HOME_ID, 'charter', 'resolv.conf')}:/etc/resolv.conf:ro`);
  assert.equal(a[a.length - 1], 'charter-home');

  // A second lease on the same home under the same image does not seed again.
  t.calls.length = 0;
  await t.r.create('l2', HOME);
  assert.equal(t.calls[0]!.args[0], 'create');
});

test('a second image on a root home gets its own system folders, seeded once', async () => {
  const t = await homeSetup(undefined, undefined, undefined, ['charter-home', 'charter-hermes']);
  t.home.root = true;
  await t.r.ensureHome(HOME_ID);
  await t.r.create('l1', HOME);
  t.calls.length = 0;
  await t.r.create('l2', homeJob(normalizeSshKeys([KEY])!, 'charter-hermes'));
  assert.equal(t.calls[0]!.args[0], 'run');
  assert.deepEqual(t.calls[0]!.args.slice(-3), ['/app/seed.sh', 'charter-hermes', 'charter-hermes']);
  assert.ok(t.calls[1]!.args.includes(`type=volume,src=charter-home-${HOME_ID},dst=/usr,volume-subpath=sys/charter-hermes/usr`));
  assert.deepEqual(t.homes.get(HOME_ID)?.sys, ['charter-home', 'charter-hermes']);
});

test('a failed seed fails the boot and is tried again at the next create', async () => {
  const t = await homeSetup();
  t.home.root = true;
  await t.r.ensureHome(HOME_ID);
  t.runCode.value = 1;
  t.calls.length = 0;
  await assert.rejects(
    t.r.create('l1', HOME),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('seed'),
  );
  assert.equal(t.calls.length, 1, 'no container is created on an unseeded disk');
  assert.equal(t.homes.get(HOME_ID)?.sys, undefined);
  t.runCode.value = 0;
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  assert.deepEqual(t.calls.map((c) => c.args[0]), ['run', 'create']);
});

test('a home made before the host turned root on keeps its old layout: the tenant user, one mount, no seed', async () => {
  const t = await homeSetup();
  await t.r.ensureHome(HOME_ID);
  t.home.root = true;
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  const a = t.calls[0]!.args;
  assert.equal(a[0], 'create');
  assert.ok(a.includes(`type=volume,src=charter-home-${HOME_ID},dst=/home/tenant`));
  assert.ok(!a.includes('--user'));
  assert.ok(!a.includes('--cap-add'));
  assert.ok(!a.includes('CHARTER_HOME_ROOT=1'));
});

test('root homes are refused without gVisor', async () => {
  const t = await homeSetup();
  const plain = dockerRunner({ exec: async () => ({ code: 0, stdout: '', stderr: '' }), outRoot: join(t.root, 'out2'), allow: ['charter-home'], home: { ...t.home, root: true } });
  await assert.rejects(
    plain.ensureHome(HOME_ID),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('gVisor'),
  );
});

test('a hermes home is created with the home args and the hermes image last', async () => {
  const t = await homeSetup(undefined, undefined, undefined, ['charter-hermes']);
  await t.r.ensureHome(HOME_ID);
  t.calls.length = 0;
  await t.r.create('l1', homeJob(normalizeSshKeys([KEY])!, 'charter-hermes'));
  const a = t.calls[0]!.args;
  const has = (...seq: string[]) =>
    assert.ok(a.some((_, i) => seq.every((s, j) => a[i + j] === s)), `argv missing ${seq.join(' ')}: ${a.join(' ')}`);
  has('--network', 'charter-home');
  has('--pids-limit', '512');
  has('--restart', 'unless-stopped');
  has('-e', `SSH_KEYS=${KEYS.join('\n')}`);
  assert.equal(a[a.length - 1], 'charter-hermes');
});

test('a hermes home on a host that allows only charter-home is image_not_allowed', async () => {
  const t = await homeSetup();
  await t.r.ensureHome(HOME_ID);
  await assert.rejects(
    t.r.create('l2', homeJob(normalizeSshKeys([KEY])!, 'charter-hermes')),
    (e: unknown) => e instanceof RunnerError && e.code === 'image_not_allowed',
  );
});

test('create for a home refuses with no home record, bad keys, or a host without homes', async () => {
  const t = await homeSetup();
  await assert.rejects(t.r.create('l1', HOME), (e: unknown) => e instanceof RunnerError && e.code === 'bad_input');
  await t.r.ensureHome(HOME_ID);
  await assert.rejects(
    t.r.create('l1', { image: 'charter-home', args: { SSH_KEYS: 'not a key' } }),
    (e: unknown) => e instanceof RunnerError && e.code === 'bad_input',
  );
  const { exec, calls } = fake();
  const bare = dockerRunner({ exec, outRoot: await outRoot(), allow: ['charter-home'] });
  await assert.rejects(bare.create('l1', HOME), (e: unknown) => e instanceof RunnerError && e.code === 'image_not_allowed');
  assert.equal(calls.length, 0);
});

test('ensureHome writes the box a resolv.conf that points at anon, every time', async () => {
  const t = await homeSetup();
  const f = join(t.homesDir, HOME_ID, 'charter', 'resolv.conf');
  await t.r.ensureHome(HOME_ID);
  assert.equal(await readFile(f, 'utf8'), 'nameserver 172.19.0.1\noptions ndots:0\n');
  await writeFile(f, 'nameserver 127.0.0.11\n');
  await t.r.ensureHome(HOME_ID);
  assert.equal(await readFile(f, 'utf8'), 'nameserver 172.19.0.1\noptions ndots:0\n');
  assert.equal((await stat(f)).mode & 0o777, 0o644);
});

test('ensureHome makes the disk and volume once and refuses a new disk under the free-space floor', async () => {
  const t = await homeSetup();
  const disk = join(t.homesDir, HOME_ID, 'disk.img');
  const rec = await t.r.ensureHome(HOME_ID);
  assert.deepEqual(rec, { homeId: HOME_ID, port: 22000, createdAt: 1_700_000_000_000, paidOnce: false });
  assert.deepEqual(t.homes.get(HOME_ID), rec);
  assert.deepEqual(t.tools, [`truncate -s 2G ${disk}`, `mkfs -F -q -m 0 -E root_owner=10001:10001 ${disk}`]);
  const vol = `charter-home-${HOME_ID}`;
  assert.deepEqual(
    t.calls.map((c) => c.args.slice(0, 2).join(' ')),
    ['volume inspect', 'volume create', 'volume inspect'],
  );
  // docker gets the loop device the host attached, never the image file.
  assert.deepEqual(t.loopLog, [`losetup -j ${disk}`, `losetup --find --show ${disk}`]);
  assert.ok(t.calls[1]!.args.includes('device=/dev/loop0'));
  assert.ok(!t.calls[1]!.args.includes('o=loop'));
  assert.equal(t.calls[1]!.args[t.calls[1]!.args.length - 1], vol);
  assert.ok((await stat(join(t.homesDir, HOME_ID, 'charter'))).isDirectory());

  t.tools.length = 0;
  t.calls.length = 0;
  assert.deepEqual(await t.r.ensureHome(HOME_ID), rec);
  assert.deepEqual(t.tools, []);
  assert.deepEqual(t.calls.map((c) => c.args.join(' ')), [`volume inspect -f {{index .Options "device"}} ${vol}`]);

  // A second home takes the next port.
  const other = homeIdOf(normalizeSshKeys(['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG90aGVy'])!);
  assert.equal((await t.r.ensureHome(other)).port, 22001);

  const low = await homeSetup(2 * GIB);
  await assert.rejects(
    low.r.ensureHome(HOME_ID),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('no disk'),
  );
  assert.deepEqual(low.tools, []);
  assert.equal(low.homes.get(HOME_ID), undefined);
  // The refusal reserved no port: the next new home still gets the first one.
  low.home.freeBytes = async () => 10 * GIB;
  assert.equal((await low.r.ensureHome(other)).port, 22000);
});

test('a host with a bigger home disk makes disks that size and keeps the free-space floor for it', async () => {
  const t = await homeSetup(40 * GIB);
  t.home.diskGib = 10;
  const disk = join(t.homesDir, HOME_ID, 'disk.img');
  await t.r.ensureHome(HOME_ID);
  assert.deepEqual(t.tools, [`truncate -s 10G ${disk}`, `mkfs -F -q -m 0 -E root_owner=10001:10001 ${disk}`]);

  // 12 GiB free holds a 2 GiB disk above the 3 GiB floor, but not a 10 GiB one.
  const low = await homeSetup(12 * GIB);
  low.home.diskGib = 10;
  await assert.rejects(
    low.r.ensureHome(HOME_ID),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('no disk'),
  );
  assert.deepEqual(low.tools, []);
});

test('space the existing sparse disks may still grow into counts against a new disk', async () => {
  // 20 GiB free, a 2 GiB disk and a 3 GiB floor would fit; not once other homes may still fill 16 GiB of it.
  const t = await homeSetup(20 * GIB);
  let asked: string | undefined;
  t.home.pendingGrowthBytes = async (dir) => ((asked = dir), 16 * GIB);
  await assert.rejects(
    t.r.ensureHome(HOME_ID),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('no disk'),
  );
  assert.equal(asked, t.homesDir);
  assert.deepEqual(t.tools, []);
  t.home.pendingGrowthBytes = async () => 14 * GIB;
  assert.equal((await t.r.ensureHome(HOME_ID)).port, 22000);
});

test('after a reboot an existing home is re-attached and its volume re-pointed at the new loop device', async () => {
  const t = await homeSetup();
  const disk = join(t.homesDir, HOME_ID, 'disk.img');
  const vol = `charter-home-${HOME_ID}`;
  await t.r.ensureHome(HOME_ID);
  assert.equal(t.volumes.get(vol), '/dev/loop0');
  // A reboot detaches every loop device; the next attach takes another number.
  t.loops.clear();
  t.tools.length = 0;
  t.calls.length = 0;
  t.loopLog.length = 0;
  await t.r.ensureHome(HOME_ID);
  assert.deepEqual(t.tools, [], 'the disk is kept, never formatted again');
  assert.deepEqual(t.loopLog, [`losetup -j ${disk}`, `losetup --find --show ${disk}`]);
  assert.equal(t.loops.get(disk), '/dev/loop1');
  assert.deepEqual(t.calls.map((c) => c.args.slice(0, 2).join(' ')), ['volume inspect', 'volume rm', 'volume create', 'volume inspect']);
  assert.equal(t.volumes.get(vol), '/dev/loop1');
});

test('ensureHome detaches the disk it made when the volume fails', async () => {
  const t = await homeSetup();
  const { exec } = fake(() => ({ code: 1, stderr: 'no such device' }));
  const r = dockerRunner({ exec, outRoot: join(t.root, 'out'), allow: ['charter-home'], home: t.home });
  await assert.rejects(r.ensureHome(HOME_ID), (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed');
  assert.equal(t.loops.size, 0);
  await assert.rejects(access(join(t.homesDir, HOME_ID)));
});

test('ensureHome cleans up after a failed mkfs, so the next call formats a fresh disk', async () => {
  let n = 0;
  const t = await homeSetup(10 * GIB, () => (n++ === 0 ? 1 : 0));
  const disk = join(t.homesDir, HOME_ID, 'disk.img');
  await assert.rejects(
    t.r.ensureHome(HOME_ID),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('bad superblock'),
  );
  assert.equal(t.homes.get(HOME_ID), undefined);
  await assert.rejects(access(join(t.homesDir, HOME_ID)));
  t.tools.length = 0;
  await t.r.ensureHome(HOME_ID);
  assert.deepEqual(t.tools, [`truncate -s 2G ${disk}`, `mkfs -F -q -m 0 -E root_owner=10001:10001 ${disk}`]);
  assert.ok(t.homes.get(HOME_ID));
});

test('two concurrent ensureHome calls for one id make its disk once and agree on the record', async () => {
  const t = await homeSetup();
  const [a, b] = await Promise.all([t.r.ensureHome(HOME_ID), t.r.ensureHome(HOME_ID)]);
  assert.deepEqual(a, b);
  assert.equal(t.tools.filter((x) => x.startsWith('truncate')).length, 1);
  assert.equal(t.tools.filter((x) => x.startsWith('mkfs')).length, 1);
  assert.deepEqual(t.homes.get(HOME_ID), a);
});

test('two concurrent ensureHome calls for new ids take different ports', async () => {
  const t = await homeSetup();
  const other = homeIdOf(normalizeSshKeys(['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIG90aGVy'])!);
  const [a, b] = await Promise.all([t.r.ensureHome(HOME_ID), t.r.ensureHome(other)]);
  assert.deepEqual([a.port, b.port], [22000, 22001]);
});

test('ensureHome wraps a filesystem failure as boot_failed', async () => {
  const t = await homeSetup();
  t.home.freeBytes = async () => {
    throw new Error('statfs: EIO');
  };
  await assert.rejects(
    t.r.ensureHome(HOME_ID),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('EIO'),
  );
  assert.equal(t.homes.get(HOME_ID), undefined);
});

test('ensureHome wraps a volume failure as boot_failed', async () => {
  const t = await homeSetup();
  const { exec } = fake(() => ({ code: 1, stderr: 'loop device busy' }));
  const r = dockerRunner({ exec, outRoot: join(t.root, 'out'), allow: ['charter-home'], home: t.home });
  await assert.rejects(
    r.ensureHome(HOME_ID),
    (e: unknown) => e instanceof RunnerError && e.code === 'boot_failed' && e.message.includes('loop device busy'),
  );
});

test('publishHome and retireHome write and remove the hidden service and HUP anon', async () => {
  const t = await homeSetup();
  await t.r.ensureHome(HOME_ID);
  await t.r.publishHome(HOME_ID);
  const conf = join(t.home.anon.hsDir, `${HOME_ID}.conf`);
  assert.match(await readFile(conf, 'utf8'), /HiddenServicePort 22 127\.0\.0\.1:22000/);
  assert.equal((await stat(join(t.homesDir, HOME_ID, 'hs'))).mode & 0o777, 0o700);
  assert.deepEqual(t.kills, [[4242, 'SIGHUP']]);
  t.kills.length = 0;
  await t.r.retireHome(HOME_ID);
  await assert.rejects(access(conf));
  assert.ok((await stat(join(t.homesDir, HOME_ID, 'hs'))).isDirectory());
  assert.deepEqual(t.kills, [[4242, 'SIGHUP']]);
});

test('homeAccess is null until the hostname exists', async () => {
  const t = await homeSetup();
  await t.r.ensureHome(HOME_ID);
  await t.r.publishHome(HOME_ID);
  assert.equal(await t.r.homeAccess(HOME_ID), null);
  const host = `${'a'.repeat(56)}.anyone`;
  await writeFile(join(t.homesDir, HOME_ID, 'hs', 'hostname'), host + '\n');
  assert.deepEqual(await t.r.homeAccess(HOME_ID), { ssh: { host, port: 22, user: 'tenant' } });
});

test('removeHome retires the onion, removes the volume, the directory and the record, and is idempotent', async () => {
  const t = await homeSetup();
  await t.r.ensureHome(HOME_ID);
  await t.r.publishHome(HOME_ID);
  t.calls.length = 0;
  t.kills.length = 0;
  await t.r.removeHome(HOME_ID);
  await assert.rejects(access(join(t.home.anon.hsDir, `${HOME_ID}.conf`)));
  assert.deepEqual(t.kills, [[4242, 'SIGHUP']]);
  assert.deepEqual(t.calls.map((c) => c.args.join(' ')), [`volume rm -f charter-home-${HOME_ID}`]);
  // The image is detached, so its blocks are freed with the directory.
  assert.deepEqual(t.loops.size, 0);
  assert.ok(t.loopLog.includes('losetup -d /dev/loop0'));
  await assert.rejects(access(join(t.homesDir, HOME_ID)));
  assert.equal(t.homes.get(HOME_ID), undefined);
  await t.r.removeHome(HOME_ID);
});

test('an ensureHome that arrives mid-removal waits for it and builds a fresh disk', async () => {
  let release!: () => void;
  const gate = new Promise<void>((res) => (release = res));
  const t = await homeSetup(10 * GIB, () => 0, gate);
  await t.r.ensureHome(HOME_ID);
  t.tools.length = 0;
  const removing = t.r.removeHome(HOME_ID);
  let opened = false;
  const opening = t.r.ensureHome(HOME_ID).then((rec) => ((opened = true), rec));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(opened, false);
  assert.deepEqual(t.tools, []);
  release();
  await removing;
  const rec = await opening;
  assert.equal(t.tools.filter((x) => x.startsWith('truncate')).length, 1);
  assert.equal(t.tools.filter((x) => x.startsWith('mkfs')).length, 1);
  assert.deepEqual(t.homes.get(HOME_ID), rec);
  await access(join(t.homesDir, HOME_ID, 'charter'));
});

test('writePaidThrough writes the epoch ms where the box reads it', async () => {
  const t = await homeSetup();
  await t.r.ensureHome(HOME_ID);
  await t.r.writePaidThrough(HOME_ID, 1_700_000_123_456);
  const file = join(t.homesDir, HOME_ID, 'charter', 'paid-through');
  assert.equal(await readFile(file, 'utf8'), '1700000123456\n');
  await t.r.writePaidThrough(HOME_ID, 1_700_000_999_999);
  assert.equal(await readFile(file, 'utf8'), '1700000999999\n');
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      t.r.writePaidThrough(HOME_ID, bad),
      (e: unknown) => e instanceof RunnerError && e.code === 'bad_input',
    );
  }
  assert.equal(await readFile(file, 'utf8'), '1700000999999\n');
  // Two writes at once each use their own temp file; the last rename wins and nothing is left over.
  await Promise.all([t.r.writePaidThrough(HOME_ID, 1), t.r.writePaidThrough(HOME_ID, 2)]);
  assert.match(await readFile(file, 'utf8'), /^[12]\n$/);
  assert.deepEqual(await readdir(join(t.homesDir, HOME_ID, 'charter')), ['paid-through', 'resolv.conf']);
});

test('home operations refuse an id that is not a home id', async () => {
  const t = await homeSetup();
  for (const id of ['../x', '', 'ABCDEF0123456789']) {
    await assert.rejects(t.r.removeHome(id), (e: unknown) => e instanceof RunnerError && e.code === 'bad_input', id);
  }
  assert.equal(t.calls.length, 0);
});

const PUBLIC_IP = '37.27.86.235';

test('public host: the sshd port is published on that address', async () => {
  const t = await homeSetup();
  t.home.publicHost = PUBLIC_IP;
  await t.r.ensureHome(HOME_ID);
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  const a = t.calls[0]!.args;
  assert.ok(a.some((x, i) => x === '-p' && a[i + 1] === `${PUBLIC_IP}:22000:2222`), a.join(' '));
  assert.ok(!a.includes('127.0.0.1:22000:2222'));
});

test('no public host: the sshd port stays on loopback', async () => {
  const t = await homeSetup();
  await t.r.ensureHome(HOME_ID);
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  const a = t.calls[0]!.args;
  assert.ok(a.some((x, i) => x === '-p' && a[i + 1] === '127.0.0.1:22000:2222'), a.join(' '));
});

test('public host: homeAccess answers at once with host, the home port and tenant', async () => {
  const t = await homeSetup();
  delete t.home.anon;
  t.home.publicHost = PUBLIC_IP;
  await t.r.ensureHome(HOME_ID);
  assert.deepEqual(await t.r.homeAccess(HOME_ID), { ssh: { host: PUBLIC_IP, port: 22000, user: 'tenant' } });
});

test('onion off: publish, retire and remove never touch anon', async () => {
  const t = await homeSetup();
  delete t.home.anon;
  t.home.publicHost = PUBLIC_IP;
  await t.r.ensureHome(HOME_ID);
  await t.r.publishHome(HOME_ID);
  await t.r.retireHome(HOME_ID);
  await t.r.removeHome(HOME_ID);
  assert.deepEqual(t.kills, []);
  await assert.rejects(access(join(t.root, 'hs.d')));
});

test('public host with onion on: access carries both, ssh first', async () => {
  const t = await homeSetup();
  t.home.publicHost = PUBLIC_IP;
  await t.r.ensureHome(HOME_ID);
  await t.r.publishHome(HOME_ID);
  // The onion is not published until anon writes its hostname.
  assert.deepEqual(await t.r.homeAccess(HOME_ID), { ssh: { host: PUBLIC_IP, port: 22000, user: 'tenant' } });
  const host = `${'a'.repeat(56)}.anyone`;
  await writeFile(join(t.homesDir, HOME_ID, 'hs', 'hostname'), host + '\n');
  assert.deepEqual(await t.r.homeAccess(HOME_ID), {
    ssh: { host: PUBLIC_IP, port: 22000, user: 'tenant' },
    onion: { host, port: 22, user: 'tenant' },
  });
});

const WEB_DOMAIN = 'homes.example.net';

test('web domain: the home\'s web port is published on loopback only, at its SSH port plus 1000', async () => {
  const t = await homeSetup();
  t.home.publicHost = PUBLIC_IP;
  t.home.webDomain = WEB_DOMAIN;
  await t.r.ensureHome(HOME_ID);
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  const a = t.calls[0]!.args;
  assert.ok(a.some((x, i) => x === '-p' && a[i + 1] === '127.0.0.1:23000:8080'), a.join(' '));
  assert.ok(!a.some((x) => x.startsWith(`${PUBLIC_IP}:`) && x.endsWith(':8080')), 'never on the public address');
});

test('no web domain: no web port is published', async () => {
  const t = await homeSetup();
  t.home.publicHost = PUBLIC_IP;
  await t.r.ensureHome(HOME_ID);
  t.calls.length = 0;
  await t.r.create('l1', HOME);
  assert.ok(!t.calls[0]!.args.some((x) => x.endsWith(':8080')));
});

test('web domain: homeAccess carries the home\'s https address', async () => {
  const t = await homeSetup();
  delete t.home.anon;
  t.home.publicHost = PUBLIC_IP;
  t.home.webDomain = WEB_DOMAIN;
  await t.r.ensureHome(HOME_ID);
  assert.deepEqual(await t.r.homeAccess(HOME_ID), {
    ssh: { host: PUBLIC_IP, port: 22000, user: 'tenant' },
    http: { url: `https://h${HOME_ID}.${WEB_DOMAIN}`, port: 8080 },
  });
});
