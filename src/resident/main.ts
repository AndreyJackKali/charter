#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, erc20Abi, http } from 'viem';
import { base } from 'viem/chains';
import { fetchOffers } from '../social/facts.js';
import { loadConfigFiles } from '../social/files.js';
import { geminiModel } from '../social/model.js';
import { hourlyAlertDue, tell } from '../social/publish.js';
import { geminiAllowance, schedule, timedFetch } from '../social/runtime.js';
import { StateStore, type SocialState } from '../social/state.js';
import { runBot, telegramClient } from '../social/telegram.js';
import { BALANCE_TICK_MS, balanceTick } from './balance.js';
import { fetchBounties } from '../social/bounties.js';
import { parseResidentConfig } from './config.js';
import { MoltbookClient } from './moltbook.js';
import { MAX_REPLIES_DAY, commentUrl, scrubber, type ResidentDeps } from './replies.js';
import { ResidentStore, type ResidentState } from './store.js';
import { draftCommand, proactiveTick, readLiveFacts } from './proactive.js';
import { TICK_MS, residentTick } from './tick.js';

/** Moltbook, the door's offers, the Base RPC. */
export const FETCH_TIMEOUT_MS = 30_000;
/** Telegram's getUpdates long-polls for 30 s, so its calls get room past that. */
export const TELEGRAM_FETCH_TIMEOUT_MS = 45_000;
/** Lets the bot write a fresh heartbeat before the first tick, so a restart does not read as a dead kill switch. */
export const FIRST_TICK_DELAY_MS = 60_000;

/** Room for a whole post and its check: both models spend most of their allowance thinking. */
const MAX_TOKENS = 16_384;

const HOUR_MS = 3_600_000;
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

/** The /status answer: live or PAUSED with the halt reason, dry run, replies today, both streaks, last reply, heartbeat, missing settings. */
export function residentStatus(kill: SocialState, s: ResidentState, o: { dryRun: boolean; missing: string[]; now: number }): string {
  const beat = kill.heartbeatAt === undefined ? 'never' : `${Math.round((o.now - kill.heartbeatAt) / 1000)} s ago`;
  const last = s.sent[s.sent.length - 1];
  const lastReply = last ? `${new Date(last.at).toISOString()} ${commentUrl(last.postId, last.replyId)}` : 'none';
  const halt = s.haltedAt === undefined ? '' : ` (halted: ${s.haltReason ?? 'no reason recorded'}, since ${new Date(s.haltedAt).toISOString()})`;
  // A halt on record with a live kill switch: after its pause was seen, /resume was sent and the next tick clears the
  // halt; before that (never announced, or its pause write lost), the next tick pauses.
  const state = kill.paused
    ? 'PAUSED'
    : s.haltedAt === undefined
      ? 'live'
      : s.haltAnnounced && s.haltPauseSeen
        ? 'live (halt clears on the next tick)'
        : 'halt pending (pauses on the next tick)';
  return [
    `charter-resident: ${state}${halt}, DRY_RUN ${o.dryRun ? 'on' : 'off'}`,
    `replies today: ${s.repliesToday} of ${MAX_REPLIES_DAY}`,
    `failed challenges in a row: ${s.verifyFailStreak}`,
    `removed replies in a row: ${s.removedStreak}`,
    `last reply: ${lastReply}`,
    `posts of its own: ${s.posts.length}, comments under others' posts: ${s.outside.filter((r) => r.commentId).length}${s.proactiveEnded ? ` (trial ended ${s.proactiveEnded})` : ''}`,
    `heartbeat: ${beat}`,
    `missing settings: ${o.missing.length ? o.missing.join(', ') : 'none'}`,
  ].join('\n');
}

/** USDC held by `address` on Base, in micro units, read through `rpcUrl`. */
async function readUsdcOnBase(rpcUrl: string, address: string): Promise<bigint> {
  const client = createPublicClient({ chain: base, transport: http(rpcUrl, { timeout: FETCH_TIMEOUT_MS }) });
  return client.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [address as `0x${string}`] });
}

/** Secrets known so far, for the top-level catch. */
const startupSecrets: string[] = [];

/** The message of `e`, cut to 300 characters, with every secret replaced. */
function scrubText(secrets: string[], e: unknown): string {
  return scrubber(secrets)(String((e as Error)?.message ?? e)).slice(0, 300);
}

