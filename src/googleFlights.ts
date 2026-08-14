/**
 * Playwright page object for Google Flights.
 *
 * Every selector here was verified against the live site. What matters:
 *   - calendar cells are `[role="grid"] [role="gridcell"][data-iso="YYYY-MM-DD"]`
 *   - the price sits in a nested element whose aria-label reads ", 4265 Brazilian reals"
 *   - the grid holds a full year of cells, but Google only *prices* the months that have
 *     been scrolled into view. The strip has a horizontally scrollable ancestor; each
 *     scroll of one viewport width renders roughly two more months, and prices already
 *     rendered stay in the DOM. Measured on POA->MCO: 48 priced dates initially (to
 *     2026-09-30), 109 after one scroll (to 2026-11-30), 171 after two (to 2027-01-31),
 *     saturating at 330 (about 11 months out).
 *
 * The date picker is modal: after a departure date is clicked it switches to
 * "choose return" mode, so a second departure click would be read as a return. Instead
 * of tracking that state, `selectDeparture` reloads the page with the pair already set
 * in the URL and clicks once. Each candidate is therefore evaluated from a clean state.
 *
 * The functions passed to `page.evaluate` are serialized and run inside the browser,
 * where module scope does not exist - hence the regex source being passed as an argument
 * rather than referenced from this file.
 */

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import dayjs from 'dayjs';
import fs from 'node:fs';
import path from 'node:path';
import { buildSearchUrl } from './tfs';
import { parseCalendarCells, parseRoundTripTotal } from './calendarParser';
import type { CalendarCell, FlightsClient, IsoDate, Money, RawCalendarCell, SeatClass } from './types';

export const STATE_PATH = path.resolve(__dirname, '..', 'data', 'browser-state.json');

const CONSENT_PATTERN = /accept all|aceitar tudo|i agree|concordo|reject all|rejeitar tudo/i;
const BLOCKED_PATTERN = /unusual traffic|tráfego incomum|not a robot|não é um robô|detected unusual/i;

/**
 * Recognizes a money aria-label. Kept as a source string because it has to be rebuilt
 * inside the page context, where module scope is not available.
 */
export const MONEY_SOURCE = 'real|reais|dollar|dólar|dolar|euro|pound|peso|yen|R\\$|US\\$|€|£|¥|\\$';

/** Hard ceiling on scroll attempts, so a layout change cannot spin forever. */
const MAX_SCROLL_STEPS = 12;

export class BlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockedError';
  }
}

interface PricedStats {
  count: number;
  maxDate: string | null;
}

export interface GoogleFlightsOptions {
  origin: string;
  destination: string;
  headless?: boolean;
  language?: string;
  currency?: string;
  country?: string;
  adults?: number;
  seatClass?: SeatClass;
  durationDays?: number;
  timezone?: string;
  navigationTimeout?: number;
  onScroll?: (progress: { scrolls: number; count: number; maxDate: string | null }) => void | Promise<void>;
}

/** Scrapes the open calendar grid. Runs in page context. */
const READ_CELLS = (moneySource: string): RawCalendarCell[] => {
  const money = new RegExp(moneySource, 'i');
  const grid = document.querySelector('[role="grid"]');
  if (!grid) return [];

  return Array.from(grid.querySelectorAll('[role="gridcell"][data-iso]')).map((cell) => {
    const priceEl = Array.from(cell.querySelectorAll('[aria-label]')).find((el) => {
      const label = el.getAttribute('aria-label') ?? '';
      return /\d/.test(label) && money.test(label);
    });
    const button = cell.querySelector('[jsname="QLx0pf"], button, [role="button"]');

    return {
      iso: cell.getAttribute('data-iso'),
      priceAria: priceEl ? priceEl.getAttribute('aria-label') : null,
      selected: cell.getAttribute('aria-selected') === 'true',
      disabled:
        cell.getAttribute('aria-disabled') === 'true' ||
        (button ? button.getAttribute('aria-disabled') === 'true' : false)
    };
  });
};

