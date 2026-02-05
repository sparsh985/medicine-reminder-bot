// Quick test script to send a WhatsApp message
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.resolve(__dirname, '..', 'config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));

const WHATSAPP_API_BASE = 'https://graph.facebook.com/v21.0';
const ACCESS_TOKEN = config.whatsapp.accessToken;
const PHONE_NUMBER_ID = config.whatsapp.phoneNumberId;
const TARGET_PHONE = config.reminders.targetPhone;

async function testSend() {
  try {
    console.log('Sending test message...');
    console.log(`To: ${TARGET_PHONE}`);
    console.log(`Phone Number ID: ${PHONE_NUMBER_ID}`);
    
    const response = await axios.post(
      `${WHATSAPP_API_BASE}/${PHONE_NUMBER_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: TARGET_PHONE,
        type: 'text',
        text: {
          preview_url: false,
          body: '🧪 Test message from WhatsApp API!'
        }
      },
      {
        headers: {
          'Authorization': `Bearer ${ACCESS_TOKEN}`,
          'Content-Type': 'application/json'
        }
      }
    );
    
    console.log('✅ Message sent successfully!');
    console.log('Message ID:', response.data.messages[0].id);
  } catch (error) {
    console.error('❌ Failed to send message:');
    if (error.response?.data?.error) {
      console.error('Error:', error.response.data.error.message);
      console.error('Details:', JSON.stringify(error.response.data.error, null, 2));
    } else {
      console.error('Error:', error.message);
    }
  }
}

testSend();

