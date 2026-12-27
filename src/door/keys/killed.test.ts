// The key program killed at each step of its work, and started again: what is on the disk at that moment is all that the next one has.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAPITAL_FILE } from '../capital.js';
import { PRICE } from '../pay/test-host.js';
import { readEvents } from './events.js';
import { startKeys, type KeyProgram } from './server.js';
import { ask, doorSide, HOST, KEY, LEASE, type DoorSide } from './test-door.js';

const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
const DEPOSIT = 500_000n;

/** A program of its own, which ends right before its `at`th write from now on, or from its start on. */
async function child(d: DoorSide, at: number, from: 'now' | 'start'): Promise<{ p: ChildProcess; ended: Promise<unknown> }> {
  const p = spawn(process.execPath, ['--import', 'tsx', new URL('./test-killed.ts', import.meta.url).pathname], {
    env: { PATH: process.env.PATH, ...d.env, ...(from === 'start' ? { CHARTER_KILL_AT: String(at) } : {}) }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ended = once(p, 'exit');
  await Promise.race([once(p, 'message'), ended]);
  if (from === 'now') {
    p.send(at);
    await once(p, 'message');
  }
  return { p, ended };
}

/** Does `work` with a program that is killed at its first write, then its second, and so on until one lives to the end of it. `then` looks at what the next one makes of it. */
async function atEach(t: TestContext, from: 'now' | 'start', o: { before: (d: DoorSide) => Promise<void> | void; work: (d: DoorSide) => Promise<unknown>; then: (d: DoorSide, at: number, keys: () => Promise<KeyProgram>) => Promise<void> }): Promise<number> {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  for (let at = 1; ; at++) {
    assert.ok(at < 150, 'it comes to an end');
    const d = await doorSide();
    let keys: KeyProgram | undefined;
    const again = async (): Promise<KeyProgram> => (await keys?.stop(), (keys = await startKeys(d.env, KEY)));
    try {
      await o.before(d);
      const { p, ended } = await child(d, at, from);
      // A question that the program did not live to answer ends with its connection.
      const lived = await Promise.race([o.work(d).then(() => true, () => false), ended.then(() => false)]);
      const died = !lived || p.exitCode !== null || p.signalCode !== null;
      if (lived) p.kill('SIGKILL');
      await ended;
      await o.then(d, at, again);
      if (!died) return at - 1;
    } finally {
      await keys?.stop();
      d.close();
    }
  }
}
const until = async (is: () => boolean): Promise<void> => {
  while (!is()) await new Promise((r) => setTimeout(r, 5));
};
const inOrder = (d: DoorSide): string[] => {
  const { events } = readEvents(d.data);
  assert.deepEqual(events.map((e) => e.n), events.map((_, i) => i + 1));
  return events.map((e) => e.kind);
};
const counted = (d: DoorSide): bigint => (existsSync(join(d.data, CAPITAL_FILE)) ? BigInt((JSON.parse(readFileSync(join(d.data, CAPITAL_FILE), 'utf8')) as Record<string, string>)[HOST] ?? 0) : 0n);

test('killed at each step of a tick, then started again: no tick has two prices', { timeout: 300_000 }, async (t) => {
  let released = 0;
  /** What the door has booked, by index: an answer that it gets again is booked once. */
  const booked = new Map<number, bigint>();
  const steps = await atEach(t, 'now', {
    before: (d) => {
      booked.clear();
      d.writeHosts([{ hostId: HOST }]);
      d.writeLeases([{ leaseId: LEASE }]);
    },
    work: async (d) => {
      const seen = (n: object): void => {
        // What the host is sent is in the books already.
        if (d.hostOf(HOST).deposits.length > 0 && 'send' in n) assert.ok(counted(d) >= DEPOSIT && inOrder(d).includes('deposit_signed'));
      };
      booked.set(0, BigInt((await d.tick({}, [], seen)).cost));
      d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }]);
      booked.set(1, BigInt((await d.tick({ index: 1 }, ['fail'], seen)).cost));
      booked.set(1, BigInt((await d.tick({ index: 1 }, [], seen)).cost));
    },
    then: async (d, at, start) => {
      await start();
      const { nextIndex } = (JSON.parse(readFileSync(join(d.data, 'door-ledger.json'), 'utf8')) as Array<{ nextIndex: number }>)[0]!;
      const host = d.hostOf(HOST);
      host.acts.length = 0;
      // The door asks for the same tick again, as often as it likes, also after one more start.
      const refused: Array<string | undefined> = [];
      for (let i = 0; i < 3; i++) {
        const done = await d.tick({ index: nextIndex });
        const cost = BigInt(done.cost);
        assert.ok(cost === (booked.get(nextIndex) || cost), `${at}: ${cost} after ${booked.get(nextIndex)}`);
        booked.set(nextIndex, cost);
        refused.push(done.refused);
        if (i === 1) await start();
      }
      assert.ok(host.signed <= BigInt(nextIndex + 1) * PRICE, `${at}: signed ${host.signed} for ${nextIndex + 1} ticks`);
      if (host.vouchers.length === 0) {
        // It was signed and counted, and nobody can say that it did not leave: no second one is signed while the first may still land.
        assert.deepEqual(refused, ['capital_cap', 'capital_cap', 'capital_cap'], `${at}`);
        assert.equal(counted(d), DEPOSIT, `${at}`);
        // Once it cannot land any more it is released, and the tick is paid.
        const pin = join(d.data, 'host-channels', HOST, 'pin.json');
        const kept = JSON.parse(readFileSync(pin, 'utf8')) as { validBefore: number };
        await (await start()).paying.reap();
        assert.equal(counted(d), DEPOSIT, `${at}: it may still land`);
        writeFileSync(pin, JSON.stringify({ ...kept, validBefore: kept.validBefore - 3600 }));
        const { paying } = await start();
        await paying.reap();
        assert.equal(counted(d), DEPOSIT, `${at}: one round is not enough`);
        await paying.reap();
        assert.equal(counted(d), 0n, `${at}`);
        assert.equal((await d.tick({ index: nextIndex })).cost, String(PRICE), `${at}`);
        released++;
        return;
      }
      host.claim();
      await start();
      const told = readEvents(d.data).events.reduce((sum, e) => (e.kind === 'claimed_unbooked' ? sum + BigInt(e.amount) : sum), 0n);
      assert.equal([...booked.values()].reduce((a, b) => a + b, 0n) + told, host.signed, `${at}: what the host can claim is booked, once`);
      assert.ok(counted(d) >= host.deposits.reduce((a, b) => a + b, 0n), `${at}: every deposit that was sent is counted`);
    },
  });
  assert.ok(steps > 15, `${steps} steps`);
  assert.ok(released > 0, 'one of the steps is between the signing of a deposit and its sending');
});

