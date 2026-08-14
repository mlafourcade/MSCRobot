import test from 'node:test';
import assert from 'node:assert/strict';
import { haversineKm } from '../src/geo';

test('haversineKm returns 0 for the same point', () => {
  assert.equal(haversineKm({ lat: 41.1171, lon: 16.8719 }, { lat: 41.1171, lon: 16.8719 }), 0);
});

test('haversineKm matches a known reference distance (Bari city to Bari airport, ~7-8km)', () => {
  const bariCity = { lat: 41.1171, lon: 16.8719 };
  const bariAirport = { lat: 41.1389, lon: 16.7606 };
  const distance = haversineKm(bariCity, bariAirport);
  assert.ok(distance > 5 && distance < 12, `expected ~7-8km, got ${distance}`);
});

test('haversineKm matches a known reference distance (Marseille to Nice, ~155km straight-line)', () => {
  const marseille = { lat: 43.2965, lon: 5.3698 };
  const nice = { lat: 43.6584, lon: 7.2159 };
  const distance = haversineKm(marseille, nice);
  assert.ok(distance > 140 && distance < 175, `expected ~155km, got ${distance}`);
});

test('haversineKm is symmetric', () => {
  const a = { lat: 41.3851, lon: 2.1734 };
  const b = { lat: 39.4699, lon: -0.3763 };
  assert.equal(haversineKm(a, b), haversineKm(b, a));
});
