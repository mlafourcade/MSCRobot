/**
 * One-off probe: finds how to reveal further months in the calendar and measures how the
 * priced date range grows.
 *
 * Usage: node scripts/probe_months.js [POA] [MCO] [2026-09-01] [10]
 */
import { chromium } from 'playwright';
import dayjs from 'dayjs';
import { buildSearchUrl } from '../src/tfs';

const [origin = 'POA', destination = 'MCO', departDate = '2026-09-01', period = '10'] =
  process.argv.slice(2);

const READ = () => {
  const grid = document.querySelector('[role="grid"]');
  if (!grid) return { priced: [], total: 0 };
  const isMoney = (l: string) => /\d/.test(l) && /real|dollar|euro|pound/i.test(l);
  const priced = Array.from(grid.querySelectorAll('[role="gridcell"][data-iso]'))
    .filter((cell) =>
      Array.from(cell.querySelectorAll('[aria-label]')).some((el) =>
        isMoney(el.getAttribute('aria-label') || '')
      )
    )
    .map((cell) => cell.getAttribute('data-iso'));
  return { priced, total: grid.querySelectorAll('[role="gridcell"][data-iso]').length };
};

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ locale: 'en-US', timezoneId: 'America/Sao_Paulo' });

  await page.goto(
    buildSearchUrl({
      origin,
      destination,
      departDate,
      returnDate: dayjs(departDate).add(Number(period), 'day').format('YYYY-MM-DD')
    }),
    { waitUntil: 'domcontentloaded' }
  );
  const consent = page.getByRole('button', { name: /accept all|i agree/i }).first();
  if (await consent.count().catch(() => 0)) await consent.click({ timeout: 5000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 45000 }).catch(() => {});

  await page.locator('input[aria-label^="Departure"]').first().click({ timeout: 20000 });
  await page.waitForSelector('[role="grid"] [role="gridcell"][data-iso]', { timeout: 30000 });
  await page.waitForTimeout(3000);

  // Every button anywhere on the page whose label suggests calendar navigation.
  const navButtons = await page.evaluate(() =>
    Array.from(document.querySelectorAll('button, [role="button"]'))
      .map((el, index) => ({
        index,
        aria: el.getAttribute('aria-label'),
        jsname: el.getAttribute('jsname'),
        visible: el.getBoundingClientRect().width > 0,
        disabled: (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true'
      }))
      .filter((b) => b.aria && /month|forward|backward|next|previous|scroll/i.test(b.aria))
  );
  console.log('===== NAV-LIKE BUTTONS =====');
  console.log(JSON.stringify(navButtons, null, 2));

  // Find the horizontally scrollable ancestor of the grid.
  const scrollInfo = await page.evaluate(() => {
    const grid = document.querySelector('[role="grid"]');
    if (!grid) return null;
    const chain = [];
    let node: Element | null = grid;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      chain.push({
        tag: node.tagName.toLowerCase(),
        jsname: node.getAttribute('jsname'),
        cls: (node.className || '').toString().slice(0, 40),
        overflowX: style.overflowX,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        scrollable: node.scrollWidth > node.clientWidth + 5
      });
      node = node.parentElement;
    }
    return chain;
  });
  console.log('\n===== ANCESTOR CHAIN OF [role=grid] =====');
  console.log(JSON.stringify(scrollInfo, null, 2));

  const report = async (label: string) => {
    const { priced, total } = await page.evaluate(READ);
    const range = priced.length ? `${priced[0]} .. ${priced[priced.length - 1]}` : '(none)';
    console.log(`${label}: ${priced.length} priced of ${total} | range ${range}`);
    return priced.length;
  };

  console.log('');
  await report('initial');

  // Strategy: scroll the scrollable ancestor to the right, in steps.
  const scrolled = await page.evaluate(() => {
    const grid = document.querySelector('[role="grid"]');
    let node = grid;
    while (node && node !== document.body) {
      if (node.scrollWidth > node.clientWidth + 5) return node.getAttribute('jsname') || node.className;
      node = node.parentElement;
    }
    return null;
  });
  console.log(`scrollable container: ${scrolled}`);

  for (let step = 1; step <= 8; step += 1) {
    await page.evaluate(() => {
      const grid = document.querySelector('[role="grid"]');
      let node = grid;
      while (node && node !== document.body) {
        if (node.scrollWidth > node.clientWidth + 5) {
          node.scrollLeft += node.clientWidth;
          return;
        }
        node = node.parentElement;
      }
      // Fall back to scrolling the grid itself into further territory.
      if (grid) grid.scrollLeft += 600;
    });
    await page.waitForTimeout(2500);
    await report(`after scroll ${step}`);
  }

  await browser.close();
})();
