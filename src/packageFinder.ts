/**
 * Crosses cruise itineraries with round-trip flights to their embarkation port.
 *
 * Surveys cruise candidates uncapped by `cruise.target` - cruiseFinder's own price-ascending
 * sort is client-side and has been observed to glitch, so stopping at the first card that
 * *looks* over target risks missing genuinely cheaper ones further down. Every surveyed
 * candidate at or under the cruise target gets a real flight lookup (not just the first
 * one), so the result can report every in-target sailing date and its own flight price,
 * not just whichever one happened to match first.
 *
 * `lookupFlight` is a plain async function rather than a `FlightsClient`, so this module
 * stays free of Playwright and testable with a fake - the real implementation launches a
 * fresh `GoogleFlightsClient` per call, since each airport tried can differ.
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
  maxCardsSurveyed: 200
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
}

export type PackageAttemptOutcome = 'no-airport-mapping' | 'no-flight-found' | 'flight-over-budget' | 'matched';

export interface PackageAttempt {
  cruise: CruiseCandidate;
  /** The airport whose flight ended up cheapest among every one tried within radius. */
  airport: string | null;
  flight: FlightQuote | null;
  outcome: PackageAttemptOutcome;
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
  const radiusKm = config.airportRadiusKm ?? DEFAULTS.airportRadiusKm;
  const maxTier = config.maxAirportTier ?? DEFAULTS.maxAirportTier;
  const cruiseTarget = config.cruise.target;

  const attempts: PackageAttempt[] = [];
  const inTargetCruises: CruiseCandidate[] = [];
  let cheapestOverallCruise: CruiseCandidate | null = null;
  let cardsSurveyed = 0;

  // Survey every candidate in price order, uncapped by target here - packageFinder applies
  // the cruise target itself below, rather than letting cruiseFinder stop the scan on it.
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

      if (attempts.length < maxAttempts) {
        const dates = { departDate: cruise.departDate, returnDate: cruise.returnDate };

        if (!airportsNearPort(cruise.embarkPort, radiusKm, maxTier).length) {
          const attempt: PackageAttempt = { cruise, airport: null, flight: null, outcome: 'no-airport-mapping' };
          attempts.push(attempt);
          await onProgress(attempt);
        } else {
          const best = await cheapestFlightNearPort(lookupFlight, cruise.embarkPort, dates, radiusKm, maxTier, config.flightTarget);
          const outcome: PackageAttemptOutcome = !best
            ? 'no-flight-found'
            : best.flight.price > config.flightTarget
              ? 'flight-over-budget'
              : 'matched';

          const attempt: PackageAttempt = { cruise, airport: best?.airport ?? null, flight: best?.flight ?? null, outcome };
          attempts.push(attempt);
          await onProgress(attempt);
          // No early return: every in-target date gets checked, so the result can report
          // each one's own flight price, not just whichever matched first.
        }
      }
    }

    if (cardsSurveyed >= maxCardsSurveyed) break;
  }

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
