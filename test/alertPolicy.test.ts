import test from 'node:test';
import assert from 'node:assert/strict';
import {
  watchKey,
  decideTripAlert,
  decideFailureAlert,
  decideRecoveryAlert
} from '../src/alertPolicy';

const NOW = '2026-08-14T12:00:00.000Z';
const trip = (total: number, extra: Record<string, unknown> = {}) => ({
  departDate: '2027-02-12',
  returnDate: '2027-02-22',
  total,
  currency: 'BRL',
  ...extra
});

test('watchKey separates different targets and trip lengths', () => {
  const base = { origin: 'POA', destination: 'MCO', durationDays: 10, target: 3800 };
  assert.equal(watchKey(base), 'POA-MCO-p10-t3800');
  assert.notEqual(watchKey(base), watchKey({ ...base, target: 4000 }));
  assert.notEqual(watchKey(base), watchKey({ ...base, durationDays: 14 }));
});

test('a first match is always announced', () => {
  const decision = decideTripAlert({ matches: [trip(3263)], previous: null, now: NOW });
  assert.deepEqual(
    { shouldNotify: decision.shouldNotify, reason: decision.reason },
    { shouldNotify: true, reason: 'first-match' }
  );
});

test('no match means no message', () => {
  const decision = decideTripAlert({ matches: [], previous: null, now: NOW });
  assert.equal(decision.shouldNotify, false);
  assert.equal(decision.best, null);
});

// The whole point of the policy: an hourly run that keeps finding the same price
// must stay quiet instead of sending 24 identical messages a day.
test('the same price found again is not announced', () => {
  const previous = { lastNotifiedTotal: 3263, lastNotifiedAt: '2026-08-14T11:00:00.000Z' };
  const decision = decideTripAlert({ matches: [trip(3263)], previous, now: NOW });
  assert.deepEqual(
    { shouldNotify: decision.shouldNotify, reason: decision.reason },
    { shouldNotify: false, reason: 'no-improvement' }
  );
});

test('a worse price is not announced', () => {
  const previous = { lastNotifiedTotal: 3263, lastNotifiedAt: '2026-08-14T11:00:00.000Z' };
  const decision = decideTripAlert({ matches: [trip(3500)], previous, now: NOW });
  assert.equal(decision.shouldNotify, false);
});

test('a new best price is announced', () => {
  const previous = { lastNotifiedTotal: 3263, lastNotifiedAt: '2026-08-14T11:00:00.000Z' };
  const decision = decideTripAlert({ matches: [trip(3100)], previous, now: NOW });
  assert.deepEqual(
    { shouldNotify: decision.shouldNotify, reason: decision.reason },
    { shouldNotify: true, reason: 'new-best' }
  );
  assert.equal(decision.best?.total, 3100);
});

test('a drop smaller than the noise floor is ignored', () => {
  const previous = { lastNotifiedTotal: 3263, lastNotifiedAt: '2026-08-14T11:00:00.000Z' };
  const decision = decideTripAlert({ matches: [trip(3262.5)], previous, now: NOW });
  assert.equal(decision.shouldNotify, false);
});

test('a long silence triggers a reminder that the deal still stands', () => {
  const previous = { lastNotifiedTotal: 3263, lastNotifiedAt: '2026-08-01T12:00:00.000Z' };
  const decision = decideTripAlert({ matches: [trip(3263)], previous, now: NOW });
  assert.deepEqual(
    { shouldNotify: decision.shouldNotify, reason: decision.reason },
    { shouldNotify: true, reason: 'still-available' }
  );
});

test('the reminder window is configurable', () => {
  const previous = { lastNotifiedTotal: 3263, lastNotifiedAt: '2026-08-14T06:00:00.000Z' };
  const decision = decideTripAlert({
    matches: [trip(3263)],
    previous,
    now: NOW,
    options: { reminderAfterHours: 3 }
  });
  assert.equal(decision.shouldNotify, true);
});

test('the first failure is announced, the next ones are held back', () => {
  const first = decideFailureAlert({ previous: null, now: NOW });
  assert.deepEqual(
    { shouldNotify: first.shouldNotify, reason: first.reason },
    { shouldNotify: true, reason: 'first-failure' }
  );

  const during = decideFailureAlert({
    previous: { failureActive: true, lastFailureNotifiedAt: '2026-08-14T11:00:00.000Z' },
    now: NOW
  });
  assert.deepEqual(
    { shouldNotify: during.shouldNotify, reason: during.reason },
    { shouldNotify: false, reason: 'cooldown' }
  );

  const after = decideFailureAlert({
    previous: { failureActive: true, lastFailureNotifiedAt: '2026-08-14T02:00:00.000Z' },
    now: NOW
  });
  assert.deepEqual(
    { shouldNotify: after.shouldNotify, reason: after.reason },
    { shouldNotify: true, reason: 'still-failing' }
  );
});

test('recovery is announced only when a failure was reported', () => {
  assert.equal(decideRecoveryAlert({ previous: { failureActive: true } }).shouldNotify, true);
  assert.equal(decideRecoveryAlert({ previous: { failureActive: false } }).shouldNotify, false);
  assert.equal(decideRecoveryAlert({ previous: null }).shouldNotify, false);
});
