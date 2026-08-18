import test from 'node:test';
import assert from 'node:assert/strict';
import { findCheapestPackage, type FlightLookup } from '../src/packageFinder';
import type { CruiseCard, CruiseClient, CruiseSearchConfig } from '../src/types';

const card = (overrides: Partial<CruiseCard> = {}): CruiseCard => ({
  nights: 7,
  roundTrip: true,
  embarkPort: 'Bari, Itália',
  disembarkPort: 'Bari, Itália',
  visitedPorts: ['Pireus (Atenas), Grécia'],
  ship: 'MSC Lirica',
  fromPrice: 2736,
  ...overrides
});

/** Minimal stand-in for MscCruisesClient: a fixed single page of cards. */
function fakeCruiseClient(cards: CruiseCard[]): CruiseClient {
  return {
    async openSearch() {},
    async sortByPriceAscending() {},
    async readCurrentPageCards() {
      return cards;
    },
    async hasNextPage() {
      return false;
    },
    async goToNextPage() {},
    async bestDateFor(cardIndex) {
      const target = cards[cardIndex]!;
      return { departDate: '2027-01-24', returnDate: '2027-01-31', price: target.fromPrice, isBestPrice: true };
    }
  };
}

const baseCruiseConfig: CruiseSearchConfig = { area: 'MED,MEW', minNights: 7 };

test('findCheapestPackage matches the cheapest cruise when its flight is within budget', async () => {
  const client = fakeCruiseClient([card()]);
  const lookupFlight: FlightLookup = async () => ({ price: 3000, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' });

  // airportRadiusKm: 30, maxAirportTier: 3 keeps this scoped to Bari's own airport (BRI,
  // ~10km) - the default tier-1-only search would reach past it to FCO (~393km) instead.
  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: baseCruiseConfig,
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3
  });

  assert.ok(result.match);
  assert.equal(result.match!.cruise.fromPrice, 2736);
  assert.equal(result.match!.airport, 'BRI');
  assert.equal(result.match!.flight.price, 3000);
  assert.equal(result.attempts.length, 1);
  assert.equal(result.attempts[0]!.outcome, 'matched');
});

test('findCheapestPackage falls through to the next-cheapest cruise when the first flight is over budget', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2736, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }),
    card({ fromPrice: 2966, embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' })
  ]);

  const lookupFlight: FlightLookup = async (airport) =>
    airport === 'BRI' ? { price: 6000, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' } : { price: 3200, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' };

  // airportRadiusKm: 30, maxAirportTier: 3 keeps this scoped to one airport per port (BRI
  // ~10km, MRS ~20km; their next-nearest alternatives are 60km+ away), isolating the
  // "next cruise candidate" behavior from the separate "next airport" behavior tested below.
  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: baseCruiseConfig,
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3
  });

  assert.ok(result.match);
  assert.equal(result.match!.cruise.fromPrice, 2966);
  assert.equal(result.match!.airport, 'MRS');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0]!.outcome, 'flight-over-budget');
  assert.equal(result.attempts[1]!.outcome, 'matched');
});

test('findCheapestPackage skips a cruise whose embarkation port has no known airport', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2500, embarkPort: 'Umtown, Nowhere', disembarkPort: 'Umtown, Nowhere' }),
    card({ fromPrice: 2966, embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' })
  ]);
  const lookupFlight: FlightLookup = async () => ({ price: 3200, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' });

  const result = await findCheapestPackage(client, lookupFlight, { cruise: baseCruiseConfig, flightTarget: 4500 });

  assert.ok(result.match);
  assert.equal(result.match!.cruise.fromPrice, 2966);
  assert.equal(result.attempts[0]!.outcome, 'no-airport-mapping');
  assert.equal(result.attempts[0]!.airport, null);
});

test('findCheapestPackage stops after maxCruiseAttempts and reports attempts-exhausted', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2500 }),
    card({ fromPrice: 2600 }),
    card({ fromPrice: 2700 })
  ]);
  const lookupFlight: FlightLookup = async () => ({ price: 9000, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' }); // always over budget

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: baseCruiseConfig,
    flightTarget: 4500,
    maxCruiseAttempts: 2
  });

  assert.equal(result.match, null);
  assert.equal(result.reason, 'attempts-exhausted');
  assert.equal(result.attempts.length, 2);
});

