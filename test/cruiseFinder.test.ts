import test from 'node:test';
import assert from 'node:assert/strict';
import { cardMatchesPorts, findCheapestCruise } from '../src/cruiseFinder';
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
  bestDateCalls: number[];
}

/** Minimal stand-in for the Playwright MSC client: a fixed sequence of pages. */
function fakeClient({
  pages,
  datesByCard
}: {
  pages: CruiseCard[][];
  datesByCard?: Record<string, CruiseDateOption | null>;
}): CruiseClient & { calls: FakeCalls } {
  const calls: FakeCalls = { opened: null, sorted: false, pagesRead: 0, nextPageCalls: 0, bestDateCalls: [] };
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
    async bestDateFor(cardIndex) {
      calls.bestDateCalls.push(cardIndex);
      const key = `${currentPage}:${cardIndex}`;
      if (datesByCard && key in datesByCard) return datesByCard[key]!;
      return { departDate: '2027-01-24', returnDate: '2027-01-31', price: pages[currentPage]![cardIndex]!.fromPrice, isBestPrice: true };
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

test('findCheapestCruise stops as soon as price exceeds target, without scanning further', async () => {
  const client = fakeClient({
    pages: [
      [card({ fromPrice: 4600, embarkPort: 'Marselha (Provença), França', disembarkPort: 'Marselha (Provença), França' })]
    ]
  });
  const result = await findCheapestCruise(client, { ...baseConfig, target: 4500, requiredPorts: ['Marselha'] });

  assert.equal(result.match, null);
  assert.equal(result.reason, 'price-exceeded-target');
  // The port-matching card was never reached because price ordering says nothing cheaper follows.
  assert.equal(client.calls.bestDateCalls.length, 0);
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
