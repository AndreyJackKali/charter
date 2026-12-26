import type {
  Action,
  ActionResult,
  HandlerCallback,
  IAgentRuntime,
  Plugin,
} from "@elizaos/core";
import {
  capEnv,
  cheapestHomeOffer,
  checkCaps,
  cliRunner,
  readCap,
  usdcToMicro,
  type CharterRunner,
  type OffersView,
  type SpendCaps,
} from "./charter.js";

export { CHARTER_MCP } from "./charter.js";
export type { CharterRunner } from "./charter.js";

const LEASE_ID_RE = /^[0-9a-f]{32}$/;

function capsOf(runtime: IAgentRuntime): SpendCaps | null {
  const perActionUsdc = readCap(runtime.getSetting("CHARTER_MAX_SPEND_PER_ACTION_USDC"));
  const perDayUsdc = readCap(runtime.getSetting("CHARTER_MAX_SPEND_PER_DAY_USDC"));
  if (perActionUsdc === null || perDayUsdc === null) return null;
  return { perActionUsdc, perDayUsdc };
}

function keyFileEnv(runtime: IAgentRuntime): Record<string, string> {
  const keyFile = runtime.getSetting("CHARTER_MCP_KEY_FILE");
  return typeof keyFile === "string" && keyFile ? { CHARTER_MCP_KEY_FILE: keyFile } : {};
}

async function refuse(
  callback: HandlerCallback | undefined,
  action: string,
  message: string,
): Promise<ActionResult> {
  const text = `Refused: ${message}`;
  await callback?.({ text, actions: [action] });
  return { success: false, text, error: message };
}

/**
 * A paid command failed without proving nothing was paid (a timeout can
 * kill charter-mcp while its payment is in flight). This is not a
 * refusal: retrying blind could pay twice, so say to check first.
 */
async function unknownOutcome(
  callback: HandlerCallback | undefined,
  action: string,
  message: string,
): Promise<ActionResult> {
  const text = `Outcome unknown: the paid command did not confirm, and it may already have paid. Check the lease and today's spend before retrying; do not pay again on this signal alone. (${message})`;
  await callback?.({ text, actions: [action] });
  return { success: false, text, error: message };
}

/**
 * True only for the exact refusal shapes charter-mcp itself generates
 * before signing (its cap, day-cap, spend-book, and door-refusal
 * messages), plus this plugin's own not-started refusal. A bare
 * "nothing was paid" substring is not proof: door/host error text is
 * passed through in messages, and text that merely contains the phrase
 * must stay outcome-unknown so a retry cannot pay twice. charter-mcp's
 * CLI answers carry no structured error code to key on instead.
 */
const PROVED_UNPAID = [
  /^one interval costs [\d.]+ USDC, over this server's cap of [\d.]+(?: USDC)?(?: \(CHARTER_MAX_USDC_PER_HOUR\))?\. Nothing was paid\.$/,
  /^the day's cap is reached: [\d.]+ of [\d.]+ USDC spent today \(UTC\) and this call costs [\d.]+\. The operator raises it with CHARTER_MAX_USDC_PER_DAY\.$/,
  /^the (?:rent|payment) was refused: [\s\S]*\. A refused call never settles, so nothing was charged\.(?: The lease [0-9a-f]{32} exists unpaid and lapses by itself in 90 seconds\.)?$/,
  /^GET \/v1\/offers answered \d+: cannot read the price, nothing paid$/,
  /^the door states no usable price \([\s\S]*\); nothing was paid$/,
  /^no machine on sale [\s\S]* right now \([\s\S]*\)\. Try again later; nothing was paid\.$/,
  /^the lease is over \([\s\S]*?\); nothing to extend and nothing was paid\. A home opens again with the same keys\.$/,
  /^the spend book [\s\S]+ is locked by another server; nothing was paid\. Try again\.$/,
  /^could not find npm's npx-cli\.js beside Node or on PATH; charter-mcp was not started$/,
];

function provedUnpaid(message: string): boolean {
  return PROVED_UNPAID.some((shape) => shape.test(message));
}

/**
 * A paid answer counts as done only when it names the lease, a plain
 * paid amount no dearer than the ceiling that was checked, and the
 * paid-through time. Anything else may already have paid, so it is
 * outcome-unknown, never a success with undefined fields.
 */
function paidAnswerOk(
  doc: Record<string, unknown>,
  ceilingUsdc: number | string,
): boolean {
  const paidMicro =
    typeof doc.paidUsdc === "string" ? usdcToMicro(doc.paidUsdc) : null;
  const ceilingMicro = usdcToMicro(ceilingUsdc);
  return (
    typeof doc.leaseId === "string" &&
    LEASE_ID_RE.test(doc.leaseId) &&
    paidMicro !== null &&
    paidMicro > 0n &&
    ceilingMicro !== null &&
    paidMicro <= ceilingMicro &&
    typeof doc.paidThrough === "string" &&
    doc.paidThrough.length > 0
  );
}

