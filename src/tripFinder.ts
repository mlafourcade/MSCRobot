/**
 * Trip search logic.
 *
 * The important domain fact: a Google Flights calendar cell already holds the *total*
 * round-trip price for the pair (selected departure, that cell's date). Leg prices are
 * never exposed, so totals must never be added together.
 *
 * Verified against the live site: with departure fixed at 2026-09-07, the return cell
 * for 2026-09-17 read "3599 Brazilian reals" and the results page for that exact pair
 * read "From 3599 Brazilian reals round trip total".
 *
 * Departure-calendar values are only a hint: they are computed against whatever return
 * date happens to be selected at the time, so they drift. They are used to rank which
 * departures are worth opening, never as a final answer. Every result that reaches the
 * user is re-read from the results page for its own concrete pair.
 */

import dayjs from 'dayjs';
import type {
  CalendarCell,
  Coverage,
  FlightsClient,
  IsoDate,
  ProgressHandler,
  SearchResult,
  TripCandidate
} from './types';

export const DEFAULTS = {
  durationDays: 10,
  toleranceDays: 0,
  candidateSlack: 1.25,
  maxDepartureCandidates: 8,
  maxConfirmations: 5,
  confirmTolerance: 0.05
} as const;

export interface DepartureSelection {
  target?: number | undefined;
  minDate?: IsoDate | undefined;
  maxDate?: IsoDate | undefined;
  candidateSlack?: number | undefined;
  maxDepartureCandidates?: number | undefined;
}

export interface ReturnSelection {
  durationDays?: number | undefined;
  toleranceDays?: number | undefined;
  target?: number | undefined;
}

export interface FindTripsConfig {
  startDate: IsoDate;
  months: number;
  durationDays: number;
  toleranceDays: number;
  target: number;
  maxDepartureCandidates?: number;
  maxConfirmations?: number;
  candidateSlack?: number;
  confirmTolerance?: number;
}

export function addDays(date: IsoDate, days: number): IsoDate {
  return dayjs(date).add(days, 'day').format('YYYY-MM-DD');
}

/** Inclusive ISO date range for a return leg, given the desired trip length. */
export function buildReturnWindow(
  departDate: IsoDate,
  durationDays: number,
  toleranceDays = 0
): { min: IsoDate; max: IsoDate } | null {
  const base = dayjs(departDate);
  if (!base.isValid()) return null;

  const shortest = Math.max(1, durationDays - toleranceDays);
  const longest = durationDays + toleranceDays;

  return { min: addDays(departDate, shortest), max: addDays(departDate, longest) };
}

/**
 * Chooses which departure dates are worth opening, cheapest first.
 *
 * Anything at or below `target * candidateSlack` qualifies; the slack absorbs the drift
 * in departure-calendar pricing so a viable pair is not discarded before it is checked.
 * When nothing qualifies the cheapest few are still explored, so the run can report how
 * far the market is from the target instead of returning an empty result.
 */
export function selectDepartureCandidates(
  cells: readonly CalendarCell[],
  options: DepartureSelection = {}
): CalendarCell[] {
  const { target, minDate, maxDate } = options;
  const slack = options.candidateSlack ?? DEFAULTS.candidateSlack;
  const limit = options.maxDepartureCandidates ?? DEFAULTS.maxDepartureCandidates;

  const inRange = cells
    .filter((cell) => !minDate || cell.date >= minDate)
    .filter((cell) => !maxDate || cell.date <= maxDate)
    .slice()
    .sort((a, b) => a.price - b.price || a.date.localeCompare(b.date));

  if (!target) return inRange.slice(0, limit);

  const qualifying = inRange.filter((cell) => cell.price <= target * slack);
  return (qualifying.length ? qualifying : inRange).slice(0, limit);
}

/**
 * Picks return dates that both fit the requested trip length and meet the target.
 * Each candidate's price is the full round-trip total for the pair.
 */
export function selectReturnsInWindow(
  cells: readonly CalendarCell[],
  departDate: IsoDate,
  options: ReturnSelection = {}
): TripCandidate[] {
  const durationDays = options.durationDays ?? DEFAULTS.durationDays;
  const toleranceDays = options.toleranceDays ?? DEFAULTS.toleranceDays;
  const { target } = options;

  const window = buildReturnWindow(departDate, durationDays, toleranceDays);
  if (!window) return [];

  return cells
    .filter((cell) => cell.date >= window.min && cell.date <= window.max)
    .filter((cell) => cell.date > departDate)
    .filter((cell) => !target || cell.price <= target)
    .map<TripCandidate>((cell) => ({
      departDate,
      returnDate: cell.date,
      total: cell.price,
      currency: cell.currency,
      isCheapest: cell.isCheapest,
      tripDays: dayjs(cell.date).diff(dayjs(departDate), 'day'),
      source: 'calendar'
    }))
    .sort((a, b) => a.total - b.total || a.returnDate.localeCompare(b.returnDate));
}

