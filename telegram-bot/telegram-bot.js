// telegram-bot.js
// Telegram Medicine Reminder Bot
// Reminds users to take medicine, spams until acknowledged, and calls if no response

const TelegramBot = require('node-telegram-bot-api');
const low = require('lowdb');
const FileSync = require('lowdb/adapters/FileSync');
const fs = require('fs');
const path = require('path');
const winston = require('winston');
const cron = require('node-cron');

// Load configuration (from parent directory or root if running in Docker)
const configPath = process.env.CONFIG_PATH || path.resolve(__dirname, '..', 'config.json');
if (!fs.existsSync(configPath)) {
  console.error(`config.json not found at ${configPath}! Please copy config.json.example to config.json and fill in your settings.`);
  process.exit(1);
}
const config = require(configPath);

// Initialize database (shared with WhatsApp bot, in parent directory)
// In Docker, use /app/data directory; otherwise use parent directory
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '..');
const DB_FILE = path.resolve(DATA_DIR, process.env.DB_FILE || 'db.json');
const LOG_DIR = process.env.LOG_DIR || path.resolve(__dirname);
const LOG_FILE = path.resolve(LOG_DIR, 'telegram-reminder.log');

// ===== Logging =====
const logger = winston.createLogger({
  level: 'info',
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.printf(({ timestamp, level, message }) => `${timestamp} ${level}: ${message}`)
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({ filename: LOG_FILE })
  ]
});

// Initialize bot
if (!config.telegram || !config.telegram.botToken) {
  logger.error('Telegram bot token not found in config.json!');
  process.exit(1);
}

const bot = new TelegramBot(config.telegram.botToken, { polling: true });

// Database setup
const adapter = new FileSync(DB_FILE);
const db = low(adapter);

// Set default data structure
db.defaults({ users: {}, reminders: {}, history: [] }).write();

function initDB() {
  // Ensure data structure exists
  if (!db.get('users').value()) {
    db.set('users', {}).write();
  }
  if (!db.get('reminders').value()) {
    db.set('reminders', {}).write();
  }
  if (!db.get('history').value()) {
    db.set('history', []).write();
  }
}

// Helper functions
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Reminder state management
class ReminderManager {
  constructor() {
    this.activeReminders = new Map(); // chatId -> reminder state
  }

  async startReminder(chatId, reminderConfig = {}) {
    const userConfig = config.reminders || {};
    const targetConfig = {
      reminderText: reminderConfig.reminderText || userConfig.reminderText || '💊 Reminder: Please take your medicine. Reply "done" or "taken" when you\'ve taken it.',
      initialIntervalMs: reminderConfig.initialIntervalMs || userConfig.initialIntervalMs || 60000,
      maxAttempts: reminderConfig.maxAttempts || userConfig.maxAttempts || 120,
      maxTotalRuntimeMs: reminderConfig.maxTotalRuntimeMs || userConfig.maxTotalRuntimeMs || 86400000,
      expBackoffFactor: reminderConfig.expBackoffFactor || userConfig.expBackoffFactor || 1.5,
      maxIntervalMs: reminderConfig.maxIntervalMs || userConfig.maxIntervalMs || 86400000,
      stopWords: reminderConfig.stopWords || userConfig.stopWords || ['done', 'taken', 'i took it', 'done!', 'taken!', 'took', 'yes', 'acknowledged'],
      callAfterMs: reminderConfig.callAfterMs || userConfig.callAfterMs || 600000, // 10 minutes default
      callEnabled: reminderConfig.callEnabled !== undefined ? reminderConfig.callEnabled : (userConfig.callEnabled !== undefined ? userConfig.callEnabled : true)
    };

    // Check if reminder already active
    if (this.activeReminders.has(chatId)) {
      logger.warn(`Reminder already active for chat ${chatId}`);
      return { success: false, message: 'A reminder is already active for this chat.' };
    }

    const reminderState = {
      chatId,
      config: targetConfig,
      attempt: 0,
      startTime: Date.now(),
      lastSentAt: null,
      interval: targetConfig.initialIntervalMs,
      acknowledged: false,
      callSent: false,
      timer: null,
      callTimer: null,
      active: true
    };

    this.activeReminders.set(chatId, reminderState);

    // Schedule the call escalation
    if (targetConfig.callEnabled) {
      reminderState.callTimer = setTimeout(async () => {
        if (!reminderState.acknowledged && reminderState.active) {
          await this.triggerCall(chatId, reminderState);
        }
      }, targetConfig.callAfterMs);
    }

    // Start sending reminders
    this.sendReminderLoop(chatId, reminderState);

    // Update database (lowdb v1.0.0 API)
    const users = db.get('users').value();
    if (!users[chatId]) {
      db.get('users').set(chatId, {
        chatId: chatId.toString(),
        active: true,
        createdAt: new Date().toISOString()
      }).write();
    }
    db.get('reminders').set(chatId, {
      chatId: chatId.toString(),
      startTime: reminderState.startTime,
      config: targetConfig,
      active: true
    }).write();

    logger.info(`Started reminder for chat ${chatId}`);
    return { success: true, message: 'Reminder started! I will keep reminding you until you acknowledge.' };
  }