/** How far the priced range currently reaches. Runs in page context. */
const PRICED_STATS = (moneySource: string): PricedStats => {
  const money = new RegExp(moneySource, 'i');
  const grid = document.querySelector('[role="grid"]');
  if (!grid) return { count: 0, maxDate: null };

  const dates = Array.from(grid.querySelectorAll('[role="gridcell"][data-iso]'))
    .filter((cell) =>
      Array.from(cell.querySelectorAll('[aria-label]')).some((el) => {
        const label = el.getAttribute('aria-label') ?? '';
        return /\d/.test(label) && money.test(label);
      })
    )
    .map((cell) => cell.getAttribute('data-iso') as string)
    .sort();

  return { count: dates.length, maxDate: dates.length ? dates[dates.length - 1]! : null };
};

/**
 * Scrolls the calendar strip one viewport to the right, which is what makes Google
 * render and price the next months. Runs in page context.
 */
const SCROLL_RIGHT = (): boolean => {
  const grid = document.querySelector('[role="grid"]');
  let node: Element | null = grid;
  while (node && node !== document.body) {
    if (node.scrollWidth > node.clientWidth + 5) {
      const before = node.scrollLeft;
      node.scrollLeft += node.clientWidth;
      return node.scrollLeft > before;
    }
    node = node.parentElement;
  }
  return false;
};

/** Waits for the priced-cell count to exceed a baseline. Runs in page context. */
const HAS_GROWN = ({ moneySource, baseline }: { moneySource: string; baseline: number }): boolean => {
  const money = new RegExp(moneySource, 'i');
  const grid = document.querySelector('[role="grid"]');
  if (!grid) return false;

  const count = Array.from(grid.querySelectorAll('[role="gridcell"][data-iso]')).filter((cell) =>
    Array.from(cell.querySelectorAll('[aria-label]')).some((el) => {
      const label = el.getAttribute('aria-label') ?? '';
      return /\d/.test(label) && money.test(label);
    })
  ).length;

  return count > baseline;
};

/** Reads every "... round trip total ..." label from a results page. Runs in page context. */
const READ_TOTALS = (): string[] =>
  Array.from(document.querySelectorAll('[aria-label]'))
    .map((el) => el.getAttribute('aria-label') ?? '')
    .filter((label) => /round trip total|ida e volta/i.test(label));

async function withRetry<T>(
  label: string,
  fn: (attempt: number) => Promise<T>,
  { attempts = 3, delayMs = 2000 }: { attempts?: number; delayMs?: number } = {}
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (error instanceof BlockedError) throw error;
      lastError = error as Error;
      if (attempt < attempts) await new Promise((r) => setTimeout(r, delayMs * attempt));
    }
  }

  throw new Error(`${label} failed after ${attempts} attempts: ${lastError?.message}`);
}

export class GoogleFlightsClient implements FlightsClient {
  private readonly options: Required<Omit<GoogleFlightsOptions, 'onScroll' | 'timezone'>> &
    Pick<GoogleFlightsOptions, 'onScroll' | 'timezone'>;

  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;

  lastExpansion: (PricedStats & { scrolls: number; reachedTarget: boolean }) | null = null;

  constructor(options: GoogleFlightsOptions) {
    this.options = {
      headless: true,
      language: 'en',
      currency: 'BRL',
      country: 'BR',
      adults: 1,
      seatClass: 'economy',
      durationDays: 10,
      navigationTimeout: 60000,
      ...options
    };
  }

  private requirePage(): Page {
    if (!this.page) throw new Error('launch() must be called before using the client');
    return this.page;
  }

  private requireContext(): BrowserContext {
    if (!this.context) throw new Error('launch() must be called before using the client');
    return this.context;
  }

  async launch(): Promise<void> {
    this.browser = await chromium.launch({ headless: this.options.headless });
    this.context = await this.browser.newContext({
      locale: this.options.language === 'pt' ? 'pt-BR' : 'en-US',
      timezoneId: this.options.timezone ?? 'America/Sao_Paulo',
      // A wide viewport fits more months per scroll, so fewer round trips are needed.
      viewport: { width: 1600, height: 900 },
      ...(fs.existsSync(STATE_PATH) ? { storageState: STATE_PATH } : {})
    });
    this.context.setDefaultTimeout(30000);
    this.context.setDefaultNavigationTimeout(this.options.navigationTimeout);
    this.page = await this.context.newPage();
  }