export function rankTrips(trips: readonly TripCandidate[]): TripCandidate[] {
  return trips.slice().sort((a, b) => a.total - b.total || a.departDate.localeCompare(b.departDate));
}

export function dedupeTrips(trips: readonly TripCandidate[]): TripCandidate[] {
  const seen = new Set<string>();
  return trips.filter((trip) => {
    const key = `${trip.departDate}|${trip.returnDate}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Runs a full search against an injected client, so this stays unit-testable without a
 * browser.
 */
export async function findTrips(
  client: FlightsClient,
  config: FindTripsConfig,
  onProgress: ProgressHandler = () => {}
): Promise<SearchResult> {
  const settings = { ...DEFAULTS, ...config };
  const {
    startDate,
    months,
    durationDays,
    toleranceDays,
    target,
    maxConfirmations,
    confirmTolerance
  } = settings;

  const minDate = dayjs(startDate).format('YYYY-MM-DD');
  const maxDate = dayjs(startDate).add(months, 'month').format('YYYY-MM-DD');

  // Anchor the first page load on a pair that already matches the requested trip length,
  // so the calendar opens with sensible pricing context.
  await client.search({ departDate: minDate, returnDate: addDays(minDate, durationDays) });

  // Google only prices the months scrolled into view, so the client is told how far the
  // sweep needs to reach. The last return date matters too, not just the last departure.
  const untilDate = addDays(maxDate, durationDays + toleranceDays);
  const calendarSnapshot = await client.openDepartureCalendar({ untilDate });

  const lastCell = calendarSnapshot[calendarSnapshot.length - 1];
  const pricedUntil = lastCell ? lastCell.date : null;
  const coverage: Coverage = {
    requestedFrom: minDate,
    requestedUntil: maxDate,
    pricedUntil,
    complete: Boolean(pricedUntil && pricedUntil >= maxDate)
  };

  await onProgress({
    stage: 'departure-calendar',
    anchorDate: addDays(minDate, durationDays),
    count: calendarSnapshot.length,
    coverage,
    cells: calendarSnapshot
  });

  const candidates = selectDepartureCandidates(calendarSnapshot, {
    target,
    minDate,
    maxDate,
    candidateSlack: settings.candidateSlack,
    maxDepartureCandidates: settings.maxDepartureCandidates
  });
  await onProgress({ stage: 'candidates', candidates: candidates.map((c) => c.date) });

  const found: TripCandidate[] = [];
  const nearMisses: TripCandidate[] = [];

  for (const candidate of candidates) {
    const window = buildReturnWindow(candidate.date, durationDays, toleranceDays);
    const returnCells = await client.selectDeparture(
      candidate.date,
      window ? { untilDate: window.max } : {}
    );
    await onProgress({
      stage: 'return-calendar',
      anchorDate: candidate.date,
      count: returnCells.length,
      cells: returnCells
    });

    const withinTarget = selectReturnsInWindow(returnCells, candidate.date, {
      durationDays,
      toleranceDays,
      target
    });
    found.push(...withinTarget);

    if (!withinTarget.length) {
      // Keep the best option in the window anyway, to report how close the market got.
      const anyInWindow = selectReturnsInWindow(returnCells, candidate.date, {
        durationDays,
        toleranceDays
      });
      const best = anyInWindow[0];
      if (best) nearMisses.push(best);
    }
  }

  // Confirm the best candidates against the results page for their own pair. Calendar
  // pricing is indicative; only a confirmed total is allowed to trigger a notification.
  const confirmed: TripCandidate[] = [];
  for (const trip of rankTrips(dedupeTrips(found)).slice(0, maxConfirmations)) {
    const actual = await client.confirmTotal({
      departDate: trip.departDate,
      returnDate: trip.returnDate
    });
    await onProgress({ stage: 'confirm', trip, actual });

    if (!actual || !Number.isFinite(actual.price)) {
      nearMisses.push({ ...trip, note: 'could not confirm on the results page' });
      continue;
    }

    const entry: TripCandidate = {
      ...trip,
      total: actual.price,
      currency: actual.currency ?? trip.currency,
      calendarTotal: trip.total,
      drift: Number((actual.price - trip.total).toFixed(2)),
      source: 'results-page'
    };

    if (actual.price <= target) {
      confirmed.push(entry);
    } else if (actual.price <= target * (1 + confirmTolerance)) {
      nearMisses.push({ ...entry, note: 'just above target after confirmation' });
    } else {
      nearMisses.push({ ...entry, note: 'calendar price did not hold on the results page' });
    }
  }

  return {
    matches: rankTrips(confirmed),
    nearMisses: rankTrips(dedupeTrips(nearMisses)),
    departuresExplored: candidates.length,
    coverage,
    calendarSnapshot
  };
}