async function paidFailure(
  callback: HandlerCallback | undefined,
  action: string,
  e: unknown,
): Promise<ActionResult> {
  const message = e instanceof Error ? e.message : String(e);
  return provedUnpaid(message)
    ? refuse(callback, action, message)
    : unknownOutcome(callback, action, message);
}

async function done(
  callback: HandlerCallback | undefined,
  action: string,
  text: string,
  data: Record<string, unknown>,
): Promise<ActionResult> {
  await callback?.({ text, actions: [action] });
  return {
    success: true,
    text,
    userFacingText: text,
    verifiedUserFacing: true,
    data: data as ActionResult["data"],
  };
}

export function createCharterPlugin(runner: CharterRunner = cliRunner): Plugin {
  // Paid actions run one at a time in this plugin, so two parallel
  // rent/extend calls cannot both check the same spent-today figure and
  // then both pay. charter-mcp's locked spend book is the backstop.
  let paidChain: Promise<void> = Promise.resolve();
  function serializePaid<T>(fn: () => Promise<T>): Promise<T> {
    const run = paidChain.then(fn, fn);
    paidChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const readOffers: Action = {
    name: "CHARTER_READ_OFFERS",
    similes: ["CHARTER_OFFERS", "LIST_CHARTER_HOMES", "CHECK_CHARTER_PRICES"],
    description:
      "Free. Read the Charter homes on sale now: price per hour in USDC, size, home slots free, and the host's record. Call this before renting so the price is known before any payment.",
    examples: [
      [
        {
          name: "{{user1}}",
          content: { text: "What Charter homes are on sale and what do they cost?", actions: ["CHARTER_READ_OFFERS"] },
        },
        {
          name: "{{agent}}",
          content: { text: "One home offer at 0.012 USDC per hour, 3 slots free.", actions: [] },
        },
      ],
    ],
    validate: async () => true,
    handler: async (runtime, _message, _state, _options, callback) => {
      try {
        const view = (await runner.run(["offers"], keyFileEnv(runtime))) as unknown as OffersView;
        const cheapest = cheapestHomeOffer(view);
        const text = cheapest
          ? `${view.offers.length} offer(s) on sale; cheapest home ${cheapest.usdcPerInterval} USDC per ${cheapest.intervalSeconds / 3600} hour interval, ${cheapest.home?.free} slot(s) free. Spent today: ${view.spentTodayUsdc} USDC.`
          : `No home offer with a free slot right now. Spent today: ${view.spentTodayUsdc} USDC.`;
        return done(callback, "CHARTER_READ_OFFERS", text, { offers: view.offers, spentTodayUsdc: view.spentTodayUsdc });
      } catch (e) {
        return refuse(callback, "CHARTER_READ_OFFERS", e instanceof Error ? e.message : String(e));
      }
    },
  };

  const rentHome: Action = {
    name: "CHARTER_RENT_HOME",
    similes: ["RENT_CHARTER_HOME", "BOOK_CHARTER_HOME", "OPEN_CHARTER_HOME"],
    description:
      "PAID. Rent a Charter Linux home for one hour, paying in USDC on Base through charter-mcp. Reads the offers first and refuses before any payment when the price breaks the per-action or daily spend cap from the agent's settings, or when no cap is set. The SSH public key file comes from the CHARTER_SSH_PUBLIC_KEY_FILE setting; never a private key.",
    examples: [
      [
        {
          name: "{{user1}}",
          content: { text: "Rent me a Charter home for an hour.", actions: ["CHARTER_RENT_HOME"] },
        },
        {
          name: "{{agent}}",
          content: { text: "Rented a home for 0.012 USDC. Lease id and transaction are in the result.", actions: [] },
        },
      ],
    ],
    validate: async (runtime) => capsOf(runtime) !== null,
    handler: async (runtime, _message, _state, _options, callback) => {
      const caps = capsOf(runtime);
      if (caps === null) {
        return refuse(
          callback,
          "CHARTER_RENT_HOME",
          "no spend cap is set (CHARTER_MAX_SPEND_PER_ACTION_USDC and CHARTER_MAX_SPEND_PER_DAY_USDC); nothing was paid",
        );
      }
      const keyFile = runtime.getSetting("CHARTER_SSH_PUBLIC_KEY_FILE");
      if (typeof keyFile !== "string" || !keyFile.endsWith(".pub")) {
        return refuse(
          callback,
          "CHARTER_RENT_HOME",
          "CHARTER_SSH_PUBLIC_KEY_FILE must name an SSH public key file ending in .pub; nothing was paid",
        );
      }
      return serializePaid(async () => {
        try {
          const env = { ...keyFileEnv(runtime), ...capEnv(caps) };
          const view = (await runner.run(["offers"], env)) as unknown as OffersView;
          const cheapest = cheapestHomeOffer(view, true);
          if (cheapest === null) {
            return refuse(
              callback,
              "CHARTER_RENT_HOME",
              "no one-hour home offer with a free slot right now; nothing was paid",
            );
          }
          checkCaps(cheapest.usdcPerInterval, view.spentTodayUsdc, caps);
          let rented: Record<string, unknown>;
          try {
            rented = await runner.run(["rent-home", keyFile], {
              ...env,
              ...capEnv(caps, cheapest.usdcPerInterval),
            });
          } catch (e) {
            return paidFailure(callback, "CHARTER_RENT_HOME", e);
          }
          if (!paidAnswerOk(rented, cheapest.usdcPerInterval)) {
            return unknownOutcome(
              callback,
              "CHARTER_RENT_HOME",
              "charter-mcp did not confirm a lease paid at or under the checked price",
            );
          }
          const text = `Rented a Charter home: lease ${String(rented.leaseId)}, paid ${String(rented.paidUsdc)} USDC, paid through ${String(rented.paidThrough)}${rented.tx ? `, Base tx ${String(rented.tx)}` : ""}. Read the lease for its SSH address.`;
          return done(callback, "CHARTER_RENT_HOME", text, rented);
        } catch (e) {
          return refuse(callback, "CHARTER_RENT_HOME", e instanceof Error ? e.message : String(e));
        }
      });
    },
  };

  const extendHome: Action = {
    name: "CHARTER_EXTEND_HOME",
    similes: ["EXTEND_CHARTER_HOME", "RENEW_CHARTER_HOME", "PAY_CHARTER_HOUR"],
    description:
      "PAID. Extend a running Charter home lease by one hour, paying in USDC on Base through charter-mcp. Refuses before any payment when the price breaks the per-action or daily spend cap from the agent's settings, or when no cap is set. Needs the 32 hex character leaseId the rent returned.",
    parameters: [
      {
        name: "leaseId",
        description: "The 32 hex character leaseId of the running home",
        required: true,
        schema: { type: "string" },
      },
    ],
    examples: [
      [
        {
          name: "{{user1}}",
          content: { text: "Extend my Charter home by one hour.", actions: ["CHARTER_EXTEND_HOME"] },
        },
        {
          name: "{{agent}}",
          content: { text: "Extended by one hour for 0.012 USDC.", actions: [] },
        },
      ],
    ],
    validate: async (runtime) => capsOf(runtime) !== null,
    handler: async (runtime, _message, _state, options, callback) => {
      const caps = capsOf(runtime);
      if (caps === null) {
        return refuse(
          callback,
          "CHARTER_EXTEND_HOME",
          "no spend cap is set (CHARTER_MAX_SPEND_PER_ACTION_USDC and CHARTER_MAX_SPEND_PER_DAY_USDC); nothing was paid",
        );
      }
      const leaseId = (options?.parameters as Record<string, unknown> | undefined)?.leaseId;
      if (typeof leaseId !== "string" || !LEASE_ID_RE.test(leaseId)) {
        return refuse(callback, "CHARTER_EXTEND_HOME", "give the 32 hex character leaseId; nothing was paid");
      }
      return serializePaid(async () => {
        const env = { ...keyFileEnv(runtime), ...capEnv(caps) };
        // charter-mcp checks both caps against the lease's open-time price
        // and its spend book before signing. Current offers only price new rentals.
        let extended: Record<string, unknown>;
        try {
          extended = await runner.run(["extend", leaseId, "1"], env);
        } catch (e) {
          return paidFailure(callback, "CHARTER_EXTEND_HOME", e);
        }
        if (
          extended.hoursPaid !== 1 ||
          extended.leaseId !== leaseId ||
          !paidAnswerOk(extended, caps.perActionUsdc)
        ) {
          return unknownOutcome(
            callback,
            "CHARTER_EXTEND_HOME",
            `charter-mcp did not confirm one paid hour for lease ${leaseId} at or under the per-action cap`,
          );
        }
        const txs = Array.isArray(extended.txs) ? extended.txs : [];
        const text = `Extended lease ${leaseId} by one hour: paid ${String(extended.paidUsdc)} USDC, paid through ${String(extended.paidThrough)}${txs.length ? `, Base tx ${String(txs[0])}` : ""}.`;
        return done(callback, "CHARTER_EXTEND_HOME", text, extended);
      });
    },
  };

  return {
    name: "plugin-charter",
    description:
      "Rent Charter Linux homes by the hour and pay in USDC on Base through charter-mcp, within per-action and daily spend caps from the agent's settings.",
    actions: [readOffers, rentHome, extendHome],
  };
}

export const charterPlugin: Plugin = createCharterPlugin();
export default charterPlugin;
