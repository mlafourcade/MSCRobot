/**
 * Crosses cruise itineraries with round-trip flights to their embarkation port.
 *
 * Surveys cruise candidates past `cruise.target` - cruiseFinder's own price-ascending sort
 * is client-side and has been observed to glitch, so stopping at the very first card that
 * *looks* over target risks missing genuinely cheaper ones further down. Rather than
 * surveying every card unconditionally (safe, but slow - each one costs a real browser
 * interaction to confirm its date/price), the survey keeps going for `graceCardsAfterTarget`
 * cards past the first over-target one, then stops: enough to catch the sort resetting
 * mid-scan without paying for a full unbounded scan every single run. Every surveyed
 * candidate at or under the cruise target gets a real flight lookup (not just the first
 * one), so the result can report every in-target sailing date and its own flight price,
 * not just whichever one happened to match first.
 *
 * `lookupFlight` is a plain async function rather than a `FlightsClient`, so this module
 * stays free of Playwright and testable with a fake - the real implementation launches a
 * fresh `GoogleFlightsClient` per call, since each airport tried can differ.
 *
 * Flight lookups for different in-target cruises run concurrently (see
 * `flightConcurrency`) - the returned `attempts` array stays in survey (price) order, but
 * `onProgress` fires in completion order, which can interleave cruises in a caller's log.
 */

import { airportsNearPort, type AirportTier } from './portAirports';
import { scanCruises } from './cruiseFinder';
import type { CruiseCandidate, CruiseClient, CruiseSearchConfig, FlightQuote, IsoDate } from './types';

export const DEFAULTS = {
  // A long-haul route rarely gets cheaper through a small regional field (see
  // portAirports.ts), so tier 1 alone covers the useful search space at a fraction of the
  // cost; checking more in-target dates instead is the better use of that saved time.
  maxCruiseAttempts: 15,
  airportRadiusKm: 500,
  maxAirportTier: 1 as AirportTier,
  // Cheap to read (no flight lookup), so this can afford to be generous: a safety net
  // against an unbounded survey, not a tight budget like maxCruiseAttempts.
  maxCardsSurveyed: 200,
  // How many cards past the first one priced over cruiseTarget to keep checking, as a
  // margin against the site's price sort occasionally resetting mid-scan. Observed in
  // practice to be comfortably enough: once the sort is holding, prices climb steadily
  // past target with no cheap stragglers reappearing.
  graceCardsAfterTarget: 20,
  // Each in-flight lookup is its own browser; higher cuts wall-clock time roughly linearly
  // but costs memory/CPU and opens that many sessions against Google Flights at once.
  flightConcurrency: 3
} as const;

export type FlightLookup = (
  airport: string,
  dates: { departDate: IsoDate; returnDate: IsoDate }
) => Promise<FlightQuote | null>;

export interface PackageSearchConfig {
  /** `target` here is the cruise budget cap; see `flightTarget` for the flight's own cap. */
  cruise: CruiseSearchConfig;
  flightTarget: number;
  /** How many in-target cruise dates to check flights for before giving up. Default 15. */
  maxCruiseAttempts?: number;
  /** How far from the embarkation port to look for an alternative airport. Default 500. */
  airportRadiusKm?: number;
  /** Drop airports below this importance tier (1=major hub only .. 3=include everything). Default 1. */
  maxAirportTier?: AirportTier;
  /** Safety cap on how many cruise cards to read while surveying. Default 200. */
  maxCardsSurveyed?: number;
  /** How many cards past the first over-cruiseTarget one to keep surveying. Default 20. */
  graceCardsAfterTarget?: number;
  /** How many in-target cruises to check flights for at once. Default 3. */
  flightConcurrency?: number;
}

export type PackageAttemptOutcome = 'no-airport-mapping' | 'no-flight-found' | 'flight-over-budget' | 'matched' | 'error';

export interface PackageAttempt {
  cruise: CruiseCandidate;
  /** The airport whose flight ended up cheapest among every one tried within radius. */
  airport: string | null;
  flight: FlightQuote | null;
  outcome: PackageAttemptOutcome;
  /** Set when `outcome` is 'error' - the underlying failure, for logging. */
  error?: string;
}

export interface PackageMatch {
  cruise: CruiseCandidate;
  flight: FlightQuote;
  airport: string;
}

/** The cheapest flight price found across every attempt this run, win or not. */
export interface CheapestFlightFound extends FlightQuote {
  airport: string;
}

export interface PackageSearchResult {
  /** The cheapest fully-qualifying (both legs within budget) combination, if any. */
  match: PackageMatch | null;
  /** One entry per in-target cruise date actually checked (up to `maxCruiseAttempts`). */
  attempts: PackageAttempt[];
  /** Every surveyed cruise candidate at or under the cruise target, price order. */
  inTargetCruises: CruiseCandidate[];
  /** The single cheapest cruise candidate surveyed, regardless of target. */
  cheapestOverallCruise: CruiseCandidate | null;
  /** The cheapest flight price found across every attempt, regardless of budget. */
  cheapestFlightFound: CheapestFlightFound | null;
  reason?: 'no-cruise-candidates' | 'attempts-exhausted';
}

export type PackageProgressHandler = (attempt: PackageAttempt) => void | Promise<void>;

