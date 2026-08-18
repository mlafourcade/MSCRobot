#!/usr/bin/env tsx
/**
 * Ties the cruise engine to Google Flights: finds the cheapest cruise (within budget,
 * meeting the nights/port constraints) whose exact embark/disembark dates also have a
 * round-trip flight to the embarkation airport within budget - trying successively
 * pricier cruise candidates whenever a flight can't be found within budget for the one
 * before it.
 *
 * Ad-hoc runner, same status as scripts/cruiseSearch.ts: no CLI/config layer yet.
 *
 * Tries every known airport within `--radius-km` of the embarkation port (nearest first),
 * not just the closest one - see src/portAirports.ts.
 *
 * Usage:
 *   npx tsx scripts/findPackage.ts --origin POA --start 2027-01-01 --min-nights 7 \
 *     --cruise-target 4500 --flight-target 4500 --flight-max-span 12 --radius-km 200 \
 *     --ports Marselha
 */

import 'dotenv/config';
import dayjs from 'dayjs';
import { parseArgs } from '../src/config';
import { findCheapestPackage, type FlightLookup } from '../src/packageFinder';
import { MscCruisesClient } from '../src/mscCruises';
import { GoogleFlightsClient } from '../src/googleFlights';
import { findAnchoredFlight } from '../src/anchoredFlightFinder';
import { airportsNearPort } from '../src/portAirports';
import * as notifier from '../src/notifier';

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

  const origin = flags['origin'];
  if (!origin) {
    console.error('Faltou --origin (código IATA do aeroporto de partida, ex: POA).');
    process.exitCode = 2;
    return;
  }

  const minNights = Number(flags['min-nights'] ?? 7);
  const cruiseTarget = flags['cruise-target'] !== undefined ? Number(flags['cruise-target']) : undefined;
  const flightTarget = Number(flags['flight-target'] ?? 4500);
  const flightMaxSpanDays = Number(flags['flight-max-span'] ?? minNights);
  const requiredPorts = flags['ports']
    ? flags['ports'].split(',').map((p) => p.trim()).filter(Boolean)
    : undefined;
  const maxCruiseAttempts = flags['max-attempts'] !== undefined ? Number(flags['max-attempts']) : undefined;
  const airportRadiusKm = flags['radius-km'] !== undefined ? Number(flags['radius-km']) : undefined;
  const maxAirportTier =
    flags['max-tier'] !== undefined ? (Number(flags['max-tier']) as 1 | 2 | 3) : undefined;
  const headless = flags['headful'] !== 'true';

  const startInput = flags['start'];
  const startDate = startInput ? dayjs(startInput).format('YYYY-MM-DD') : undefined;
  if (startInput && !dayjs(startInput).isValid()) {
    console.error(`--start inválido: "${startInput}"`);
    process.exitCode = 2;
    return;
  }
  const monthsAhead = flags['months-ahead'] !== undefined ? Number(flags['months-ahead']) : undefined;

  console.log(
    `Cruzando cruzeiro + voo | origem=${origin} | destino=${destino} (area=${area}) | ` +
      `a partir de ${startDate ?? 'hoje'} | mínimo ${minNights} noites | ` +
      `alvo cruzeiro <= ${cruiseTarget ?? '-'} | alvo voo <= ${flightTarget} | ` +
      `janela de voo até ${flightMaxSpanDays} dias | raio de aeroportos ${airportRadiusKm ?? 200}km ` +
      `| tier máximo ${maxAirportTier ?? 3}` +
      (requiredPorts?.length ? ` | precisa passar por: ${requiredPorts.join(', ')}` : '')
  );

  const cruiseClient = new MscCruisesClient({ headless });
  await cruiseClient.launch();

  const lookupFlight: FlightLookup = async (airport, dates) => {
    console.log(
      `  verificando voo ${origin} -> ${airport} | ancorado em ${dates.departDate} -> ${dates.returnDate} ` +
        `(janela até ${flightMaxSpanDays} dias)...`
    );
    const flightClient = new GoogleFlightsClient({
      origin,
      destination: airport,
      headless,
      currency: 'BRL',
      adults: 1,
      seatClass: 'economy'
    });
    await flightClient.launch();
    try {
      const trip = await findAnchoredFlight(flightClient, {
        anchorDepart: dates.departDate,
        anchorReturn: dates.returnDate,
        maxSpanDays: flightMaxSpanDays
      });
      if (!trip) return null;
      console.log(`    melhor voo achado: ${trip.departDate} -> ${trip.returnDate} = R$${trip.total}`);
      return {
        price: trip.total,
        currency: trip.currency,
        isCheapest: trip.isCheapest,
        departDate: trip.departDate,
        returnDate: trip.returnDate
      };
    } finally {
      await flightClient.close();
    }
  };

  try {
    const result = await findCheapestPackage(
      cruiseClient,
      lookupFlight,
      {
        cruise: { area, minNights, target: cruiseTarget, requiredPorts, startDate, monthsAhead },
        flightTarget,
        maxCruiseAttempts,
        airportRadiusKm,
        maxAirportTier
      },
      (attempt) => {
        const price = attempt.flight ? notifier.formatMoney(attempt.flight.price, attempt.flight.currency) : '-';
        console.log(
          `  tentativa: cruzeiro R$${attempt.cruise.fromPrice} (${attempt.cruise.embarkPort}) -> ` +
            `voo ${price} [${attempt.outcome}]`
        );
      }
    );

    if (result.match) {
      const { cruise, flight, airport } = result.match;
      const total = cruise.fromPrice + flight.price;
      console.log('');
      console.log('PACOTE ENCONTRADO:');
      const distanceKm = airportsNearPort(cruise.embarkPort, Infinity).find((a) => a.code === airport)?.distanceKm;
      console.log(`  Cruzeiro: R$ ${cruise.fromPrice} | ${cruise.nights} noites | ${cruise.ship}`);
      console.log(
        `    Embarque: ${cruise.embarkPort} em ${cruise.departDate} | voo via ${airport}` +
          (distanceKm !== undefined ? ` (${distanceKm}km do porto)` : '')
      );
      console.log(`    Desembarque: ${cruise.disembarkPort} em ${cruise.returnDate}`);
      console.log(`    Visitando: ${cruise.visitedPorts.join(' | ')}`);
      console.log(`  Voo ${origin} <-> ${airport}: ${notifier.formatMoney(flight.price, flight.currency)}`);
      console.log(`  TOTAL: ${notifier.formatMoney(total, flight.currency ?? 'BRL')}`);
      process.exitCode = 0;
    } else {
      console.log('');
      console.log(`NADA ENCONTRADO (motivo: ${result.reason})`);
      result.attempts.forEach((a) => {
        const price = a.flight ? notifier.formatMoney(a.flight.price, a.flight.currency) : '-';
        console.log(
          `  - R$${a.cruise.fromPrice} ${a.cruise.embarkPort} -> ${a.airport ?? '-'} ${price}: ${a.outcome}`
        );
      });
      process.exitCode = 1;
    }
  } finally {
    await cruiseClient.close();
  }
}

void main();
