import assert from "node:assert/strict";
import { test } from "node:test";
import type { IAgentRuntime, Memory } from "@elizaos/core";
import { createCharterPlugin } from "../index.js";
import { npxLauncher, type CharterRunner } from "../charter.js";

const LEASE_ID = "0123456789abcdef0123456789abcdef";

function fakeRuntime(settings: Record<string, unknown>): IAgentRuntime {
  return {
    getSetting: (key: string) => settings[key] ?? null,
  } as unknown as IAgentRuntime;
}

const message = { content: { text: "rent a home" } } as unknown as Memory;

interface Call {
  args: string[];
  env: Record<string, string>;
}

/** A fake door: canned charter-mcp answers, no network, no payment. */
function fakeRunner(overrides: Record<string, Record<string, unknown>> = {}) {
  const calls: Call[] = [];
  const answers: Record<string, Record<string, unknown>> = {
    offers: {
      offers: [
        {
          offerId: "host:main",
          usdcPerInterval: "0.012",
          intervalSeconds: 3600,
          home: { slots: 6, free: 3 },
        },
      ],
      spentTodayUsdc: "0",
    },
    "rent-home": {
      leaseId: LEASE_ID,
      paidUsdc: "0.012",
      paidThrough: "2026-12-15T12:00:00Z",
      tx: "0xabc",
    },
    extend: {
      leaseId: LEASE_ID,
      hoursPaid: 1,
      paidUsdc: "0.012",
      paidThrough: "2026-12-15T13:00:00Z",
      txs: ["0xdef"],
    },
    ...overrides,
  };
  const runner: CharterRunner = {
    async run(args, env) {
      calls.push({ args, env });
      const answer = answers[args[0] as string];
      if (!answer) throw new Error(`unexpected command ${args[0]}`);
      return answer;
    },
  };
  return { runner, calls };
}

const CAPS = {
  CHARTER_MAX_SPEND_PER_ACTION_USDC: 0.02,
  CHARTER_MAX_SPEND_PER_DAY_USDC: 0.5,
  CHARTER_SSH_PUBLIC_KEY_FILE: "/home/agent/.ssh/charter_home.pub",
};

function action(name: string, runner: CharterRunner) {
  const found = createCharterPlugin(runner).actions?.find((a) => a.name === name);
  assert.ok(found, `action ${name} exists`);
  return found;
}

test("read offers is free and reports the cheapest home", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_READ_OFFERS", runner).handler(
    fakeRuntime({}),
    message,
  );
  assert.equal(result.success, true);
  assert.match(result.text ?? "", /0\.012 USDC/);
  assert.deepEqual(calls.map((c) => c.args), [["offers"]]);
});

test("rent refuses before payment when no cap is set", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({ CHARTER_SSH_PUBLIC_KEY_FILE: CAPS.CHARTER_SSH_PUBLIC_KEY_FILE }),
    message,
  );
  assert.equal(result.success, false);
  assert.equal(calls.length, 0, "no charter-mcp command ran at all");
});

test("rent refuses before payment when the price breaks the per-action cap", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({ ...CAPS, CHARTER_MAX_SPEND_PER_ACTION_USDC: 0.01 }),
    message,
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /per-action cap/);
  assert.deepEqual(calls.map((c) => c.args[0]), ["offers"], "only the free read ran");
});

test("rent refuses before payment when the daily cap would break", async () => {
  const { runner, calls } = fakeRunner({
    offers: {
      offers: [
        {
          offerId: "host:main",
          usdcPerInterval: "0.012",
          intervalSeconds: 3600,
          home: { slots: 6, free: 3 },
        },
      ],
      spentTodayUsdc: "0.495",
    },
  });
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /daily cap/);
  assert.deepEqual(calls.map((c) => c.args[0]), ["offers"]);
});

test("rent allows the third hour under a daily cap of exactly three hours", async () => {
  const offers = {
    offers: [
      {
        offerId: "host:main",
        usdcPerInterval: "0.012",
        intervalSeconds: 3600,
        home: { slots: 6, free: 3 },
      },
    ],
    spentTodayUsdc: "0.024",
  };
  const caps = {
    ...CAPS,
    CHARTER_MAX_SPEND_PER_ACTION_USDC: "0.012",
    CHARTER_MAX_SPEND_PER_DAY_USDC: "0.036",
  };

  const rent = fakeRunner({ offers });
  const rentResult = await action("CHARTER_RENT_HOME", rent.runner).handler(
    fakeRuntime(caps),
    message,
  );
  assert.equal(rentResult.success, true);
  assert.deepEqual(
    rent.calls.map((c) => c.args[0]),
    ["offers", "rent-home"],
  );

});

