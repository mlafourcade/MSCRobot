import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import { resolveStartDate, buildArgs, parsePackageWatches } from '../src/packageWatches';

const NOW = dayjs('2026-08-14');

const validWatch = {
  id: 'poa-mediterraneo',
  origin: 'POA',
  destino: 'mediterraneo',
  start: '+7d'
};

const config = (overrides = {}) => ({ watches: [validWatch], ...overrides });

test('resolveStartDate understands relative offsets', () => {
  assert.equal(resolveStartDate('+7d', NOW), '2026-08-21');
  assert.equal(resolveStartDate('+2w', NOW), '2026-08-28');
  assert.equal(resolveStartDate('+3m', NOW), '2026-11-14');
});

test('resolveStartDate keeps absolute dates', () => {
  assert.equal(resolveStartDate('2027-01-15', NOW), '2027-01-15');
});

test('resolveStartDate defaults to tomorrow', () => {
  assert.equal(resolveStartDate(undefined, NOW), '2026-08-15');
});

test('resolveStartDate rejects anything else', () => {
  assert.throws(() => resolveStartDate('amanha', NOW), /start must be/);
});

// A scheduler that runs for months cannot carry a hardcoded date: it silently becomes
// the past, and every run then re-scans a window that's already begun.
test('a relative start moves with time instead of going stale', () => {
  const early = buildArgs(validWatch, {}, dayjs('2026-08-14'));
  const later = buildArgs(validWatch, {}, dayjs('2026-12-01'));
  assert.equal(early[early.indexOf('--start') + 1], '2026-08-21');
  assert.equal(later[later.indexOf('--start') + 1], '2026-12-08');
});

test('buildArgs merges defaults under the watch and applies the tier/attempts defaults', () => {
  const args = buildArgs(
    validWatch,
    { cruiseTarget: 4500, flightTarget: 4500, maxTier: 1, maxAttempts: 15, preCruiseBufferDays: 3 },
    NOW
  );
  assert.equal(args[args.indexOf('--cruise-target') + 1], '4500');
  assert.equal(args[args.indexOf('--flight-target') + 1], '4500');
  assert.equal(args[args.indexOf('--max-tier') + 1], '1');
  assert.equal(args[args.indexOf('--max-attempts') + 1], '15');
  assert.equal(args[args.indexOf('--pre-cruise-buffer') + 1], '3');
  assert.equal(args[args.indexOf('--destino') + 1], 'mediterraneo');
});

test('buildArgs prefers an explicit area over destino', () => {
  const args = buildArgs({ ...validWatch, area: 'MED,MEW' }, {}, NOW);
  assert.equal(args[args.indexOf('--area') + 1], 'MED,MEW');
  assert.ok(!args.includes('--destino'));
});

test('buildArgs adds --headful only when enabled', () => {
  assert.ok(!buildArgs(validWatch, {}, NOW).includes('--headful'));
  assert.ok(buildArgs({ ...validWatch, headful: true }, {}, NOW).includes('--headful'));
});

test('parsePackageWatches applies schedule defaults', () => {
  const parsed = parsePackageWatches(config(), { now: NOW });
  assert.equal(parsed.schedule, '0 */6 * * *');
  assert.equal(parsed.timezone, 'America/Sao_Paulo');
  assert.equal(parsed.watches.length, 1);
  assert.equal(parsed.watches[0]?.id, 'poa-mediterraneo');
});

test('parsePackageWatches skips disabled watches', () => {
  const parsed = parsePackageWatches(
    config({ watches: [validWatch, { ...validWatch, id: 'outro', enabled: false }] }),
    { now: NOW }
  );
  assert.deepEqual(parsed.watches.map((w) => w.id), ['poa-mediterraneo']);
});

test('parsePackageWatches rejects a watch missing --origin', () => {
  assert.throws(
    () => parsePackageWatches(config({ watches: [{ ...validWatch, origin: undefined }] }), { now: NOW }),
    /poa-mediterraneo.*origin/s
  );
});

test('parsePackageWatches rejects an unknown destino without an explicit area', () => {
  assert.throws(
    () => parsePackageWatches(config({ watches: [{ ...validWatch, destino: 'caribe' }] }), { now: NOW }),
    /Destino desconhecido/
  );
});

test('parsePackageWatches rejects duplicate ids', () => {
  assert.throws(
    () => parsePackageWatches(config({ watches: [validWatch, { ...validWatch }] }), { now: NOW }),
    /duplicate watch id/
  );
});

test('parsePackageWatches rejects malformed files', () => {
  assert.throws(() => parsePackageWatches(null, { now: NOW }), /must contain an object/);
  assert.throws(() => parsePackageWatches({}, { now: NOW }), /"watches" array/);
  assert.throws(() => parsePackageWatches(config({ watches: [] }), { now: NOW }), /no enabled watches/);
});
