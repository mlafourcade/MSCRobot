/**
 * Test entry point.
 *
 * Node 20's test runner only discovers `.js` files and does not accept glob patterns,
 * so pointing it at `test/` would silently skip every TypeScript suite. Importing them
 * here registers all their `test()` calls in one process, which keeps discovery
 * automatic: a new `*.test.ts` file is picked up with no configuration change.
 *
 * Run with: node --import tsx --test test/run.ts
 */

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const suites = readdirSync(__dirname)
  .filter((file) => file.endsWith('.test.ts'))
  .sort();

if (!suites.length) throw new Error('no *.test.ts files found in test/');

for (const suite of suites) {
  require(join(__dirname, suite));
}