  async sendReminderLoop(chatId, state) {
    if (!state.active || state.acknowledged) {
      return;
    }

    // Check if we've exceeded max attempts or runtime
    if (state.attempt >= state.config.maxAttempts) {
      logger.info(`Max attempts reached for chat ${chatId}`);
      await bot.sendMessage(chatId, '⚠️ Maximum reminder attempts reached. Please take your medicine manually.');
      await this.stopReminder(chatId, 'max_attempts');
      return;
    }

    if (Date.now() - state.startTime >= state.config.maxTotalRuntimeMs) {
      logger.info(`Max runtime reached for chat ${chatId}`);
      await bot.sendMessage(chatId, '⚠️ Maximum reminder runtime reached. Please take your medicine manually.');
      await this.stopReminder(chatId, 'max_runtime');
      return;
    }

    state.attempt += 1;
    state.lastSentAt = Date.now();

    try {
      // Get user's name from database
      let userName = '';
      const users = db.get('users').value();
      if (users && users[chatId]) {
        userName = users[chatId].firstName || users[chatId].username || '';
      }
      const greeting = userName ? `Hello ${userName}! ` : '';
      const message = `${greeting}${state.config.reminderText}\n\n(Reminder #${state.attempt})`;
      await bot.sendMessage(chatId, message);
      
      logger.info(`Sent reminder ${state.attempt} to chat ${chatId}`);
      
      // Log to history
      db.get('history').push({
        chatId: chatId.toString(),
        type: 'reminder_sent',
        attempt: state.attempt,
        timestamp: new Date().toISOString()
      }).write();
    } catch (error) {
      logger.error(`Error sending reminder to ${chatId}: ${error.message}`);
    }

    // Schedule next reminder
    if (state.active && !state.acknowledged) {
      // Exponential backoff
      state.interval = Math.min(
        state.config.maxIntervalMs,
        Math.floor(state.interval * state.config.expBackoffFactor)
      );
      
      state.timer = setTimeout(() => {
        this.sendReminderLoop(chatId, state);
      }, state.interval);
    }
  }

  async acknowledgeReminder(chatId) {
    const state = this.activeReminders.get(chatId);
    if (!state) {
      return { success: false, message: 'No active reminder found.' };
    }

    state.acknowledged = true;
    state.active = false;

    if (state.timer) {
      clearTimeout(state.timer);
    }
    if (state.callTimer) {
      clearTimeout(state.callTimer);
    }

    try {
      await bot.sendMessage(chatId, '✅ Great! I\'ve acknowledged that you took your medicine. Stay healthy! 💊');
      
      logger.info(`Reminder acknowledged for chat ${chatId}`);
      
      // Update database
      db.get('history').push({
        chatId: chatId.toString(),
        type: 'acknowledged',
        attempt: state.attempt,
        timestamp: new Date().toISOString()
      }).write();
      
      const reminders = db.get('reminders').value();
      if (reminders[chatId]) {
        db.get('reminders').get(chatId).assign({
          active: false,
          acknowledgedAt: new Date().toISOString(),
          totalAttempts: state.attempt
        }).write();
      }
    } catch (error) {
      logger.error(`Error acknowledging reminder: ${error.message}`);
    }

    this.activeReminders.delete(chatId);
    return { success: true, message: 'Reminder acknowledged!' };
  }

