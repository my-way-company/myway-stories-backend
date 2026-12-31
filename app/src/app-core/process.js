import process from "node:process";

import { logger } from "./logger.js";

import { closePool } from "./db-pg.js";

import { env } from "../config/env.js";

const {SHUTDOWN_TIMEOUT_MS} = env;

export default function appProcess(httpServer) {
    let isShuttingDown = false;
    let isFinalizing = false;
    let forceShutdownTimer = null;
    function currentExitCode() {
        return Number.isInteger(process.exitCode) ? process.exitCode : 0;
    }
    function exitProcess() {
        const exitCode = currentExitCode();
        const pid = process.pid;
        const tag = "exit";
        const logLevelExit = exitCode === 0 ? logger.info : logger.fatal;
        logLevelExit({
            pid,
            tag
        }, `Last line in the log! The process is exiting with code (${exitCode}).`);
        process.exit(exitCode);
    }
    function startShutdown(requestedExitCode, reason) {
        const pid = process.pid;
        const tag = "exit";
        process.exitCode = Math.max(currentExitCode(), requestedExitCode);
        if (isShuttingDown) {
            logger.warn({
                pid,
                tag,
                reason,
                exitCode: currentExitCode()
            }, "Graceful shutdown is already in progress.");
            return;
        }
        isShuttingDown = true;
        logger.warn({
            pid,
            tag,
            reason,
            exitCode: currentExitCode(),
            SHUTDOWN_TIMEOUT_MS
        }, "Starting graceful shutdown!");
        forceShutdownTimer = setTimeout(() => {
            process.exitCode = Math.max(currentExitCode(), 1);
            const exitCode = currentExitCode();
            logger.error({
                pid,
                tag,
                reason,
                exitCode,
                SHUTDOWN_TIMEOUT_MS
            }, "Graceful shutdown did not finish in time; forcibly closing connections.");
            httpServer?.closeAllConnections?.();
            exitProcess();
        }, SHUTDOWN_TIMEOUT_MS);
        forceShutdownTimer.unref();
        const finishShutdown = async () => {
            if (isFinalizing) return;
            isFinalizing = true;
            try {
                await closePool();
            } catch (error) {
                process.exitCode = Math.max(currentExitCode(), 1);
                logger.error({
                    pid,
                    tag,
                    err: error
                }, "Error while closing the pool!");
            } finally {
                clearTimeout(forceShutdownTimer);
                const exitCode = currentExitCode();
                logger.warn({
                    pid,
                    tag,
                    reason,
                    exitCode
                }, "Graceful shutdown finished! Exiting the process!");
                exitProcess();
            }
        };
        if (httpServer?.listening) {
            httpServer.close(error => {
                if (error) {
                    process.exitCode = Math.max(currentExitCode(), 1);
                    logger.error({
                        pid,
                        tag,
                        err: error
                    }, "Error while closing the HTTP server!");
                }
                void finishShutdown();
            });
        } else {
            void finishShutdown();
        }
    }
    process.on("unhandledRejection", error => {
        const pid = process.pid;
        const tag = "unhandledRejection";
        logger.fatal({
            err: error,
            pid,
            tag
        }, "Unhandled promise rejection; the process is shutting down in a controlled manner.");
        startShutdown(1, tag);
    });
    process.on("uncaughtException", error => {
        const pid = process.pid;
        const tag = "uncaughtException";
        logger.fatal({
            err: error,
            pid,
            tag
        }, "Uncaught exception; the process is shutting down in a controlled manner.");
        startShutdown(1, tag);
        httpServer?.closeAllConnections?.();
    });
    process.on("SIGTERM", () => startShutdown(currentExitCode(), "SIGTERM"));
    process.on("SIGINT", () => startShutdown(currentExitCode(), "SIGINT"));
}