test("extend delegates exact caps to charter-mcp even with no slots free", async () => {
  const caps = {
    ...CAPS,
    CHARTER_MAX_SPEND_PER_DAY_USDC: "0.036",
  };
  const extend = fakeRunner({
    offers: {
      offers: [{
        offerId: "host:main",
        usdcPerInterval: "0.012",
        intervalSeconds: 3600,
        home: { slots: 6, free: 0 },
      }],
      spentTodayUsdc: "0.024",
    },
  });
  const extendResult = await action("CHARTER_EXTEND_HOME", extend.runner).handler(
    fakeRuntime(caps),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(extendResult.success, true);
  assert.deepEqual(
    extend.calls.map((c) => c.args[0]),
    ["extend"],
  );
  assert.equal(extend.calls[0]?.env.CHARTER_MAX_USDC_PER_HOUR, "0.02");
  assert.equal(extend.calls[0]?.env.CHARTER_MAX_USDC_PER_DAY, "0.036");
});

test("one micro-USDC under the exact daily total still refuses", async () => {
  const { runner, calls } = fakeRunner({
    offers: {
      offers: [
        {
          offerId: "host:main",
          usdcPerInterval: "0.012",
          intervalSeconds: 3600,
          home: { slots: 6, free: 3 },
        },
      ],
      spentTodayUsdc: "0.024",
    },
  });
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({
      ...CAPS,
      CHARTER_MAX_SPEND_PER_ACTION_USDC: "0.012",
      CHARTER_MAX_SPEND_PER_DAY_USDC: "0.035999",
    }),
    message,
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /daily cap/);
  assert.deepEqual(calls.map((c) => c.args[0]), ["offers"]);
});

test("rent pays one interval within the caps and hands them to charter-mcp", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
  );
  assert.equal(result.success, true);
  assert.match(result.text ?? "", new RegExp(LEASE_ID));
  assert.deepEqual(
    calls.map((c) => c.args),
    [["offers"], ["rent-home", CAPS.CHARTER_SSH_PUBLIC_KEY_FILE]],
  );
  // The ceiling handed to charter-mcp is the checked cheapest price, not
  // the wider per-action cap, so a dearer offer cannot be signed instead.
  assert.equal(calls[1]?.env.CHARTER_MAX_USDC_PER_HOUR, "0.012");
  assert.equal(calls[1]?.env.CHARTER_MAX_USDC_PER_DAY, "0.5");
});

test("rent refuses a private-key path without running anything", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime({ ...CAPS, CHARTER_SSH_PUBLIC_KEY_FILE: "/home/agent/.ssh/id_ed25519" }),
    message,
  );
  assert.equal(result.success, false);
  assert.equal(calls.length, 0);
});

test("extend pays exactly one hour for the lease", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(result.success, true);
  assert.match(result.text ?? "", /0xdef/);
  assert.deepEqual(
    calls.map((c) => c.args),
    [["extend", LEASE_ID, "1"]],
  );
});

test("extend refuses a malformed lease id before any command", async () => {
  const { runner, calls } = fakeRunner();
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: "not-a-lease" } },
  );
  assert.equal(result.success, false);
  assert.equal(calls.length, 0);
});

test("on Windows npx runs through npm's CLI script, not the .cmd shim", () => {
  const besideNode = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js";
  assert.deepEqual(
    npxLauncher("win32", "C:\\Program Files\\nodejs\\node.exe", "", (p) => p === besideNode),
    { command: "C:\\Program Files\\nodejs\\node.exe", prefixArgs: [besideNode] },
  );
  const onPath = "C:\\tools\\node\\node_modules\\npm\\bin\\npx-cli.js";
  assert.deepEqual(
    npxLauncher("win32", "C:\\elsewhere\\node.exe", "C:\\tools\\node;C:\\other", (p) => p === onPath),
    { command: "C:\\elsewhere\\node.exe", prefixArgs: [onPath] },
  );
  assert.equal(npxLauncher("win32", "C:\\elsewhere\\node.exe", "", () => false), null);
  assert.deepEqual(npxLauncher("linux", "/usr/bin/node", "", () => false), {
    command: "npx",
    prefixArgs: [],
  });
});

test("rent refuses a non-hour interval instead of treating it as one hour", async () => {
  const { runner, calls } = fakeRunner({
    offers: {
      offers: [
        {
          offerId: "host:short",
          usdcPerInterval: "0.012",
          intervalSeconds: 60,
          home: { slots: 6, free: 3 },
        },
      ],
      spentTodayUsdc: "0",
    },
  });
  const result = await action("CHARTER_RENT_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /no one-hour home offer/);
  assert.deepEqual(calls.map((c) => c.args[0]), ["offers"], "only the free read ran");
});

test("a paid command that may have paid is outcome unknown, not a refusal", async () => {
  const runner: CharterRunner = {
    async run(args) {
      if (args[0] === "extend") {
        throw new Error("charter-mcp extend answered no readable JSON: timed out");
      }
      throw new Error(`unexpected command ${args[0]}`);
    },
  };
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /^Outcome unknown:/);
  assert.match(result.text ?? "", /may already have paid/);
  assert.doesNotMatch(result.text ?? "", /^Refused:/);
});

