import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const WEB_BLOCKS_FILE = 'web-blocks.json';

export interface WebBlock {
  homeId: string;
  /** True: the home gets no web address. False: a block that was lifted. */
  blocked: boolean;
  /** Epoch ms of the last change. */
  at: number;
}

/**
 * Homes whose web address the door has taken down, by home id. A file in the door's data dir, read on
 * every use, so `charter-door web block` (another process) reaches the running door; written whole
 * (temp file, then rename). With no path it is memory only (tests). A lifted block stays in the file as
 * `blocked: false`, so the door turns a running lease's address on again, also after a restart.
 */
export class WebBlocks {
  private mem = new Map<string, WebBlock>();

  constructor(private readonly file?: string) {}

  private load(): Map<string, WebBlock> {
    if (!this.file) return this.mem;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw e;
    }
    return new Map((JSON.parse(raw) as WebBlock[]).map((b) => [b.homeId, b]));
  }

  blocked(homeId: string): boolean {
    return this.load().get(homeId)?.blocked === true;
  }

  all(): WebBlock[] {
    return [...this.load().values()];
  }

  set(homeId: string, blocked: boolean, now: number): void {
    const map = this.load();
    map.set(homeId, { homeId, blocked, at: now });
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...map.values()]), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/**
 * `charter-door web block <homeId>`, `web unblock <homeId>`, `web list`: takes a home's web address down,
 * or gives it back. The running door reads the file: a lease opened on a blocked home gets no web
 * address, and a lease already running is turned off on its host within a minute (enforceWeb).
 */
export function webCommand(args: string[], env: NodeJS.ProcessEnv, now: () => number, out: (m: string) => void): number {
  const usage = (): number => {
    out('usage: charter-door web block <homeId (16 hex)> | web unblock <homeId> | web list');
    return 2;
  };
  const [verb, homeId] = args;
  const dataDir = env.CHARTER_DATA_DIR?.trim();
  if (verb === 'list' && args.length === 1) {
    if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
    const blocked = new WebBlocks(join(dataDir, WEB_BLOCKS_FILE)).all().filter((b) => b.blocked);
    out(blocked.length ? blocked.map((b) => `${b.homeId} blocked since ${new Date(b.at).toISOString()}`).join('\n') : 'no home is blocked');
    return 0;
  }
  if ((verb !== 'block' && verb !== 'unblock') || args.length !== 2 || !homeId || !/^[0-9a-f]{16}$/.test(homeId)) return usage();
  if (!dataDir) return (out('CHARTER_DATA_DIR is required'), 2);
  new WebBlocks(join(dataDir, WEB_BLOCKS_FILE)).set(homeId, verb === 'block', now());
  out(verb === 'block' ? `blocked ${homeId}: no web address from its next lease on, and a running one is turned off within a minute` : `unblocked ${homeId}`);
  return 0;
}

/** What enforceWeb needs to know of a lease in the door's ledger. */
export interface WebLease {
  leaseId: string;
  homeId?: string;
  /** The door pays no further tick for it. */
  stopped: boolean;
  /** Its host gives homes a web address (the offer's home.http at open). */
  http: boolean;
}

/**
 * One pass: every lease the door still pays, on a home that has a block (set or lifted) and a host with
 * web names, is told its state once: off while blocked, on again once the block is lifted, unless the
 * home is on a grant (a grant's home never has a web address). `applied` remembers what each lease was
 * last told, so a pass with nothing new sends nothing; a call that fails is sent again on the next pass,
 * unless the host answers that the lease is over (409), which ends the matter for that lease.
 */
export async function enforceWeb(d: {
  blocks: WebBlocks;
  leases: () => WebLease[];
  web: (leaseId: string, on: boolean) => Promise<void>;
  applied: Map<string, boolean>;
  onGrant: (homeId: string) => boolean;
  log?: (m: string) => void;
}): Promise<void> {
  const blocks = new Map(d.blocks.all().map((b) => [b.homeId, b.blocked]));
  if (blocks.size === 0) return;
  for (const l of d.leases()) {
    if (l.stopped || !l.http || !l.homeId) continue;
    const blocked = blocks.get(l.homeId);
    if (blocked === undefined) continue;
    const on = !blocked && !d.onGrant(l.homeId);
    // Never told anything: an unblocked home is on already, so only "off" needs sending.
    const was = d.applied.get(l.leaseId) ?? true;
    if (was === on) continue;
    try {
      await d.web(l.leaseId, on);
      d.applied.set(l.leaseId, on);
      d.log?.(`web ${on ? 'on' : 'off'} for lease ${l.leaseId} (home ${l.homeId})`);
    } catch (e) {
      // The host says the lease is over (409 not_live): nothing to turn off, and nothing to try again.
      if ((e as { status?: unknown } | null)?.status === 409) {
        d.applied.set(l.leaseId, on);
        continue;
      }
      d.log?.(`web ${on ? 'on' : 'off'} for lease ${l.leaseId} failed, will try again: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
