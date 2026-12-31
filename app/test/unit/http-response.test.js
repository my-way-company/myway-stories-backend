import assert from "node:assert/strict";

import { test } from "node:test";

import { AppError, DomainError } from "../../src/app-core/errors.js";

import { responseError, retryAfterForError, statusCodeForError } from "../../src/app-core/http-response.js";

test("statusCodeForError mapira vrstu DomainError i podržane statuse, ostalo je 500", () => {
    assert.equal(statusCodeForError(new DomainError("x", {
        kind: "conflict"
    })), 409);
    assert.equal(statusCodeForError(new DomainError("x", {
        kind: "unavailable"
    })), 503);
    assert.equal(statusCodeForError(new DomainError("x", {
        kind: "limit_exceeded"
    })), 500);
    assert.equal(statusCodeForError(new DomainError("x", {
        kind: "unknown"
    })), 500);
    assert.equal(statusCodeForError(new AppError("x", {
        statusCode: 422
    })), 422);
    assert.equal(statusCodeForError(Object.assign(new Error("x"), {
        status: 413
    })), 413);
    assert.equal(statusCodeForError(new AppError("x", {
        statusCode: 418
    })), 500);
    assert.equal(statusCodeForError(new Error("x")), 500);
});

test("retryAfterForError: nedostupna usluga 1 s, AppError svoju vrijednost, ostalo bez Retry-After", () => {
    assert.equal(retryAfterForError(new DomainError("x", {
        kind: "unavailable"
    })), 1);
    assert.equal(retryAfterForError(new DomainError("x", {
        kind: "conflict"
    })), null);
    assert.equal(retryAfterForError(new AppError("x", {
        statusCode: 503,
        retryAfterSeconds: 1
    })), 1);
    assert.equal(retryAfterForError(new AppError("x")), null);
    assert.equal(retryAfterForError(new Error("x")), null);
});

test("responseError vraća neutralnu poruku, a validationErrors samo uz 422", () => {
    const validationErrors = [ {
        field: "title",
        code: "required",
        message: "x"
    } ];
    const invalid = responseError(422, "request-id", validationErrors);
    assert.equal(invalid.message, "Invalid input parameters");
    assert.equal(invalid.uuid, "request-id");
    assert.deepEqual(invalid.data, validationErrors);
    assert.equal(responseError(500, null, validationErrors).data, null);
    assert.equal(responseError(418, null).message, "Internal server error");
});
