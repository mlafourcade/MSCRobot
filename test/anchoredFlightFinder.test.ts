import test from 'node:test';
import assert from 'node:assert/strict';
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
    maxSpanDays: 12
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
    maxSpanDays: 12
  });

  assert.ok(result);
  assert.equal(result!.returnDate, '2027-01-31');
  assert.equal(result!.total, 4500);
});

test('findAnchoredFlight falls back to the exact anchor pair when the calendar has nothing in the window', async () => {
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
    maxSpanDays: 7 // no slack: maxSpanDays equals the cruise's own night count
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
    maxSpanDays: 12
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
    maxSpanDays: 7
  });

  assert.equal(result, null);
});
