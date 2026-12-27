// For tests: Base as the key program sees it, on this machine. It keeps USDC balances and channels, and carries out what it is sent.
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BATCH_SETTLEMENT_ADDRESS } from '@x402/evm';
import { computeChannelId } from '@x402/evm/batch-settlement/client';
import { decodeFunctionData, encodeFunctionResult, keccak256, numberToHex, parseAbi, parseTransaction, recoverTransactionAddress, type Hex } from 'viem';
import { BASE_USDC } from '../../x402/seller.js';
import type { Channels } from '../pay/test-host.js';

const USDC = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address to, uint256 amount) returns (bool)']);
const CONFIG = '(address payer, address payerAuthorizer, address receiver, address receiverAuthorizer, address token, uint40 withdrawDelay, bytes32 salt)';
const SETTLEMENT = parseAbi([
  `function initiateWithdraw(${CONFIG} config, uint128 amount)`,
  `function finalizeWithdraw(${CONFIG} config)`,
  'function channels(bytes32) view returns (uint128 balance, uint128 totalClaimed)',
  'function pendingWithdrawals(bytes32) view returns (uint128 amount, uint40 initiatedAt)',
]);
const HASH = `0x${'ab'.repeat(32)}` as Hex;
const same = (a: string | null | undefined, b: string): boolean => a?.toLowerCase() === b.toLowerCase();

export interface TestBase {
  url: string;
  channels: Channels;
  withdrawals: Map<string, { amount: bigint; at: number }>;
  balances: Map<string, bigint>;
  /** Every transfer it carried out, in order. */
  transfers: Array<{ to: string; amount: bigint }>;
  /** `hold`: transactions are taken, and their receipts are not there yet. `down`: it answers nothing. */
  mode: 'yes' | 'hold' | 'down';
  close(): void;
}

export async function testBase(): Promise<TestBase> {
  const base: Omit<TestBase, 'url' | 'close'> = { channels: new Map(), withdrawals: new Map(), balances: new Map(), transfers: [], mode: 'yes' };
  let block = 100n;
  const nonces = new Map<string, number>();
  const receipts = new Map<string, object>();

  const call = (to: string, data: Hex): Hex => {
    if (same(to, BASE_USDC)) {
      const { functionName, args } = decodeFunctionData({ abi: USDC, data });
      if (functionName === 'balanceOf') return encodeFunctionResult({ abi: USDC, functionName, result: base.balances.get(args[0].toLowerCase()) ?? 0n });
      return encodeFunctionResult({ abi: USDC, functionName: 'transfer', result: true });
    }
    const { functionName, args } = decodeFunctionData({ abi: SETTLEMENT, data });
    if (functionName === 'channels') return encodeFunctionResult({ abi: SETTLEMENT, functionName, result: base.channels.get(args[0].toLowerCase()) ?? [0n, 0n] });
    if (functionName === 'pendingWithdrawals') {
      const w = base.withdrawals.get(args[0].toLowerCase());
      return encodeFunctionResult({ abi: SETTLEMENT, functionName, result: [w?.amount ?? 0n, w?.at ?? 0] });
    }
    return '0x';
  };

  const run = async (raw: Hex): Promise<Hex> => {
    const tx = parseTransaction(raw);
    const from = (await recoverTransactionAddress({ serializedTransaction: raw as never })).toLowerCase();
    const hash = keccak256(raw);
    if (tx.nonce !== undefined && tx.nonce !== (nonces.get(from) ?? 0)) throw new Error('nonce too low');
    nonces.set(from, (nonces.get(from) ?? 0) + 1);
    if (same(tx.to, BASE_USDC)) {
      const { args } = decodeFunctionData({ abi: USDC, data: tx.data! });
      const [to, amount] = args as [string, bigint];
      base.balances.set(from, (base.balances.get(from) ?? 0n) - amount);
      base.balances.set(to.toLowerCase(), (base.balances.get(to.toLowerCase()) ?? 0n) + amount);
      base.transfers.push({ to: to.toLowerCase(), amount });
    } else if (same(tx.to, BATCH_SETTLEMENT_ADDRESS)) {
      const { functionName, args } = decodeFunctionData({ abi: SETTLEMENT, data: tx.data! });
      const id = computeChannelId(args![0] as never, 'eip155:8453').toLowerCase();
      if (functionName === 'initiateWithdraw') base.withdrawals.set(id, { amount: args[1], at: Math.floor(Date.now() / 1000) });
      if (functionName === 'finalizeWithdraw') {
        const w = base.withdrawals.get(id)!;
        const [balance, claimed] = base.channels.get(id)!;
        const back = w.amount < balance - claimed ? w.amount : balance - claimed;
        base.channels.set(id, [balance - back, claimed]);
        base.balances.set(from, (base.balances.get(from) ?? 0n) + back);
        base.withdrawals.delete(id);
      }
    }
    block++;
    receipts.set(hash, {
      transactionHash: hash, transactionIndex: '0x0', blockHash: HASH, blockNumber: numberToHex(block), from, to: tx.to, status: '0x1', type: '0x2', logs: [], logsBloom: `0x${'0'.repeat(512)}`,
      cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', contractAddress: null,
    });
    return hash;
  };

  const answer = async (method: string, params: unknown[]): Promise<unknown> => {
    switch (method) {
      case 'eth_chainId': return '0x2105';
      case 'eth_blockNumber': return numberToHex(++block);
      case 'eth_getBlockByNumber':
        return { number: numberToHex(block), hash: HASH, parentHash: HASH, timestamp: numberToHex(Math.floor(Date.now() / 1000)), baseFeePerGas: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', transactions: [], size: '0x1', difficulty: '0x0', totalDifficulty: '0x0' };
      case 'eth_maxPriorityFeePerGas': case 'eth_gasPrice': return '0x1';
      case 'eth_estimateGas': return '0x186a0';
      case 'eth_getTransactionCount': return numberToHex(nonces.get(String(params[0]).toLowerCase()) ?? 0);
      case 'eth_call': return call((params[0] as { to: string }).to, (params[0] as { data: Hex }).data);
      case 'eth_sendRawTransaction': return await run(params[0] as Hex);
      case 'eth_getTransactionReceipt': return base.mode === 'hold' ? null : (receipts.get(String(params[0])) ?? null);
      case 'eth_getTransactionByHash': {
        const r = receipts.get(String(params[0])) as { from: string; to: string } | undefined;
        return r ? { hash: params[0], from: r.from, to: r.to, nonce: '0x0', value: '0x0', input: '0x', gas: '0x1', gasPrice: '0x1', type: '0x2', chainId: '0x2105', blockHash: null, blockNumber: null, transactionIndex: null, v: '0x0', r: '0x1', s: '0x1' } : null;
      }
      default: throw new Error(`no ${method} here`);
    }
  };

  const server = createServer((req, res) => {
    void (async () => {
      const parts: Buffer[] = [];
      for await (const p of req) parts.push(p as Buffer);
      if (base.mode === 'down') return void res.writeHead(400).end();
      const { id, method, params = [] } = JSON.parse(Buffer.concat(parts).toString()) as { id: number; method: string; params?: unknown[] };
      const said = await answer(method, params).then((result) => ({ result }), (e: unknown) => ({ error: { code: -32601, message: (e as Error).message } }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...said }));
    })().catch(() => res.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return Object.assign(base, {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
}
