const { chromium } = require('playwright');
const dayjs = require('dayjs');
const { init: initDb, insertPrice, findBelowTarget } = require('./db');
const { init: initTelegram, sendMessage } = require('./telegram');
const { normalizePriceText, buildTripMatches, parseCalendarDatePriceText } = require('./tripLogic');
const fs = require('fs');
const path = require('path');

const RESP_DIR = path.resolve(__dirname, '..', 'data', 'responses');
if (!fs.existsSync(RESP_DIR)) fs.mkdirSync(RESP_DIR, { recursive: true });

async function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }

function usage(){
  console.log('Usage: node src/scraper.js ORIGIN DEST START_DATE MONTHS TARGET_PRICE');
  console.log('Example: node src/scraper.js GRU LON 2026-08-01 6 450');
  process.exit(1);
}

function findPriceObjects(obj, out = []){
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)){
    for (const v of obj) findPriceObjects(v, out);
    return out;
  }
  // heuristics: object with numeric price or saleTotal
  if (('price' in obj && typeof obj.price === 'number') || ('saleTotal' in obj && typeof obj.saleTotal === 'string')){
    out.push(obj);
  }
  for (const k of Object.keys(obj)){
    try { findPriceObjects(obj[k], out); } catch(e){}
  }
  return out;
}

