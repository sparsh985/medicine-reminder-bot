// whatsapp-api.js
// WhatsApp Business API reminder system with acknowledgment tracking
// Uses Meta WhatsApp Business API (Cloud API)

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const { Low } = require('lowdb');
const { JSONFile } = require('lowdb/node');
const winston = require('winston');
const express = require('express');

const CONFIG_FILE = path.resolve(__dirname, '..', 'config.json');
const DB_FILE = path.resolve(__dirname, '..', 'db.json');
const LOG_FILE = path.resolve(__dirname, 'reminder.log');

// Load configuration
let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (e) {
  console.error('Error loading config.json. Please create it with your WhatsApp API credentials.');
  process.exit(1);
}

// WhatsApp API endpoints
const WHATSAPP_API_BASE = 'https://graph.facebook.com/v21.0';
const ACCESS_TOKEN = config.whatsapp.accessToken;
const PHONE_NUMBER_ID = config.whatsapp.phoneNumberId;

// Logger setup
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

// Database setup
const adapter = new JSONFile(DB_FILE);
const db = new Low(adapter, null);

async function initDB() {
  await db.read();
  db.data ||= { users: {}, history: [], webhookMessages: [] };
  const targetPhone = config.reminders.targetPhone;
  
  if (!db.data.users[targetPhone]) {
    db.data.users[targetPhone] = {
      phone: targetPhone,
      optedIn: true,
      optedInAt: new Date().toISOString(),
      active: true,
      attempts: 0,
      lastSentAt: null,
      lastStatus: 'idle',
      acknowledged: false,
      lastAcknowledgedAt: null
    };
    await db.write();
  }
}

// Utility functions
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function jitterInterval(base) {
  const jitter = Math.floor(Math.random() * 3000 * 2) - 3000;
  return Math.max(1000, base + jitter);
}

// Send WhatsApp message via API
async function sendWhatsAppMessage(phoneNumber, message) {
  try {
    const response = await axios.post(
      `${WHATSAPP_API_BASE}/${PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phoneNumber,
        type: 'text',
        text: {
          preview_url: false,
          body: message
        }
      },
      {
        headers: {
          'Authorization': `Bearer ${ACCESS_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );
    
    logger.info(`Message sent successfully. Message ID: ${response.data.messages[0].id}`);
    return { success: true, messageId: response.data.messages[0].id };
  } catch (error) {
    logger.error(`Failed to send message: ${error.response?.data?.error?.message || error.message}`);
    if (error.response?.data?.error) {
      logger.error(`Error details: ${JSON.stringify(error.response.data.error)}`);
    }
    return { success: false, error: error.message };
  }
}

// Check if message contains stop words
function containsStopWord(text) {
  const lowerText = text.toLowerCase().trim();
  return config.reminders.stopWords.some(word => 
    lowerText.includes(word.toLowerCase())
  );
}

// Log message send
async function logSend(dbRef, phone, text, attempt) {
  const now = new Date().toISOString();
  dbRef.data.history.push({ phone, text, attempt, ts: now });
  dbRef.data.users[phone].lastSentAt = now;
  dbRef.data.users[phone].attempts = attempt;
  dbRef.data.users[phone].lastStatus = 'sent';
  await dbRef.write();
  logger.info(`Sent to ${phone} attempt=${attempt}`);
}

// Mark as acknowledged
async function markAcknowledged(dbRef, phone) {
  const now = new Date().toISOString();
  dbRef.data.users[phone].acknowledged = true;
  dbRef.data.users[phone].lastAcknowledgedAt = now;
  dbRef.data.users[phone].active = false;
  dbRef.data.users[phone].lastStatus = 'acknowledged';
  await dbRef.write();
  logger.info(`User ${phone} acknowledged the reminder.`);
}

// Webhook server to receive messages
function setupWebhookServer() {
  const app = express();
  app.use(express.json());

  // Webhook verification (GET request)
  app.get('/webhook', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === config.whatsapp.verifyToken) {
      logger.info('Webhook verified');
      res.status(200).send(challenge);
    } else {
      res.sendStatus(403);
    }
  });

  // Webhook to receive messages (POST request)
  app.post('/webhook', async (req, res) => {
    try {
      const body = req.body;
      
      if (body.object === 'whatsapp_business_account') {
        const entry = body.entry?.[0];
        const changes = entry?.changes?.[0];
        const value = changes?.value;

        // Handle incoming messages
        if (value?.messages) {
          const message = value.messages[0];
          const from = message.from;
          const messageText = message.text?.body || '';
          const timestamp = message.timestamp;

          logger.info(`Received message from ${from}: ${messageText}`);

          // Store webhook message
          await db.read();
          db.data.webhookMessages.push({
            from,
            text: messageText,
            timestamp,
            receivedAt: new Date().toISOString()
          });
          await db.write();

          // Check if it's from our target and contains stop word
          if (from === config.reminders.targetPhone && containsStopWord(messageText)) {
            await markAcknowledged(db, from);
            logger.info(`Reminder acknowledged by ${from}`);
          }
        }

        // Handle message status updates (read receipts, etc.)
        if (value?.statuses) {
          const status = value.statuses[0];
          logger.info(`Message status update: ${status.status} for ${status.recipient_id}`);
        }

        res.status(200).send('OK');
      } else {
        res.sendStatus(404);
      }
    } catch (error) {
      logger.error(`Webhook error: ${error.message}`);
      res.status(500).send('Error');
    }
  });

  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    logger.info(`Webhook server running on port ${PORT}`);
    logger.info(`Webhook URL: http://localhost:${PORT}/webhook`);
    logger.info(`Make sure to configure this URL in Meta Business Manager`);
  });
}

