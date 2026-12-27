// For tests: a host as the paying side sees one, with no network. It answers a request with what a door would report of it, and keeps every voucher.
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { PaymentRequirements } from '@x402/core/types';
import type { Offer } from '../../types.js';
import { BASE_USDC } from '../../x402/seller.js';
import type { ReadContract } from './payer.js';

/** What was reported of a host's answer. `lost`: there was none. */
export type Said = { status: number; required?: string; response?: string; body?: string } | { lost: true };

/**
 * What it does with a payment. `pay`: charges it and counts the tick. `silent`: counts it and says nothing of a charge. `fail`: 500, nothing charged. `over`: 409, the lease is
 * done. `lost`: charges it, and the connection drops. `drop`: the same with nothing charged. `keep`: asks again, and says it charged the voucher it was sent.
 * `one:500`, `one:402`, `one:200`: that status, with a charge of 1 micro-USDC and no tick counted.
 */
export type Act = 'pay' | 'silent' | 'fail' | 'over' | 'lost' | 'drop' | 'keep' | 'one:500' | 'one:402' | 'one:200';

/** Base, as far as a channel goes: `[balance, claimed]` by its id. */
export type Channels = Map<string, [balance: bigint, claimed: bigint]>;
export const readerOf = (chain: Channels): ReadContract => async (args) => chain.get(String(args.args?.[0]).toLowerCase()) ?? [0n, 0n];

export const PRICE = 5000n;

export function offerFor(hostId: string, url = 'https://host.example'): Offer {
  return {
    id: 'o1', cpu: 1, memoryMiB: 1024, intervalSeconds: 3600, firstTickGraceSeconds: 90, tickPrice: PRICE, openPrice: 0n, statusPrice: 0n, images: ['charter-job-fetch'],
    hiddenHost: false, hiddenEgress: false, expiresAt: 9_999_999_999_000, hostId, url, payTo: `0x${'3'.repeat(40)}`,
  };
}

interface Voucher { channelId: string; maxClaimableAmount: string; signature: string }

export class StandInHost {
  /** What it does with the next payments, in turn; `pay` when there is none. */
  readonly acts: Act[] = [];
  readonly vouchers: Voucher[] = [];
  readonly deposits: bigint[] = [];
  /** Requests that carried no payment. */
  asked = 0;
  charged = 0n;
  /** A deposit is on the chain once it was sent. */
  lands = true;

  constructor(readonly chain: Channels, private readonly price = PRICE, private readonly payTo = `0x${'3'.repeat(40)}`) {}

  get channel(): string {
    return this.vouchers[0]!.channelId.toLowerCase();
  }

  /** The most it was signed for. */
  get signed(): bigint {
    return this.vouchers.reduce((most, v) => (BigInt(v.maxClaimableAmount) > most ? BigInt(v.maxClaimableAmount) : most), 0n);
  }

  /** It claims on the chain what it was signed for, less `less`. */
  claim(less = 0n): void {
    this.chain.set(this.channel, [this.chain.get(this.channel)?.[0] ?? 0n, this.signed - less]);
  }

  answer(headers: Record<string, string>, body: string): Said {
    const payment = headers['payment-signature'];
    if (payment === undefined) {
      this.asked++;
      return this.ask();
    }
    const { payload } = decodePaymentSignatureHeader(payment) as unknown as { payload: { type: string; voucher: Voucher; deposit?: { amount: string } } };
    this.vouchers.push(payload.voucher);
    if (payload.deposit) {
      this.deposits.push(BigInt(payload.deposit.amount));
      if (this.lands) this.chain.set(this.channel, [(this.chain.get(this.channel)?.[0] ?? 0n) + BigInt(payload.deposit.amount), this.chain.get(this.channel)?.[1] ?? 0n]);
    }
    const act = this.acts.shift() ?? 'pay';
    const { index } = JSON.parse(body) as { index: number };
    const counted = JSON.stringify({ paidIntervals: index + 1, paidThrough: 1_800_000_000_000, duplicate: false });
    if (act === 'fail') return { status: 500, body: '{"error":"boom"}' };
    if (act === 'over') return { status: 409, body: '{"error":"lease_done"}' };
    if (act === 'silent') return { status: 200, body: counted };
    if (act === 'drop') return { lost: true };
    if (act.startsWith('one:')) {
      this.charged += 1n;
      const extra = { chargedAmount: '1', channelState: { chargedCumulativeAmount: String(this.charged) } };
      return { status: Number(act.slice(4)), response: encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra }), body: '{"error":"boom"}' };
    }
    this.charged = BigInt(payload.voucher.maxClaimableAmount);
    if (act === 'lost') return { lost: true };
    if (act === 'keep') return this.ask(payload.voucher);
    const extra = { chargedAmount: String(this.price), channelState: { chargedCumulativeAmount: String(this.charged) } };
    return { status: 200, response: encodePaymentResponseHeader({ success: true, transaction: '', network: 'eip155:8453', extra }), body: counted };
  }

  /** The same as a `fetch`, for a paying side with no key program around it. */
  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const said = this.answer(Object.fromEntries(req.headers), await req.text());
    if ('lost' in said) throw new TypeError('the connection dropped');
    return new Response(said.body ?? null, {
      status: said.status, headers: { ...(said.required ? { 'payment-required': said.required } : {}), ...(said.response ? { 'payment-response': said.response } : {}) },
    });
  };

  private ask(under?: Voucher): Said {
    const state = under && { channelState: { chargedCumulativeAmount: String(this.charged) }, voucherState: { signedMaxClaimable: under.maxClaimableAmount, signature: under.signature } };
    const accepts = [{
      scheme: 'batch-settlement', network: 'eip155:8453', asset: BASE_USDC, amount: String(this.price), payTo: this.payTo, maxTimeoutSeconds: 300,
      extra: { receiverAuthorizer: `0x${'4'.repeat(40)}`, withdrawDelay: 3600, name: 'USD Coin', version: '2', ...state },
    }] as PaymentRequirements[];
    return {
      status: 402, body: '{}',
      required: encodePaymentRequiredHeader({ x402Version: 2, resource: { url: 'https://host.example' }, accepts, ...(under ? { error: 'invalid_batch_settlement_evm_cumulative_amount_mismatch' } : {}) }),
    };
  }
}
