import process from "node:process";

import os from "node:os";

import { logger } from "./logger.js";

import { env } from "../config/env.js";

const {MEMORY_RSS_WARN_LIMIT_MB} = env;

const BYTES_IN_MB = 1024 * 1024;

function bytesToMb(bytes) {
    return Number((bytes / BYTES_IN_MB).toFixed(2));
}

export function memoryLog() {
    const pid = process.pid;
    const memoryData = process.memoryUsage();
    const stats = {
        rssMb: bytesToMb(memoryData.rss),
        heapTotalMb: bytesToMb(memoryData.heapTotal),
        heapUsedMb: bytesToMb(memoryData.heapUsed),
        externalMb: bytesToMb(memoryData.external),
        arrayBuffersMb: bytesToMb(memoryData.arrayBuffers),
        hostFreeMb: bytesToMb(os.freemem()),
        hostTotalMb: bytesToMb(os.totalmem()),
        processUptimeSeconds: Number(process.uptime().toFixed(2))
    };
    if (stats.rssMb >= MEMORY_RSS_WARN_LIMIT_MB) {
        logger.warn({
            pid,
            tag: "memory",
            ...stats,
            MEMORY_RSS_WARN_LIMIT_MB
        }, "RSS memory is above the warning threshold");
    } else {
        logger.debug({
            pid,
            tag: "memory",
            ...stats,
            MEMORY_RSS_WARN_LIMIT_MB
        }, "Process memory status");
    }
    return stats;
}
