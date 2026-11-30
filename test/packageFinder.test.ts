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
    async datesFor(cardIndex) {
      const target = cards[cardIndex]!;
      // Distinct per card so tests can tell candidates apart by date, not just price.
      const dates = [
        { departDate: '2027-01-24', returnDate: '2027-01-31' },
        { departDate: '2027-01-31', returnDate: '2027-02-07' },
        { departDate: '2027-02-07', returnDate: '2027-02-14' },
        { departDate: '2027-02-14', returnDate: '2027-02-21' },
        { departDate: '2027-02-21', returnDate: '2027-02-28' }
      ];
      return [{ ...dates[cardIndex % dates.length]!, price: target.fromPrice, isBestPrice: true }];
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

test('findCheapestPackage checks every in-target cruise and picks the globally cheapest total, not just the first match', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2500, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }),
    card({ fromPrice: 2900, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }),
    card({ fromPrice: 3100, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' })
  ]);

  // The first in-target cruise (R$2500) matches a flight well within budget (R$1900, total
  // 4400) - the OLD "return on first match" behavior would stop right there. But the second
  // candidate (R$2900 cruise + R$1000 flight = total 3900) is cheaper overall, and must still
  // be checked and preferred, even though it's scanned after a match already happened.
  const flightByDate: Record<string, number> = {
    '2027-01-24': 1900,
    '2027-01-31': 1000,
    '2027-02-07': 1700
  };
  const lookupFlight: FlightLookup = async (_airport, dates) => ({
    price: flightByDate[dates.departDate] ?? 9999,
    currency: 'BRL',
    isCheapest: false,
    departDate: dates.departDate,
    returnDate: dates.returnDate
  });

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 3500 },
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3
  });

  assert.equal(result.attempts.length, 3);
  assert.equal(result.attempts.every((a) => a.outcome === 'matched'), true);
  assert.ok(result.match);
  assert.equal(result.match!.cruise.fromPrice, 2900);
  assert.equal(result.match!.flight.price, 1000);
});

test('findCheapestPackage reports inTargetCruises, cheapestOverallCruise, and cheapestFlightFound', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2500, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }), // in target
    card({ fromPrice: 2700, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }), // in target, cheapest flight
    card({ fromPrice: 4000, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }) // over target but cheapest overall cruise
  ]);

  const flightByDate: Record<string, number> = {
    '2027-01-24': 2000,
    '2027-01-31': 500, // cheapest flight found, but belongs to an in-target cruise anyway
    '2027-02-07': 100 // cheapest flight overall, but its cruise is over target so never checked
  };
  const lookupFlight: FlightLookup = async (_airport, dates) => ({
    price: flightByDate[dates.departDate] ?? 9999,
    currency: 'BRL',
    isCheapest: false,
    departDate: dates.departDate,
    returnDate: dates.returnDate
  });

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 3000 },
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3
  });

  // The 3rd candidate (R$4000) is over target, so it's never checked for a flight - only 2
  // attempts should exist even though 3 cruises were surveyed.
  assert.equal(result.attempts.length, 2);
  assert.equal(result.inTargetCruises.length, 2);
  assert.deepEqual(result.inTargetCruises.map((c) => c.fromPrice), [2500, 2700]);

  assert.ok(result.cheapestOverallCruise);
  assert.equal(result.cheapestOverallCruise!.fromPrice, 2500);

  // Cheapest flight actually found is R$500 (from the 2nd, in-target cruise) - the R$100
  // quote exists in the fixture but its cruise was never surveyed for a flight.
  assert.ok(result.cheapestFlightFound);
  assert.equal(result.cheapestFlightFound!.price, 500);

  assert.ok(result.match);
  assert.equal(result.match!.cruise.fromPrice, 2700);
});

test('findCheapestPackage reports no cheapestOverallCruise when nothing is ever within target', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2000, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }) // the only candidate, over target
  ]);
  const lookupFlight: FlightLookup = async () => ({ price: 1000, currency: 'BRL', isCheapest: false, departDate: '2027-01-24', returnDate: '2027-01-31' });

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 1500 }, // below the only cruise's price
    flightTarget: 4500
  });

  assert.equal(result.match, null);
  assert.equal(result.reason, 'no-cruise-candidates');
  assert.equal(result.inTargetCruises.length, 0);
  // cruiseFinder never opens an over-target card's date panel (that's the whole point of
  // the grace margin - it's the expensive step), so when literally nothing clears the
  // cruise target, there's no confirmed date to report here either - a deliberate trade-off
  // of this edge case's reporting detail for not paying to open every over-target card.
  assert.equal(result.cheapestOverallCruise, null);
  assert.equal(result.cheapestFlightFound, null); // never checked - no in-target cruise to check a flight for
});

test('findCheapestPackage checks flights for different in-target cruises concurrently, not one at a time', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2500, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }),
    card({ fromPrice: 2600, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }),
    card({ fromPrice: 2700, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' })
  ]);

  let inFlight = 0;
  let maxObserved = 0;
  const lookupFlight: FlightLookup = async (_airport, dates) => {
    inFlight += 1;
    maxObserved = Math.max(maxObserved, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight -= 1;
    return { price: 2000, currency: 'BRL', isCheapest: false, departDate: dates.departDate, returnDate: dates.returnDate };
  };

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 3000 },
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3,
    flightConcurrency: 3
  });

  assert.ok(maxObserved > 1, `expected overlapping flight lookups, but max observed in flight was ${maxObserved}`);
  assert.equal(result.attempts.length, 3);
  // Despite completing in whatever order the concurrent lookups finish, attempts stay in survey (price) order.
  assert.deepEqual(result.attempts.map((a) => a.cruise.fromPrice), [2500, 2600, 2700]);
});

