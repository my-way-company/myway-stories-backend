import { Pool } from "pg";

import { AppError, DomainError } from "./errors.js";

import { logger } from "./logger.js";

import { env } from "../config/env.js";

const {PG_USER, PG_HOST, PG_DATABASE, PG_PASSWORD, PG_PORT, PG_SCHEMA, PG_CONNECTION_TIMEOUT_MS, PG_QUERY_TIMEOUT_MS, PG_STATEMENT_TIMEOUT_MS} = env;

function summarizeQueryForLog(query) {
    return query.trim().replace(/\s+/g, " ").slice(0, 1e3);
}

function summarizeQueryParameterForLog(parameter) {
    if (parameter === null || parameter === undefined) return {
        type: "null"
    };
    if (Buffer.isBuffer(parameter)) return {
        type: "buffer",
        bytes: parameter.length
    };
    if (Array.isArray(parameter)) return {
        type: "array",
        length: parameter.length
    };
    if (parameter instanceof Date) return {
        type: "date"
    };
    if (typeof parameter === "string") return {
        type: "string",
        length: parameter.length
    };
    if (typeof parameter === "object") return {
        type: "object"
    };
    return {
        type: typeof parameter,
        value: parameter
    };
}

const poolConfig = {
    user: PG_USER,
    host: PG_HOST,
    database: PG_DATABASE,
    password: PG_PASSWORD,
    port: PG_PORT,
    max: 10,
    idleTimeoutMillis: 3e4,
    connectionTimeoutMillis: PG_CONNECTION_TIMEOUT_MS,
    query_timeout: PG_QUERY_TIMEOUT_MS,
    statement_timeout: PG_STATEMENT_TIMEOUT_MS
};

const pool = new Pool(poolConfig);

function poolStats() {
    return {
        active: pool.totalCount - pool.idleCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
        total: pool.totalCount
    };
}

