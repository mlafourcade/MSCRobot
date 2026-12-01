/**
 * Flight search anchored to fixed dates (a cruise's embark/disembark dates), with a
 * flexible arrival/departure window around them - as opposed to `tripFinder.ts`, which
 * sweeps a range of months for any pair matching a nominal trip length.
 *
 * The cruise's own dates are the two fixed points, but the flight must land with a safety
 * margin to spare, not right up against the wire: `preCruiseBufferDays` pushes the latest
 * acceptable arrival back from the embarkation date itself, so a delayed or rebooked
 * flight still leaves time to reach the ship. The return flight, on the other hand, may
 * depart no earlier than the disembarkation date. `maxSpanDays` caps the flight's own
 * total trip length (depart to return); whatever slack remains after the mandatory
 * pre-cruise buffer can be spent arriving earlier still, leaving later, or both.
 *
 * Every departure candidate in that slack is checked against the calendar (cheap), and
 * only the single best pair found is confirmed on the results page (accurate but slow) -
 * the same "calendar is a hint, results page is truth" split `tripFinder.ts` uses.
 *
 * Google Flights only prices dates roughly `maxDaysAhead` out (see googleFlights.ts's
 * header for how that number was measured) - beyond it, calendar cells for a specific date
 * never render, so `selectDeparture` ends up retrying a wait that can only time out. A
 * cruise far enough in the future pushes every candidate departure date past that horizon,
 * so this is checked once, up front, before any browser interaction at all.
 */

import dayjs, { type Dayjs } from 'dayjs';
import { addDays } from './tripFinder';
import type { FlightsClient, IsoDate, ProgressHandler, TripCandidate } from './types';

export const DEFAULTS = {
  /** Days the flight must land ahead of the cruise's own embarkation date. */
  preCruiseBufferDays: 3,
  /** Google Flights' own pricing horizon, in days from today - see googleFlights.ts. */
  maxDaysAhead: 330
} as const;

export interface AnchoredFlightConfig {
  /** The cruise's embarkation date - the flight must arrive at least `preCruiseBufferDays` before this. */
  anchorDepart: IsoDate;
  /** Earliest acceptable return date - typically the cruise's disembarkation date. */
  anchorReturn: IsoDate;
  /** Cap on the flight's own total trip length (depart to return), in days. */
  maxSpanDays: number;
  /** Safety margin, in days, the flight must land ahead of the cruise. Default 3. */
  preCruiseBufferDays?: number;
  /** Google Flights' own pricing horizon, in days from today. Default 330 (see googleFlights.ts). */
  maxDaysAhead?: number;
  /** Injectable for tests; defaults to the real current time. */
  now?: Dayjs;
}

/**
 * Finds the cheapest round trip that respects the pre-cruise safety margin and brackets
 * [anchorDepart, anchorReturn], confirmed on the results page. Returns null when no
 * calendar cell in the window prices out, or when the winning pair fails to confirm.
 */
export async function findAnchoredFlight(
  client: FlightsClient,
  config: AnchoredFlightConfig,
  onProgress: ProgressHandler = () => {}
): Promise<TripCandidate | null> {
  const preCruiseBufferDays = config.preCruiseBufferDays ?? DEFAULTS.preCruiseBufferDays;

  // The latest the flight may land is the buffer's worth of days before the ship sails -
  // not the sail date itself. Everything below treats this as the hard ceiling.
  const latestDepart = addDays(config.anchorDepart, -preCruiseBufferDays);

  const cruiseNights = dayjs(config.anchorReturn).diff(dayjs(config.anchorDepart), 'day');
  const mandatorySpanDays = cruiseNights + preCruiseBufferDays;
  const extraDays = Math.max(0, config.maxSpanDays - mandatorySpanDays);
  const earliestDepart = addDays(latestDepart, -extraDays);

  // If even the earliest candidate in the window is past the horizon, every later one is
  // too - nothing in this search could ever come back bookable.
  const maxDaysAhead = config.maxDaysAhead ?? DEFAULTS.maxDaysAhead;
  const now = config.now ?? dayjs();
  if (dayjs(earliestDepart).diff(now, 'day') > maxDaysAhead) {
    await onProgress({ stage: 'beyond-horizon', anchorDate: earliestDepart, maxDaysAhead });
    return null;
  }

  await client.search({ departDate: latestDepart, returnDate: config.anchorReturn });
  const departureCells = await client.openDepartureCalendar({ untilDate: latestDepart });
  await onProgress({
    stage: 'departure-calendar',
    anchorDate: latestDepart,
    count: departureCells.length,
    coverage: {
      requestedFrom: earliestDepart,
      requestedUntil: latestDepart,
      pricedUntil: departureCells[departureCells.length - 1]?.date ?? null,
      complete: true
    },
    cells: departureCells
  });

  // The latest allowed date is always worth checking even if the calendar hasn't priced it yet.
  const candidateDates = new Set(
    departureCells.filter((c) => c.date >= earliestDepart && c.date <= latestDepart).map((c) => c.date)
  );
  candidateDates.add(latestDepart);

  let best: TripCandidate | null = null;

  for (const departDate of Array.from(candidateDates).sort()) {
    const latestReturn = addDays(departDate, config.maxSpanDays);
    const returnCells = await client.selectDeparture(departDate, { untilDate: latestReturn });
    await onProgress({ stage: 'return-calendar', anchorDate: departDate, count: returnCells.length, cells: returnCells });

    for (const cell of returnCells) {
      if (cell.date < config.anchorReturn || cell.date > latestReturn) continue;
      if (best && cell.price >= best.total) continue;

      best = {
        departDate,
        returnDate: cell.date,
        total: cell.price,
        currency: cell.currency,
        isCheapest: cell.isCheapest,
        tripDays: dayjs(cell.date).diff(dayjs(departDate), 'day'),
        source: 'calendar'
      };
    }
  }

  if (!best) return null;

  // The calendar is a hint; only a confirmed total is trustworthy enough to act on.
  const confirmed = await client.confirmTotal({ departDate: best.departDate, returnDate: best.returnDate });
  await onProgress({ stage: 'confirm', trip: best, actual: confirmed });
  if (!confirmed || !Number.isFinite(confirmed.price)) return null;

  return {
    ...best,
    total: confirmed.price,
    currency: confirmed.currency ?? best.currency,
    calendarTotal: best.total,
    drift: Number((confirmed.price - best.total).toFixed(2)),
    source: 'results-page'
  };
}
