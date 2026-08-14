import test from 'node:test';
import assert from 'node:assert/strict';
import { airportForPort, airportsNearPort, cityFromPort } from '../src/portAirports';

test('cityFromPort strips parenthetical region and country suffix', () => {
  assert.equal(cityFromPort('Bari, Itália'), 'Bari');
  assert.equal(cityFromPort('Marselha (Provença), França'), 'Marselha');
  assert.equal(cityFromPort('Civitavecchia (Roma) , Itália'), 'Civitavecchia');
});

test('airportForPort resolves known embarkation ports, case-insensitively', () => {
  assert.equal(airportForPort('Bari, Itália'), 'BRI');
  assert.equal(airportForPort('Marselha (Provença), França'), 'MRS');
  assert.equal(airportForPort('Civitavecchia (Roma), Itália'), 'FCO');
  assert.equal(airportForPort('MARSELHA (Provença), França'), 'MRS');
});

test('airportForPort returns null for a city not yet mapped', () => {
  assert.equal(airportForPort('Kusadasi, Turquia'), null);
});

test('airportsNearPort returns every known airport within radius, major hubs before regional fields', () => {
  const nearby = airportsNearPort('Marselha (Provença), França', 200);
  const codes = nearby.map((a) => a.code);

  assert.ok(codes.includes('MRS'));
  assert.equal(codes[0], 'MRS'); // MRS is both the nearest airport and a tier-2 hub

  // Tiers must be non-decreasing overall...
  assert.deepEqual(
    nearby.map((a) => a.tier),
    nearby.map((a) => a.tier).slice().sort((a, b) => a - b)
  );
  // ...and within each tier, distance must be ascending.
  for (const tier of [1, 2, 3] as const) {
    const distances = nearby.filter((a) => a.tier === tier).map((a) => a.distanceKm);
    assert.deepEqual(distances, distances.slice().sort((a, b) => a - b));
  }
  // Every listed distance must actually respect the radius.
  nearby.forEach((a) => assert.ok(a.distanceKm <= 200));
});

test('airportsNearPort puts a farther major hub before a closer small regional field', () => {
  const nearby = airportsNearPort('Bari, Itália', 500);
  const codes = nearby.map((a) => a.code);

  // BDS (~104km, tier 3) is much closer than FCO (~393km, tier 1), but FCO should rank first.
  assert.ok(codes.indexOf('FCO') < codes.indexOf('BDS'));
});

test('airportsNearPort excludes airports beyond the radius', () => {
  const veryClose = airportsNearPort('Marselha (Provença), França', 20);
  assert.deepEqual(
    veryClose.map((a) => a.code),
    ['MRS']
  );
});

test('airportsNearPort maxTier drops lower tiers even when closer', () => {
  const hubsOnly = airportsNearPort('Bari, Itália', 500, 1);
  assert.deepEqual(
    hubsOnly.map((a) => a.code),
    ['FCO']
  );
});

test('airportsNearPort returns an empty list for an unmapped port', () => {
  assert.deepEqual(airportsNearPort('Kusadasi, Turquia', 200), []);
});
