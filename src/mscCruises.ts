/**
 * Playwright page object for msccruzeiros.com.br search results.
 *
 * The results page reads its filters straight from the query string - `area` (destination),
 * `nights` (an explicit comma list, not just the site's own "1-5"/"6-7"/"8+" buckets) and
 * `packages=CruiseOnly` - so a search never has to click through the "Mais filtros" panel.
 * Sort order, however, lives in client-side (Vuex) state and is not reflected in the URL:
 * `sortByPriceAscending` must be called exactly once, right after `openSearch`, and nothing
 * else should touch that dropdown afterward - a second click on it was observed to silently
 * reset the list back to the site's default date-ascending order.
 *
 * Each result card only advertises `fromPrice`, the cheapest of however many sailing dates
 * it offers. Its expanded date panel is what tags the one date that actually earns that
 * price with a "Melhor Preço" badge - see `cruiseParser.ts` for both parsers.
 */

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import dayjs from 'dayjs';
import fs from 'node:fs';
import path from 'node:path';
import { parseCruiseCard, parseCruiseDateOptions, pickBestDateOption } from './cruiseParser';
import type { CruiseArea, CruiseCard, CruiseClient, CruiseDateOption, IsoDate } from './types';

export const STATE_PATH = path.resolve(__dirname, '..', 'data', 'browser-state-cruises.json');

const CONSENT_PATTERN = /accept all|aceitar tudo|i agree|concordo|reject all|rejeitar tudo/i;

// Observed constant: MSC's results page always renders 8 cards per page and exposes no
// page-size parameter to change it.
const RESULTS_PER_PAGE = 8;

