const dayjs = require('dayjs');

function normalizePriceText(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).replace(/\s+/g, '').replace(/[^0-9,\.]/g, '');
  if (!text) return null;

  const hasComma = text.includes(',');
  const hasDot = text.includes('.');

  if (hasComma && hasDot) {
    if (text.lastIndexOf(',') > text.lastIndexOf('.')) {
      return Number(text.replace(/\./g, '').replace(',', '.'));
    }
    return Number(text.replace(/,/g, ''));
  }

  if (hasComma) {
    const parts = text.split(',');
    if (parts.length > 2) {
      return Number(parts.join(''));
    }
    if (parts[1] && parts[1].length === 3 && parts[0].length >= 1) {
      return Number(parts.join(''));
    }
    const normalized = parts.length === 2 ? `${parts[0]}.${parts[1]}` : parts[0];
    return Number(normalized);
  }

  if (hasDot) {
    const parts = text.split('.');
    if (parts.length > 2) {
      return Number(parts.join(''));
    }
    if (parts[1] && parts[1].length === 3 && parts[0].length >= 1) {
      return Number(parts.join(''));
    }
    return Number(text.replace(/,/g, ''));
  }

  return Number(text);
}

function getReturnDate(departureDate, durationDays) {
  const date = dayjs(departureDate);
  if (!date.isValid()) return null;
  return date.add(durationDays, 'day').format('YYYY-MM-DD');
}

function parseCalendarDatePriceText(rawText) {
  const text = String(rawText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;

  const dateTokenMatch = text.match(/(?:[A-Z][a-z]+,\s*)?[A-Z][a-z]+\s+\d{1,2}(?:,\s*\d{4})?/i);
  if (!dateTokenMatch) return null;

  const dateText = dateTokenMatch[0];
  const dateParts = dateText.match(/(?:([A-Z][a-z]+),\s*)?([A-Z][a-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?/i);
  let date = null;
  if (dateParts) {
    const [, weekday, monthName, day, year] = dateParts;
    const finalYear = year || new Date().getFullYear();
    const monthIndex = new Date(`${monthName} 1, ${finalYear}`).getMonth();
    if (Number.isFinite(monthIndex)) {
      const isoDate = new Date(Date.UTC(Number(finalYear), monthIndex, Number(day)));
      if (!Number.isNaN(isoDate.getTime())) {
        date = isoDate.toISOString().slice(0, 10);
      }
    }
  }

  const moneyMatchers = [
    /(?:R\$|BRL|Brazilian reals|reais)\s*[: ]*(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)/i,
    /(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)(?=\s*(?:Brazilian reals|reais|BRL|R\$))/i,
    /(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)(?=\s*(?:,|\b|$))/i
  ];

  let price = null;
  for (const pattern of moneyMatchers) {
    const match = text.match(pattern);
    if (!match) continue;
    const candidate = match[1] || match[0];
    price = normalizePriceText(candidate);
    if (Number.isFinite(price)) break;
  }

  if (!date || !Number.isFinite(price)) {
    return null;
  }

  return {
    date,
    price,
    currency: 'BRL',
    isCheapest: /cheapest/i.test(text)
  };
}

function buildTripMatches(entries, tripDurationDays, targetPrice) {
  const normalized = entries
    .map((entry) => ({
      ...entry,
      price: Number(entry.price)
    }))
    .filter((entry) => Number.isFinite(entry.price))
    .sort((a, b) => a.date.localeCompare(b.date));

  const results = [];
  const byDate = new Map(normalized.map((entry) => [entry.date, entry]));

  for (const departure of normalized) {
    const returnDate = getReturnDate(departure.date, tripDurationDays);
    if (!returnDate) continue;

    const returnEntry = byDate.get(returnDate);
    if (!returnEntry) continue;

    const total = departure.price + returnEntry.price;
    if (total <= targetPrice) {
      results.push({
        departureDate: departure.date,
        returnDate,
        departurePrice: departure.price,
        returnPrice: returnEntry.price,
        total
      });
    }
  }

  return results;
}

module.exports = {
  normalizePriceText,
  getReturnDate,
  parseCalendarDatePriceText,
  buildTripMatches
};
