/**
 * Cruise search logic.
 *
 * Results come back already sorted by price ascending (`CruiseClient.sortByPriceAscending`),
 * so once a card's `fromPrice` exceeds the target, everything from here on is normally just
 * as expensive or more - with one caveat: that sort is client-side state and has been
 * observed to silently reset mid-scan. Rather than trusting the very first over-target card
 * and stopping dead (cheap, but risks missing a genuinely cheaper one further down if the
 * sort glitched) or opening every single card's date panel regardless of price (safe, but
 * the dominant cost of a whole search), the scan keeps going for `graceCardsAfterTarget`
 * consecutive over-target cards before giving up - and resets that count the moment an
 * in-target card reappears, since that's exactly the glitch-recovery case worth the margin.
 *
 * A card's own `fromPrice` is only its cheapest date - the other dates it offers are
 * priced independently and can be well above or below that floor. Every date within target
 * is its own real sailing candidate, so an in-target card is expanded and every one of its
 * qualifying dates is yielded, not just whichever earns the card's advertised price.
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
  maxPages: 40,
  // How many consecutive over-target cards to keep scanning before giving up - enough
  // margin to catch the price sort resetting mid-scan without paying for an unbounded one.
  graceCardsAfterTarget: 20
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
  const graceCardsAfterTarget = config.graceCardsAfterTarget ?? DEFAULTS.graceCardsAfterTarget;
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
  let cardsPastTarget = 0;
  let page = 1;

  while (page <= maxPages) {
    const cards = await client.readCurrentPageCards();
    await onProgress({ stage: 'page-scanned', page, cardsOnPage: cards.length });

    for (let i = 0; i < cards.length; i += 1) {
      const card = cards[i]!;
      cardsScanned += 1;

      if (config.target !== undefined && card.fromPrice > config.target) {
        // Its cheapest date is already over target, so every other date it offers is too -
        // never worth the (expensive) date panel. Keep a grace margin of consecutive misses
        // before giving up, in case the price sort has reset and a cheaper card is still
        // further down.
        cardsPastTarget += 1;
        if (cardsPastTarget > graceCardsAfterTarget) {
          yield { type: 'exhausted', reason: 'price-exceeded-target', cardsScanned, pagesScanned: page };
          return;
        }
        continue;
      }
      cardsPastTarget = 0;

      if (card.nights < config.minNights) {
        await onProgress({ stage: 'candidate-skipped', card, reason: 'nights' });
        continue;
      }

      if (requiredPorts.length && !cardMatchesPorts(card, requiredPorts)) {
        await onProgress({ stage: 'candidate-skipped', card, reason: 'ports' });
        continue;
      }

      const dates = await client.datesFor(i);
      if (!dates.length) {
        // No concrete date could be confirmed; skip rather than guess one.
        await onProgress({ stage: 'candidate-skipped', card, reason: 'unconfirmed-date' });
        continue;
      }

      // A card's fromPrice is only its cheapest date - every date within target is its own
      // real sailing, worth its own flight lookup downstream, not just the one that happens
      // to earn the card's advertised price.
      for (const date of dates) {
        if (config.target !== undefined && date.price > config.target) continue;
        const candidate: CruiseCandidate = { ...card, departDate: date.departDate, returnDate: date.returnDate, fromPrice: date.price };
        await onProgress({ stage: 'match-found', candidate });
        yield { type: 'candidate', candidate, cardsScanned, pagesScanned: page };
      }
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
