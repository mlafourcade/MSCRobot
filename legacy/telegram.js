const TelegramBot = require('node-telegram-bot-api');

let bot = null;

function init(token) {
  if (!token) return null;
  bot = new TelegramBot(token, { polling: false });
  return bot;
}

async function sendMessage(chatId, text) {
  if (!bot) {
    console.warn('Telegram bot not initialized. Skipping message.');
    return;
  }
  return bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
}

module.exports = { init, sendMessage };
