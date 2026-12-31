export class AppError extends Error {
    constructor(message, options = {}) {
        const {statusCode = 500, isFatal = false, cause, details = null, retryAfterSeconds = null, logged = false, validationErrors = null} = options;
        super(message, cause === undefined ? undefined : {
            cause
        });
        this.name = "AppError";
        this.statusCode = statusCode;
        this.isFatal = isFatal;
        this.details = details;
        this.retryAfterSeconds = retryAfterSeconds;
        this.logged = logged;
        this.validationErrors = validationErrors;
        this.code = cause && typeof cause === "object" && Object.hasOwn(cause, "code") ? cause.code : null;
        Error.captureStackTrace(this, this.constructor);
    }
}

export class DomainError extends Error {
    constructor(message, options = {}) {
        const {kind, cause, logged = false} = options;
        super(message, cause === undefined ? undefined : {
            cause
        });
        this.name = "DomainError";
        this.kind = kind;
        this.logged = logged;
    }
}
