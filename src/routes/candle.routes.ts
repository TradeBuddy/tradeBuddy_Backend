import { Router } from "express";
import { z } from "zod";
import { validate } from "../middleware/validation.middleware.js";
import * as candleController from "../controllers/candle.controller.js";

const router = Router();

const candleQuerySchema = z.object({
  instrument_key: z.string().min(1),
  interval: z.string().min(1),
  // Optional - the service clamps this to userMaxDaysFor(interval) regardless,
  // this is just an early, friendly rejection of obviously-bad input.
  days: z.coerce.number().int().positive().max(3650).optional(),
});

router.get("/", validate(candleQuerySchema, "query"), candleController.getCandles);

export default router;
