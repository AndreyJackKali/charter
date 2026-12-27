// A tick by way of the socket is the tick of today: the tests of host-http.test.ts run here again, as they are, with each paid tick through a key program's socket
// and a door that is played by test-by-socket.ts. They count the vouchers, the books and the costs, so both ways give the same.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const by = new URL('./test-by-socket.ts', import.meta.url).href;
registerHooks({
  resolve: (name, context, next) => (name === './host-http.js' && context.parentURL?.includes('/src/door/host-http.test.ts') ? { url: by, format: 'module', shortCircuit: true } : next(name, context)),
});
const { went } = await import('./test-by-socket.js');
await import('../host-http.test.js');

after(() => assert.ok(went.ticks > 100, `${went.ticks} ticks went over a socket`));
