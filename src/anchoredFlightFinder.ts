/**
 * Flight search anchored to fixed dates (a cruise's embark/disembark dates), with a
 * flexible arrival/departure window around them - as opposed to `tripFinder.ts`, which
 * sweeps a range of months for any pair matching a nominal trip length.
 *
 * The cruise's own dates are the two fixed points: the flight must depart on or before
 * `anchorDepart` (arrive in time to board) and return on or after `anchorReturn` (leave
 * only once the cruise is over). `maxSpanDays` caps the flight's own total trip length
 * (depart to return), so the extra slack - `maxSpanDays` minus the cruise's own night
 * count - can be spent arriving early, leaving late, or both, in any split.
 *
 * Every departure candidate in that slack is checked against the calendar (cheap), and
 * only the single best pair found is confirmed on the results page (accurate but slow) -
 * the same "calendar is a hint, results page is truth" split `tripFinder.ts` uses.
 */

import dayjs from 'dayjs';
import { addDays } from './tripFinder';
import type { FlightsClient, IsoDate, ProgressHandler, TripCandidate } from './types';

export interface AnchoredFlightConfig {
  /** Latest acceptable departure date - typically the cruise's embarkation date. */
  anchorDepart: IsoDate;
  /** Earliest acceptable return date - typically the cruise's disembarkation date. */
  anchorReturn: IsoDate;
  /** Cap on the flight's own total trip length (depart to return), in days. */
  maxSpanDays: number;
}

/**
 * Finds the cheapest round trip whose dates bracket [anchorDepart, anchorReturn], confirmed
 * on the results page. Returns null when no calendar cell in the window prices out, or when
 * the winning pair fails to confirm.
 */
export async function findAnchoredFlight(
  client: FlightsClient,
  config: AnchoredFlightConfig,
  onProgress: ProgressHandler = () => {}
): Promise<TripCandidate | null> {
  const cruiseNights = dayjs(config.anchorReturn).diff(dayjs(config.anchorDepart), 'day');
  const extraDays = Math.max(0, config.maxSpanDays - cruiseNights);
  const earliestDepart = addDays(config.anchorDepart, -extraDays);

  await client.search({ departDate: config.anchorDepart, returnDate: config.anchorReturn });
  const departureCells = await client.openDepartureCalendar({ untilDate: config.anchorDepart });
  await onProgress({
    stage: 'departure-calendar',
    anchorDate: config.anchorDepart,
    count: departureCells.length,
    coverage: {
      requestedFrom: earliestDepart,
      requestedUntil: config.anchorDepart,
      pricedUntil: departureCells[departureCells.length - 1]?.date ?? null,
      complete: true
    },
    cells: departureCells
  });

  // The exact anchor date is always worth checking even if the calendar hasn't priced it yet.
  const candidateDates = new Set(
    departureCells.filter((c) => c.date >= earliestDepart && c.date <= config.anchorDepart).map((c) => c.date)
  );
  candidateDates.add(config.anchorDepart);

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
