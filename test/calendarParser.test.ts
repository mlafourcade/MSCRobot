import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePriceText,
  parsePriceAria,
  parseCalendarCell,
  parseCalendarCells,
  parseRoundTripTotal
} from '../src/calendarParser';

test('normalizePriceText handles both decimal conventions', () => {
  assert.equal(normalizePriceText('4907'), 4907);
  assert.equal(normalizePriceText('R$ 4.907'), 4907);
  assert.equal(normalizePriceText('4,907'), 4907);
  assert.equal(normalizePriceText('4.907,50'), 4907.5);
  assert.equal(normalizePriceText('4,907.50'), 4907.5);
  assert.equal(normalizePriceText('12,50'), 12.5);
  assert.equal(normalizePriceText('1.234.567'), 1234567);
  assert.equal(normalizePriceText(''), null);
  assert.equal(normalizePriceText('Cheapest price'), null);
});

test('parsePriceAria reads the real Google labels', () => {
  assert.deepEqual(parsePriceAria(', 3026 Brazilian reals'), {
    price: 3026,
    currency: 'BRL',
    isCheapest: false
  });
  assert.deepEqual(parsePriceAria(', 3014 Brazilian reals, Cheapest price'), {
    price: 3014,
    currency: 'BRL',
    isCheapest: true
  });
});

test('parsePriceAria supports other currencies and symbol-prefixed amounts', () => {
  assert.deepEqual(parsePriceAria(', 907 US dollars'), {
    price: 907,
    currency: 'USD',
    isCheapest: false
  });
  assert.deepEqual(parsePriceAria('R$3,026'), { price: 3026, currency: 'BRL', isCheapest: false });
  assert.equal(parsePriceAria('1.234,56 euros')?.price, 1234.56);
  assert.equal(parsePriceAria('1.234,56 euros')?.currency, 'EUR');
});

// The old parser fell back to a wildcard number match, so a label without a currency
// yielded the day number (18) or the year as the "price".
test('parsePriceAria refuses to guess when no currency is present', () => {
  assert.equal(parsePriceAria('Thursday, February 18, 2027, 4907'), null);
  assert.equal(parsePriceAria('Saturday, August 1, 2026'), null);
  assert.equal(parsePriceAria('18'), null);
  assert.equal(parsePriceAria(''), null);
  assert.equal(parsePriceAria(null), null);
});

test('parseCalendarCell takes the date from data-iso, never from prose', () => {
  assert.deepEqual(
    parseCalendarCell({ iso: '2026-09-07', priceAria: ', 4265 Brazilian reals', selected: true }),
    { date: '2026-09-07', price: 4265, currency: 'BRL', isCheapest: false, selected: true }
  );
});

test('parseCalendarCell rejects unusable cells', () => {
  assert.equal(parseCalendarCell({ iso: '2026-09-07', priceAria: null }), null);
  assert.equal(parseCalendarCell({ iso: 'not-a-date', priceAria: ', 100 Brazilian reals' }), null);
  assert.equal(parseCalendarCell({ iso: '2026-09-07', priceAria: ', 100 Brazilian reals', disabled: true }), null);
  assert.equal(parseCalendarCell(null), null);
});

test('parseCalendarCells filters and sorts by date', () => {
  const parsed = parseCalendarCells([
    { iso: '2026-09-10', priceAria: ', 3652 Brazilian reals' },
    { iso: '2026-09-01', priceAria: ', 4907 Brazilian reals' },
    { iso: '2026-09-05', priceAria: null }
  ]);
  assert.deepEqual(parsed.map((c) => c.date), ['2026-09-01', '2026-09-10']);
});

test('parseRoundTripTotal reads the results-page label', () => {
  const label =
    'From 3599 Brazilian reals round trip total. 2 stops flight with American. ' +
    'Leaves São Paulo at 11:15 PM on Tuesday, September 1.';
  assert.deepEqual(parseRoundTripTotal(label), { price: 3599, currency: 'BRL', isCheapest: false });
});

test('parseRoundTripTotal ignores labels that are not a round-trip total', () => {
  assert.equal(parseRoundTripTotal('3599 Brazilian reals'), null);
  assert.equal(parseRoundTripTotal('Select flight'), null);
});
