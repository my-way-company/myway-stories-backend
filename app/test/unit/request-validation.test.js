import assert from "node:assert/strict";

import { test } from "node:test";

import { normalizeAuthSubject, normalizeIpAddress } from "../../src/app-core/request-validation.js";

test("normalizeAuthSubject prihvaća siguran oblik, a ostalo vraća kao null", () => {
    assert.equal(normalizeAuthSubject(" f3a1c2d4-7b9e-4c1a-9f2e-1d2c3b4a5e6f "), "f3a1c2d4-7b9e-4c1a-9f2e-1d2c3b4a5e6f");
    assert.equal(normalizeAuthSubject("user@example.test"), "user@example.test");
    for (const value of [ "", "bad subject", "user-a,user-b", "x".repeat(256), undefined, 42 ]) {
        assert.equal(normalizeAuthSubject(value), null, String(value));
    }
});

test("normalizeIpAddress prihvaća točne adrese i IPv4-mapped IPv6 pretvara u IPv4", () => {
    assert.equal(normalizeIpAddress("127.0.0.1"), "127.0.0.1");
    assert.equal(normalizeIpAddress("::1"), "::1");
    assert.equal(normalizeIpAddress("::ffff:127.0.0.1"), "127.0.0.1");
    assert.equal(normalizeIpAddress("::FFFF:7F00:1"), "127.0.0.1");
    for (const value of [ "fe80::1%eth0", "10.0.0.0/8", "*", "localhost", undefined ]) {
        assert.equal(normalizeIpAddress(value), null, String(value));
    }
});
