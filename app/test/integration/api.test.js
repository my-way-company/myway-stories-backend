import assert from "node:assert/strict";

import { spawn } from "node:child_process";

import { randomBytes } from "node:crypto";

import { once } from "node:events";

import process from "node:process";

import { after, before, test } from "node:test";

import { setTimeout as delay } from "node:timers/promises";

const apiBaseUrl = process.env.TEST_API_BASE_URL ?? "http://127.0.0.1:7777";

const serverPort = new URL(apiBaseUrl).port;

const testSuffix = `${process.pid}-${Date.now()}`;

const REQUEST_TIMEOUT_MS = 5e3;

const SHUTDOWN_WAIT_MS = 2 * Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 5e3);

const LOG_WAIT_MS = 5e3;

let application = null;

let applicationLog = "";

function startApplication() {
    const child = spawn(process.execPath, [ "./src/server.js" ], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            PORT: serverPort,
            APP_NAME: "INTEGRATION-API",
            LOG_LEVEL: "info"
        },
        stdio: [ "ignore", "pipe", "ignore" ]
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
        applicationLog += chunk;
    });
    return child;
}

async function waitForReady() {
    const deadline = Date.now() + 1e4;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`${apiBaseUrl}/ready`, {
                signal: AbortSignal.timeout(1e3)
            });
            if (response.status === 200) return;
        } catch {}
        await delay(100);
    }
    throw new Error("API did not become ready within 10 seconds.");
}

async function request(path, options = {}) {
    const response = await fetch(`${apiBaseUrl}${path}`, {
        ...options,
        headers: {
            "content-type": "application/json",
            ...options.headers
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const data = await response.json();
    return {
        response,
        data
    };
}

async function createTask(title) {
    const {response, data} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title
        })
    });
    assert.equal(response.status, 201);
    return data.id;
}

async function deleteTask(id) {
    try {
        await request(`/api/v1/tasks/${id}`, {
            method: "DELETE"
        });
    } catch {}
}

function createRequestId() {
    return randomBytes(16).toString("hex");
}

function logEntries() {
    return applicationLog.split("\n").slice(0, -1).flatMap(line => {
        try {
            return [ JSON.parse(line) ];
        } catch {
            return [];
        }
    });
}

async function waitForLogEntry(predicate) {
    const deadline = Date.now() + LOG_WAIT_MS;
    while (Date.now() < deadline) {
        const entry = logEntries().find(predicate);
        if (entry) return entry;
        await delay(50);
    }
    throw new Error(`Expected log entry did not appear within ${LOG_WAIT_MS} ms.`);
}

async function runScript(t, script, env = {}) {
    const child = spawn(process.execPath, [ "--input-type=module", "-e", script ], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            LOG_LEVEL: "silent",
            ...env
        },
        stdio: [ "ignore", "pipe", "pipe" ]
    });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
        stdout += chunk;
    });
    child.stderr.resume();
    const [code, signal] = await once(child, "close");
    return {
        code,
        signal,
        stdout
    };
}

before(async () => {
    application = startApplication();
    await waitForReady();
});

after(async () => {
    if (!application) return;
    if (application.exitCode !== null || application.signalCode !== null) {
        assert.deepEqual({
            exitCode: application.exitCode,
            signal: application.signalCode
        }, {
            exitCode: 0,
            signal: null
        }, "API exited before the graceful shutdown check.");
        return;
    }
    const exited = once(application, "exit");
    application.kill("SIGTERM");
    const result = await Promise.race([ exited, delay(SHUTDOWN_WAIT_MS, null, {
        ref: false
    }) ]);
    if (result === null) {
        application.kill("SIGKILL");
        await exited;
        assert.fail(`API did not shut down cleanly within ${SHUTDOWN_WAIT_MS} ms after SIGTERM.`);
    }
    const [exitCode, signal] = result;
    assert.deepEqual({
        exitCode,
        signal
    }, {
        exitCode: 0,
        signal: null
    });
});

test("početni log koristi naziv aplikacije iz konfiguracije", async () => {
    const entry = await waitForLogEntry(item => item.tag === "start" && item.msg?.startsWith("INTEGRATION-API => NodeJS="));
    assert.match(entry.msg, /^INTEGRATION-API => NodeJS=/);
});

