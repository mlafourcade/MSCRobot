import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import { resolveStartDate, buildArgs, parseWatches } from '../src/watches';

const NOW = dayjs('2026-08-14');

const validWatch = {
  id: 'poa-mco-10d',
  origin: 'POA',
  destination: 'MCO',
  start: '+7d',
  period: 10,
  target: 3800
};

const config = (overrides = {}) => ({ watches: [validWatch], ...overrides });

test('resolveStartDate understands relative offsets', () => {
  assert.equal(resolveStartDate('+7d', NOW), '2026-08-21');
  assert.equal(resolveStartDate('+2w', NOW), '2026-08-28');
  assert.equal(resolveStartDate('+3m', NOW), '2026-11-14');
  assert.equal(resolveStartDate('+0d', NOW), '2026-08-14');
});

test('resolveStartDate keeps absolute dates', () => {
  assert.equal(resolveStartDate('2027-01-15', NOW), '2027-01-15');
});

test('resolveStartDate defaults to tomorrow', () => {
  assert.equal(resolveStartDate(undefined, NOW), '2026-08-15');
});

test('resolveStartDate rejects anything else', () => {
  assert.throws(() => resolveStartDate('amanha', NOW), /start must be/);
  assert.throws(() => resolveStartDate('15/01/2027', NOW), /start must be/);
});

// A scheduler that runs for months cannot carry a hardcoded date: it silently becomes
// the past, and every run then dies on validation.
test('a relative start moves with time instead of going stale', () => {
  const early = buildArgs(validWatch, {}, dayjs('2026-08-14'));
  const later = buildArgs(validWatch, {}, dayjs('2026-12-01'));
  assert.equal(early[early.indexOf('--start') + 1], '2026-08-21');
  assert.equal(later[later.indexOf('--start') + 1], '2026-12-08');
});

test('buildArgs merges defaults under the watch', () => {
  const args = buildArgs({ ...validWatch, period: 14 }, { months: 6, period: 10, currency: 'USD' }, NOW);
  assert.equal(args[args.indexOf('--period') + 1], '14');
  assert.equal(args[args.indexOf('--months') + 1], '6');
  assert.equal(args[args.indexOf('--currency') + 1], 'USD');
});

test('buildArgs adds boolean flags only when enabled', () => {
  assert.ok(!buildArgs(validWatch, {}, NOW).includes('--notify-misses'));
  assert.ok(buildArgs({ ...validWatch, notifyMisses: true }, {}, NOW).includes('--notify-misses'));
});

test('parseWatches applies schedule defaults', () => {
  const parsed = parseWatches(config(), { now: NOW });
  assert.equal(parsed.schedule, '0 * * * *');
  assert.equal(parsed.timezone, 'America/Sao_Paulo');
  assert.equal(parsed.jitterSeconds, 300);
  assert.equal(parsed.watches.length, 1);
  assert.equal(parsed.watches[0]?.id, 'poa-mco-10d');
});

test('parseWatches skips disabled watches', () => {
  const parsed = parseWatches(
    config({ watches: [validWatch, { ...validWatch, id: 'outro', enabled: false }] }),
    { now: NOW }
  );
  assert.deepEqual(parsed.watches.map((w) => w.id), ['poa-mco-10d']);
});

// The whole point of validating here: a typo should fail when the scheduler starts,
// not on the first tick at 3am.
test('parseWatches rejects a bad airport code at load time', () => {
  assert.throws(
    () => parseWatches(config({ watches: [{ ...validWatch, origin: 'GRUX' }] }), { now: NOW }),
    /poa-mco-10d.*IATA code/s
  );
});

test('parseWatches rejects a missing target', () => {
  assert.throws(
    () => parseWatches(config({ watches: [{ ...validWatch, target: undefined }] }), { now: NOW }),
    /Missing required option/
  );
});

test('parseWatches rejects duplicate ids', () => {
  assert.throws(
    () => parseWatches(config({ watches: [validWatch, { ...validWatch }] }), { now: NOW }),
    /duplicate watch id/
  );
});

test('parseWatches rejects malformed files', () => {
  assert.throws(() => parseWatches(null, { now: NOW }), /must contain an object/);
  assert.throws(() => parseWatches({}, { now: NOW }), /"watches" array/);
  assert.throws(() => parseWatches(config({ watches: [] }), { now: NOW }), /no enabled watches/);
});
