// The door in TypeScript as a process of its own, for town.ts. It runs the real src/door/main.ts, with the real payment code. A module hook changes three things in it:
// where a name ending in .example leads, where Coinbase's facilitator stands, and which folder has the website.
import { registerHooks } from 'node:module';
import { createFacilitatorConfig as realConfig } from '@coinbase/x402';
import { blockedAddress, safeFetch as realFetch } from '../door/safe-fetch.js';

export * from '../door/safe-fetch.js';

const LOOPBACK = '127.0.0.1';
const { TOWN_PORT = '', TOWN_COINBASE = '', TOWN_WEBSITE = '' } = process.env;

/** The door's own `safeFetch`, which finds the names of the town on this machine and no others. */
export const safeFetch: typeof realFetch = (input, init) => {
  const text = input instanceof Request ? input.url : String(input);
  let to = input;
  if (URL.canParse(text)) {
    const url = new URL(text);
    if (url.hostname.endsWith('.example') && url.port === '') {
      url.port = TOWN_PORT;
      to = input instanceof Request ? new Request(url, input) : url;
    }
  }
  return realFetch(to, init, {
    resolve: async (name) => {
      if (!name.endsWith('.example')) throw new Error('only names of the town resolve');
      return [LOOPBACK];
    },
    blocked: (address) => address !== LOOPBACK && blockedAddress(address),
  });
};

/** With the headers that Coinbase asks for. */
export const createFacilitatorConfig: typeof realConfig = (id, secret) => ({ ...realConfig(id, secret), url: TOWN_COINBASE as `https://${string}` });

export let doorApp: typeof import('../door/server.js').doorApp;

const REPLACED = /^(@coinbase\/x402|\.\.?\/safe-fetch\.js|\.\/server\.js)$/;

async function start(): Promise<void> {
  // A door that others can reach must never be told to call this machine.
  const address = process.env.CHARTER_DOOR_HOST?.trim() || LOOPBACK;
  if (address !== LOOPBACK) throw new Error(`a door of the town listens on ${LOOPBACK} only, not on ${address}`);
  // The door ends with the test that started it, also when that test is killed.
  process.stdin.on('end', () => process.exit(1)).resume();
  registerHooks({
    resolve: (name, context, next) => (REPLACED.test(name) && context.parentURL?.includes('/src/door/') ? { url: import.meta.url, format: 'module', shortCircuit: true } : next(name, context)),
  });
  const { doorApp: realApp } = await import('../door/server.js');
  doorApp = (deps) => realApp({ ...deps, webDir: TOWN_WEBSITE });
  await import('../door/main.js');
}

// Not awaited here: main.ts imports this module, and would wait for it for ever.
start().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