test("HTTP i aplikacijski log čuvaju request ID", async () => {
    const requestId = createRequestId();
    const pageRequestId = createRequestId();
    const {response} = await request("/api/v1/tasks/neispravan-id", {
        headers: {
            "x-request-id": requestId,
            "x-page-request-id": pageRequestId
        }
    });
    assert.equal(response.status, 422);
    const [applicationEntry, httpEntry] = await Promise.all([ waitForLogEntry(entry => entry.requestId === requestId && entry.tag === "errorHandler"), waitForLogEntry(entry => entry.requestId === requestId && entry.tag === "http") ]);
    assert.equal(applicationEntry.requestId, requestId);
    assert.equal(applicationEntry.app, "INTEGRATION-API");
    assert.equal(applicationEntry.pageRequestId, pageRequestId);
    assert.equal(httpEntry.Request?.id, requestId);
    assert.equal(httpEntry.app, "INTEGRATION-API");
    assert.equal(httpEntry.pageRequestId, pageRequestId);
    const rejectedPageRequestId = `rejected-page-id-${testSuffix}`;
    const rejectedRequestId = createRequestId();
    await request("/api/v1/tasks/neispravan-id", {
        headers: {
            "x-request-id": rejectedRequestId,
            "x-page-request-id": rejectedPageRequestId
        }
    });
    await waitForLogEntry(entry => entry.requestId === rejectedRequestId && entry.tag === "http");
    assert.equal(applicationLog.includes(rejectedPageRequestId), false);
});

test("SQL log ne otkriva string parametar ni kod uspjeha ni kod greške", {
    timeout: 1e4
}, async t => {
    const marker = `sql-value-marker-${testSuffix}`;
    const script = `\n    import { executeQuery, closePool } from './src/app-core/db-pg.js';\n    try {\n      await executeQuery('SELECT $1::text AS value', [process.env.TEST_SQL_MARKER]);\n      await executeQuery('SELECT $1::integer AS value', [process.env.TEST_SQL_MARKER]).catch(() => {});\n    } finally { await closePool(); }\n  `;
    const child = spawn(process.execPath, [ "--input-type=module", "-e", script ], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            LOG_LEVEL: "debug",
            TEST_SQL_MARKER: marker
        },
        stdio: [ "ignore", "pipe", "pipe" ]
    });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
        output += chunk;
    });
    child.stderr.resume();
    assert.deepEqual(await once(child, "close"), [ 0, null ]);
    assert.equal(output.includes(marker), false);
    const entries = output.trim().split("\n").map(line => JSON.parse(line));
    for (const tag of [ "sql-query", "sql-error" ]) {
        const entry = entries.find(item => item.tag === tag);
        assert.ok(entry, `Missing ${tag} log.`);
        assert.deepEqual(entry.parameters, [ {
            type: "string",
            length: marker.length
        } ]);
    }
});

test("DAO odbija upit bez vlasničkog konteksta", {
    timeout: 1e4
}, async t => {
    const script = `\n    import { selectTasks, selectTask, deleteTask } from './src/components/task/task.dao-db.js';\n    import { closePool } from './src/app-core/db-pg.js';\n    const id = '00000000-0000-7000-8000-000000000000';\n    try {\n      const statuses = [];\n      for (const call of [\n        () => selectTasks({ ownerSubject: undefined, limit: 1 }),\n        () => selectTask({ id, ownerSubject: undefined }),\n        () => deleteTask({ id, ownerSubject: undefined })\n      ]) {\n        statuses.push(await call().then(() => null, (error) => error.statusCode));\n      }\n      console.log(JSON.stringify(statuses));\n    } finally {\n      await closePool();\n    }\n  `;
    const {code, stdout} = await runScript(t, script);
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), [ 500, 500, 500 ]);
});

test("privatni ruter bez potvrđenog subjecta odbija zahtjev", {
    timeout: 1e4
}, async t => {
    const script = `\n    import express from 'express';\n    import { once } from 'node:events';\n    import { createTaskRouter } from './src/components/task/task.api.js';\n    import { errorHandler } from './src/app-core/middlewares.js';\n    import { closePool } from './src/app-core/db-pg.js';\n    const app = express();\n    app.use((req, res, next) => { req.authSubject = null; next(); });\n    app.use('/private', createTaskRouter({ scope: 'private' }));\n    app.use(errorHandler);\n    const server = app.listen(0, '127.0.0.1');\n    await once(server, 'listening');\n    try {\n      const response = await fetch('http://127.0.0.1:' + server.address().port + '/private');\n      console.log(JSON.stringify(response.status));\n    } finally {\n      server.closeAllConnections();\n      server.close();\n      await closePool();\n    }\n  `;
    const {code, stdout} = await runScript(t, script);
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout), 401);
});

