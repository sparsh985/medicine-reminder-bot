// reminder.js
// Puppeteer WhatsApp reminder with many safety & reliability improvements.
//
// Notes:
// - Configure the constants below. Use E.164 style phone number without plus sign, e.g. 919812345678
// - Use only with explicit consent. Keep reasonable intervals and max attempts.

const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const { Low } = require('lowdb');
const { JSONFile } = require('lowdb/node');
const notifier = require('node-notifier');
const winston = require('winston');

const PROFILE_DIR = path.resolve(__dirname, '..', 'profile'); // persist login here
const DB_FILE = path.resolve(__dirname, '..', 'db.json');     // store state & consent
const LOG_FILE = path.resolve(__dirname, 'reminder.log');

// ===== CONFIG =====
const TARGET_PHONE = '918887617913'; // recipient phone in E.164 without '+' (change)
const REMINDER_TEXT = 'Reminder: Please take your medicine. Reply "done" when taken.';
const INITIAL_INTERVAL_MS = 60 * 1000;   // initial delay between sends (e.g., 60s)
const MAX_ATTEMPTS = 120;                // stop after this many attempts
const MAX_TOTAL_RUNTIME_MS = 24 * 60 * 60 * 1000; // total runtime cap (24h)
const COOL_DOWN_AFTER_ATTEMPTS = { attempts: 10, coolDownMs: 15 * 60 * 1000 }; // 15min cooldown after 10 straight attempts
const EXP_BACKOFF_FACTOR = 1.5;          // exponential backoff multiplier per unsuccessful try
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000; // cap interval to 24 hours
const JITTER_MS = 3000;                  // up to ±3s jitter
const CHAR_TYPING_DELAY_MS = { min: 20, max: 80 }; // per-character typing delay range
const STOP_WORDS = ['done', 'i took it', 'taken', 'done!']; // case-insensitive stop words
const CHECK_REPLY_POLL_MS = 2000;        // poll interval when waiting for a reply
const READ_RECEIPT_BEHAVIOR = 'backoff'; // 'stop' | 'backoff' | 'ignore'; what to do if message is read but no reply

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

// ===== DB (lowdb) for persistence =====
// create profile dir if missing
if (!fs.existsSync(PROFILE_DIR)) fs.mkdirSync(PROFILE_DIR, { recursive: true });

const adapter = new JSONFile(DB_FILE);
const db = new Low(adapter, null);

