import { Router } from "express";
import { adminDashboard } from "../controller/admin.controller.js";
import { protect, isAdmin } from "../middleware/auth.middleware.js";

const router = Router();

router.get("/dashboard", protect, isAdmin, adminDashboard);

export default router;
