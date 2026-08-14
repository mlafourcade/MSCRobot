import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand } from '../src/telegramCommands';

test('parseCommand recognizes pause commands in Portuguese and English', () => {
  assert.equal(parseCommand('/pausar'), 'pause');
  assert.equal(parseCommand('/stop'), 'pause');
});

test('parseCommand recognizes resume commands in Portuguese and English', () => {
  assert.equal(parseCommand('/retomar'), 'resume');
  assert.equal(parseCommand('/start'), 'resume');
});

test('parseCommand recognizes /status', () => {
  assert.equal(parseCommand('/status'), 'status');
});

test('parseCommand is case-insensitive and trims whitespace', () => {
  assert.equal(parseCommand('  /PAUSAR  '), 'pause');
  assert.equal(parseCommand('/Retomar'), 'resume');
});

test('parseCommand returns null for anything else', () => {
  assert.equal(parseCommand('oi'), null);
  assert.equal(parseCommand(''), null);
  assert.equal(parseCommand(undefined), null);
  assert.equal(parseCommand(null), null);
  assert.equal(parseCommand('/pausarx'), null);
});
