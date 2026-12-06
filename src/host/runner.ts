import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { access, chmod, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Exec } from '../exec.js';
import { FETCH_IMAGE, HERMES_IMAGE, HOME_IMAGE, homeIdOf, MAX_SCRIPT_BYTES, normalizeSshKeys, PYTHON_IMAGE } from '../jobs.js';
import type { HomeAccess, JobSpec } from '../types.js';
import { onionHostname, publishHiddenService, retireHiddenService, type AnonDeps } from './anon.js';
import {
  allocatePort,
  HOME_WEB_PORT,
  webNameOf,
  webPortOf,
  attachDisk,
  createDisk,
  detachDisk,
  diskPath,
  ensureVolume,
  freeBytes as statFreeBytes,
  pendingGrowthBytes as statPendingGrowthBytes,
  HOME_DISK_GIB,
  HOME_FREE_FLOOR_BYTES,
  HomeError,
  loopDevice,
  removeVolume,
  volumeName,
  type HomeRecord,
  type HomeStore,
} from './homes.js';

export type RunnerErrorCode =
  | 'image_not_allowed'
  | 'arg_not_allowed'
  | 'bad_input'
  | 'bad_output'
  | 'boot_failed'
  /** docker did not answer: nothing can be said about any container. */
  | 'docker_unavailable';

export class RunnerError extends Error {
  constructor(
    public readonly code: RunnerErrorCode,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RunnerError';
  }
}

