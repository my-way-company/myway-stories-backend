import assert from "node:assert/strict";

import { spawn } from "node:child_process";

import { once } from "node:events";

import process from "node:process";

import { after, before, test } from "node:test";

import { setTimeout as delay } from "node:timers/promises";

import { gzipSync } from "node:zlib";

const baseUrl = process.env.TEST_API_BASE_URL ?? "http://127.0.0.1:7777";

const basePort = Number(new URL(baseUrl).port);

const servers = [];

const createdTasks = [];

let privateServer;

let publicServer;

async function startServer(offset, overrides = {}) {
    const port = basePort + offset;
    const child = spawn(process.execPath, [ "./src/server.js" ], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            PORT: String(port),
            LOG_LEVEL: "silent",
            AUTH_TRUSTED_PROXY_IP: "127.0.0.1,::1",
            ALLOW_URL: "http://example.test",
            ...overrides
        },
        stdio: [ "ignore", "ignore", "pipe" ]
    });
    let diagnostics = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => {
        diagnostics = (diagnostics + chunk).slice(-4096);
    });
    const server = {
        child,
        url: `http://127.0.0.1:${port}`
    };
    servers.push(server);
    const deadline = Date.now() + 1e4;
    while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
            throw new Error(`Security test: API startup failed. ${diagnostics}`);
        }
        try {
            const response = await fetch(`${server.url}/ready`, {
                signal: AbortSignal.timeout(1e3)
            });
            await response.arrayBuffer();
            if (response.ok) return server;
        } catch {}
        await delay(50);
    }
    throw new Error("Security test: API was not ready within the timeout.");
}

async function request(server, path, {subject, headers = {}, body, ...options} = {}) {
    const response = await fetch(`${server.url}${path}`, {
        ...options,
        headers: {
            ...body !== undefined ? {
                "content-type": "application/json"
            } : {},
            ...subject !== undefined ? {
                "x-auth-subject": subject
            } : {},
            ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5e3)
    });
    const text = await response.text();
    return {
        response,
        data: text ? JSON.parse(text) : null
    };
}

async function createTask(server, subject, title, extra = {}) {
    const path = subject === undefined ? "/api/v1/tasks" : "/api/v1/story-04/tasks";
    const {response, data} = await request(server, path, {
        method: "POST",
        subject,
        body: {
            title,
            ...extra
        }
    });
    assert.equal(response.status, 201);
    createdTasks.push({
        server,
        subject,
        path,
        id: data.id
    });
    return data.id;
}

async function expectStartupFailure(overrides, expectedMessage) {
    const environment = {
        ...process.env,
        PORT: String(basePort + 3),
        LOG_LEVEL: "error",
        ...overrides
    };
    for (const key of Object.keys(environment)) {
        if (environment[key] === undefined) delete environment[key];
    }
    const child = spawn(process.execPath, [ "./src/server.js" ], {
        cwd: process.cwd(),
        env: environment,
        stdio: [ "ignore", "pipe", "pipe" ]
    });
    let output = "";
    for (const stream of [ child.stdout, child.stderr ]) {
        stream.setEncoding("utf8");
        stream.on("data", chunk => {
            output = (output + chunk).slice(-8192);
        });
    }
    const closed = once(child, "close");
    try {
        const result = await Promise.race([ closed, delay(5e3, null, {
            ref: false
        }) ]);
        assert.notEqual(result, null, "Invalid configuration must not leave the API running.");
        assert.equal(result[0], 1);
        assert.match(output, expectedMessage);
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await closed;
        }
    }
}

before(async () => {
    privateServer = await startServer(0);
    publicServer = await startServer(1);
});

