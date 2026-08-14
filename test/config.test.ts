import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import { loadConfig, parseArgs } from '../src/config';

const FUTURE = dayjs().add(30, 'day').format('YYYY-MM-DD');

test('parseArgs handles long flags, short aliases and inline values', () => {
  assert.deepEqual(parseArgs(['--origin', 'GRU', '-d', 'MCO', '--target=3800', '--headful']), {
    origin: 'GRU',
    destination: 'MCO',
    target: '3800',
    headful: 'true'
  });
});

// An empty value used to be read as the string "true", which surfaced as
// '--target must be a positive number, got "true"' instead of "missing option".
test('parseArgs keeps an empty value empty instead of turning it into a flag', () => {
  assert.deepEqual(parseArgs(['--target', '', '--origin', 'GRU']), { origin: 'GRU', target: '' });
  assert.throws(() => loadConfig(['-o', 'GRU', '-d', 'MCO', '--target', ''], {}), /Missing required option/);
});

test('loadConfig fills defaults around the required options', () => {
  const config = loadConfig(['-o', 'gru', '-d', 'mco', '-t', '3800', '-s', FUTURE], {});
  assert.equal(config.origin, 'GRU');
  assert.equal(config.destination, 'MCO');
  assert.equal(config.target, 3800);
  assert.equal(config.startDate, FUTURE);
  assert.equal(config.months, 3);
  assert.equal(config.durationDays, 10);
  assert.equal(config.toleranceDays, 0);
  assert.equal(config.headless, true);
});

test('loadConfig reads the trip period, which the old CLI ignored', () => {
  const config = loadConfig(['-o', 'GRU', '-d', 'MCO', '-t', '3800', '-p', '14', '--tolerance', '3'], {});
  assert.equal(config.durationDays, 14);
  assert.equal(config.toleranceDays, 3);
});

test('loadConfig preserves /m/ entity ids verbatim', () => {
  const config = loadConfig(['-o', '/m/017575', '-d', '/m/0ply0', '-t', '3800'], {});
  assert.equal(config.origin, '/m/017575');
  assert.equal(config.destination, '/m/0ply0');
});

test('loadConfig falls back to environment variables', () => {
  const config = loadConfig([], {
    FLIGHTS_ORIGIN: 'GRU',
    FLIGHTS_DESTINATION: 'MCO',
    FLIGHTS_TARGET: '4000',
    FLIGHTS_PERIOD: '7',
    TELEGRAM_TOKEN: 'token',
    TELEGRAM_CHAT_ID: 'chat'
  });
  assert.equal(config.target, 4000);
  assert.equal(config.durationDays, 7);
  assert.deepEqual(config.telegram, { token: 'token', chatId: 'chat' });
});

// A typo used to reach the browser and be retried three times as a transient failure.
test('loadConfig rejects a malformed airport code before anything is launched', () => {
  assert.throws(() => loadConfig(['-o', 'GRUX', '-d', 'MCO', '-t', '3800'], {}), /IATA code/);
  assert.throws(() => loadConfig(['-o', 'GR', '-d', 'MCO', '-t', '3800'], {}), /IATA code/);
  assert.throws(() => loadConfig(['-o', 'GRU', '-d', 'M1O', '-t', '3800'], {}), /IATA code/);
});

test('loadConfig rejects incomplete or invalid input', () => {
  assert.throws(() => loadConfig(['-o', 'GRU'], {}), /Missing required option/);
  assert.throws(() => loadConfig(['-o', 'GRU', '-d', 'MCO', '-t', 'abc'], {}), /positive number/);
  assert.throws(() => loadConfig(['-o', 'GRU', '-d', 'MCO', '-t', '100', '-s', '2020-01-01'], {}), /in the past/);
  assert.throws(() => loadConfig(['-o', 'GRU', '-d', 'MCO', '-t', '100', '-m', '99'], {}), /--months/);
  assert.throws(() => loadConfig(['-o', 'GRU', '-d', 'MCO', '-t', '100', '-p', '0'], {}), /--period/);
});

test('loadConfig short-circuits on --help', () => {
  const config = loadConfig(['--help'], {});
  assert.equal(config.help, true);
  assert.match(config.usage, /--period/);
});
