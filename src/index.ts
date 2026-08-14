#!/usr/bin/env node
/**
 * Entry point: sweeps Google Flights for a round-trip within a price target.
 *
 * Example:
 *   node dist/index.js --origin GRU --destination MCO --start 2026-09-01 \
 *                      --months 3 --period 10 --target 3800
 *
 * Exit codes are part of the contract with the scheduler:
 *   0 a trip within the target was found
 *   1 nothing within the target (not an error)
 *   2 invalid configuration
 *   3 the run itself failed
 */

import 'dotenv/config';

import { loadConfig } from './config';
import * as db from './db';
import * as notifier from './notifier';
import * as alertPolicy from './alertPolicy';
import { GoogleFlightsClient, BlockedError } from './googleFlights';
import { findTrips } from './tripFinder';
import { buildSearchUrl } from './tfs';
import type { ProgressEvent, SearchConfig, TripCandidate, TripSummary } from './types';

function log(...args: unknown[]): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);
}

function describeTrip(trip: TripCandidate): string {
  const price = notifier.formatMoney(trip.total, trip.currency);
  const drift =
    trip.calendarTotal !== undefined && trip.drift !== 0
      ? ` (calendário indicava ${notifier.formatMoney(trip.calendarTotal, trip.currency)})`
      : '';
  return `${trip.departDate} -> ${trip.returnDate} | ${trip.tripDays} dias | ${price}${drift}`;
}

