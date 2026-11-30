import test from 'node:test';
import assert from 'node:assert/strict';
import { cardMatchesPorts, findCheapestCruise, scanCruises } from '../src/cruiseFinder';
import type { CruiseCard, CruiseClient, CruiseDateOption, CruiseSearchConfig } from '../src/types';

const card = (overrides: Partial<CruiseCard> = {}): CruiseCard => ({
  nights: 7,
  roundTrip: true,
  embarkPort: 'Bari, Itália',
  disembarkPort: 'Bari, Itália',
  visitedPorts: ['Pireus (Atenas), Grécia', 'Izmir, Turquia'],
  ship: 'MSC Lirica',
  fromPrice: 2736,
  ...overrides
});

interface FakeCalls {
  opened: { area: string; minNights: number; maxNights: number } | null;
  sorted: boolean;
  pagesRead: number;
  nextPageCalls: number;
  datesCalls: number[];
}

/** Minimal stand-in for the Playwright MSC client: a fixed sequence of pages. */
function fakeClient({
  pages,
  datesByCard
}: {
  pages: CruiseCard[][];
  datesByCard?: Record<string, CruiseDateOption[] | null>;
}): CruiseClient & { calls: FakeCalls } {
  const calls: FakeCalls = { opened: null, sorted: false, pagesRead: 0, nextPageCalls: 0, datesCalls: [] };
  let currentPage = 0;

  return {
    calls,
    async openSearch(config) {
      calls.opened = config;
    },
    async sortByPriceAscending() {
      calls.sorted = true;
    },
    async readCurrentPageCards() {
      calls.pagesRead += 1;
      return pages[currentPage] ?? [];
    },
    async hasNextPage() {
      return currentPage + 1 < pages.length;
    },
    async goToNextPage() {
      currentPage += 1;
      calls.nextPageCalls += 1;
    },
    async datesFor(cardIndex) {
      calls.datesCalls.push(cardIndex);
      const key = `${currentPage}:${cardIndex}`;
      if (datesByCard && key in datesByCard) return datesByCard[key] ?? [];
      return [{ departDate: '2027-01-24', returnDate: '2027-01-31', price: pages[currentPage]![cardIndex]!.fromPrice, isBestPrice: true }];
    }
  };
}

const baseConfig: CruiseSearchConfig = { area: 'MED,MEW', minNights: 7 };

