/**
 * Shared domain types.
 *
 * The single most important invariant this file encodes: every price that crosses a
 * module boundary is a *round-trip total*. Google Flights never exposes per-leg pricing
 * in the calendar, so there is deliberately no `legPrice` anywhere - adding two totals
 * together was the original bug this project was rebuilt to fix.
 */

/** ISO date, `YYYY-MM-DD`. */
export type IsoDate = string;

/** ISO 8601 timestamp. */
export type IsoTimestamp = string;

export type SeatClass = 'economy' | 'premium_economy' | 'business' | 'first';

/** An amount read from the page, with the currency it was quoted in. */
export interface Money {
  price: number;
  currency: string | null;
  isCheapest: boolean;
}

/** A priced round trip flight for a specific pair of dates. */
export interface FlightQuote extends Money {
  departDate: IsoDate;
  returnDate: IsoDate;
}

/**
 * A calendar cell as scraped, before parsing. `selected` and `disabled` are optional
 * because the parser treats their absence as false - the DOM reader always supplies
 * them, but nothing downstream depends on that.
 */
export interface RawCalendarCell {
  iso: string | null;
  priceAria: string | null;
  selected?: boolean;
  disabled?: boolean;
}

/** A parsed, priced calendar cell. The price is the full round-trip total. */
export interface CalendarCell {
  date: IsoDate;
  price: number;
  currency: string | null;
  isCheapest: boolean;
  selected: boolean;
}

/**
 * The minimum needed to identify and price an itinerary. Functions that only compare or
 * record a trip take this rather than the full candidate, which keeps them reusable and
 * keeps test fixtures honest instead of forcing filler fields.
 */
export interface TripKey {
  departDate: IsoDate;
  returnDate: IsoDate;
  total: number;
}

/** What a message needs in order to describe a trip. */
export interface TripSummary extends TripKey {
  currency: string | null;
  tripDays: number;
  note?: string;
}

/** A candidate itinerary. `total` is the whole trip, never a leg. */
export interface TripCandidate extends TripSummary {
  isCheapest: boolean;
  source: 'calendar' | 'results-page';
  /** What the calendar indicated before the results page confirmed it. */
  calendarTotal?: number;
  /** Confirmed total minus calendar total; non-zero means the calendar drifted. */
  drift?: number;
  /** Why this candidate did not make the cut. */
  note?: string;
}

/** How much of the requested sweep Google actually priced. */
export interface Coverage {
  requestedFrom: IsoDate;
  requestedUntil: IsoDate;
  pricedUntil: IsoDate | null;
  complete: boolean;
}

export interface SearchConfig {
  origin: string;
  destination: string;
  startDate: IsoDate;
  months: number;
  durationDays: number;
  toleranceDays: number;
  target: number;
  maxDepartureCandidates: number;
  maxConfirmations: number;
  candidateSlack?: number;
  confirmTolerance?: number;
  currency: string;
  adults: number;
  seatClass: SeatClass;
  headless: boolean;
  dryRun: boolean;
  notifyNearMisses: boolean;
  telegram: TelegramConfig;
}

export interface TelegramConfig {
  token: string | undefined;
  chatId: string | undefined;
}

export interface SearchResult {
  matches: TripCandidate[];
  nearMisses: TripCandidate[];
  departuresExplored: number;
  coverage: Coverage;
  calendarSnapshot: CalendarCell[];
}

/** Progress events emitted while a search runs, so callers can log and persist. */
export type ProgressEvent =
  | { stage: 'departure-calendar'; anchorDate: IsoDate; count: number; coverage: Coverage; cells: CalendarCell[] }
  | { stage: 'candidates'; candidates: IsoDate[] }
  | { stage: 'return-calendar'; anchorDate: IsoDate; count: number; cells: CalendarCell[] }
  | { stage: 'confirm'; trip: TripCandidate; actual: Money | null }
  /** Emitted instead of searching at all when every candidate date is past Google Flights' own pricing horizon. */
  | { stage: 'beyond-horizon'; anchorDate: IsoDate; maxDaysAhead: number };

export type ProgressHandler = (event: ProgressEvent) => void | Promise<void>;

/**
 * What `findTrips` needs from a browser client. Declaring it here keeps the search logic
 * testable with a fake and free of Playwright imports.
 */
export interface FlightsClient {
  search(pair: { departDate: IsoDate; returnDate: IsoDate }): Promise<void>;
  openDepartureCalendar(options?: { untilDate?: IsoDate }): Promise<CalendarCell[]>;
  selectDeparture(date: IsoDate, options?: { untilDate?: IsoDate }): Promise<CalendarCell[]>;
  confirmTotal(pair: { departDate: IsoDate; returnDate: IsoDate }): Promise<Money | null>;
}

