# Simple Dockerfile for Railway / container deployments.

FROM node:20-alpine

# Create app directory
WORKDIR /usr/src/app

# Install dependencies first (for better layer caching)
COPY package.json ./
RUN npm install --only=production

# Copy application source
COPY server.js ./

# Expose the default port used by the app.
# Railway will still wire the actual port via the PORT env variable.
EXPOSE 3000

# Use Node.js to run the server.
CMD ["node", "server.js"]

