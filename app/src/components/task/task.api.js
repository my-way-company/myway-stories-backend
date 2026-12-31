import { Router } from "express";

import { AppError } from "../../app-core/errors.js";

import { requestLimiter } from "../../app-core/middlewares.js";

import { loadTasks, loadTask, createTask, updateTask, deleteTask } from "./task.ctr.js";

function requirePrivateSubject(req, res, next) {
    if (typeof req.authSubject !== "string" || req.authSubject === "") {
        return next(new AppError("Authentication required.", {
            statusCode: 401
        }));
    }
    return next();
}

function usePublicSpace(req, res, next) {
    req.authSubject = null;
    next();
}

export function createTaskRouter({scope}) {
    if (scope !== "public" && scope !== "private") {
        throw new Error(`Unknown task router scope: ${scope}`);
    }
    const apiTaskRouter = Router();
    apiTaskRouter.use(scope === "private" ? requirePrivateSubject : usePublicSpace);
    apiTaskRouter.route("/").post(requestLimiter(createTask)).get(requestLimiter(loadTasks));
    apiTaskRouter.route("/:id").get(requestLimiter(loadTask)).patch(requestLimiter(updateTask)).delete(requestLimiter(deleteTask));
    return apiTaskRouter;
}
