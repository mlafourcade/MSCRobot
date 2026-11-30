import test from 'node:test';
import assert from 'node:assert/strict';
import * as notifier from '../src/notifier';
import type { CruiseCandidate, FlightQuote } from '../src/types';

test('splitMessage leaves short messages alone', () => {
  assert.deepEqual(notifier.splitMessage('curta'), ['curta']);
  assert.deepEqual(notifier.splitMessage(''), []);
});

// Telegram rejects anything over 4096 characters, and a truncated alert is worse than
// two messages, so long reports are split on line boundaries.
test('splitMessage breaks on line boundaries and never exceeds the cap', () => {
  const lines = Array.from({ length: 50 }, (_, i) => `linha ${i} ${'x'.repeat(20)}`);
  const chunks = notifier.splitMessage(lines.join('\n'), 100);

  assert.ok(chunks.length > 1);
  chunks.forEach((chunk) => assert.ok(chunk.length <= 100, `chunk too long: ${chunk.length}`));
  assert.equal(chunks.join('\n'), lines.join('\n'));
});

test('splitMessage hard-splits a single oversized line', () => {
  const chunks = notifier.splitMessage('y'.repeat(250), 100);
  assert.deepEqual(chunks.map((c) => c.length), [100, 100, 50]);
});

test('formatMoney uses Brazilian formatting for BRL and keeps the code otherwise', () => {
  assert.equal(notifier.formatMoney(3263, 'BRL'), 'R$3.263');
  assert.equal(notifier.formatMoney(3263.5, 'USD'), '3.263,5 USD');
});

test('formatTripAlert reflects why the alert fired', () => {
  const matches = [
    { departDate: '2027-02-12', returnDate: '2027-02-22', tripDays: 10, total: 3263, currency: 'BRL' }
  ];
  const base = { origin: 'POA', destination: 'MCO', target: 3800, matches };

  assert.match(notifier.formatTripAlert({ ...base, reason: 'first-match' }), /Passagem dentro do alvo/);
  assert.match(notifier.formatTripAlert({ ...base, reason: 'new-best' }), /Novo melhor preço/);
  assert.match(notifier.formatTripAlert({ ...base, reason: 'still-available' }), /Ainda disponível/);
});

test('formatTripAlert lists the itinerary and its link', () => {
  const message = notifier.formatTripAlert({
    origin: 'POA',
    destination: 'MCO',
    target: 3800,
    reason: 'first-match',
    matches: [
      { departDate: '2027-02-12', returnDate: '2027-02-22', tripDays: 10, total: 3263, currency: 'BRL' }
    ],
    searchUrlFor: () => 'https://example.test/voo'
  });

  assert.match(message, /2027-02-12 -> 2027-02-22 \(10 dias\): R\$3\.263/);
  assert.match(message, /https:\/\/example\.test\/voo/);
  assert.match(message, /nao somados/);
});

test('send refuses an empty message instead of calling the API', async () => {
  notifier.init({ token: 'fake', chatId: '1' });
  await assert.rejects(() => notifier.send(''), /empty message/);
});

test('send fails loudly when Telegram is not configured', async () => {
  notifier.init({});
  assert.equal(notifier.isEnabled(), false);
  await assert.rejects(() => notifier.send('oi'), /not configured/);
});

// The previous implementation swallowed every error and returned false, so a test
// script could report success while nothing was delivered.
test('trySend reports failure instead of throwing', async () => {
  notifier.init({});
  const result = await notifier.trySend('oi');
  assert.equal(result.ok, false);
  assert.equal(result.error?.name, 'TelegramError');
});

const sampleCruise: CruiseCandidate = {
  nights: 7,
  roundTrip: true,
  embarkPort: 'Gênova (Portofino), Itália',
  disembarkPort: 'Gênova (Portofino), Itália',
  visitedPorts: ['Livorno (Florença)', 'Civitavecchia (Roma) , Itália'],
  ship: 'MSC Sinfonia',
  fromPrice: 3346,
  departDate: '2027-02-23',
  returnDate: '2027-03-02'
};

