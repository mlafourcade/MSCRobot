/**
 * Parsing helpers for Google Flights calendar cells.
 *
 * A priced cell looks like this in the DOM:
 *
 *   <div role="gridcell" data-iso="2026-09-07" aria-selected="false">
 *     <div aria-label="Monday, September 7, 2026">7</div>
 *     <div aria-label=", 4265 Brazilian reals, Cheapest price">4,270</div>
 *   </div>
 *
 * The date always arrives through `data-iso`, so no natural-language date parsing is
 * needed (and none is done here). Only the money string has to be interpreted.
 */

import type { CalendarCell, Money, RawCalendarCell } from './types';

// Currency names as spelled by Google for the languages we support, longest first so
// that "canadian dollars" wins over "dollars".
const CURRENCY_NAMES: ReadonlyArray<readonly [string, string | null]> = [
  ['brazilian reals', 'BRL'],
  ['brazilian real', 'BRL'],
  ['reais brasileiros', 'BRL'],
  ['real brasileiro', 'BRL'],
  ['reais', 'BRL'],
  ['australian dollars', 'AUD'],
  ['canadian dollars', 'CAD'],
  ['us dollars', 'USD'],
  ['dolares americanos', 'USD'],
  ['dólares americanos', 'USD'],
  ['dollars', 'USD'],
  ['british pounds', 'GBP'],
  ['pounds sterling', 'GBP'],
  ['pounds', 'GBP'],
  ['argentine pesos', 'ARS'],
  ['chilean pesos', 'CLP'],
  ['mexican pesos', 'MXN'],
  ['pesos', null],
  ['japanese yen', 'JPY'],
  ['yen', 'JPY'],
  ['euros', 'EUR'],
  ['euro', 'EUR']
];

const CURRENCY_SYMBOLS: ReadonlyArray<readonly [string, string]> = [
  ['R$', 'BRL'],
  ['US$', 'USD'],
  ['CA$', 'CAD'],
  ['A$', 'AUD'],
  ['€', 'EUR'],
  ['£', 'GBP'],
  ['¥', 'JPY'],
  ['$', 'USD']
];

// Thousands-grouped amounts must allow a trailing decimal part ("1.234,56"); without it
// the engine backtracks past the leading group and matches only "234,56".
const AMOUNT = '\\d{1,3}(?:[.,\\u00a0\\s]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?';

/**
 * Converts a localized amount into a Number.
 *
 * Handles "4.907,50" (pt-BR), "4,907.50" (en-US), "4.907", "4,907" and "4907".
 * Returns null when nothing numeric is present.
 */
export function normalizePriceText(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;

  const text = String(value).replace(/[\s ]/g, '').replace(/[^0-9,.]/g, '');
  if (!text) return null;

  const lastComma = text.lastIndexOf(',');
  const lastDot = text.lastIndexOf('.');

  // Whichever separator comes last is the decimal separator, provided it is followed
  // by 1-2 digits. Anything else is a thousands separator and gets dropped.
  const decimalAt = Math.max(lastComma, lastDot);
  if (decimalAt !== -1) {
    const fraction = text.slice(decimalAt + 1);
    if (/^\d{1,2}$/.test(fraction)) {
      const integer = text.slice(0, decimalAt).replace(/[.,]/g, '');
      const parsed = Number(`${integer || '0'}.${fraction}`);
      return Number.isFinite(parsed) ? parsed : null;
    }
  }

  const parsed = Number(text.replace(/[.,]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function detectCurrency(text: string): { code: string | null; token: string } | null {
  const lower = text.toLowerCase();
  for (const [name, code] of CURRENCY_NAMES) {
    if (lower.includes(name)) return { code, token: name };
  }
  for (const [symbol, code] of CURRENCY_SYMBOLS) {
    if (text.includes(symbol)) return { code, token: symbol };
  }
  return null;
}

/**
 * Parses the money aria-label of a calendar cell, e.g. ", 4265 Brazilian reals".
 *
 * A currency token is mandatory: without one there is no way to tell a price apart from
 * a day number or a year, so this returns null rather than guessing.
 */
export function parsePriceAria(rawText: unknown): Money | null {
  const text = String(rawText ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const currency = detectCurrency(text);
  if (!currency) return null;

  const escapedToken = currency.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    // "3026 Brazilian reals" / "4.907 reais"
    new RegExp(`(${AMOUNT})\\s*(?=${escapedToken})`, 'i'),
    // "R$3,026" / "US$ 907"
    new RegExp(`${escapedToken}\\s*(${AMOUNT})`, 'i')
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const price = normalizePriceText(match[1]);
    if (price !== null && Number.isFinite(price) && price > 0) {
      return {
        price,
        currency: currency.code,
        isCheapest: /cheapest|mais barat/i.test(text)
      };
    }
  }

  return null;
}

/** Turns a raw cell scraped from the DOM into a price entry. */
export function parseCalendarCell(cell: RawCalendarCell | null | undefined): CalendarCell | null {
  if (!cell || !/^\d{4}-\d{2}-\d{2}$/.test(String(cell.iso ?? ''))) return null;
  if (cell.disabled) return null;

  const money = parsePriceAria(cell.priceAria);
  if (!money) return null;

  return {
    date: cell.iso as string,
    price: money.price,
    currency: money.currency,
    isCheapest: money.isCheapest,
    selected: Boolean(cell.selected)
  };
}

export function parseCalendarCells(cells: readonly RawCalendarCell[] | null | undefined): CalendarCell[] {
  return (Array.isArray(cells) ? cells : [])
    .map(parseCalendarCell)
    .filter((cell): cell is CalendarCell => cell !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Extracts the total from a results-page label such as
 * "From 3599 Brazilian reals round trip total. 2 stops flight with American...".
 */
export function parseRoundTripTotal(rawText: unknown): Money | null {
  const text = String(rawText ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  if (!/round trip total|total da ida e volta|ida e volta/i.test(text)) return null;
  return parsePriceAria(text);
}
