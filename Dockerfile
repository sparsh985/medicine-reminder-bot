FROM node:18-alpine

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install all dependencies (including dev dependencies for lowdb compatibility)
# Use npm install if package-lock.json is missing or corrupted
RUN npm install || npm ci

# Copy application files
COPY telegram-bot/ ./telegram-bot/
COPY config.json.example ./config.json.example

# Create directory for config and data
RUN mkdir -p /app/data

# Expose any ports if needed (currently not used, but good practice)
EXPOSE 3000

# Set environment to production
ENV NODE_ENV=production

# Run the Telegram bot
CMD ["node", "telegram-bot/telegram-bot.js"]

