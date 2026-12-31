import process from "node:process";

import { isIP } from "node:net";

const MAX_TIMER_MS = 2147483647;

function readRequiredString(ctx, variableName, options = {}) {
    const {allowedValues = null, pattern = null, preserveWhitespace = false} = options;
    const rawValue = ctx.source[variableName];
    if (typeof rawValue !== "string" || rawValue.trim() === "") {
        ctx.errors.push(`${variableName} is not set.`);
        return "";
    }
    const value = preserveWhitespace ? rawValue : rawValue.trim();
    if (allowedValues && !allowedValues.includes(value)) {
        ctx.errors.push(`${variableName} must have one of the values: ${allowedValues.join(", ")}.`);
    }
    if (pattern && !pattern.test(value)) {
        ctx.errors.push(`${variableName} has an invalid format.`);
    }
    return value;
}

function readRequiredPositiveInteger(ctx, variableName, maximumValue = Number.MAX_SAFE_INTEGER) {
    const rawValue = readRequiredString(ctx, variableName);
    if (rawValue === "") return 0;
    const value = Number(rawValue);
    if (!Number.isInteger(value) || value <= 0 || value > maximumValue) {
        ctx.errors.push(`${variableName} must be a positive integer up to ${maximumValue}.`);
        return 0;
    }
    return value;
}

function readOptionalPositiveInteger(ctx, variableName, defaultValue, maximumValue) {
    if (ctx.source[variableName] === undefined) return defaultValue;
    return readRequiredPositiveInteger(ctx, variableName, maximumValue);
}

function readJsonLimit(ctx) {
    const value = readRequiredString(ctx, "EXPRESS_JSON_LIMIT");
    const match = /^(\d+(?:\.\d+)?)(b|kb|mb|gb)?$/i.exec(value);
    const units = {
        b: 1,
        kb: 1024,
        mb: 1024 ** 2,
        gb: 1024 ** 3
    };
    const bytes = match ? Number(match[1]) * units[(match[2] ?? "b").toLowerCase()] : 0;
    if (value !== "" && (!Number.isFinite(bytes) || bytes < 1 || bytes > 65536)) {
        ctx.errors.push("EXPRESS_JSON_LIMIT must be a size from 1 B to 64 KiB; 16kb is recommended.");
    }
    return value;
}

function readTrustedProxyIps(ctx) {
    const rawValue = ctx.source.AUTH_TRUSTED_PROXY_IP;
    if (rawValue === undefined || rawValue.trim() === "") return Object.freeze([]);
    const addresses = rawValue.split(",").map(value => value.trim());
    if (addresses.some(value => value.includes("%") || isIP(value) === 0)) {
        ctx.errors.push("AUTH_TRUSTED_PROXY_IP must contain only exact IPv4/IPv6 addresses, without CIDR or wildcards.");
    }
    return Object.freeze([ ...new Set(addresses) ]);
}

function readAllowedOrigins(ctx) {
    const value = readRequiredString(ctx, "ALLOW_URL");
    if (value === "") return value;
    const originValues = value.split(",").map(origin => origin.trim());
    const origins = originValues.filter(Boolean);
    if (originValues.some(origin => origin === "")) {
        ctx.errors.push("ALLOW_URL must not contain empty origin values.");
    }
    for (const origin of origins) {
        if (origin === "*") {
            ctx.errors.push("ALLOW_URL=* is not allowed for an API with authenticated routes; specify explicit trusted origins.");
            continue;
        }
        try {
            const parsedOrigin = new URL(origin);
            if (![ "http:", "https:" ].includes(parsedOrigin.protocol) || parsedOrigin.origin !== origin) {
                ctx.errors.push(`ALLOW_URL contains an invalid origin: ${origin}.`);
            }
        } catch {
            ctx.errors.push(`ALLOW_URL contains an invalid origin: ${origin}.`);
        }
    }
    return value;
}

function pgTimeoutControl(ctx, statementTimeoutMs, queryTimeoutMs) {
    if (statementTimeoutMs > queryTimeoutMs) {
        ctx.errors.push("PG_STATEMENT_TIMEOUT_MS must be less than or equal to PG_QUERY_TIMEOUT_MS.");
    }
}

