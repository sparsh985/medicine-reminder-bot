// get-chat-id.js
// Helper script to get chat IDs from Telegram
// Usage: node telegram-bot/get-chat-id.js YOUR_BOT_TOKEN

const TelegramBot = require('node-telegram-bot-api');

const botToken = process.argv[2];

if (!botToken) {
  console.error('Usage: node get-chat-id.js YOUR_BOT_TOKEN');
  console.error('');
  console.error('To get your bot token:');
  console.error('1. Message @BotFather on Telegram');
  console.error('2. Send /newbot or /mybots');
  console.error('3. Copy your bot token');
  process.exit(1);
}

const bot = new TelegramBot(botToken, { polling: true });

console.log('🤖 Bot is running!');
console.log('📱 Send any message to your bot to get your chat ID...');
console.log('');

let chatIdsReceived = new Set();

bot.on('message', (msg) => {
  const chatId = msg.chat.id;
  const chatType = msg.chat.type;
  const username = msg.from.username || msg.from.first_name || 'Unknown';
  const firstName = msg.from.first_name || '';
  const lastName = msg.from.last_name || '';

  if (!chatIdsReceived.has(chatId)) {
    chatIdsReceived.add(chatId);
    
    console.log('═══════════════════════════════════════');
    console.log('✅ Chat ID found!');
    console.log('═══════════════════════════════════════');
    console.log(`Chat ID: ${chatId}`);
    console.log(`Type: ${chatType} (${chatType === 'private' ? 'Direct message' : 'Group/Channel'})`);
    console.log(`Name: ${firstName} ${lastName}`.trim());
    console.log(`Username: @${username || 'N/A'}`);
    console.log('');
    console.log('Add this to your config.json:');
    console.log('');
    console.log(JSON.stringify({
      chatId: chatId.toString(),
      name: `${firstName} ${lastName}`.trim() || username
    }, null, 2));
    console.log('═══════════════════════════════════════');
    console.log('');
    
    // Send confirmation to user
    bot.sendMessage(
      chatId,
      `✅ Your Chat ID is: \`${chatId}\`\n\nAdd this to the targetUsers array in config.json`,
      { parse_mode: 'Markdown' }
    );
  }
});

bot.on('polling_error', (error) => {
  if (error.code === 'ETELEGRAM' && error.response?.body?.error_code === 401) {
    console.error('❌ Invalid bot token! Please check your token.');
    process.exit(1);
  }
  console.error('Polling error:', error.message);
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('\n👋 Shutting down...');
  bot.stopPolling();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n👋 Shutting down...');
  bot.stopPolling();
  process.exit(0);
});

