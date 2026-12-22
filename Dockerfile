# TradeBuddy backend. Built by docker/compose.yml; see docker/README.md.
# Secrets are never baked in: .env is excluded from the build context and passed at run time.

FROM node:24-bookworm-slim AS build
WORKDIR /app
# Chrome comes from Playwright in the runtime stage (also used by whatsapp-web.js): puppeteer has no linux-arm64 build.
ENV PUPPETEER_SKIP_DOWNLOAD=true PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY prisma ./prisma
# postinstall runs `prisma generate` for this platform.
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
# `npm run build` would also run `prisma migrate deploy`, which needs the database: that happens at container start.
RUN npx tsc -p tsconfig.json && node scripts/copyAssets.mjs

FROM node:24-bookworm-slim
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    WHATSAPP_WEB_CHROME_PATH=/usr/local/bin/chromium
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
# Dev dependencies stay: tsx runs the maintenance scripts (npm run seed:instruments) and pino-pretty formats
# non-production logs.
COPY --from=build /app/node_modules ./node_modules
# Chromium plus every system library it needs (Upstox auto-login, WhatsApp Web).
RUN npx playwright install --with-deps chromium \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s "$(find /ms-playwright -type f -name chrome -path '*chrome-linux*' | head -n 1)" /usr/local/bin/chromium \
  && /usr/local/bin/chromium --version
COPY package.json package-lock.json tsconfig.json ./
COPY prisma ./prisma
COPY scripts ./scripts
COPY src ./src
COPY --from=build /app/dist ./dist
EXPOSE 5000
# `migrate deploy` only applies committed migrations (never `migrate dev` on TimescaleDB).
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/server.js"]
