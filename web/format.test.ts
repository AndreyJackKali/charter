import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ago, clock, decodeOutput, duration, formatUsdc, landingLink, offerFreshness, parseOffer, perHourNote, pricePerHour, recordLabel, shortHex, sizeLabel, tickOutcome } from './format.js';

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString('base64');

test('sizeLabel shows vCPU and GB', () => {
  assert.equal(sizeLabel(1, 1024), '1 vCPU · 1 GB');
  assert.equal(sizeLabel(2, 4096), '2 vCPU · 4 GB');
  assert.equal(sizeLabel(1, 512), '1 vCPU · 0.5 GB');
});

test('formatUsdc keeps two decimals and trims the rest', () => {
  assert.equal(formatUsdc(600_000n), '$0.60');
  assert.equal(formatUsdc(0n), '$0.00');
  assert.equal(formatUsdc(15_000n), '$0.015');
  assert.equal(formatUsdc(1n), '$0.000001');
  assert.equal(formatUsdc(2_500_000n), '$2.50');
});

test('pricePerHour is the tick price times the intervals in an hour', () => {
  assert.equal(pricePerHour('5000', 30), 600_000n);
  assert.equal(formatUsdc(pricePerHour('5000', 30)), '$0.60');
  assert.equal(pricePerHour('5000', 60), 300_000n);
});

test('landingLink: Basescan for base and evm, Solscan for solana, shared marked', () => {
  const evmTx = '0x' + 'ab'.repeat(32);
  assert.deepEqual(landingLink({ chain: 'base', tx: evmTx, shared: false }), { href: `https://basescan.org/tx/${evmTx}`, tx: evmTx, shared: false });
  assert.equal(landingLink({ chain: 'evm', tx: evmTx, shared: true })?.href, `https://basescan.org/tx/${evmTx}`);
  assert.equal(landingLink({ chain: 'evm', tx: evmTx, shared: true })?.shared, true);
  const sig = '5'.repeat(88);
  assert.equal(landingLink({ chain: 'solana', tx: sig, shared: false })?.href, `https://solscan.io/tx/${sig}`);
});

test('landingLink never builds a link from an odd chain or a malformed transaction', () => {
  assert.equal(landingLink({ chain: 'base', tx: '"><script>', shared: false })?.href, undefined);
  assert.equal(landingLink({ chain: 'solana', tx: '0xabc', shared: false })?.href, undefined);
  assert.equal(landingLink({ chain: 'other', tx: '0x' + 'ab'.repeat(32), shared: false })?.href, undefined);
  assert.equal(landingLink(undefined), undefined);
});

test('tickOutcome: 200 is paid and carries the host numbers', () => {
  assert.deepEqual(tickOutcome(200, { paidIntervals: 2, paidThrough: 99, duplicate: false }), { kind: 'paid', paidIntervals: 2, paidThrough: 99 });
  assert.equal(tickOutcome(200, {}).kind, 'halt', 'a 200 without the host numbers is not trusted');
});

test('tickOutcome: 503 retry_later retries, out_of_order resyncs', () => {
  assert.deepEqual(tickOutcome(503, { error: 'retry_later' }), { kind: 'retry_later' });
  assert.deepEqual(tickOutcome(409, { error: 'out_of_order', expected: 4 }), { kind: 'resync', expected: 4 });
  assert.equal(tickOutcome(409, { error: 'out_of_order' }).kind, 'halt');
  assert.equal(tickOutcome(503, { error: 'offer_unavailable' }).kind, 'halt');
});

test('tickOutcome: the clear states are halts, with a retry only where a retry can help', () => {
  const retryable = (s: number, e: string) => {
    const o = tickOutcome(s, { error: e });
    assert.equal(o.kind, 'halt', e);
    return o.kind === 'halt' ? o.retry : undefined;
  };
  assert.equal(retryable(409, 'busy'), true);
  assert.equal(retryable(429, 'rate_limited'), true);
  assert.equal(retryable(400, 'authorization_window'), true);
  assert.equal(retryable(402, 'settlement_failed'), true);
  assert.equal(retryable(409, 'lease_done'), false);
  assert.equal(retryable(409, 'not_running'), false);
  assert.equal(retryable(409, 'stopped'), false);
  assert.equal(retryable(403, 'payer_blocked'), false);
  assert.equal(retryable(404, 'not_found'), false);
});

test('tickOutcome: lease_done and not_running ask for a status refresh', () => {
  const o = tickOutcome(409, { error: 'lease_done' });
  assert.equal(o.kind === 'halt' && o.final, true);
});

test('tickOutcome: a non-JSON body still gives a halt with the status', () => {
  const o = tickOutcome(500, undefined);
  assert.equal(o.kind, 'halt');
  assert.match(o.kind === 'halt' ? o.message : '', /500/);
});