/**
 * Runs `worker` over `items` with at most `limit` in flight at once, returning results in
 * the same order as `items` regardless of which one finishes first.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;

  async function runNext(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index]!, index);
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, runNext));
  return results;
}

/** Tries every airport near the port, nearest first, and returns the cheapest flight found. */
async function cheapestFlightNearPort(
  lookupFlight: FlightLookup,
  port: string,
  dates: { departDate: IsoDate; returnDate: IsoDate },
  radiusKm: number,
  maxTier: AirportTier,
  target: number
): Promise<{ airport: string; flight: FlightQuote } | null> {
  let best: { airport: string; flight: FlightQuote } | null = null;

  for (const { code } of airportsNearPort(port, radiusKm, maxTier)) {
    const flight = await lookupFlight(code, dates);
    if (flight && (!best || flight.price < best.flight.price)) {
      best = { airport: code, flight };
    }
    if (flight && flight.price <= target) break; // good enough, no need to check farther airports
  }

  return best;
}

export async function findCheapestPackage(
  cruiseClient: CruiseClient,
  lookupFlight: FlightLookup,
  config: PackageSearchConfig,
  onProgress: PackageProgressHandler = () => {}
): Promise<PackageSearchResult> {
  const maxAttempts = config.maxCruiseAttempts ?? DEFAULTS.maxCruiseAttempts;
  const maxCardsSurveyed = config.maxCardsSurveyed ?? DEFAULTS.maxCardsSurveyed;
  const graceCardsAfterTarget = config.graceCardsAfterTarget ?? DEFAULTS.graceCardsAfterTarget;
  const radiusKm = config.airportRadiusKm ?? DEFAULTS.airportRadiusKm;
  const maxTier = config.maxAirportTier ?? DEFAULTS.maxAirportTier;
  const flightConcurrency = config.flightConcurrency ?? DEFAULTS.flightConcurrency;
  const cruiseTarget = config.cruise.target;

  const inTargetCruises: CruiseCandidate[] = [];
  let cheapestOverallCruise: CruiseCandidate | null = null;
  let cardsSurveyed = 0;
  let cardsPastTarget = 0;

  // Survey every candidate in price order, uncapped by target here - packageFinder applies
  // the cruise target itself below, rather than letting cruiseFinder stop the scan on it.
  // This pass is read-only (no flight lookups), so it stays sequential - it's one browser
  // paging through cruise cards, nothing to parallelize.
  const surveyConfig: CruiseSearchConfig = { ...config.cruise, target: undefined };

  for await (const event of scanCruises(cruiseClient, surveyConfig)) {
    if (event.type === 'exhausted') break;

    const cruise = event.candidate;
    cardsSurveyed += 1;

    if (!cheapestOverallCruise || cruise.fromPrice < cheapestOverallCruise.fromPrice) {
      cheapestOverallCruise = cruise;
    }

    const withinCruiseTarget = cruiseTarget === undefined || cruise.fromPrice <= cruiseTarget;
    if (withinCruiseTarget) {
      inTargetCruises.push(cruise);
    } else if (cruiseTarget !== undefined) {
      // Past target - keep going for a grace margin in case the site's sort resets
      // mid-scan (observed before), rather than trusting the very first over-target card.
      cardsPastTarget += 1;
      if (cardsPastTarget >= graceCardsAfterTarget) break;
    }

    if (cardsSurveyed >= maxCardsSurveyed) break;
  }

  // Flight lookups are independent per cruise (each opens its own browser), so up to
  // `flightConcurrency` of them run at once instead of one after another - the dominant
  // cost is wall-clock time spent waiting on Google Flights, not local CPU.
  const toCheck = inTargetCruises.slice(0, maxAttempts);

  const attempts = await mapWithConcurrency(toCheck, flightConcurrency, async (cruise) => {
    const dates = { departDate: cruise.departDate, returnDate: cruise.returnDate };
    let attempt: PackageAttempt;

    if (!airportsNearPort(cruise.embarkPort, radiusKm, maxTier).length) {
      attempt = { cruise, airport: null, flight: null, outcome: 'no-airport-mapping' };
    } else {
      try {
        const best = await cheapestFlightNearPort(lookupFlight, cruise.embarkPort, dates, radiusKm, maxTier, config.flightTarget);
        const outcome: PackageAttemptOutcome = !best
          ? 'no-flight-found'
          : best.flight.price > config.flightTarget
            ? 'flight-over-budget'
            : 'matched';

        attempt = { cruise, airport: best?.airport ?? null, flight: best?.flight ?? null, outcome };
        // No early return: every in-target date gets checked, so the result can report
        // each one's own flight price, not just whichever matched first.
      } catch (error) {
        // One flaky flight search (a timeout, a layout change) must not cost every other
        // in-target cruise's result too - especially now that the cruise-side survey alone
        // can run long, losing all of it to a single page's hiccup would be far worse than
        // before this was exhaustive.
        attempt = { cruise, airport: null, flight: null, outcome: 'error', error: (error as Error).message };
      }
    }

    await onProgress(attempt);
    return attempt;
  });

  const confirmed = attempts.filter(
    (a): a is PackageAttempt & { flight: FlightQuote; airport: string } => a.flight !== null && a.airport !== null
  );

  const cheapestFlightFound = confirmed
    .slice()
    .sort((a, b) => a.flight.price - b.flight.price)
    .map((a): CheapestFlightFound => ({ ...a.flight, airport: a.airport }))[0] ?? null;

  const bestMatch = confirmed
    .filter((a) => a.outcome === 'matched')
    .sort((a, b) => a.cruise.fromPrice + a.flight.price - (b.cruise.fromPrice + b.flight.price))[0];

  return {
    match: bestMatch ? { cruise: bestMatch.cruise, flight: bestMatch.flight, airport: bestMatch.airport } : null,
    attempts,
    inTargetCruises,
    cheapestOverallCruise,
    cheapestFlightFound,
    reason: bestMatch ? undefined : attempts.length || inTargetCruises.length ? 'attempts-exhausted' : 'no-cruise-candidates'
  };
}
