import process from "node:process";

import { dim, FAIL_MARK, PASS_MARK, red, separator, table } from "../reporter.js";

function readPositiveInteger(name, defaultValue, maximumValue) {
    const rawValue = process.env[name] ?? String(defaultValue);
    if (!/^[1-9]\d*$/.test(rawValue)) {
        throw new Error(`${name} must be a positive integer.`);
    }
    const value = Number(rawValue);
    if (!Number.isSafeInteger(value) || value > maximumValue) {
        throw new Error(`${name} must be a positive integer up to ${maximumValue}.`);
    }
    return value;
}

function readNonNegativeNumber(name, defaultValue, maximumValue) {
    const rawValue = process.env[name] ?? String(defaultValue);
    if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(rawValue)) {
        throw new Error(name + " must be zero or a positive number.");
    }
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value > maximumValue) {
        throw new Error(name + " must be zero or a positive number up to " + maximumValue + ".");
    }
    return value;
}

const targetUrl = process.env.TARGET_URL ?? "http://127.0.0.1:7777/api/v1/tasks";

const connections = readPositiveInteger("CONCURRENT_CONNECTIONS", 20, 200);

const durationSeconds = readPositiveInteger("DURATION_SECONDS", 60, 300);

const requestTimeoutMs = readPositiveInteger("REQUEST_TIMEOUT_MS", 5e3, 6e4);

const minimumRequestsPerSecond = readNonNegativeNumber("MIN_REQUESTS_PER_SECOND", 1, 1e5);

const maximumP95LatencyMs = readNonNegativeNumber("MAX_P95_LATENCY_MS", 5e3, 12e4);

const latencyBucketsMs = Object.freeze([ 1, 2, 5, 10, 25, 50, 100, 250, 500, 1e3, 2e3, 5e3, 1e4, 3e4, 6e4 ]);

const latencyHistogram = new Uint32Array(latencyBucketsMs.length + 1);

let measuredRequests = 0;

const startedAt = performance.now();

const deadline = startedAt + durationSeconds * 1e3;

const metrics = {
    successfulRequests: 0,
    non2xx: 0,
    errors: 0,
    timeouts: 0,
    latencyTotalMs: 0,
    latencyMinMs: Number.POSITIVE_INFINITY,
    latencyMaxMs: 0
};

function recordLatency(latencyMs) {
    const bucketIndex = latencyBucketsMs.findIndex(bucketLimit => latencyMs <= bucketLimit);
    latencyHistogram[bucketIndex === -1 ? latencyBucketsMs.length : bucketIndex] += 1;
    measuredRequests += 1;
}

function percentileFromHistogram(percentile) {
    if (measuredRequests === 0) return Number.POSITIVE_INFINITY;
    const rank = Math.max(1, Math.ceil(measuredRequests * percentile));
    let cumulative = 0;
    for (let index = 0; index < latencyHistogram.length; index += 1) {
        cumulative += latencyHistogram[index];
        if (cumulative >= rank) return latencyBucketsMs[index] ?? metrics.latencyMaxMs;
    }
    return metrics.latencyMaxMs;
}

async function runWorker() {
    while (performance.now() < deadline) {
        const controller = new AbortController;
        const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
        const requestStartedAt = performance.now();
        try {
            const response = await fetch(targetUrl, {
                method: "GET",
                headers: {
                    accept: "application/json"
                },
                signal: controller.signal
            });
            await response.arrayBuffer();
            const latencyMs = performance.now() - requestStartedAt;
            metrics.latencyTotalMs += latencyMs;
            metrics.latencyMinMs = Math.min(metrics.latencyMinMs, latencyMs);
            metrics.latencyMaxMs = Math.max(metrics.latencyMaxMs, latencyMs);
            recordLatency(latencyMs);
            if (response.ok) metrics.successfulRequests += 1; else metrics.non2xx += 1;
        } catch (error) {
            if (error?.name === "AbortError") metrics.timeouts += 1; else metrics.errors += 1;
        } finally {
            clearTimeout(timeout);
        }
    }
}

await Promise.all(Array.from({
    length: connections
}, () => runWorker()));

const elapsedMs = performance.now() - startedAt;

const totalRequests = metrics.successfulRequests + metrics.non2xx;

const averageLatencyMs = totalRequests === 0 ? 0 : metrics.latencyTotalMs / totalRequests;

const requestsPerSecond = totalRequests / (elapsedMs / 1e3);

const p95LatencyMs = percentileFromHistogram(.95);

const formatMs = value => Number.isFinite(value) ? `${value.toFixed(2)} ms` : "-";

const throughputPassed = requestsPerSecond >= minimumRequestsPerSecond;

const p95Passed = p95LatencyMs <= maximumP95LatencyMs;

const checks = [ {
    name: "network errors",
    passed: metrics.errors === 0,
    actual: String(metrics.errors),
    limit: "expected 0"
}, {
    name: "timeouts",
    passed: metrics.timeouts === 0,
    actual: String(metrics.timeouts),
    limit: `expected 0; request timeout ${requestTimeoutMs} ms`
}, {
    name: "non-2xx responses",
    passed: metrics.non2xx === 0,
    actual: String(metrics.non2xx),
    limit: "expected 0"
}, {
    name: "requests executed",
    passed: totalRequests > 0,
    actual: String(totalRequests),
    limit: "expected more than 0"
}, {
    name: "throughput",
    passed: throughputPassed,
    actual: `${requestsPerSecond.toFixed(2)} requests/s`,
    limit: `minimum ${minimumRequestsPerSecond}`
}, {
    name: "P95 latency",
    passed: p95Passed,
    actual: formatMs(p95LatencyMs),
    limit: `maximum ${maximumP95LatencyMs} ms; histogram upper bound`
} ];

const failedChecks = checks.filter(({passed}) => !passed).length;

const redWhen = condition => condition ? red : undefined;

process.stdout.write([ separator(`Load test: GET ${targetUrl}`).trimEnd(), `  ${connections} concurrent connections | ${(elapsedMs / 1e3).toFixed(2)} s`, ...checks.map(({name, passed, actual, limit}) => `  ${passed ? PASS_MARK : FAIL_MARK} ${name.padEnd(18)} ${actual.padEnd(18)} ${dim(`(${limit})`)}`), separator().trimEnd(), table([ {
    label: "successful",
    value: String(metrics.successfulRequests)
}, {
    label: "requests/s",
    value: requestsPerSecond.toFixed(2),
    color: redWhen(!throughputPassed)
}, {
    label: "avg",
    value: totalRequests === 0 ? "-" : formatMs(averageLatencyMs)
}, {
    label: "min",
    value: formatMs(metrics.latencyMinMs)
}, {
    label: "max",
    value: totalRequests === 0 ? "-" : formatMs(metrics.latencyMaxMs)
}, {
    label: "P95",
    value: formatMs(p95LatencyMs),
    color: redWhen(!p95Passed)
}, {
    label: "errors",
    value: String(metrics.errors),
    color: redWhen(metrics.errors > 0)
}, {
    label: "timeouts",
    value: String(metrics.timeouts),
    color: redWhen(metrics.timeouts > 0)
}, {
    label: "non-2xx",
    value: String(metrics.non2xx),
    color: redWhen(metrics.non2xx > 0)
} ]).trimEnd(), failedChecks === 0 ? `${PASS_MARK} Load test passed.` : `${FAIL_MARK} Load test failed: ${failedChecks} of ${checks.length} checks.` ].join("\n") + "\n");

process.exitCode = failedChecks === 0 ? 0 : 1;
