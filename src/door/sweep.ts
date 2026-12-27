// The daily sweep: the door's wallet keeps a float and sends the rest to the operator's address.
import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { BUILDER_CODE_SUFFIX } from '../x402/builder-code.js';
import { BASE_USDC } from '../x402/seller.js';
import { receiptSucceeded } from '../tx-receipt.js';
import type { SweepCore } from './core-shadow.js';
import { errorReason } from './redact.js';

/** The largest number a line may carry. */
const TOP = (1n << 64n) - 1n;

/**
 * Kind 9 of charter-core (core/src/rules/sweep.rt, core/specs/Sweep.antt). `send`: the amount to sweep, this number and no
 * other. `nothing`: the balance is at or under the float and the reserve. `too_big`: the float and the reserve together, or
 * a number, past what a line can carry.
 */
export type SweepAnswer = { send: bigint } | { no: 'nothing' | 'too_big' };

/** The rule: the balance less the float (`keep`) and what is owed (`reserve`), when that is more than 0. Every number in micro-USDC. */
export function sweepAmount(balance: bigint, keep: bigint, reserve: bigint): SweepAnswer {
  if (![balance, keep, reserve].every((n) => n >= 0n && n <= TOP) || keep + reserve > TOP) return { no: 'too_big' };
  return balance > keep + reserve ? { send: balance - keep - reserve } : { no: 'nothing' };
}

/** The answer as charter-core writes it, after its kind and id: `send 25000000`, `no nothing`. */
export const sweepAnswerText = (a: SweepAnswer): string => ('send' in a ? `send ${a.send}` : `no ${a.no}`);

export interface SweepDeps {
  /** The wallet's free USDC (channel deposits are already out of it). */
  balance: () => Promise<bigint>;
  /** Sends USDC and resolves with the hash once the transaction succeeded. */
  transfer: (to: `0x${string}`, amount: bigint) => Promise<`0x${string}`>;
  keep: bigint;
  to: `0x${string}`;
  log: (s: string) => void;
  alert: (s: string) => Promise<void>;
  /** Run before each sweep. A throw is alerted and the sweep still runs. */
  before?: () => Promise<void>;
  /** Added to `keep` each time: money owed that must stay in the wallet. */
  reserve?: () => bigint;
  /**
   * CHARTER_CORE_SWEEP, kind 9 of charter-core. Unset: the amount is the door's own rule (`sweepAmount`) as before. In shadow
   * the program is also told each decision. In charge the sweep is sent only on the program's yes to the door's own `send`;
   * with none nothing is sent, it alerts, and the next sweep asks again.
   */
  core?: SweepCore;
}

/**
 * Sends `balance - keep - reserve` when that is positive (`sweepAmount`). Returns the transaction hash, or null when nothing was
 * sent or the sweep failed (after an alert). In charge (kind 9) the program's yes comes between the amount and the transfer,
 * for that amount, and the balance is read again after it: lower than the one asked about, nothing is sent.
 */
export async function sweepOnce(d: SweepDeps): Promise<`0x${string}` | null> {
  if (d.before) {
    try {
      await d.before();
    } catch (e) {
      await d.alert(`referral payout run failed: ${errorReason(e)}`).catch(() => undefined);
    }
  }
  try {
    const balance = await d.balance();
    const reserve = d.reserve?.() ?? 0n;
    const ours = sweepAmount(balance, d.keep, reserve);
    // In shadow the program is told; in charge a sweep of nothing needs no yes.
    if (!d.core?.inCharge) d.core?.ask(d.to, balance, d.keep, reserve, ours);
    if (d.core && 'no' in ours && ours.no === 'too_big') {
      await d.alert(`sweep: past 64 bits or below 0: balance ${balance}, float ${d.keep}, owed ${reserve}; ${d.core.inCharge ? 'nothing sent' : 'charter-core was not asked, and the door sweeps by its own arithmetic'}. Check CHARTER_SWEEP_KEEP`).catch(() => undefined);
    }
    let amount: bigint;
    if (d.core?.inCharge) {
      if (!('send' in ours)) return null;
      amount = ours.send;
      if (!(await d.core.decide(d.to, balance, d.keep, reserve, ours))) {
        await d.alert(`sweep held: charter-core gave no yes to ${amount} micro-USDC to ${d.to}; tried again at the next sweep`).catch(() => undefined);
        return null;
      }
      // The program may have taken seconds, and host deposits leave the same wallet: the yes is for the balance it was asked about.
      let fresh: bigint;
      try {
        fresh = await d.balance();
      } catch (e) {
        await d.alert(`sweep held: the balance could not be read again after charter-core answered (${errorReason(e)}); nothing sent, tried again at the next sweep`).catch(() => undefined);
        return null;
      }
      if (fresh < balance) {
        await d.alert(`sweep held: the balance fell from ${balance} to ${fresh} micro-USDC while charter-core was asked; nothing sent, tried again at the next sweep`).catch(() => undefined);
        return null;
      }
    } else {
      // As before kind 9 existed, with no limit of 64 bits: the same number as `ours` wherever that is one.
      amount = balance - d.keep - reserve;
      if (amount <= 0n) return null;
    }
    const hash = await d.transfer(d.to, amount);
    d.log(`sweep: ${amount} micro-USDC to ${d.to}, tx ${hash}`);
    return hash;
  } catch (e) {
    await d.alert(`sweep failed: ${errorReason(e)}`).catch(() => undefined);
    return null;
  }
}

/** Sweeps, by `sweep` when its owner has a guard around it, now and then every `everyMs`. Returns the stop function. */
export function startSweep(d: SweepDeps, everyMs = 86_400_000, sweep: () => Promise<unknown> = () => sweepOnce(d)): () => void {
  void sweep();
  const timer = setInterval(() => void sweep(), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

/** USDC balance and transfer on Base for the door payer key. Gas is paid in ETH from the same address. */
export function baseUsdcWallet(rpcUrl: string, key: `0x${string}`): Pick<SweepDeps, 'balance' | 'transfer'> {
  const transport = http(rpcUrl);
  const pub = createPublicClient({ chain: base, transport });
  const account = privateKeyToAccount(key);
  const wallet = createWalletClient({ chain: base, transport, account, dataSuffix: BUILDER_CODE_SUFFIX });
  return {
    balance: () => pub.readContract({ address: BASE_USDC, abi: ERC20, functionName: 'balanceOf', args: [account.address] }),
    async transfer(to, amount) {
      const hash = await wallet.writeContract({ address: BASE_USDC, abi: ERC20, functionName: 'transfer', args: [to, amount] });
      const receipt = await pub.waitForTransactionReceipt({ hash });
      if (!receiptSucceeded(hash, receipt)) throw new Error(`transaction ${hash} reverted`);
      return hash;
    },
  };
}
