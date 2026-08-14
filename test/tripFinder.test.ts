import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReturnWindow,
  selectDepartureCandidates,
  selectReturnsInWindow,
  dedupeTrips,
  findTrips,
  type FindTripsConfig
} from '../src/tripFinder';
import type { CalendarCell, FlightsClient, IsoDate, Money, TripCandidate } from '../src/types';

const cell = (date: IsoDate, price: number, extra: Partial<CalendarCell> = {}): CalendarCell => ({
  date,
  price,
  currency: 'BRL',
  isCheapest: false,
  selected: false,
  ...extra
});

test('buildReturnWindow spans the requested trip length', () => {
  assert.deepEqual(buildReturnWindow('2026-09-07', 10), { min: '2026-09-17', max: '2026-09-17' });
  assert.deepEqual(buildReturnWindow('2026-09-07', 10, 2), { min: '2026-09-15', max: '2026-09-19' });
  assert.equal(buildReturnWindow('nonsense', 10), null);
});

test('buildReturnWindow never produces a zero-day trip', () => {
  assert.deepEqual(buildReturnWindow('2026-09-07', 1, 5), { min: '2026-09-08', max: '2026-09-13' });
});

test('selectDepartureCandidates keeps in-range dates within slack, cheapest first', () => {
  const cells = [
    cell('2026-08-20', 3000), // before the range
    cell('2026-09-05', 4200),
    cell('2026-09-10', 3600),
    cell('2026-09-20', 9000), // far above target * slack
    cell('2026-12-01', 3100) // after the range
  ];

  const candidates = selectDepartureCandidates(cells, {
    target: 3800,
    minDate: '2026-09-01',
    maxDate: '2026-11-30'
  });

  assert.deepEqual(candidates.map((c) => c.date), ['2026-09-10', '2026-09-05']);
});

test('selectDepartureCandidates still explores the cheapest when nothing qualifies', () => {
  const cells = [cell('2026-09-05', 9000), cell('2026-09-10', 8000)];
  const candidates = selectDepartureCandidates(cells, {
    target: 3800,
    minDate: '2026-09-01',
    maxDate: '2026-09-30',
    maxDepartureCandidates: 1
  });
  assert.deepEqual(candidates.map((c) => c.date), ['2026-09-10']);
});

// The core regression: a calendar cell is already the full round-trip total, so the
// candidate's price must be carried through untouched, never added to anything.
test('selectReturnsInWindow uses the return cell price as the total, without summing', () => {
  const returnCells = [
    cell('2026-09-11', 5000),
    cell('2026-09-17', 3599),
    cell('2026-09-18', 3700),
    cell('2026-09-25', 3100) // outside the window
  ];

  const trips = selectReturnsInWindow(returnCells, '2026-09-07', {
    durationDays: 10,
    toleranceDays: 1,
    target: 3800
  });

  assert.deepEqual(trips, [
    {
      departDate: '2026-09-07',
      returnDate: '2026-09-17',
      total: 3599,
      currency: 'BRL',
      isCheapest: false,
      tripDays: 10,
      source: 'calendar'
    },
    {
      departDate: '2026-09-07',
      returnDate: '2026-09-18',
      total: 3700,
      currency: 'BRL',
      isCheapest: false,
      tripDays: 11,
      source: 'calendar'
    }
  ]);
});

test('selectReturnsInWindow excludes returns at or before the departure', () => {
  const trips = selectReturnsInWindow([cell('2026-09-07', 100)], '2026-09-07', {
    durationDays: 0,
    toleranceDays: 5
  });
  assert.deepEqual(trips, []);
});

test('dedupeTrips keeps the first occurrence of each pair', () => {
  const trip = (total: number): TripCandidate => ({
    departDate: '2026-09-07',
    returnDate: '2026-09-17',
    total,
    currency: 'BRL',
    isCheapest: false,
    tripDays: 10,
    source: 'calendar'
  });

  const trips = [trip(3599), trip(4000)];
  assert.equal(dedupeTrips(trips).length, 1);
  assert.equal(dedupeTrips(trips)[0]?.total, 3599);
});

interface FakeCalls {
  searches: Array<{ departDate: IsoDate; returnDate: IsoDate }>;
  departures: Array<{ date: IsoDate; untilDate?: IsoDate }>;
  confirmations: Array<{ departDate: IsoDate; returnDate: IsoDate }>;
  calendarOpens: Array<{ untilDate?: IsoDate } | undefined>;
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
  const calls: FakeCalls = { searches: [], departures: [], confirmations: [], calendarOpens: [] };

