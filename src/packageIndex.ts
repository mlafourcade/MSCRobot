#!/usr/bin/env node
/**
 * Entry point: crosses cruise itineraries with round-trip flights and notifies on Telegram.
 *
 * Mirrors index.ts's contract so the scheduler can treat both the same way:
 *   0  a package within budget was found (already notified, if warranted)
 *   1  nothing within budget - not an error
 *   2  invalid configuration
 *   3  the run itself failed
 *
 * Example:
 *   node dist/packageIndex.js --origin POA --destino mediterraneo --min-nights 7 \
 *     --cruise-target 4500 --flight-target 4500 --flight-max-span 12
 */

import 'dotenv/config';
import dayjs from 'dayjs';
import * as db from './db';
import * as notifier from './notifier';
import { findCheapestPackage, DEFAULTS as PACKAGE_FINDER_DEFAULTS, type FlightLookup } from './packageFinder';
import { DEFAULTS as CRUISE_FINDER_DEFAULTS } from './cruiseFinder';
import { MscCruisesClient } from './mscCruises';
import { buildCruiseSearchUrl } from './mscCruises';
import { GoogleFlightsClient } from './googleFlights';
import { findAnchoredFlight, DEFAULTS as ANCHORED_FLIGHT_DEFAULTS } from './anchoredFlightFinder';
import { buildSearchUrl } from './tfs';
import { parseArgs } from './config';
import type { AirportTier } from './portAirports';

const AREA_BY_DESTINO: Record<string, string> = {
  mediterraneo: 'MED,MEW',
  'mediterrâneo': 'MED,MEW'
};

export interface PackageRunConfig {
  origin: string;
  destinoLabel: string;
  area: string;
  minNights: number;
  cruiseTarget?: number;
  flightTarget: number;
  flightMaxSpanDays: number;
  radiusKm: number;
  maxTier: AirportTier;
  maxAttempts: number;
  /** How many in-target cruises to check flights for at once. Default 3 (see packageFinder.ts). */
  flightConcurrency: number;
  /** How many cards past the first over-cruiseTarget one to keep surveying. Default 20 (see packageFinder.ts). */
  graceCardsAfterTarget: number;
  /** Days the flight must land ahead of the cruise's own embarkation date. */
  preCruiseBufferDays: number;
  requiredPorts?: string[];
  startDate?: string;
  monthsAhead?: number;
  headless: boolean;
  dryRun: boolean;
}

function log(...args: unknown[]): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
}

/** Stable identity for a package watch, so different targets track separately. */
export function packageWatchKey(
  config: Pick<PackageRunConfig, 'origin' | 'area' | 'minNights' | 'cruiseTarget' | 'flightTarget'>
): string {
  return `pkg:${config.origin}-${config.area}-n${config.minNights}-ct${config.cruiseTarget ?? '-'}-ft${config.flightTarget}`;
}