export interface Runner {
  /** Creates the container without starting it: nothing of the job runs yet. Rejects on boot failure. */
  create(leaseId: string, job: JobSpec): Promise<void>;
  /** Starts a created container. Rejects with `boot_failed` when docker cannot. */
  start(leaseId: string): Promise<void>;
  /** Resolves with the container's exit code. */
  exited(leaseId: string): Promise<number>;
  stop(leaseId: string): Promise<void>;
  /** Bytes of /out/result.json. */
  output(leaseId: string): Promise<Buffer>;
  /**
   * True when the container runs, false when docker says it is stopped or does not exist.
   * Rejects with `docker_unavailable` when docker gives no answer, so a caller never reads that as dead.
   */
  alive(leaseId: string): Promise<boolean>;
  /** `docker info` answers: the daemon is up. */
  ready(): Promise<boolean>;
  /** The home's record (a fresh port if new), its disk if the file is missing, and its volume. */
  ensureHome(homeId: string): Promise<HomeRecord>;
  /** Exposes the home's sshd on its onion. */
  publishHome(homeId: string): Promise<void>;
  /** Drops the onion service, keeping its keys. */
  retireHome(homeId: string): Promise<void>;
  /** How to reach the home, once anon has published its hostname. */
  homeAccess(homeId: string): Promise<HomeAccess | null>;
  /** Volume, directory, then record: the home is gone for good. */
  removeHome(homeId: string): Promise<void>;
  /** Tells the box how far it is paid, in epoch ms. */
  writePaidThrough(homeId: string, paidThrough: number): Promise<void>;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
/** Largest result.json the host will read back from a job. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** What homeIdOf yields; anything else could escape homesDir. */
const HOME_ID = /^[0-9a-f]{16}$/;

/** A hung dockerd must not stall reconcile: `ready` gives up on `docker info` after this. */
export const READY_TIMEOUT_MS = 30_000;

/** What a job image may be given and how it is fenced in. */
export interface JobProfile {
  /** Job arg names a tenant may set. Anything else is refused, so a tenant cannot reach the host's env. */
  args: string[];
  /** Largest value of any one arg, in UTF-8 bytes. */
  maxArgBytes: number;
  /**
   * `proxy`: the default bridge, with the host's proxy handed in. `none`: no network at all.
   * `home`: the homes bridge, whose only way out is the Anyone proxies.
   */
  network: 'proxy' | 'none' | 'home';
  /** Default 256. */
  pidsLimit?: number;
  /** Extra `docker create` flags for this image only. */
  flags: string[];
}

export interface HomeRunnerOpts {
  homesDir: string;
  /** The docker network homes join. */
  network: string;
  /** Its gateway, where anon listens for SOCKS, HTTP tunnels and DNS. */
  gateway: string;
  socksPort: number;
  httpPort: number;
  homes: HomeStore;
  /** The host's public IP: homes' sshd is published there. Absent: loopback only, reached through the onion. */
  publicHost?: string;
  /** Set when homes are published as onion services. */
  anon?: AnonDeps;
  /**
   * The DNS name homes' web names live under (CHARTER_HOME_WEB_DOMAIN). Set: each home's port 8080 is
   * published on the host's loopback, where the host's web router reaches it, and the home has an https
   * address. Never published on the public address: TLS and routing are the host's.
   */
  webDomain?: string;
  /** losetup runs as root (`sudo -n losetup` on the host): docker gets a loop device, not the image. */
  tools: { truncate: Exec; mkfs: Exec; losetup: Exec };
  /** The door this host registered with (its CHARTER_DOOR_URL): a home renews through it. */
  doorUrl: string;
  /**
   * New homes are root homes: the box runs as root on its own copy of the system, kept on its disk
   * (HomeRecord.layout 2). Only under gVisor. A home made without it keeps the first layout.
   */
  root?: boolean;
  /** GiB of each new home's disk. Default HOME_DISK_GIB. A disk that exists keeps the size it was made with. */
  diskGib?: number;
  freeBytes?: (dir: string) => Promise<number>;
  /** What the existing sparse disks may still grow by. Default: read from the disk images. */
  pendingGrowthBytes?: (dir: string) => Promise<number>;
  now?: () => number;
}

/**
 * The python wrapper kills a script after CHARTER_WALL_SECONDS (its own default is 600 s, built for 30 s
 * intervals). The paid time ends the job now, so the host sets the cap far past any lease: 30 days.
 */
export const PYTHON_WALL_SECONDS = 2_592_000;

/**
 * What root in a root home may do: the capabilities apt, dpkg and sshd need, and no others. Without
 * NET_RAW, NET_ADMIN, SYS_ADMIN or MKNOD it cannot open a raw socket, touch the network setup,
 * mount, or make a device node.
 */
export const ROOT_HOME_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETUID', 'SETGID', 'KILL', 'SYS_CHROOT'];
/** The seed only copies files onto the disk and sets their owners and modes. */
const SEED_CAPS = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID'];

const HOME_PROFILE: JobProfile = {
  args: ['SSH_KEYS'],
  maxArgBytes: 9 * 1024,
  network: 'home',
  pidsLimit: 512,
  // A home outlives its process: docker brings the box back after a crash or a host reboot.
  flags: ['--tmpfs', '/tmp:size=256m', '--tmpfs', '/run', '--restart', 'unless-stopped'],
};

export const JOB_PROFILES: Record<string, JobProfile> = {
  [FETCH_IMAGE]: { args: ['URLS'], maxArgBytes: 16 * 1024, network: 'proxy', flags: ['--tmpfs', '/tmp'] },
  [PYTHON_IMAGE]: {
    args: ['SCRIPT'],
    maxArgBytes: MAX_SCRIPT_BYTES,
    // Renter code: no network, so it can reach no one, and nothing it writes can outgrow the caps.
    network: 'none',
    flags: ['--tmpfs', '/tmp:size=64m', '--memory-swap', '1g', '--ulimit', 'fsize=8388608', '-e', `CHARTER_WALL_SECONDS=${PYTHON_WALL_SECONDS}`],
  },
  [HOME_IMAGE]: HOME_PROFILE,
  // The same box under a second name: one profile keeps the two images from drifting.
  [HERMES_IMAGE]: HOME_PROFILE,
};

function profileFor(image: string, allowArgs?: string[]): JobProfile {
  const p = JOB_PROFILES[image] ?? JOB_PROFILES[FETCH_IMAGE]!;
  return allowArgs ? { ...p, args: allowArgs } : p;
}

function name(leaseId: string): string {
  if (!ID.test(leaseId)) throw new RunnerError('bad_input', 'lease id');
  return `charter-${leaseId}`;
}

function checkHomeId(homeId: string): string {
  if (!HOME_ID.test(homeId)) throw new RunnerError('bad_input', 'home id');
  return homeId;
}

/** The home's network, disk, port, read-only charter dir and box env, after the shared flags. */
function homeArgs(profile: JobProfile, rec: HomeRecord, homeId: string, leaseId: string, h: HomeRunnerOpts, image: string): string[] {
  if (profile.network !== 'home') throw new RunnerError('bad_input', 'not a home profile');
  const vol = volumeName(homeId);
  const sub = (dst: string, path: string) => ['--mount', `type=volume,src=${vol},dst=${dst},volume-subpath=${path}`];
  // A root home: root in the box, on five folders of its own disk. The image's own /usr, /etc and
  // /var are hidden under the disk's copy, which the seed made; everything else stays read-only.
  const disk =
    rec.layout === 2
      ? [
          '--user', '0',
          ...ROOT_HOME_CAPS.flatMap((c) => ['--cap-add', c]),
          ...sub('/home/tenant', 'home'),
          ...sub('/root', 'root'),
          ...sub('/usr', `sys/${image}/usr`),
          ...sub('/etc', `sys/${image}/etc`),
          ...sub('/var', `sys/${image}/var`),
        ]
      : ['--mount', `type=volume,src=${vol},dst=/home/tenant`];
  const http = `http://${h.gateway}:${h.httpPort}`;
  const env = [
    `HTTP_PROXY=${http}`,
    `HTTPS_PROXY=${http}`,
    `ALL_PROXY=socks5h://${h.gateway}:${h.socksPort}`,
    'NO_PROXY=127.0.0.1,localhost',
    'NODE_USE_ENV_PROXY=1',
    `CHARTER_LEASE_ID=${leaseId}`,
    `CHARTER_HOME_ID=${homeId}`,
    `CHARTER_DOOR_URL=${h.doorUrl}`,
    'CHARTER_PAID_THROUGH_FILE=/charter/paid-through',
    ...(rec.layout === 2 ? ['CHARTER_HOME_ROOT=1'] : []),
  ];
  return [
    '--network', h.network,
    '--dns', h.gateway,
    // The public address when the host has one; otherwise loopback only, and the onion service is the one way in.
    '-p', `${h.publicHost ?? '127.0.0.1'}:${rec.port}:2222`,
    ...(h.webDomain ? ['-p', `127.0.0.1:${webPortOf(rec)}:${HOME_WEB_PORT}`] : []),
    ...disk,
    '-v', `${join(h.homesDir, homeId, 'charter')}:/charter:ro`,
    // gVisor cannot reach docker's embedded resolver (127.0.0.11); names must resolve over the host's Anyone DNS port.
    '-v', `${join(h.homesDir, homeId, 'charter', 'resolv.conf')}:/etc/resolv.conf:ro`,
    ...env.flatMap((e) => ['-e', e]),
  ];
}

/** A loopback proxy on the host is reached from the container as host.docker.internal. */
function containerProxy(proxy: string): string {
  const u = new URL(proxy);
  if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
    u.hostname = 'host.docker.internal';
    return u.toString().replace(/\/$/, '');
  }
  return proxy;
}

