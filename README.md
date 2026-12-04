# TradeBuddy Backend - Stage 1 Options Radar

Live options intelligence backend for TradeBuddy, including market ingestion, deterministic analysis, opportunity ranking, lifecycle alerts, AI explanations, personalization, and performance tracking.

## Stack

- Node.js + TypeScript (ES Modules only, no CommonJS)
- Express.js
- PostgreSQL + Prisma ORM
- WebSocket (`ws`) for real-time market data
- Upstox as the broker/market-data provider

## Architecture

```
Route -> Controller -> Service -> Repository -> Prisma -> PostgreSQL
Service -> Integration (Upstox) -> Upstox REST API / WebSocket feed
```

Controllers are thin (no business logic, no Prisma). Services hold business logic and never
expose raw provider responses. Repositories only do database access. See `src/` for the full
folder layout: `controllers/`, `services/`, `repositories/`, `models/`, `routes/`,
`integrations/upstox/`, `middleware/`, `config/`, `utils/`, `websocket/`.

Every layer is plain exported functions (`export async function ...`) - no classes, no factory
objects, no DI container. A module gets its dependencies by importing the other modules it needs
directly (e.g. `import * as userRepository from "../repositories/user.repository.js"`), and calls
them as `userRepository.findByEmail(...)`. `config/database.ts` exports the single `prisma`
client instance that every repository imports.

## Getting started

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL, UPSTOX_* and JWT_SECRET
npm run prisma:migrate
npm run dev
```

The API listens on `PORT` (default `5000`) under `/api/v1`. A health check is available at
`GET /health`.

### Seeding instruments

Market data and the option chain require `Instrument` rows to exist first (they hold the
Upstox `instrument_key` used to request quotes and greeks). Seed the tracked underlyings
(NIFTY 50, BANK NIFTY, FINNIFTY and ~25 liquid F&O stocks) from Upstox's published instrument
master:

```bash
npm run seed:instruments
```

## Real-time market data flow

1. `integrations/upstox/upstox.websocket.ts` connects to the Upstox market-data-feed websocket
   and emits normalized `MarketTick`s on its exported `upstoxFeedEmitter`.
2. `server.ts` wires those ticks into `market.service.ts`, which keeps the latest tick per
   instrument in memory (`getCurrentTick`) and broadcasts them to connected frontend clients via
   `websocket/marketData.gateway.ts` (`ws://<host>/ws/market-data`).
3. Every `MARKET_SNAPSHOT_PERSIST_INTERVAL_MS` (default 15s), `market.service.ts`'s
   `persistCurrentSnapshots()` flushes the current in-memory state to the `MarketSnapshot` table
   as a periodic snapshot, instead of writing every single tick.

Upstox's live feed is protobuf-encoded in production; `decodeFeedMessage` in
`upstox.websocket.ts` is the single place to plug in a protobuf decoder against Upstox's
published `.proto` schema.

## Broker connection (Upstox OAuth)

- `GET /api/v1/connection/login-url` (auth required) returns the Upstox authorization URL, with
  the requesting user's id embedded in a short-lived signed `state` parameter.
- `GET /api/v1/connection/callback` is the OAuth redirect target (no auth header available at
  this point - the user is recovered from `state`), exchanges the code for an access token, and
  stores the `BrokerConnection`.
- `GET /api/v1/connection/status` / `DELETE /api/v1/connection` manage the stored connection.

## Portfolio

Holdings, orders and funds are fetched live from Upstox on every request (Upstox is the source
of truth - Phase 1 does not persist them). Positions are additionally cached locally in the
`Position` table after each fetch, for lightweight local reads.

Order execution is out of scope for Phase 1.

## Implemented Stage 1 services

- Live market and option-chain ingestion with historical snapshots and candles
- Market regime, strategy/leg generation, payoff, scoring, VIX and event-risk engines
- Continuous multi-asset Radar with WebSocket summaries, lifecycle changes and alerts
- User risk, strategy, market and notification preferences
- QuantPilot.AI explanations and grounded opportunity chat when configured
- Historical opportunity snapshots, outcome evaluation and performance analytics
- Administrator-controlled strategy, liquidity, expiry, VIX and scoring configuration

Remaining production work focuses on infrastructure hardening, calibrated historical validation,
durable per-user notifications, and additional restricted/high-risk strategies.

## Scripts

The complete market classification, strategy matching, payoff, scoring, personalization, and rejection rules are documented in [TradeBuddy Opportunity Rule Engine](docs/OPPORTUNITY_RULE_ENGINE.md).

| Command                     | Description                                   |
| ---------------------------- | ---------------------------------------------- |
| `npm run dev`                | Start the API with hot reload                  |
| `npm run build`               | Type-check and compile to `dist/`              |
| `npm start`                   | Run the compiled server                        |
| `npm run typecheck`           | Type-check without emitting                    |
| `npm test`                    | Run the test suite (Vitest)                    |
| `npm run prisma:migrate`      | Apply Prisma migrations in development         |
| `npm run prisma:studio`       | Open Prisma Studio                             |
| `npm run seed:instruments`    | Seed tracked instruments from Upstox           |

## Environment variables

See `.env.example`. All environment access goes through `src/config/env.ts` - never read
`process.env` directly elsewhere in the app.