const MONTH_ABBR: Record<string, number> = {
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

export function buildCruiseSearchUrl({
  area,
  minNights,
  maxNights,
  adults = 2,
  startDate,
  monthsAhead = 12
}: {
  area: CruiseArea;
  minNights: number;
  maxNights: number;
  adults?: number;
  startDate?: IsoDate;
  monthsAhead?: number;
}): string {
  const nights: number[] = [];
  for (let n = minNights; n <= maxNights; n += 1) nights.push(n);

  const params = new URLSearchParams({
    area,
    passengers: `${adults}|0|0|0`,
    page: '1',
    nights: nights.join(','),
    packages: 'CruiseOnly'
  });

  if (startDate) {
    params.set('departureDateFrom', dayjs(startDate).format('DD/MM/YYYY'));
    params.set('departureDateTo', dayjs(startDate).add(monthsAhead, 'month').format('DD/MM/YYYY'));
  }

  return `https://www.msccruzeiros.com.br/Search%20Result?${params.toString()}`;
}

export interface MscCruisesOptions {
  headless?: boolean;
  navigationTimeout?: number;
}

export class MscCruisesClient implements CruiseClient {
  private readonly options: Required<MscCruisesOptions>;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private totalResults = 0;
  private currentPage = 1;

  constructor(options: MscCruisesOptions = {}) {
    this.options = { headless: true, navigationTimeout: 60000, ...options };
  }

  private requirePage(): Page {
    if (!this.page) throw new Error('launch() must be called before using the client');
    return this.page;
  }

  async launch(): Promise<void> {
    this.browser = await chromium.launch({ headless: this.options.headless });
    this.context = await this.browser.newContext({
      locale: 'pt-BR',
      viewport: { width: 1600, height: 1000 },
      ...(fs.existsSync(STATE_PATH) ? { storageState: STATE_PATH } : {})
    });
    this.context.setDefaultTimeout(30000);
    this.context.setDefaultNavigationTimeout(this.options.navigationTimeout);
    this.page = await this.context.newPage();
  }

  async close(): Promise<void> {
    if (this.context) {
      // Reusing cookies keeps the consent banner from reappearing every run.
      await this.context.storageState({ path: STATE_PATH }).catch(() => undefined);
    }
    if (this.browser) await this.browser.close().catch(() => undefined);
  }

  private async dismissConsent(page: Page): Promise<void> {
    const consent = page.getByRole('button', { name: CONSENT_PATTERN }).first();
    if (await consent.count().catch(() => 0)) {
      await consent.click({ timeout: 8000 }).catch(() => undefined);
    }
  }

  async openSearch({
    area,
    minNights,
    maxNights,
    startDate,
    monthsAhead
  }: {
    area: CruiseArea;
    minNights: number;
    maxNights: number;
    startDate?: IsoDate;
    monthsAhead?: number;
  }): Promise<void> {
    const page = this.requirePage();
    await page.goto(buildCruiseSearchUrl({ area, minNights, maxNights, startDate, monthsAhead }), {
      waitUntil: 'domcontentloaded'
    });
    await page.waitForLoadState('networkidle', { timeout: this.options.navigationTimeout }).catch(() => undefined);
    await this.dismissConsent(page);
    await page.waitForSelector('.cruise-card', { timeout: 30000 }).catch(() => undefined);

    this.currentPage = 1;
    const countText = await page
      .locator('.search-sort__results')
      .textContent()
      .catch(() => null);
    this.totalResults = Number(countText?.match(/(\d+)/)?.[1] ?? 0);
  }

  async sortByPriceAscending(): Promise<void> {
    const page = this.requirePage();
    const sortDropdown = page.locator('text=Mais perto para mais longe').first();
    if (!(await sortDropdown.count().catch(() => 0))) return; // nothing to sort (e.g. zero results)

    await sortDropdown.click({ timeout: 10000 });
    await page.waitForTimeout(300);
    await page.getByText('Menor para maior', { exact: true }).click({ timeout: 10000 });
    await page.waitForTimeout(1200);
  }

  async readCurrentPageCards(): Promise<CruiseCard[]> {
    const page = this.requirePage();
    const rawCards = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.cruise-card')).map((el) => el.textContent ?? '')
    );
    return rawCards.map(parseCruiseCard).filter((card): card is CruiseCard => card !== null);
  }

  async hasNextPage(): Promise<boolean> {
    return this.currentPage * RESULTS_PER_PAGE < this.totalResults;
  }

  async goToNextPage(): Promise<void> {
    const page = this.requirePage();
    const nextArrow = page.locator('.pagination-wrp__list .right-arrow a').first();
    await nextArrow.click({ timeout: 10000, force: true });
    await page.waitForLoadState('networkidle', { timeout: this.options.navigationTimeout }).catch(() => undefined);
    await page.waitForTimeout(1000);
    this.currentPage += 1;
  }

  async bestDateFor(cardIndex: number): Promise<CruiseDateOption | null> {
    const page = this.requirePage();
    const card = page.locator('.cruise-card').nth(cardIndex);

    const expandLink = card.getByText(/Ver todas as \d+ datas?/i).first();
    if (await expandLink.count().catch(() => 0)) {
      await expandLink.click({ timeout: 10000, force: true });
      await page.waitForTimeout(1000);
    }

    const rawText = await card.textContent().catch(() => null);
    if (!rawText) return null;

    const options = parseCruiseDateOptions(rawText);
    if (options.length) return pickBestDateOption(options);

    // Single-date itinerary: nothing to expand, no per-date price table. The only date is
    // whatever the card lists, priced at the card's own fromPrice.
    return this.readSingleAvailableDate(rawText);
  }

  private readSingleAvailableDate(rawText: string): CruiseDateOption | null {
    const parsedCard = parseCruiseCard(rawText);
    if (!parsedCard) return null;

    // "Datas de partida disponíveis" followed by one "{weekday}{day} {monthAbbr}{year}" entry.
    const match = rawText
      .replace(/\s+/g, ' ')
      .match(/Datas de partida dispon[ií]veis\s*[a-zà-ÿ-]+(\d{1,2}) ([a-zà-ÿ]{3})(\d{4})/i);
    if (!match) return null;

    const month = MONTH_ABBR[match[2]!.toLowerCase()];
    if (!month) return null;

    const departDate = `${match[3]}-${String(month).padStart(2, '0')}-${match[1]!.padStart(2, '0')}`;
    const returnDate = dayjs(departDate).add(parsedCard.nights, 'day').format('YYYY-MM-DD');

    return { departDate, returnDate, price: parsedCard.fromPrice, isBestPrice: true };
  }
}