(async ()=>{
  const argv = process.argv.slice(2);
  if (argv.length < 5) usage();
  const [origin, destination, startDateStr, monthsStr, targetStr] = argv;
  const months = parseInt(monthsStr, 10) || 6;
  const tripDurationDays = 10;
  const target = parseFloat(targetStr);
  const startDate = dayjs(startDateStr);
  if (!startDate.isValid()) { console.error('Invalid start date'); process.exit(1); }

  await initDb();

  const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
  const TELEGRAM_CHAT = process.env.TELEGRAM_CHAT_ID;
  if (TELEGRAM_TOKEN) initTelegram(TELEGRAM_TOKEN);

  // For capture/debug runs we force headful and longer wait; change later or set env vars
  const HEADLESS = false; // (process.env.HEADLESS || 'true') === 'true';
  const CAPTURE_MS = 45000; // parseInt(process.env.CAPTURE_MS || '30000', 10);
  const browser = await chromium.launch({ headless: HEADLESS });
  const context = await browser.newContext({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/115 Safari/537.36' });
  const page = await context.newPage();

  page.on('response', async (response) => {
    const url = response.url();
    const ct = (response.headers()['content-type'] || '').toLowerCase();
    // try to filter calendar-like JSON responses
    if (ct.includes('application/json') || url.toLowerCase().includes('calendar')){
      try {
        const json = await response.json();

        // persist raw response for inspection (sanitize filename)
        try {
          const safeName = `${Date.now()}-${encodeURIComponent(url).slice(0,120)}.json`;
          const savePath = path.join(RESP_DIR, safeName);
          fs.writeFileSync(savePath, JSON.stringify({ url, headers: response.headers(), body: json }, null, 2));
        } catch (wf) { console.warn('Could not save response file', wf.message); }

        const objs = findPriceObjects(json);
        if (objs.length > 0){
          for (const o of objs){
            // heuristics to extract price and date
            let price = null;
            let currency = null;
            let date = null;
            if (typeof o.price === 'number') price = o.price;
            if (!price && typeof o.saleTotal === 'string'){
              // format like "USD123.45"
              const m = o.saleTotal.match(/[A-Z]{3}(\d+(?:\.\d+)?)/);
              if (m) { currency = m[0].slice(0,3); price = parseFloat(m[0].slice(3)); }
              else {
                const m2 = o.saleTotal.match(/(\d+(?:\.\d+)?)/);
                if (m2) price = parseFloat(m2[1]);
              }
            }
            // dates may appear under keys like "date" or as epoch
            if (o.date) date = o.date;
            if (!date){
              for (const k of Object.keys(o)){
                if (k.toLowerCase().includes('date')) date = o[k];
                if (!date && typeof o[k] === 'number' && String(o[k]).length >= 8) date = o[k];
              }
            }
            if (price && date){
              const entry = {
                origin, destination,
                date: String(date),
                price: Number(price),
                currency,
                retrieved_at: new Date().toISOString()
              };
              try {
                await insertPrice(entry);
                console.log('Saved', entry.date, entry.price);
                if (target && entry.price <= target){
                  const msg = `Cheap flight found: ${origin}->${destination} ${entry.date} at ${entry.price} ${entry.currency || ''}`;
                  console.log('ALERT:', msg);
                  if (TELEGRAM_TOKEN && TELEGRAM_CHAT) await sendMessage(TELEGRAM_CHAT, msg);
                }
              } catch(e){ console.error('DB insert error', e.message); }
            }
          }
        }
      } catch(e){ /* non-json or parse error */ }
    }
  });

  // construct a simple search URL that often triggers flight calendar requests
  const q = encodeURIComponent(`flights from ${origin} to ${destination}`);
  const searchUrl = `https://www.google.com/travel/flights?hl=en&q=${q}`;

  console.log('Opening', searchUrl);
  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });

  // Real Google Flights flow: fill origin, destination, dates, then click Search and wait for results page
  try {
    console.log('Executing actual search flow: fill form, choose suggestions, click Search...');

    const fieldSelectors = [
      'input[placeholder*="Where from" i]',
      'input[aria-label*="Where from" i]',
      'input[placeholder*="From" i]',
      'input[aria-label*="From" i]',
      'input[placeholder*="Where to" i]',
      'input[aria-label*="Where to" i]',
      'input[placeholder*="To" i]',
      'input[aria-label*="To" i]',
      'input',
      'textarea'
    ];

    async function locateField(hints){
      for (const hint of hints){
        for (const selector of fieldSelectors){
          const loc = page.locator(selector).filter({ has: page.locator('*') });
          if (await loc.count()) {
            const items = await loc.evaluateAll(els => els.map(el => ({
              placeholder: (el.getAttribute('placeholder') || '').toLowerCase(),
              aria: (el.getAttribute('aria-label') || '').toLowerCase(),
              title: (el.getAttribute('title') || '').toLowerCase(),
              value: (el.value || '').toLowerCase(),
              type: (el.getAttribute('type') || '').toLowerCase()
            })));
            const match = items.find(item => {
              const text = `${item.placeholder} ${item.aria} ${item.title} ${item.value} ${item.type}`;
              return hints.some(h => text.includes(h.toLowerCase()));
            });
            if (match) {
              const idx = items.indexOf(match);
              const el = page.locator(selector).nth(idx);
              if (await el.count()) return el;
            }
          }
        }
      }
      return null;
    }

    async function fillCity(inputLocator, value){
      if (!inputLocator) return false;
      await inputLocator.click({ timeout: 15000 });
      await inputLocator.fill(value, { timeout: 15000 });
      await sleep(1500);
      const option = page.locator('[role="option"], [data-option-index], li').filter({ hasText: value }).first();
      if (await option.count()) {
        await option.click({ timeout: 10000 }).catch(() => {});
      } else {
        await page.keyboard.press('Tab');
      }
      return true;
    }

    const fromField = await locateField(['where from', 'from', 'origin', 'leaving from']);
    const toField = await locateField(['where to', 'to', 'destination']);

    if (fromField) await fillCity(fromField, origin);
    if (toField) await fillCity(toField, destination);

    const datePicker = page.locator('div[aria-label*="Departure" i], div[aria-label*="Dates" i], input[aria-label*="Dates" i], input[aria-label*="Departure" i], button[aria-label*="Dates" i]').first();
    if (await datePicker.count()) {
      await datePicker.click({ timeout: 20000 }).catch(() => {});
      await sleep(1500);
    }

    const searchButton = page.getByRole('button', { name: /search/i }).first();
    if (await searchButton.count()) {
      await searchButton.click({ timeout: 20000 }).catch(() => {});
    } else {
      const submitCandidates = [
        'button:has-text("Search")',
        'button[aria-label*="Search" i]',
        'input[type="submit"]',
        '[role="button"][aria-label*="Search" i]'
      ];
      for (const sel of submitCandidates) {
        const btn = page.locator(sel).first();
        if (await btn.count()) { await btn.click({ timeout: 20000 }).catch(() => {}); break; }
      }
    }

    console.log('Waiting for Google Flights results page to load...');
    await page.waitForTimeout(12000);

    const calendarCandidates = [
      '[role="grid"]',
      '[data-month]',
      '[data-day]',
      'button[aria-label*="Month" i]',
      'button[aria-label*="calendar" i]',
      '[aria-label*="calendar" i]',
      '[aria-label*="month" i]'
    ];

    let calendarFound = false;
    for (const sel of calendarCandidates) {
      const count = await page.locator(sel).count();
      if (count > 0) {
        console.log('Calendar candidate found with selector:', sel, 'count=', count);
        calendarFound = true;
        break;
      }
    }

    const pageText = await page.locator('body').innerText();
    console.log('PAGE_TEXT_HEAD:', (pageText || '').slice(0, 1200));
    console.log('calendarFound=', calendarFound);

    if (!calendarFound) {
      console.log('No calendar detected yet after Search. Either the page is still loading or the structure is different.');
    }
  } catch (e) { console.warn('Real search flow failed', e.message); }

  // Parse the visible calendar grid from the live Google Flights page and evaluate trip windows of 10 days.
  try {
    await sleep(1200);

    const candidateTexts = await page.evaluate(() => {
      const seen = new Set();
      const result = [];
      
      // Target only buttons inside the calendar grid (more specific selector)
      const gridContainer = document.querySelector('[role="grid"]');
      if (!gridContainer) return result;
      
      // Get all buttons and gridcells inside the calendar
      const nodes = Array.from(gridContainer.querySelectorAll('button[role="button"], [role="gridcell"] button'));

      for (const node of nodes) {
        const text = (node.innerText || node.getAttribute('aria-label') || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        // Calendar cells should have: "Day Name, Month Day, Year, Price in Currency"
        if (!/[A-Z][a-z]+,\s*[A-Z][a-z]+\s+\d{1,2}/i.test(text)) continue;
        // Must have a price value
        if (!/\d+/i.test(text)) continue;
        // Must mention Brazilian reals or similar
        if (!/(Brazilian reals|reais|BRL|R\$|reais)/i.test(text)) continue;
        if (!seen.has(text)) {
          seen.add(text);
          result.push(text);
        }
      }

      return result;
    });

    if (candidateTexts && candidateTexts.length) {
      console.log(`Found ${candidateTexts.length} candidate texts. Samples:`, candidateTexts.slice(0, 3));
      const parsedEntries = [];

      for (const text of candidateTexts) {
        const parsed = parseCalendarDatePriceText(text);
        if (!parsed) {
          console.log(`Failed to parse: ${text.slice(0, 80)}`);
          continue;
        }
        const entry = {
          origin,
          destination,
          date: parsed.date,
          price: parsed.price,
          currency: parsed.currency,
          retrieved_at: new Date().toISOString(),
          isCheapest: parsed.isCheapest
        };
        parsedEntries.push(entry);
        try { await insertPrice(entry); console.log('Saved CAL', entry.date, entry.price); }
        catch(err) { console.error('DB insert cal', err.message); }
      }

      console.log('Calendar parsed entries:', parsedEntries.length);

      if (parsedEntries.length && target) {
        const matches = buildTripMatches(parsedEntries, tripDurationDays, target);
        console.log('Trip matches within 10-day window and target:', JSON.stringify(matches, null, 2));

        if (matches.length && TELEGRAM_TOKEN && TELEGRAM_CHAT) {
          const summary = matches.map(m => `${m.departureDate} -> ${m.returnDate}: total ${m.total}`).join('\n');
          await sendMessage(TELEGRAM_CHAT, `Trip targets found for ${origin}->${destination}:\n${summary}`);
        }
      }
    } else {
      console.log('No calendar entries found in the visible Google Flights calendar text.');
    }
  } catch(err){ console.warn('Calendar parsing error', err.message); }

  // wait and let network requests happen
  console.log(`Capturing network activity for ${CAPTURE_MS}ms (headless=${HEADLESS})`);
  await sleep(CAPTURE_MS);

  console.log('Finished capture, closing browser.');
  await browser.close();

  // final check: report any prices below target
  if (target){
    const matches = await findBelowTarget(origin, destination, target);
    if (matches && matches.length){
      const summary = matches.map(m => `${m.date}: ${m.price} ${m.currency||''}`).join('\n');
      const text = `Matches for ${origin}->${destination} <= ${target}:\n${summary}`;
      console.log(text);
      if (TELEGRAM_TOKEN && TELEGRAM_CHAT) await sendMessage(TELEGRAM_CHAT, text);
    } else {
      console.log('No matches <= target found.');
    }
  }

  process.exit(0);
})();
