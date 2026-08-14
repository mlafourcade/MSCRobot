/**
 * Cruise search logic.
 *
 * Results come back already sorted by price ascending (`CruiseClient.sortByPriceAscending`),
 * so the scan below can stop the instant a card's `fromPrice` exceeds the target: nothing
 * cheaper remains on this or any later page. Port and duration constraints, on the other
 * hand, must keep scanning past a disqualified card, since a later (still-cheaper-than-target)
 * card may satisfy them.
 *
 * `minNights` is enforced twice: once in the `nights` query list built by the client
 * (openSearch), and again here per card, because MSC's own duration buckets ("6-7", "8+")
 * are coarser than a single number - a 6-night result can still surface as the cheapest
 * card even when the search asked for a range that starts at 7.
 *
 * `scanCruises` is a generator rather than a function returning one result, because
 * package matching (cruiseFinder + a flight lookup, see `packageFinder.ts`) needs to keep
 * trying successive cheapest candidates when a flight cannot be found for the first one -
 * eagerly scanning every page up front would waste most of that work.
 */

import type {
  CruiseCandidate,
  CruiseCard,
  CruiseClient,
  CruiseProgressHandler,
  CruiseSearchConfig,
  CruiseSearchResult
} from './types';

export const DEFAULTS = {
  maxNights: 60,
  maxPages: 40
} as const;

/** True when every required port name appears (case-insensitive, substring) among the card's ports. */
export function cardMatchesPorts(
  card: Pick<CruiseCard, 'embarkPort' | 'disembarkPort' | 'visitedPorts'>,
  requiredPorts: readonly string[]
): boolean {
  const haystack = [card.embarkPort, card.disembarkPort, ...card.visitedPorts].join(' | ').toLowerCase();
  return requiredPorts.every((port) => haystack.includes(port.trim().toLowerCase()));
}

export type CruiseScanEvent =
  | { type: 'candidate'; candidate: CruiseCandidate; cardsScanned: number; pagesScanned: number }
  | {
      type: 'exhausted';
      reason: 'price-exceeded-target' | 'pages-exhausted' | 'no-results';
      cardsScanned: number;
      pagesScanned: number;
    };

/**
 * Yields every qualifying itinerary in ascending price order, matched to its concrete
 * best-price date, then a final 'exhausted' event explaining why the scan stopped.
 */
export async function* scanCruises(
  client: CruiseClient,
  config: CruiseSearchConfig,
  onProgress: CruiseProgressHandler = () => {}
): AsyncGenerator<CruiseScanEvent, void, void> {
  const maxNights = config.maxNights ?? DEFAULTS.maxNights;
  const maxPages = config.maxPages ?? DEFAULTS.maxPages;
  const requiredPorts = config.requiredPorts ?? [];

  await client.openSearch({
    area: config.area,
    minNights: config.minNights,
    maxNights,
    startDate: config.startDate,
    monthsAhead: config.monthsAhead
  });
  await client.sortByPriceAscending();

  let cardsScanned = 0;
  let page = 1;

  while (page <= maxPages) {
    const cards = await client.readCurrentPageCards();
    await onProgress({ stage: 'page-scanned', page, cardsOnPage: cards.length });

    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i]!;
      cardsScanned += 1;

      if (config.target !== undefined && card.fromPrice > config.target) {
        yield { type: 'exhausted', reason: 'price-exceeded-target', cardsScanned, pagesScanned: page };
        return;
      }

      if (card.nights < config.minNights) {
        await onProgress({ stage: 'candidate-skipped', card, reason: 'nights' });
        continue;
      }

      if (requiredPorts.length && !cardMatchesPorts(card, requiredPorts)) {
        await onProgress({ stage: 'candidate-skipped', card, reason: 'ports' });
        continue;
      }

      const date = await client.bestDateFor(i);
      if (!date) {
        // The concrete date could not be confirmed; skip rather than guess one.
        await onProgress({ stage: 'candidate-skipped', card, reason: 'unconfirmed-date' });
        continue;
      }

      const candidate: CruiseCandidate = { ...card, departDate: date.departDate, returnDate: date.returnDate };
      await onProgress({ stage: 'match-found', candidate });
      yield { type: 'candidate', candidate, cardsScanned, pagesScanned: page };
    }

    if (!(await client.hasNextPage())) break;
    await client.goToNextPage();
    page += 1;
  }

  yield {
    type: 'exhausted',
    reason: cardsScanned === 0 ? 'no-results' : 'pages-exhausted',
    cardsScanned,
    pagesScanned: page
  };
}

/** The single cheapest itinerary meeting `minNights`, `target` and `requiredPorts`. */
export async function findCheapestCruise(
  client: CruiseClient,
  config: CruiseSearchConfig,
  onProgress: CruiseProgressHandler = () => {}
): Promise<CruiseSearchResult> {
  for await (const event of scanCruises(client, config, onProgress)) {
    if (event.type === 'candidate') {
      return { match: event.candidate, cardsScanned: event.cardsScanned, pagesScanned: event.pagesScanned };
    }
    return { match: null, reason: event.reason, cardsScanned: event.cardsScanned, pagesScanned: event.pagesScanned };
  }
  // Unreachable: scanCruises always yields at least one event before returning.
  return { match: null, reason: 'no-results', cardsScanned: 0, pagesScanned: 1 };
}
