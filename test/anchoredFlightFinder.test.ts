import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import { findAnchoredFlight } from '../src/anchoredFlightFinder';
import type { CalendarCell, FlightsClient, IsoDate, Money } from '../src/types';

const cell = (date: IsoDate, price: number, extra: Partial<CalendarCell> = {}): CalendarCell => ({
  date,
  price,
  currency: 'BRL',
  isCheapest: false,
  selected: false,
  ...extra
});

interface FakeCalls {
  searches: Array<{ departDate: IsoDate; returnDate: IsoDate }>;
  departures: Array<{ date: IsoDate; untilDate?: IsoDate }>;
  confirmations: Array<{ departDate: IsoDate; returnDate: IsoDate }>;
}

/** Minimal stand-in for GoogleFlightsClient. */
function fakeClient({
  departureCells,
  returnCellsByDate,
  confirmations
}: {
  departureCells: CalendarCell[];
  returnCellsByDate: Record<string, CalendarCell[]>;
  confirmations: Record<string, Money>;
}): FlightsClient & { calls: FakeCalls } {
  const calls: FakeCalls = { searches: [], departures: [], confirmations: [] };

  return {
    calls,
    async search(pair) {
      calls.searches.push(pair);
    },
    async openDepartureCalendar() {
      return departureCells;
    },
    async selectDeparture(date, options) {
      calls.departures.push({ date, ...options });
      return returnCellsByDate[date] ?? [];
    },
    async confirmTotal(pair) {
      calls.confirmations.push(pair);
      return confirmations[`${pair.departDate}|${pair.returnDate}`] ?? null;
    }
  };
}

// Every test below that isn't specifically about the buffer sets preCruiseBufferDays: 0,
// so the cruise's own embark date (2027-01-24) is directly usable as the latest depart date.

test('findAnchoredFlight picks the cheapest pair bracketing the cruise dates', async () => {
  const client = fakeClient({
    departureCells: [cell('2027-01-19', 5000), cell('2027-01-20', 4000), cell('2027-01-24', 6000)],
    returnCellsByDate: {
      // depart 2027-01-19: cruise is 2027-01-24 -> 2027-01-31 (7 nights); span cap 12.
      '2027-01-19': [cell('2027-01-31', 4200), cell('2027-02-01', 3900)],
      '2027-01-20': [cell('2027-01-31', 3600)],
      '2027-01-24': [cell('2027-01-31', 8000)]
    },
    confirmations: {
      '2027-01-20|2027-01-31': { price: 3600, currency: 'BRL', isCheapest: false }
    }
  });

  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 12,
    preCruiseBufferDays: 0
  });

  assert.ok(result);
  assert.equal(result!.departDate, '2027-01-20');
  assert.equal(result!.returnDate, '2027-01-31');
  assert.equal(result!.total, 3600);
  assert.equal(result!.source, 'results-page');
});

test('findAnchoredFlight excludes return dates beyond maxSpanDays for a given departure', async () => {
  const client = fakeClient({
    departureCells: [cell('2027-01-24', 5000)],
    returnCellsByDate: {
      // depart on the anchor itself (0 extra days used); span cap 12 -> latest return 2027-02-05.
      '2027-01-24': [cell('2027-01-31', 4500), cell('2027-02-10', 1000)] // 2027-02-10 is out of range
    },
    confirmations: { '2027-01-24|2027-01-31': { price: 4500, currency: 'BRL', isCheapest: false } }
  });

  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 12,
    preCruiseBufferDays: 0
  });

  assert.ok(result);
  assert.equal(result!.returnDate, '2027-01-31');
  assert.equal(result!.total, 4500);
});

test('findAnchoredFlight falls back to the exact latest-depart pair when the calendar has nothing in the window', async () => {
  const client = fakeClient({
    departureCells: [],
    returnCellsByDate: {
      '2027-01-24': [cell('2027-01-31', 7000)]
    },
    confirmations: { '2027-01-24|2027-01-31': { price: 7000, currency: 'BRL', isCheapest: false } }
  });

  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 7, // no slack: maxSpanDays equals the cruise's own night count
    preCruiseBufferDays: 0
  });

  assert.ok(result);
  assert.equal(result!.departDate, '2027-01-24');
  assert.equal(result!.returnDate, '2027-01-31');
  assert.equal(result!.total, 7000);
});

test('findAnchoredFlight returns null when the calendar has nothing valid at all', async () => {
  const client = fakeClient({ departureCells: [], returnCellsByDate: {}, confirmations: {} });

  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 12,
    preCruiseBufferDays: 0
  });

  assert.equal(result, null);
});

