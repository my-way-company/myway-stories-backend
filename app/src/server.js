import os from "node:os";

import process from "node:process";

import { createServer } from "node:http";

import { setInterval } from "node:timers/promises";

import appProcess from "./app-core/process.js";

import { memoryLog } from "./app-core/memory.js";

import { logger } from "./app-core/logger.js";

import { verifyDatabaseOnStartup, poolHealth } from "./app-core/db-pg.js";

import appExpress from "./app-express.js";

import { env } from "./config/env.js";

const {APP_NAME, APP_ENV, LOG_LEVEL, PORT, PG_POOL_HEALTH_INTERVAL_MS, MEMORY_LOG_INTERVAL_MS} = env;

const httpServer = createServer(appExpress);

httpServer.keepAliveTimeout = 65e3;

httpServer.headersTimeout = 7e4;

httpServer.requestTimeout = 75e3;

httpServer.maxRequestsPerSocket = 1e3;

httpServer.maxHeadersCount = 64;

appProcess(httpServer);

async function runPeriodicTask(intervalMs, task, tag) {
    for await (const _ of setInterval(intervalMs)) {
        try {
            await task();
        } catch (error) {
            logger.error({
                err: error,
                tag
            }, "Periodic task failed.");
        }
    }
}

function getLocalIp() {
    const nets = os.networkInterfaces();
    for (const iface of Object.values(nets)) {
        for (const net of iface) {
            if (net.family === "IPv4" && !net.internal) return net.address;
        }
    }
    return null;
}

async function startServer() {
    try {
        await verifyDatabaseOnStartup();
    } catch (error) {
        logger.fatal({
            err: error,
            tag: "start"
        }, "Initial DB check failed! Shutting down the application!");
        process.exitCode = 1;
        process.kill(process.pid, "SIGTERM");
        return;
    }
    httpServer.once("error", error => {
        logger.fatal({
            err: error,
            tag: "start"
        }, "HTTP server failed to start! Shutting down the application!");
        process.exitCode = 1;
        process.kill(process.pid, "SIGTERM");
    });
    httpServer.listen(PORT, () => {
        logger.info({
            tag: "start"
        }, `${APP_NAME} => NodeJS=${process.version} | APP_ENV=${APP_ENV} | LOG_LEVEL=${LOG_LEVEL} | ADDR=${getLocalIp()}:${PORT} |`);
        void runPeriodicTask(PG_POOL_HEALTH_INTERVAL_MS, poolHealth, "db-pool-health").catch(error => {
            logger.error({
                err: error,
                tag: "db-pool-health"
            }, "Periodic DB health check was aborted");
        });
        void runPeriodicTask(MEMORY_LOG_INTERVAL_MS, memoryLog, "memory").catch(error => {
            logger.error({
                err: error,
                tag: "memory"
            }, "Periodic memory check was aborted");
        });
    });
}

void startServer();
