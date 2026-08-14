const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  
  const searchUrl = 'https://www.google.com/travel/flights/search?tfs=CBwQAhopEgoyMDI2LTA5LTAxag0IAhIJL20vMDE3NTc1cgwIAhIIL20vMHBseTAaKRIKMjAyNy0wMi0yMmoMCAISCC9tLzBwbHkwcg0IAhIJL20vMDE3NTc1QAFIAXABggELCP___________wGYAQE&tfu=EgYIABAAGAA';
  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(12000);
  
  // Get some calendar cell HTML
  const sampleCells = await page.evaluate(() => {
    const allGridcells = document.querySelectorAll('[role="gridcell"]');
    
    const samples = [];
    for (let i = 0; i < Math.min(20, allGridcells.length); i++) {
      const cell = allGridcells[i];
      samples.push({
        ariaLabel: cell.getAttribute('aria-label'),
        textContent: (cell.textContent || '').trim().slice(0, 100),
        outerHTML: cell.outerHTML.slice(0, 300),
        childrenCount: cell.children.length
      });
    }
    
    return {
      gridcellsCount: allGridcells.length,
      samples: samples
    };
  });
  
  console.log(JSON.stringify(sampleCells, null, 2));
  await browser.close();
})();