test("stvarni API proces odbija neispravnu sigurnosnu konfiguraciju", async () => {
    for (const overrides of [ {
        APP_NAME: undefined
    }, {
        APP_NAME: "invalid\nname"
    }, {
        AUTH_TRUSTED_PROXY_IP: ""
    }, {
        AUTH_TRUSTED_PROXY_IP: "*"
    }, {
        AUTH_TRUSTED_PROXY_IP: "127.0.0.1/8"
    }, {
        ALLOW_URL: "*"
    }, {
        PG_SCHEMA: "stories; SELECT 1"
    }, {
        NODE_ENV: "development"
    }, {
        EXPRESS_JSON_LIMIT: "1gb"
    }, {
        EXPRESS_JSON_LIMIT: "0b"
    }, {
        MAX_ERROR_CAUSE_DEPTH: "100"
    }, {
        MAX_ACTIVE_REQUESTS: undefined
    }, {
        MAX_ACTIVE_REQUESTS: "0"
    }, {
        MAX_ACTIVE_REQUESTS: "-1"
    }, {
        MAX_ACTIVE_REQUESTS: "1.5"
    }, {
        TASK_PUBLIC_MAX_ROWS: "0"
    }, {
        TASK_LIST_MAX_ROWS: "0"
    }, {
        TASK_PUBLIC_MAX_ROWS: "1000",
        TASK_LIST_MAX_ROWS: "999"
    }, {
        TASK_LIST_MAX_ROWS: "1001"
    }, {
        SHUTDOWN_TIMEOUT_MS: "2147483648"
    }, {
        MEMORY_LOG_INTERVAL_MS: "2147483648"
    }, {
        PG_QUERY_TIMEOUT_MS: "2147483648"
    } ]) {
        await expectStartupFailure(overrides, /Invalid environment configuration/);
    }
});

test("stvarni API proces odbija PostgreSQL superusera kao runtime rolu", async () => {
    await expectStartupFailure({
        PG_USER: "postgres",
        PG_PASSWORD: "unused"
    }, /Application user must have DML privileges only/);
});

test("stvarni API proces na zauzetom portu izlazi s kodom 1", async () => {
    await expectStartupFailure({
        PORT: String(basePort)
    }, /HTTP server failed to start/);
});

after(async () => {
    const failures = [];
    try {
        for (const {server, subject, path, id} of createdTasks) {
            try {
                await request(server, `${path}/${id}`, {
                    method: "DELETE",
                    subject
                });
            } catch (error) {
                failures.push(error);
            }
        }
    } finally {
        const results = await Promise.allSettled(servers.map(async ({child}) => {
            if (child.exitCode !== null || child.signalCode !== null) {
                assert.equal(child.exitCode, 0, "API exited unexpectedly before cleanup.");
                return;
            }
            const exited = once(child, "exit");
            child.kill("SIGTERM");
            const result = await Promise.race([ exited, delay(1e4, null, {
                ref: false
            }) ]);
            if (result === null) {
                child.kill("SIGKILL");
                await exited;
                assert.fail("Security test API did not shut down cleanly.");
            }
            assert.deepEqual(result, [ 0, null ]);
        }));
        failures.push(...results.filter(result => result.status === "rejected").map(result => result.reason));
    }
    if (failures.length > 0) throw new AggregateError(failures, "Security tests were not cleaned up properly.");
});

