/**
 * Airports near MSC embarkation ports, for widening a flight search beyond the single
 * nearest airport - secondary/budget airports within reach of a port are often cheaper to
 * fly into than the main city airport, especially for short intra-European hops.
 *
 * For a long-haul route (Brazil -> Europe, the case this project cares about), that logic
 * mostly inverts: a small regional field rarely has its own intercontinental presence, so
 * routing through it usually means "hub price + an extra regional leg", not a discount.
 * `tier` captures that - 1 is a major international hub, 2 a notable secondary airport, 3
 * a small regional/low-cost field - so callers can search important airports first (or
 * exclusively) instead of exhausting every airport in the radius. It is a judgment call
 * based on known hub status and traffic, not scraped data; treat it as a heuristic to tune,
 * not a fact.
 *
 * Coordinates are standard airport/city reference points, not scraped from anywhere.
 * Distance is straight-line (haversine), not driving distance, so `radiusKm` is a
 * generous filter, not a promise that every listed airport is a short drive from the port.
 *
 * Only ports actually seen as *embarkation* ports need an entry in `PORT_COORDS` - a
 * cruise's ports of call never need a flight, only where passengers board and disembark.
 * Extend both tables the same way the cruise `area` codes were found: look up the new
 * port's coordinates and the airports around it before searching flights for it.
 */

import { haversineKm, type Coordinates } from './geo';

/** 1 = major international hub, 2 = notable secondary airport, 3 = small regional/low-cost field. */
export type AirportTier = 1 | 2 | 3;

interface Airport {
  code: string;
  name: string;
  coords: Coordinates;
  tier: AirportTier;
}

const AIRPORTS: Airport[] = [
  // Puglia (Bari)
  { code: 'BRI', name: 'Bari Karol Wojtyła', coords: { lat: 41.1389, lon: 16.7606 }, tier: 3 },
  { code: 'BDS', name: 'Brindisi', coords: { lat: 40.6576, lon: 17.947 }, tier: 3 },
  { code: 'FOG', name: 'Foggia', coords: { lat: 41.4324, lon: 15.535 }, tier: 3 },
  { code: 'NAP', name: 'Napoli Capodichino', coords: { lat: 40.886, lon: 14.2908 }, tier: 2 },
  // Provence (Marselha)
  { code: 'MRS', name: 'Marseille Provence', coords: { lat: 43.4393, lon: 5.2214 }, tier: 2 },
  { code: 'TLN', name: 'Toulon-Hyères', coords: { lat: 43.0973, lon: 6.146 }, tier: 3 },
  { code: 'AVN', name: 'Avignon', coords: { lat: 43.9073, lon: 4.9017 }, tier: 3 },
  { code: 'FNI', name: 'Nîmes', coords: { lat: 43.7574, lon: 4.4164 }, tier: 3 },
  { code: 'MPL', name: 'Montpellier', coords: { lat: 43.5762, lon: 3.963 }, tier: 3 },
  { code: 'NCE', name: "Nice Côte d'Azur", coords: { lat: 43.6584, lon: 7.2159 }, tier: 2 },
  // Lazio (Civitavecchia/Roma)
  { code: 'FCO', name: 'Roma Fiumicino', coords: { lat: 41.8003, lon: 12.2389 }, tier: 1 },
  { code: 'CIA', name: 'Roma Ciampino', coords: { lat: 41.7994, lon: 12.5949 }, tier: 3 },
  // Comunitat Valenciana
  { code: 'VLC', name: 'Valencia', coords: { lat: 39.4893, lon: -0.4816 }, tier: 2 },
  { code: 'ALC', name: 'Alicante-Elche', coords: { lat: 38.2822, lon: -0.5582 }, tier: 3 },
  // Catalunya (Barcelona)
  { code: 'BCN', name: 'Barcelona-El Prat', coords: { lat: 41.2971, lon: 2.0785 }, tier: 1 },
  { code: 'GRO', name: 'Girona-Costa Brava', coords: { lat: 41.901, lon: 2.7605 }, tier: 3 },
  { code: 'REU', name: 'Reus', coords: { lat: 41.1474, lon: 1.1671 }, tier: 3 },
  { code: 'PGF', name: 'Perpignan', coords: { lat: 42.7404, lon: 2.8706 }, tier: 3 },
  { code: 'MAD', name: 'Madrid-Barajas', coords: { lat: 40.4936, lon: -3.5668 }, tier: 1 },
  // Liguria/Lombardia (Gênova)
  { code: 'GOA', name: 'Genova Cristoforo Colombo', coords: { lat: 44.4133, lon: 8.8375 }, tier: 3 },
  { code: 'PSA', name: 'Pisa', coords: { lat: 43.6839, lon: 10.3927 }, tier: 3 },
  { code: 'MXP', name: 'Milano Malpensa', coords: { lat: 45.6306, lon: 8.7281 }, tier: 1 },
  { code: 'LIN', name: 'Milano Linate', coords: { lat: 45.4451, lon: 9.2767 }, tier: 2 },
  { code: 'BGY', name: 'Milano Bergamo', coords: { lat: 45.6739, lon: 9.7042 }, tier: 3 },
  // Istambul
  { code: 'IST', name: 'Istanbul', coords: { lat: 41.2753, lon: 28.7519 }, tier: 1 },
  { code: 'SAW', name: 'Istanbul Sabiha Gökçen', coords: { lat: 40.8986, lon: 29.3092 }, tier: 2 },
  { code: 'ADB', name: 'Izmir Adnan Menderes', coords: { lat: 38.2924, lon: 27.157 }, tier: 3 },
  // Trieste / Veneto / Slovenia
  { code: 'TRS', name: 'Trieste-Friuli Venezia Giulia', coords: { lat: 45.8275, lon: 13.4722 }, tier: 3 },
  { code: 'VCE', name: 'Venezia Marco Polo', coords: { lat: 45.5053, lon: 12.3519 }, tier: 2 },
  { code: 'TSF', name: 'Treviso', coords: { lat: 45.6484, lon: 12.1944 }, tier: 3 },
  { code: 'LJU', name: 'Ljubljana', coords: { lat: 46.2237, lon: 14.4576 }, tier: 3 }
];

