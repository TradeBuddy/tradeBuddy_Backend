import express, { type Express } from "express";
import cors from "cors";
import { env } from "./config/env.js";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { errorMiddleware, notFoundMiddleware } from "./middleware/error.middleware.js";
import { openApiDocument } from "./config/swagger.js";
import { traderOnlyMiddleware } from "./middleware/traderOnly.middleware.js";
import authRoutes from "./routes/auth.routes.js";
import marketRoutes from "./routes/market.routes.js";
import instrumentRoutes from "./routes/instrument.routes.js";
import optionChainRoutes from "./routes/optionChain.routes.js";
import portfolioRoutes from "./routes/portfolio.routes.js";
import connectionRoutes from "./routes/connection.routes.js";
import marketRegimeRoutes from "./routes/marketRegime.routes.js";
import candleRoutes from "./routes/candle.routes.js";
import opportunityRoutes from "./routes/opportunity.routes.js";
import adminRoutes from "./routes/admin.routes.js";
import subscriptionRoutes from "./routes/subscription.routes.js";
import subscriptionAdminRoutes from "./routes/subscriptionAdmin.routes.js";
import engineAdminRoutes from "./routes/engineAdmin.routes.js";
import futuresRoutes from "./modules/futures/routes/futures.routes.js";
import optionsRealBacktestRoutes from "./modules/optionsRealBacktest/routes.js";
import radarRoutes from "./routes/radar.routes.js";
import marketEventRoutes from "./routes/marketEvent.routes.js";
import onboardingRoutes from "./routes/onboarding.routes.js";
import trackedTradeRoutes from "./routes/trackedTrade.routes.js";
import tradeAlertRoutes from "./routes/tradeAlert.routes.js";
import watchlistRoutes from "./routes/watchlist.routes.js";

export function createApp(): Express {
  const app = express();
  // A proxy forwards every request (nginx on the host, or the panel's nginx container in Docker): trust only loopback
  // and private-network proxies' X-Forwarded-For, so req.ip is the visitor - otherwise every per-IP rate limit
  // (forgot-password: 5 per 15 min) was one bucket shared by all visitors. Internet clients can't come from those ranges.
  app.set("trust proxy", "loopback, uniquelocal");

  // CSP is disabled because this is a JSON API plus the Swagger UI page,
  // which needs inline scripts/styles that a strict default CSP would block.
  app.use(helmet({ contentSecurityPolicy: false }));
  // Only the app's own sites may call it from a browser; requests without an Origin (curl, health checks) pass.
  app.use(cors({ origin: [...env.corsOrigins] }));
  // The raw bytes are kept for webhook signature checks (Razorpay signs the exact body it sent).
  app.use(express.json({ verify: (req, _res, buf) => void ((req as typeof req & { rawBody?: Buffer }).rawBody = buf) }));

  app.get("/health", (_req, res) => {
    res.status(200).json({ success: true, message: "TradeBuddy backend is healthy" });
  });

  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openApiDocument));
  app.get("/api-docs.json", (_req, res) => {
    res.status(200).json(openApiDocument);
  });

  // Admin accounts get the admin console only - every trader feature refuses an admin token.
  // /api/v1/connection is not here: its routes are admin-only (the central Upstox accounts), except
  // live-status, which every user reads.
  app.use(
    [
      "/api/v1/market", "/api/v1/instruments", "/api/v1/option-chain", "/api/v1/portfolio",
      "/api/v1/market-regime", "/api/v1/candles", "/api/v1/opportunities", "/api/v1/radar", "/api/v1/market-events",
      "/api/v1/onboarding", "/api/v1/trades", "/api/v1/trade-alerts", "/api/v1/watchlist", "/api/v1/auth/preferences",
    ],
    traderOnlyMiddleware,
  );

  app.use("/api/v1/auth", authRoutes);
  app.use("/api/v1/market", marketRoutes);
  app.use("/api/v1/instruments", instrumentRoutes);
  app.use("/api/v1/option-chain", optionChainRoutes);
  app.use("/api/v1/portfolio", portfolioRoutes);
  app.use("/api/v1/connection", connectionRoutes);
  app.use("/api/v1/market-regime", marketRegimeRoutes);
  app.use("/api/v1/candles", candleRoutes);
  app.use("/api/v1/opportunities", opportunityRoutes);
  app.use("/api/v1/subscriptions", subscriptionRoutes);
  app.use("/api/v1/admin/subscriptions", subscriptionAdminRoutes);
  app.use("/api/v1/admin/engine", engineAdminRoutes);
  // Futures module (src/modules/futures) - self-contained; every feature behind FUTURES_* flags.
  app.use("/api/v1/futures", futuresRoutes);
  // Options backtest on real recorded option prices (admin, read-only; reuses the options services without changing them).
  app.use("/api/v1/admin/options-backtest", optionsRealBacktestRoutes);
  app.use("/api/v1/admin", adminRoutes);
  app.use("/api/v1/radar", radarRoutes);
  app.use("/api/v1/market-events", marketEventRoutes);
  app.use("/api/v1/onboarding", onboardingRoutes);
  app.use("/api/v1/trades", trackedTradeRoutes);
  app.use("/api/v1/trade-alerts", tradeAlertRoutes);
  app.use("/api/v1/watchlist", watchlistRoutes);

  app.use(notFoundMiddleware);
  app.use(errorMiddleware);

  return app;
}
