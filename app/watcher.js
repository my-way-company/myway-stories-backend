import { spawn } from "node:child_process";

import { watch } from "node:fs";

import path from "node:path";

import process from "node:process";

import { createInterface } from "node:readline";

const WATCH_DIR = "src";

const WATCH_EXTENSIONS = Object.freeze([ ".js", ".json" ]);

const DEBOUNCE_MS = 300;

const DEFAULT_KILL_TIMEOUT_MS = 15e3;

const RESTART_COMMAND = "rs";

const EXIT_USAGE = 64;

function log(message) {
    console.log(`[dev-watch] ${message}`);
}

export function shouldRestart(relativePath) {
    const fileName = path.basename(relativePath);
    return !fileName.endsWith(".test.js") && WATCH_EXTENSIONS.includes(path.extname(fileName));
}

export function createDebounce(fn, delayMs) {
    let timer = null;
    let lastArgs = [];
    const debounced = (...args) => {
        lastArgs = args;
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            fn(...lastArgs);
        }, delayMs);
    };
    debounced.cancel = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
    };
    return debounced;
}

export function parseOptionalPositiveInteger(value, name, fallback) {
    if (value === undefined || value === "") return fallback;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`${name} must be a positive integer (ms), not "${value}".`);
    }
    return parsed;
}

function startWatcher(rootDir, onChange, onError) {
    const watcher = watch(rootDir, {
        recursive: true
    }, (_eventType, filename) => {
        if (filename === null) onChange(WATCH_DIR); else if (shouldRestart(filename)) onChange(filename);
    });
    watcher.on("error", error => {
        log(`watching ${rootDir} reported an error: ${error.message}`);
        onError(error);
    });
    return watcher;
}

function stopChild(child, timeoutMs) {
    return new Promise(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) {
            resolve({
                code: child.exitCode,
                signal: child.signalCode
            });
            return;
        }
        const timer = setTimeout(() => {
            log(`application did not shut down within ${timeoutMs} ms - sending SIGKILL`);
            child.kill("SIGKILL");
        }, timeoutMs);
        child.once("exit", (code, signal) => {
            clearTimeout(timer);
            resolve({
                code,
                signal
            });
        });
        child.kill("SIGTERM");
    });
}

function main(argv, env = process.env) {
    const separatorIndex = argv.indexOf("--");
    const nodeArgs = separatorIndex === -1 ? argv : argv.slice(separatorIndex + 1);
    let killTimeoutMs;
    try {
        if (nodeArgs.length === 0) throw new Error("Usage: node ./watcher.js -- [node arguments] <entry file>");
        killTimeoutMs = parseOptionalPositiveInteger(env.DEV_WATCH_KILL_TIMEOUT_MS, "DEV_WATCH_KILL_TIMEOUT_MS", DEFAULT_KILL_TIMEOUT_MS);
    } catch (error) {
        console.error(`[dev-watch] ${error.message}`);
        process.exit(EXIT_USAGE);
    }
    const rootDir = path.resolve(WATCH_DIR);
    let child = null;
    let restarting = false;
    let shuttingDown = false;
    function start() {
        log(`starting: node ${nodeArgs.join(" ")}`);
        const current = spawn(process.execPath, nodeArgs, {
            stdio: [ "ignore", "inherit", "inherit" ]
        });
        child = current;
        current.on("error", error => log(`start failed: ${error.message}`));
        current.on("exit", (code, signal) => {
            if (child === current) child = null;
            if (shuttingDown || restarting) return;
            log(code === 0 ? "application exited - waiting for a change" : `application crashed (exit ${code ?? signal}) - waiting for a change or rs`);
        });
    }
    async function restart(reason) {
        if (shuttingDown || restarting) return;
        restarting = true;
        try {
            log(`restart (${reason})`);
            if (child) await stopChild(child, killTimeoutMs);
            if (!shuttingDown) start();
        } finally {
            restarting = false;
        }
    }
    const requestRestart = reason => {
        restart(reason).catch(error => log(`restart failed: ${error.message}`));
    };
    const scheduleRestart = createDebounce(requestRestart, DEBOUNCE_MS);
    const requestShutdown = (reason, exitCode = null) => {
        shutdown(reason, exitCode).catch(error => {
            console.error(`[dev-watch] shutdown failed: ${error.message}`);
            process.exit(1);
        });
    };
    const watcher = startWatcher(rootDir, scheduleRestart, () => requestShutdown("watch error", 1));
    const input = createInterface({
        input: process.stdin,
        terminal: false
    });
    input.on("line", line => {
        if (line.trim() === RESTART_COMMAND) requestRestart(RESTART_COMMAND);
    });
    async function shutdown(reason, exitCode = null) {
        if (shuttingDown) return;
        shuttingDown = true;
        scheduleRestart.cancel();
        watcher.close();
        input.close();
        const result = child ? await stopChild(child, killTimeoutMs) : {
            code: 0,
            signal: null
        };
        log(`shutting down (${reason})`);
        process.exit(exitCode ?? (Number.isInteger(result.code) ? result.code : 1));
    }
    for (const signal of [ "SIGINT", "SIGTERM" ]) {
        process.on(signal, () => requestShutdown(signal));
    }
    log(`watching ${WATCH_DIR}/ (fs.watch); manual restart: ${RESTART_COMMAND} + Enter`);
    start();
}

if (import.meta.main) main(process.argv.slice(2));
