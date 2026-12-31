import assert from "node:assert/strict";

import process from "node:process";

import { test } from "node:test";

const VALID_SOURCE = Object.freeze({
    ALLOW_URL: "http://example.test",
    APP_NAME: "UNIT-TEST",
    APP_ENV: "production",
    NODE_ENV: "production",
    LOG_LEVEL: "silent",
    MAX_ERROR_CAUSE_DEPTH: "3",
    MAX_ACTIVE_REQUESTS: "10",
    MEMORY_LOG_INTERVAL_MS: "60000",
    MEMORY_RSS_WARN_LIMIT_MB: "400",
    PORT: "4000",
    RESPONSETIME_DURATION_MS: "1000",
    SHUTDOWN_TIMEOUT_MS: "5000",
    EXPRESS_JSON_LIMIT: "16kb",
    PG_HOST: "database",
    PG_PORT: "5432",
    PG_SCHEMA: "stories",
    PG_DATABASE: "myway",
    PG_USER: "myway_user_1",
    PG_PASSWORD: "unused",
    PG_CONNECTION_TIMEOUT_MS: "2000",
    PG_QUERY_TIMEOUT_MS: "5000",
    PG_STATEMENT_TIMEOUT_MS: "4000",
    PG_POOL_HEALTH_INTERVAL_MS: "60000",
    AUTH_TRUSTED_PROXY_IP: "127.0.0.1,::1"
});

Object.assign(process.env, VALID_SOURCE);

const {createConfig} = await (import("../../src/config/env.js"));

function configError(overrides) {
    try {
        createConfig({
            ...VALID_SOURCE,
            ...overrides
        });
    } catch (error) {
        return error.message;
    }
    assert.fail("Expected an invalid configuration.");
}

test("ispravan izvor daje zamrznutu konfiguraciju sa zadanim granicama", () => {
    const config = createConfig(VALID_SOURCE);
    assert.equal(Object.isFrozen(config), true);
    assert.equal(config.PORT, 4e3);
    assert.deepEqual(config.AUTH_TRUSTED_PROXY_IP, [ "127.0.0.1", "::1" ]);
    assert.equal(config.TASK_PUBLIC_MAX_ROWS, 1e3);
    assert.equal(config.TASK_LIST_MAX_ROWS, 1e3);
});

test("createConfig čita samo zadani izvor, a ne process.env", () => {
    const {PORT: _port, ...withoutPort} = VALID_SOURCE;
    assert.equal(process.env.PORT, "4000");
    assert.throws(() => createConfig(withoutPort), /PORT is not set/);
});

test("sve greške konfiguracije javljaju se odjednom", () => {
    const message = configError({
        PORT: "0",
        TASK_PUBLIC_MAX_ROWS: "20",
        TASK_LIST_MAX_ROWS: "10"
    });
    assert.match(message, /PORT must be a positive integer/);
    assert.match(message, /TASK_PUBLIC_MAX_ROWS must not be greater than TASK_LIST_MAX_ROWS/);
});

test("granice popisa i kvote smiju biti najviše 1000", () => {
    assert.equal(createConfig({
        ...VALID_SOURCE,
        TASK_LIST_MAX_ROWS: "1000"
    }).TASK_LIST_MAX_ROWS, 1e3);
    assert.match(configError({
        TASK_LIST_MAX_ROWS: "1001"
    }), /TASK_LIST_MAX_ROWS must be a positive integer up to 1000/);
    assert.match(configError({
        TASK_PUBLIC_MAX_ROWS: "1001"
    }), /TASK_PUBLIC_MAX_ROWS must be a positive integer up to 1000/);
});

test("API s autentificiranim rutama traži pouzdani proxy i eksplicitne origine", () => {
    const {AUTH_TRUSTED_PROXY_IP: _trustedProxyIps, ...withoutTrustedProxy} = VALID_SOURCE;
    assert.throws(() => createConfig(withoutTrustedProxy), /AUTH_TRUSTED_PROXY_IP is required for authenticated routes/);
    assert.match(configError({
        AUTH_TRUSTED_PROXY_IP: ""
    }), /AUTH_TRUSTED_PROXY_IP is required for authenticated routes/);
    assert.match(configError({
        AUTH_TRUSTED_PROXY_IP: "127.0.0.1/8"
    }), /exact IPv4\/IPv6 addresses/);
    for (const ALLOW_URL of [ "*", "http://example.test,*" ]) {
        assert.match(configError({
            ALLOW_URL
        }), /ALLOW_URL=\* is not allowed/, ALLOW_URL);
    }
    assert.match(configError({
        ALLOW_URL: "http://example.test/path"
    }), /ALLOW_URL contains an invalid origin/);
});

test("timeri iznad najvećeg Node kašnjenja i PG timeouti u pogrešnom odnosu se odbijaju", () => {
    assert.match(configError({
        SHUTDOWN_TIMEOUT_MS: "2147483648"
    }), /SHUTDOWN_TIMEOUT_MS must be a positive integer/);
    assert.match(configError({
        PG_STATEMENT_TIMEOUT_MS: "6000"
    }), /PG_STATEMENT_TIMEOUT_MS must be less than or equal to PG_QUERY_TIMEOUT_MS/);
});
