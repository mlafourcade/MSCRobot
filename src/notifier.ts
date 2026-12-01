/**
 * Telegram notifications, over the Bot HTTP API directly.
 *
 * `sendMessage` is a single POST, so there is no reason to carry a client library and
 * its dependency tree. Using fetch also lets us handle the two things that actually
 * matter in an unattended watcher: Telegram's 429 back-off (`retry_after`) and the
 * 4096-character message cap.
 *
 * Messages are sent as plain text on purpose: prices, dates and city names routinely
 * contain `_`, `*`, `[` and `.`, which make the API reject Markdown payloads with
 * HTTP 400. Formatting is not worth losing an alert over.
 */

import type { CruiseCandidate, FlightQuote, Money, TelegramConfig, TripSummary } from './types';

const API_ROOT = 'https://api.telegram.org';
const MAX_MESSAGE_CHARS = 4096;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_ATTEMPTS = 3;

export class TelegramError extends Error {
  readonly status: number | null;
  readonly retryAfter: number | null;
  readonly retriable: boolean;

  constructor(
    message: string,
    { status = null, retryAfter = null, retriable = false }: {
      status?: number | null;
      retryAfter?: number | null;
      retriable?: boolean;
    } = {}
  ) {
    super(message);
    this.name = 'TelegramError';
    this.status = status;
    this.retryAfter = retryAfter;
    this.retriable = retriable;
  }
}

interface ApiResponse<T> {
  ok?: boolean;
  result?: T;
  description?: string;
  parameters?: { retry_after?: number };
}

let config: { token: string | null; chatId: string | null } = { token: null, chatId: null };

export function init({ token, chatId }: Partial<TelegramConfig> = {}): boolean {
  config = { token: token ?? null, chatId: chatId ?? null };
  return isEnabled();
}

export function isEnabled(): boolean {
  return Boolean(config.token && config.chatId);
}