async function main(): Promise<number> {
  const env = process.env;
  const now = (): number => Date.now();
  const { config, missing } = parseResidentConfig(env, (p) => readFileSync(p, 'utf8'));
  for (const m of missing) console.error(`charter-resident: missing setting: ${m}`);
  // The bot is the kill switch: without its token and chat nothing else may run.
  let token = '';
  try {
    token = readFileSync(env.TELEGRAM_BOT_TOKEN_FILE?.trim() ?? '', 'utf8').trim();
  } catch {
    token = '';
  }
  const chatId = env.TELEGRAM_CHAT_ID?.trim() ?? '';
  // Anything secret a thrown message could carry is cut out of what goes to the log and Telegram.
  const secrets = [config?.moltbookKey, config?.gemini.apiKey, config?.telegram.token, token].filter((v): v is string => !!v);
  startupSecrets.push(...secrets);
  const errText = (e: unknown): string => scrubText(secrets, e);
  if (!token || !chatId) {
    console.error('charter-resident: TELEGRAM_BOT_TOKEN_FILE must name a readable token file and TELEGRAM_CHAT_ID must be set; exiting');
    return 1;
  }

  const stateDir = config?.stateDir ?? (env.STATE_DIR?.trim() || join(homedir(), '.charter', 'resident', 'state'));
  const kill = new StateStore(join(stateDir, 'state.json'), now);
  const store = new ResidentStore(join(stateDir, 'resident.json'), now);
  const tg = telegramClient(token, chatId, timedFetch(TELEGRAM_FETCH_TIMEOUT_MS));
  const dryRun = config?.dryRun ?? env.RESIDENT_DRY_RUN !== '0';
  const status = (): string => {
    try {
      return residentStatus(kill.get(), store.get(), { dryRun, missing, now: now() });
    } catch (e) {
      return `status failed: ${errText(e)}`;
    }
  };

  // `draft`: print drafts and leave. No Telegram, no Moltbook writes, and the running copy's state is not touched.
  if (process.argv[2] === 'draft') {
    if (!config) return 1;
    const fetchFn = timedFetch(FETCH_TIMEOUT_MS);
    await draftCommand(
      {
        cfg: config,
        mb: new MoltbookClient(config.moltbookKey, fetchFn),
        model: geminiModel(config.gemini.apiKey, () => true, undefined, MAX_TOKENS),
        files: () => ({ ...loadConfigFiles(config.configDir), residentFactsMd: readFileSync(join(config.configDir, 'resident-facts.md'), 'utf8') }),
        offers: () => fetchOffers(config.doorUrl, fetchFn),
        bounties: () => fetchBounties(config.doorUrl, fetchFn),
        now,
        live: () => readLiveFacts(config, now()),
      },
      process.argv.slice(3),
      (line) => console.log(line),
    );
    return 0;
  }

  const ac = new AbortController();
  const stop = (): void => ac.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  const bot = runBot({
    tg,
    state: kill,
    x: { delete: async () => Promise.reject(new Error('not available here')) },
    chatId,
    now,
    status,
    signal: ac.signal,
  });

  if (config) {
    const fetchFn = timedFetch(FETCH_TIMEOUT_MS);
    const deps: ResidentDeps = {
      cfg: config,
      mb: new MoltbookClient(config.moltbookKey, fetchFn),
      model: geminiModel(config.gemini.apiKey, geminiAllowance(kill, config.geminiCallsCapDay), undefined, MAX_TOKENS),
      tg,
      kill,
      store,
      // Re-read on every call, so an edit applies on the next tick. resident-facts.md may be absent.
      files: () => {
        let residentFactsMd = '';
        try {
          residentFactsMd = readFileSync(join(config.configDir, 'resident-facts.md'), 'utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        return { ...loadConfigFiles(config.configDir), residentFactsMd };
      },
      offers: () => fetchOffers(config.doorUrl, fetchFn),
      bounties: () => fetchBounties(config.doorUrl, fetchFn),
      now,
    };
    // At most one Telegram alert an hour per loop; an in-memory clock covers a state file that cannot be written.
    const lastAlert = new Map<string, number>();
    const onError = async (loop: string, e: unknown): Promise<void> => {
      const text = `loop error: ${loop}: ${errText(e)}`;
      console.error(`charter-resident: ${text}`);
      const at = now();
      let due: boolean;
      try {
        due = false;
        kill.update((s) => void (due = hourlyAlertDue(s, `loop:${loop}`, at)));
      } catch {
        due = at - (lastAlert.get(loop) ?? 0) >= HOUR_MS;
      }
      if (due) {
        lastAlert.set(loop, at);
        await tell(tg, text);
      }
    };
    // One after the other in one loop, so the two never send at the same time.
    const live = () => readLiveFacts(config, now());
    schedule('resident', TICK_MS, FIRST_TICK_DELAY_MS, async () => {
      await residentTick(deps);
      await proactiveTick({ ...deps, live });
    }, onError, ac.signal);
    schedule(
      'balance',
      BALANCE_TICK_MS,
      FIRST_TICK_DELAY_MS,
      () => balanceTick({ cfg: config, store, tg, offers: deps.offers, readUsdc: (a) => readUsdcOnBase(config.baseRpcUrl, a), now }),
      onError,
      ac.signal,
    );
    console.log(`charter-resident up: DRY_RUN ${dryRun ? 'on' : 'off'}`);
    await tell(tg, `charter-resident started: DRY_RUN ${dryRun ? 'on' : 'off'}`);
  } else {
    console.error('charter-resident: loops idle until the missing settings are set; the bot answers /status');
    await tell(tg, `charter-resident started with loops idle. missing settings: ${missing.join(', ')}`);
  }

  await bot;
  console.log('charter-resident stopped');
  return 0;
}

function isEntry(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(`charter-resident: ${scrubText(startupSecrets, e)}`);
      process.exit(1);
    },
  );
}
