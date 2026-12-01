/**
 * Parsing helpers for MSC Cruzeiros result cards (msccruzeiros.com.br).
 *
 * A card's collapsed text never carries a per-date price - only `fromPrice`, the cheapest
 * of however many sailing dates the itinerary offers. The concrete date that earns that
 * price only appears after the "Ver todas as N datas" panel is expanded, where the site
 * itself marks it with a "Melhor Preço" badge. When a card has no such badge (typically a
 * single-date itinerary) the cheapest parsed row is used instead.
 *
 * All amounts are per person, "Interna" cabin, taxes included, and are always whole reais
 * in this locale - the dot in "R$ 2.966" is a thousands separator, never a decimal point.
 */

import type { CruiseCard, CruiseDateOption, IsoDate } from './types';

// Not anchored to the start of the text: a promo banner ("Black Friday até 30% OFF",
// "NOVO NAVIO", ...) can be prepended before the "N Noites" duration badge, and a `^`
// anchor there means the whole card silently fails to parse and gets dropped.
const NIGHTS_RE = /(\d+)\s*Noites?/i;
// During a promo the page shows the struck-through original price immediately followed by
// the real discounted one ("...a partir de R$ 4.261R$ 3.041 Por pessoa...") - the optional
// group lets the first (original) price be skipped so the one actually captured is always
// the real, current "Por pessoa" price, never the crossed-out one.
const FROM_PRICE_RE = /hóspede a partir de(?:\s*R\$\s*[\d.]+)?\s*R\$\s*([\d.]+)\s*Por pessoa/i;

// "IDA E VOLTA DE: Bari, ItáliaVISITANDO: Pireus (Atenas), Grécia • ... MSC Lirica Ver Roteiro"
const ROUND_TRIP_RE =
  /IDA E VOLTA DE:\s*(.+?)\s*VISITANDO:\s*(.+?)\s*(?:\+\d+\s*portos?\s*de\s*escala\s*)?(MSC\s+.+?)\s+Ver Roteiro/i;

// "DE: Bari, ItáliaPARA: Valência, EspanhaVISITANDO: ... MSC Sinfonia Ver Roteiro"
const ONE_WAY_RE =
  /DE:\s*(.+?)\s*PARA:\s*(.+?)\s*VISITANDO:\s*(.+?)\s*(?:\+\d+\s*portos?\s*de\s*escala\s*)?(MSC\s+.+?)\s+Ver Roteiro/i;

const MONTHS: Record<string, number> = {
  jan: 1,
  fev: 2,
  mar: 3,
  abr: 4,
  mai: 5,
  jun: 6,
  jul: 7,
  ago: 8,
  set: 9,
  out: 10,
  nov: 11,
  dez: 12
};

// Two-digit year with a leading quote whose exact glyph varies by source (curly vs straight).
const DATE_ROW_RE =
  /[a-zà-ÿ]{3}(\d{1,2}) ([a-zà-ÿ]{3}) ['’‘´](\d{2})[a-zà-ÿ]{3}(\d{1,2}) ([a-zà-ÿ]{3}) ['’‘´](\d{2})(Melhor Preço)?R\$\s*([\d.]+)/giu;

/** "R$ 2.966" / "R$ 2736" -> 2966 / 2736. The dot is always a thousands separator here. */
export function parseBrlWhole(raw: string): number {
  return Number(raw.replace(/\./g, ''));
}

function toIsoDate(day: string, monthAbbr: string, twoDigitYear: string): IsoDate | null {
  const month = MONTHS[monthAbbr.toLowerCase()];
  if (!month) return null;
  const year = 2000 + Number(twoDigitYear);
  return `${year}-${String(month).padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** Parses one `.cruise-card` element's normalized text into structured fields. */
export function parseCruiseCard(rawText: string): CruiseCard | null {
  const text = rawText.replace(/\s+/g, ' ').trim();

  const nightsMatch = text.match(NIGHTS_RE);
  const priceMatch = text.match(FROM_PRICE_RE);
  if (!nightsMatch || !priceMatch) return null;

  const roundTripMatch = text.match(ROUND_TRIP_RE);
  const oneWayMatch = roundTripMatch ? null : text.match(ONE_WAY_RE);
  if (!roundTripMatch && !oneWayMatch) return null;

  const [embarkPort, disembarkPort, visitedRaw, ship] = roundTripMatch
    ? [roundTripMatch[1]!, roundTripMatch[1]!, roundTripMatch[2]!, roundTripMatch[3]!]
    : [oneWayMatch![1]!, oneWayMatch![2]!, oneWayMatch![3]!, oneWayMatch![4]!];

  return {
    nights: Number(nightsMatch[1]),
    roundTrip: Boolean(roundTripMatch),
    embarkPort: embarkPort.trim(),
    disembarkPort: disembarkPort.trim(),
    visitedPorts: visitedRaw
      .split('•')
      .map((port) => port.trim())
      .filter(Boolean),
    ship: ship.trim(),
    fromPrice: parseBrlWhole(priceMatch[1]!)
  };
}

/** Parses every sailing-date row out of an expanded date panel's text. */
export function parseCruiseDateOptions(expandedText: string): CruiseDateOption[] {
  const text = expandedText.replace(/\s+/g, ' ').trim();
  const options: CruiseDateOption[] = [];

  for (const match of text.matchAll(DATE_ROW_RE)) {
    const departDate = toIsoDate(match[1]!, match[2]!, match[3]!);
    const returnDate = toIsoDate(match[4]!, match[5]!, match[6]!);
    if (!departDate || !returnDate) continue;

    options.push({
      departDate,
      returnDate,
      price: parseBrlWhole(match[8]!),
      isBestPrice: Boolean(match[7])
    });
  }

  return options;
}

/**
 * Picks the date that earns a card's advertised `fromPrice`: the one flagged "Melhor
 * Preço", or the cheapest parsed row when nothing is flagged (single-date itineraries
 * have nothing to compare against, so the site never shows the badge).
 */
export function pickBestDateOption(options: readonly CruiseDateOption[]): CruiseDateOption | null {
  if (!options.length) return null;
  const flagged = options.find((option) => option.isBestPrice);
  if (flagged) return flagged;
  return options.slice().sort((a, b) => a.price - b.price)[0]!;
}