test('cardMatchesPorts requires every required port, case-insensitively, across embark/disembark/visited', () => {
  const c = card({ embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' });
  assert.equal(cardMatchesPorts(c, ['marselha']), true);
  assert.equal(cardMatchesPorts(c, ['Marselha', 'Izmir']), true);
  assert.equal(cardMatchesPorts(c, ['Barcelona']), false);
});

test('findCheapestCruise returns the first card meeting minNights, matched to its best date', async () => {
  const client = fakeClient({ pages: [[card()]] });
  const result = await findCheapestCruise(client, baseConfig);

  assert.ok(result.match);
  assert.equal(result.match!.departDate, '2027-01-24');
  assert.equal(result.match!.returnDate, '2027-01-31');
  assert.equal(result.match!.fromPrice, 2736);
  assert.equal(client.calls.opened?.minNights, 7);
  assert.equal(client.calls.sorted, true);
});

test('findCheapestCruise skips cards below minNights even when they are cheaper', async () => {
  const client = fakeClient({
    pages: [[card({ nights: 6, fromPrice: 2000 }), card({ nights: 7, fromPrice: 2736 })]]
  });
  const result = await findCheapestCruise(client, baseConfig);

  assert.equal(result.match!.fromPrice, 2736);
  assert.equal(result.match!.nights, 7);
});

test('findCheapestCruise skips cards missing a required port and keeps scanning', async () => {
  const client = fakeClient({
    pages: [
      [
        card({ fromPrice: 2736, visitedPorts: ['Izmir, Turquia'] }), // no Marselha
        card({ fromPrice: 2966, embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' })
      ]
    ]
  });
  const result = await findCheapestCruise(client, { ...baseConfig, requiredPorts: ['Marselha'] });

  assert.equal(result.match!.fromPrice, 2966);
});

test('findCheapestCruise stops once the grace margin past target is exhausted, without ever opening an over-target card', async () => {
  const client = fakeClient({
    pages: [
      [card({ fromPrice: 4600, embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' })]
    ]
  });
  // graceCardsAfterTarget: 0 means no margin at all - exhausts on the very first over-target card.
  const result = await findCheapestCruise(client, { ...baseConfig, target: 4500, graceCardsAfterTarget: 0, requiredPorts: ['Marselha'] });

  assert.equal(result.match, null);
  assert.equal(result.reason, 'price-exceeded-target');
  // Its own fromPrice already says it's over target - never worth opening its date panel.
  assert.equal(client.calls.datesCalls.length, 0);
});

test('findCheapestCruise keeps scanning past target for the grace margin, and resets it when a cheap card reappears', async () => {
  const client = fakeClient({
    pages: [
      [
        card({ fromPrice: 4800 }), // over target, within grace
        card({ fromPrice: 4900 }), // over target, within grace
        card({ fromPrice: 4200, embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' }) // sort "glitched" - cheap again
      ]
    ]
  });
  const result = await findCheapestCruise(client, { ...baseConfig, target: 4500, graceCardsAfterTarget: 5, requiredPorts: ['Marselha'] });

  assert.equal(result.match!.fromPrice, 4200);
  // Only the recovered in-target card's panel was ever opened.
  assert.deepEqual(client.calls.datesCalls, [2]);
});

test('findCheapestCruise expands an in-target card into one candidate per qualifying date, not just its cheapest', async () => {
  const client = fakeClient({
    pages: [[card({ fromPrice: 2000 })]],
    datesByCard: {
      '0:0': [
        { departDate: '2027-01-10', returnDate: '2027-01-17', price: 2000, isBestPrice: true },
        { departDate: '2027-02-10', returnDate: '2027-02-17', price: 2400, isBestPrice: false },
        { departDate: '2027-07-10', returnDate: '2027-07-17', price: 5000, isBestPrice: false } // high season, over target
      ]
    }
  });

  const candidates: number[] = [];
  for await (const event of scanCruises(client, { ...baseConfig, target: 4500 })) {
    if (event.type === 'candidate') candidates.push(event.candidate.fromPrice);
  }

  // Both in-target dates surface as their own candidate, each with its own real price -
  // the over-target (high season) date on the very same card is left out.
  assert.deepEqual(candidates, [2000, 2400]);
});

test('findCheapestCruise paginates when no card on the first page qualifies', async () => {
  const client = fakeClient({
    pages: [
      [card({ visitedPorts: ['Izmir, Turquia'] })], // page 1: no Marselha
      [card({ embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França', fromPrice: 2966 })] // page 2
    ]
  });
  const result = await findCheapestCruise(client, { ...baseConfig, requiredPorts: ['Marselha'] });

  assert.equal(result.match!.fromPrice, 2966);
  assert.equal(result.pagesScanned, 2);
  assert.equal(client.calls.nextPageCalls, 1);
});

test('findCheapestCruise reports no-results when every page is exhausted without a match', async () => {
  const client = fakeClient({ pages: [[card({ visitedPorts: ['Izmir, Turquia'] })]] });
  const result = await findCheapestCruise(client, { ...baseConfig, requiredPorts: ['Marselha'] });

  assert.equal(result.match, null);
  assert.equal(result.reason, 'pages-exhausted');
});

test('findCheapestCruise skips a card whose date cannot be confirmed, rather than guessing', async () => {
  const client = fakeClient({
    pages: [[card({ fromPrice: 2736 }), card({ fromPrice: 2966 })]],
    datesByCard: { '0:0': null }
  });
  const result = await findCheapestCruise(client, baseConfig);

  assert.equal(result.match!.fromPrice, 2966);
});