test("requestLimiter oslobađa mjesto tek kad handler završi", {
    timeout: 1e4
}, async t => {
    const script = `\n    import { requestLimiter } from './src/app-core/middlewares.js';\n    let release;\n    const slow = requestLimiter(() => new Promise((resolve) => { release = resolve; }));\n    const fast = requestLimiter(async () => 'done');\n    const first = slow({}, {});\n    const rejected = await fast({}, {}).then(() => null, (error) => [error.statusCode, error.retryAfterSeconds]);\n    release();\n    await first;\n    console.log(JSON.stringify({ rejected, accepted: await fast({}, {}) }));\n  `;
    const {code, stdout} = await runScript(t, script, {
        MAX_ACTIVE_REQUESTS: "1"
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(stdout), {
        rejected: [ 503, 1 ],
        accepted: "done"
    });
});

test("DB greške se razvrstavaju na prolaznu nedostupnost i SQL grešku", {
    timeout: 15e3
}, async t => {
    const script = `\n    import { executeQuery, closePool } from './src/app-core/db-pg.js';\n    import { retryAfterForError, statusCodeForError } from './src/app-core/http-response.js';\n    try {\n      const error = await executeQuery(process.env.TEST_QUERY).then(() => null, (failure) => failure);\n      console.log(JSON.stringify([statusCodeForError(error), retryAfterForError(error), error?.logged]));\n    } finally {\n      await closePool();\n    }\n  `;
    const unavailable = await runScript(t, script, {
        PG_PORT: "1",
        TEST_QUERY: "SELECT 1"
    });
    assert.deepEqual(JSON.parse(unavailable.stdout), [ 503, 1, true ]);
    const invalid = await runScript(t, script, {
        TEST_QUERY: "SELECT 1 / 0"
    });
    assert.deepEqual(JSON.parse(invalid.stdout), [ 500, null, true ]);
});

test("serializer razlikuje PostgreSQL grešku od Node greške s istim oblikom koda", {
    timeout: 1e4
}, async t => {
    const script = `\n    import { logger } from './src/app-core/logger.js';\n    logger.error({ err: Object.assign(new Error('pipe closed'), { code: 'EPIPE' }), tag: 'system' }, 'system');\n    logger.error({ err: Object.assign(new Error('relation missing'), { code: '42P01', severity: 'ERROR' }), tag: 'database' }, 'database');\n  `;
    const {code, stdout} = await runScript(t, script, {
        LOG_LEVEL: "error"
    });
    assert.equal(code, 0);
    const entries = stdout.trim().split("\n").map(line => JSON.parse(line));
    const system = entries.find(entry => entry.tag === "system");
    const database = entries.find(entry => entry.tag === "database");
    assert.match(system.err.stack, /pipe closed/);
    assert.equal(database.err.message, "relation missing");
    assert.equal(database.err.stack, undefined);
});

test("razvojni konzolni log prikazuje naziv aplikacije uz poruku", {
    timeout: 1e4
}, async t => {
    const script = "import { logger } from './src/app-core/logger.js'; logger.info('console check');";
    const child = spawn(process.execPath, [ "--input-type=module", "-e", script ], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            APP_NAME: "INTEGRATION-PRETTY",
            APP_ENV: "development",
            NODE_ENV: "development",
            LOG_LEVEL: "info"
        },
        stdio: [ "ignore", "pipe", "pipe" ]
    });
    t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
        output += chunk;
    });
    child.stderr.resume();
    const [exitCode, signal] = await once(child, "close");
    assert.deepEqual({
        exitCode,
        signal
    }, {
        exitCode: 0,
        signal: null
    });
    assert.match(output, /INTEGRATION-PRETTY > console check/);
    assert.doesNotMatch(output, /\(INTEGRATION-PRETTY\)/);
});