test('findCheapestPackage reports no-cruise-candidates when the cruise scan itself finds nothing', async () => {
  const client = fakeCruiseClient([]);
  const lookupFlight: FlightLookup = async () => ({ price: 3000, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' });

  const result = await findCheapestPackage(client, lookupFlight, { cruise: baseCruiseConfig, flightTarget: 4500 });

  assert.equal(result.match, null);
  assert.equal(result.reason, 'no-cruise-candidates');
  assert.equal(result.attempts.length, 0);
});

test('findCheapestPackage treats a null flight (nothing confirmed) as a rejected attempt, not a crash', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2736 }),
    card({ fromPrice: 2966, embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' })
  ]);
  const lookupFlight: FlightLookup = async (airport) => (airport === 'BRI' ? null : { price: 3200, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' });

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: baseCruiseConfig,
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3
  });

  assert.ok(result.match);
  assert.equal(result.attempts[0]!.outcome, 'no-flight-found');
  assert.equal(result.match!.airport, 'MRS');
});

test('findCheapestPackage tries a secondary airport within radius when the nearest one is over budget', async () => {
  const client = fakeCruiseClient([card({ embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' })]);

  // BRI (Bari itself) is expensive; BDS (Brindisi, ~100km away) is within the 200km
  // default radius and cheap enough - no need to fall back to a different cruise at all.
  const lookupFlight: FlightLookup = async (airport) =>
    airport === 'BRI' ? { price: 6000, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' } : { price: 3200, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' };

  const result = await findCheapestPackage(client, lookupFlight, { cruise: baseCruiseConfig, flightTarget: 4500 });

  assert.ok(result.match);
  assert.equal(result.match!.cruise.fromPrice, 2736);
  assert.notEqual(result.match!.airport, 'BRI');
  assert.equal(result.match!.flight.price, 3200);
  assert.equal(result.attempts.length, 1);
});

test('findCheapestPackage maxAirportTier restricts the search to major hubs, skipping the tiny regional field', async () => {
  const client = fakeCruiseClient([card({ embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' })]);
  const tried: string[] = [];
  // BRI (Bari itself, tier 3) would be cheap; FCO (Rome, tier 1, ~393km) is pricier but the
  // only tier-1 airport within radius - maxAirportTier: 1 must skip BRI entirely.
  const lookupFlight: FlightLookup = async (airport) => {
    tried.push(airport);
    return airport === 'BRI' ? { price: 1000, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' } : { price: 4000, currency: 'BRL', isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31' };
  };

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: baseCruiseConfig,
    flightTarget: 4500,
    airportRadiusKm: 500,
    maxAirportTier: 1
  });

  assert.deepEqual(tried, ['FCO']);
  assert.ok(result.match);
  assert.equal(result.match!.airport, 'FCO');
  assert.equal(result.match!.flight.price, 4000);
});

test('findCheapestPackage keeps the cheapest airport tried even when none reach budget', async () => {
  const client = fakeCruiseClient([card({ embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' })]);
  // Within 200km of Bari (tier <=3): BRI (~10km), BDS (~104km), FOG (~117km) - all above budget here.
  const prices: Record<string, number> = { BRI: 9000, BDS: 8000, FOG: 8500 };
  const lookupFlight: FlightLookup = async (airport) => ({
    price: prices[airport] ?? 9999,
    currency: 'BRL',
    isCheapest: false, departDate: '2027-01-20', returnDate: '2027-01-31'
  });

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: baseCruiseConfig,
    flightTarget: 4500,
    maxCruiseAttempts: 1,
    airportRadiusKm: 200,
    maxAirportTier: 3
  });

  assert.equal(result.match, null);
  assert.equal(result.attempts[0]!.outcome, 'flight-over-budget');
  // Every in-radius airport was tried; the cheapest one found (BDS) is what gets reported.
  assert.equal(result.attempts[0]!.airport, 'BDS');
  assert.equal(result.attempts[0]!.flight!.price, 8000);
});
