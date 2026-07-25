FROM node:20-slim AS builder
WORKDIR /app
# Baileys (WhatsApp linked-device channel) pulls libsignal straight from GitHub,
# and npm records it in the lockfile as git+ssh. node:*-slim ships no git, and
# there is no SSH key in the build, so install git and rewrite that URL to HTTPS
# or `npm ci` fails here.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && git config --global url."https://github.com/".insteadOf ssh://git@github.com/
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src/ ./src/
RUN npm run build

FROM node:20-slim
WORKDIR /app
# All CAO users + locations are on Eastern Time. Run the container in ET so
# Date getters (getDate/getHours/getMonth) resolve to business-day semantics.
ENV TZ=America/New_York
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
    libdrm2 libdbus-1-3 libxkbcommon0 libxcomposite1 libxdamage1 \
    libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 \
    libcairo2 libatspi2.0-0 libx11-6 libx11-xcb1 libxcb1 libxext6 \
    fonts-liberation ca-certificates wget git \
  && rm -rf /var/lib/apt/lists/*
# Same libsignal git+ssh rewrite as the builder stage (see comment there).
RUN git config --global url."https://github.com/".insteadOf ssh://git@github.com/
COPY package*.json ./
RUN npm ci --omit=dev
RUN npx playwright install chromium
COPY --from=builder /app/dist ./dist
COPY public/ ./public/
RUN mkdir -p /app/tokens
VOLUME ["/app/tokens"]
EXPOSE 3100
CMD ["node", "dist/server.js"]