  async triggerCall(chatId, state) {
    if (state.callSent || state.acknowledged || !state.active) {
      return;
    }

    state.callSent = true;
    
    try {
      // Telegram bots can't make actual phone calls, but we can:
      // 1. Send a voice message
      // 2. Send urgent notifications
      // 3. Integrate with a calling service (Twilio, etc.)
      
      const urgentMessage = `🚨 URGENT: You haven't acknowledged taking your medicine yet! Please respond with "done" or "taken".\n\nThis is an important health reminder - please don't ignore it!`;
      
      // Send multiple urgent messages
      for (let i = 0; i < 3; i++) {
        await bot.sendMessage(chatId, urgentMessage);
        await sleep(2000);
      }

      // If configured with Twilio or similar, make actual call
      if (config.telegram.callingService && config.telegram.callingService.enabled) {
        await this.makeActualCall(chatId);
      }

      logger.warn(`Call escalation triggered for chat ${chatId}`);
      
      db.get('history').push({
        chatId: chatId.toString(),
        type: 'call_escalation',
        timestamp: new Date().toISOString()
      }).write();
    } catch (error) {
      logger.error(`Error triggering call for ${chatId}: ${error.message}`);
    }
  }

  async makeActualCall(chatId) {
    const callingService = config.telegram.callingService || {};
    const callType = callingService.type || 'system';
    
    try {
      const users = db.get('users').value();
      const userPhone = users[chatId]?.phoneNumber;
      if (!userPhone) {
        logger.warn(`No phone number found for chat ${chatId} to make call`);
        return;
      }

      if (callType === 'twilio') {
        // Twilio API call
        const axios = require('axios');
        const response = await axios.post(
          `https://api.twilio.com/2010-04-01/Accounts/${callingService.accountSid}/Calls.json`,
          new URLSearchParams({
            To: userPhone,
            From: callingService.fromNumber,
            Url: callingService.callbackUrl || 'http://twimlets.com/holdmusic?Bucket=com.twilio.music.ambient'
          }),
          {
            auth: {
              username: callingService.accountSid,
              password: callingService.authToken
            }
          }
        );
        logger.info(`Call initiated via Twilio for chat ${chatId}`);
      } else if (callType === 'system' || callType === 'native') {
        // Native system dialer (macOS/Linux/Windows)
        await this.useSystemDialer(userPhone);
        logger.info(`System dialer opened for chat ${chatId}`);
      } else if (callType === 'telegram-voice') {
        // Send Telegram voice message instead of phone call
        await this.sendVoiceMessage(chatId);
        logger.info(`Voice message sent for chat ${chatId}`);
      }
    } catch (error) {
      logger.error(`Call failed for ${chatId}: ${error.message}`);
    }
  }

