/**
 * Crosses cruise itineraries with round-trip flights to their embarkation port.
 *
 * Walks `scanCruises` cheapest-first. For each cruise candidate it looks up every known
 * airport within `airportRadiusKm` of the embarkation port (nearest first - a secondary or
 * budget airport further out is often cheaper to fly into than the main city one) and keeps
 * the cheapest flight found, stopping early the moment one lands within `flightTarget`. The
 * first cruise candidate whose best flight is within budget wins; anything else is recorded
 * as a rejected attempt and the scan moves on to the next-cheapest cruise, per the same
 * "keep trying while the itinerary price stays in range" rule `scanCruises` already applies
 * via `cruise.target`.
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
  // cost; trying more cruise candidates instead is the better use of that saved time.
  maxCruiseAttempts: 15,
  airportRadiusKm: 500,
  maxAirportTier: 1 as AirportTier
} as const;

export type FlightLookup = (
  airport: string,
  dates: { departDate: IsoDate; returnDate: IsoDate }
) => Promise<FlightQuote | null>;

export interface PackageSearchConfig {
  /** `target` here is the cruise budget cap; see `flightTarget` for the flight's own cap. */
  cruise: CruiseSearchConfig;
  flightTarget: number;
  /** How many cheapest cruise candidates to try flights for before giving up. Default 5. */
  maxCruiseAttempts?: number;
  /** How far from the embarkation port to look for an alternative airport. Default 200. */
  airportRadiusKm?: number;
  /** Drop airports below this importance tier (1=major hub only .. 3=include everything). Default 3. */
  maxAirportTier?: AirportTier;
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

export interface PackageSearchResult {
  match: PackageMatch | null;
  attempts: PackageAttempt[];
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
  const radiusKm = config.airportRadiusKm ?? DEFAULTS.airportRadiusKm;
  const maxTier = config.maxAirportTier ?? DEFAULTS.maxAirportTier;
  const attempts: PackageAttempt[] = [];

  for await (const event of scanCruises(cruiseClient, config.cruise)) {
    if (event.type === 'exhausted') {
      return { match: null, attempts, reason: attempts.length ? 'attempts-exhausted' : 'no-cruise-candidates' };
    }

    const { candidate: cruise } = event;
    const dates = { departDate: cruise.departDate, returnDate: cruise.returnDate };

    if (!airportsNearPort(cruise.embarkPort, radiusKm, maxTier).length) {
      const attempt: PackageAttempt = { cruise, airport: null, flight: null, outcome: 'no-airport-mapping' };
      attempts.push(attempt);
      await onProgress(attempt);
      if (attempts.length >= maxAttempts) break;
      continue;
    }

    const best = await cheapestFlightNearPort(
      lookupFlight,
      cruise.embarkPort,
      dates,
      radiusKm,
      maxTier,
      config.flightTarget
    );
    const outcome: PackageAttemptOutcome = !best
      ? 'no-flight-found'
      : best.flight.price > config.flightTarget
        ? 'flight-over-budget'
        : 'matched';

    const attempt: PackageAttempt = { cruise, airport: best?.airport ?? null, flight: best?.flight ?? null, outcome };
    attempts.push(attempt);
    await onProgress(attempt);

    if (outcome === 'matched') {
      return { match: { cruise, flight: best!.flight, airport: best!.airport }, attempts };
    }
    if (attempts.length >= maxAttempts) break;
  }

  return { match: null, attempts, reason: 'attempts-exhausted' };
}