test('killed at each step of a tick that the host counts, which claims before the next start: it answers for none of it', { timeout: 300_000 }, async (t) => {
  let sent = 0;
  const booked = new Map<number, bigint>();
  await atEach(t, 'now', {
    before: (d) => {
      booked.clear();
      d.writeHosts([{ hostId: HOST }]);
      d.writeLeases([{ leaseId: LEASE }]);
    },
    work: async (d) => {
      booked.set(0, BigInt((await d.tick({})).cost));
      d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }]);
      booked.set(1, BigInt((await d.tick({ index: 1 })).cost));
    },
    then: async (d, at, start) => {
      const host = d.hostOf(HOST);
      if (host.vouchers.length === 0) return;
      host.claim();
      await start();
      await start();
      assert.ok(!inOrder(d).includes('claimed_unbooked'), `${at}`);
      // What the door did not hear of, it asks for again, and books it once.
      for (let index = 0; BigInt(index) * PRICE < host.signed; index++) {
        if (booked.has(index)) continue;
        sent++;
        for (let i = 0; i < 2; i++) booked.set(index, BigInt((await d.tick({ index })).cost) || booked.get(index)!);
      }
      assert.equal([...booked.values()].reduce((a, b) => a + b, 0n), host.signed, `${at}`);
      host.claim();
      await start();
      assert.ok(!inOrder(d).includes('claimed_unbooked'), `${at}`);
    },
  });
  assert.ok(sent > 0, 'one of the steps is between the sending of a tick and its answer');
});

test('killed at each step of a tick that the host counts with no word of a charge: it is booked once, by its answer or by the claim', { timeout: 300_000 }, async (t) => {
  let answered = 0;
  await atEach(t, 'now', {
    before: async (d) => {
      d.writeHosts([{ hostId: HOST }]);
      d.writeLeases([{ leaseId: LEASE }]);
      const keys = await startKeys(d.env, KEY);
      await d.tick({});
      await keys.stop();
      d.writeLeases([{ leaseId: LEASE, nextIndex: 1 }]);
    },
    work: (d) => d.tick({ index: 1 }, ['silent']),
    then: async (d, at, start) => {
      const host = d.hostOf(HOST);
      host.acts.length = 0;
      if (host.signed === PRICE) return;
      host.claim();
      await start();
      const done = await d.tick({ index: 1 });
      assert.deepEqual(await d.tick({ index: 1 }), done, `${at}`);
      if (done.result) answered++;
      host.claim();
      await start();
      const told = readEvents(d.data).events.reduce((sum, e) => (e.kind === 'claimed_unbooked' ? sum + BigInt(e.amount) : sum), 0n);
      // A tick that the host counted is in the door's ledger with its price.
      assert.equal((done.result ? PRICE : BigInt(done.cost)) + told, PRICE, `${at}`);
    },
  });
  assert.ok(answered > 1, 'the kept answer is given again after a kill');
});

