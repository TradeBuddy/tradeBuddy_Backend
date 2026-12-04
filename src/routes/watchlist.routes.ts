import { Router, type NextFunction, type Response } from "express";
import type { AuthenticatedRequest } from "../types/common.types.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { rateLimit } from "../middleware/rateLimit.middleware.js";
import { sendSuccess } from "../utils/api-response.js";
import { idParamSchema, watchlistAddSchema } from "../models/trackedTrade.model.js";
import * as watchlistService from "../services/watchlist.service.js";

const router = Router();
const writes = rateLimit("watchlist-writes", { windowMs: 60_000, max: 60 });

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

router.use(authMiddleware);
router.get("/", handle(async (req, res) => sendSuccess(res, await watchlistService.list(req.user!.userId), "Watchlist")));
router.post("/", writes, validate(watchlistAddSchema), handle(async (req, res) => sendSuccess(res, await watchlistService.add(req.user!.userId, req.body.symbol, req.body.strategy), "Added to watchlist", 201)));
router.delete("/:id", writes, validate(idParamSchema, "params"), handle(async (req, res) => sendSuccess(res, await watchlistService.remove(req.user!.userId, String(req.params.id)), "Removed from watchlist")));

export default router;
