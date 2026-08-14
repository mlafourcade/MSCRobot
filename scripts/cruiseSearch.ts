#!/usr/bin/env tsx
/**
 * Ad-hoc runner for the MSC cruise search engine, ahead of it getting a real CLI/config
 * layer like index.ts has for flights. Only "Mediterrâneo" has a verified `area` code so
 * far - other destinations need their code confirmed live (open the destination dropdown,
 * pick it, read the resulting `area` query param) before being added here.
 *
 * Usage:
 *   npx tsx scripts/cruiseSearch.ts --min-nights 7 --target 4500 --ports Marselha
 */

import { parseArgs } from '../src/config';
import { findCheapestCruise } from '../src/cruiseFinder';
import { MscCruisesClient } from '../src/mscCruises';

const AREA_BY_DESTINO: Record<string, string> = {
  mediterraneo: 'MED,MEW',
  'mediterrâneo': 'MED,MEW'
};

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));

  const destino = (flags['destino'] ?? 'mediterraneo').toLowerCase();
  const area = flags['area'] ?? AREA_BY_DESTINO[destino];
  if (!area) {
    console.error(`Destino desconhecido "${destino}". Passe --area diretamente (ex: --area MED,MEW).`);
    process.exitCode = 2;
    return;
  }

  const minNights = Number(flags['min-nights'] ?? 7);
  const target = flags['target'] !== undefined ? Number(flags['target']) : undefined;
  const requiredPorts = flags['ports']
    ? flags['ports'].split(',').map((p) => p.trim()).filter(Boolean)
    : undefined;

  console.log(
    `Buscando cruzeiro | destino=${destino} (area=${area}) | mínimo ${minNights} noites` +
      (target !== undefined ? ` | alvo <= R$${target}` : '') +
      (requiredPorts?.length ? ` | precisa passar por: ${requiredPorts.join(', ')}` : '')
  );

  const client = new MscCruisesClient({ headless: flags['headful'] !== 'true' });
  await client.launch();

  try {
    const result = await findCheapestCruise(
      client,
      { area, minNights, target, requiredPorts },
      async (event) => {
        if (event.stage === 'page-scanned') {
          console.log(`  página ${event.page}: ${event.cardsOnPage} cards lidos`);
        } else if (event.stage === 'candidate-skipped') {
          console.log(
            `    descartado (${event.reason}): ${event.card.nights} noites, ${event.card.embarkPort}, ` +
              `R$${event.card.fromPrice}`
          );
        }
      }
    );

    if (result.match) {
      const m = result.match;
      console.log('');
      console.log(`ENCONTRADO: R$ ${m.fromPrice} por pessoa (taxas inclusas)`);
      console.log(`  ${m.nights} noites | ${m.ship} | ${m.roundTrip ? 'ida e volta' : 'ida e volta em portos diferentes'}`);
      console.log(`  Embarque: ${m.embarkPort}${m.roundTrip ? '' : ` -> Desembarque: ${m.disembarkPort}`}`);
      console.log(`  Visitando: ${m.visitedPorts.join(' | ')}`);
      console.log(`  Data de embarque: ${m.departDate}`);
      console.log(`  Data de desembarque: ${m.returnDate}`);
      console.log(`  (cards escaneados: ${result.cardsScanned}, páginas: ${result.pagesScanned})`);
      process.exitCode = 0;
    } else {
      console.log('');
      console.log(`NADA ENCONTRADO (motivo: ${result.reason})`);
      console.log(`  cards escaneados: ${result.cardsScanned}, páginas: ${result.pagesScanned}`);
      process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}

void main();
