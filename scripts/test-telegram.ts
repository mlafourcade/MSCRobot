#!/usr/bin/env node
/**
 * Verifies the Telegram setup end to end: token is valid, chat is reachable, and a real
 * message arrives. Every step fails loudly - an earlier version reported success even
 * when nothing was delivered, because it ignored the return value.
 *
 * Usage: npm run test:telegram
 */

import 'dotenv/config';
import * as notifier from '../src/notifier';
import { TelegramError } from '../src/notifier';

async function main(): Promise<void> {
  const token = process.env['TELEGRAM_TOKEN'];
  const chatId = process.env['TELEGRAM_CHAT_ID'] ?? process.env['TELEGRAM_CHAT'];

  if (!notifier.init({ token, chatId })) {
    console.error('TELEGRAM_TOKEN e TELEGRAM_CHAT_ID precisam estar no .env ou no ambiente.');
    process.exitCode = 2;
    return;
  }

  console.log('1/3 Validando o token...');
  const bot = await notifier.validate();
  console.log(`    ok: @${bot.username} (${bot.name})`);

  console.log('2/3 Enviando mensagem de teste...');
  const sent = await notifier.send(
    [
      'MSCRobot: teste de configuracao',
      '',
      'Se voce esta lendo isto, as notificacoes estao funcionando.',
      'Alertas reais so chegam quando o preco entra no alvo ou bate um novo minimo.'
    ].join('\n')
  );
  console.log(`    ok: message_id ${sent.messageIds.join(', ')}`);

  console.log('3/3 Verificando o corte de mensagens longas...');
  const chunks = notifier.splitMessage('x'.repeat(9000));
  console.log(`    ok: 9000 caracteres viram ${chunks.length} mensagens`);

  console.log('\nTelegram configurado corretamente.');
}

main().catch((error: Error) => {
  console.error(`\nFalhou: ${error.name}: ${error.message}`);
  if (error instanceof TelegramError) {
    if (error.status === 401) console.error('Token invalido. Confira TELEGRAM_TOKEN no .env.');
    if (error.status === 400) console.error('Chat nao encontrado. Envie /start ao bot e confira TELEGRAM_CHAT_ID.');
    if (error.status === 403) console.error('O bot foi bloqueado por este chat.');
  }
  process.exitCode = 1;
});