export async function run(config: PackageRunConfig): Promise<number> {
  db.init();

  if (!config.dryRun) {
    notifier.init({ token: process.env['TELEGRAM_TOKEN'], chatId: process.env['TELEGRAM_CHAT_ID'] ?? process.env['TELEGRAM_CHAT'] });
    if (!notifier.isEnabled()) {
      log('Telegram não configurado (TELEGRAM_TOKEN / TELEGRAM_CHAT_ID). Só imprimo no console.');
    }
  }

  const key = packageWatchKey(config);
  const cruiseClient = new MscCruisesClient({ headless: config.headless });
  await cruiseClient.launch();

  const lookupFlight: FlightLookup = async (airport, dates) => {
    log(`  verificando voo ${config.origin} -> ${airport} | ancorado em ${dates.departDate} -> ${dates.returnDate}`);
    const flightClient = new GoogleFlightsClient({
      origin: config.origin,
      destination: airport,
      headless: config.headless,
      currency: 'BRL',
      adults: 1,
      seatClass: 'economy'
    });
    await flightClient.launch();
    try {
      const trip = await findAnchoredFlight(
        flightClient,
        {
          anchorDepart: dates.departDate,
          anchorReturn: dates.returnDate,
          maxSpanDays: config.flightMaxSpanDays,
          preCruiseBufferDays: config.preCruiseBufferDays
        },
        async (event) => {
          if (event.stage === 'beyond-horizon') {
            log(
              `    pulando: ${event.anchorDate} está além do horizonte de precificação do Google Flights ` +
                `(~${event.maxDaysAhead} dias a partir de hoje)`
            );
          }
        }
      );
      if (!trip) return null;
      log(`    melhor voo achado: ${trip.departDate} -> ${trip.returnDate} = ${notifier.formatMoney(trip.total, trip.currency)}`);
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
    log(
      `Buscando pacote | origem=${config.origin} destino=${config.destinoLabel} (area=${config.area}) | ` +
        `mínimo ${config.minNights} noites | alvo cruzeiro <= ${config.cruiseTarget ?? '-'} | ` +
        `alvo voo <= ${config.flightTarget} | tier <= ${config.maxTier} | raio ${config.radiusKm}km`
    );

    const result = await findCheapestPackage(
      cruiseClient,
      lookupFlight,
      {
        cruise: {
          area: config.area,
          minNights: config.minNights,
          target: config.cruiseTarget,
          requiredPorts: config.requiredPorts,
          startDate: config.startDate,
          monthsAhead: config.monthsAhead,
          graceCardsAfterTarget: config.graceCardsAfterTarget
        },
        flightTarget: config.flightTarget,
        maxCruiseAttempts: config.maxAttempts,
        airportRadiusKm: config.radiusKm,
        maxAirportTier: config.maxTier,
        flightConcurrency: config.flightConcurrency
      },
      (attempt) => {
        const price = attempt.flight ? notifier.formatMoney(attempt.flight.price, attempt.flight.currency) : '-';
        log(
          `  tentativa: cruzeiro ${notifier.formatMoney(attempt.cruise.fromPrice, 'BRL')} ` +
            `(${attempt.cruise.embarkPort} em ${attempt.cruise.departDate}) -> voo ${price} [${attempt.outcome}]` +
            `${attempt.error ? ` (${attempt.error})` : ''}`
        );
      }
    );

    const attemptSummaries: notifier.CruiseAttemptSummary[] = result.attempts.map((a) => ({
      cruisePrice: a.cruise.fromPrice,
      cruiseDepartDate: a.cruise.departDate,
      cruiseReturnDate: a.cruise.returnDate,
      embarkPort: a.cruise.embarkPort,
      flightPrice: a.flight?.price ?? null,
      flightCurrency: a.flight?.currency ?? null,
      airport: a.airport
    }));

    log(`  cruzeiros dentro do alvo encontrados: ${result.inTargetCruises.length}`);
    if (result.cheapestOverallCruise) {
      const c = result.cheapestOverallCruise;
      log(
        `  cruzeiro mais barato visto (mesmo fora do alvo): ${notifier.formatMoney(c.fromPrice, 'BRL')} ` +
          `(${c.departDate} -> ${c.returnDate}, ${c.embarkPort})`
      );
    }
    if (result.cheapestFlightFound) {
      const f = result.cheapestFlightFound;
      log(`  menor voo encontrado nesta busca: ${notifier.formatMoney(f.price, f.currency)} via ${f.airport}`);
    }

    // Remembers the cheapest total ever seen for this watch, match or not, so a "Sem
    // Alteração" day still has a real number to show instead of leaving the reader to
    // wonder what "the best price" means right now.
    const bestThisRun = result.match
      ? {
          cruise: result.match.cruise,
          airport: result.match.airport as string | null,
          flight: result.match.flight as { price: number; currency: string | null } | null,
          total: result.match.cruise.fromPrice + result.match.flight.price
        }
      : result.attempts
          .filter((a) => a.flight !== null)
          .map((a) => ({ cruise: a.cruise, airport: a.airport, flight: a.flight!, total: a.cruise.fromPrice + a.flight!.price }))
          .sort((a, b) => a.total - b.total)[0];

    if (bestThisRun) {
      db.recordBestAttemptIfCheaper({
        watchKey: key,
        origin: config.origin,
        area: config.area,
        ship: bestThisRun.cruise.ship,
        embarkPort: bestThisRun.cruise.embarkPort,
        nights: bestThisRun.cruise.nights,
        cruiseDepartDate: bestThisRun.cruise.departDate,
        cruiseReturnDate: bestThisRun.cruise.returnDate,
        cruisePrice: bestThisRun.cruise.fromPrice,
        airport: bestThisRun.airport,
        flightPrice: bestThisRun.flight?.price ?? null,
        currency: bestThisRun.flight?.currency ?? null,
        total: bestThisRun.total
      });
    }
    const bestEver = db.getBestAttempt(key);
    const thisRunSummary = bestThisRun
      ? {
          total: bestThisRun.total,
          cruisePrice: bestThisRun.cruise.fromPrice,
          flightPrice: bestThisRun.flight?.price ?? null,
          embarkPort: bestThisRun.cruise.embarkPort,
          cruiseDepartDate: bestThisRun.cruise.departDate,
          cruiseReturnDate: bestThisRun.cruise.returnDate,
          airport: bestThisRun.airport
        }
      : null;

    if (result.match) {
      const { cruise, flight, airport } = result.match;
      const total = cruise.fromPrice + flight.price;
      log(
        `ENCONTRADO: total ${notifier.formatMoney(total, flight.currency ?? 'BRL')} ` +
          `(cruzeiro ${notifier.formatMoney(cruise.fromPrice, flight.currency)} + voo ${notifier.formatMoney(flight.price, flight.currency)})`
      );

      db.upsertPackage({
        watchKey: key,
        origin: config.origin,
        area: config.area,
        ship: cruise.ship,
        embarkPort: cruise.embarkPort,
        nights: cruise.nights,
        cruiseDepartDate: cruise.departDate,
        cruiseReturnDate: cruise.returnDate,
        cruisePrice: cruise.fromPrice,
        airport,
        flightPrice: flight.price,
        currency: flight.currency,
        total
      });

      // Requested verbose mode: report every run's result, not just genuinely new ones.
      if (!config.dryRun && notifier.isEnabled()) {
        const flightLink = buildSearchUrl({
          origin: config.origin,
          destination: airport,
          departDate: flight.departDate,
          returnDate: flight.returnDate,
          adults: 1,
          seatClass: 'economy',
          currency: 'BRL'
        });
        // Not a deep link to this exact sailing (MSC exposes no such URL) - scoped tight
        // enough by nights + a 1-month window from the embark date that it should be the
        // only (or one of very few) itineraries shown.
        const cruiseLink = buildCruiseSearchUrl({
          area: config.area,
          minNights: cruise.nights,
          maxNights: cruise.nights,
          startDate: cruise.departDate,
          monthsAhead: 1
        });

        const sent = await notifier.trySend(
          notifier.formatPackageAlert({
            origin: config.origin,
            destinoLabel: config.destinoLabel,
            cruiseTarget: config.cruiseTarget ?? total,
            flightTarget: config.flightTarget,
            minNights: config.minNights,
            match: result.match,
            flightLink,
            cruiseLink,
            inTargetCount: result.inTargetCruises.length,
            attempts: attemptSummaries,
            cheapestOverallCruise: result.cheapestOverallCruise,
            cheapestFlightFound: result.cheapestFlightFound,
            thisRun: thisRunSummary,
            bestEver
          })
        );
        if (sent.ok) {
          db.recordTripNotification(key, { departDate: cruise.departDate, returnDate: cruise.returnDate, total });
          log('Notificação enviada (Novo Valor).');
        }
      }
    } else {
      log(`NADA ENCONTRADO (motivo: ${result.reason})`);
      result.attempts.forEach((a) => {
        const price = a.flight ? notifier.formatMoney(a.flight.price, a.flight.currency) : '-';
        log(`  - ${notifier.formatMoney(a.cruise.fromPrice, 'BRL')} ${a.cruise.embarkPort} -> ${a.airport ?? '-'} ${price}: ${a.outcome}`);
      });

      if (!config.dryRun && notifier.isEnabled()) {
        await notifier.trySend(
          notifier.formatPackageNoChange({
            origin: config.origin,
            destinoLabel: config.destinoLabel,
            cruiseTarget: config.cruiseTarget,
            flightTarget: config.flightTarget,
            minNights: config.minNights,
            inTargetCount: result.inTargetCruises.length,
            attempts: attemptSummaries,
            cheapestOverallCruise: result.cheapestOverallCruise,
            cheapestFlightFound: result.cheapestFlightFound,
            thisRun: thisRunSummary,
            bestEver
          })
        );
        log('Notificação enviada (Sem Alteração).');
      }
    }

    db.clearFailureState(key);

    const stored = db.findPackagesBelowTarget(key, config.cruiseTarget ?? Number.MAX_SAFE_INTEGER);
    if (stored.length) {
      console.log(`\n  Histórico no banco dentro do alvo (${stored.length}):`);
      stored.slice(0, 10).forEach((pkg) => {
        console.log(
          `    ${pkg.embarkPort} ${pkg.cruiseDepartDate}: ${notifier.formatMoney(pkg.total, pkg.currency)} ` +
            `(lido em ${pkg.retrievedAt.slice(0, 10)})`
        );
      });
    }

    return result.match ? 0 : 1;
  } finally {
    await cruiseClient.close();
    db.close();
  }
}

export function loadPackageRunConfig(argv: readonly string[] = process.argv.slice(2)): { help: true } | PackageRunConfig {
  const flags = parseArgs(argv);
  if (flags['help'] || flags['h']) return { help: true };

  const origin = flags['origin'];
  if (!origin) throw new Error('Faltou --origin (código IATA do aeroporto de partida, ex: POA).');

  const destino = (flags['destino'] ?? 'mediterraneo').toLowerCase();
  const area = flags['area'] ?? AREA_BY_DESTINO[destino];
  if (!area) throw new Error(`Destino desconhecido "${destino}". Passe --area diretamente (ex: --area MED,MEW).`);

  const startInput = flags['start'];
  if (startInput && !dayjs(startInput).isValid()) throw new Error(`--start inválido: "${startInput}"`);
  const startDate = startInput ? dayjs(startInput).format('YYYY-MM-DD') : undefined;

  const minNights = Number(flags['min-nights'] ?? 7);
  if (!Number.isInteger(minNights) || minNights < 1) throw new Error(`--min-nights inválido: "${flags['min-nights']}"`);

  const flightTarget = Number(flags['flight-target'] ?? 4500);
  if (!Number.isFinite(flightTarget) || flightTarget <= 0) throw new Error(`--flight-target inválido: "${flags['flight-target']}"`);

  const maxTier = Number(flags['max-tier'] ?? 1);
  if (![1, 2, 3].includes(maxTier)) throw new Error(`--max-tier deve ser 1, 2 ou 3, got "${flags['max-tier']}"`);

  return {
    origin,
    destinoLabel: destino,
    area,
    minNights,
    cruiseTarget: flags['cruise-target'] !== undefined ? Number(flags['cruise-target']) : undefined,
    flightTarget,
    flightMaxSpanDays: Number(flags['flight-max-span'] ?? minNights),
    radiusKm: flags['radius-km'] !== undefined ? Number(flags['radius-km']) : 500,
    maxTier: maxTier as AirportTier,
    maxAttempts: Number(flags['max-attempts'] ?? 15),
    flightConcurrency: Number(flags['flight-concurrency'] ?? PACKAGE_FINDER_DEFAULTS.flightConcurrency),
    graceCardsAfterTarget: Number(flags['grace-cards'] ?? CRUISE_FINDER_DEFAULTS.graceCardsAfterTarget),
    preCruiseBufferDays: Number(flags['pre-cruise-buffer'] ?? ANCHORED_FLIGHT_DEFAULTS.preCruiseBufferDays),
    requiredPorts: flags['ports'] ? flags['ports'].split(',').map((p) => p.trim()).filter(Boolean) : undefined,
    startDate,
    monthsAhead: flags['months-ahead'] !== undefined ? Number(flags['months-ahead']) : undefined,
    headless: flags['headful'] !== 'true',
    dryRun: flags['dry-run'] === 'true'
  };
}

async function main(): Promise<void> {
  let config: PackageRunConfig;
  try {
    const loaded = loadPackageRunConfig();
    if ('help' in loaded) {
      console.log(
        [
          'Usage: node dist/packageIndex.js --origin POA --destino mediterraneo \\',
          '                                  --min-nights 7 --cruise-target 4500 --flight-target 4500',
          '',
          'Optional: --start --flight-max-span --pre-cruise-buffer --radius-km --max-tier --max-attempts --flight-concurrency --grace-cards --ports --months-ahead --headful --dry-run'
        ].join('\n')
      );
      return;
    }
    config = loaded;
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 2;
    return;
  }

  try {
    process.exitCode = await run(config);
  } catch (error) {
    const failure = error as Error;
    console.error(`\nFalha na execução: ${failure.name}: ${failure.message}`);
    if (process.env['DEBUG']) console.error(failure.stack);

    if (!config.dryRun) {
      notifier.init({ token: process.env['TELEGRAM_TOKEN'], chatId: process.env['TELEGRAM_CHAT_ID'] ?? process.env['TELEGRAM_CHAT'] });
      if (notifier.isEnabled()) {
        const key = packageWatchKey(config);
        try {
          db.init();
          // Requested verbose mode: report every failure, no cooldown.
          await notifier.trySend(
            notifier.formatPackageConnectionError({
              origin: config.origin,
              destinoLabel: config.destinoLabel,
              cruiseTarget: config.cruiseTarget,
              flightTarget: config.flightTarget,
              minNights: config.minNights,
              error: failure,
              bestEver: db.getBestAttempt(key)
            })
          );
          db.recordFailureNotification(key);
        } catch (stateError) {
          console.error(`Não consegui registrar o estado de falha: ${(stateError as Error).message}`);
        } finally {
          db.close();
        }
      }
    }
    process.exitCode = 3;
  }
}

if (require.main === module) void main();
