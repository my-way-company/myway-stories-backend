import { AsyncLocalStorage } from "node:async_hooks";

import pino, { transport, stdTimeFunctions } from "pino";

import pinoHttp from "pino-http";

import { redact } from "../config/enums.js";

import { env } from "../config/env.js";

const {APP_NAME, APP_ENV, LOG_LEVEL, MAX_ERROR_CAUSE_DEPTH} = env;

function serializeError(error, maxCauseDepth = 0, depth = 0) {
    if (!(error instanceof Error)) return {
        type: typeof error
    };
    const statusCode = error.statusCode ?? error.status;
    const errorForLog = {
        type: typeof error.constructor === "function" ? error.constructor.name : error.name
    };
    if (statusCode !== undefined) errorForLog.statusCode = statusCode;
    if (error.code !== undefined && error.code !== null) errorForLog.code = error.code;
    const isClientError = Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500;
    if (isClientError) return errorForLog;
    const isDatabaseError = error.name !== "AppError" && typeof error.severity === "string" && typeof error.code === "string" && /^[0-9A-Z]{5}$/.test(error.code);
    if (isDatabaseError) {
        errorForLog.message = error.code.startsWith("22") ? "Database data exception (message redacted)." : error.message;
        for (const key of [ "schema", "table", "column", "constraint", "dataType" ]) {
            if (typeof error[key] === "string") errorForLog[key] = error[key];
        }
    } else {
        errorForLog.message = error.message;
        errorForLog.stack = error.stack;
    }
    const hasErrorCause = Object.hasOwn(error, "cause") && error.cause instanceof Error;
    if (!hasErrorCause || depth >= maxCauseDepth) return errorForLog;
    return {
        ...errorForLog,
        cause: serializeError(error.cause, maxCauseDepth, depth + 1)
    };
}

const fileTransportTargetFile = {
    target: "pino/file",
    options: {}
};

const fileTransportTargetConsole = {
    target: "pino-pretty",
    options: {
        colorize: true,
        messageFormat: `${APP_NAME} > {msg}`,
        translateTime: "SYS:HH:MM:ss.l"
    }
};

const fileTransport = transport({
    targets: APP_ENV === "development" ? [ fileTransportTargetConsole ] : [ fileTransportTargetFile ]
});

const baseLogger = pino({
    level: LOG_LEVEL,
    formatters: {
        level: label => ({
            level: label
        }),
        bindings: () => ({
            app: APP_NAME
        })
    },
    timestamp: stdTimeFunctions.isoTime,
    serializers: {
        err: error => serializeError(error, MAX_ERROR_CAUSE_DEPTH)
    }
}, fileTransport);

export function pathnameForLog(value) {
    if (typeof value !== "string" || value === "") return "/";
    try {
        const pathname = new URL(value, "http://localhost").pathname || "/";
        return pathname.length > 512 ? `${pathname.slice(0, 512)}[truncated]` : pathname;
    } catch {
        return "[invalid-url]";
    }
}

export const asyncLocalStorage = new AsyncLocalStorage;

const boundMethods = new WeakMap;

function boundMethod(activeLogger, property, method) {
    let methods = boundMethods.get(activeLogger);
    if (!methods) {
        methods = new Map;
        boundMethods.set(activeLogger, methods);
    }
    const cached = methods.get(property);
    if (cached?.method === method) return cached.bound;
    const bound = method.bind(activeLogger);
    methods.set(property, {
        method,
        bound
    });
    return bound;
}

export const logger = new Proxy(baseLogger, {
    get(target, property, receiver) {
        const store = asyncLocalStorage.getStore();
        const activeLogger = store?.get("logger") ?? target;
        const value = Reflect.get(activeLogger, property, receiver);
        return typeof value === "function" ? boundMethod(activeLogger, property, value) : value;
    }
});

export const loggerHttp = pinoHttp({
    logger: baseLogger,
    wrapSerializers: false,
    redact,
    customProps: req => ({
        requestId: req.headers["x-request-id"],
        pageRequestId: req.headers["x-page-request-id"],
        tag: "http"
    }),
    customErrorObject(req, res, error, loggableObject) {
        const {Error: _error, ...accessLog} = loggableObject;
        return accessLog;
    },
    serializers: {
        Request(req) {
            return {
                id: req.headers["x-request-id"],
                method: req.method,
                url: pathnameForLog(req.url),
                remoteAddress: req.socket?.remoteAddress
            };
        },
        Response(res) {
            return {
                statusCode: res.statusCode
            };
        },
        Error(error) {
            return serializeError(error, MAX_ERROR_CAUSE_DEPTH);
        }
    },
    customLogLevel(req, res, err) {
        if (res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        if (err) return "error";
        if (res.statusCode >= 300) return "debug";
        return "info";
    },
    customAttributeKeys: {
        req: "Request",
        res: "Response",
        err: "Error",
        responseTime: "ResponseTime"
    },
    customSuccessMessage(req, res, responseTime) {
        return `ResponseTime: ${responseTime} ms | statusCode: ${res.statusCode} | ${req.method}: ${pathnameForLog(req.originalUrl)} | `;
    },
    customErrorMessage(req, res) {
        return `Error statusCode: ${res.statusCode} | ${req.method}: ${pathnameForLog(req.originalUrl)} | `;
    }
});