  async close(): Promise<void> {
    if (this.context) {
      // Reusing cookies keeps the consent interstitial from reappearing every run.
      await this.context.storageState({ path: STATE_PATH }).catch(() => undefined);
    }
    if (this.browser) await this.browser.close().catch(() => undefined);
  }

  urlFor(departDate: IsoDate, returnDate?: IsoDate): string {
    return buildSearchUrl({
      origin: this.options.origin,
      destination: this.options.destination,
      departDate,
      returnDate,
      adults: this.options.adults,
      seatClass: this.options.seatClass,
      language: this.options.language,
      currency: this.options.currency,
      country: this.options.country
    });
  }

  private async dismissConsent(page: Page): Promise<void> {
    const consent = page.getByRole('button', { name: CONSENT_PATTERN }).first();
    if (await consent.count().catch(() => 0)) {
      await consent.click({ timeout: 8000 }).catch(() => undefined);
      await page.waitForLoadState('domcontentloaded').catch(() => undefined);
    }
  }

  private async assertNotBlocked(page: Page): Promise<void> {
    const body = await page.locator('body').innerText().catch(() => '');
    const captcha = await page.locator('iframe[src*="recaptcha"]').count().catch(() => 0);
    if (BLOCKED_PATTERN.test(body) || captcha > 0) {
      throw new BlockedError('Google served a bot check instead of results');
    }
  }

  /** Loads the results page for a concrete pair of dates. */
  private async load(page: Page, departDate: IsoDate, returnDate?: IsoDate): Promise<void> {
    await page.goto(this.urlFor(departDate, returnDate), { waitUntil: 'domcontentloaded' });
    await this.dismissConsent(page);
    await page
      .waitForLoadState('networkidle', { timeout: this.options.navigationTimeout })
      .catch(() => undefined);
    await this.assertNotBlocked(page);
  }

  async search({ departDate, returnDate }: { departDate: IsoDate; returnDate: IsoDate }): Promise<void> {
    await withRetry('search', () => this.load(this.requirePage(), departDate, returnDate));
  }

  /** Waits until the grid has at least `minimum` priced cells. */
  private async waitForPrices(minimum = 1): Promise<void> {
    await this.requirePage()
      .waitForFunction(HAS_GROWN, { moneySource: MONEY_SOURCE, baseline: minimum - 1 }, { timeout: 30000 })
      .catch(() => undefined);
  }

  /**
   * Scrolls the calendar right until the priced range reaches `untilDate`, or until the
   * site stops adding months (it caps out roughly 11 months ahead).
   */
  async expandCalendarTo(
    untilDate?: IsoDate
  ): Promise<PricedStats & { scrolls: number; reachedTarget: boolean }> {
    const page = this.requirePage();
    let stats = await page.evaluate(PRICED_STATS, MONEY_SOURCE);
    let scrolls = 0;
    let stalled = 0;

    while (scrolls < MAX_SCROLL_STEPS) {
      if (untilDate && stats.maxDate && stats.maxDate >= untilDate) break;

      const moved = await page.evaluate(SCROLL_RIGHT);
      if (!moved) break;
      scrolls += 1;

      const grew = await page
        .waitForFunction(HAS_GROWN, { moneySource: MONEY_SOURCE, baseline: stats.count }, { timeout: 10000 })
        .then(() => true)
        .catch(() => false);

      const next = await page.evaluate(PRICED_STATS, MONEY_SOURCE);
      if (this.options.onScroll) {
        await this.options.onScroll({ scrolls, count: next.count, maxDate: next.maxDate });
      }

      // Two consecutive scrolls without new prices means the bookable range is exhausted.
      if (!grew && next.count <= stats.count) {
        stalled += 1;
        if (stalled >= 2) break;
      } else {
        stalled = 0;
      }
      stats = next;
    }

    return {
      ...stats,
      scrolls,
      reachedTarget: Boolean(untilDate && stats.maxDate && stats.maxDate >= untilDate)
    };
  }