// Main reminder loop
async function startReminderLoop() {
  await initDB();

  const targetPhone = config.reminders.targetPhone;
  const user = db.data.users[targetPhone];

  if (!user || !user.optedIn) {
    logger.error('Target not found or not opted-in in DB.');
    process.exit(1);
  }

  // Reset acknowledgment status for new reminder cycle
  user.acknowledged = false;
  user.active = true;
  await db.write();

  let attempt = 0;
  let interval = config.reminders.initialIntervalMs;
  const startTime = Date.now();

  logger.info(`Starting reminder loop for ${targetPhone}`);

  while (
    attempt < config.reminders.maxAttempts &&
    (Date.now() - startTime) < config.reminders.maxTotalRuntimeMs &&
    user.active &&
    !user.acknowledged
  ) {
    attempt += 1;

    // Check if acknowledged before sending
    await db.read();
    if (db.data.users[targetPhone].acknowledged) {
      logger.info('User has acknowledged. Stopping reminders.');
      break;
    }

    // Send reminder message
    const message = `${config.reminders.reminderText} (Reminder #${attempt})`;
    const result = await sendWhatsAppMessage(targetPhone, message);

    if (result.success) {
      await logSend(db, targetPhone, message, attempt);
    } else {
      logger.warn(`Failed to send message. Will retry with backoff.`);
      interval = Math.min(
        config.reminders.maxIntervalMs,
        Math.floor(interval * config.reminders.expBackoffFactor)
      );
    }

    // Check acknowledgment status
    await db.read();
    if (db.data.users[targetPhone].acknowledged) {
      logger.info('User acknowledged during wait period. Stopping reminders.');
      break;
    }

    // Exponential backoff
    interval = Math.min(
      config.reminders.maxIntervalMs,
      Math.floor(interval * config.reminders.expBackoffFactor)
    );

    const nextInterval = jitterInterval(interval);
    logger.info(`No acknowledgment yet. Next reminder in ${Math.round(nextInterval / 1000)}s (attempt ${attempt})`);

    // Wait and periodically check for acknowledgment
    const deadline = Date.now() + nextInterval;
    while (Date.now() < deadline) {
      await db.read();
      if (db.data.users[targetPhone].acknowledged) {
        logger.info('User acknowledged during wait. Stopping reminders.');
        break;
      }
      await sleep(2000); // Check every 2 seconds
    }

    // Final check before next iteration
    await db.read();
    if (db.data.users[targetPhone].acknowledged) {
      break;
    }
  }

  // End of loop
  await db.read();
  if (db.data.users[targetPhone].acknowledged) {
    logger.info('Reminder cycle completed: User acknowledged.');
  } else if (attempt >= config.reminders.maxAttempts) {
    logger.info('Reminder cycle completed: Reached max attempts.');
  } else if ((Date.now() - startTime) >= config.reminders.maxTotalRuntimeMs) {
    logger.info('Reminder cycle completed: Reached max runtime.');
  } else {
    logger.info('Reminder cycle completed: User inactive.');
  }

  logger.info(`Total attempts: ${attempt}`);
}

// Main execution
if (require.main === module) {
  // Start webhook server in background
  setupWebhookServer();

  // Start reminder loop after a short delay
  setTimeout(() => {
    startReminderLoop().catch(err => {
      logger.error(`Fatal error: ${err.stack}`);
      process.exit(1);
    });
  }, 2000);
}

module.exports = { sendWhatsAppMessage, setupWebhookServer, startReminderLoop };