test("API vodi cijeli CRUD tok taska kroz PostgreSQL", async () => {
    let taskId = null;
    try {
        const title = `integration-task-${testSuffix}`;
        const {response: createResponse, data: createdTask} = await request("/api/v1/tasks", {
            method: "POST",
            body: JSON.stringify({
                title: ` ${title} `,
                description: " Task spremljen kroz HTTP API ",
                area: "Work",
                areaTone: "blue",
                nextStep: "Napisati integracijski test",
                completed: false
            })
        });
        assert.equal(createResponse.status, 201);
        assert.match(createdTask.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        taskId = createdTask.id;
        const {response: readResponse, data: storedTask} = await request(`/api/v1/tasks/${taskId}`);
        assert.equal(readResponse.status, 200);
        assert.deepEqual({
            id: storedTask.id,
            title: storedTask.title,
            description: storedTask.description,
            area: storedTask.area,
            areaTone: storedTask.areaTone,
            nextStep: storedTask.nextStep,
            completed: storedTask.completed
        }, {
            id: taskId,
            title,
            description: "Task spremljen kroz HTTP API",
            area: "Work",
            areaTone: "blue",
            nextStep: "Napisati integracijski test",
            completed: false
        });
        assert.equal(typeof storedTask.createdAt, "string");
        assert.equal(typeof storedTask.updatedAt, "string");
        const {response: listResponse, data: tasks} = await request("/api/v1/tasks");
        assert.equal(listResponse.status, 200);
        assert.equal(tasks.nextCursor, null);
        assert.equal(tasks.items.some(task => task.id === taskId), true);
        const updatedTitle = `${title}-updated`;
        const {response: updateResponse, data: updatedTask} = await request(`/api/v1/tasks/${taskId}`, {
            method: "PATCH",
            body: JSON.stringify({
                title: updatedTitle,
                description: "Ažuriran task kroz HTTP API",
                area: "Personal",
                areaTone: "green",
                nextStep: "Provjeriti rezultat",
                completed: true
            })
        });
        assert.equal(updateResponse.status, 200);
        assert.deepEqual(updatedTask, {
            id: taskId
        });
        const {response: updatedReadResponse, data: persistedTask} = await request(`/api/v1/tasks/${taskId}`);
        assert.equal(updatedReadResponse.status, 200);
        assert.deepEqual({
            id: persistedTask.id,
            title: persistedTask.title,
            description: persistedTask.description,
            area: persistedTask.area,
            areaTone: persistedTask.areaTone,
            nextStep: persistedTask.nextStep,
            completed: persistedTask.completed
        }, {
            id: taskId,
            title: updatedTitle,
            description: "Ažuriran task kroz HTTP API",
            area: "Personal",
            areaTone: "green",
            nextStep: "Provjeriti rezultat",
            completed: true
        });
        const {response: deleteResponse, data: deletedTask} = await request(`/api/v1/tasks/${taskId}`, {
            method: "DELETE"
        });
        assert.equal(deleteResponse.status, 200);
        assert.deepEqual(deletedTask, {
            id: taskId
        });
        taskId = null;
        for (const method of [ "GET", "PATCH", "DELETE" ]) {
            const {response: missingResponse, data: missingTask} = await request(`/api/v1/tasks/${deletedTask.id}`, {
                method,
                ...method === "PATCH" ? {
                    body: JSON.stringify({
                        title: "already-deleted"
                    })
                } : {}
            });
            assert.equal(missingResponse.status, 200);
            assert.match(missingResponse.headers.get("content-type"), /^application\/json\b/);
            assert.equal(missingTask, null);
        }
    } finally {
        if (taskId !== null) await deleteTask(taskId);
    }
});

test("PATCH mijenja samo poslana polja", async () => {
    const title = `patch-${testSuffix}`;
    const {data: created} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title,
            description: "Opis ostaje",
            area: "Work",
            areaTone: "blue",
            nextStep: "Korak ostaje"
        })
    });
    try {
        const {response} = await request(`/api/v1/tasks/${created.id}`, {
            method: "PATCH",
            body: JSON.stringify({
                completed: true
            })
        });
        assert.equal(response.status, 200);
        const {data: stored} = await request(`/api/v1/tasks/${created.id}`);
        assert.deepEqual({
            title: stored.title,
            description: stored.description,
            area: stored.area,
            areaTone: stored.areaTone,
            nextStep: stored.nextStep,
            completed: stored.completed
        }, {
            title,
            description: "Opis ostaje",
            area: "Work",
            areaTone: "blue",
            nextStep: "Korak ostaje",
            completed: true
        });
        const empty = await request(`/api/v1/tasks/${created.id}`, {
            method: "PATCH",
            body: JSON.stringify({
                unknown: 1
            })
        });
        assert.equal(empty.response.status, 422);
        assert.deepEqual(empty.data.data.map(({field, code}) => ({
            field,
            code
        })), [ {
            field: "body",
            code: "required"
        } ]);
        const invalid = await request(`/api/v1/tasks/${created.id}`, {
            method: "PATCH",
            body: JSON.stringify({
                title: ""
            })
        });
        assert.equal(invalid.response.status, 422);
        assert.deepEqual(invalid.data.data.map(({field, code}) => ({
            field,
            code
        })), [ {
            field: "title",
            code: "required"
        } ]);
    } finally {
        await deleteTask(created.id);
    }
});

