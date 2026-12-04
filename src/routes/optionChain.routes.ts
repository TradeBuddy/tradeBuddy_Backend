import { Router } from "express";
import { z } from "zod";
import { validate } from "../middleware/validation.middleware.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { requireLiveAccess } from "../middleware/liveAccess.middleware.js";
import { requireFeature } from "../middleware/subscription.middleware.js";
import * as optionChainController from "../controllers/optionChain.controller.js";

const router = Router();
router.use(authMiddleware, requireFeature("OPTION_CHAIN"), requireLiveAccess);

const optionChainQuerySchema = z.object({
  underlyingSymbol: z.string().min(1),
  expiry: z.string().min(1),
});

const expiriesQuerySchema = z.object({
  underlyingSymbol: z.string().min(1),
});

router.get("/expiries", validate(expiriesQuerySchema, "query"), optionChainController.getExpiries);
router.get("/", validate(optionChainQuerySchema, "query"), optionChainController.getOptionChain);

export default router;