test("privatni API traži identitet, a health i CORS preflight ostaju dostupni", async () => {
    assert.equal((await request(privateServer, "/api/v1/story-04/tasks")).response.status, 401);
    assert.equal((await request(publicServer, "/api/v1/story-04/tasks")).response.status, 401);
    assert.equal((await request(privateServer, "/api/v1/story-04/tasks", {
        headers: {
            cookie: "session=unverified"
        }
    })).response.status, 401);
    assert.equal((await request(privateServer, "/api/v1/tasks")).response.status, 200);
    for (const subject of [ "", "user-a,user-b", "bad subject" ]) {
        assert.equal((await request(privateServer, "/api/v1/story-04/tasks", {
            subject
        })).response.status, 401);
    }
    const health = await request(privateServer, "/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.response.headers.get("x-powered-by"), null);
    assert.equal(health.response.headers.get("etag"), null);
    assert.equal(health.response.headers.get("cache-control"), "no-store");
    assert.equal(health.response.headers.get("x-content-type-options"), "nosniff");
    const preflight = await request(privateServer, "/api/v1/story-04/tasks", {
        method: "OPTIONS",
        headers: {
            origin: "http://example.test",
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type,x-request-id"
        }
    });
    assert.equal(preflight.response.status, 204);
    assert.equal(preflight.response.headers.get("access-control-allow-origin"), "http://example.test");
    const csrfPreflight = await request(privateServer, "/api/v1/story-04/tasks", {
        method: "OPTIONS",
        headers: {
            origin: "http://example.test",
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type,x-csrf-token"
        }
    });
    assert.equal(csrfPreflight.response.status, 403);
});

test("drugi korisnik ne može čitati, mijenjati ni brisati tuđi task", async () => {
    const id = await createTask(privateServer, "user-a", "private-a", {
        ownerSubject: "user-b",
        owner_subject: "user-b"
    });
    const own = await request(privateServer, `/api/v1/story-04/tasks/${id}`, {
        subject: "user-a"
    });
    assert.equal(own.response.status, 200);
    assert.equal(Object.hasOwn(own.data, "owner_subject"), false);
    for (const method of [ "GET", "PATCH", "DELETE" ]) {
        const denied = await request(privateServer, `/api/v1/story-04/tasks/${id}`, {
            method,
            subject: "user-b",
            ...method === "PATCH" ? {
                body: {
                    title: "forged"
                }
            } : {}
        });
        assert.equal(denied.response.status, 200);
        assert.equal(denied.data, null);
    }
    assert.equal((await request(privateServer, "/api/v1/story-04/tasks", {
        subject: "user-b"
    })).data.items.some(task => task.id === id), false);
    assert.equal((await request(privateServer, `/api/v1/story-04/tasks/${id}`, {
        subject: "user-a"
    })).data.title, "private-a");
    const updated = await request(privateServer, `/api/v1/story-04/tasks/${id}`, {
        method: "PATCH",
        subject: "user-a",
        body: {
            title: "private-a-updated"
        }
    });
    assert.equal(updated.response.status, 200);
});

test("javni i privatni API dijele bazu uz potpuno odvojene skupove taskova", async () => {
    const privateId = await createTask(privateServer, "user-a", "private-boundary");
    const publicId = await createTask(publicServer, undefined, "public-boundary");
    for (const method of [ "GET", "PATCH", "DELETE" ]) {
        const privateThroughPublic = await request(publicServer, `/api/v1/tasks/${privateId}`, {
            method,
            ...method === "PATCH" ? {
                body: {
                    title: "forged"
                }
            } : {}
        });
        assert.equal(privateThroughPublic.response.status, 200);
        assert.equal(privateThroughPublic.data, null);
        const publicThroughPrivate = await request(privateServer, `/api/v1/story-04/tasks/${publicId}`, {
            method,
            subject: "user-a",
            ...method === "PATCH" ? {
                body: {
                    title: "forged"
                }
            } : {}
        });
        assert.equal(publicThroughPrivate.response.status, 200);
        assert.equal(publicThroughPrivate.data, null);
    }
    assert.equal((await request(publicServer, "/api/v1/tasks")).data.items.some(task => task.id === privateId), false);
    assert.equal((await request(privateServer, "/api/v1/story-04/tasks", {
        subject: "user-a"
    })).data.items.some(task => task.id === publicId), false);
    const spoofedPublic = await request(publicServer, `/api/v1/tasks/${privateId}`, {
        subject: "user-a"
    });
    assert.equal(spoofedPublic.response.status, 200);
    assert.equal(spoofedPublic.data, null);
    assert.equal((await request(publicServer, `/api/v1/tasks/${publicId}`)).data.title, "public-boundary");
    assert.equal((await request(privateServer, `/api/v1/story-04/tasks/${privateId}`, {
        subject: "user-a"
    })).data.title, "private-boundary");
});

test("nepouzdani TCP peer ne može poslati identitet privatnom API-ju", async () => {
    const untrusted = await startServer(2, {
        AUTH_TRUSTED_PROXY_IP: "192.0.2.10"
    });
    const denied = await request(untrusted, "/api/v1/story-04/tasks", {
        subject: "user-a",
        headers: {
            "x-forwarded-for": "192.0.2.10"
        }
    });
    assert.equal(denied.response.status, 403);
});

test("paralelni javni upisi ne prekoračuju kvotu i brisanje ponovno oslobađa mjesto", async () => {
    const publicList = await request(publicServer, "/api/v1/tasks");
    assert.equal(publicList.response.status, 200, "Public task list of the test database exceeds TASK_LIST_MAX_ROWS.");
    const baseline = publicList.data.items.length;
    assert.ok(baseline < 1e3, `Test database already has ${baseline} public tasks; the quota test needs fewer than 1000.`);
    const limit = String(baseline + 1);
    const limited = await startServer(4, {
        TASK_PUBLIC_MAX_ROWS: limit,
        TASK_LIST_MAX_ROWS: limit
    });
    const writes = await Promise.all(Array.from({
        length: 5
    }, (_, index) => request(limited, "/api/v1/tasks", {
        method: "POST",
        body: {
            title: `quota-probe-${index}`
        }
    })));
    for (const {response, data} of writes) {
        if (response.status === 201) createdTasks.push({
            server: limited,
            path: "/api/v1/tasks",
            id: data.id
        });
    }
    assert.equal(writes.filter(({response}) => response.status === 201).length, 1);
    assert.equal(writes.filter(({response}) => response.status === 409).length, 4);
    const id = writes.find(({response}) => response.status === 201).data.id;
    assert.equal((await request(limited, `/api/v1/tasks/${id}`, {
        method: "DELETE"
    })).response.status, 200);
    await createTask(limited, undefined, "quota-reused");
});

test("privatna kvota vrijedi po korisniku, pa popis ne prelazi u 503", async () => {
    const limited = await startServer(6, {
        TASK_PUBLIC_MAX_ROWS: "1",
        TASK_LIST_MAX_ROWS: "2"
    });
    const writes = await Promise.all(Array.from({
        length: 5
    }, (_, index) => request(limited, "/api/v1/story-04/tasks", {
        method: "POST",
        subject: "quota-user-a",
        body: {
            title: `private-quota-${index}`
        }
    })));
    for (const {response, data} of writes) {
        if (response.status === 201) createdTasks.push({
            server: limited,
            subject: "quota-user-a",
            path: "/api/v1/story-04/tasks",
            id: data.id
        });
    }
    assert.equal(writes.filter(({response}) => response.status === 201).length, 2);
    assert.equal(writes.filter(({response}) => response.status === 409).length, 3);
    assert.equal((await request(limited, "/api/v1/story-04/tasks", {
        subject: "quota-user-a"
    })).data.items.length, 2);
    await createTask(limited, "quota-user-b", "private-quota-other-user");
});

test("preveliki privatni popis vraća 500 bez Retry-After umjesto nepotpunog rezultata", async () => {
    await createTask(privateServer, "list-limit-user", "list-limit-a");
    await createTask(privateServer, "list-limit-user", "list-limit-b");
    const limited = await startServer(5, {
        TASK_PUBLIC_MAX_ROWS: "1",
        TASK_LIST_MAX_ROWS: "1"
    });
    const {response} = await request(limited, "/api/v1/story-04/tasks", {
        subject: "list-limit-user"
    });
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("retry-after"), null);
});