/** One stored round-trip quote. */
export interface StoredTrip {
  origin: string;
  destination: string;
  departDate: IsoDate;
  returnDate: IsoDate;
  tripDays: number | null;
  total: number;
  currency: string | null;
  source: string | null;
  retrievedAt: IsoTimestamp;
}

export interface NotificationState {
  watchKey: string;
  lastNotifiedTotal: number | null;
  lastNotifiedDepart: IsoDate | null;
  lastNotifiedReturn: IsoDate | null;
  lastNotifiedAt: IsoTimestamp | null;
  lastFailureNotifiedAt: IsoTimestamp | null;
  failureActive: boolean;
  lastRunAt: IsoTimestamp | null;
}

/**
 * MSC Cruzeiros domain types.
 *
 * A result card on msccruzeiros.com.br represents one itinerary (a fixed route, ship and
 * duration) that repeats on many departure dates, each priced independently. `fromPrice`
 * is the cheapest of those dates - never the price of a specific date - the same way a
 * Google Flights departure-calendar cell is a hint, not a final answer. Only
 * `CruiseDateOption.isBestPrice` (read from the expanded per-date panel) identifies which
 * concrete date actually earns that price.
 */

/** The `area` query parameter, e.g. `"MED,MEW"` for Mediterrâneo. */
export type CruiseArea = string;

/** One itinerary card as scraped from a results page, before a specific date is chosen. */
export interface CruiseCard {
  nights: number;
  roundTrip: boolean;
  embarkPort: string;
  /** Equal to `embarkPort` when `roundTrip` is true. */
  disembarkPort: string;
  visitedPorts: string[];
  ship: string;
  /** Cheapest "Interna" cabin, per person, taxes included, across every date this card offers. */
  fromPrice: number;
}

/** One concrete sailing date for a card, read from its expanded date panel. */
export interface CruiseDateOption {
  departDate: IsoDate;
  returnDate: IsoDate;
  price: number;
  isBestPrice: boolean;
}

/** A card matched to the specific date that earns its `fromPrice`. */
export interface CruiseCandidate extends CruiseCard {
  departDate: IsoDate;
  returnDate: IsoDate;
}

export interface CruiseSearchConfig {
  area: CruiseArea;
  minNights: number;
  /** Upper bound for the `nights` query list; MSC itineraries rarely exceed this. Default 60. */
  maxNights?: number;
  target?: number;
  /** Every one of these must appear (case-insensitive, substring) among the card's ports. */
  requiredPorts?: string[];
  /** Safety cap on how many result pages to scan before giving up. Default 40. */
  maxPages?: number;
  /** Earliest embarkation date to consider. Defaults to whatever MSC itself defaults to (today). */
  startDate?: IsoDate;
  /** How many months past `startDate` to search. Only used when `startDate` is set. Default 12. */
  monthsAhead?: number;
  /**
   * How many consecutive over-`target` cards to keep scanning before giving up, instead of
   * stopping at the very first one - a margin against the site's price sort occasionally
   * resetting mid-scan. Default 20 (see cruiseFinder.ts).
   */
  graceCardsAfterTarget?: number;
}

export interface CruiseSearchResult {
  match: CruiseCandidate | null;
  /** Why nothing was returned, when `match` is null. */
  reason?: 'price-exceeded-target' | 'pages-exhausted' | 'no-results';
  cardsScanned: number;
  pagesScanned: number;
}

/** Progress events emitted while a cruise search runs, so callers can log as it scans. */
export type CruiseProgressEvent =
  | { stage: 'page-scanned'; page: number; cardsOnPage: number }
  | { stage: 'candidate-skipped'; card: CruiseCard; reason: 'nights' | 'ports' | 'unconfirmed-date' }
  | { stage: 'match-found'; candidate: CruiseCandidate };

export type CruiseProgressHandler = (event: CruiseProgressEvent) => void | Promise<void>;

/**
 * What `findCheapestCruise` needs from a browser client. Declaring it here keeps the
 * search logic testable with a fake and free of Playwright imports, mirroring
 * `FlightsClient`.
 */
export interface CruiseClient {
  /** Navigates to the results for `area`/`minNights`..`maxNights`, cruise-only packages. */
  openSearch(config: {
    area: CruiseArea;
    minNights: number;
    maxNights: number;
    startDate?: IsoDate;
    monthsAhead?: number;
  }): Promise<void>;
  /** Applies the site's "Preço: Menor para maior" sort. Must be called once, right after openSearch. */
  sortByPriceAscending(): Promise<void>;
  readCurrentPageCards(): Promise<CruiseCard[]>;
  hasNextPage(): Promise<boolean>;
  goToNextPage(): Promise<void>;
  /** Expands the date panel for the card at `cardIndex` (0-based, current page) and reads every sailing date it offers. */
  datesFor(cardIndex: number): Promise<CruiseDateOption[]>;
}
