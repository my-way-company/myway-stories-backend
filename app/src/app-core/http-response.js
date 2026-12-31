import { DomainError } from "./errors.js";

import { httpStatusCodes } from "../config/enums.js";

const domainErrorStatusCodes = Object.freeze({
    conflict: 409,
    unavailable: 503,
    limit_exceeded: 500
});

export function normalizeHttpStatusCode(statusCode) {
    if (!Number.isInteger(statusCode) || !Object.hasOwn(httpStatusCodes, statusCode)) return 500;
    return statusCode;
}

export function statusCodeForError(error) {
    if (error instanceof DomainError) {
        return normalizeHttpStatusCode(Object.hasOwn(domainErrorStatusCodes, error.kind) ? domainErrorStatusCodes[error.kind] : 500);
    }
    return normalizeHttpStatusCode(error?.statusCode ?? error?.status);
}

export function retryAfterForError(error) {
    if (error instanceof DomainError) return error.kind === "unavailable" ? 1 : null;
    return Number.isInteger(error?.retryAfterSeconds) ? error.retryAfterSeconds : null;
}

export function responseError(statusCode, uuid, validationErrors = null) {
    const normalizedStatusCode = normalizeHttpStatusCode(statusCode);
    return {
        timestamp: new Date,
        message: httpStatusCodes[normalizedStatusCode],
        uuid: uuid ?? null,
        data: normalizedStatusCode === 422 ? validationErrors : null
    };
}
