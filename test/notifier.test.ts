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

const sampleAttempts: notifier.CruiseAttemptSummary[] = [
  {
    cruisePrice: 3100,
    cruiseDepartDate: '2027-02-23',
    cruiseReturnDate: '2027-03-02',
    embarkPort: 'Gênova (Portofino), Itália',
    flightPrice: 5200,
    flightCurrency: 'BRL',
    airport: 'FCO'
  },
  {
    cruisePrice: 3346,
    cruiseDepartDate: '2027-03-09',
    cruiseReturnDate: '2027-03-16',
    embarkPort: 'Gênova (Portofino), Itália',
    // No flight price at all - requested so this still shows up explicitly, not silently
    // dropped, when a cruise search comes back with nothing confirmed.
    flightPrice: null,
    flightCurrency: null,
    airport: null
  },
  {
    cruisePrice: 3400,
    cruiseDepartDate: '2027-03-23',
    cruiseReturnDate: '2027-03-30',
    embarkPort: 'Gênova (Portofino), Itália',
    flightPrice: 4800,
    flightCurrency: 'BRL',
    airport: 'FCO'
  }
];

const sampleCheapestOverallCruise: CruiseCandidate = {
  ...sampleCruise,
  fromPrice: 2900,
  departDate: '2027-04-06',
  returnDate: '2027-04-13'
};

const sampleCheapestFlightFound: notifier.FlightFoundSummary = {
  price: 1890,
  currency: 'BRL',
  isCheapest: false,
  departDate: '2027-03-06',
  returnDate: '2027-03-16',
  airport: 'FCO'
};

test('formatPackageAlert lists every in-target cruise with its own flight result, the cheapest overall cruise, and the cheapest flight found', () => {
  const message = notifier.formatPackageAlert({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    match: { cruise: sampleCruise, flight: sampleFlight, airport: 'FCO' },
    flightLink: 'https://example.test/voo',
    cruiseLink: 'https://example.test/cruzeiro',
    inTargetCount: sampleAttempts.length,
    attempts: sampleAttempts,
    cheapestOverallCruise: sampleCheapestOverallCruise,
    cheapestFlightFound: sampleCheapestFlightFound
  });

  assert.match(message, /Cruzeiros dentro do alvo encontrados: 3/);
  assert.match(message, /R\$3\.100 \| 2027-02-23 -> 2027-03-02 \| Gênova \(Portofino\), Itália -> voo: R\$5\.200 via FCO/);
  // No flight price at all for this one - must say so explicitly, not be silently dropped.
  assert.match(message, /R\$3\.346 \| 2027-03-09 -> 2027-03-16 \| Gênova \(Portofino\), Itália -> voo: nenhum encontrado/);
  assert.match(message, /R\$3\.400 \| 2027-03-23 -> 2027-03-30 \| Gênova \(Portofino\), Itália -> voo: R\$4\.800 via FCO/);
  assert.match(message, /Cruzeiro mais barato encontrado \(mesmo fora do alvo\): R\$2\.900 \| 2027-04-06 -> 2027-04-13/);
  assert.match(message, /Menor valor de voo encontrado nesta busca: R\$1\.890 via FCO \(2027-03-06 -> 2027-03-16\)/);
});

test('formatPackageAlert caps the in-target cruise listing at 5 and notes the rest', () => {
  const many: notifier.CruiseAttemptSummary[] = Array.from({ length: 8 }, (_, i) => ({
    cruisePrice: 3000 + i,
    cruiseDepartDate: `2027-0${(i % 9) + 1}-10`,
    cruiseReturnDate: `2027-0${(i % 9) + 1}-17`,
    embarkPort: 'Gênova (Portofino), Itália',
    flightPrice: null,
    flightCurrency: null,
    airport: null
  }));
  const message = notifier.formatPackageAlert({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    match: { cruise: sampleCruise, flight: sampleFlight, airport: 'FCO' },
    flightLink: 'https://example.test/voo',
    cruiseLink: 'https://example.test/cruzeiro',
    inTargetCount: many.length,
    attempts: many
  });

  assert.match(message, /Cruzeiros dentro do alvo encontrados: 8/);
  assert.match(message, /\+ 3 outras/);
});

test('formatPackageNoChange also surfaces each cruise\'s own flight result, the cheapest overall cruise, and the cheapest flight found', () => {
  const message = notifier.formatPackageNoChange({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    inTargetCount: sampleAttempts.length,
    attempts: sampleAttempts,
    cheapestOverallCruise: sampleCheapestOverallCruise,
    cheapestFlightFound: sampleCheapestFlightFound,
    thisRun: null,
    bestEver: null
  });

  assert.match(message, /Cruzeiros dentro do alvo encontrados: 3/);
  assert.match(message, /R\$3\.346 \| 2027-03-09 -> 2027-03-16 \| Gênova \(Portofino\), Itália -> voo: nenhum encontrado/);
  assert.match(message, /Cruzeiro mais barato encontrado \(mesmo fora do alvo\): R\$2\.900/);
  assert.match(message, /Menor valor de voo encontrado nesta busca: R\$1\.890 via FCO/);
});

test('formatPackageAlert and formatPackageNoChange omit the survey lines when none of the new fields are passed', () => {
  const alert = notifier.formatPackageAlert({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7,
    match: { cruise: sampleCruise, flight: sampleFlight, airport: 'FCO' },
    flightLink: 'https://example.test/voo',
    cruiseLink: 'https://example.test/cruzeiro'
  });
  assert.doesNotMatch(alert, /Cruzeiros dentro do alvo/);
  assert.doesNotMatch(alert, /Cruzeiro mais barato/);
  assert.doesNotMatch(alert, /Menor valor de voo encontrado nesta busca/);

  const noChange = notifier.formatPackageNoChange({
    origin: 'POA',
    destinoLabel: 'mediterraneo',
    cruiseTarget: 3500,
    flightTarget: 3500,
    minNights: 7
  });
  assert.doesNotMatch(noChange, /Cruzeiros dentro do alvo/);
  assert.doesNotMatch(noChange, /Cruzeiro mais barato/);
  assert.doesNotMatch(noChange, /Menor valor de voo encontrado nesta busca/);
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
