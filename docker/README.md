# TradeBuddy in Docker

Three containers, run from this folder (`tradeBuddy_Backend/docker`):

| Service | What | Host port (127.0.0.1 only) |
|---|---|---|
| `db` | PostgreSQL 18 + TimescaleDB 2.32.3, data in the `pgdata` volume | `DB_PORT` (5434) |
| `backend` | `node dist/server.js`; runs `prisma migrate deploy` first; `../storage` mounted at `/app/storage` | `BACKEND_PORT` (5050) |
| `panel` | nginx: the built panel + `/backend/*` (API and WebSockets) forwarded to `backend` | `PANEL_PORT` (8080) |

The panel repo must sit next to this one (`../../tradeBuddy_Panel`, or set `PANEL_DIR`). Secrets stay in the backend's
`.env` (passed at run time, never in an image); `DATABASE_URL` from it is replaced with the `db` service.

## First run (Mac)

```bash
cd tradeBuddy_Backend/docker
cp .env.example .env            # then set POSTGRES_PASSWORD (openssl rand -hex 24)
./dump-db.sh                    # dumps the database ../.env points at into backups/
docker compose build
./restore-db.sh backups/<name>.dump
docker compose -f compose.yml -f compose.quiet.yml up -d    # quiet: no Telegram/WhatsApp/auto-pilot/bulk downloads
open http://localhost:8080
```

Use quiet mode whenever another backend (the live server) is running: they share the central Upstox account
(~2,000 requests / 30 min) and the Telegram bot. The Upstox feed still connects, so test after market hours.

## Daily use

```bash
docker compose ps                         # health
docker compose logs -f backend            # logs
docker compose exec backend npm run seed:instruments   # maintenance scripts (stop nothing: the app's own sync waits)
docker compose exec db psql -U tradebuddy -d tradebuddy
git pull && docker compose up -d --build  # deploy a new version (backend restarts once)
```

## New server

1. Install Docker (`curl -fsSL https://get.docker.com | sh`), clone both repos side by side, copy the backend `.env`.
2. In the backend `.env`: `FRONTEND_URL`, `CORS_ORIGINS` and `UPSTOX_REDIRECT_URI` use the new domain
   (`https://<domain>/backend/api/v1/connection/callback`, also registered in the Upstox app).
3. `cp .env.example .env`, set `POSTGRES_PASSWORD`, `DB_MEMORY` / `DB_CPUS` for the machine.
4. Dump the old server: `./dump-db.sh` there (or copy a dump), put it in `backups/`, `docker compose build`,
   `./restore-db.sh backups/<name>.dump`.
5. Stop the old backend first (`pm2 stop tradebuddy-backend`): two live backends must never run at once.
6. `docker compose up -d` (no quiet file), then host nginx + Certbot: `location / { proxy_pass http://127.0.0.1:8080; }`
   with the WebSocket headers (`Upgrade`, `Connection "upgrade"`, `proxy_read_timeout 3600s`) and
   `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto $scheme;`.
   The panel container already gzips API answers; the host nginx passes them through as they are.

The backend runs with `NODE_ENV=production` (JSON logs at info level) whatever the backend `.env` says; quiet mode
switches it to development so sign-up codes go to the log. With `WHATSAPP_WEB_ENABLED=false`,
production refuses sign-up codes (nothing can send them): put `NODE_ENV=development` in docker/.env until WhatsApp is linked. Container logs are capped at 5 x 50 MB per service.

Undo / reset the database: `docker compose down` keeps data; `docker compose down -v` deletes the `pgdata` volume.
