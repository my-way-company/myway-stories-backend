import { Router } from "express";

import { AppError } from "../app-core/errors.js";

import { checkDatabaseReady } from "../app-core/db-pg.js";

import { requireAuth } from "../app-core/middlewares.js";

import { createTaskRouter } from "../components/task/task.api.js";

const apiRouter = Router();

apiRouter.get("/health", (req, res) => {
    res.status(200).json({
        status: "ok"
    });
});

apiRouter.get("/ready", async (req, res) => {
    try {
        await checkDatabaseReady();
    } catch (error) {
        throw new AppError("Database readiness check failed.", {
            statusCode: 503,
            retryAfterSeconds: 1,
            logged: true,
            cause: error
        });
    }
    res.status(200).json({
        status: "ok"
    });
});

apiRouter.use("/api/v1/tasks", createTaskRouter({
    scope: "public"
}));

apiRouter.use("/api/v1/story-04/tasks", requireAuth, createTaskRouter({
    scope: "private"
}));

export { apiRouter };
