/**
 * Static OpenAPI 3.0 document describing every route mounted in app.ts.
 * Served via swagger-ui-express at GET /api-docs (see app.ts).
 */
export const openApiDocument = {
  openapi: "3.0.3",
  info: {
    title: "TradeBuddy API",
    version: "1.0.0",
    description:
      "TradeBuddy backend - Phase 1 market data/instruments/option chain/broker connection/portfolio, plus Phase 2 market regime classification.",
  },
  tags: [
    { name: "Auth" },
    { name: "Market" },
    { name: "Instruments" },
    { name: "Option Chain" },
    { name: "Portfolio" },
    { name: "Connection" },
    { name: "Market Regime" },
    { name: "Opportunities" },
    { name: "Health" },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
      },
    },
    schemas: {
      ApiError: {
        type: "object",
        properties: {
          success: { type: "boolean", example: false },
          message: { type: "string" },
          error: {
            type: "object",
            properties: { code: { type: "string" } },
          },
        },
      },
      AuthenticatedUser: {
        type: "object",
        properties: {
          id: { type: "string" },
          email: { type: "string", format: "email" },
          name: { type: "string", nullable: true },
        },
      },
      AuthResponse: {
        type: "object",
        properties: {
          token: { type: "string" },
          user: { $ref: "#/components/schemas/AuthenticatedUser" },
        },
      },
      PinChallenge: {
        type: "object",
        description: "The password was right and the account has a PIN: send pinToken with the PIN to /auth/login/pin. Not a session.",
        properties: {
          pinRequired: { type: "boolean", enum: [true] },
          pinToken: { type: "string", description: "Valid for 5 minutes" },
          pinLength: { type: "integer", example: 4 },
          expiresAt: { type: "string", format: "date-time" },
          user: { type: "object", properties: { name: { type: "string", nullable: true }, email: { type: "string", format: "email" } } },
        },
      },
      PinStatus: {
        type: "object",
        properties: {
          pinSet: { type: "boolean" },
          pinSetAt: { type: "string", format: "date-time", nullable: true },
          pinLength: { type: "integer", example: 4 },
          lockedUntil: { type: "string", format: "date-time", nullable: true, description: "Set while too many wrong PINs keep it locked" },
        },
      },
      RegisterInput: {
        type: "object",
        required: ["email", "password", "phone"],
        properties: {
          email: { type: "string", format: "email" },
          password: { type: "string", minLength: 8 },
          name: { type: "string" },
          phone: { type: "string", example: "+919876543210", description: "Mobile number with country code; the code is sent to it on WhatsApp" },
        },
      },
      RegistrationChallenge: {
        type: "object",
        properties: {
          verificationId: { type: "string" },
          phone: { type: "string", example: "+91 ******3210" },
          channel: { type: "string", enum: ["whatsapp"] },
          codeLength: { type: "integer", example: 6 },
          codeExpiresAt: { type: "string", format: "date-time" },
          resendAvailableAt: { type: "string", format: "date-time", nullable: true },
          resendsLeft: { type: "integer" },
        },
      },
      LoginInput: {
        type: "object",
        required: ["email", "password"],
        properties: {
          email: { type: "string", format: "email" },
          password: { type: "string" },
        },
      },
      InstrumentDto: {
        type: "object",
        properties: {
          id: { type: "string" },
          instrumentKey: { type: "string" },
          symbol: { type: "string" },
          name: { type: "string" },
          exchange: { type: "string" },
          instrumentType: { type: "string", enum: ["INDEX", "EQUITY", "FUTURE", "OPTION"] },
          underlyingSymbol: { type: "string", nullable: true },
          expiry: { type: "string", format: "date-time", nullable: true },
          strike: { type: "number", nullable: true },
          optionType: { type: "string", enum: ["CE", "PE"], nullable: true },
          lotSize: { type: "integer" },
          tickSize: { type: "number" },
        },
      },
      MarketSnapshotDto: {
        type: "object",
        properties: {
          instrumentKey: { type: "string" },
          symbol: { type: "string" },
          ltp: { type: "number" },
          bid: { type: "number", nullable: true },
          ask: { type: "number", nullable: true },
          bidQty: { type: "integer", nullable: true },
          askQty: { type: "integer", nullable: true },
          volume: { type: "number", nullable: true },
          oi: { type: "number", nullable: true },
          changeInOi: { type: "number", nullable: true },
          iv: { type: "number", nullable: true },
          delta: { type: "number", nullable: true },
          gamma: { type: "number", nullable: true },
          theta: { type: "number", nullable: true },
          vega: { type: "number", nullable: true },
          rho: { type: "number", nullable: true },
          underlyingPrice: { type: "number", nullable: true },
          dayOpen: { type: "number", nullable: true },
          dayHigh: { type: "number", nullable: true },
          dayLow: { type: "number", nullable: true },
          dayClose: { type: "number", nullable: true },
          prevClose: { type: "number", nullable: true },
          change: { type: "number", nullable: true },
          changePercent: { type: "number", nullable: true },
          timestamp: { type: "string", format: "date-time" },
        },
      },
      CandleDto: {
        type: "object",
        properties: {
          timestamp: { type: "string", format: "date-time" },
          open: { type: "number" },
          high: { type: "number" },
          low: { type: "number" },
          close: { type: "number" },
          volume: { type: "number" },
          openInterest: { type: "number", nullable: true },
        },
      },
      OptionLegDto: {
        type: "object",
        properties: {
          instrumentKey: { type: "string" },
          symbol: { type: "string" },
          ltp: { type: "number" },
          bid: { type: "number", nullable: true },
          ask: { type: "number", nullable: true },
          bidQty: { type: "integer", nullable: true },
          askQty: { type: "integer", nullable: true },
          volume: { type: "number", nullable: true },
          oi: { type: "number", nullable: true },
          changeInOi: { type: "number", nullable: true },
          iv: { type: "number", nullable: true },
          delta: { type: "number", nullable: true },
          gamma: { type: "number", nullable: true },
          theta: { type: "number", nullable: true },
          vega: { type: "number", nullable: true },
          rho: { type: "number", nullable: true },
          dayOpen: { type: "number", nullable: true },
          dayHigh: { type: "number", nullable: true },
          dayLow: { type: "number", nullable: true },
          dayClose: { type: "number", nullable: true },
          prevClose: { type: "number", nullable: true },
          change: { type: "number", nullable: true },
          changePercent: { type: "number", nullable: true },
          timestamp: { type: "string", format: "date-time" },
        },
      },
      OptionChainResponseDto: {
        type: "object",
        properties: {
          underlyingSymbol: { type: "string" },
          expiry: { type: "string" },
          underlyingPrice: { type: "number", nullable: true },
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                strike: { type: "number" },
                call: { allOf: [{ $ref: "#/components/schemas/OptionLegDto" }], nullable: true },
                put: { allOf: [{ $ref: "#/components/schemas/OptionLegDto" }], nullable: true },
              },
            },
          },
        },
      },
      PositionDto: {
        type: "object",
        properties: {
          symbol: { type: "string" },
          instrumentKey: { type: "string" },
          side: { type: "string", enum: ["LONG", "SHORT"] },
          quantity: { type: "integer" },
          avgPrice: { type: "number" },
          ltp: { type: "number", nullable: true },
          pnl: { type: "number", nullable: true },
          product: { type: "string" },
        },
      },
      HoldingDto: {
        type: "object",
        properties: {
          symbol: { type: "string" },
          instrumentKey: { type: "string" },
          quantity: { type: "integer" },
          avgPrice: { type: "number" },
          ltp: { type: "number" },
          pnl: { type: "number" },
          currentValue: { type: "number" },
        },
      },
      OrderDto: {
        type: "object",
        properties: {
          orderId: { type: "string" },
          symbol: { type: "string" },
          instrumentKey: { type: "string" },
          side: { type: "string", enum: ["BUY", "SELL"] },
          orderType: { type: "string" },
          quantity: { type: "integer" },
          price: { type: "number" },
          status: { type: "string" },
          placedAt: { type: "string", format: "date-time" },
        },
      },
      FundsDto: {
        type: "object",
        properties: {
          availableMargin: { type: "number" },
          usedMargin: { type: "number" },
          totalMargin: { type: "number" },
        },
      },
      BrokerConnectionDto: {
        type: "object",
        properties: {
          id: { type: "string" },
          broker: { type: "string" },
          status: { type: "string", enum: ["CONNECTED", "DISCONNECTED", "EXPIRED"] },
          connectedAt: { type: "string", format: "date-time" },
          tokenExpiresAt: { type: "string", format: "date-time", nullable: true },
        },
      },
      LoginUrlResponseDto: {
        type: "object",
        properties: {
          loginUrl: { type: "string" },
        },
      },
      MarketRegimeDto: {
        type: "object",
        properties: {
          underlyingSymbol: { type: "string" },
          sentiment: { type: "string", enum: ["BULLISH", "BEARISH", "NEUTRAL"] },
          condition: {
            type: "string",
            enum: [
              "TRENDING",
              "RANGE_BOUND",
              "BREAKOUT",
              "HIGH_VOLATILITY",
              "LOW_VOLATILITY",
              "EVENT_DRIVEN",
              "UNCERTAIN",
            ],
          },
          indicators: {
            type: "object",
            properties: {
              ltp: { type: "number" },
              dayOpen: { type: "number", nullable: true },
              dayHigh: { type: "number", nullable: true },
              dayLow: { type: "number", nullable: true },
              priceChangePercent: { type: "number", nullable: true },
              dayRangePercent: { type: "number", nullable: true },
              putCallRatio: { type: "number", nullable: true },
              averageIv: { type: "number", nullable: true },
              indiaVix: { type: "number", nullable: true },
              totalOptionVolume: { type: "number", nullable: true },
              totalOptionOi: { type: "number", nullable: true },
              nearestExpiry: { type: "string", nullable: true },
            },
          },
          computedAt: { type: "string", format: "date-time" },
        },
      },
      StrategyLegDto: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["BUY", "SELL"] },
          optionType: { type: "string", enum: ["CE", "PE"] },
          strike: { type: "number" },
          expiry: { type: "string" },
          instrumentKey: { type: "string" },
          symbol: { type: "string" },
          ltp: { type: "number" },
          bid: { type: "number", nullable: true },
          ask: { type: "number", nullable: true },
          volume: { type: "number", nullable: true },
          oi: { type: "number", nullable: true },
          lotSize: { type: "integer" },
        },
      },
      UserPreferences: {
        type: "object",
        properties: {
          riskLevel: { type: "string", enum: ["CONSERVATIVE", "MODERATE", "AGGRESSIVE"] },
          preferredStrategies: { type: "array", items: { type: "string", enum: ["LONG_CALL", "LONG_PUT", "BULL_CALL_SPREAD", "BEAR_PUT_SPREAD", "BULL_PUT_SPREAD", "BEAR_CALL_SPREAD", "LONG_STRADDLE", "LONG_STRANGLE", "SHORT_STRADDLE", "SHORT_STRANGLE", "IRON_CONDOR", "IRON_BUTTERFLY", "BUTTERFLY", "CALENDAR_SPREAD"] } },
          preferredMarkets: { type: "array", description: "Empty means all markets.", items: { type: "string", enum: ["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX", "STOCKS"] } },
          minConfidence: { type: "integer", minimum: 0, maximum: 100 },
          maxRisk: { type: "string", enum: ["CONSERVATIVE", "MODERATE", "AGGRESSIVE"] },
          notifications: {
            type: "object",
            properties: {
              readyOpportunity: { type: "boolean" },
              statusChanged: { type: "boolean" },
              confidenceDropped: { type: "boolean" },
              highEventRisk: { type: "boolean" },
            },
          },
        },
      },
      PayoffDto: {
        type: "object",
        properties: {
          netPremium: { type: "number" }, maxLoss: { type: "number", nullable: true }, maxProfit: { type: "number", nullable: true },
          breakevens: { type: "array", items: { type: "number" } }, riskRewardRatio: { type: "number", nullable: true },
          riskWarning: { type: "string", nullable: true, description: "Present only for unlimited-risk strategies (PRD §8 footnote)." },
        },
      },
      ScoreBreakdownDto: {
        type: "object",
        properties: {
          regimeClarity: { type: "number" }, liquidity: { type: "number" }, ivPositioning: { type: "number" },
          vixAdjustment: { type: "number" }, expirySweetSpot: { type: "number" }, riskRewardScore: { type: "number" },
          eventRiskPenalty: { type: "number" }, riskLevelAdjustment: { type: "number" },
        },
      },
      OpportunityResponseDto: {
        type: "object",
        properties: {
          underlyingSymbol: { type: "string" },
          regime: { $ref: "#/components/schemas/MarketRegimeDto" },
          opportunities: {
            type: "array",
            items: { type: "object", properties: {
              strategy: {
                type: "string",
                enum: [
                  "LONG_CALL",
                  "LONG_PUT",
                  "BULL_CALL_SPREAD",
                  "BEAR_PUT_SPREAD",
                  "LONG_STRADDLE",
                  "LONG_STRANGLE",
                  "SHORT_STRADDLE",
                  "SHORT_STRANGLE",
                  "IRON_CONDOR",
                  "IRON_BUTTERFLY",
                  "BUTTERFLY",
                ],
              },
              legs: { type: "array", items: { $ref: "#/components/schemas/StrategyLegDto" } },
              reason: { type: "string" },
              payoff: { $ref: "#/components/schemas/PayoffDto" },
              score: { type: "number", minimum: 0, maximum: 100 },
              scoreBreakdown: { $ref: "#/components/schemas/ScoreBreakdownDto" },
              eventRisk: { type: "object", nullable: true, properties: { name: { type: "string" }, riskLevel: { type: "string", enum: ["LOW", "MEDIUM", "HIGH"] } } },
            } },
          },
          noOpportunityReason: { type: "string", nullable: true },
        },
      },
    },
  },
  paths: {
    "/health": {
      get: {
        tags: ["Health"],
        summary: "Health check",
        responses: {
          "200": { description: "Service is healthy" },
        },
      },
    },
    "/api/v1/auth/register": {
      post: {
        tags: ["Auth"],
        summary: "Start sign-up: sends a 6-digit code to the mobile number on WhatsApp (no account yet)",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/RegisterInput" } } } },
        responses: {
          "202": { description: "Code sent", content: { "application/json": { schema: { $ref: "#/components/schemas/RegistrationChallenge" } } } },
          "409": { description: "Email or mobile number already registered", content: errorContent() },
          "422": { description: "WhatsApp message couldn't be delivered to that number", content: errorContent() },
          "429": { description: "Too many codes for this number (OTP_PHONE_LIMIT, OTP_RESEND_COOLDOWN) or this IP", content: errorContent() },
        },
      },
    },
    "/api/v1/auth/register/verify": {
      post: {
        tags: ["Auth"],
        summary: "Finish sign-up with the WhatsApp code - creates the account and signs in",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["verificationId", "code"], properties: { verificationId: { type: "string" }, code: { type: "string", example: "123456" } } } } },
        },
        responses: {
          "201": { description: "Registered successfully", content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } },
          "400": { description: "OTP_INVALID (details.attemptsLeft) or OTP_EXPIRED", content: errorContent() },
          "409": { description: "Email or number taken meanwhile", content: errorContent() },
          "410": { description: "REGISTRATION_EXPIRED - start again", content: errorContent() },
          "429": { description: "OTP_ATTEMPTS_EXCEEDED - ask for a new code", content: errorContent() },
        },
      },
    },
    "/api/v1/auth/register/resend": {
      post: {
        tags: ["Auth"],
        summary: "Send a new WhatsApp code (the previous one stops working)",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["verificationId"], properties: { verificationId: { type: "string" } } } } },
        },
        responses: {
          "200": { description: "New code sent", content: { "application/json": { schema: { $ref: "#/components/schemas/RegistrationChallenge" } } } },
          "410": { description: "REGISTRATION_EXPIRED - start again", content: errorContent() },
          "429": { description: "OTP_RESEND_COOLDOWN (details.retryAfterSeconds), OTP_RESEND_LIMIT or OTP_PHONE_LIMIT", content: errorContent() },
        },
      },
    },
    "/api/v1/auth/preferences": {
      get: {
        tags: ["Auth"], summary: "Get all scanner and notification preferences", security: [{ bearerAuth: [] }],
        responses: {
          "200": { description: "Preferences fetched successfully", content: { "application/json": { schema: { $ref: "#/components/schemas/UserPreferences" } } } },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
      patch: {
        tags: ["Auth"], summary: "Update scanner and notification preferences",
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/UserPreferences" } } } },
        responses: {
          "200": { description: "Preferences updated successfully", content: { "application/json": { schema: { $ref: "#/components/schemas/UserPreferences" } } } },
          "400": { description: "Invalid preferences", content: errorContent() },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
    },
    "/api/v1/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Log in with email and password",
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/LoginInput" } },
          },
        },
        responses: {
          "200": {
            description: "A session (AuthResponse), or - when the account has a sign-in PIN - a PinChallenge for /auth/login/pin",
            content: {
              "application/json": { schema: { oneOf: [{ $ref: "#/components/schemas/AuthResponse" }, { $ref: "#/components/schemas/PinChallenge" }] } },
            },
          },
          "401": { description: "Invalid credentials", content: errorContent() },
        },
      },
    },
    "/api/v1/auth/login/pin": {
      post: {
        tags: ["Auth"],
        summary: "Finish signing in with the 4-digit PIN (after /auth/login answered pinRequired)",
        description: "5 wrong PINs in a row lock the PIN for 15 minutes. A forgotten PIN is recovered by resetting the password, which clears it.",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["pinToken", "pin"], properties: { pinToken: { type: "string" }, pin: { type: "string", pattern: "^\\d{4}$" } } } } },
        },
        responses: {
          "200": { description: "Logged in successfully", content: { "application/json": { schema: { $ref: "#/components/schemas/AuthResponse" } } } },
          "400": { description: "The PIN isn't 4 digits", content: errorContent() },
          "401": { description: "INVALID_PIN (details.attemptsLeft), or PIN_CHALLENGE_EXPIRED - sign in with the password again", content: errorContent() },
          "429": { description: "PIN_LOCKED (details.lockedUntil, retryAfterSeconds), or RATE_LIMITED", content: errorContent() },
        },
      },
    },
    "/api/v1/auth/pin": {
      get: {
        tags: ["Auth"], summary: "Whether this account has a sign-in PIN", security: [{ bearerAuth: [] }],
        responses: {
          "200": { description: "PIN status", content: { "application/json": { schema: { $ref: "#/components/schemas/PinStatus" } } } },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
      post: {
        tags: ["Auth"], summary: "Set the sign-in PIN, or change it (currentPin required once one is set)", security: [{ bearerAuth: [] }],
        description: "Refuses easy PINs (one digit repeated, or a run like 1234 / 4321). Wrong current PINs count towards the same 5-try lock as signing in.",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["pin"], properties: { pin: { type: "string", pattern: "^\\d{4}$" }, currentPin: { type: "string", pattern: "^\\d{4}$" } } } } },
        },
        responses: {
          "200": { description: "PIN set or changed", content: { "application/json": { schema: { $ref: "#/components/schemas/PinStatus" } } } },
          "400": { description: "Weak or malformed PIN, current PIN missing, or INVALID_PIN (wrong current PIN; details.attemptsLeft)", content: errorContent() },
          "401": { description: "Missing or invalid token", content: errorContent() },
          "429": { description: "PIN_LOCKED, or RATE_LIMITED", content: errorContent() },
        },
      },
    },
    "/api/v1/market": {
      get: {
        tags: ["Market"],
        summary: "Get live/latest data for every tracked instrument (indices + watchlist equities) in one call",
        responses: {
          "200": {
            description: "Market data fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/MarketSnapshotDto" } },
              },
            },
          },
        },
      },
    },
    "/api/v1/market/dashboard": {
      get: {
        tags: ["Market"],
        summary: "Get live/latest data for the core tracked indices only (no equities) - powers the dashboard ticker strip",
        responses: {
          "200": {
            description: "Dashboard market data fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/MarketSnapshotDto" } },
              },
            },
          },
        },
      },
    },
    "/api/v1/market/{symbol}": {
      get: {
        tags: ["Market"],
        summary: "Get the latest market snapshot for a single instrument symbol",
        parameters: [symbolParam()],
        responses: {
          "200": {
            description: "Market data fetched successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MarketSnapshotDto" } },
            },
          },
          "404": { description: "Instrument not found or no data yet", content: errorContent() },
        },
      },
    },
    "/api/v1/candles": {
      get: {
        tags: ["Candles"],
        summary: "Get recent OHLCV candles for an instrument",
        description:
          "Returns only the last env.candle.userMaxDays days (default 10) regardless of how much history is stored server-side (up to ~2 years, backfilled via `npm run sync:candles`) - the full history is never returned to the client. `days` may narrow that window further but never widen it past the configured maximum.",
        parameters: [
          {
            name: "instrument_key",
            in: "query",
            required: true,
            schema: { type: "string" },
            example: "NSE_INDEX|Nifty 50",
          },
          {
            name: "interval",
            in: "query",
            required: true,
            schema: {
              type: "string",
              enum: [
                "1minute",
                "3minute",
                "5minute",
                "15minute",
                "30minute",
                "1hour",
                "day",
                "week",
                "month",
              ],
            },
          },
          {
            name: "days",
            in: "query",
            schema: { type: "integer", minimum: 1 },
            description: "Optional - capped server-side at the configured maximum (default 10).",
          },
        ],
        responses: {
          "200": {
            description: "Candle data fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/CandleDto" } },
              },
            },
          },
          "400": { description: "Invalid interval or query parameters", content: errorContent() },
          "404": { description: "Instrument not found", content: errorContent() },
        },
      },
    },
    "/api/v1/instruments/search": {
      get: {
        tags: ["Instruments"],
        summary: "Search instruments",
        parameters: [
          { name: "symbol", in: "query", schema: { type: "string" } },
          { name: "underlyingSymbol", in: "query", schema: { type: "string" } },
          {
            name: "instrumentType",
            in: "query",
            schema: { type: "string", enum: ["INDEX", "EQUITY", "FUTURE", "OPTION"] },
          },
        ],
        responses: {
          "200": {
            description: "Instruments fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/InstrumentDto" } },
              },
            },
          },
        },
      },
    },
    "/api/v1/instruments/{symbol}": {
      get: {
        tags: ["Instruments"],
        summary: "Get instrument details by symbol",
        parameters: [symbolParam()],
        responses: {
          "200": {
            description: "Instrument fetched successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/InstrumentDto" } },
            },
          },
          "404": { description: "Instrument not found", content: errorContent() },
        },
      },
    },
    "/api/v1/option-chain/expiries": {
      get: {
        tags: ["Option Chain"],
        summary: "Get the valid upcoming expiry dates for an underlying",
        parameters: [
          {
            name: "underlyingSymbol",
            in: "query",
            required: true,
            schema: { type: "string", example: "BANKNIFTY" },
          },
        ],
        responses: {
          "200": {
            description: "Expiries fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { type: "string", format: "date" } },
              },
            },
          },
        },
      },
    },
    "/api/v1/option-chain": {
      get: {
        tags: ["Option Chain"],
        summary: "Get the option chain for an underlying and expiry",
        parameters: [
          {
            name: "underlyingSymbol",
            in: "query",
            required: true,
            schema: { type: "string", example: "NIFTY" },
          },
          {
            name: "expiry",
            in: "query",
            required: true,
            schema: { type: "string", format: "date", example: "2026-01-29" },
          },
        ],
        responses: {
          "200": {
            description: "Option chain fetched successfully",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OptionChainResponseDto" },
              },
            },
          },
          "400": { description: "Invalid expiry date", content: errorContent() },
        },
      },
    },
    "/api/v1/portfolio/positions": {
      get: {
        tags: ["Portfolio"],
        summary: "Get the authenticated user's live positions",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Positions fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/PositionDto" } },
              },
            },
          },
          "401": { description: "Missing or invalid token", content: errorContent() },
          "404": { description: "No active broker connection", content: errorContent() },
        },
      },
    },
    "/api/v1/portfolio/holdings": {
      get: {
        tags: ["Portfolio"],
        summary: "Get the authenticated user's holdings",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Holdings fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/HoldingDto" } },
              },
            },
          },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
    },
    "/api/v1/portfolio/orders": {
      get: {
        tags: ["Portfolio"],
        summary: "Get the authenticated user's orders",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Orders fetched successfully",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/OrderDto" } },
              },
            },
          },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
    },
    "/api/v1/portfolio/funds": {
      get: {
        tags: ["Portfolio"],
        summary: "Get the authenticated user's funds and margin",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Funds fetched successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/FundsDto" } },
            },
          },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
    },
    "/api/v1/connection/login-url": {
      get: {
        tags: ["Connection"],
        summary: "Get the Upstox OAuth login URL for the authenticated user",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Login URL generated successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/LoginUrlResponseDto" } },
            },
          },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
    },
    "/api/v1/connection/callback": {
      get: {
        tags: ["Connection"],
        summary: "Upstox OAuth redirect target (exchanges the code and stores the connection)",
        parameters: [
          { name: "code", in: "query", required: true, schema: { type: "string" } },
          { name: "state", in: "query", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "Broker connected successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/BrokerConnectionDto" } },
            },
          },
          "400": { description: "Missing or invalid/expired OAuth state", content: errorContent() },
        },
      },
    },
    "/api/v1/connection/status": {
      get: {
        tags: ["Connection"],
        summary: "Get the authenticated user's broker connection status",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Connection status fetched successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/BrokerConnectionDto" } },
            },
          },
          "401": { description: "Missing or invalid token", content: errorContent() },
          "404": { description: "No broker connection found", content: errorContent() },
        },
      },
    },
    "/api/v1/connection": {
      delete: {
        tags: ["Connection"],
        summary: "Disconnect the authenticated user's broker connection",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": { description: "Broker disconnected successfully" },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
    },
    "/api/v1/market-regime/{symbol}": {
      get: {
        tags: ["Market Regime"],
        summary: "Classify current market sentiment and condition for an underlying (Phase 2)",
        description:
          "Rule-based v1 classifier combining price action vs day open/high/low, put-call ratio and near-ATM IV from the nearest option expiry, and India VIX. Not a trained model - documented heuristic thresholds in marketRegime.service.ts.",
        parameters: [symbolParam()],
        responses: {
          "200": {
            description: "Market regime computed successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/MarketRegimeDto" } },
            },
          },
          "404": { description: "Instrument not found or no live data yet", content: errorContent() },
        },
      },
    },
    "/api/v1/opportunities/{symbol}": {
      get: {
        tags: ["Opportunities"],
        summary: "Rank personalized option opportunities with payoff and risk scoring (Phase 4)",
        description:
          "Returns suitable strategies ranked by a transparent 0-100 score. Includes exact legs, lot-scaled payoff, breakevens, liquidity/IV/VIX/expiry/risk-reward factors, known event penalties, and the authenticated user's risk-level and strategy preferences. An empty `opportunities` array with `noOpportunityReason` is a valid no-trade result.",
        security: [{ bearerAuth: [] }],
        parameters: [symbolParam()],
        responses: {
          "200": {
            description: "Opportunity evaluated successfully",
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/OpportunityResponseDto" } },
            },
          },
          "404": { description: "Instrument not found or no live data yet", content: errorContent() },
          "401": { description: "Missing or invalid token", content: errorContent() },
        },
      },
    },
    "/api/v1/opportunities/{symbol}/explain": {
      post: {
        tags: ["Opportunities"],
        summary: "QuantPilot.AI plain-English explanation of one specific opportunity (Phase 5)",
        description:
          "Re-evaluates the live opportunity list and asks QuantPilot.AI (OpenAI - see llmProvider.service.ts) to explain the matching strategy's already-computed numbers (never invents its own prices/strikes/max-loss/probabilities - see aiExplanation.service.ts's system prompt). Optionally answers a specific `question` about it. Requires OPENAI_API_KEY to be configured server-side.",
        security: [{ bearerAuth: [] }],
        parameters: [symbolParam()],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["strategy"],
                properties: {
                  strategy: {
                    type: "string",
                    enum: [
                      "LONG_CALL",
                      "LONG_PUT",
                      "BULL_CALL_SPREAD",
                      "BEAR_PUT_SPREAD",
                      "LONG_STRADDLE",
                      "LONG_STRANGLE",
                      "SHORT_STRADDLE",
                      "SHORT_STRANGLE",
                      "IRON_CONDOR",
                      "IRON_BUTTERFLY",
                      "BUTTERFLY",
                    ],
                  },
                  question: { type: "string", description: "Optional free-text question about this opportunity." },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Explanation generated successfully",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { explanation: { type: "string" } },
                },
              },
            },
          },
          "404": {
            description: "Instrument not found, or that strategy isn't among the current opportunities",
            content: errorContent(),
          },
          "401": { description: "Missing or invalid token", content: errorContent() },
          "502": { description: "OpenAI not configured, or the request to it failed", content: errorContent() },
        },
      },
    },
    "/api/v1/opportunities/chat": {
      post: {
        tags: ["Opportunities"],
        summary: "QuantPilot.AI conversational Q&A over live opportunities (PRD §24, §25, §32)",
        description:
          "Re-evaluates the live opportunity list for `symbol` and answers a free-text `message` grounded only in that computed data (OpenAI - see llmProvider.service.ts). Stateless: pass prior turns back as `history` on each call for follow-up context - the server always re-fetches current opportunity data rather than trusting anything from earlier turns. Optionally narrow the grounding data to one `strategy` instead of the full ranked list. Requires OPENAI_API_KEY to be configured server-side.",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["symbol", "message"],
                properties: {
                  symbol: { type: "string", description: "Underlying symbol, e.g. NIFTY." },
                  strategy: {
                    type: "string",
                    description: "Optional - narrows grounding data to one strategy's opportunity instead of the full ranked list.",
                    enum: [
                      "LONG_CALL",
                      "LONG_PUT",
                      "BULL_CALL_SPREAD",
                      "BEAR_PUT_SPREAD",
                      "BULL_PUT_SPREAD",
                      "BEAR_CALL_SPREAD",
                      "LONG_STRADDLE",
                      "LONG_STRANGLE",
                      "SHORT_STRADDLE",
                      "SHORT_STRANGLE",
                      "IRON_CONDOR",
                      "IRON_BUTTERFLY",
                      "BUTTERFLY",
                      "CALENDAR_SPREAD",
                    ],
                  },
                  message: { type: "string", description: "The user's question or chat message." },
                  history: {
                    type: "array",
                    description: "Prior turns of this conversation, oldest first.",
                    items: {
                      type: "object",
                      required: ["role", "content"],
                      properties: {
                        role: { type: "string", enum: ["user", "assistant"] },
                        content: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Chat response generated successfully",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    reply: { type: "string" },
                  },
                },
              },
            },
          },
          "400": { description: "Invalid request body", content: errorContent() },
          "401": { description: "Missing or invalid token", content: errorContent() },
          "404": { description: "Instrument not found, or that strategy isn't among the current opportunities", content: errorContent() },
          "502": { description: "OpenAI not configured, or the request to it failed", content: errorContent() },
        },
      },
    },
  },
};

function errorContent() {
  return {
    "application/json": { schema: { $ref: "#/components/schemas/ApiError" } },
  };
}

function symbolParam() {
  return {
    name: "symbol",
    in: "path",
    required: true,
    schema: { type: "string" },
    example: "NIFTY",
  };
}