  private async openCalendarPicker(): Promise<void> {
    const page = this.requirePage();
    const field = page.locator('input[aria-label^="Departure"]').first();
    await field.waitFor({ state: 'visible', timeout: 30000 });
    await field.click({ timeout: 20000 });
    await page.waitForSelector('[role="grid"] [role="gridcell"][data-iso]', { timeout: 30000 });
    await this.waitForPrices();
  }

  /**
   * Opens the date picker, scrolls it far enough to cover `untilDate`, and reads it.
   * In this state the grid prices each departure date against the currently selected
   * return date, so the values are hints for ranking, not final answers.
   */
  async openDepartureCalendar({ untilDate }: { untilDate?: IsoDate } = {}): Promise<CalendarCell[]> {
    return withRetry('openDepartureCalendar', async () => {
      await this.openCalendarPicker();
      this.lastExpansion = await this.expandCalendarTo(untilDate);
      return parseCalendarCells(await this.requirePage().evaluate(READ_CELLS, MONEY_SOURCE));
    });
  }

  /**
   * Fixes a departure date and returns the return-side calendar, where each cell is the
   * full round-trip total for (date, cell). Reloads first so the picker is always in
   * "choose departure" mode when the click lands.
   */
  async selectDeparture(date: IsoDate, { untilDate }: { untilDate?: IsoDate } = {}): Promise<CalendarCell[]> {
    return withRetry(`selectDeparture(${date})`, async () => {
      const page = this.requirePage();
      const provisionalReturn = dayjs(date).add(this.options.durationDays, 'day').format('YYYY-MM-DD');
      await this.load(page, date, provisionalReturn);
      await this.openCalendarPicker();

      await page.waitForSelector(`[role="gridcell"][data-iso="${date}"]`, { timeout: 30000 });
      const cell = page.locator(`[role="gridcell"][data-iso="${date}"]`).first();
      const clickTarget = cell.locator('[jsname="QLx0pf"]').first();
      if (await clickTarget.count().catch(() => 0)) {
        await clickTarget.click({ timeout: 15000 });
      } else {
        await cell.click({ timeout: 15000 });
      }

      await page
        .waitForSelector(`[role="gridcell"][data-iso="${date}"][aria-selected="true"]`, { timeout: 15000 })
        .catch(() => undefined);
      await this.waitForPrices(2);

      // A long trip can push the return window past the months rendered so far.
      if (untilDate) await this.expandCalendarTo(untilDate);

      return parseCalendarCells(await page.evaluate(READ_CELLS, MONEY_SOURCE));
    });
  }

  /**
   * Authoritative price check: loads the results page for one pair and reads the
   * advertised round-trip total. Uses a throwaway page so the calendar page survives.
   */
  async confirmTotal({
    departDate,
    returnDate
  }: {
    departDate: IsoDate;
    returnDate: IsoDate;
  }): Promise<Money | null> {
    const page = await this.requireContext().newPage();
    try {
      return await withRetry(`confirmTotal(${departDate}->${returnDate})`, async () => {
        await this.load(page, departDate, returnDate);
        await page
          .waitForFunction(
            () => document.querySelectorAll('[aria-label*="round trip total" i]').length > 0,
            undefined,
            { timeout: 30000 }
          )
          .catch(() => undefined);

        const labels = await page.evaluate(READ_TOTALS);
        const totals = labels
          .map(parseRoundTripTotal)
          .filter((total): total is Money => total !== null && Number.isFinite(total.price));

        if (!totals.length) return null;
        return totals.reduce((cheapest, current) => (current.price < cheapest.price ? current : cheapest));
      });
    } catch (error) {
      if (error instanceof BlockedError) throw error;
      return null;
    } finally {
      await page.close().catch(() => undefined);
    }
  }
}
