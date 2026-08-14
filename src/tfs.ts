/**
 * Builds the `tfs` query parameter used by https://www.google.com/travel/flights/search.
 *
 * `tfs` is a base64url-encoded protobuf message. The layout below was recovered by
 * decoding a URL produced by the Google Flights UI itself:
 *
 *   field 1  varint    28          (UI constant, reproduced verbatim)
 *   field 2  varint    2           (UI constant, reproduced verbatim)
 *   field 3  message   leg         (repeated, one per flight leg)
 *   field 8  varint    passenger   (repeated, 1 = adult)
 *   field 9  varint    seat class  (1 = economy)
 *   field 14 varint    1           (UI constant, reproduced verbatim)
 *   field 16 message   { 1: -1 }   (UI constant, reproduced verbatim)
 *   field 19 varint    trip type   (1 = round trip, 2 = one way)
 *
 *   leg:   field 2 string date (YYYY-MM-DD), field 13 place from, field 14 place to
 *   place: field 1 varint kind (1 = airport/IATA, 2 = knowledge-graph entity),
 *          field 2 string code ("GRU" or "/m/017575")
 *
 * A test asserts this reproduces a real Google URL byte for byte.
 */

import type { IsoDate, SeatClass } from './types';

export const SEAT_CLASSES: Record<SeatClass, number> = {
  economy: 1,
  premium_economy: 2,
  business: 3,
  first: 4
};

export const TRIP_TYPES = { round: 1, oneway: 2 } as const;

const PLACE_AIRPORT = 1;
const PLACE_ENTITY = 2;

export interface TfsOptions {
  origin: string;
  destination: string;
  departDate: IsoDate;
  returnDate?: IsoDate | undefined;
  adults?: number;
  seatClass?: SeatClass;
}

export interface SearchUrlOptions extends TfsOptions {
  language?: string;
  currency?: string;
  country?: string;
}

function encodeVarint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  // Negative values are encoded as two's complement over 64 bits, like int64 in protobuf.
  if (remaining < 0n) remaining += 1n << 64n;

  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);

  return Buffer.from(bytes);
}

function encodeTag(field: number, wireType: number): Buffer {
  return encodeVarint((field << 3) | wireType);
}

function varintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeTag(field, 0), encodeVarint(value)]);
}

function bytesField(field: number, payload: Buffer | string): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return Buffer.concat([encodeTag(field, 2), encodeVarint(body.length), body]);
}

function encodePlace(code: string): Buffer {
  const text = String(code ?? '').trim();
  if (!text) throw new Error('Place code is required');

  // "/m/0ply0" style ids identify a city/region; three-letter codes identify an airport.
  const kind = text.startsWith('/m/') ? PLACE_ENTITY : PLACE_AIRPORT;
  const normalized = kind === PLACE_AIRPORT ? text.toUpperCase() : text;

  if (kind === PLACE_AIRPORT && !/^[A-Z]{3}$/.test(normalized)) {
    throw new Error(`Expected an IATA code or a /m/ entity id, got "${text}"`);
  }

  return Buffer.concat([varintField(1, kind), bytesField(2, normalized)]);
}

function encodeLeg({ date, from, to }: { date: IsoDate; from: string; to: string }): Buffer {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date ?? ''))) {
    throw new Error(`Leg date must be YYYY-MM-DD, got "${date}"`);
  }

  return bytesField(
    3,
    Buffer.concat([bytesField(2, date), bytesField(13, encodePlace(from)), bytesField(14, encodePlace(to))])
  );
}

/** @returns base64url-encoded tfs value */
export function buildTfs({
  origin,
  destination,
  departDate,
  returnDate,
  adults = 1,
  seatClass = 'economy'
}: TfsOptions): string {
  const seat = SEAT_CLASSES[seatClass];
  if (!seat) throw new Error(`Unknown seat class "${seatClass}"`);
  if (!Number.isInteger(adults) || adults < 1 || adults > 9) {
    throw new Error(`adults must be an integer between 1 and 9, got ${adults}`);
  }

  const legs = [encodeLeg({ date: departDate, from: origin, to: destination })];
  if (returnDate) {
    legs.push(encodeLeg({ date: returnDate, from: destination, to: origin }));
  }

  const message = Buffer.concat([
    varintField(1, 28),
    varintField(2, 2),
    ...legs,
    ...Array.from({ length: adults }, () => varintField(8, 1)),
    varintField(9, seat),
    varintField(14, 1),
    bytesField(16, varintField(1, -1)),
    varintField(19, returnDate ? TRIP_TYPES.round : TRIP_TYPES.oneway)
  ]);

  return message.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Default UI state: decodes to `{ 2: { 1: 0, 2: 0, 3: 0 } }`. */
export const DEFAULT_TFU = 'EgYIABAAGAA';

export function buildSearchUrl(options: SearchUrlOptions): string {
  const params = new URLSearchParams({
    tfs: buildTfs(options),
    tfu: DEFAULT_TFU,
    hl: options.language ?? 'en',
    curr: options.currency ?? 'BRL',
    gl: options.country ?? 'BR'
  });

  return `https://www.google.com/travel/flights/search?${params.toString()}`;
}