  return {
    calls,
    async search(pair) {
      calls.searches.push(pair);
    },
    async openDepartureCalendar(options) {
      calls.calendarOpens.push(options);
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

const baseConfig: FindTripsConfig = {
  startDate: '2026-09-01',
  months: 1,
  durationDays: 10,
  toleranceDays: 0,
  target: 3800,
  maxDepartureCandidates: 2,
  maxConfirmations: 5
};

test('findTrips returns only totals confirmed on the results page', async () => {
  const client = fakeClient({
    departureCells: [cell('2026-09-07', 3500), cell('2026-09-12', 3700)],
    returnCellsByDate: {
      '2026-09-07': [cell('2026-09-17', 3599)],
      '2026-09-12': [cell('2026-09-22', 3750)]
    },
    confirmations: {
      '2026-09-07|2026-09-17': { price: 3599, currency: 'BRL', isCheapest: false },
      // The calendar lied about this one: it is actually above target.
      '2026-09-12|2026-09-22': { price: 4900, currency: 'BRL', isCheapest: false }
    }
  });

  const result = await findTrips(client, baseConfig);

  assert.equal(result.matches.length, 1);
  const best = result.matches[0]!;
  assert.deepEqual(
    { d: best.departDate, r: best.returnDate, t: best.total },
    { d: '2026-09-07', r: '2026-09-17', t: 3599 }
  );
  assert.equal(best.source, 'results-page');
  assert.equal(best.calendarTotal, 3599);

  const rejected = result.nearMisses.find((m) => m.returnDate === '2026-09-22')!;
  assert.equal(rejected.total, 4900);
  assert.match(rejected.note!, /did not hold/);
});

test('findTrips anchors the first search on the requested trip length', async () => {
  const client = fakeClient({ departureCells: [], returnCellsByDate: {}, confirmations: {} });
  await findTrips(client, baseConfig);
  assert.deepEqual(client.calls.searches, [{ departDate: '2026-09-01', returnDate: '2026-09-11' }]);
});

test('findTrips reports a near miss when confirmation is unavailable', async () => {
  const client = fakeClient({
    departureCells: [cell('2026-09-07', 3500)],
    returnCellsByDate: { '2026-09-07': [cell('2026-09-17', 3599)] },
    confirmations: {}
  });

  const result = await findTrips(client, baseConfig);
  assert.equal(result.matches.length, 0);
  assert.match(result.nearMisses[0]!.note!, /could not confirm/);
});

test('findTrips respects the month sweep boundaries', async () => {
  const client = fakeClient({
    departureCells: [cell('2026-08-15', 3000), cell('2026-09-07', 3500), cell('2026-11-01', 3000)],
    returnCellsByDate: {},
    confirmations: {}
  });

  await findTrips(client, { ...baseConfig, months: 1 });
  assert.deepEqual(client.calls.departures.map((d) => d.date), ['2026-09-07']);
});

// Google only prices the calendar months that have been scrolled into view, so the
// client has to be told how far the sweep reaches - including the last return date.
test('findTrips tells the client how many months to price', async () => {
  const client = fakeClient({
    departureCells: [cell('2026-09-07', 3500)],
    returnCellsByDate: { '2026-09-07': [] },
    confirmations: {}
  });

  await findTrips(client, { ...baseConfig, months: 6, durationDays: 10, toleranceDays: 2 });

  // Sweep ends 2027-03-01; the longest trip from that date returns 12 days later.
  assert.deepEqual(client.calls.calendarOpens, [{ untilDate: '2027-03-13' }]);
  // A long trip can also push the return window past the rendered months.
  assert.deepEqual(client.calls.departures, [{ date: '2026-09-07', untilDate: '2026-09-19' }]);
});

test('findTrips reports how far the calendar was actually priced', async () => {
  const client = fakeClient({
    departureCells: [cell('2026-09-07', 3500), cell('2026-11-20', 3400)],
    returnCellsByDate: {},
    confirmations: {}
  });

  const result = await findTrips(client, { ...baseConfig, months: 6 });

  assert.deepEqual(result.coverage, {
    requestedFrom: '2026-09-01',
    requestedUntil: '2027-03-01',
    pricedUntil: '2026-11-20',
    complete: false
  });
});

test('findTrips reports complete coverage when the sweep is fully priced', async () => {
  const client = fakeClient({
    departureCells: [cell('2026-09-07', 3500), cell('2026-10-15', 3400)],
    returnCellsByDate: {},
    confirmations: {}
  });

  const result = await findTrips(client, { ...baseConfig, months: 1 });
  assert.equal(result.coverage.complete, true);
});
