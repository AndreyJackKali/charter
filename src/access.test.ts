import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extraAccess } from './access.js';

test('extraAccess keeps public https hosts and drops loopback, private, and local names (#4099)', () => {
  const ssh = { host: '203.0.114.10', port: 22, user: 'tenant' };
  assert.deepEqual(extraAccess({ ssh, http: { url: 'https://app.example.com', port: 8080 } }), {
    http: { url: 'https://app.example.com', port: 8080 },
  });
  for (const bad of ['https://127.0.0.1', 'https://192.168.1.1', 'https://10.0.0.1', 'https://127.1', 'https://0x7f.0.0.1', 'https://foo.local', 'https://sub.localhost']) {
    assert.deepEqual(extraAccess({ ssh, http: { url: bad, port: 8080 } }), {}, bad);
  }
});
