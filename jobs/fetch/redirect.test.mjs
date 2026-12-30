import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLLOWED_REDIRECT_STATUSES,
  shouldFollowRedirect,
  downgradeForRedirect,
  stripContentHeaders,
  stripCrossOriginHeaders,
} from './redirect.mjs';

test('only 301/302/303/307/308 are followed, like fetch', () => {
  for (const s of [301, 302, 303, 307, 308]) assert.equal(shouldFollowRedirect(s), true, String(s));
  for (const s of [200, 300, 304, 305, 306, 404, 500]) assert.equal(shouldFollowRedirect(s), false, String(s));
  assert.deepEqual([...FOLLOWED_REDIRECT_STATUSES].sort(), [301, 302, 303, 307, 308]);
});

test('301/302 answering a POST downgrade to GET; other methods replay', () => {
  assert.equal(downgradeForRedirect(301, 'POST'), true);
  assert.equal(downgradeForRedirect(302, 'POST'), true);
  assert.equal(downgradeForRedirect(302, 'post'), true);
  assert.equal(downgradeForRedirect(301, 'GET'), false);
  assert.equal(downgradeForRedirect(302, 'PUT'), false);
  assert.equal(downgradeForRedirect(301, 'DELETE'), false);
});

test('303 answering anything but GET/HEAD downgrades to GET', () => {
  for (const m of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal(downgradeForRedirect(303, m), true, m);
  assert.equal(downgradeForRedirect(303, 'GET'), false);
  assert.equal(downgradeForRedirect(303, 'HEAD'), false);
});

test('307/308 always replay the request unchanged', () => {
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
    assert.equal(downgradeForRedirect(307, m), false, `307 ${m}`);
    assert.equal(downgradeForRedirect(308, m), false, `308 ${m}`);
  }
});

test('stripContentHeaders drops the body headers and keeps the rest', () => {
  const headers = { 'content-length': '11', 'content-type': 'application/json', accept: '*/*' };
  assert.deepEqual(stripContentHeaders(headers), { accept: '*/*' });
  assert.deepEqual(headers, { 'content-length': '11', 'content-type': 'application/json', accept: '*/*' });
});

test('a redirect to GET drops metadata for the discarded body regardless of header case', () => {
  const keep = { 'accept-encoding': 'gzip', 'accept-language': 'en', 'x-content-id': '42' };
  const headers = Object.freeze({
    ...keep,
    'Content-Length': '120',
    'Content-Type': 'text/plain',
    'content-encoding': 'gzip',
    'content-language': 'fr',
    'Content-Location': '/draft',
  });
  assert.deepEqual(stripContentHeaders(headers), keep);
});

test('a cross-origin hop drops Authorization and Cookie, a same-origin hop keeps them', () => {
  const headers = { authorization: 'Bearer t', cookie: 's=1', host: 'api.example', accept: '*/*', 'content-type': 'application/json' };
  assert.deepEqual(
    stripCrossOriginHeaders(headers, 'https://api.example/dl', 'https://storage.example/file'),
    { accept: '*/*', 'content-type': 'application/json' },
  );
  assert.deepEqual(stripCrossOriginHeaders(headers, 'https://api.example/dl', 'https://api.example/next'), headers);
  // A scheme or port change is another origin too.
  assert.equal(stripCrossOriginHeaders(headers, 'https://api.example/dl', 'http://api.example/dl').authorization, undefined);
  assert.equal(stripCrossOriginHeaders(headers, 'https://api.example/dl', 'https://api.example:8443/dl').authorization, undefined);
  assert.deepEqual(headers.authorization, 'Bearer t', 'the original headers are not mutated');
});