test('killed at each step of a payout, then started again: no payout goes out twice', { timeout: 300_000 }, async (t) => {
  const steps = await atEach(t, 'now', {
    before: (d) => {
      d.writeHosts([]);
      d.writeLeases([]);
      d.writeReferrers({ [A]: { earned: 300_000n }, [B]: { earned: 200_000n } });
    },
    work: async (d) => {
      await ask(d.socket, 'POST', '/v1/payouts', {});
      await until(() => (readFileSync(join(d.data, 'referral-payouts.jsonl'), 'utf8').match(/"sent"/g) ?? []).length === 2).catch(() => new Promise((r) => setTimeout(r, 1000)));
    },
    then: async (d, at, start) => {
      for (let i = 0; i < 2; i++) {
        const { paying } = await start();
        await paying.payouts();
        await paying.payouts();
      }
      const sent = (to: string): bigint[] => d.base.transfers.filter((x) => x.to === to).map((x) => x.amount);
      const kinds = inOrder(d);
      for (const [to, owed] of [[A, 300_000n], [B, 200_000n]] as const) {
        // Sent once; or written down as open and not sent, and then held for the operator.
        assert.ok(sent(to).length === 1 || kinds.includes('payout_held'), `${at}: ${sent(to).length} to ${to}`);
        assert.deepEqual(sent(to), sent(to).length ? [owed] : [], `${at}`);
      }
    },
  });
  assert.ok(steps > 10, `${steps} steps`);
});

test('killed at each step of a reap, then started again: what comes back is taken from the books once', { timeout: 300_000 }, async (t) => {
  const long = Date.now() - 8 * 86_400_000;
  for (const stage of ['asked', 'finalized'] as const) {
    let deposits = 0n;
    const steps = await atEach(t, 'now', {
      before: async (d) => {
        d.writeHosts([{ hostId: HOST }]);
        d.writeLeases([{ leaseId: LEASE }]);
        let keys = await startKeys(d.env, KEY);
        await d.tick({});
        await keys.stop();
        d.writeHosts([{ hostId: HOST, at: long }]);
        d.writeLeases([{ leaseId: LEASE, nextIndex: 1, at: long }]);
        deposits = d.hostOf(HOST).deposits.reduce((a, b) => a + b, 0n);
        if (stage === 'asked') return;
        keys = await startKeys(d.env, KEY);
        await keys.paying.reap();
        await keys.stop();
        d.base.withdrawals.get(d.hostOf(HOST).channel)!.at -= 7200;
      },
      work: (d) => ask(d.socket, 'POST', '/v1/reap', { due: [HOST] }),
      then: async (d, at, start) => {
        const channel = d.hostOf(HOST).channel;
        const keys = await start();
        await keys.paying.reap();
        if (d.base.withdrawals.has(channel)) {
          assert.equal(d.base.withdrawals.get(channel)!.amount, deposits - PRICE, `${at}`);
          assert.equal(counted(d), deposits, `${at}: nothing is released before it is back`);
          assert.deepEqual(await keys.paying.payer.withdrawing(HOST), [channel], `${at}: nothing more is paid into it`);
          d.base.withdrawals.get(channel)!.at -= 7200;
        }
        await keys.paying.reap();
        await keys.paying.reap();
        assert.deepEqual(d.base.channels.get(channel), [PRICE, 0n], `${at}: what the host is owed stays`);
        assert.equal(keys.paying.locked(HOST), 0n, `${at}`);
        assert.equal(counted(d), PRICE, `${at}: released once`);
        assert.deepEqual(await keys.paying.payer.withdrawing(HOST), [], `${at}`);
      },
    });
    assert.ok(steps >= 2, `${stage}: ${steps} steps`);
  }
});

test('killed at each step of a start that finds a claim: it is written down once', { timeout: 300_000 }, async (t) => {
  await atEach(t, 'start', {
    before: async (d) => {
      d.writeHosts([{ hostId: HOST }]);
      d.writeLeases([{ leaseId: LEASE }, { leaseId: '2'.repeat(32) }]);
      const keys = await startKeys(d.env, KEY);
      await d.tick({});
      await d.tick({ leaseId: '2'.repeat(32) }, ['fail']);
      await keys.stop();
      d.hostOf(HOST).claim();
    },
    work: (d) => ask(d.socket, 'GET', '/v1/who'),
    then: async (d, at, start) => {
      await start();
      await start();
      assert.deepEqual(inOrder(d), ['deposit_signed', 'claimed_unbooked'], `${at}`);
      assert.ok(!readdirSync(d.data).includes('door-ledger.json.hostloss'), "the door's records are the door's");
    },
  });
});