const TRANSIENT_DB_CODES = new Set([ "57014", "57P01", "57P02", "57P03", "53300", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND" ]);

const TRANSIENT_DB_MESSAGES = [ "timeout exceeded when trying to connect", "Connection terminated", "Query read timeout" ];

function dbError(message, error, logged) {
    const code = typeof error?.code === "string" ? error.code : "";
    const errorMessage = typeof error?.message === "string" ? error.message : "";
    const transient = code.startsWith("08") || TRANSIENT_DB_CODES.has(code) || TRANSIENT_DB_MESSAGES.some(text => errorMessage.includes(text));
    if (transient) return new DomainError(message, {
        kind: "unavailable",
        logged,
        cause: error
    });
    return new AppError(message, {
        logged,
        cause: error
    });
}

const READY_CACHE_MS = 1e3;

let readyCheck = null;

export function checkDatabaseReady() {
    const now = Date.now();
    if (readyCheck === null || readyCheck.expiresAt <= now) {
        readyCheck = {
            expiresAt: now + READY_CACHE_MS,
            result: executeQuery("SELECT 1")
        };
    }
    return readyCheck.result;
}

function handlePoolError(error) {
    logger.error({
        err: error,
        tag: "db-pool"
    }, "Error on idle pool connection; the connection was removed.");
}

pool.on("error", handlePoolError);

export async function verifyDatabaseOnStartup() {
    let client = null;
    let releaseError = null;
    try {
        client = await pool.connect();
        await client.query("SELECT 1");
        const rolePolicy = await client.query(`\n      SELECT n.oid IS NOT NULL AS schema_exists,\n             (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls\n              OR EXISTS (SELECT 1 FROM pg_auth_members membership WHERE membership.member = r.oid)) AS privileged,\n             (pg_has_role(r.oid, d.datdba, 'MEMBER') OR pg_has_role(r.oid, n.nspowner, 'MEMBER')\n              OR EXISTS (SELECT 1 FROM pg_class owned_relation\n                         WHERE owned_relation.relnamespace = n.oid AND pg_has_role(r.oid, owned_relation.relowner, 'MEMBER'))\n              OR EXISTS (SELECT 1 FROM pg_proc owned_function\n                         WHERE owned_function.pronamespace = n.oid AND pg_has_role(r.oid, owned_function.proowner, 'MEMBER'))\n             ) AS owns_objects,\n             (EXISTS (SELECT 1 FROM pg_namespace writable\n                      WHERE writable.nspname !~ '^pg_' AND writable.nspname <> 'information_schema'\n                        AND has_schema_privilege(current_user, writable.oid, 'CREATE'))\n              OR has_database_privilege(current_user, d.oid, 'CREATE')) AS can_create\n      FROM pg_roles r\n      JOIN pg_database d ON d.datname = current_database()\n      LEFT JOIN pg_namespace n ON n.nspname = $1\n      WHERE r.rolname = current_user\n    `, [ PG_SCHEMA ]);
        const policy = rolePolicy.rows[0];
        if (policy?.schema_exists !== true) {
            throw new AppError(`Database schema '${PG_SCHEMA}' does not exist.`, {
                isFatal: true
            });
        }
        if (policy.privileged !== false || policy.owns_objects !== false || policy.can_create !== false) {
            throw new AppError("Application user must have DML privileges only.", {
                isFatal: true
            });
        }
        logger.info({
            tag: "start",
            PG_CONNECTION_TIMEOUT_MS,
            PG_QUERY_TIMEOUT_MS,
            PG_STATEMENT_TIMEOUT_MS,
            PG_CONNECTION_AND_QUERY_TIMEOUT: PG_CONNECTION_TIMEOUT_MS + PG_QUERY_TIMEOUT_MS
        }, `Successfully connected to database: ${poolConfig.host}>${poolConfig.database} | "${poolConfig.user}" |`);
    } catch (error) {
        releaseError = error;
        throw new AppError("Initial DB connection check failed.", {
            isFatal: true,
            cause: error
        });
    } finally {
        client?.release(releaseError);
    }
}

async function getClient() {
    return await pool.connect();
}

export async function closePool() {
    logger.trace({
        tag: "db-pool"
    }, "Closing pool!");
    await pool.end();
}

export async function executeTransaction(fn) {
    const startTime = Date.now();
    const client = await getClient().catch(error => {
        throw dbError("DB connection for transaction failed.", error, false);
    });
    let releaseError = null;
    let outcome = "ROLLBACK";
    const control = command => client.query(command).catch(error => {
        throw dbError(`DB transaction ${command} failed.`, error, false);
    });
    try {
        await control("BEGIN");
        const result = await fn(client);
        outcome = "UNKNOWN";
        const commitResult = await client.query("COMMIT").catch(error => {
            throw new AppError("DB transaction COMMIT failed; the write may have been applied.", {
                cause: error
            });
        });
        outcome = commitResult?.command === "COMMIT" ? "COMMIT" : "ROLLBACK";
        if (outcome !== "COMMIT") {
            throw new AppError("DB transaction was not confirmed by COMMIT.");
        }
        return result;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            releaseError = rollbackError;
            logger.error({
                err: rollbackError,
                tag: "db-pool"
            }, "Error during ROLLBACK!");
        }
        throw error;
    } finally {
        client.release(releaseError);
        if (logger.isLevelEnabled("debug")) {
            logger.debug({
                tag: "sql-transaction",
                responseTime: Date.now() - startTime,
                outcome
            }, "DB transaction finished");
        }
    }
}

export async function executeQuery(query, parameters = [], client = null, startTime = Date.now()) {
    let failed = false;
    try {
        return client === null ? await pool.query(query, parameters) : await client.query(query, parameters);
    } catch (error) {
        failed = true;
        logger.error({
            err: error,
            tag: "sql-error",
            code: error.code ?? null,
            responseTime: Date.now() - startTime,
            query: summarizeQueryForLog(query),
            parameters: parameters.map(summarizeQueryParameterForLog),
            pool: poolStats()
        }, `DB query failed${error.code ? ` [${error.code}]` : ""}.`);
        throw dbError("Error executing DB query.", error, true);
    } finally {
        if (!failed && logger.isLevelEnabled("debug")) {
            const durationMs = Date.now() - startTime;
            logger.debug({
                tag: "sql-query",
                responseTime: durationMs,
                query: summarizeQueryForLog(query),
                parameters: parameters.map(summarizeQueryParameterForLog),
                pool: poolStats()
            }, `DB query completed | ${durationMs} ms`);
        }
    }
}

export function poolHealth() {
    const stats = {
        ...poolStats(),
        max: poolConfig.max,
        timestamp: (new Date).toISOString()
    };
    logger.debug({
        tag: "db-pool-health",
        ...stats
    }, "Pool health check");
    if (stats.waiting > 5) {
        logger.warn({
            tag: "db-pool-health",
            ...stats
        }, `Pool overloaded! ${stats.waiting} requests waiting`);
    }
    if (stats.idle === 0 && stats.active >= poolConfig.max) {
        logger.warn({
            tag: "db-pool-health",
            ...stats
        }, "All connections are busy – possible bottleneck!");
    }
    return stats;
}