test('findCheapestPackage survives one flight lookup throwing, reporting it as an error attempt instead of crashing', async () => {
  const client = fakeCruiseClient([
    card({ fromPrice: 2500, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }),
    card({ fromPrice: 2600, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' }),
    card({ fromPrice: 2700, embarkPort: 'Bari, Itália', disembarkPort: 'Bari, Itália' })
  ]);

  // The middle cruise's flight search blows up (a timeout, a layout change, ...) - the
  // other two must still be checked and the run must still return a result, not throw.
  const lookupFlight: FlightLookup = async (_airport, dates) => {
    if (dates.departDate === '2027-01-31') throw new Error('selectDeparture timeout');
    return { price: 2000, currency: 'BRL', isCheapest: false, departDate: dates.departDate, returnDate: dates.returnDate };
  };

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 3000 },
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3
  });

  assert.equal(result.attempts.length, 3);
  const errored = result.attempts.find((a) => a.cruise.fromPrice === 2600)!;
  assert.equal(errored.outcome, 'error');
  assert.match(errored.error ?? '', /selectDeparture timeout/);
  assert.equal(result.attempts.filter((a) => a.outcome === 'matched').length, 2);
  assert.ok(result.match); // the two cruises that didn't blow up still produce a winner
});

// The grace-margin mechanics themselves (consecutive over-target cards, glitch recovery)
// are cruiseFinder.ts's responsibility and tested there; this just confirms packageFinder
// forwards graceCardsAfterTarget through to it (nested under `cruise`) and the effect is
// visible end to end.
test('findCheapestPackage forwards graceCardsAfterTarget through to the cruise scan', async () => {
  const cards = [
    card({ fromPrice: 2000 }),
    ...Array.from({ length: 5 }, () => card({ fromPrice: 5000 })), // over target, within a grace of 20 but not of 2
    card({ fromPrice: 2100 }) // sort "glitched" and a cheap one reappears mid-scan
  ];
  const client = fakeCruiseClient(cards);
  const lookupFlight: FlightLookup = async (_airport, dates) => ({ price: 1000, currency: 'BRL', isCheapest: false, ...dates });

  const wideGrace = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 3000, graceCardsAfterTarget: 20 },
    flightTarget: 4500
  });
  assert.deepEqual(wideGrace.inTargetCruises.map((c) => c.fromPrice), [2000, 2100]);

  const narrowGrace = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 3000, graceCardsAfterTarget: 2 },
    flightTarget: 4500
  });
  assert.deepEqual(narrowGrace.inTargetCruises.map((c) => c.fromPrice), [2000]);
});

test('findCheapestPackage checks every qualifying date on the same card, not just its cheapest', async () => {
  // One itinerary (one card), three sailing dates: two within the cruise target, one in
  // high season well above it - mirrors a real MSC card with several departures.
  const client: CruiseClient = {
    async openSearch() {},
    async sortByPriceAscending() {},
    async readCurrentPageCards() {
      return [card({ fromPrice: 2000 })];
    },
    async hasNextPage() {
      return false;
    },
    async goToNextPage() {},
    async datesFor() {
      return [
        { departDate: '2027-01-10', returnDate: '2027-01-17', price: 2000, isBestPrice: true },
        { departDate: '2027-06-10', returnDate: '2027-06-17', price: 2800, isBestPrice: false },
        { departDate: '2027-08-10', returnDate: '2027-08-17', price: 5000, isBestPrice: false } // over target
      ];
    }
  };

  const flightByDate: Record<string, number> = { '2027-01-10': 2600, '2027-06-10': 1200 };
  const lookupFlight: FlightLookup = async (_airport, dates) => ({
    price: flightByDate[dates.departDate] ?? 9999,
    currency: 'BRL',
    isCheapest: false,
    departDate: dates.departDate,
    returnDate: dates.returnDate
  });

  const result = await findCheapestPackage(client, lookupFlight, {
    cruise: { ...baseCruiseConfig, target: 3000 },
    flightTarget: 4500,
    airportRadiusKm: 30,
    maxAirportTier: 3
  });

  // Both in-target dates got their own flight lookup; the over-target (high season) one on
  // the very same card never did.
  assert.equal(result.inTargetCruises.length, 2);
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(result.attempts.map((a) => a.cruise.departDate).sort(), ['2027-01-10', '2027-06-10']);

  // The cheaper TOTAL wins even though its cruise leg (R$2800) is pricier than the other
  // date's (R$2000) - the June sailing's much cheaper flight makes it the better overall deal.
  assert.ok(result.match);
  assert.equal(result.match!.cruise.departDate, '2027-06-10');
  assert.equal(result.match!.cruise.fromPrice, 2800);
  assert.equal(result.match!.flight.price, 1200);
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
