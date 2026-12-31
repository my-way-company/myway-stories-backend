import process from "node:process";

import { randomUUID } from "node:crypto";

import { AppError, DomainError } from "./errors.js";

import { responseError, retryAfterForError, statusCodeForError } from "./http-response.js";

import { normalizeAuthSubject, normalizeIpAddress } from "./request-validation.js";

import { logger, asyncLocalStorage, pathnameForLog } from "./logger.js";

import { env } from "../config/env.js";

const {ALLOW_URL, RESPONSETIME_DURATION_MS, AUTH_TRUSTED_PROXY_IP, MAX_ACTIVE_REQUESTS} = env;

const allowUrl = (ALLOW_URL || "").split(",").map(origin => normalizeOrigin(origin.trim())).filter(Boolean);

const corsConfig = {
    origin: allowUrl,
    methods: "GET,HEAD,PATCH,POST,DELETE",
    allowedHeaders: "Content-Type, X-Page-Request-ID, X-Request-ID"
};

const allowedMethods = new Set(corsConfig.methods.split(","));

const allowedHeaderNames = new Set(corsConfig.allowedHeaders.toLowerCase().split(",").map(name => name.trim()));

function normalizeOrigin(origin) {
    return origin ? origin.replace(/\/$/, "").toLowerCase() : origin;
}

function headerForLog(value, maxLength = 256) {
    return typeof value === "string" ? value.slice(0, maxLength) : null;
}

export function appCors(req, res, next) {
    const requestOrigin = req.headers.origin;
    res.vary("Origin");
    const allowed = Boolean(requestOrigin) && corsConfig.origin.includes(normalizeOrigin(requestOrigin));
    if (requestOrigin && !allowed) {
        return next(new AppError("Origin is not allowed.", {
            statusCode: 403,
            details: {
                origin: headerForLog(requestOrigin)
            }
        }));
    }
    if (allowed) res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    if (req.method === "OPTIONS") {
        if (!allowed) {
            return res.status(204).end();
        }
        res.vary("Access-Control-Request-Headers");
        res.vary("Access-Control-Request-Method");
        const requestedMethod = req.headers["access-control-request-method"];
        if (requestedMethod && !allowedMethods.has(requestedMethod)) {
            return next(new AppError("Preflight method is not allowed.", {
                statusCode: 403,
                details: {
                    requestedMethod: headerForLog(requestedMethod, 32)
                }
            }));
        }
        res.setHeader("Access-Control-Allow-Methods", corsConfig.methods);
        const requestHeaders = req.headers["access-control-request-headers"];
        if (requestHeaders && requestHeaders.toLowerCase().split(",").some(name => !allowedHeaderNames.has(name.trim()))) {
            return next(new AppError("Preflight header is not allowed.", {
                statusCode: 403,
                details: {
                    requestedHeaders: headerForLog(requestHeaders)
                }
            }));
        }
        res.setHeader("Access-Control-Allow-Headers", corsConfig.allowedHeaders);
        return res.status(204).end();
    }
    next();
}

const REQUEST_ID_PATTERN = /^[0-9a-f]{32}$/;

export function requestInterceptor(req, res, next) {
    const requestHeader = req.headers["x-request-id"];
    const requestId = REQUEST_ID_PATTERN.test(requestHeader ?? "") ? requestHeader : randomUUID().replaceAll("-", "");
    req.headers["x-request-id"] = requestId;
    const pageRequestHeader = req.headers["x-page-request-id"];
    const pageRequestId = REQUEST_ID_PATTERN.test(pageRequestHeader ?? "") ? pageRequestHeader : undefined;
    req.headers["x-page-request-id"] = pageRequestId;
    const childLogger = logger.child({
        requestId,
        pageRequestId
    });
    const store = new Map;
    store.set("logger", childLogger);
    asyncLocalStorage.run(store, next);
}

