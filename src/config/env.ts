import { config } from "dotenv";

config();

function requireEnv(key: string): string {
  const value = process.env[key];

  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }

  return value;
}

function optionalEnv(key: string, fallback: string): string {
  return process.env[key] ?? fallback;
}

export const env = {
  nodeEnv: optionalEnv("NODE_ENV", "development"),
  port: Number(optionalEnv("PORT", "5000")),
  isProduction: optionalEnv("NODE_ENV", "development") === "production",

  // Where the browser gets sent back to after a broker OAuth round trip
  // (Upstox redirects to us, we redirect on to the SPA) - never the API's
  // own origin, or the user is left staring at a raw JSON response.
  // Trailing slashes are stripped because callers append "/path" - a
  // FRONTEND_URL of "http://host:5173/" otherwise produced "//onboarding/...",
  // which matches no frontend route and bounced the user to /login.
  frontendUrl: optionalEnv("FRONTEND_URL", "http://localhost:5173").replace(/\/+$/, ""),

  // Outgoing email (password reset links). SMTP_URL is any SMTP server, e.g.
  // smtps://user:app-password@smtp.gmail.com:465 or smtp://user:pass@email-smtp.ap-south-1.amazonaws.com:587.
  // Unset: in development the email is written to the server log instead; in production it can't be sent.
  mail: {
    smtpUrl: optionalEnv("SMTP_URL", ""),
    /** Sender, e.g. "TradeBuddy <no-reply@yourdomain.com>". Blank = the SMTP login (when it is an address). */
    from: optionalEnv("MAIL_FROM", ""),
  },

  // Sign-up codes go out on WhatsApp from a linked WhatsApp account, through whatsapp-web.js (WhatsApp Web running in
  // a headless Chrome inside this server) - no SMS gateway and no Meta Cloud API. Link the account once by scanning
  // the QR code (Admin > WhatsApp, or the server log); the login is kept in WHATSAPP_WEB_SESSION_DIR.
  // Off: in development the code is written to the server log instead; in production sign-up can't send it.
  whatsapp: {
    enabled: optionalEnv("WHATSAPP_WEB_ENABLED", "false") === "true",
    /** Where the linked login is kept (holds the account's credentials - keep it private, out of git). */
    sessionDir: optionalEnv("WHATSAPP_WEB_SESSION_DIR", "storage/whatsapp-web"),
    /** Chrome/Chromium to drive. Blank = the one Puppeteer installed (npx puppeteer browsers install chrome). */
    chromePath: optionalEnv("WHATSAPP_WEB_CHROME_PATH", ""),
    /** false opens a visible browser window (debugging only). */
    headless: optionalEnv("WHATSAPP_WEB_HEADLESS", "true") !== "false",
  },

  // Browser origins allowed to call the API: the production site, FRONTEND_URL, local dev, plus any in
  // CORS_ORIGINS (comma-separated). Trailing slashes are dropped - a browser's Origin header never has one.
  corsOrigins: [
    ...new Set(
      [
        "https://tradebuddy.techrabbit.io",
        optionalEnv("FRONTEND_URL", "http://localhost:5173"),
        "http://localhost:5173",
        // Vite moves to 5174 when 5173 is already taken (e.g. a second frontend running).
        "http://localhost:5174",
        "http://localhost:4173",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:5174",
        // Team machine on the office LAN running the frontend dev server against this API.
        "http://192.168.1.3:5173",
        ...optionalEnv("CORS_ORIGINS", "").split(","),
      ]
        .map((origin) => origin.trim().replace(/\/+$/, ""))
        .filter(Boolean)
    ),
  ],

  databaseUrl: requireEnv("DATABASE_URL"),

  upstox: {
    /**
     * The morning Access Token Requests (08:00/08:30/08:45/09:00 IST) that make Upstox push an approval prompt to every
     * connected user. Off by default - users renew through the Telegram auto-login or by reconnecting. "true" brings
     * the daily approval prompts back.
     */
    tokenRequestsEnabled: optionalEnv("UPSTOX_TOKEN_REQUESTS_ENABLED", "false") === "true",
    apiBaseUrl: optionalEnv("UPSTOX_API_BASE_URL", "https://api.upstox.com/v2"),
    v3ApiBaseUrl: optionalEnv("UPSTOX_V3_API_BASE_URL", "https://api.upstox.com/v3"),
    wsFeedAuthorizeUrl: optionalEnv(
      "UPSTOX_WS_FEED_AUTHORIZE_URL",
      "https://api.upstox.com/v3/feed/market-data-feed/authorize"
    ),
    clientId: optionalEnv("UPSTOX_CLIENT_ID", ""),
    clientSecret: optionalEnv("UPSTOX_CLIENT_SECRET", ""),
    redirectUri: optionalEnv("UPSTOX_REDIRECT_URI", ""),
  },

  jwt: {
    secret: optionalEnv("JWT_SECRET", "dev-secret"),
    expiresIn: optionalEnv("JWT_EXPIRES_IN", "7d"),
  },

  // 1-minute history: every reader works on minute series (findMinuteSeries).
  marketSnapshotPersistIntervalMs: Number(
    optionalEnv("MARKET_SNAPSHOT_PERSIST_INTERVAL_MS", "60000")
  ),

  // Raw ticks, one gzipped JSON-lines file per IST day - the history a tick-level (scalper) entry rule is
  // validated on before it's ever used. UNDERLYING = indices and stocks; ALL adds every option tick (~10x the
  // size); OFF records nothing. See tickRecorder.service.ts.
  tickRecording: {
    mode: optionalEnv("TICK_RECORDING", "UNDERLYING").toUpperCase() as "UNDERLYING" | "ALL" | "OFF",
    dir: optionalEnv("TICK_RECORDING_DIR", "storage/ticks"),
    flushIntervalMs: Number(optionalEnv("TICK_RECORDING_FLUSH_MS", "5000")),
  },

  // Snapshot history older than dbRetentionDays moves from Postgres to
  // gzipped JSON-lines files (one per IST day) - see snapshotArchive.service.ts.
  snapshotArchive: {
    dir: optionalEnv("SNAPSHOT_ARCHIVE_DIR", "storage/snapshot-archive"),
    /** Days of snapshots kept in Postgres; older days live only in the JSON archive. */
    dbRetentionDays: Number(optionalEnv("MARKET_SNAPSHOT_DB_RETENTION_DAYS", "2")),
    /** Oldest days archived per run - bounds one run's time and DB load. */
    maxDaysPerRun: Number(optionalEnv("SNAPSHOT_ARCHIVE_MAX_DAYS_PER_RUN", "3")),
    /** Daily run time, IST (24h HH:MM) - after the 15:30 close. */
    dailyAt: optionalEnv("SNAPSHOT_ARCHIVE_DAILY_AT", "16:00"),
  },

  // RadarAlert and PredictionChangeLog rows older than dbRetentionDays move to gzipped JSON-lines files -
  // the app only reads their newest rows. See logArchive.service.ts.
  logArchive: {
    dir: optionalEnv("LOG_ARCHIVE_DIR", "storage/log-archive"),
    /** Days of rows kept in Postgres; older rows live only in the files. */
    dbRetentionDays: Number(optionalEnv("LOG_ARCHIVE_DB_RETENTION_DAYS", "30")),
    /** Rows per file. */
    batchSize: Number(optionalEnv("LOG_ARCHIVE_BATCH_SIZE", "10000")),
    /** Batches per table per run - a bigger backlog continues on the next minute's check. */
    maxBatchesPerRun: Number(optionalEnv("LOG_ARCHIVE_MAX_BATCHES_PER_RUN", "10")),
    /** Daily run time, IST (24h HH:MM) - after the 16:00 snapshot archive. */
    dailyAt: optionalEnv("LOG_ARCHIVE_DAILY_AT", "16:30"),
  },

  // Daily option closing quotes (OptionDailyQuote) - recent days in Postgres, older months in gzipped JSON files.
  // See optionHistory.service.ts.
  optionHistory: {
    dir: optionalEnv("OPTION_HISTORY_DIR", "storage/option-history"),
    /** Days of daily quotes kept in Postgres; older ones live only in the JSON files. */
    dbRetentionDays: Number(optionalEnv("OPTION_HISTORY_DB_RETENTION_DAYS", "90")),
    /** Strikes kept: within this fraction of the underlying (0.1 = ±10%) - far strikes rarely trade and backtests never use them. */
    strikeBand: Number(optionalEnv("OPTION_HISTORY_STRIKE_BAND", "0.1")),
    /** Daily build time, IST (24h HH:MM) - after the 15:30 close and before the snapshot archive moves minutes out. */
    dailyAt: optionalEnv("OPTION_HISTORY_DAILY_AT", "15:45"),
  },

  // Derivative minute history from Upstox into the Candle table - see marketDataStore/derivativeHistory.service.ts.
  // Expired contracts (Upstox Plus; back to Oct 2024 as of 2026-12-10) are backfilled overnight; each trading day's live contracts
  // are captured after the close, so the stored history keeps growing past Upstox's own window.
  derivativeHistory: {
    enabled: optionalEnv("DERIVATIVE_HISTORY_ENABLED", "true") === "true",
    /** Index underlyings whose OPTIONS are stored (spot instrument keys). Futures are stored for every futures underlying. */
    optionUnderlyings: optionalEnv("DERIVATIVE_HISTORY_OPTION_UNDERLYINGS", "NIFTY=NSE_INDEX|Nifty 50,BANKNIFTY=NSE_INDEX|Nifty Bank,FINNIFTY=NSE_INDEX|Nifty Fin Service,SENSEX=BSE_INDEX|SENSEX,MIDCPNIFTY=NSE_INDEX|NIFTY MID SELECT,BANKEX=BSE_INDEX|BANKEX")
      .split(",").map((pair) => pair.trim()).filter(Boolean).map((pair) => {
        const [symbol, key] = pair.split("=");
        return { symbol: symbol.trim(), key: (key ?? "").trim() };
      }).filter((u) => u.symbol && u.key),
    /** Stocks (every active EQUITY instrument): daily since 2000 + 1-minute since 2022, and their expired options. */
    stocks: optionalEnv("DERIVATIVE_HISTORY_STOCKS", "true") !== "false",
    /** Calendar days of 1-minute history per expired STOCK option (monthly only), ending on expiry; 0 = no stock options. */
    stockOptionDays: Number(optionalEnv("DERIVATIVE_HISTORY_STOCK_OPTION_DAYS", "7")),
    /** Option strikes kept: within this fraction beyond the underlying's high/low over the window (0.02 = 2%). */
    strikeBand: Number(optionalEnv("DERIVATIVE_HISTORY_STRIKE_BAND", "0.02")),
    /** Calendar days of 1-minute history per expired option: weekly contracts / monthly contracts (ending on expiry). */
    weeklyOptionDays: Number(optionalEnv("DERIVATIVE_HISTORY_WEEKLY_OPTION_DAYS", "7")),
    monthlyOptionDays: Number(optionalEnv("DERIVATIVE_HISTORY_MONTHLY_OPTION_DAYS", "21")),
    /** Calendar days of 5-minute history per expired futures contract (its whole ~3-month life). */
    futureDays: Number(optionalEnv("DERIVATIVE_HISTORY_FUTURE_DAYS", "95")),
    /** Live capture: how many of the nearest option expiries per index are stored each day. */
    liveOptionExpiries: Number(optionalEnv("DERIVATIVE_HISTORY_LIVE_OPTION_EXPIRIES", "2")),
    /** Upstox requests per nightly backfill run (their limit is 2,000 per 30 minutes; the paced client stays under it). */
    maxRequestsPerRun: Number(optionalEnv("DERIVATIVE_HISTORY_MAX_REQUESTS_PER_RUN", "1500")),
    /** Pause between Upstox requests (ms) - ~66/min keeps under 2,000 per 30 minutes. */
    pauseMs: Number(optionalEnv("DERIVATIVE_HISTORY_PAUSE_MS", "950")),
    /** Daily live capture (after the close) and nightly expired backfill, IST HH:MM. */
    captureAt: optionalEnv("DERIVATIVE_HISTORY_CAPTURE_AT", "15:50"),
    /** After the 18:30 strategy validation; runs (paced, resumable) until done or midnight, then continues the next evening. */
    backfillAt: optionalEnv("DERIVATIVE_HISTORY_BACKFILL_AT", "20:00"),
  },

  // Database size guard - see marketDataStore/storageGuard.service.ts. Above maxSizeGb (space really used), the oldest
  // intraday option / futures / stock candles move to gzipped monthly files (storage/candle-archive) until under
  // targetSizeGb. Also checked every few hundred requests during a backfill, which stops when the disk gets low.
  storageGuard: {
    maxSizeGb: Number(optionalEnv("DB_MAX_SIZE_GB", "60")),
    targetSizeGb: Number(optionalEnv("DB_TARGET_SIZE_GB", "50")),
    /** Warn when the disk holding the project has less than this free. */
    minFreeDiskGb: Number(optionalEnv("MIN_FREE_DISK_GB", "15")),
    archiveDir: optionalEnv("CANDLE_ARCHIVE_DIR", "storage/candle-archive"),
    dailyAt: optionalEnv("STORAGE_GUARD_DAILY_AT", "17:00"),
  },

  // Locked-trade monitoring (trackedTrade.service.ts). One shared pass over
  // every active lock reads the in-memory tick cache - no per-user polling.
  /** External alert channels. The Telegram bot's token enables the Telegram channel for every user who sets a chat id. */
  notifications: {
    telegramBotToken: optionalEnv("TELEGRAM_BOT_TOKEN", "") || null,
    /** The bot's @username without the @ - builds the t.me/<bot>?start=<code> link that ties a chat to a user. */
    telegramBotUsername: optionalEnv("TELEGRAM_BOT_USERNAME", "").replace(/^@/, ""),
    /**
     * Account, billing and trade messages to the user (notifications/userNotifier.ts): by email (SMTP_URL) and on
     * WhatsApp (the linked whatsapp-web.js account, to the user's verified number). Each can be switched off.
     */
    email: optionalEnv("NOTIFY_EMAIL", "true") !== "false",
    whatsapp: optionalEnv("NOTIFY_WHATSAPP", "true") !== "false",
    /** A message for every recorded buy / sell (auto-pilot ones too). Off when that is too chatty. */
    tradeConfirmations: optionalEnv("NOTIFY_TRADE_CONFIRMATIONS", "true") !== "false",
  },
  /**
   * Morning Upstox login over Telegram (upstoxAutoLogin.service.ts). Off unless UPSTOX_AUTO_LOGIN_ENABLED=true -
   * it long-polls the Telegram bot, so run it on exactly one server instance per bot token.
   */
  upstoxAutoLogin: {
    enabled: optionalEnv("UPSTOX_AUTO_LOGIN_ENABLED", "false") === "true",
    /** IST weekday time the login starts. Before 08:00 so the Access Token Request job finds a fresh token and stays quiet. */
    at: optionalEnv("UPSTOX_AUTO_LOGIN_AT", "07:45"),
    /** How long the bot waits for the OTP before giving up (the OAuth state itself lasts 10 minutes). */
    otpTimeoutMs: Number(optionalEnv("UPSTOX_AUTO_LOGIN_OTP_TIMEOUT_MS", String(5 * 60_000))),
    /** false shows the browser - for checking the login page selectors locally. */
    headless: optionalEnv("UPSTOX_AUTO_LOGIN_HEADLESS", "true") !== "false",
    /** 32 bytes as 64 hex chars or base64 - encrypts stored mobile numbers and PINs. Required to save credentials. */
    credentialsKey: optionalEnv("CREDENTIALS_ENCRYPTION_KEY", ""),
  },
  lockedTrades: {
    monitorIntervalMs: Number(optionalEnv("LOCKED_TRADE_MONITOR_INTERVAL_MS", "15000")),
    /** History sample per active trade at most this often (state changes are always recorded). */
    sampleIntervalMs: Number(optionalEnv("LOCKED_TRADE_SAMPLE_INTERVAL_MS", "300000")),
    /** Unchanged trades are still written at least this often so "last updated" stays honest. */
    heartbeatWriteMs: Number(optionalEnv("LOCKED_TRADE_HEARTBEAT_WRITE_MS", "60000")),
    /** Active locks per user - a guard against runaway clients, not a product limit. */
    /** 0 = unlimited. */
    maxActivePerUser: Number(optionalEnv("LOCKED_TRADE_MAX_ACTIVE_PER_USER", "50")),
  },

  /**
   * Signal-quality rules (services/signalQuality.ts): show users only the signals the research supports. Every rule
   * has an on/off switch (SQ_*_ENABLED, "false" = the old behaviour) and its thresholds here - never hard-coded.
   * The research these came from used MODEL option prices (Black-Scholes); the Radar's own signal log (real quotes)
   * is the forward check, and the thresholds are to be re-tuned on it only with a holdout period kept back.
   */
  signalQuality: {
    // A0 - Midday momentum BUYs shown to users. Off since 30 Dec 2026 (owner), with the auto-pilot switch above; hidden
    // signals are still logged and followed for comparison.
    momentumSignals: optionalEnv("SQ_MOMENTUM_SIGNALS_ENABLED", "false") === "true",
    // A1 - Gap fade: calls only (puts: 29% win, PF 1.42, range of the average trade includes 0).
    gapFadeCallsOnly: optionalEnv("SQ_GAP_FADE_CALLS_ONLY_ENABLED", "true") === "true",
    // A2 - Midday momentum: puts always; calls only when today's verdict is STRONG (reward : risk >= this).
    momentumCallsStrongOnly: optionalEnv("SQ_MOMENTUM_CALLS_STRONG_ONLY_ENABLED", "true") === "true",
    momentumCallMinRewardRisk: Number(optionalEnv("SQ_MOMENTUM_CALL_MIN_RR", "2")),
    // A3 - Indicator mode: only when the prediction engine agrees (CE = UP, PE = DOWN), reading at most this old.
    indicatorRequiresPrediction: optionalEnv("SQ_INDICATOR_REQUIRES_PREDICTION_ENABLED", "true") === "true",
    indicatorPredictionMaxAgeSec: Number(optionalEnv("SQ_INDICATOR_PREDICTION_MAX_AGE_SEC", "900")),
    // A4 - Gap fade off (not just a warning) on a day with an India HIGH-impact event in the session.
    gapFadeBlockOnEventDays: optionalEnv("SQ_GAP_FADE_BLOCK_EVENT_DAYS_ENABLED", "true") === "true",
    // A5 - One signal only: the best now (verdict, then reward : risk, then evidence); never two at once.
    oneSignalOnly: optionalEnv("SQ_ONE_SIGNAL_ONLY_ENABLED", "true") === "true",
    // A5 narrow alternative - no second index bet on the same direction (a NIFTY put and a SENSEX put together) while
    // the first is shown or still open in the signal log. Off by default (2026-12-07 backtest study).
    noDuplicateIndexBet: optionalEnv("SQ_NO_DUPLICATE_INDEX_BET_ENABLED", "false") === "true",
    // B1 - Hide when the option's spread (ask - bid) / ask is above this % (was a fixed 4%).
    spreadGate: optionalEnv("SQ_SPREAD_GATE_ENABLED", "true") === "true",
    spreadMaxPercent: Number(optionalEnv("SQ_SPREAD_MAX_PERCENT", "2")),
    // B2 - Live ask above the signal price + this % = PRICE MOVED: setup no longer valid, can't be locked.
    chaseGate: optionalEnv("SQ_CHASE_GATE_ENABLED", "true") === "true",
    maxChasePercent: Number(optionalEnv("SQ_MAX_CHASE_PERCENT", "3")),
    // B3 - A ready signal whose price is older than this = STALE: can't be locked until it refreshes.
    freshnessGate: optionalEnv("SQ_FRESHNESS_GATE_ENABLED", "true") === "true",
    readyMaxAgeSec: Number(optionalEnv("SQ_READY_MAX_AGE_SEC", "60")),
    // B4 - Radar setups are DECAYING once this share of the expected move is travelled (was 0.7; off = 0.7).
    earlyDecay: optionalEnv("SQ_EARLY_DECAY_ENABLED", "true") === "true",
    decayThreshold: Number(optionalEnv("SQ_DECAY_THRESHOLD", "0.5")),
    // B5 - Radar READY also needs a proven backtest EDGE verdict for the strategy (as Auto-Pilot requires).
    radarRequiresEdge: optionalEnv("SQ_RADAR_REQUIRES_EDGE_ENABLED", "true") === "true",
    // B6 - existing guards, now configurable: cheapest premium shown, index tick age.
    minPremium: Number(optionalEnv("SQ_MIN_PREMIUM", "20")),
    maxTickAgeSec: Number(optionalEnv("SQ_MAX_TICK_AGE_SEC", "120")),
    // C1 - Multi-leg Radar strategies: research / advanced only (no buy action).
    multiLegResearchOnly: optionalEnv("SQ_MULTI_LEG_RESEARCH_ONLY_ENABLED", "true") === "true",
    // C2 / C3 / C4 - Futures: no recommendations at all; no SELL; INSUFFICIENT_CAPITAL (a size note, not a hold) below the minimum capital.
    futuresHideRecommendations: optionalEnv("SQ_FUTURES_HIDE_RECOMMENDATIONS_ENABLED", "true") === "true",
    futuresHideSell: optionalEnv("SQ_FUTURES_HIDE_SELL_ENABLED", "true") === "true",
    futuresCapitalGate: optionalEnv("SQ_FUTURES_CAPITAL_GATE_ENABLED", "true") === "true",
    // D3 - After a lock, no red / exit alerts while the loss is only the entry spread (ask - bid at lock).
    spreadGraceAlerts: optionalEnv("SQ_SPREAD_GRACE_ALERTS_ENABLED", "true") === "true",
    // E2 - Record signals a rule hid (with the reason) and follow them like shown ones, to compare outcomes.
    logHiddenSignals: optionalEnv("SQ_LOG_HIDDEN_SIGNALS_ENABLED", "true") === "true",
  },

  /**
   * Paper auto-pilot (§4/§7 PAPER mode only - never places broker orders).
   * Master kill switch: OFF unless AUTO_PILOT_ENABLED=true, so the worker never
   * runs and no account is touched until it is explicitly turned on. Even then it
   * acts only for users who opted in (tradeAlertPrefs.autoPilotEnabled).
   */
  validation: {
    /**
     * Central validation gate on live recommendations: ENFORCE (default since V2.4) | TODAY | LABEL | OFF - see validationGate.ts.
     * ENFORCE: no unvalidated strategy is actionable (READY, BUY alert, auto-pilot radar buy). Rollback: LABEL.
     * TODAY: past evidence does not hold a setup; READY only while it is in profit after charges today (options, todayGate.ts) or once every live check passes (futures).
     */
    gateMode: optionalEnv("VALIDATION_GATE", "ENFORCE"),
    /**
     * V2.4: explicitly experimental PAPER trades (auto-pilot experiments, 1 lot, paper only, never shown as a
     * recommendation or alerted) may still run under ENFORCE, labelled EXPERIMENTAL_PAPER. false = ENFORCE blocks them too.
     */
    experimentPaper: optionalEnv("VALIDATION_EXPERIMENT_PAPER", "true") === "true",
  },
  scoring: {
    /** V2.3 OPT-01: LEGACY (default) or NORMALIZED_RESEARCH (normalised options score gates READY / WATCH at research cut-offs). */
    optionsScoreMode: optionalEnv("OPTIONS_SCORE_MODE", "LEGACY"),
  },
  /**
   * Options engine v2 switches (2026-12-14, optionsEvidencePolicy.ts). All OFF by default: production behaviour is unchanged
   * until an administrator sets them. Rollback = unset / the default value.
   */
  optionsV2: {
    /** MODELLED (default): EDGE = Black-Scholes walk-forward verdict. REAL_CONFIRMED: EDGE also needs real option-price evidence (OptionRealEvidence) - can only remove strategies, never add. */
    evidenceSource: optionalEnv("OPTIONS_EVIDENCE_SOURCE", "MODELLED"),
    /** OFF (default) | ENFORCE: strategies that lost on real option prices are research-only - not offered, not proven, not auto-traded. */
    strategyPolicy: optionalEnv("OPTIONS_STRATEGY_POLICY", "OFF"),
    /** OFF (default) | ON: options setups that fit the trade type (strategyPlaybook.ts) are also tried, listed first and labelled. Never skips a live check. */
    playbook: optionalEnv("OPTIONS_PLAYBOOK", "OFF").trim().toUpperCase(),
  },
  autoPilot: {
    enabled: optionalEnv("AUTO_PILOT_ENABLED", "false") === "true",
    intervalMs: Number(optionalEnv("AUTO_PILOT_INTERVAL_MS", "15000")),
    /** Default cap on concurrent auto-managed paper positions per user; 0 = unlimited (default). */
    maxPositionsPerUser: Number(optionalEnv("AUTO_PILOT_MAX_POSITIONS", "0")),
    /**
     * Buy only strategies whose latest stored backtest verdict is EDGE (StrategyVerdict). On by default: the
     * walk-forward found no out-of-sample profit after costs for most strategies, and auto-pilot lost buying them.
     */
    requireProvenEdge: optionalEnv("AUTO_PILOT_REQUIRE_PROVEN_EDGE", "true") === "true",
    /** Buy only in the direction the symbol and the market (NIFTY) are both moving today (autoPilot.trendAllows). */
    requireTrend: optionalEnv("AUTO_PILOT_REQUIRE_TREND", "true") === "true",
    /**
     * Buy only when the radar's prediction and the TradingView indicators both point the strategy's way
     * (autoPilot.signalsAgree) - and only once TA_INDICATORS has a validated weight > 0 (autoPilot.indicatorGateOn).
     */
    requireIndicators: optionalEnv("AUTO_PILOT_REQUIRE_INDICATORS", "true") === "true",
    /** Most accounts that may hold auto-pilot positions on the same underlying at once; 0 = unlimited (default). */
    maxAccountsPerSymbol: Number(optionalEnv("AUTO_PILOT_MAX_ACCOUNTS_PER_SYMBOL", "0")),
    /** Most items on one account's watchlist (watchlist.service.ts); 0 = unlimited. */
    maxWatchlistItems: Number(optionalEnv("WATCHLIST_MAX_ITEMS", "100")),
    /** Most watchlist items auto-pilot keeps per account (planAutoWatch); 0 = unlimited. */
    maxAutoWatch: Number(optionalEnv("AUTO_PILOT_MAX_AUTO_WATCH", "0")),
    /** Day's loss (realized + open) that pauses a user's buying until the next session: % of accountCapital ... */
    dailyLossPercent: Number(optionalEnv("AUTO_PILOT_DAILY_LOSS_PERCENT", "2")),
    /**
     * V2.3 AP-07/08 circuit breakers (circuitBreaker.ts): ENFORCE blocks new entries in a tripped scope (account,
     * strategy, instrument, global) - open positions keep their protection and exits; OBSERVE only logs; OFF skips.
     * Thresholds are operational safety assumptions (RESEARCH_PENDING), overridable with CIRCUIT_BREAKER_LIMITS_JSON.
     */
    circuitBreakers: (["ENFORCE", "OBSERVE", "OFF"].includes(optionalEnv("AUTO_PILOT_CIRCUIT_BREAKERS", "ENFORCE")) ? optionalEnv("AUTO_PILOT_CIRCUIT_BREAKERS", "ENFORCE") : "ENFORCE") as "ENFORCE" | "OBSERVE" | "OFF",
    circuitBreakerLimitsJson: optionalEnv("CIRCUIT_BREAKER_LIMITS_JSON", ""),
    /** Administrator emergency stop: no new auto-pilot entries of any kind (exits continue). */
    emergencyStop: optionalEnv("AUTO_PILOT_EMERGENCY_STOP", "false") === "true",
    /** V2.3 AP-02 duplicate-signal protection: one entry per market-opportunity identity (rollback: false). */
    /** V2.3 AP-01/08: log the entries a suspended strategy would take as hidden SHADOW_PAPER rows (no user P&L). Rollback: false. */
    shadowTrack: optionalEnv("AUTO_PILOT_SHADOW_TRACK", "true") === "true",
    duplicateSignalGuard: optionalEnv("AUTO_PILOT_DUPLICATE_SIGNAL_GUARD", "true") === "true",
    /**
     * GAP_FADE paper experiment (autoPilot.gapFadeSignal): trader types it runs for (empty = off) and the indices it
     * trades. A year of 5-minute data (Nov 2025 - Oct 2026) had it profitable in both halves on NIFTY, BANKNIFTY and
     * SENSEX (t 0.8 / 1.0 / 1.4) - consistent, not yet proven on any one index. BANKNIFTY is left out of the default
     * (A6, 7 Dec 2026) to match momentum / indicator and the Radar: it has monthly expiries only, so the "next expiry"
     * ATM option is a different, slower contract than the weekly one the NIFTY / SENSEX numbers describe, and the
     * Radar's published record is NIFTY + SENSEX only. Add it back with AUTO_PILOT_GAP_FADE_SYMBOLS if wanted.
     */
    gapFadeTraderTypes: optionalEnv("AUTO_PILOT_GAP_FADE_TRADER_TYPES", "INTRADAY_TRADER,OPTIONS_TRADER").split(",").map((s) => s.trim()).filter(Boolean),
    gapFadeSymbols: optionalEnv("AUTO_PILOT_GAP_FADE_SYMBOLS", "NIFTY,SENSEX").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    /**
     * MIDDAY_MOMENTUM paper experiment (autoPilot.middayMomentumSignal): trader types it runs for (empty = off) and the
     * indices it trades. 517 sessions of 5-minute data (Oct 2024 - Oct 2026): NIFTY t 1.87, SENSEX t 1.90, positive
     * in both halves; BANKNIFTY lost (monthly-only expiry) and is not in the default.
     * Off by default since 30 Dec 2026 (owner): those numbers are on model premiums. Live paper trades 21-28 Dec made
     * -10,203 over 26 trades (average win 583, average loss 1,722, 58% won). Positions already open still exit by the
     * rule. Turn on with AUTO_PILOT_MOMENTUM_TRADER_TYPES=INTRADAY_TRADER,OPTIONS_TRADER.
     */
    momentumTraderTypes: optionalEnv("AUTO_PILOT_MOMENTUM_TRADER_TYPES", "").split(",").map((s) => s.trim()).filter(Boolean),
    momentumSymbols: optionalEnv("AUTO_PILOT_MOMENTUM_SYMBOLS", "NIFTY,SENSEX").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    /** Indices INDICATOR-mode accounts trade (autoPilot.indicatorEntrySignal); BANKNIFTY lost in the test and is not in the default. */
    indicatorSymbols: optionalEnv("AUTO_PILOT_INDICATOR_SYMBOLS", "NIFTY,SENSEX").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),
    /** false = no daily loss pause at all. */
    dailyLossLimitEnabled: optionalEnv("AUTO_PILOT_DAILY_LOSS_LIMIT", "true") === "true",
    /** ... or this many rupees when the user has not set a capital. */
    dailyLossRupees: Number(optionalEnv("AUTO_PILOT_DAILY_LOSS_RUPEES", "5000")),
  },

  // Nightly walk-forward backtest of every strategy over every symbol; verdicts saved to StrategyVerdict.
  strategyValidation: {
    dailyAt: optionalEnv("STRATEGY_VALIDATION_DAILY_AT", "18:30"),
  },

  /**
   * Autonomous end-of-day report (§11/§12). OFF unless EOD_REPORT_ENABLED=true.
   * When on, a server-side job generates, persists and delivers each opted-in
   * user's report after the close - no one has to open the app. Read-only on
   * trades (it reports; it never trades). Delivery is best-effort per channel.
   */
  eodReport: {
    enabled: optionalEnv("EOD_REPORT_ENABLED", "false") === "true",
    /** IST time of day to run (default 16:00, after the 15:30 close + settle window). */
    istHour: Number(optionalEnv("EOD_REPORT_IST_HOUR", "16")),
    istMinute: Number(optionalEnv("EOD_REPORT_IST_MINUTE", "0")),
    /** Where the generated markdown reports are saved. */
    dir: optionalEnv("EOD_REPORT_DIR", "storage/reports"),
  },

  safeMode: {
    /**
     * How long the data/feed must stay clean before safe mode steps down one level (anti-flap).
     * After a restart the feed is briefly stale, which trips SAFE; this is how fast it recovers.
     * Default 2 min (so a restart blocks READY for ~4 min, not ~20). Raise for stricter anti-flap;
     * set very low to make it recover almost immediately once data is clean again.
     */
    recoveryMs: Number(optionalEnv("SAFE_MODE_RECOVERY_MS", "120000")),
  },

  // Default 24h: contracts expire and new ones list regularly, but not
  // fast enough to warrant re-downloading Upstox's full instrument master
  // more often than that.
  instrumentSyncIntervalMs: Number(
    optionalEnv("INSTRUMENT_SYNC_INTERVAL_MS", String(24 * 60 * 60 * 1000))
  ),

  economicCalendar: {
    apiBaseUrl: optionalEnv("ECONOMIC_CALENDAR_API_BASE_URL", "https://economic-calendar.tradingview.com"),
    syncIntervalMs: Number(optionalEnv("ECONOMIC_CALENDAR_SYNC_INTERVAL_MS", String(12 * 60 * 60 * 1000))),
    lookAheadDays: Number(optionalEnv("ECONOMIC_CALENDAR_LOOKAHEAD_DAYS", "30")),
    /** Past events backfilled once per process start - the history event moves are measured against (§22). */
    lookBackDays: Number(optionalEnv("ECONOMIC_CALENDAR_LOOKBACK_DAYS", "730")),
  },

  // QuantPilot.AI (Phase 5) - explains already-computed opportunities and
  // answers grounded follow-up questions about them in plain English via
  // OpenAI (see llmProvider.service.ts). The key and model are set in Admin >
  // AI settings (aiSettings.service.ts); these are only used while no key is
  // saved there.
  openai: {
    apiKey: optionalEnv("OPENAI_API_KEY", ""),
    model: optionalEnv("OPENAI_MODEL", "gpt-4o-mini"),
  },

  // Strategy-engine safety rules. Freshness limits are per data type - an
  // index ticks every second, while an illiquid option leg can legitimately
  // go a minute or two without a print.
  market: {
    underlyingMaxAgeMs: Number(optionalEnv("UNDERLYING_MAX_AGE_MS", "15000")),
    optionMaxAgeMs: Number(optionalEnv("OPTION_MAX_AGE_MS", "120000")),
    vixMaxAgeMs: Number(optionalEnv("VIX_MAX_AGE_MS", "60000")),
    /** Max instruments streamed in full mode at once (Upstox caps this per user); option contracts are evicted LRU beyond it. */
    maxFeedSubscriptions: Number(optionalEnv("UPSTOX_MAX_SUBSCRIPTIONS", "1800")),
    /**
     * Full radar scan interval. Was 3s: a 55-symbol scan takes longer than that, so scans ran back to back and blocked
     * the event loop for 1-2s at a time while ~3,400 ticks/s queued behind them - feed lag swung up to 15s, prices read
     * stale and safe mode blocked buying (2 Nov). Event triggers (VWAP break, breakout, news...) still rescan a symbol
     * at once. radar.service's SUMMARY_MAX_AGE_MS grows with this interval, so a longer one never reads as stale.
     */
    radarScanIntervalMs: Number(optionalEnv("RADAR_SCAN_INTERVAL_MS", "10000")),
    /** Option contracts are only streamed within this % of spot - far strikes aren't traded and would exhaust the cap. */
    optionSubscribeBandPercent: Number(optionalEnv("OPTION_SUBSCRIBE_BAND_PERCENT", "12")),
    /** An instrument silent this long while the rest of the feed is printing is treated as HALTED. */
    haltAfterMs: Number(optionalEnv("HALT_AFTER_MS", "60000")),
    circuitRefreshMs: Number(optionalEnv("CIRCUIT_REFRESH_MS", String(5 * 60 * 1000))),
    /** Weekday NSE trading holidays as IST "YYYY-MM-DD", comma separated. */
    nseHolidays: optionalEnv("NSE_HOLIDAYS", "")
      .split(",")
      .map((day) => day.trim())
      .filter(Boolean),
    /** Special F&O sessions outside the regular calendar (Muhurat, special weekend sessions): "2026-11-08@18:00-19:15,...". */
    nseSpecialSessions: optionalEnv("NSE_SPECIAL_SESSIONS", ""),
    /** No new opportunities in the first N minutes - the opening print is too noisy to confirm a trend. */
    openingWarmupMinutes: Number(optionalEnv("OPENING_WARMUP_MINUTES", "15")),
    /** No new opportunities in the last N minutes - thin liquidity and overnight risk. */
    closingCutoffMinutes: Number(optionalEnv("CLOSING_CUTOFF_MINUTES", "15")),
    /** Below this data-quality score (0-1) nothing is tradable. */
    minDataQuality: Number(optionalEnv("MIN_DATA_QUALITY", "0.6")),
    /** Below this data-quality score an opportunity can be WATCH at best, never READY. */
    readyDataQuality: Number(optionalEnv("READY_DATA_QUALITY", "0.85")),
    /**
     * V2.2 s11: oldest bid/ask (its own quote time, not the last print) any leg may carry for READY. Older -> READY is
     * removed on that scan. Initial research limit; to be checked against the measured Upstox feed lag.
     */
    readyQuoteMaxAgeMs: Number(optionalEnv("READY_QUOTE_MAX_AGE_MS", "5000")),
    /** V2.2 s11: largest spread between the legs' quote times for a multi-leg READY (quotes must be synchronised). */
    readyMultiLegSyncMs: Number(optionalEnv("READY_MULTI_LEG_SYNC_MS", "2000")),
    /** Largest share of account capital one cash-equity (delivery) setup may use, % - Market Lab's book held 10 x 10%. */
    equityMaxPositionPercent: Number(optionalEnv("EQUITY_MAX_POSITION_PERCENT", "10")),
    riskFreeRate: Number(optionalEnv("RISK_FREE_RATE", "0.065")),
    /** V2.3 OPT-04/05: model pricing reads dated reference rates and dividend yields (pricingInputs.ts). false = pre-V2.3 (RISK_FREE_RATE, q = 0). */
    pricingReferenceInputs: optionalEnv("PRICING_REFERENCE_INPUTS", "true") === "true",
    /** Extra slippage beyond crossing the bid/ask, as % of each leg's price. */
    slippagePercent: Number(optionalEnv("SLIPPAGE_PERCENT", "0.5")),
  },

  // NSE F&O option charges. Rates change - keep these current from the
  // exchange/broker rate card rather than trusting the defaults.
  charges: {
    /** Options STT on the sell premium: 0.15% since 1 Apr 2026 (was 0.1%; V2.3 DATA-04, chargeSchedule.ts). */
    sttSellPercent: Number(optionalEnv("CHARGE_STT_SELL_PERCENT", "0.15")),
    stampDutyBuyPercent: Number(optionalEnv("CHARGE_STAMP_DUTY_BUY_PERCENT", "0.003")),
    exchangeTxnPercent: Number(optionalEnv("CHARGE_EXCHANGE_TXN_PERCENT", "0.03503")),
    sebiFeePercent: Number(optionalEnv("CHARGE_SEBI_FEE_PERCENT", "0.0001")),
    gstPercent: Number(optionalEnv("CHARGE_GST_PERCENT", "18")),
    brokeragePerOrder: Number(optionalEnv("CHARGE_BROKERAGE_PER_ORDER", "20")),
    /**
     * Cash-equity (stock) legs. A BUY leg is a delivery (CNC) position: STT on both sides, stamp duty on the buy and
     * a depository (DP) charge on the sell - about 0.25-0.35% of the trade in all, far more than F&O. A SELL-first leg
     * is an intraday short (squared off the same day): STT on the sell only, no DP charge. Keep current from the
     * broker's rate card.
     */
    equityDelivery: {
      sttPercent: Number(optionalEnv("CHARGE_EQ_DELIVERY_STT_PERCENT", "0.1")),
      stampDutyBuyPercent: Number(optionalEnv("CHARGE_EQ_DELIVERY_STAMP_BUY_PERCENT", "0.015")),
      exchangeTxnPercent: Number(optionalEnv("CHARGE_EQ_EXCHANGE_TXN_PERCENT", "0.00297")),
      brokeragePerOrder: Number(optionalEnv("CHARGE_EQ_DELIVERY_BROKERAGE_PER_ORDER", "20")),
      /** Brokerage is the lower of the flat fee and this % of the order value. */
      brokerageMaxPercent: Number(optionalEnv("CHARGE_EQ_DELIVERY_BROKERAGE_MAX_PERCENT", "2.5")),
      dpChargePerSell: Number(optionalEnv("CHARGE_EQ_DP_PER_SELL", "18.5")),
    },
    equityIntraday: {
      sttSellPercent: Number(optionalEnv("CHARGE_EQ_INTRADAY_STT_SELL_PERCENT", "0.025")),
      stampDutyBuyPercent: Number(optionalEnv("CHARGE_EQ_INTRADAY_STAMP_BUY_PERCENT", "0.003")),
      exchangeTxnPercent: Number(optionalEnv("CHARGE_EQ_EXCHANGE_TXN_PERCENT", "0.00297")),
      brokeragePerOrder: Number(optionalEnv("CHARGE_EQ_INTRADAY_BROKERAGE_PER_ORDER", "20")),
      brokerageMaxPercent: Number(optionalEnv("CHARGE_EQ_INTRADAY_BROKERAGE_MAX_PERCENT", "0.05")),
    },
  },

  // News / announcements (audit §26). RSS or Atom URLs, comma separated;
  // empty disables polling. A matched item pauses that symbol's setups.
  news: {
    feedUrls: optionalEnv("NEWS_FEED_URLS", "https://nsearchives.nseindia.com/content/RSS/Online_announcements.xml")
      .split(",")
      .map((url) => url.trim())
      .filter(Boolean),
    pollMs: Number(optionalEnv("NEWS_POLL_MS", "120000")),
    pauseMinutes: Number(optionalEnv("NEWS_PAUSE_MINUTES", "10")),
  },

  // World news (worldNews.service.ts): public headline feeds. A new, confirmed market-wide shock holds every new entry
  // for holdMinutes of market time. officialSources: one headline from them is enough.
  worldNews: {
    enabled: optionalEnv("WORLD_NEWS_ENABLED", "true") === "true",
    feedUrls: optionalEnv("WORLD_NEWS_FEED_URLS", "https://www.aljazeera.com/xml/rss/all.xml,https://www.cnbc.com/id/100727362/device/rss/rss.html,https://www.federalreserve.gov/feeds/press_all.xml")
      .split(",").map((url) => url.trim()).filter(Boolean),
    pollMs: Number(optionalEnv("WORLD_NEWS_POLL_MS", "120000")),
    holdMinutes: Number(optionalEnv("WORLD_NEWS_HOLD_MINUTES", "30")),
    officialSources: ["federalreserve.gov"],
  },

  // Peer groups: optional JSON {"SECTOR": ["SYM", ...]} overriding the
  // built-in sector map; correlation-derived peers are used when available.
  sectorMapJson: optionalEnv("SECTOR_MAP_JSON", ""),

  // Strategy hard gates (rulebook §§3, 12).
  strategy: {
    /** Premium-selling expected edge must beat costs by this % of max loss. */
    edgeRiskBufferPercent: Number(optionalEnv("EDGE_RISK_BUFFER_PERCENT", "2")),
    /** Max % gap between the spot feed and the spot implied by ATM put-call parity. */
    parityTolerancePercent: Number(optionalEnv("PARITY_TOLERANCE_PERCENT", "1")),
    /**
     * Extra downward gap allowed for STOCKS (not indices): an upcoming dividend
     * lowers the parity-implied spot by about the dividend. 1.25% covers typical
     * large-cap interim dividends (HCLTECH read 1.26% below with its quarterly
     * payout) while a 2%+ gap still counts as the feeds disagreeing.
     */
    parityDividendAllowancePercent: Number(optionalEnv("PARITY_DIVIDEND_ALLOWANCE_PERCENT", "1.25")),
    /** Max |futures basis - expected carry| in %, before spot and futures are treated as disagreeing. */
    futuresBasisTolerancePercent: Number(optionalEnv("FUTURES_BASIS_TOLERANCE_PERCENT", "1.5")),
    /** Also evaluate the next expiry (not only the nearest). */
    compareNextExpiry: optionalEnv("COMPARE_NEXT_EXPIRY", "true") !== "false",
    /** The next expiry is only compared when it's at most this many days away. */
    nextExpiryMaxDays: Number(optionalEnv("NEXT_EXPIRY_MAX_DAYS", "35")),
  },

  risk: {
    /**
     * Whether the connected broker account (free margin, open positions'
     * delta/vega/sector exposure) may hide or hold back a setup. Off by
     * default: the radar judges the instrument itself - trend, volatility,
     * option prices, risk/reward - and the account check is attached for
     * information only. Turn on (ENFORCE_ACCOUNT_LIMITS=true) when the
     * connected account is the one the trades are actually placed from.
     */
    enforceAccountLimits: optionalEnv("ENFORCE_ACCOUNT_LIMITS", "false") === "true",
    /**
     * Whether a user's saved preferred-strategies list narrows what the radar
     * considers. Off by default: every enabled strategy is evaluated for every
     * stock and the best one is suggested (the Settings / onboarding picker is
     * hidden too). The saved list is kept, so turning this on restores it.
     */
    applyPreferredStrategies: optionalEnv("APPLY_PREFERRED_STRATEGIES", "false") === "true",
    /** Max loss (INR) of a single new trade, by the user's risk level (§53). */
    maxLossPerTradeConservative: Number(optionalEnv("MAX_LOSS_PER_TRADE_CONSERVATIVE", "10000")),
    maxLossPerTradeModerate: Number(optionalEnv("MAX_LOSS_PER_TRADE_MODERATE", "25000")),
    maxLossPerTradeAggressive: Number(optionalEnv("MAX_LOSS_PER_TRADE_AGGRESSIVE", "50000")),
    /** Summed max loss of tracked trades opened today. */
    dailyMaxLoss: Number(optionalEnv("DAILY_MAX_LOSS", "75000")),
    /**
     * Paper-trading fund (INR). The app places no real broker orders, so when a live broker
     * balance can't be fetched (no connection, or a stale/expired token), margin and sizing are
     * checked against this notional fund instead of failing the risk check. Default ₹50,000.
     */
    paperFund: Number(optionalEnv("PAPER_FUND", "50000")),
    /** Summed max loss of open tracked trades per strategy / per expiry / per underlying. */
    maxStrategyLoss: Number(optionalEnv("MAX_STRATEGY_LOSS", "60000")),
    maxExpiryLoss: Number(optionalEnv("MAX_EXPIRY_LOSS", "90000")),
    maxUnderlyingLoss: Number(optionalEnv("MAX_UNDERLYING_LOSS", "60000")),
    /** Summed max loss of ALL open tracked trades (§53 portfolio limit). */
    maxPortfolioLoss: Number(optionalEnv("MAX_PORTFOLIO_LOSS", "150000")),
    /** V2.3 VAL-05 (operational assumptions, RESEARCH_PENDING): correlated index group and same-direction budgets. */
    maxCorrelatedGroupLoss: Number(optionalEnv("MAX_CORRELATED_GROUP_LOSS", "90000")),
    maxDirectionalLoss: Number(optionalEnv("MAX_DIRECTIONAL_LOSS", "100000")),
    /** An unknown / unlimited max loss consumes a full per-underlying budget instead of Rs 0 (rollback: false). */
    unknownLossAsLimit: optionalEnv("RISK_UNKNOWN_LOSS_AS_LIMIT", "true") === "true",
    /**
     * V2.3 VAL-05 consolidated portfolio view (portfolioView.ts) gates new entries: combined +/-10% stress loss, margin
     * utilisation, overnight max loss and physical-settlement exposure (operational assumptions; rollback: false).
     */
    consolidatedView: optionalEnv("RISK_CONSOLIDATED_VIEW", "true") === "true",
    maxPortfolioStressLoss: Number(optionalEnv("MAX_PORTFOLIO_STRESS_LOSS", "150000")),
    maxMarginUtilisationPercent: Number(optionalEnv("MAX_MARGIN_UTILISATION_PERCENT", "80")),
    maxOvernightLoss: Number(optionalEnv("MAX_OVERNIGHT_LOSS", "100000")),
    /** |Net vega| (INR per 1 vol point) the whole book may carry (§51). */
    maxPortfolioVega: Number(optionalEnv("MAX_PORTFOLIO_VEGA", "50000")),
    /** |Delta notional| (INR) allowed in one sector (indices count as one "INDEX" sector) (§51). */
    maxSectorDeltaNotional: Number(optionalEnv("MAX_SECTOR_DELTA_NOTIONAL", "2000000")),
    /** Max |net delta| x spot (INR) a user may carry in one underlying before new same-direction trades are refused. */
    maxUnderlyingDeltaNotional: Number(optionalEnv("MAX_UNDERLYING_DELTA_NOTIONAL", "1500000")),
    /** Same across the whole book - every tracked name is treated as index-correlated (beta ~1). */
    maxPortfolioDeltaNotional: Number(optionalEnv("MAX_PORTFOLIO_DELTA_NOTIONAL", "3000000")),
    /** How long a user's broker positions/funds are reused before re-fetching. */
    portfolioCacheMs: Number(optionalEnv("PORTFOLIO_CACHE_MS", "60000")),
  },

  candle: {
    // How far back the initial backfill goes, and the hard ceiling on
    // what the user-facing /candles endpoint can ever return - the two
    // are deliberately separate knobs so widening one never widens the other.
    historicalYears: Number(optionalEnv("HISTORICAL_YEARS", "2")),
    userMaxDays: Number(optionalEnv("USER_CANDLE_DAYS", "10")),
    // Longer ceilings for the coarser intervals only - a daily or weekly
    // chart (and the buy/sell strategy run over it) needs months of bars
    // to say anything, while minute-level data stays at userMaxDays.
    userMaxDaysHourly: Number(optionalEnv("USER_CANDLE_DAYS_HOURLY", "30")),
    userMaxDaysDaily: Number(optionalEnv("USER_CANDLE_DAYS_DAILY", "365")),
    userMaxDaysWeekly: Number(optionalEnv("USER_CANDLE_DAYS_WEEKLY", "730")),
    // Spacing between chunked historical-candle requests, to stay well
    // under Upstox's per-second rate limit during a multi-year backfill.
    requestDelayMs: Number(optionalEnv("CANDLE_SYNC_REQUEST_DELAY_MS", "300")),
    // How often the background job re-syncs instruments that already have
    // stored candles, and backfills tracked underlyings that have none
    // (bounded: ~400 days daily, 10 days hourly) - see ensureRequiredHistory.
    syncIntervalMs: Number(optionalEnv("CANDLE_SYNC_INTERVAL_MS", String(15 * 60 * 1000))),
  },

  subscriptions: {
    /**
     * Off (default): premium APIs stay open to everyone, exactly as before - turn on once plans and prices are set,
     * so a deploy never locks existing users out. Admins always pass.
     */
    enforce: optionalEnv("SUBSCRIPTIONS_ENFORCED", "false") === "true",
    /** Razorpay API keys (Dashboard > Settings > API Keys). Without them, paid checkout is unavailable. */
    razorpayKeyId: optionalEnv("RAZORPAY_KEY_ID", ""),
    razorpayKeySecret: optionalEnv("RAZORPAY_KEY_SECRET", ""),
    /** Secret set on the Razorpay webhook (payment.captured / payment.failed / order.paid). */
    razorpayWebhookSecret: optionalEnv("RAZORPAY_WEBHOOK_SECRET", ""),
    razorpayApiBaseUrl: optionalEnv("RAZORPAY_API_BASE_URL", "https://api.razorpay.com/v1"),
    /** How often expiries, reminders and stale pending orders are processed. */
    sweepIntervalMs: Number(optionalEnv("SUBSCRIPTION_SWEEP_INTERVAL_MS", String(15 * 60 * 1000))),
    /** An unpaid order is abandoned after this long. */
    pendingOrderTtlMs: Number(optionalEnv("SUBSCRIPTION_PENDING_TTL_MS", String(24 * 60 * 60 * 1000))),
  },

  /**
   * Deploy-level master switches for the Futures module (docs/futures-engine/PLAN.md). Each is one half of a two-key
   * switch: a feature runs only when this is "true" AND an admin has enabled its FeatureFlag row - and every Futures
   * feature also needs FUTURES_ENABLED. All off by default, so a deploy alone never turns anything on; setting one to
   * false is an immediate kill switch. FUTURES_LIVE_TRADING_ENABLED is read but hard-locked off in featureFlags.service.
   */
  /** Futures module's small on-disk cache (e.g. previous-day OI per IST date). */
  futuresStorageDir: optionalEnv("FUTURES_STORAGE_DIR", "storage/futures"),
  featureMasters: {
    FUTURES_ENABLED: optionalEnv("FUTURES_ENABLED", "false") === "true",
    FUTURES_MARKET_DATA_ENABLED: optionalEnv("FUTURES_MARKET_DATA_ENABLED", "false") === "true",
    FUTURES_RADAR_ENABLED: optionalEnv("FUTURES_RADAR_ENABLED", "false") === "true",
    FUTURES_PREDICTION_ENABLED: optionalEnv("FUTURES_PREDICTION_ENABLED", "false") === "true",
    FUTURES_PAPER_TRADING_ENABLED: optionalEnv("FUTURES_PAPER_TRADING_ENABLED", "false") === "true",
    FUTURES_BACKTEST_ENABLED: optionalEnv("FUTURES_BACKTEST_ENABLED", "false") === "true",
    FUTURES_ML_ENABLED: optionalEnv("FUTURES_ML_ENABLED", "false") === "true",
    FUTURES_HEDGING_ENABLED: optionalEnv("FUTURES_HEDGING_ENABLED", "false") === "true",
    FUTURES_ROLLOVER_ENABLED: optionalEnv("FUTURES_ROLLOVER_ENABLED", "false") === "true",
    FUTURES_BEST_RADAR_ENABLED: optionalEnv("FUTURES_BEST_RADAR_ENABLED", "false") === "true",
    FUTURES_EXIT_ADVISOR_ENABLED: optionalEnv("FUTURES_EXIT_ADVISOR_ENABLED", "false") === "true",
    FUTURES_LIVE_TRADING_ENABLED: optionalEnv("FUTURES_LIVE_TRADING_ENABLED", "false") === "true",
  },
} as const;
