import test from 'node:test';
import assert from 'node:assert/strict';
import * as notifier from '../src/notifier';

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
