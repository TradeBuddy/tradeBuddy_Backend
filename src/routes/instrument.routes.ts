import { Router } from "express";
import * as instrumentController from "../controllers/instrument.controller.js";

const router = Router();

router.get("/search", instrumentController.search);
router.get("/:symbol/peers", instrumentController.getPeers);
router.get("/:symbol", instrumentController.getBySymbol);

export default router;