const sampleFlight: FlightQuote = {
  price: 4446,
  currency: 'BRL',
  isCheapest: false,
  departDate: '2027-02-18',
  returnDate: '2027-03-02'
};

const sampleBestEver: notifier.BestAttemptSummary = {
  total: 7792,
  cruisePrice: 3346,
  flightPrice: 4446,
  embarkPort: 'Gênova (Portofino), Itália',
  cruiseDepartDate: '2027-02-23',
  cruiseReturnDate: '2027-03-02',
  airport: 'FCO',
  firstSeenAt: '2026-11-20T12:00:00.000Z'
};

// A cheaper combination this run that still lost to the historical best on its own
// per-leg budget (flight alone over target), so it must be shown, not silently dropped.
const sampleThisRun: notifier.AttemptSummary = {
  total: 6900,
  cruisePrice: 2900,
  flightPrice: 4000,
  embarkPort: 'Bari, Itália',
  cruiseDepartDate: '2027-03-10',
  cruiseReturnDate: '2027-03-17',
  airport: 'BRI'
};

test('formatPackageAlert includes the flight dates, both purchase links, this run and the historical best', () => {
  const message = notifier.formatPackageAlert({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    match: { cruise: sampleCruise, flight: sampleFlight, airport: 'FCO' },
    flightLink: 'https://example.test/voo',
    cruiseLink: 'https://example.test/cruzeiro',
    thisRun: sampleThisRun,
    bestEver: sampleBestEver
  });

  assert.match(message, /^Novo Valor: POA -> mediterraneo/);
  assert.match(message, /mínimo 7 noites/);
  assert.match(message, /Ida: 2027-02-18 \| Volta: 2027-03-02/);
  assert.match(message, /https:\/\/example\.test\/voo/);
  assert.match(message, /https:\/\/example\.test\/cruzeiro/);
  assert.match(message, /TOTAL: R\$7\.792/);
  assert.match(message, /Menor valor encontrado nesta busca: R\$6\.900 \(cruzeiro R\$2\.900 \+ voo R\$4\.000\)/);
  assert.match(message, /Bari, Itália em 2027-03-10 -> 2027-03-17 \| voo via BRI/);
  assert.match(message, /Menor total já visto \(histórico\): R\$7\.792/);
  assert.match(message, /Visto pela primeira vez em 2026-11-20/);
});

test('formatPackageNoChange reports the route, targets, this run and the best total ever seen', () => {
  const message = notifier.formatPackageNoChange({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    thisRun: sampleThisRun,
    bestEver: sampleBestEver
  });

  assert.match(message, /^Sem Alteração: POA -> mediterraneo/);
  assert.match(message, /mínimo 7 noites/);
  assert.match(message, /Menor valor encontrado nesta busca: R\$6\.900 \(cruzeiro R\$2\.900 \+ voo R\$4\.000\)/);
  assert.match(message, /Menor total já visto \(histórico\): R\$7\.792 \(cruzeiro R\$3\.346 \+ voo R\$4\.446\)/);
  assert.match(message, /Gênova \(Portofino\), Itália em 2027-02-23 -> 2027-03-02 \| voo via FCO/);
});

test('formatPackageNoChange says so when nothing was confirmed this run or ever', () => {
  const message = notifier.formatPackageNoChange({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    thisRun: null,
    bestEver: null
  });

  assert.match(message, /Menor valor encontrado nesta busca: nenhum voo confirmado/);
  assert.match(message, /Menor total já visto \(histórico\): nenhuma tentativa com voo confirmado ainda/);
});

test('formatPackageConnectionError includes the underlying error detail', () => {
  const message = notifier.formatPackageConnectionError({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    error: new Error('boom')
  });

  assert.match(message, /^Erro de Conexão: POA -> mediterraneo/);
  assert.match(message, /Detalhe: Error: boom/);
});
