const { init: initTelegram, sendMessage } = require('./telegram');

async function run(){
  const token = process.env.TELEGRAM_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHAT;
  if (!token || !chat){
    console.error('Set TELEGRAM_TOKEN and TELEGRAM_CHAT_ID in env to run this test.');
    process.exit(1);
  }
  const bot = initTelegram(token);
  try {
    await sendMessage(chat, 'Test message from Flights Prototype');
    console.log('Test message sent.');
  } catch(e){
    console.error('Failed to send test message:', e.message);
  }
  process.exit(0);
}

if (require.main === module) run();
