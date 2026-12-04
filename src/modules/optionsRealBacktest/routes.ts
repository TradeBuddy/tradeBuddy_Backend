import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth.middleware.js";
import { adminMiddleware } from "../../middleware/admin.middleware.js";
import { validate } from "../../middleware/validation.middleware.js";
import { sendSuccess } from "../../utils/api-response.js";
import { runRealOptionsBacktest } from "./realBacktest.service.js";
import { buildRealCloses, realCloseStats } from "./closeBuilder.js";

/** /api/v1/admin/options-backtest - admin only. Read-only: runs a backtest, writes nothing. */
const router = Router();
router.use(authMiddleware, adminMiddleware);

const schema = z.object({
  symbols: z.array(z.string().trim().toUpperCase().min(1).max(30)).max(100).optional(),
  horizonDays: z.number().int().min(1).max(30).optional(),
});

router.post("/real", validate(schema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await runRealOptionsBacktest(req.body as z.infer<typeof schema>);
    sendSuccess(res, result, `Real-price options backtest: ${result.coverage.trades} trades over ${result.coverage.recordedDays} recorded days`);
  } catch (error) {
    next(error);
  }
});

/** Builds closing quotes for the days whose minute snapshots are still in Postgres (archived days: the CLI). */
router.post("/real/build", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const built = await buildRealCloses();
    sendSuccess(res, { built, stats: await realCloseStats() }, `Built closing option quotes for ${built.length} day(s)`);
  } catch (error) {
    next(error);
  }
});

router.get("/real/stats", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    sendSuccess(res, await realCloseStats());
  } catch (error) {
    next(error);
  }
});

export default router;