test('findAnchoredFlight returns null when the winning calendar pair fails to confirm', async () => {
  const client = fakeClient({
    departureCells: [cell('2027-01-24', 4000)],
    returnCellsByDate: { '2027-01-24': [cell('2027-01-31', 4000)] },
    confirmations: {} // confirmTotal finds nothing for this pair
  });

  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 7,
    preCruiseBufferDays: 0
  });

  assert.equal(result, null);
});

test('findAnchoredFlight applies the default 3-day pre-cruise safety buffer', async () => {
  const client = fakeClient({
    departureCells: [cell('2027-01-21', 5000), cell('2027-01-24', 6000)],
    returnCellsByDate: {
      '2027-01-21': [cell('2027-01-31', 4800)],
      '2027-01-24': [cell('2027-01-31', 8000)]
    },
    confirmations: { '2027-01-21|2027-01-31': { price: 4800, currency: 'BRL', isCheapest: false } }
  });

  // No preCruiseBufferDays given - defaults to 3, so the latest usable depart date is
  // 2027-01-21 (cruise embarks 2027-01-24), not the embark date itself.
  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 15
  });

  assert.ok(result);
  assert.equal(result!.departDate, '2027-01-21');
  assert.equal(client.calls.departures.some((d) => d.date === '2027-01-24'), false);
});

test('findAnchoredFlight respects a custom preCruiseBufferDays', async () => {
  const client = fakeClient({
    departureCells: [cell('2027-01-19', 4500)],
    returnCellsByDate: { '2027-01-19': [cell('2027-01-31', 4500)] },
    confirmations: { '2027-01-19|2027-01-31': { price: 4500, currency: 'BRL', isCheapest: false } }
  });

  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 15,
    preCruiseBufferDays: 5
  });

  assert.ok(result);
  assert.equal(result!.departDate, '2027-01-19'); // 2027-01-24 minus 5 days
});

test('findAnchoredFlight bails out before touching the client when every candidate date is past the pricing horizon', async () => {
  const client = fakeClient({ departureCells: [], returnCellsByDate: {}, confirmations: {} });
  const now = dayjs('2026-12-01');
  const events: unknown[] = [];

  const result = await findAnchoredFlight(
    client,
    {
      anchorDepart: '2028-01-24', // ~420 days out from `now` - well past the 330-day horizon
      anchorReturn: '2028-01-31',
      maxSpanDays: 10,
      preCruiseBufferDays: 3,
      now
    },
    async (event) => {
      events.push(event);
    }
  );

  assert.equal(result, null);
  assert.equal(client.calls.searches.length, 0); // never even tried - no browser interaction at all
  assert.deepEqual(events, [{ stage: 'beyond-horizon', anchorDate: '2028-01-21', maxDaysAhead: 330 }]);
});

test('findAnchoredFlight still searches when the earliest candidate date is within a custom horizon', async () => {
  const client = fakeClient({
    departureCells: [cell('2027-01-24', 5000)],
    returnCellsByDate: { '2027-01-24': [cell('2027-01-31', 5000)] },
    confirmations: { '2027-01-24|2027-01-31': { price: 5000, currency: 'BRL', isCheapest: false } }
  });

  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 7,
    preCruiseBufferDays: 0,
    maxDaysAhead: 1000, // generous enough that a far-out date still clears it
    now: dayjs('2026-12-01')
  });

  assert.ok(result);
  assert.equal(client.calls.searches.length, 1);
});

test('findAnchoredFlight consumes the buffer from the extraDays budget, leaving no shopping room when maxSpanDays is tight', async () => {
  const client = fakeClient({
    // Only the exact latest-depart date (embark - 3) is offered as a candidate.
    departureCells: [cell('2027-01-15', 2000)], // far cheaper, but outside the window
    returnCellsByDate: {
      '2027-01-21': [cell('2027-01-31', 5000)]
    },
    confirmations: { '2027-01-21|2027-01-31': { price: 5000, currency: 'BRL', isCheapest: false } }
  });

  // cruiseNights=7, buffer=3 -> mandatorySpanDays=10 == maxSpanDays -> zero extra slack.
  const result = await findAnchoredFlight(client, {
    anchorDepart: '2027-01-24',
    anchorReturn: '2027-01-31',
    maxSpanDays: 10,
    preCruiseBufferDays: 3
  });

  assert.ok(result);
  assert.equal(result!.departDate, '2027-01-21');
  assert.equal(client.calls.departures.length, 1); // the far-cheaper 01-15 was never even tried
});