function assertEnabled(): void {
  if (!isEnabled()) {
    throw new TelegramError('Telegram is not configured (TELEGRAM_TOKEN / TELEGRAM_CHAT_ID)');
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Calls one Bot API method, retrying only what is worth retrying.
 *
 * 401/403/400 are configuration problems (bad token, bot never started by the user,
 * malformed payload) and will fail identically forever, so they throw immediately.
 */
async function callApi<T>(method: string, payload: Record<string, unknown>): Promise<T> {
  assertEnabled();
  let lastError: TelegramError | undefined;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(`${API_ROOT}/bot${config.token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
    } catch (error) {
      // Network failure or timeout: worth another try.
      lastError = new TelegramError(
        `Network error calling ${method}: ${(error as Error).message}`,
        { retriable: true }
      );
      if (attempt < MAX_ATTEMPTS) await sleep(1000 * attempt);
      continue;
    }

    const body = (await response.json().catch(() => ({}))) as ApiResponse<T>;
    if (response.ok && body.ok && body.result !== undefined) return body.result;

    const description = body.description ?? `HTTP ${response.status}`;
    const retryAfter = body.parameters?.retry_after ?? null;

    if (response.status === 429) {
      lastError = new TelegramError(`Rate limited by Telegram: ${description}`, {
        status: 429,
        retryAfter,
        retriable: true
      });
      if (attempt < MAX_ATTEMPTS) {
        await sleep((retryAfter ? retryAfter + 1 : 5) * 1000);
        continue;
      }
    } else if (response.status >= 500) {
      lastError = new TelegramError(`Telegram server error: ${description}`, {
        status: response.status,
        retriable: true
      });
      if (attempt < MAX_ATTEMPTS) {
        await sleep(1000 * attempt);
        continue;
      }
    } else {
      throw new TelegramError(`${method} failed: ${description}`, {
        status: response.status,
        retriable: false
      });
    }
  }

  throw lastError ?? new TelegramError(`${method} failed`);
}

/**
 * Splits a message so each part stays under Telegram's cap, breaking on line boundaries
 * so a table or list is never cut mid-row.
 */
export function splitMessage(text: unknown, limit: number = MAX_MESSAGE_CHARS): string[] {
  const source = String(text ?? '');
  if (source.length <= limit) return source ? [source] : [];

  const chunks: string[] = [];
  let current = '';

  for (const line of source.split('\n')) {
    // A single line longer than the cap has to be hard-split.
    if (line.length > limit) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < line.length; i += limit) chunks.push(line.slice(i, i + limit));
      continue;
    }

    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > limit) {
      chunks.push(current);
      current = line;
    } else {
      current = candidate;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

export interface SendResult {
  messageIds: number[];
  parts: number;
}

/**
 * Sends a message, splitting it if needed.
 * @throws {TelegramError} when the message could not be delivered
 */
export async function send(
  text: string,
  { chatId = config.chatId, silent = false }: { chatId?: string | null; silent?: boolean } = {}
): Promise<SendResult> {
  const parts = splitMessage(text);
  if (!parts.length) throw new TelegramError('Refusing to send an empty message');

  const messageIds: number[] = [];
  for (const part of parts) {
    const result = await callApi<{ message_id: number }>('sendMessage', {
      chat_id: chatId,
      text: part,
      disable_web_page_preview: true,
      disable_notification: silent
    });
    messageIds.push(result.message_id);
  }

  return { messageIds, parts: parts.length };
}

/**
 * Non-throwing variant for call sites that must not abort the run because a notification
 * failed. The price data is already persisted; losing the message is not fatal.
 */
export async function trySend(
  text: string,
  options?: { chatId?: string | null; silent?: boolean }
): Promise<{ ok: boolean; error?: Error }> {
  try {
    await send(text, options);
    return { ok: true };
  } catch (error) {
    console.error(`[notifier] ${(error as Error).message}`);
    return { ok: false, error: error as Error };
  }
}

/** Verifies the token and returns the bot identity. Useful for a clear startup failure. */
export async function validate(): Promise<{ id: number; username: string; name: string }> {
  const me = await callApi<{ id: number; username: string; first_name: string }>('getMe', {});
  return { id: me.id, username: me.username, name: me.first_name };
}

export interface TelegramUpdate {
  update_id: number;
  message?: { text?: string; chat: { id: number | string } };
}

/**
 * Fetches messages sent to the bot since `offset` (the id right after the last one already
 * processed). `timeout: 0` makes this a plain non-blocking poll - there is no long-running
 * process here to hold a long-poll connection open between scheduled runs.
 */
export async function getUpdates(offset?: number): Promise<TelegramUpdate[]> {
  return callApi<TelegramUpdate[]>('getUpdates', {
    ...(offset !== undefined ? { offset } : {}),
    timeout: 0,
    allowed_updates: ['message']
  });
}

/** True when a message came from the chat this bot is configured to talk to. */
export function isOwnChat(chatId: number | string): boolean {
  return config.chatId !== null && String(chatId) === String(config.chatId);
}

export function formatMoney(value: number | string, currency?: string | null): string {
  const amount = Number(value).toLocaleString('pt-BR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  });
  return currency === 'BRL' ? `R$${amount}` : `${amount} ${currency ?? ''}`.trim();
}

export function formatTripAlert({
  origin,
  destination,
  target,
  matches,
  reason,
  searchUrlFor
}: {
  origin: string;
  destination: string;
  target: number;
  matches: readonly TripSummary[];
  reason?: string;
  searchUrlFor?: (trip: TripSummary) => string;
}): string {
  const headline =
    reason === 'new-best'
      ? 'Novo melhor preço'
      : reason === 'still-available'
        ? 'Ainda disponível'
        : 'Passagem dentro do alvo';

  const lines = [
    `${headline}: ${origin} -> ${destination}`,
    `Alvo: ${formatMoney(target, matches[0]?.currency)} (total ida e volta)`,
    ''
  ];

  matches.forEach((match, index) => {
    lines.push(
      `${index + 1}. ${match.departDate} -> ${match.returnDate} (${match.tripDays} dias): ` +
        `${formatMoney(match.total, match.currency)}`
    );
    if (searchUrlFor) lines.push(`   ${searchUrlFor(match)}`);
  });

  lines.push('', 'Valores confirmados na pagina de resultados, nao somados.');
  return lines.join('\n');
}

export function formatNearMissReport({
  origin,
  destination,
  target,
  nearMisses
}: {
  origin: string;
  destination: string;
  target: number;
  nearMisses: readonly TripSummary[];
}): string {
  const lines = [
    `Nenhuma passagem dentro do alvo: ${origin} -> ${destination}`,
    `Alvo: ${formatMoney(target, nearMisses[0]?.currency)} (total ida e volta)`,
    ''
  ];

  nearMisses.slice(0, 5).forEach((miss) => {
    const delta = miss.total - target;
    lines.push(
      `${miss.departDate} -> ${miss.returnDate}: ${formatMoney(miss.total, miss.currency)} ` +
        `(+${formatMoney(delta, miss.currency)})${miss.note ? ` [${miss.note}]` : ''}`
    );
  });

  return lines.join('\n');
}

/** A cruise matched to a round-trip flight to its embarkation airport. */
export interface PackageMatchSummary {
  cruise: CruiseCandidate;
  flight: FlightQuote;
  airport: string;
}

/** One cruise+flight combination's total, regardless of whether it cleared budget. */
export interface AttemptSummary {
  total: number;
  cruisePrice: number;
  flightPrice: number | null;
  embarkPort: string;
  cruiseDepartDate: string;
  cruiseReturnDate: string;
  airport: string | null;
}

/**
 * The cheapest total ever recorded for a watch, regardless of whether it ever cleared
 * budget - so a "Sem Alteração" day still carries a number to compare against instead of
 * leaving the reader to guess what "the best price" even means right now.
 */
export interface BestAttemptSummary extends AttemptSummary {
  /** ISO timestamp this total was first seen as the best. */
  firstSeenAt: string;
}

/** The cheapest flight actually found this run, win or not - see packageFinder.ts. */
export interface FlightFoundSummary extends FlightQuote {
  airport: string;
}

/** One in-target cruise actually checked this run, with whatever flight result it got. */
export interface CruiseAttemptSummary {
  cruisePrice: number;
  cruiseDepartDate: string;
  cruiseReturnDate: string;
  embarkPort: string;
  /** Null when no flight price was found at all (no airport mapping, no fare, a search error, ...). */
  flightPrice: number | null;
  flightCurrency: string | null;
  airport: string | null;
}

function formatSearchParams({
  cruiseTarget,
  flightTarget,
  minNights,
  currency = 'BRL'
}: {
  cruiseTarget?: number;
  flightTarget: number;
  minNights: number;
  currency?: string;
}): string {
  return (
    `Alvo: cruzeiro <= ${cruiseTarget !== undefined ? formatMoney(cruiseTarget, currency) : '-'} | ` +
    `voo <= ${formatMoney(flightTarget, currency)} | mínimo ${minNights} noites`
  );
}

function formatAttemptDetail(attempt: AttemptSummary, currency: string): string {
  return (
    `(cruzeiro ${formatMoney(attempt.cruisePrice, currency)}` +
    `${attempt.flightPrice !== null ? ` + voo ${formatMoney(attempt.flightPrice, currency)}` : ''})`
  );
}

/**
 * This run's own cheapest combination, even when it was rejected (e.g. the flight alone
 * was over its own target, even though the combined total undercuts the historical best -
 * worth knowing, not just silently discarded).
 */
function formatThisRunLines(thisRun: AttemptSummary | null | undefined, currency = 'BRL'): string[] {
  if (!thisRun) return ['', 'Menor valor encontrado nesta busca: nenhum voo confirmado.'];

  return [
    '',
    `Menor valor encontrado nesta busca: ${formatMoney(thisRun.total, currency)} ${formatAttemptDetail(thisRun, currency)}`,
    `  ${thisRun.embarkPort} em ${thisRun.cruiseDepartDate} -> ${thisRun.cruiseReturnDate}` +
      `${thisRun.airport ? ` | voo via ${thisRun.airport}` : ''}`
  ];
}

function formatCruiseAttemptLine(attempt: CruiseAttemptSummary, fallbackCurrency: string): string {
  const cruiseLabel = `${formatMoney(attempt.cruisePrice, fallbackCurrency)} | ${attempt.cruiseDepartDate} -> ${attempt.cruiseReturnDate} | ${attempt.embarkPort}`;
  const flightLabel =
    attempt.flightPrice !== null
      ? `voo: ${formatMoney(attempt.flightPrice, attempt.flightCurrency ?? fallbackCurrency)}${attempt.airport ? ` via ${attempt.airport}` : ''}`
      : 'voo: nenhum encontrado';
  return `  ${cruiseLabel} -> ${flightLabel}`;
}

/**
 * Every in-target cruise actually checked this run, each with its own flight result - even
 * when nothing matched, so the reader sees the lowest flight price found for each cruise
 * search, not just a single aggregate (or nothing at all, when no attempt cleared budget).
 * Capped at 5 lines so a wide month doesn't blow out the message.
 */
function formatInTargetCruisesLines(totalInTarget: number, attempts: readonly CruiseAttemptSummary[], currency = 'BRL'): string[] {
  if (!totalInTarget) return [];

  const lines = ['', `Cruzeiros dentro do alvo encontrados: ${totalInTarget}`];
  attempts.slice(0, 5).forEach((attempt) => lines.push(formatCruiseAttemptLine(attempt, currency)));
  if (attempts.length > 5) lines.push(`  + ${attempts.length - 5} outras`);
  return lines;
}

/** The single cheapest in-target cruise sailing seen this run - see packageFinder.ts. */
function formatCheapestOverallCruiseLine(cruise: CruiseCandidate | null | undefined, currency = 'BRL'): string[] {
  if (!cruise) return [];
  return [
    '',
    `Cruzeiro mais barato encontrado (mesmo fora do alvo): ${formatMoney(cruise.fromPrice, currency)} | ` +
      `${cruise.departDate} -> ${cruise.returnDate} | ${cruise.embarkPort}`
  ];
}

/** The cheapest flight actually confirmed this run, so the reader can sanity-check it. */
function formatCheapestFlightFoundLine(flight: FlightFoundSummary | null | undefined, fallbackCurrency = 'BRL'): string[] {
  if (!flight) return [];
  return [
    '',
    `Menor valor de voo encontrado nesta busca: ${formatMoney(flight.price, flight.currency ?? fallbackCurrency)} ` +
      `via ${flight.airport} (${flight.departDate} -> ${flight.returnDate})`
  ];
}

function formatBestEverLines(best: BestAttemptSummary | null | undefined, currency = 'BRL'): string[] {
  if (!best) return ['', 'Menor total já visto (histórico): nenhuma tentativa com voo confirmado ainda.'];

  return [
    '',
    `Menor total já visto (histórico): ${formatMoney(best.total, currency)} ${formatAttemptDetail(best, currency)}`,
    `  ${best.embarkPort} em ${best.cruiseDepartDate} -> ${best.cruiseReturnDate}` +
      `${best.airport ? ` | voo via ${best.airport}` : ''}`,
    `  Visto pela primeira vez em ${best.firstSeenAt.slice(0, 10)}`
  ];
}

/**
 * "Novo Valor": a package matching the budget was found this run. Sent every run a match
 * exists, not just when it improves on the last one - see packageIndex.ts for why.
 *
 * `flightLink`/`cruiseLink` point at a live search for the same dates/route rather than a
 * single fixed itinerary - neither Google Flights nor MSC exposes a URL for one exact
 * priced offer, only a search that should surface it (or something very close to it).
 */
export function formatPackageAlert({
  origin,
  destinoLabel,
  cruiseTarget,
  flightTarget,
  minNights,
  match,
  flightLink,
  cruiseLink,
  inTargetCount,
  attempts,
  cheapestOverallCruise,
  cheapestFlightFound,
  thisRun,
  bestEver
}: {
  origin: string;
  destinoLabel: string;
  cruiseTarget: number;
  flightTarget: number;
  minNights: number;
  match: PackageMatchSummary;
  flightLink: string;
  cruiseLink: string;
  inTargetCount?: number;
  attempts?: readonly CruiseAttemptSummary[];
  cheapestOverallCruise?: CruiseCandidate | null;
  cheapestFlightFound?: FlightFoundSummary | null;
  thisRun?: AttemptSummary | null;
  bestEver?: BestAttemptSummary | null;
}): string {
  const { cruise, flight, airport } = match;
  const currency = flight.currency ?? 'BRL';
  const total = cruise.fromPrice + flight.price;

  return [
    `Novo Valor: ${origin} -> ${destinoLabel}`,
    formatSearchParams({ cruiseTarget, flightTarget, minNights, currency }),
    ...formatInTargetCruisesLines(inTargetCount ?? 0, attempts ?? [], currency),
    ...formatCheapestOverallCruiseLine(cheapestOverallCruise, currency),
    ...formatCheapestFlightFoundLine(cheapestFlightFound, currency),
    '',
    `Cruzeiro: ${formatMoney(cruise.fromPrice, currency)} | ${cruise.nights} noites | ${cruise.ship}`,
    `  Embarque: ${cruise.embarkPort} em ${cruise.departDate}`,
    `  Desembarque: ${cruise.disembarkPort} em ${cruise.returnDate}`,
    `  Visitando: ${cruise.visitedPorts.join(' | ')}`,
    `  Comprar: ${cruiseLink}`,
    '',
    `Voo ${origin} <-> ${airport}: ${formatMoney(flight.price, currency)}`,
    `  Ida: ${flight.departDate} | Volta: ${flight.returnDate}`,
    `  Comprar: ${flightLink}`,
    '',
    `TOTAL: ${formatMoney(total, currency)}`,
    ...formatThisRunLines(thisRun, currency),
    ...formatBestEverLines(bestEver, currency)
  ].join('\n');
}

/** "Sem Alteração": the run completed but found nothing within budget this time. */
export function formatPackageNoChange({
  origin,
  destinoLabel,
  cruiseTarget,
  flightTarget,
  minNights,
  inTargetCount,
  attempts,
  cheapestOverallCruise,
  cheapestFlightFound,
  thisRun,
  bestEver
}: {
  origin: string;
  destinoLabel: string;
  cruiseTarget?: number;
  flightTarget: number;
  minNights: number;
  inTargetCount?: number;
  attempts?: readonly CruiseAttemptSummary[];
  cheapestOverallCruise?: CruiseCandidate | null;
  cheapestFlightFound?: FlightFoundSummary | null;
  thisRun?: AttemptSummary | null;
  bestEver?: BestAttemptSummary | null;
}): string {
  return [
    `Sem Alteração: ${origin} -> ${destinoLabel}`,
    formatSearchParams({ cruiseTarget, flightTarget, minNights }),
    ...formatInTargetCruisesLines(inTargetCount ?? 0, attempts ?? []),
    ...formatCheapestOverallCruiseLine(cheapestOverallCruise),
    ...formatCheapestFlightFoundLine(cheapestFlightFound),
    ...formatThisRunLines(thisRun),
    ...formatBestEverLines(bestEver)
  ].join('\n');
}

/** "Erro de Conexão": the run itself failed (site unreachable, blocked, crashed, ...). */
export function formatPackageConnectionError({
  origin,
  destinoLabel,
  cruiseTarget,
  flightTarget,
  minNights,
  error,
  bestEver
}: {
  origin: string;
  destinoLabel: string;
  cruiseTarget?: number;
  flightTarget: number;
  minNights: number;
  error: Error;
  bestEver?: BestAttemptSummary | null;
}): string {
  return [
    `Erro de Conexão: ${origin} -> ${destinoLabel}`,
    formatSearchParams({ cruiseTarget, flightTarget, minNights }),
    `Detalhe: ${error.name}: ${error.message}`,
    ...formatBestEverLines(bestEver)
  ].join('\n');
}

export function formatFailure({
  origin,
  destination,
  error
}: {
  origin: string;
  destination: string;
  error: Error;
}): string {
  return [
    `Falha na busca ${origin} -> ${destination}`,
    `Erro: ${error.name}: ${error.message}`,
    'Proximo aviso de falha so apos o periodo de silencio.'
  ].join('\n');
}

export function formatRecovery({ origin, destination }: { origin: string; destination: string }): string {
  return `Busca ${origin} -> ${destination} voltou a funcionar.`;
}