test("privatni popis podržava paginaciju kursorom", async () => {
    const subject = "page-user";
    for (const title of [ "page-a", "page-b", "page-c" ]) await createTask(privateServer, subject, title);
    const full = await request(privateServer, "/api/v1/story-04/tasks", {
        subject
    });
    assert.ok(Array.isArray(full.data.items));
    assert.equal(full.data.items.length, 3);
    assert.equal(full.data.nextCursor, null);
    const first = await request(privateServer, "/api/v1/story-04/tasks?limit=2", {
        subject
    });
    assert.equal(first.response.status, 200);
    assert.equal(first.data.items.length, 2);
    assert.equal(typeof first.data.nextCursor, "string");
    const second = await request(privateServer, `/api/v1/story-04/tasks?limit=2&cursor=${first.data.nextCursor}`, {
        subject
    });
    assert.equal(second.data.nextCursor, null);
    assert.deepEqual([ ...first.data.items, ...second.data.items ].map(task => task.id), full.data.items.map(task => task.id));
    for (const query of [ "limit=0", "limit=101", "limit=abc", "limit=2&cursor=abc", `cursor=${first.data.nextCursor}` ]) {
        const invalid = await request(privateServer, `/api/v1/story-04/tasks?${query}`, {
            subject
        });
        assert.equal(invalid.response.status, 422, query);
    }
});

test("API odbija nepoznati origin, auth header u preflightu i komprimirani body", async () => {
    const deniedOrigin = await request(privateServer, "/api/v1/story-04/tasks", {
        method: "POST",
        subject: "user-a",
        headers: {
            origin: "http://evil.test"
        },
        body: {
            title: "forged-origin"
        }
    });
    assert.equal(deniedOrigin.response.status, 403);
    const deniedHeader = await request(privateServer, "/api/v1/story-04/tasks", {
        method: "OPTIONS",
        headers: {
            origin: "http://example.test",
            "access-control-request-method": "GET",
            "access-control-request-headers": "x-auth-subject"
        }
    });
    assert.equal(deniedHeader.response.status, 403);
    const compressed = await fetch(`${privateServer.url}/api/v1/story-04/tasks`, {
        method: "POST",
        headers: {
            "x-auth-subject": "user-a",
            "content-type": "application/json",
            "content-encoding": "gzip"
        },
        body: gzipSync(JSON.stringify({
            title: "compressed"
        })),
        signal: AbortSignal.timeout(5e3)
    });
    assert.equal(compressed.status, 415);
    await compressed.arrayBuffer();
});