test("nepostojeći endpoint vraća 404", async () => {
    const {response} = await request("/api/v1/nepostojeca-ruta");
    assert.equal(response.status, 404);
});

test("API odbija neispravan areaTone", async () => {
    const {response: invalidResponse, data: invalidData} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title: "Neispravan task",
            areaTone: "yellow"
        })
    });
    assert.equal(invalidResponse.status, 422);
    assert.deepEqual(invalidData.data.map(({field, code}) => ({
        field,
        code
    })), [ {
        field: "areaTone",
        code: "not_allowed"
    } ]);
    assert.equal(JSON.stringify(invalidData).includes("yellow"), false);
});

test("API vraća sve greške polja odjednom kao 422 s validationErrors", async () => {
    const {response, data} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title: "",
            areaTone: "secret-tone",
            completed: "maybe"
        })
    });
    assert.equal(response.status, 422);
    assert.deepEqual(data.data.map(({field, code}) => ({
        field,
        code
    })), [ {
        field: "title",
        code: "required"
    }, {
        field: "areaTone",
        code: "not_allowed"
    }, {
        field: "completed",
        code: "type"
    } ]);
    assert.ok(data.data.every(item => typeof item.message === "string"));
    assert.equal(JSON.stringify(data).includes("secret-tone"), false);
    assert.equal(JSON.stringify(data).includes("maybe"), false);
});

test("API odbija ID koji nije UUID i ne dira postojeći task", async () => {
    const taskId = await createTask(`id-task-${testSuffix}`);
    try {
        const invalidIds = [ `${taskId}abc`, `${taskId}0`, `0${taskId}`, taskId.replaceAll("-", ""), `{${taskId}}`, ` ${taskId}`, `${taskId} `, taskId.slice(0, -1), `${taskId.slice(0, -1)}g`, "1", "abc" ];
        for (const invalidId of invalidIds) {
            const {response, data} = await request(`/api/v1/tasks/${encodeURIComponent(invalidId)}`, {
                method: "DELETE"
            });
            assert.equal(response.status, 422, `DELETE /api/v1/tasks/${invalidId}`);
            assert.deepEqual(data.data.map(({field, code}) => [ field, code ]), [ [ "id", "invalid" ] ]);
        }
        const {response: readResponse, data: storedTask} = await request(`/api/v1/tasks/${taskId.toUpperCase()}`);
        assert.equal(readResponse.status, 200);
        assert.equal(storedTask.id, taskId);
    } finally {
        await deleteTask(taskId);
    }
});

test("API prihvaća polja na granici duljine, a predugačka polja i nul znak odbija sa 422", async () => {
    const {response: atLimitResponse, data: atLimitTask} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title: ` ${"a".repeat(120)} `,
            description: "a".repeat(500),
            area: "a".repeat(40),
            nextStep: "a".repeat(120)
        })
    });
    assert.equal(atLimitResponse.status, 201);
    await deleteTask(atLimitTask.id);
    const invalidPayloads = [ [ {
        title: "a".repeat(121)
    }, "title", "too_long" ], [ {
        title: "Task",
        description: "a".repeat(501)
    }, "description", "too_long" ], [ {
        title: "Task",
        area: "a".repeat(41)
    }, "area", "too_long" ], [ {
        title: "Task",
        nextStep: "a".repeat(121)
    }, "nextStep", "too_long" ], [ {
        title: `${"a".repeat(119)}😀`
    }, "title", "too_long" ], ...[ "title", "description", "area", "nextStep" ].map(field => [ {
        title: "Task",
        [field]: "a\0b"
    }, field, "invalid_character" ]) ];
    for (const [payload, field, code] of invalidPayloads) {
        const {response, data} = await request("/api/v1/tasks", {
            method: "POST",
            body: JSON.stringify(payload)
        });
        assert.equal(response.status, 422, Object.keys(payload).join(","));
        assert.deepEqual(data.data.map(item => [ item.field, item.code ]), [ [ field, code ] ]);
    }
});