const PORT_COORDS: Record<string, Coordinates> = {
  bari: { lat: 41.1171, lon: 16.8719 },
  marselha: { lat: 43.2965, lon: 5.3698 },
  civitavecchia: { lat: 42.0942, lon: 11.7955 },
  valencia: { lat: 39.4699, lon: -0.3763 },
  'valência': { lat: 39.4699, lon: -0.3763 },
  barcelona: { lat: 41.3851, lon: 2.1734 },
  genova: { lat: 44.4056, lon: 8.9463 },
  'gênova': { lat: 44.4056, lon: 8.9463 },
  istambul: { lat: 41.0082, lon: 28.9784 },
  trieste: { lat: 45.6495, lon: 13.7768 }
};

/** "Civitavecchia (Roma) , Itália" -> "Civitavecchia". */
export function cityFromPort(port: string): string {
  return port.split(/[,(]/)[0]!.trim();
}

export interface NearbyAirport {
  code: string;
  name: string;
  distanceKm: number;
  tier: AirportTier;
}

/**
 * Every known airport within `radiusKm` of a port's city, sorted by tier first (major hubs
 * before regional fields) and by distance within each tier. Pass `maxTier` to drop lower
 * tiers entirely (e.g. `maxTier: 2` skips small regional fields even if one is closer).
 */
export function airportsNearPort(port: string, radiusKm = 200, maxTier: AirportTier = 3): NearbyAirport[] {
  const coords = PORT_COORDS[cityFromPort(port).toLowerCase()];
  if (!coords) return [];

  return AIRPORTS.map((airport) => ({
    code: airport.code,
    name: airport.name,
    tier: airport.tier,
    distanceKm: Math.round(haversineKm(coords, airport.coords))
  }))
    .filter((airport) => airport.distanceKm <= radiusKm && airport.tier <= maxTier)
    .sort((a, b) => a.tier - b.tier || a.distanceKm - b.distanceKm);
}

/**
 * The single nearest known airport by straight-line distance, ignoring tier - unlike
 * `airportsNearPort`, which puts important hubs first even when farther away. Or null
 * when the port's city isn't mapped yet.
 */
export function airportForPort(port: string): string | null {
  const coords = PORT_COORDS[cityFromPort(port).toLowerCase()];
  if (!coords) return null;

  return AIRPORTS.map((airport) => ({ code: airport.code, distanceKm: haversineKm(coords, airport.coords) })).sort(
    (a, b) => a.distanceKm - b.distanceKm
  )[0]!.code;
}
