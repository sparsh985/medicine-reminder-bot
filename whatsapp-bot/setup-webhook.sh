#!/bin/bash

echo "🔧 WhatsApp Webhook Setup Helper"
echo "=================================="
echo ""

# Check if app is running
if lsof -Pi :3000 -sTCP:LISTEN -t >/dev/null ; then
    echo "✅ App is running on port 3000"
else
    echo "⚠️  App is not running on port 3000"
    echo "   Please start it first with: npm start"
    echo ""
    read -p "Press Enter to continue anyway, or Ctrl+C to exit..."
fi

echo ""
echo "Starting ngrok..."
echo "This will create a public URL for your webhook"
echo ""
echo "Once ngrok starts, you'll see a URL like:"
echo "   Forwarding   https://abc123.ngrok.io -> http://localhost:3000"
echo ""
echo "Copy the HTTPS URL and update config.json with:"
echo '   "webhookUrl": "https://abc123.ngrok.io/webhook"'
echo ""
echo "Then configure it in Meta Business Manager:"
echo "   1. Go to: https://developers.facebook.com/"
echo "   2. Select your app → WhatsApp → Configuration"
echo "   3. Edit Webhook"
echo "   4. Callback URL: https://abc123.ngrok.io/webhook"
echo "   5. Verify Token: my_medicine_reminder_verify_token_2024"
echo "   6. Subscribe to: messages, message_status"
echo ""
echo "Press Ctrl+C to stop ngrok when done"
echo ""
echo "Starting ngrok now..."
echo ""

ngrok http 3000