test("API preko HTTP-a odbija neispravne tipove i prihvaća Unicode na granici duljine", async () => {
    for (const body of [ null, "title", 1 ]) {
        const {response} = await request("/api/v1/tasks", {
            method: "POST",
            body: JSON.stringify(body)
        });
        assert.equal(response.status, 400);
    }
    const {response: arrayResponse, data: arrayData} = await request("/api/v1/tasks", {
        method: "POST",
        body: "[]"
    });
    assert.equal(arrayResponse.status, 422);
    assert.deepEqual(arrayData.data.map(({field, code}) => [ field, code ]), [ [ "body", "type" ] ]);
    for (const body of [ {}, {
        title: "   "
    }, {
        title: 1
    }, {
        title: "Task",
        description: {}
    }, {
        title: "Task",
        completed: "yes"
    }, {
        ["__proto__"]: {
            title: "forged"
        }
    } ]) {
        const {response} = await request("/api/v1/tasks", {
            method: "POST",
            body: JSON.stringify(body)
        });
        assert.equal(response.status, 422);
    }
    const title = `${"a".repeat(118)}😀`;
    const {response, data} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title
        })
    });
    assert.equal(response.status, 201);
    try {
        assert.equal((await request(`/api/v1/tasks/${data.id}`)).data.title, title);
    } finally {
        await deleteTask(data.id);
    }
});

test("API odbija neispravan JSON bez zapisivanja tijela zahtjeva u log", async () => {
    const requestId = createRequestId();
    const marker = `payload-marker-${testSuffix}`;
    const body = `{"title":"${marker}","description":"${"x".repeat(100)}", neispravno}`;
    const {response, data} = await request("/api/v1/tasks", {
        method: "POST",
        body,
        headers: {
            origin: "http://example.test",
            "x-request-id": requestId
        }
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://example.test");
    assert.equal(data.uuid, requestId);
    await waitForLogEntry(entry => entry.requestId === requestId && entry.tag === "errorHandler");
    const httpErrorLog = await waitForLogEntry(entry => entry.requestId === requestId && entry.tag === "http");
    if (httpErrorLog.Error) {
        assert.notEqual(httpErrorLog.Error.type, "object", "pino-http must not log an already serialized plain error object.");
        assert.equal(httpErrorLog.Error.message, undefined, "A 4xx parser error must not include an input snippet in the log.");
    }
    if (httpErrorLog.Request) {
        assert.equal(httpErrorLog.Request.body, undefined, "HTTP serializer must not log the request body.");
        assert.equal(httpErrorLog.Request.headers, undefined, "HTTP serializer must not log the request headers.");
    }
    if (httpErrorLog.Response) assert.deepEqual(httpErrorLog.Response, {
        statusCode: 400
    });
    assert.equal(applicationLog.includes(marker), false, "Request body ended up in the log.");
});

test("HTTP log uklanja query string iz putanje", async () => {
    const requestId = createRequestId();
    const marker = `query-secret-${testSuffix}`;
    const {response} = await request(`/api/v1/tasks?token=${marker}`, {
        headers: {
            "x-request-id": requestId
        }
    });
    assert.equal(response.status, 200);
    const httpLog = await waitForLogEntry(entry => entry.requestId === requestId && entry.tag === "http");
    assert.equal(httpLog.Request?.url, "/api/v1/tasks");
    assert.equal(applicationLog.includes(marker), false, "Query string ended up in the log.");
});

test("API vraća 413 za preveliko tijelo i 415 za nepodržan charset", async () => {
    const {response: tooLargeResponse} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title: "x".repeat(2 * 1024 * 1024)
        })
    });
    assert.equal(tooLargeResponse.status, 413);
    const {response: unsupportedResponse} = await request("/api/v1/tasks", {
        method: "POST",
        body: JSON.stringify({
            title: "Task"
        }),
        headers: {
            "content-type": "application/json; charset=latin1"
        }
    });
    assert.equal(unsupportedResponse.status, 415);
});

test("API ne prihvaća application/x-www-form-urlencoded tijelo", async () => {
    const {response} = await request("/api/v1/tasks", {
        method: "POST",
        body: "title=Form+task",
        headers: {
            "content-type": "application/x-www-form-urlencoded"
        }
    });
    assert.equal(response.status, 415);
});

test("API zamjenjuje X-Request-ID neispravnog oblika lokalno generiranim ID-om", async () => {
    const {response, data} = await request("/api/v1/tasks/0", {
        headers: {
            "x-request-id": "neispravan id"
        }
    });
    assert.equal(response.status, 422);
    assert.match(data.uuid, /^[0-9a-f]{32}$/);
});
