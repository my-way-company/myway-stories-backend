import express from "express";

import { appCors, errorHandler, notFoundError, requestInterceptor, requestTracker, requireJsonBody, securityHeaders } from "./app-core/middlewares.js";

import { loggerHttp } from "./app-core/logger.js";

import { apiRouter } from "./config/routes.js";

import { env } from "./config/env.js";

const {APP_ENV, EXPRESS_JSON_LIMIT} = env;

const app = express();

app.disable("x-powered-by");

app.disable("etag");

app.use(requestInterceptor);

if (APP_ENV !== "development") app.use(loggerHttp);

app.use(securityHeaders);

app.use(appCors);

app.use(requestTracker);

app.use("/api/v1", requireJsonBody);

app.use(express.json({
    limit: EXPRESS_JSON_LIMIT,
    inflate: false
}));

app.use(apiRouter);

app.use(notFoundError);

app.use(errorHandler);

export default app;