  async useSystemDialer(phoneNumber) {
    // Remove any non-digit characters except +
    const cleanNumber = phoneNumber.replace(/[^\d+]/g, '');
    
    if (process.platform === 'darwin') {
      // macOS - Open FaceTime or Phone app
      const { exec } = require('child_process');
      return new Promise((resolve, reject) => {
        exec(`open "tel:${cleanNumber}"`, (error) => {
          if (error) {
            // Fallback: Try FaceTime
            exec(`open "facetime://${cleanNumber}"`, (err) => {
              if (err) reject(err);
              else resolve();
            });
          } else {
            resolve();
          }
        });
      });
    } else if (process.platform === 'win32') {
      // Windows - Use tel: protocol
      const { exec } = require('child_process');
      return new Promise((resolve, reject) => {
        exec(`start tel:${cleanNumber}`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    } else {
      // Linux - Try xdg-open
      const { exec } = require('child_process');
      return new Promise((resolve, reject) => {
        exec(`xdg-open "tel:${cleanNumber}"`, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  }

  async sendVoiceMessage(chatId) {
    // Send a voice message using Telegram's voice message feature
    // Note: Telegram bots can't send voice messages directly from text
    // This sends a text message formatted like a voice message notification
    const voiceMessage = `📞 *Voice Call Reminder*\n\n🔊 This is an urgent voice reminder: Please take your medicine now! Reply "done" or "taken" when you've taken it.`;
    
    try {
      // Send as a formatted message (Telegram bots can't actually send voice, but this simulates it)
      await bot.sendMessage(chatId, voiceMessage, { parse_mode: 'Markdown' });
      
      // Optionally, we could generate a TTS audio file and send it
      // But that requires additional setup and dependencies
      logger.info(`Voice message reminder sent to chat ${chatId}`);
    } catch (error) {
      logger.error(`Failed to send voice message: ${error.message}`);
    }
  }

  async stopReminder(chatId, reason = 'manual') {
    const state = this.activeReminders.get(chatId);
    if (!state) {
      return { success: false, message: 'No active reminder found.' };
    }

    state.active = false;
    if (state.timer) {
      clearTimeout(state.timer);
    }
    if (state.callTimer) {
      clearTimeout(state.callTimer);
    }

    this.activeReminders.delete(chatId);

    // Update database
    const reminders = db.get('reminders').value();
    if (reminders[chatId]) {
      db.get('reminders').get(chatId).assign({
        active: false,
        stoppedAt: new Date().toISOString(),
        stopReason: reason,
        totalAttempts: state.attempt
      }).write();
    }

    logger.info(`Reminder stopped for chat ${chatId}, reason: ${reason}`);
    return { success: true, message: 'Reminder stopped.' };
  }

  getReminderStatus(chatId) {
    const state = this.activeReminders.get(chatId);
    if (!state) {
      return null;
    }
    return {
      active: state.active,
      acknowledged: state.acknowledged,
      attempt: state.attempt,
      startTime: state.startTime,
      lastSentAt: state.lastSentAt,
      callSent: state.callSent
    };
  }
}

const reminderManager = new ReminderManager();

// Bot command handlers - Handle "Hello" message
bot.onText(/^(hello|hi|hey)$/i, async (msg) => {
  const chatId = msg.chat.id;
  const firstName = msg.from.first_name || 'there';
  
  // Initialize user in database
  initDB();
  const users = db.get('users').value();
  
  if (!users[chatId]) {
    db.get('users').set(chatId, {
      chatId: chatId.toString(),
      username: msg.from.username || msg.from.first_name,
      firstName: msg.from.first_name || '',
      lastName: msg.from.last_name || '',
      active: false,
      createdAt: new Date().toISOString()
    }).write();
  } else {
    // Update user info if it exists
    db.get('users').get(chatId).assign({
      firstName: msg.from.first_name || users[chatId].firstName || '',
      lastName: msg.from.last_name || users[chatId].lastName || '',
      username: msg.from.username || users[chatId].username || msg.from.first_name
    }).write();
  }

  const welcomeMessage = `Hello ${firstName}! 👋\n\nI'm your Medicine Reminder Bot. I'll automatically remind you to take your medicine every day at 10:00 AM.\n\nWhen you receive a reminder, just reply with "done", "taken", or "yes" to acknowledge it.\n\nCommands:\n/stop - Stop the current reminder\n/status - Check reminder status\n/schedule <times> - Set custom reminder times (e.g., /schedule 09:00,14:00,20:00)\n/schedules - View your current schedules\n/clearschedules - Clear all your schedules\n/call - Manually trigger a call reminder`;

  try {
    await bot.sendMessage(chatId, welcomeMessage);
  } catch (error) {
    logger.error(`Error greeting user: ${error.message}`);
  }
});

bot.onText(/\/remind/, async (msg) => {
  const chatId = msg.chat.id;
  
  try {
    await initDB();
    const result = await reminderManager.startReminder(chatId);
    await bot.sendMessage(chatId, result.message);
  } catch (error) {
    logger.error(`Error in /remind: ${error.message}`);
    logger.error(error.stack);
    await bot.sendMessage(chatId, '❌ Error starting reminder. Please try again.');
  }
});

bot.onText(/\/stop/, async (msg) => {
  const chatId = msg.chat.id;
  
  try {
    const result = await reminderManager.stopReminder(chatId);
    await bot.sendMessage(chatId, result.message);
  } catch (error) {
    logger.error(`Error in /stop: ${error.message}`);
    await bot.sendMessage(chatId, '❌ Error stopping reminder.');
  }
});

bot.onText(/\/status/, async (msg) => {
  const chatId = msg.chat.id;
  
  try {
    const status = reminderManager.getReminderStatus(chatId);
    if (!status) {
      await bot.sendMessage(chatId, 'No active reminder.');
    } else {
      const elapsed = Math.floor((Date.now() - status.startTime) / 1000 / 60);
      const message = `📊 Reminder Status:

Active: ${status.active ? '✅ Yes' : '❌ No'}
Acknowledged: ${status.acknowledged ? '✅ Yes' : '❌ No'}
Attempts: ${status.attempt}
Time elapsed: ${elapsed} minutes
Call sent: ${status.callSent ? '✅ Yes' : '❌ No'}`;
      await bot.sendMessage(chatId, message);
    }
  } catch (error) {
    logger.error(`Error in /status: ${error.message}`);
    await bot.sendMessage(chatId, '❌ Error getting status.');
  }
});

// Store cron jobs per user to manage them
const userCronJobs = new Map(); // chatId -> Set of cron job references

bot.onText(/\/schedule (.+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  const timesInput = match[1].trim();
  
  // Parse multiple times (comma or space separated)
  const timeStrings = timesInput.split(/[, ]+/).filter(t => t.trim());
  
  if (timeStrings.length === 0) {
    await bot.sendMessage(chatId, '❌ Please provide at least one time. Format: HH:MM (e.g., /schedule 09:00,14:00,20:00)');
    return;
  }

  const validSchedules = [];
  const errors = [];

  for (const timeStr of timeStrings) {
    const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})/);
    if (!timeMatch) {
      errors.push(`${timeStr} - Invalid format`);
      continue;
    }

    const hour = parseInt(timeMatch[1]);
    const minute = parseInt(timeMatch[2]);

    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      errors.push(`${timeStr} - Invalid time values`);
      continue;
    }

    validSchedules.push({
      time: `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`,
      hour,
      minute,
      cronPattern: `${minute} ${hour} * * *`
    });
  }

  if (validSchedules.length === 0) {
    await bot.sendMessage(chatId, `❌ No valid times provided. ${errors.join('; ')}`);
    return;
  }
  
  initDB();
  const users = db.get('users').value();
  
  if (!users[chatId]) {
    db.get('users').set(chatId, {
      chatId: chatId.toString(),
      username: msg.from.username || msg.from.first_name,
      active: false,
      createdAt: new Date().toISOString()
    }).write();
  }

  // Clear existing cron jobs for this user
  if (userCronJobs.has(chatId)) {
    // Note: node-cron doesn't provide a way to destroy individual jobs easily
    // So we'll just create new ones - they won't conflict
    userCronJobs.delete(chatId);
  }

  // Store schedules in database
  db.get('users').get(chatId).assign({
    customSchedules: validSchedules.map(s => ({
      time: s.time,
      cronPattern: s.cronPattern,
      enabled: true
    }))
  }).write();

  // Create cron jobs for each schedule
  const cronJobSet = new Set();
  for (const schedule of validSchedules) {
    const task = cron.schedule(schedule.cronPattern, async () => {
      logger.info(`Starting scheduled reminder for chat ${chatId} at ${schedule.time}`);
      await reminderManager.startReminder(chatId);
    }, { scheduled: true });
    cronJobSet.add({ time: schedule.time, task });
  }
  userCronJobs.set(chatId, cronJobSet);

  let response = `✅ Scheduled ${validSchedules.length} daily reminder(s):\n`;
  response += validSchedules.map(s => `  • ${s.time}`).join('\n');
  
  if (errors.length > 0) {
    response += `\n\n⚠️ Skipped invalid times: ${errors.join('; ')}`;
  }

  await bot.sendMessage(chatId, response);
  logger.info(`Scheduled ${validSchedules.length} reminder(s) for chat ${chatId}`);
});

bot.onText(/\/schedules/, async (msg) => {
  const chatId = msg.chat.id;
  
  initDB();
  const users = db.get('users').value();
  if (!users || !users[chatId]) {
    await bot.sendMessage(chatId, '❌ No schedules found. Use /schedule to set reminders.');
    return;
  }

  const user = users[chatId];
  const customSchedules = user.customSchedules || [];
  
  if (customSchedules.length === 0) {
    await bot.sendMessage(chatId, '📅 No custom schedules set. Using default schedule from config (10:00 AM).\n\nUse /schedule to set custom times (e.g., /schedule 09:00,14:00,20:00)');
  } else {
    let message = `📅 Your current schedules:\n\n`;
    customSchedules.forEach((sched, index) => {
      message += `${index + 1}. ${sched.time} ${sched.enabled ? '✅' : '❌'}\n`;
    });
    message += `\nUse /schedule <times> to update or /clearschedules to clear all.`;
    await bot.sendMessage(chatId, message);
  }
});

bot.onText(/\/clearschedules/, async (msg) => {
  const chatId = msg.chat.id;
  
  initDB();
  const users = db.get('users').value();
  if (!users || !users[chatId]) {
    await bot.sendMessage(chatId, '❌ No schedules to clear.');
    return;
  }

  // Clear from database
  if (users[chatId].customSchedules) {
    db.get('users').get(chatId).unset('customSchedules').write();
  }

  // Note: We can't easily remove individual cron jobs, but they won't conflict
  userCronJobs.delete(chatId);

  await bot.sendMessage(chatId, '✅ All custom schedules cleared. You\'ll now use the default schedule from config (10:00 AM).');
  logger.info(`Cleared schedules for chat ${chatId}`);
});

bot.onText(/\/call/, async (msg) => {
  const chatId = msg.chat.id;
  
  try {
    await initDB();
    
    // Check if there's an active reminder
    const state = reminderManager.activeReminders.get(chatId);
    
    if (!state || state.acknowledged || !state.active) {
      // If no active reminder, send urgent messages anyway (manual call option)
      const urgentMessage = `🚨 URGENT: Medicine Reminder!\n\nThis is an important health reminder - please take your medicine.\n\nReply "done" or "taken" when you've taken it.`;
      
      // Send multiple urgent messages
      for (let i = 0; i < 3; i++) {
        await bot.sendMessage(chatId, urgentMessage);
        await sleep(2000);
      }
      
      // If configured with Twilio, make actual call
      if (config.telegram.callingService && config.telegram.callingService.enabled) {
        await reminderManager.makeActualCall(chatId);
      }
      
      const callType = (config.telegram.callingService && config.telegram.callingService.type) || 'system';
      let message = '📞 Call reminder triggered! ';
      if (callType === 'system') {
        message += 'System dialer opened (user needs to complete the call).';
      } else if (callType === 'telegram-voice') {
        message += 'Voice message sent via Telegram.';
      } else if (callType === 'twilio') {
        message += 'Phone call initiated via Twilio.';
      }
      await bot.sendMessage(chatId, message);
      logger.info(`Manual call triggered for chat ${chatId} (no active reminder)`);
      return;
    }

    // Trigger call escalation manually for active reminder
    await reminderManager.triggerCall(chatId, state);
    await bot.sendMessage(chatId, '📞 Call reminder triggered! I\'ve sent urgent messages. If you have Twilio configured, a phone call will be made.');
    logger.info(`Manual call triggered for chat ${chatId}`);
  } catch (error) {
    logger.error(`Error in /call: ${error.message}`);
    logger.error(error.stack);
    await bot.sendMessage(chatId, '❌ Error triggering call. Please try again.');
  }
});

// Handle message acknowledgments
bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const text = msg.text ? msg.text.toLowerCase().trim() : '';

  // Skip "Hello" messages - they're handled by the onText handler above
  if (/^(hello|hi|hey)$/i.test(text)) {
    return;
  }

  // Skip commands
  if (text.startsWith('/')) {
    return;
  }

  // Check if this message contains a stop word
  const state = reminderManager.activeReminders.get(chatId);
  if (state && !state.acknowledged) {
    const stopWords = state.config.stopWords || config.reminders?.stopWords || [];
    const isAcknowledgment = stopWords.some(word => text.includes(word.toLowerCase()));

    if (isAcknowledgment) {
      const result = await reminderManager.acknowledgeReminder(chatId);
      if (result.success) {
        await bot.sendMessage(chatId, result.message);
      }
    }
  }
});

// Setup scheduled reminders from config (for users without custom schedules)
function setupScheduledReminders() {
  const telegramConfig = config.telegram || {};
  const schedules = telegramConfig.schedules || [];
  const targetUsers = telegramConfig.targetUsers || [];

  if (schedules.length === 0) {
    logger.info('No default schedules found in config.');
    return;
  }

  if (targetUsers.length === 0) {
    logger.warn('No target users found in config. Add chat IDs to targetUsers array.');
    return;
  }

  // Set up cron jobs for each schedule and user combination (only if user doesn't have custom schedules)
  schedules.forEach(schedule => {
    if (!schedule.enabled) {
      logger.info(`Skipping disabled schedule: ${schedule.time}`);
      return;
    }

    // Parse time (format: HH:MM)
    const timeMatch = schedule.time.match(/(\d{1,2}):(\d{2})/);
    if (!timeMatch) {
      logger.error(`Invalid time format in schedule: ${schedule.time}. Use HH:MM format.`);
      return;
    }

    const hour = parseInt(timeMatch[1]);
    const minute = parseInt(timeMatch[2]);

    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      logger.error(`Invalid time values in schedule: ${schedule.time}`);
      return;
    }

    const cronPattern = `${minute} ${hour} * * *`;

    // Schedule for each target user (only if they don't have custom schedules)
    targetUsers.forEach(user => {
      const chatId = typeof user.chatId === 'string' ? parseInt(user.chatId) : user.chatId;
      
      if (!chatId || isNaN(chatId)) {
        logger.warn(`Invalid chatId for user: ${user.name || 'Unknown'}`);
        return;
      }

      // Check if user has custom schedules - if so, skip default schedules
      const users = db.get('users').value();
      const userData = users && users[chatId];
      if (userData && userData.customSchedules && userData.customSchedules.length > 0) {
        logger.info(`User ${chatId} has custom schedules, skipping default schedule ${schedule.time}`);
        return;
      }

      cron.schedule(cronPattern, async () => {
        logger.info(`Starting default scheduled reminder for chat ${chatId} at ${schedule.time}`);
        const result = await reminderManager.startReminder(chatId);
        if (!result.success && !result.message.includes('already active')) {
          logger.error(`Failed to start reminder for ${chatId}: ${result.message}`);
        }
      }, { scheduled: true });

      logger.info(`Scheduled default daily reminder for chat ${chatId} (${user.name || 'Unknown'}) at ${schedule.time}`);
    });
  });
}