async function initDB() {
  await db.read();
  db.data ||= { users: {}, history: [] };
  // ensure our target user is present with consent flag if not present
  if (!db.data.users[TARGET_PHONE]) {
    db.data.users[TARGET_PHONE] = {
      phone: TARGET_PHONE,
      optedIn: true,
      optedInAt: new Date().toISOString(), // you should populate with real consent evidence
      active: true,
      attempts: 0,
      lastSentAt: null,
      lastStatus: 'idle'
    };
    await db.write();
  }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function randBetween(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }
function jitterInterval(base) {
  const jitter = Math.floor(Math.random() * JITTER_MS * 2) - JITTER_MS;
  return Math.max(1000, base + jitter);
}

// Typing simulation: types per character with random small delay
async function humanType(page, text, textboxHandle) {
  for (const ch of text) {
    await textboxHandle.type(ch);
    await sleep(randBetween(CHAR_TYPING_DELAY_MS.min, CHAR_TYPING_DELAY_MS.max));
  }
}

// Best-effort selectors (WhatsApp Web UI changes; update these if broken)
const SELECTORS = {
  searchBox: 'div[title="Search input textbox"], div[role="textbox"][contenteditable="true"]', // left pane search
  sendBox: 'div[title="Type a message"], div[contenteditable="true"][data-tab]:not([data-tab="2"])', // message input
  messageIn: 'div.message-in, div[data-testid="msg-in"]',
  messageOut: 'div.message-out, div[data-testid="msg-out"]',
  conversationPanel: 'div[data-testid="conversation-panel-messages"], div[aria-label="Message list"]'
};

// Extract visible text from an element (in page context)
async function getLastIncomingTexts(page, limit = 20) {
  return await page.evaluate((sel, limit) => {
    const root = document;
    const nodeList = root.querySelectorAll(sel + ' .copyable-text, ' + sel + ' span.selectable-text, ' + sel + ' div._21Ahp');
    const arr = Array.from(nodeList).map(n => (n.innerText || '').trim()).filter(Boolean);
    return arr.slice(-limit);
  }, SELECTORS.messageIn, limit);
}

// Check if any recent incoming text contains a stop word
async function checkForStopWord(page) {
  const texts = await getLastIncomingTexts(page, 30);
  if (!texts || texts.length === 0) return false;
  const lowered = texts.map(t => t.toLowerCase());
  for (const t of lowered) {
    for (const s of STOP_WORDS) {
      if (t.includes(s.toLowerCase())) return true;
    }
  }
  return false;
}

// Attempt to detect if the latest outgoing message was read by recipient
// This is best-effort: WhatsApp DOM is not stable — we search for elements that indicate read ticks.
async function checkIfLastOutgoingRead(page) {
  try {
    return await page.evaluate((outSel) => {
      // Try multiple heuristics:
      // 1) find last 'outgoing' message bubble and look for aria-label or tooltip that mentions 'Read'.
      // 2) find svg paths used for double-tick and check fill/aria-hidden attributes.
      const outs = Array.from(document.querySelectorAll(outSel));
      if (!outs.length) return false;
      const last = outs[outs.length - 1];

      // look for label or title text inside the bubble
      const label = last.querySelector('[aria-label], .message-status, span[data-testid]');
      if (label && label.getAttribute && label.getAttribute('aria-label')) {
        const al = label.getAttribute('aria-label').toLowerCase();
        if (al.includes('read') || al.includes('seen') || al.includes('blue')) return true;
      }

      // look for svg ticks and see if they have a specific classname/title
      const svgs = last.querySelectorAll('svg');
      for (const s of svgs) {
        const title = s.getAttribute('data-icon') || s.getAttribute('aria-label') || '';
        if (title && (title.toLowerCase().includes('check') || title.toLowerCase().includes('tick'))) {
          // If svg has class or style suggesting 'seen', we heuristically treat as read.
          const cls = s.getAttribute('class') || '';
          if (cls.toLowerCase().includes('seen') || cls.toLowerCase().includes('read') || cls.toLowerCase().includes('msg-status')) {
            return true;
          }
        }
      }

      // Fallback: check for presence of element with text 'Read' or 'Seen' in small metadata areas
      const small = last.querySelector('._2f-RV, ._23LrM'); // classes change frequently
      if (small && /read|seen/i.test(small.innerText || '')) return true;

      return false;
    }, SELECTORS.messageOut);
  } catch (e) {
    logger.warn('read detection threw: ' + e.message);
    return false;
  }
}

// Find the send textbox handle (best effort)
async function getSendBoxHandle(page) {
  for (const sel of [SELECTORS.sendBox, 'div[role="textbox"][contenteditable="true"]']) {
    const h = await page.$(sel);
    if (h) return h;
  }
  return null;
}

// Click the conversation (open chat) by search or direct send url
async function openChatForPhone(page, phone) {
  // try direct /send link
  try {
    await page.goto(`https://web.whatsapp.com/send?phone=${phone}`, { waitUntil: 'networkidle2', timeout: 30000 }).catch(()=>{});
  } catch (e) {
    logger.warn('Direct /send navigation failed: ' + e.message);
  }

  // wait for conversation panel
  try {
    await page.waitForSelector(SELECTORS.conversationPanel, { timeout: 30000 });
    logger.info('Conversation panel present.');
    return true;
  } catch (e) {
    logger.warn('Conversation panel not found, trying search...');
  }

  // fallback: search in left pane
  try {
    const search = await page.$(SELECTORS.searchBox);
    if (!search) {
      logger.warn('Search box not found.');
      return false;
    }
    await search.click({ clickCount: 3 });
    await search.type(phone, { delay: 60 });
    await sleep(1000);
    await page.keyboard.press('Enter');
    await page.waitForSelector(SELECTORS.conversationPanel, { timeout: 15000 });
    return true;
  } catch (e) {
    logger.warn('Fallback search open chat failed: ' + e.message);
    return false;
  }
}

// send message using humanType
async function sendMessageToOpenChat(page, text) {
  const handle = await getSendBoxHandle(page);
  if (!handle) throw new Error('Message textbox not found');
  await handle.click();
  // clear existing text (sometimes leftover)
  await page.keyboard.down('Control');
  await page.keyboard.press('A');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  // human typing
  await humanType(page, text, handle);
  // press Enter
  await page.keyboard.press('Enter');
}

// log to history and db
async function logSend(dbRef, phone, text, attempt) {
  const now = new Date().toISOString();
  dbRef.data.history.push({ phone, text, attempt, ts: now });
  dbRef.data.users[phone].lastSentAt = now;
  dbRef.data.users[phone].attempts = attempt;
  dbRef.data.users[phone].lastStatus = 'sent';
  await dbRef.write();
  logger.info(`Sent to ${phone} attempt=${attempt}`);
}

// notify desktop
function desktopNotify(title, message) {
  try {
    notifier.notify({ title, message });
  } catch (e) {
    logger.warn('Desktop notification failed: ' + e.message);
  }
}

// Main routine
(async () => {
  await initDB();

  const user = db.data.users[TARGET_PHONE];
  if (!user || !user.optedIn) {
    logger.error('Target not found or not opted-in in DB. Please record consent in db.json');
    process.exit(1);
  }

  const browser = await puppeteer.launch({
    headless: false,
    userDataDir: PROFILE_DIR,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 900 });

  // go to wa.me link first so the session flows to the right conversation
  logger.info('Opening wa.me link to open chat...');
  try {
    await page.goto(`https://wa.me/${TARGET_PHONE}`, { waitUntil: 'networkidle2', timeout: 60000 });
    // click continue to chat if present
    const a = await page.$('a[href*="web.whatsapp.com"]');
    if (a) await a.click();
  } catch (e) {
    logger.warn('Could not open wa.me link: ' + e.message);
  }

  logger.info('Waiting for WhatsApp Web to load - scan QR if required...');
  // wait until conversation panel or login present
  await page.waitForSelector('body', { timeout: 0 });

  // open target chat
  const ok = await openChatForPhone(page, TARGET_PHONE);
  if (!ok) {
    logger.error('Failed to open target chat. Inspect UI and update selectors.');
    await browser.close();
    process.exit(1);
  }

  // initial safety check: maybe recipient already replied
  if (await checkForStopWord(page)) {
    logger.info('Recipient has already sent stop word. Exiting.');
    desktopNotify('Reminder stopped', 'Contact already replied with stop word.');
    await browser.close();
    process.exit(0);
  }

  // core loop
  let attempt = user.attempts || 0;
  let interval = INITIAL_INTERVAL_MS;
  const startTime = Date.now();

  while (attempt < MAX_ATTEMPTS && (Date.now() - startTime) < MAX_TOTAL_RUNTIME_MS && db.data.users[TARGET_PHONE].active) {
    attempt += 1;

    // check cooldown behavior
    if (COOL_DOWN_AFTER_ATTEMPTS && attempt > 1 && (attempt % COOL_DOWN_AFTER_ATTEMPTS.attempts === 0)) {
      logger.info(`Cooling down for ${COOL_DOWN_AFTER_ATTEMPTS.coolDownMs / 1000}s after ${attempt} attempts.`);
      await sleep(COOL_DOWN_AFTER_ATTEMPTS.coolDownMs);
    }

    // Before sending, check whether recipient read last outgoing message (if we have one)
    const lastRead = await checkIfLastOutgoingRead(page);
    if (lastRead) {
      logger.info('Detected last outgoing message as READ by recipient.');
      if (READ_RECEIPT_BEHAVIOR === 'stop') {
        db.data.users[TARGET_PHONE].active = false;
        await db.write();
        logger.info('Stopping because message was read and config said to stop.');
        desktopNotify('Reminder stopped', 'Contact has read your last message (no reply).');
        break;
      } else if (READ_RECEIPT_BEHAVIOR === 'backoff') {
        // increase interval before sending
        interval = Math.min(MAX_INTERVAL_MS, Math.floor(interval * EXP_BACKOFF_FACTOR));
        logger.info(`Read receipt seen: increasing interval to ${Math.round(interval/1000)}s before next send`);
      } // else ignore => send as usual
    }

    // send message
    try {
      // sometimes send box can be hidden if page changed; ensure chat is focused
      await openChatForPhone(page, TARGET_PHONE).catch(()=>{});
      await sendMessageToOpenChat(page, `${REMINDER_TEXT} (attempt ${attempt})`);
      await logSend(db, TARGET_PHONE, REMINDER_TEXT, attempt);
      desktopNotify('Reminder sent', `Attempt ${attempt} sent to ${TARGET_PHONE}`);
    } catch (e) {
      logger.error('Send failed: ' + e.message);
      // on failure, increase interval and continue
      interval = Math.min(MAX_INTERVAL_MS, Math.floor(interval * EXP_BACKOFF_FACTOR));
      logger.info(`On send failure, backing off to ${Math.round(interval/1000)}s`);
    }

    // After send, poll for reply or stop words in a loop until next scheduled send
    const deadline = Date.now() + interval;
    let replied = false;
    while (Date.now() < deadline) {
      // check incoming messages for stop words
      try {
        if (await checkForStopWord(page)) {
          replied = true;
          logger.info('Detected stop word from recipient; stopping reminders.');
          db.data.users[TARGET_PHONE].active = false;
          db.data.users[TARGET_PHONE].lastStatus = 'replied_stopword';
          await db.write();
          desktopNotify('Reminder stopped', 'Contact replied with stop word.');
          break;
        }
      } catch (e) {
        logger.warn('Error checking for stop word: ' + e.message);
      }

      // Optionally, if they replied with anything (not just stopword), we can stop — you can adapt to require specific words only
      // To detect any incoming message (not just stop words), uncomment below:
      // const recent = await getLastIncomingTexts(page, 5);
      // if (recent && recent.length) { /* decide if that counts as reply */ }

      await sleep(CHECK_REPLY_POLL_MS);
    }

    if (replied) break;

    // No reply -> increase backoff interval (exponential) up to cap
    interval = Math.min(MAX_INTERVAL_MS, Math.floor(interval * EXP_BACKOFF_FACTOR));
    // add random jitter
    const nextInterval = jitterInterval(interval);
    logger.info(`No reply detected. Next send in ${Math.round(nextInterval/1000)}s`);
    await sleep(nextInterval);
  }

  // end loop
  if (!db.data.users[TARGET_PHONE].active) {
    logger.info('Stopped: user active flag set to false.');
  } else if ((Date.now() - startTime) >= MAX_TOTAL_RUNTIME_MS) {
    logger.info('Stopped: reached total runtime cap.');
  } else if (user.attempts >= MAX_ATTEMPTS) {
    logger.info('Stopped: reached max attempts.');
  } else {
    logger.info('Stopped: loop ended.');
  }

  // final notification and cleanup
  desktopNotify('Reminder script ended', `Attempts: ${db.data.users[TARGET_PHONE].attempts || attempt}`);
  await browser.close();
  process.exit(0);

})().catch(async (err) => {
  logger.error('Fatal error: ' + err.stack);
  try {
    await db.write();
  } catch (e) {}
  process.exit(1);
});