export function createConfig(source) {
    const ctx = {
        source,
        errors: []
    };
    const pgConnectionTimeoutMs = readRequiredPositiveInteger(ctx, "PG_CONNECTION_TIMEOUT_MS", MAX_TIMER_MS);
    const pgQueryTimeoutMs = readRequiredPositiveInteger(ctx, "PG_QUERY_TIMEOUT_MS", MAX_TIMER_MS);
    const pgStatementTimeoutMs = readRequiredPositiveInteger(ctx, "PG_STATEMENT_TIMEOUT_MS", MAX_TIMER_MS);
    const trustedProxyIps = readTrustedProxyIps(ctx);
    pgTimeoutControl(ctx, pgStatementTimeoutMs, pgQueryTimeoutMs);
    const config = Object.freeze({
        ALLOW_URL: readAllowedOrigins(ctx),
        APP_NAME: readRequiredString(ctx, "APP_NAME", {
            pattern: /^[^\x00-\x1f\x7f-\x9f]{1,128}$/
        }),
        APP_ENV: readRequiredString(ctx, "APP_ENV", {
            allowedValues: [ "development", "production" ]
        }),
        LOG_LEVEL: readRequiredString(ctx, "LOG_LEVEL", {
            allowedValues: [ "fatal", "error", "warn", "info", "debug", "trace", "silent" ]
        }),
        NODE_ENV: readRequiredString(ctx, "NODE_ENV", {
            allowedValues: [ "development", "production" ]
        }),
        MAX_ERROR_CAUSE_DEPTH: readRequiredPositiveInteger(ctx, "MAX_ERROR_CAUSE_DEPTH", 10),
        MAX_ACTIVE_REQUESTS: readRequiredPositiveInteger(ctx, "MAX_ACTIVE_REQUESTS"),
        MEMORY_LOG_INTERVAL_MS: readRequiredPositiveInteger(ctx, "MEMORY_LOG_INTERVAL_MS", MAX_TIMER_MS),
        MEMORY_RSS_WARN_LIMIT_MB: readRequiredPositiveInteger(ctx, "MEMORY_RSS_WARN_LIMIT_MB"),
        PORT: readRequiredPositiveInteger(ctx, "PORT", 65535),
        RESPONSETIME_DURATION_MS: readRequiredPositiveInteger(ctx, "RESPONSETIME_DURATION_MS"),
        SHUTDOWN_TIMEOUT_MS: readRequiredPositiveInteger(ctx, "SHUTDOWN_TIMEOUT_MS", MAX_TIMER_MS),
        EXPRESS_JSON_LIMIT: readJsonLimit(ctx),
        PG_HOST: readRequiredString(ctx, "PG_HOST"),
        PG_PORT: readRequiredPositiveInteger(ctx, "PG_PORT", 65535),
        PG_SCHEMA: readRequiredString(ctx, "PG_SCHEMA", {
            pattern: /^[a-z_][a-z0-9_]{0,62}$/
        }),
        PG_DATABASE: readRequiredString(ctx, "PG_DATABASE"),
        PG_USER: readRequiredString(ctx, "PG_USER"),
        PG_PASSWORD: readRequiredString(ctx, "PG_PASSWORD", {
            preserveWhitespace: true
        }),
        PG_CONNECTION_TIMEOUT_MS: pgConnectionTimeoutMs,
        PG_POOL_HEALTH_INTERVAL_MS: readRequiredPositiveInteger(ctx, "PG_POOL_HEALTH_INTERVAL_MS", MAX_TIMER_MS),
        PG_QUERY_TIMEOUT_MS: pgQueryTimeoutMs,
        PG_STATEMENT_TIMEOUT_MS: pgStatementTimeoutMs,
        AUTH_TRUSTED_PROXY_IP: trustedProxyIps,
        TASK_PUBLIC_MAX_ROWS: readOptionalPositiveInteger(ctx, "TASK_PUBLIC_MAX_ROWS", 1e3, 1e3),
        TASK_LIST_MAX_ROWS: readOptionalPositiveInteger(ctx, "TASK_LIST_MAX_ROWS", 1e3, 1e3)
    });
    if (config.TASK_PUBLIC_MAX_ROWS > config.TASK_LIST_MAX_ROWS) {
        ctx.errors.push("TASK_PUBLIC_MAX_ROWS must not be greater than TASK_LIST_MAX_ROWS.");
    }
    if (trustedProxyIps.length === 0) {
        ctx.errors.push("AUTH_TRUSTED_PROXY_IP is required for authenticated routes.");
    }
    if (config.APP_ENV !== config.NODE_ENV) {
        ctx.errors.push("APP_ENV and NODE_ENV must have the same value.");
    }
    if (ctx.errors.length > 0) {
        throw new Error(`Invalid environment configuration:\n- ${ctx.errors.join("\n- ")}`);
    }
    return config;
}

export const env = createConfig(process.env);