test('decodeOutput joins the parts as bytes, so a multi-byte character may straddle a part boundary', () => {
  const json = JSON.stringify({ pages: [{ url: 'https://example.com/', text: 'café ☃', jpegBase64: 'AAAA' }] });
  const bytes = Buffer.from(json);
  const cut = Buffer.from(json.slice(0, json.indexOf('\u00e9'))).length + 1; // inside the two bytes of the e-acute
  const parts = [b64(bytes.subarray(0, cut)), b64(bytes.subarray(cut))];
  assert.deepEqual(decodeOutput(parts), { kind: 'fetch', pages: [{ url: 'https://example.com/', text: 'café ☃', jpegBase64: 'AAAA' }] });
});

test('decodeOutput refuses a result that is not {pages:[...]}', () => {
  assert.throws(() => decodeOutput([b64('not json')]));
  assert.throws(() => decodeOutput([b64('{"pages":"x"}')]));
  assert.throws(() => decodeOutput([b64('{"pages":[{"url":1,"text":"t"}]}')]));
});

test('decodeOutput tolerates a page without a screenshot, and drops a malformed one', () => {
  const out = decodeOutput([b64(JSON.stringify({ pages: [{ url: 'u', text: 't' }, { url: 'v', text: 'w', jpegBase64: 'not base64!' }] }))]);
  assert.ok(out.kind === 'fetch');
  assert.deepEqual(out.pages[0], { url: 'u', text: 't', jpegBase64: undefined });
  assert.equal(out.pages[1]!.jpegBase64, undefined);
});

test('decodeOutput reads a python run: exit code, signal, time, stdout and stderr', () => {
  const run = { kind: 'python', exitCode: null, signal: 'SIGKILL', timedOut: true, seconds: 600.1, stdout: 'pi 3.14\n', stderr: '', stdoutTruncated: true, stderrTruncated: false };
  assert.deepEqual(decodeOutput([b64(JSON.stringify(run))]), run);
  const ok = decodeOutput([b64(JSON.stringify({ kind: 'python', exitCode: 0, seconds: 0.2, stdout: 'x', stderr: 'y' }))]);
  assert.ok(ok.kind === 'python' && ok.exitCode === 0 && ok.signal === null && !ok.timedOut && ok.stdout === 'x');
});

test('decodeOutput refuses a python run without stdout or with a malformed exit code', () => {
  assert.throws(() => decodeOutput([b64(JSON.stringify({ kind: 'python', exitCode: 0, stderr: '' }))]));
  assert.throws(() => decodeOutput([b64(JSON.stringify({ kind: 'python', exitCode: '0', stdout: '', stderr: '' }))]));
});

test('final review: the authorization_window message no longer says ten seconds, and capacity and duplicate have their own words', () => {
  const w = tickOutcome(400, { error: 'authorization_window' });
  assert.equal(w.kind, 'halt');
  assert.ok(w.kind === 'halt' && !/ten seconds/i.test(w.message), w.kind === 'halt' ? w.message : '');
  const c = tickOutcome(503, { error: 'capacity' });
  assert.ok(c.kind === 'halt' && c.retry && /limit/i.test(c.message), JSON.stringify(c));
  const d = tickOutcome(409, { error: 'duplicate' });
  assert.ok(d.kind === 'halt' && !d.retry && d.final && /not charged/i.test(d.message), JSON.stringify(d));
});

test('shortHex keeps the head and the tail', () => {
  assert.equal(shortHex('0xdfbd5e0ad9596c9f34c9f11813acfdc5b1b348af'), '0xdfbd5e…48af');
  assert.equal(shortHex('3929eec2b6f9cdbe95838b3edc185430', 8, 0), '3929eec2…');
  assert.equal(shortHex('abc'), 'abc');
});

test('ago reads in seconds, minutes, hours and days', () => {
  const now = 1_000_000_000;
  assert.equal(ago(now - 3_000, now), 'just now');
  assert.equal(ago(now - 45_000, now), '45 s ago');
  assert.equal(ago(now - 4 * 60_000, now), '4 min ago');
  assert.equal(ago(now - 3 * 3_600_000, now), '3 h ago');
  assert.equal(ago(now - 6 * 86_400_000, now), '6 days ago');
  assert.equal(ago(now - 86_400_000, now), '1 day ago');
});

test('duration reads in seconds, minutes and hours', () => {
  assert.equal(duration(30), '30 s');
  assert.equal(duration(60), '1 min');
  assert.equal(duration(150), '2 min 30 s');
  assert.equal(duration(7_380), '2 h 3 min');
  assert.equal(duration(3 * 86_400), '3 days');
});

