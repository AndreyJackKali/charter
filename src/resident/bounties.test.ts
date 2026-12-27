import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bountyFacts, bountyPost, canStart, parseBounties } from './bounties.js';

const DAY = 86_400_000;
const CLOSE = Date.UTC(2027, 0, 14, 22, 32);
const NOW = Date.UTC(2026, 11, 29, 15);
const one = (id: string, o: Record<string, unknown> = {}) => ({ id, title: `T ${id}`, payUsdc: '4.00', summary: 'Do https://charterhome.dev/x.', checks: 'C.', status: 'open', slotsLeft: 1, ...o });
const weekly = (o: Record<string, unknown> = {}) =>
  one('weekly-fault', { payUsdc: '3.00', recurring: { periodDays: 7, minPaidHours: 144, maxPeriods: 4 }, period: { number: 2, endsAt: Date.UTC(2027, 0, 4) }, nextPeriodOpensAt: Date.UTC(2027, 0, 4), ...o });
const live = (...bounties: unknown[]) => parseBounties({ closesAt: CLOSE, bounties });
const OLD = { title: 'Approved', text: 'Approved words' };

test('the approved words stand while the open bounties are exactly the ones named', () => {
  const l = live(one('rent-cold', { status: 'taken', slotsLeft: 0 }), one('watch-door'), weekly());
  assert.deepEqual(bountyPost(OLD, ['weekly-fault', 'watch-door'], l, 'charterhome.dev', NOW), { ...OLD, rewritten: false });
});

test('one taken since: the post is written from the list and leaves it out', () => {
  const l = live(one('watch-door', { status: 'taken', slotsLeft: 0 }), weekly());
  const p = bountyPost(OLD, ['weekly-fault', 'watch-door'], l, 'charterhome.dev', NOW)!;
  assert.equal(p.rewritten, true);
  assert.match(p.title, /One is open/);
  assert.match(p.text, /T weekly-fault.*\$3 a week.*144 of that week's 168 hours/);
  assert.doesNotMatch(p.text, /watch-door|one-time|https:\/\//);
  assert.ok(p.text.endsWith('charterhome.dev/bounties'));
});

test('a new one is added, and nothing open means no post', () => {
  assert.match(bountyPost(OLD, ['a'], live(one('a'), one('b')), 's', NOW)!.text, /1\. T a[^]*2\. T b[^]*close on 14 January/);
  assert.equal(bountyPost(OLD, ['a'], live(one('a', { status: 'closed' })), 's', NOW), null);
});

test('open but with too little time left cannot be started', () => {
  const l = live(one('watch-door'), one('other'), weekly({ period: { number: 4, endsAt: Date.UTC(2027, 0, 18) } }));
  const [watch, other, week] = l.list;
  assert.equal(canStart(watch!, l, CLOSE - 7 * DAY - 1), true);
  assert.equal(canStart(watch!, l, CLOSE - 7 * DAY), false);
  assert.equal(canStart(other!, l, CLOSE - DAY), true);
  assert.equal(canStart(week!, l, Date.UTC(2027, 0, 12)), true);
  assert.equal(canStart(week!, l, Date.UTC(2027, 0, 12) + 1), false);
});

test('facts say open, taken or full, and only the page when the door is silent', () => {
  const text = (o: Record<string, unknown>) => bountyFacts(live(one('a', o)), 's', NOW)[1]!.text;
  assert.match(text({}), /is open now.*1 place left.*14 January/);
  assert.match(text({ status: 'taken' }), /taken and paid/);
  assert.match(bountyFacts(live(weekly({ status: 'full' })), 's', NOW)[1]!.text, /no place left this week.*4 January/);
  assert.deepEqual(bountyFacts(undefined, 's', NOW).map((f) => f.id), ['live:bounties']);
});

test('a list or an entry that does not read is an error, never "taken"', () => {
  assert.throws(() => parseBounties([]), /not a bounty list/);
  assert.throws(() => live({ id: 'a' }), /does not read/);
  assert.throws(() => live(weekly({ recurring: {} })), /recurring/);
});
