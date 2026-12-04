import { Router } from "express";
import * as marketEventController from "../controllers/marketEvent.controller.js";
import { authMiddleware } from "../middleware/auth.middleware.js";
import { adminMiddleware } from "../middleware/admin.middleware.js";
import { validate } from "../middleware/validation.middleware.js";
import { createMarketEventSchema, listMarketEventsQuerySchema } from "../models/marketEvent.model.js";

const router = Router();
router.use(authMiddleware);

// PRD §14/§19: any authenticated user can view the calendar.
router.get("/", validate(listMarketEventsQuerySchema, "query"), marketEventController.listUpcoming);

// Manual entry stays admin-only until a live calendar/news feed replaces it.
router.post("/", adminMiddleware, validate(createMarketEventSchema), marketEventController.createEvent);

export default router;