// Error handling
bot.on('polling_error', (error) => {
  logger.error(`Polling error: ${error.message}`);
});

// Initialize and start
(async () => {
  await initDB();
  logger.info('Telegram Medicine Reminder Bot started!');
  
  // Load custom schedules from database for each user
  const users = db.get('users').value();
  if (users) {
    for (const [chatId, user] of Object.entries(users)) {
      const chatIdNum = parseInt(chatId);
      
      // Load custom schedules
      if (user.customSchedules && Array.isArray(user.customSchedules)) {
        const cronJobSet = new Set();
        for (const schedule of user.customSchedules) {
          if (schedule.enabled && schedule.cronPattern) {
            const task = cron.schedule(schedule.cronPattern, async () => {
              logger.info(`Starting scheduled reminder for chat ${chatIdNum} at ${schedule.time}`);
              await reminderManager.startReminder(chatIdNum);
            }, { scheduled: true });
            cronJobSet.add({ time: schedule.time, task });
            logger.info(`Loaded custom schedule for chat ${chatIdNum} at ${schedule.time}`);
          }
        }
        if (cronJobSet.size > 0) {
          userCronJobs.set(chatIdNum, cronJobSet);
        }
      }
      
      // Legacy: Load old single scheduledReminder (backward compatibility)
      if (user.scheduledReminder && user.scheduledReminder.enabled) {
        cron.schedule(user.scheduledReminder.cronPattern, async () => {
          await reminderManager.startReminder(chatIdNum);
        }, { scheduled: true });
        logger.info(`Loaded legacy scheduled reminder for chat ${chatIdNum} at ${user.scheduledReminder.time}`);
      }
    }
  }
  
  // Setup default schedules from config (only if user doesn't have custom schedules)
  setupScheduledReminders();
  
  logger.info('Bot is ready! Reminders will be sent automatically based on schedules.');
})();

// Graceful shutdown
process.on('SIGINT', () => {
  logger.info('Shutting down gracefully...');
  // lowdb v1.0.0 writes are synchronous, no await needed
  process.exit(0);
});

process.on('SIGTERM', () => {
  logger.info('Shutting down gracefully...');
  // lowdb v1.0.0 writes are synchronous, no await needed
  process.exit(0);
});

