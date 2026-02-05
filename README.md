# Medicine Reminder Bot (WhatsApp & Telegram)

This project provides a robust and reliable medicine reminder bot that works with both WhatsApp and Telegram. It's designed to send persistent reminders until a user acknowledges that they have taken their medication. This is an ideal solution for ensuring medication adherence for family members or patients.

The application is built with Node.js and can be deployed easily using Docker.

## Features

- **Dual Platform Support**: Works with both WhatsApp (via Meta Business API) and Telegram.
- **Persistent Reminders**: The bot continues to send reminders at increasing intervals (exponential backoff) until the user replies with an acknowledgment.
- **Acknowledgment System**: The bot stops sending reminders when the user replies with configurable keywords (e.g., "done", "taken").
- **Call Escalation (Telegram)**: For the Telegram bot, you can enable call escalation to notify a user more urgently if they don't respond.
- **State Persistence**: The bot uses a JSON database to keep track of reminder status, so it can resume after a restart.
- **Dockerized**: The application is fully containerized for easy deployment and management.
- **Zero User Setup**: Users don't need to do anything to set up the bot. All configuration is done on the server side.
- **Comprehensive Logging**: All bot activities are logged for easy monitoring and troubleshooting.

## Getting Started

### Prerequisites

- Node.js (v14 or later)
- Docker and Docker Compose (for containerized deployment)
- A Meta Business Account (for the WhatsApp bot)
- A Telegram account (for the Telegram bot)

### 1. Clone the Repository

```bash
git clone https://github.com/your-username/whatsapp-better.git
cd whatsapp-better
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configuration

Copy the example configuration file:

```bash
cp config.json.example config.json
```

Now, edit `config.json` to set up the bot(s) you want to use.

#### For the Telegram Bot

1.  **Create a Telegram Bot**:
    *   Open Telegram and search for the `@BotFather` user.
    *   Send the `/newbot` command and follow the instructions to create a bot.
    *   BotFather will give you a **bot token**.

2.  **Get Your Chat ID**:
    *   The bot needs to know which user(s) to send messages to. You can get a user's chat ID by running the following command:
        ```bash
        npm run get-chat-id YOUR_BOT_TOKEN
        ```
    *   Then, send a message to your bot. The chat ID will be printed in the console.

3.  **Update `config.json`**:
    *   Add your `botToken` and `targetUsers` to the `telegram` section of the config file.

#### For the WhatsApp Bot

1.  **Set up a Meta Business App**:
    *   Go to [Meta for Developers](https://developers.facebook.com/) and create a new "Business" app.
    *   Add the "WhatsApp" product to your app.

2.  **Get Your Credentials**:
    *   You will need a **Phone Number ID**, an **Access Token**, and a **Business Account ID**. You can find these in the "API Setup" section of your app's WhatsApp settings.
    *   For production, you should generate a permanent access token.

3.  **Update `config.json`**:
    *   Add your `accessToken`, `phoneNumberId`, and `businessAccountId` to the `whatsapp` section of the config file.
    *   You will also need to set up a webhook to receive incoming messages.

### 4. Running the Bot(s)

#### To run the Telegram bot:

```bash
npm run start:telegram
```

#### To run the WhatsApp bot:

```bash
npm start
```

## Deployment with Docker

The recommended way to run this application in production is with Docker.

1.  **Configure `config.json`**: Make sure your `config.json` is correctly set up for the bot(s) you want to run.
2.  **Build and Run with Docker Compose**:

    ```bash
    # Build and start the container in the background
    docker-compose up -d

    # To view the logs
    docker-compose logs -f

    # To stop the container
    docker-compose down
    ```

The Docker setup uses volumes to persist the database and logs.

## WhatsApp Webhook Setup

To receive messages and status updates from users, you need to set up a webhook for your WhatsApp bot.

### For Local Development (with ngrok)

1.  **Start your app**: `npm start`
2.  **Expose your local server with ngrok**:
    ```bash
    ngrok http 3000
    ```
3.  **Update `config.json`**: Copy the HTTPS URL from ngrok into the `webhookUrl` field in your `config.json`.
4.  **Configure the Webhook in Meta for Developers**:
    *   Go to your app's WhatsApp configuration page.
    *   Edit the webhook settings and provide your ngrok URL and a `verifyToken` (this should be a random string that you also add to your `config.json`).
    *   Subscribe to the `messages` and `message_status` fields.

### For Production

In a production environment, you should deploy the application to a server with a public IP address or a cloud service like Heroku, Railway, or AWS. The webhook URL will be your server's public URL.

## Project Structure

```
whatsapp-better/
├── telegram-bot/              # Telegram bot source code
├── whatsapp-bot/              # WhatsApp bot source code
├── data/                      # Persistent data (for Docker)
├── logs/                      # Log files (for Docker)
├── config.json                # Configuration file (ignored by git)
├── config.json.example        # Example configuration
├── db.json                    # Local database file
├── Dockerfile                 # Docker image definition
├── docker-compose.yml         # Docker Compose configuration
└── README.md                  # This file
```

## Troubleshooting

- **"Invalid OAuth access token" (WhatsApp)**: Your access token has likely expired. Generate a new one from the Meta for Developers portal.
- **"Webhook verification failed" (WhatsApp)**: Make sure your `verifyToken` in `config.json` matches the one you entered in the Meta for Developers portal. Also, ensure your webhook URL is correct and publicly accessible.
- **Bot not responding (Telegram)**: Check that your bot token is correct and that the bot is running. Check the logs for any errors.

## Security

- **Never commit your `config.json` file to Git.** This file contains sensitive API keys and tokens.
- Use environment variables to manage secrets in a production environment.

## License

BSD-2