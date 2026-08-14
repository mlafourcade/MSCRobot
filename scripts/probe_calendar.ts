/**
 * One-off probe used to design the scraper. It answers three questions:
 *   1. does a generated tfs URL resolve the requested route?
 *   2. what exactly does each calendar cell expose (date + price)?
 *   3. is a return-calendar cell value the full round-trip total?
 *
 * Usage: node scripts/probe_calendar.js [GRU] [MCO] [2026-09-01] [2026-09-11]
 */
import { chromium, type Page } from 'playwright';
import { buildSearchUrl } from '../src/tfs';

const [origin = 'GRU', destination = 'MCO', departDate = '2026-09-01', returnDate = '2026-09-11'] =
  process.argv.slice(2);

const READ_CELLS = () => {
  const grid = document.querySelector('[role="grid"]');
  if (!grid) return [];
  return Array.from(grid.querySelectorAll('[role="gridcell"][data-iso]'))
    .map((cell) => {
      const priceEl = Array.from(cell.querySelectorAll('[aria-label]')).find((el) =>
        /\d/.test(el.getAttribute('aria-label') || '') &&
        /real|dollar|euro|pound|R\$|\$|€/i.test(el.getAttribute('aria-label') || '')
      );
      return {
        iso: cell.getAttribute('data-iso'),
        hidden: cell.getAttribute('aria-hidden') === 'true',
        selected: cell.getAttribute('aria-selected') === 'true',
        priceAria: priceEl ? priceEl.getAttribute('aria-label') : null
      };
    })
    .filter((cell) => cell.priceAria);
};

async function openCalendar(page: Page) {
  await page.locator('input[aria-label="Departure"]').first().click({ timeout: 20000 });
  await page.waitForSelector('[role="grid"] [role="gridcell"][data-iso]', { timeout: 20000 });
  await page.waitForTimeout(3500);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: 'en-US', timezoneId: 'America/Sao_Paulo' });
  const page = await context.newPage();

  await page.goto(buildSearchUrl({ origin, destination, departDate, returnDate }), {
    waitUntil: 'domcontentloaded'
  });
  const consent = page.getByRole('button', { name: /accept all|aceitar tudo|i agree/i }).first();
  if (await consent.count().catch(() => 0)) await consent.click({ timeout: 5000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 45000 }).catch(() => {});

  await openCalendar(page);
  const departureCells = await page.evaluate(READ_CELLS);
  console.log(`\n===== DEPARTURE CALENDAR: ${departureCells.length} priced cells =====`);
  console.log(JSON.stringify(departureCells.slice(0, 6), null, 2));
  console.log('selected:', JSON.stringify(departureCells.filter((c) => c.selected)));

  // Click a different departure date and see how the grid reacts.
  const pick = '2026-09-07';
  console.log(`\n>>> clicking departure ${pick}`);
  await page.locator(`[role="gridcell"][data-iso="${pick}"] [jsname="QLx0pf"]`).first().click({ timeout: 15000 });
  await page.waitForTimeout(4000);

  const afterClick = await page.evaluate(READ_CELLS);
  console.log(`\n===== AFTER CLICKING DEPARTURE: ${afterClick.length} priced cells =====`);
  console.log('selected:', JSON.stringify(afterClick.filter((c) => c.selected)));
  const window = afterClick.filter((c) => (c.iso ?? '') >= '2026-09-14' && (c.iso ?? '') <= '2026-09-20');
  console.log('cells 2026-09-14..20:', JSON.stringify(window, null, 2));

  // Cross-check: load one concrete pair directly and read the advertised round-trip total.
  const pairReturn = '2026-09-17';
  const fromGrid = afterClick.find((c) => c.iso === pairReturn);
  console.log(`\n>>> grid says ${pick} -> ${pairReturn}: ${fromGrid ? fromGrid.priceAria : 'n/a'}`);

  const verifyPage = await context.newPage();
  await verifyPage.goto(buildSearchUrl({ origin, destination, departDate: pick, returnDate: pairReturn }), {
    waitUntil: 'domcontentloaded'
  });
  await verifyPage.waitForLoadState('networkidle', { timeout: 45000 }).catch(() => {});
  const totals = await verifyPage.evaluate(() =>
    Array.from(document.querySelectorAll('[aria-label*="round trip total" i]'))
      .slice(0, 3)
      .map((el) => (el.getAttribute('aria-label') || '').slice(0, 60))
  );
  const cheapestBanner = await verifyPage
    .locator('body')
    .innerText()
    .then((t) => (t.match(/Cheapest[^\n]{0,60}/i) || [''])[0])
    .catch(() => '');
  console.log('results page round-trip totals:', JSON.stringify(totals, null, 2));
  console.log('results page banner:', cheapestBanner);

  await browser.close();
})();