test('offerFreshness: published is the expiry less the offer lifetime', () => {
  const now = 1_000_000_000;
  assert.deepEqual(offerFreshness(now + 20 * 60_000, now), { publishedMs: 25 * 60_000, expiresInMs: 20 * 60_000 });
  assert.deepEqual(offerFreshness(now - 1, now), { publishedMs: 45 * 60_000 + 1, expiresInMs: 0 });
});

test('clock formats a local time of day with seconds', () => {
  assert.match(clock(1_000_000_000), /^\d\d:\d\d:\d\d$/);
});

test('parseOffer keeps the door-side stats and the egress flag when they are there', () => {
  const o = parseOffer({ offerId: 'a:b', cpu: 1, memoryMiB: 1024, intervalSeconds: 30, tickPrice: '5000', hiddenHost: true, hiddenEgress: true, images: [], expiresAt: 5, leases: 7, lastLeaseAt: 4 });
  assert.equal(o?.hiddenEgress, true);
  assert.equal(o?.expiresAt, 5);
  assert.equal(o?.leases, 7);
  assert.equal(o?.lastLeaseAt, 4);
  const bare = parseOffer({ offerId: 'a:b', cpu: 1, memoryMiB: 1024, intervalSeconds: 30, tickPrice: '5000', hiddenHost: false, leases: 'x' });
  assert.equal(bare?.hiddenEgress, false);
  assert.equal(bare?.leases, undefined);
});

test('perHourNote is dropped when the interval is an hour (it would repeat the price)', () => {
  assert.equal(perHourNote('5000', 30), '$0.60 an hour');
  assert.equal(perHourNote('7000', 3600), undefined);
});

test('parseOffer drops a fractional interval, a negative cpu and a fractional memory size', () => {
  const base = { offerId: 'a:b', cpu: 1, memoryMiB: 1024, intervalSeconds: 3600, tickPrice: '7000', hiddenHost: false };
  assert.equal(parseOffer(base)?.intervalSeconds, 3600);
  assert.equal(parseOffer({ ...base, intervalSeconds: 30.5 }), undefined);
  assert.equal(parseOffer({ ...base, cpu: -1 }), undefined);
  assert.equal(parseOffer({ ...base, memoryMiB: 0.5 }), undefined);
});

test('parseOffer keeps a well-formed home and drops a malformed one', () => {
  const base = { offerId: 'a:b', cpu: 1, memoryMiB: 1024, intervalSeconds: 3600, tickPrice: '7000', hiddenHost: true, images: ['charter-home'] };
  assert.deepEqual(parseOffer({ ...base, home: { diskGiB: 2, retentionDays: 7, slots: 1 } })?.home, { diskGiB: 2, retentionDays: 7, slots: 1 });
  assert.equal(parseOffer({ ...base, home: { diskGiB: 2, retentionDays: 0, slots: 1 } })?.home, undefined);
  assert.equal('home' in parseOffer(base)!, false);
});

test('parseOffer keeps the host record, the operator and whether the home is tested', () => {
  const base = { offerId: 'a:b', cpu: 1, memoryMiB: 1024, intervalSeconds: 3600, tickPrice: '7000', hiddenHost: false, images: ['charter-home'] };
  const o = parseOffer({
    ...base,
    operator: 'independent',
    home: { diskGiB: 10, retentionDays: 7, slots: 1, tested: false },
    record: { probesPassed: 3, leasesFinished: 12, successRate: 0.92, new: false, lastProbeFailedAt: 5, funding: 'waiting' },
  });
  assert.equal(o?.operator, 'independent');
  assert.equal(o?.home?.tested, false);
  assert.deepEqual(o?.record, { probesPassed: 3, leasesFinished: 12, successRate: 0.92, new: false, lastProbeFailedAt: 5, funding: 'waiting' });
  const tested = parseOffer({ ...base, home: { diskGiB: 10, retentionDays: 7, slots: 1, tested: true } });
  assert.equal(tested?.home?.tested, true);
  const bad = parseOffer({ ...base, record: { probesPassed: 'x', leasesFinished: 1, successRate: 1, new: true } });
  assert.equal(bad?.record, undefined);
  assert.equal(parseOffer(base)?.record, undefined);
});

test('recordLabel says what a renter can check about a host', () => {
  assert.equal(recordLabel({ probesPassed: 1, leasesFinished: 0, successRate: 1, new: true }), 'New host: passed 1 probe, no finished leases yet');
  assert.equal(recordLabel({ probesPassed: 4, leasesFinished: 12, successRate: 0.917, new: false }), '12 leases finished, 92% success, 4 probes passed');
  assert.equal(recordLabel({ probesPassed: 2, leasesFinished: 1, successRate: 1, new: false }), '1 lease finished, 100% success, 2 probes passed');
});