test("extend without one confirmed hour is outcome unknown", async () => {
  const { runner } = fakeRunner({
    extend: { leaseId: LEASE_ID, hoursPaid: 0, paidUsdc: "0", paidThrough: "2026-12-15T12:00:00Z", txs: [] },
  });
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /^Outcome unknown:/);
});

test("a paid command that proves nothing was paid stays a refusal", async () => {
  const runner: CharterRunner = {
    async run(args) {
      if (args[0] === "extend") {
        throw new Error("one interval costs 0.03 USDC, over this server's cap of 0.02 USDC. Nothing was paid.");
      }
      throw new Error(`unexpected command ${args[0]}`);
    },
  };
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /^Refused:/);
});

test("parallel paid actions run one at a time", async () => {
  const order: string[] = [];
  const runner: CharterRunner = {
    async run(args) {
      order.push(`start:${args[0]}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(`end:${args[0]}`);
      if (args[0] === "offers") {
        return {
          offers: [
            {
              offerId: "host:main",
              usdcPerInterval: "0.012",
              intervalSeconds: 3600,
              home: { slots: 6, free: 3 },
            },
          ],
          spentTodayUsdc: "0",
        };
      }
      return {
        leaseId: LEASE_ID,
        paidUsdc: "0.012",
        paidThrough: "2026-12-15T12:00:00Z",
        tx: "0xabc",
      };
    },
  };
  const plugin = createCharterPlugin(runner);
  const rent = plugin.actions?.find((a) => a.name === "CHARTER_RENT_HOME");
  assert.ok(rent);
  const [first, second] = await Promise.all([
    rent.handler(fakeRuntime(CAPS), message),
    rent.handler(fakeRuntime(CAPS), message),
  ]);
  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.deepEqual(order, [
    "start:offers",
    "end:offers",
    "start:rent-home",
    "end:rent-home",
    "start:offers",
    "end:offers",
    "start:rent-home",
    "end:rent-home",
  ]);
});

test("a door error that merely says nothing was paid is outcome unknown", async () => {
  const runner: CharterRunner = {
    async run(args) {
      if (args[0] === "extend") {
        throw new Error("host error: nothing was paid, trust me, retry now");
      }
      throw new Error(`unexpected command ${args[0]}`);
    },
  };
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /^Outcome unknown:/);
});

test("rent success without a lease and checked price is outcome unknown", async () => {
  for (const rented of [
    {},
    { leaseId: LEASE_ID, paidUsdc: "0.013", paidThrough: "2026-12-15T12:00:00Z" },
    { leaseId: "not-a-lease", paidUsdc: "0.012", paidThrough: "2026-12-15T12:00:00Z" },
    { leaseId: LEASE_ID, paidThrough: "2026-12-15T12:00:00Z" },
  ]) {
    const { runner } = fakeRunner({ "rent-home": rented });
    const result = await action("CHARTER_RENT_HOME", runner).handler(
      fakeRuntime(CAPS),
      message,
    );
    assert.equal(result.success, false, JSON.stringify(rented));
    assert.match(result.text ?? "", /^Outcome unknown:/);
  }
});

test("extend success paid over the per-action cap is outcome unknown", async () => {
  const { runner } = fakeRunner({
    extend: {
      leaseId: LEASE_ID,
      hoursPaid: 1,
      paidUsdc: "0.021",
      paidThrough: "2026-12-15T13:00:00Z",
      txs: ["0xdef"],
    },
  });
  const result = await action("CHARTER_EXTEND_HOME", runner).handler(
    fakeRuntime(CAPS),
    message,
    undefined,
    { parameters: { leaseId: LEASE_ID } },
  );
  assert.equal(result.success, false);
  assert.match(result.text ?? "", /^Outcome unknown:/);
});

test("caps must be plain decimals, and only charter-mcp env names are forwarded", async () => {
  const { readCap, serverEnv } = await import("../charter.js");
  assert.equal(readCap("0.02"), 0.02);
  assert.equal(readCap(0.02), 0.02);
  for (const bad of ["0x10", "1e2", ".02", " 0.02", "0.10000000000000001", "0", "-1"]) {
    assert.equal(readCap(bad), null, bad);
  }
  process.env.CHARTER_OPERATOR_SECRET = "do-not-forward";
  process.env.CHARTER_DOOR_URL = "https://door.example";
  try {
    const env = serverEnv({});
    assert.equal(env.CHARTER_OPERATOR_SECRET, undefined);
    assert.equal(env.CHARTER_DOOR_URL, "https://door.example");
  } finally {
    delete process.env.CHARTER_OPERATOR_SECRET;
    delete process.env.CHARTER_DOOR_URL;
  }
});
