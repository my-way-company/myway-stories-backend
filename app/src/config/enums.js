export const dbTableName = Object.freeze({
    TASK: "task"
});

export const httpStatusCodes = Object.freeze({
    400: "Invalid request",
    401: "Authentication required",
    403: "Access denied",
    404: "Resource not found",
    409: "Request conflicts with a limit or the current data",
    413: "Request is too large",
    415: "Request format is not supported",
    422: "Invalid input parameters",
    500: "Internal server error",
    502: "Bad gateway",
    503: "Service temporarily unavailable"
});

export const redact = Object.freeze({
    paths: [ "Request.headers.authorization", "Request.headers.cookie", 'Request.headers["x-api-key"]', 'Request.headers["x-forwarded-client-cert"]', 'Request.headers["x-auth-subject"]', 'Request.headers["x-auth-email"]' ],
    censor: "[REDACTED]"
});