export function dockerRunner(opts: {
  exec: Exec;
  outRoot: string;
  allow: string[];
  proxy?: string;
  /**
   * The resolver handed to a proxied job (`--dns`): an Anyone DNS port on the bridge's gateway.
   * Without it docker hands the job the host's own resolvers, so the names a renter asks for
   * leave from the host's address.
   */
  jobDns?: string;
  /** Overrides every image's allowed arg names. For tests. */
  allowArgs?: string[];
  /** An OCI runtime for every job, such as `runsc` (gVisor). Default: docker's own. */
  runtime?: string;
  /** Without it the host serves no homes. */
  home?: HomeRunnerOpts;
  /** How long `ready` waits for `docker info`. Default READY_TIMEOUT_MS. */
  readyTimeoutMs?: number;
}): Runner {
  const { exec, outRoot, allow, proxy, runtime } = opts;
  const docker = (args: string[]) => exec(args, {});
  const needHome = (): HomeRunnerOpts => {
    if (!opts.home) throw new RunnerError('image_not_allowed', 'a home image');
    return opts.home;
  };
  const record = (h: HomeRunnerOpts, homeId: string): HomeRecord => {
    const rec = h.homes.get(homeId);
    if (!rec) throw new RunnerError('bad_input', 'no home record');
    return rec;
  };

  /** ensureHome's work; only ever run through `chain`. */
  async function makeHome(homeId: string): Promise<HomeRecord> {
    const h = needHome();
    checkHomeId(homeId);
    const existing = h.homes.get(homeId);
    // Root in a box is only as contained as the sandbox: never without gVisor, whatever the config said.
    if (h.root && runtime !== 'runsc') throw new RunnerError('boot_failed', 'root homes need gVisor (runtime runsc)');
    // Stored only once its disk and volume exist, so a refused or failed call leaves nothing behind.
    const rec: HomeRecord = existing ?? {
      homeId,
      port: allocatePort(h.homes.all().map((r) => r.port)),
      createdAt: (h.now ?? Date.now)(),
      paidOnce: false,
      ...(h.root ? { layout: 2 as const } : {}),
    };
    const dir = join(h.homesDir, homeId);
    const disk = diskPath(h.homesDir, homeId);
    let madeDir = false;
    let madeDisk = false;
    let device: string | undefined;
    try {
      const missing = await access(disk).then(() => false, () => true);
      if (missing) {
        await mkdir(h.homesDir, { recursive: true });
        const gib = h.diskGib ?? HOME_DISK_GIB;
        const free = await (h.freeBytes ?? statFreeBytes)(h.homesDir);
        const pending = await (h.pendingGrowthBytes ?? statPendingGrowthBytes)(h.homesDir);
        // Every sparse disk can grow to its full size, this one and the ones already here: keep the floor even then.
        if (free - pending - gib * 1024 ** 3 < HOME_FREE_FLOOR_BYTES) throw new RunnerError('boot_failed', 'no disk');
        madeDir = (await mkdir(dir, { recursive: true })) !== undefined;
        madeDisk = true;
        await createDisk(h.tools, disk, gib, rec.layout === 2 ? '0:0' : undefined);
      }
      // Every call, not only on create: after a reboot the disk is detached and its loop number may differ.
      device = await attachDisk(h.tools.losetup, disk);
      await ensureVolume(exec, volumeName(homeId), device);
      // docker create needs the bind source to exist.
      await mkdir(join(dir, 'charter'), { recursive: true });
      // Overwritten every call; chmod because writeFile keeps an existing file's mode.
      const resolv = join(dir, 'charter', 'resolv.conf');
      await writeFile(resolv, `nameserver ${h.gateway}\noptions ndots:0\n`, { mode: 0o644 });
      await chmod(resolv, 0o644);
    } catch (e) {
      // An unformatted image would pass the next call's exists check and never get mkfs.
      if (madeDisk) {
        await removeVolume(exec, volumeName(homeId));
        if (device) await detachDisk(h.tools.losetup, device);
        await rm(madeDir ? dir : disk, { recursive: true, force: true });
      }
      if (e instanceof RunnerError) throw e;
      throw new RunnerError('boot_failed', e instanceof Error ? e.message : String(e));
    }
    if (!existing) h.homes.put(rec);
    return rec;
  }

  async function detachAttached(h: HomeRunnerOpts, disk: string): Promise<void> {
    const j = await h.tools.losetup(['-j', disk], {});
    const dev = j.code === 0 ? loopDevice(j.stdout) : undefined;
    if (dev) await detachDisk(h.tools.losetup, dev);
  }

  let chain: Promise<void> = Promise.resolve();
  // A rejected call never poisons the chain.
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };

  return {
    async create(leaseId, job) {
      if (!allow.includes(job.image)) throw new RunnerError('image_not_allowed', job.image);
      const cname = name(leaseId);
      const profile = profileFor(job.image, opts.allowArgs);
      const h = profile.network === 'home' ? needHome() : undefined;
      const env: string[] = [];
      for (const [k, v] of Object.entries(job.args)) {
        if (!profile.args.includes(k)) throw new RunnerError('arg_not_allowed', k);
        if (!ENV_NAME.test(k)) throw new RunnerError('bad_input', 'arg name');
        if (v.includes('\0')) throw new RunnerError('bad_input', `${k} has a NUL`);
        if (Buffer.byteLength(v, 'utf8') > profile.maxArgBytes) throw new RunnerError('bad_input', `${k} too large`);
        env.push('-e', `${k}=${v}`);
      }
      let home: { rec: HomeRecord; homeId: string } | undefined;
      if (h) {
        const keys = normalizeSshKeys((job.args.SSH_KEYS ?? '').split('\n'));
        if (!keys) throw new RunnerError('bad_input', 'SSH_KEYS');
        const homeId = homeIdOf(keys);
        home = { rec: record(h, homeId), homeId };
        // A root home's box starts on its own copy of this image's /usr, /etc and /var: made here,
        // once for each image, by the image itself. Until it exists there is nothing to mount.
        // Docker's own runtime, not gVisor: the copy is 15,000 files, 3 s this way and 17 s through
        // gVisor's file proxy, inside the paid open. Nothing of the tenant's runs or is read here:
        // only /app/seed.sh from the image, with no network, on folders of the disk a tenant cannot
        // reach (the disk's top, `sys/<image>`) or cannot replace (`home`, `root`: its mount roots).
        if (home.rec.layout === 2 && !(home.rec.sys ?? []).includes(job.image)) {
          const seed = await docker([
            'run', '--rm', '--network', 'none', '--user', '0', '--read-only',
            '--cap-drop', 'ALL', ...SEED_CAPS.flatMap((c) => ['--cap-add', c]),
            '--security-opt', 'no-new-privileges', '--cpus', '1', '--memory', '1g', '--pids-limit', '256',
            '--mount', `type=volume,src=${volumeName(homeId)},dst=/disk`,
            '--entrypoint', '/app/seed.sh', job.image, job.image,
          ]);
          if (seed.code !== 0) throw new RunnerError('boot_failed', `seed: ${seed.stderr.trim()}`);
          const seeded: HomeRecord = { ...home.rec, sys: [...(home.rec.sys ?? []), job.image] };
          h.homes.put(seeded);
          home.rec = seeded;
        }
      }

      const argv = [
        'create',
        '--name', cname,
        '--cpus', '1',
        '--memory', '1g',
        '--pids-limit', String(profile.pidsLimit ?? 256),
        '--read-only',
        // No Linux capabilities, and no setuid path back to any.
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
      ];
      // A home writes its own disk; only jobs hand a result back through /out.
      if (!home) {
        const out = join(outRoot, leaseId);
        await mkdir(out, { recursive: true });
        // The job runs as an unprivileged user in the container and must be able to write here.
        await chmod(out, 0o777);
        argv.push('-v', `${out}:/out`);
      }
      argv.push(...profile.flags);
      if (runtime) argv.push('--runtime', runtime);
      if (h && home) {
        argv.push(...homeArgs(profile, home.rec, home.homeId, leaseId, h, job.image));
      } else if (profile.network === 'none') {
        argv.push('--network', 'none');
      } else if (proxy) {
        argv.push('--add-host', 'host.docker.internal:host-gateway');
        argv.push('-e', `CHARTER_PROXY=${containerProxy(proxy)}`);
        if (opts.jobDns) argv.push('--dns', opts.jobDns);
      }
      argv.push(...env, job.image);

      const r = await docker(argv);
      if (r.code !== 0) throw new RunnerError('boot_failed', r.stderr.trim());
    },

    async start(leaseId) {
      const r = await docker(['start', name(leaseId)]);
      if (r.code !== 0) throw new RunnerError('boot_failed', `start: ${r.stderr.trim()}`);
    },

    async exited(leaseId) {
      const r = await docker(['wait', name(leaseId)]);
      const code = Number.parseInt(r.stdout.trim(), 10);
      if (r.code !== 0 || Number.isNaN(code)) {
        throw new RunnerError('boot_failed', `wait: ${r.stderr.trim()}`);
      }
      return code;
    },

    async stop(leaseId) {
      await docker(['rm', '-f', name(leaseId)]);
    },

    async output(leaseId) {
      name(leaseId);
      const file = join(outRoot, leaseId, 'result.json');
      // The container controls this directory: refuse symlinks and anything oversize.
      let handle;
      try {
        const l = await lstat(file);
        if (!l.isFile()) throw new RunnerError('bad_output', 'not a regular file');
        handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const st = await handle.stat();
        if (!st.isFile()) throw new RunnerError('bad_output', 'not a regular file');
        if (st.size > MAX_OUTPUT_BYTES) throw new RunnerError('bad_output', 'too large');
        return await handle.readFile();
      } catch (e) {
        if (e instanceof RunnerError) throw e;
        if ((e as NodeJS.ErrnoException).code === 'ELOOP') throw new RunnerError('bad_output', 'symlink');
        throw e;
      } finally {
        await handle?.close();
      }
    },

    async alive(leaseId) {
      const r = await docker(['inspect', '-f', '{{.State.Running}}', name(leaseId)]);
      const out = r.stdout.trim();
      if (r.code === 0 && (out === 'true' || out === 'false')) return out === 'true';
      // Docker 29 prints `error: no such object: <name>`; older ones capitalise it.
      if (r.code !== 0 && /no such (object|container)/i.test(r.stderr)) return false;
      // At boot dockerd may not answer yet: that is not a dead container.
      throw new RunnerError('docker_unavailable', r.stderr.trim() || `inspect exit ${r.code}`);
    },

    async ready() {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<false>((res) => {
        timer = setTimeout(() => res(false), opts.readyTimeoutMs ?? READY_TIMEOUT_MS);
      });
      try {
        // On timeout the docker client is left to exit on its own; the answer is false either way.
        return await Promise.race([docker(['info']).then((r) => r.code === 0), timeout]);
      } finally {
        clearTimeout(timer);
      }
    },

    ensureHome(homeId) {
      // One at a time across all ids: concurrent calls would race on the same disk file or take the same port.
      return serial(() => makeHome(homeId));
    },

    async publishHome(homeId) {
      const h = needHome();
      const rec = record(h, checkHomeId(homeId));
      if (h.anon) await publishHiddenService(h.anon, homeId, rec.port);
    },

    async retireHome(homeId) {
      const h = needHome();
      checkHomeId(homeId);
      if (h.anon) await retireHiddenService(h.anon, homeId);
    },

    async homeAccess(homeId) {
      const h = needHome();
      checkHomeId(homeId);
      const onion = h.anon ? await onionHostname(h.anon, homeId) : null;
      if (h.publicHost) {
        const rec = record(h, homeId);
        return {
          ssh: { host: h.publicHost, port: rec.port, user: 'tenant' },
          ...(onion ? { onion: { host: onion, port: 22, user: 'tenant' } } : {}),
          ...(h.webDomain ? { http: { url: `https://${webNameOf(homeId, h.webDomain)}`, port: HOME_WEB_PORT } } : {}),
        };
      }
      return onion ? { ssh: { host: onion, port: 22, user: 'tenant' } } : null;
    },

    // On the ensureHome chain, so an open that arrives mid-removal waits and builds a fresh disk.
    async removeHome(homeId) {
      const h = needHome();
      checkHomeId(homeId);
      return serial(async () => {
        // First, so anon never serves a conf whose directory is gone.
        if (h.anon) await retireHiddenService(h.anon, homeId);
        await removeVolume(exec, volumeName(homeId));
        // A deleted image stays attached and holds its blocks until the loop device lets go.
        await detachAttached(h, diskPath(h.homesDir, homeId));
        await rm(join(h.homesDir, homeId), { recursive: true, force: true });
        h.homes.delete(homeId);
      });
    },

    async writePaidThrough(homeId, paidThrough) {
      if (!Number.isFinite(paidThrough)) throw new RunnerError('bad_input', 'paidThrough');
      const dir = join(needHome().homesDir, checkHomeId(homeId), 'charter');
      await mkdir(dir, { recursive: true });
      const file = join(dir, 'paid-through');
      // Unique per call, so two writes in flight never share a temp file.
      const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      // The box polls this file: it must never see a half-written number.
      await writeFile(tmp, `${Math.floor(paidThrough)}\n`);
      await rename(tmp, file);
    },
  };
}
