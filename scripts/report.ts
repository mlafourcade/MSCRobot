#!/usr/bin/env node
/**
 * Prints what is stored in the database.
 *
 * Usage:
 *   npm run report                 cheapest stored round trips
 *   npm run report -- GRU MCO 3800 round trips at or below a target
 */

import * as db from '../src/db';
import { formatMoney } from '../src/notifier';
import type { StoredTrip } from '../src/types';

const [origin, destination, target] = process.argv.slice(2);

function printRow(row: StoredTrip, withRoute: boolean): void {
  const route = withRoute ? `${row.origin}->${row.destination} | ` : '';
  console.log(
    `  ${route}${row.departDate} -> ${row.returnDate} | ${row.tripDays ?? '?'} dias | ` +
      `${formatMoney(row.total, row.currency)} | ${row.source ?? '-'} | lido em ${row.retrievedAt.slice(0, 16)}`
  );
}

function main(): void {
  db.init();

  try {
    if (origin && destination && target) {
      const rows = db.findTripsBelowTarget(origin.toUpperCase(), destination.toUpperCase(), Number(target));
      console.log(
        `\n${origin.toUpperCase()} -> ${destination.toUpperCase()} com total <= ` +
          `${formatMoney(target, 'BRL')}: ${rows.length} resultado(s)\n`
      );
      rows.forEach((row) => printRow(row, false));
      return;
    }

    const rows = db.listCheapestTrips(25);
    if (!rows.length) {
      console.log('\nNenhuma viagem armazenada. Rode: npm start -- -o GRU -d MCO -t 3800\n');
      return;
    }

    console.log('\n25 viagens mais baratas armazenadas (total ida e volta):\n');
    rows.forEach((row) => printRow(row, true));
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