export function requestTracker(req, res, next) {
    const start = process.hrtime();
    res.on("finish", () => {
        const end = process.hrtime(start);
        const durationMs = end[0] * 1e3 + end[1] / 1e6;
        const logLevelRequest = durationMs > RESPONSETIME_DURATION_MS ? logger.warn : logger.debug;
        logLevelRequest({
            tag: durationMs > RESPONSETIME_DURATION_MS ? "slow-request" : "request"
        }, `${req.method} ${pathnameForLog(req.originalUrl)} | ${Math.trunc(durationMs)} ms `);
    });
    next();
}

export function notFoundError(req, res) {
    throw new AppError("Not found!", {
        statusCode: 404
    });
}

export function errorHandler(error, req, res, next) {
    const id = req.headers["x-request-id"] ?? null;
    const statusCode = statusCodeForError(error);
    const isFatal = error instanceof AppError && error.isFatal === true;
    const requestIdField = asyncLocalStorage.getStore() ? {} : {
        requestId: id
    };
    if (res.headersSent) {
        res.destroy();
    } else {
        const retryAfterSeconds = retryAfterForError(error);
        if (retryAfterSeconds !== null) res.setHeader("Retry-After", String(retryAfterSeconds));
        res.status(statusCode).json(responseError(statusCode, id, error instanceof AppError ? error.validationErrors : null));
    }
    if (isFatal) {
        logger.fatal({
            err: error,
            ...requestIdField,
            tag: "errorHandler"
        }, "SHUTTING DOWN the application from errorHandler!");
        process.exitCode = 1;
        process.kill(process.pid, "SIGTERM");
    } else if (statusCode < 500) {
        const isAppError = error instanceof AppError;
        const hasSafeMessage = isAppError || error instanceof DomainError;
        const reason = hasSafeMessage ? error.message : typeof error?.type === "string" ? error.type : error?.name ?? "unknown";
        const method = req.method;
        const path = pathnameForLog(req.originalUrl);
        logger.warn({
            ...requestIdField,
            tag: "errorHandler",
            statusCode,
            method,
            path,
            reason,
            details: isAppError ? error.details ?? undefined : undefined
        }, `HTTP ${statusCode} ${method} ${path}: ${reason}`);
    } else if ((error instanceof AppError || error instanceof DomainError) && error.logged) {
        logger.error({
            ...requestIdField,
            tag: "errorHandler",
            statusCode,
            reason: error.message,
            code: error.code ?? undefined
        }, "HTTP request failed.");
    } else {
        logger.error({
            err: error,
            ...requestIdField,
            tag: "errorHandler",
            statusCode
        }, "HTTP request failed.");
    }
}

const trustedPeers = new Set(AUTH_TRUSTED_PROXY_IP.map(normalizeIpAddress).filter(Boolean));

export function requireAuth(req, res, next) {
    req.authSubject = null;
    const header = req.headers?.["x-auth-subject"];
    if (header === undefined) {
        return next(new AppError("Authentication required.", {
            statusCode: 401
        }));
    }
    const subject = normalizeAuthSubject(header);
    if (!subject) {
        return next(new AppError("Authentication required.", {
            statusCode: 401
        }));
    }
    const peer = normalizeIpAddress(req.socket?.remoteAddress);
    if (!trustedPeers.has(peer)) {
        return next(new AppError("Untrusted authentication proxy.", {
            statusCode: 403,
            details: {
                peer: peer ?? req.socket?.remoteAddress ?? null
            }
        }));
    }
    req.authSubject = subject;
    return next();
}

export function securityHeaders(req, res, next) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    next();
}

export function requireJsonBody(req, res, next) {
    if ([ "POST", "PATCH" ].includes(req.method) && !req.is("application/json")) {
        return next(new AppError("Only application/json is supported.", {
            statusCode: 415
        }));
    }
    return next();
}

let activeRequests = 0;

export function requestLimiter(handler) {
    return async function limitedHandler(req, res) {
        if (activeRequests >= MAX_ACTIVE_REQUESTS) {
            throw new AppError("Request capacity exceeded.", {
                statusCode: 503,
                retryAfterSeconds: 1,
                logged: true
            });
        }
        activeRequests += 1;
        try {
            return await handler(req, res);
        } finally {
            activeRequests -= 1;
        }
    };
}