export async function run(config: SearchConfig): Promise<number> {
  db.init();

  if (!config.dryRun) {
    notifier.init(config.telegram);
    if (!notifier.isEnabled()) {
      log('Telegram não configurado (TELEGRAM_TOKEN / TELEGRAM_CHAT_ID). Só imprimo no console.');
    }
  }

  const key = alertPolicy.watchKey(config);

  const client = new GoogleFlightsClient({
    origin: config.origin,
    destination: config.destination,
    headless: config.headless,
    currency: config.currency,
    adults: config.adults,
    seatClass: config.seatClass,
    durationDays: config.durationDays,
    onScroll: ({ scrolls, count, maxDate }) =>
      log(`  rolagem ${scrolls}: ${count} datas com preço, até ${maxDate}`)
  });

  await client.launch();

  try {
    log(
      `Buscando ${config.origin} -> ${config.destination} | saída a partir de ${config.startDate} ` +
        `+${config.months} meses | ${config.durationDays}±${config.toleranceDays} dias | ` +
        `alvo ${notifier.formatMoney(config.target, config.currency)} total`
    );

    const onProgress = async (event: ProgressEvent): Promise<void> => {
      switch (event.stage) {
        case 'departure-calendar':
          log(
            `Calendário de ida lido: ${event.count} datas com preço, ` +
              `de ${event.cells[0]?.date ?? '-'} até ${event.coverage.pricedUntil ?? '-'}.`
          );
          if (!event.coverage.complete) {
            log(
              `  AVISO: o Google só precificou até ${event.coverage.pricedUntil ?? '-'}, ` +
                `abaixo do fim do período pedido (${event.coverage.requestedUntil}). ` +
                'A varredura foi truncada.'
            );
          }
          db.saveCalendarSnapshot({
            origin: config.origin,
            destination: config.destination,
            leg: 'departure',
            anchorDate: event.anchorDate,
            cells: event.cells
          });
          break;

        case 'candidates':
          log(`Datas de ida candidatas (${event.candidates.length}): ${event.candidates.join(', ')}`);
          break;

        case 'return-calendar':
          log(`  ida ${event.anchorDate}: ${event.count} datas de volta com preço.`);
          db.saveCalendarSnapshot({
            origin: config.origin,
            destination: config.destination,
            leg: 'return',
            anchorDate: event.anchorDate,
            cells: event.cells
          });
          break;

        case 'confirm': {
          const { trip, actual } = event;
          if (!actual) {
            log(`  ! ${trip.departDate} -> ${trip.returnDate}: não confirmou na página de resultados.`);
            break;
          }
          log(
            `  ✓ ${trip.departDate} -> ${trip.returnDate}: ` +
              `calendário ${notifier.formatMoney(trip.total, trip.currency)} / ` +
              `confirmado ${notifier.formatMoney(actual.price, actual.currency)}`
          );
          db.upsertTrip({
            origin: config.origin,
            destination: config.destination,
            departDate: trip.departDate,
            returnDate: trip.returnDate,
            tripDays: trip.tripDays,
            total: actual.price,
            currency: actual.currency ?? trip.currency,
            source: 'results-page'
          });
          break;
        }
      }
    };

    const result = await findTrips(client, config, onProgress);

    // Takes the narrow shape so it can be handed to the message formatters unchanged.
    const searchUrlFor = (trip: TripSummary): string =>
      buildSearchUrl({
        origin: config.origin,
        destination: config.destination,
        departDate: trip.departDate,
        returnDate: trip.returnDate,
        adults: config.adults,
        seatClass: config.seatClass,
        currency: config.currency
      });

    console.log('');
    if (result.matches.length) {
      log(
        `ENCONTRADO: ${result.matches.length} viagem(ns) com total <= ` +
          `${notifier.formatMoney(config.target, config.currency)}`
      );
      result.matches.forEach((trip) => console.log(`  ${describeTrip(trip)}`));
      console.log(`\n  Link da melhor opção: ${searchUrlFor(result.matches[0]!)}`);

      // At an hourly cadence, alerting on every match means 24 identical messages a day.
      const previous = db.getNotificationState(key);
      const decision = alertPolicy.decideTripAlert({
        matches: result.matches,
        previous,
        now: new Date().toISOString()
      });

      if (!config.dryRun && notifier.isEnabled() && decision.shouldNotify) {
        const sent = await notifier.trySend(
          notifier.formatTripAlert({
            origin: config.origin,
            destination: config.destination,
            target: config.target,
            matches: result.matches,
            reason: decision.reason,
            searchUrlFor
          })
        );
        if (sent.ok && decision.best) {
          db.recordTripNotification(key, decision.best);
          log(`Notificação enviada (${decision.reason}).`);
        }
      } else if (!decision.shouldNotify) {
        const seen = previous ? notifier.formatMoney(previous.lastNotifiedTotal ?? 0, config.currency) : '-';
        log(`Notificação suprimida (${decision.reason}); último aviso foi ${seen}.`);
      }
    } else {
      log(`Nada dentro do alvo. Explorei ${result.departuresExplored} data(s) de ida.`);
      if (result.nearMisses.length) {
        console.log('  Melhores opções encontradas:');
        result.nearMisses.slice(0, 5).forEach((trip) => {
          const note = trip.note ? ` [${trip.note}]` : '';
          console.log(`  ${describeTrip(trip)}${note}`);
        });

        // "Still nothing" every hour is noise, so this is opt-in via --notify-misses.
        if (!config.dryRun && notifier.isEnabled() && config.notifyNearMisses) {
          await notifier.trySend(
            notifier.formatNearMissReport({
              origin: config.origin,
              destination: config.destination,
              target: config.target,
              nearMisses: result.nearMisses
            })
          );
        }
      }
    }

    // The run completed, so any previously reported outage is over.
    const beforeClear = db.getNotificationState(key);
    if (!config.dryRun && notifier.isEnabled()) {
      const recovery = alertPolicy.decideRecoveryAlert({ previous: beforeClear });
      if (recovery.shouldNotify) {
        await notifier.trySend(
          notifier.formatRecovery({ origin: config.origin, destination: config.destination })
        );
        log('Aviso de recuperação enviado.');
      }
    }
    db.clearFailureState(key);

    const stored = db.findTripsBelowTarget(config.origin, config.destination, config.target);
    if (stored.length) {
      console.log(`\n  Histórico no banco dentro do alvo (${stored.length}):`);
      stored.slice(0, 10).forEach((trip) => {
        console.log(
          `    ${trip.departDate} -> ${trip.returnDate}: ` +
            `${notifier.formatMoney(trip.total, trip.currency)} (lido em ${trip.retrievedAt.slice(0, 10)})`
        );
      });
    }

    return result.matches.length > 0 ? 0 : 1;
  } finally {
    await client.close();
    db.close();
  }
}

async function main(): Promise<void> {
  let config: SearchConfig;
  try {
    const loaded = loadConfig();
    if (loaded.help) {
      console.log(loaded.usage);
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
    if (failure instanceof BlockedError) {
      console.error('O Google respondeu com verificação anti-bot. Tente mais tarde ou use --headful.');
    }
    if (process.env['DEBUG']) console.error(failure.stack);

    // A silent crash is worse than a noisy one: the whole point is being told about prices.
    // But an outage that lasts a day must not produce one message per run either, so the
    // first failure is announced and the rest stay quiet until the cooldown expires.
    if (!config.dryRun) {
      notifier.init(config.telegram);
      if (notifier.isEnabled()) {
        const key = alertPolicy.watchKey(config);
        try {
          // run() closed the database on its way out; reopen just to read and update state.
          db.init();
          const previous = db.getNotificationState(key);
          const decision = alertPolicy.decideFailureAlert({ previous, now: new Date().toISOString() });

          if (decision.shouldNotify) {
            const sent = await notifier.trySend(
              notifier.formatFailure({
                origin: config.origin,
                destination: config.destination,
                error: failure
              })
            );
            if (sent.ok) db.recordFailureNotification(key);
          } else {
            console.error(`Aviso de falha suprimido (${decision.reason}).`);
            db.recordFailureNotification(key, previous?.lastFailureNotifiedAt ?? undefined);
          }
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
