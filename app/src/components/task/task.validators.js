import { AppError } from "../../app-core/errors.js";

const ALLOWED_AREA_TONES = [ "violet", "blue", "orange", "green", "rose" ];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_PAGE_SIZE = 100;

const FIELD_MAX_LENGTH = Object.freeze({
    title: 120,
    description: 500,
    area: 40,
    nextStep: 120
});

function assertPayloadObject(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw invalidInput("Request body must be a JSON object.", [ {
            field: "body",
            code: "type",
            message: "Request body must be a JSON object."
        } ]);
    }
    return body;
}

function getOwnField(body, fieldName) {
    return Object.hasOwn(body, fieldName) ? body[fieldName] : undefined;
}

function fieldError(fieldName, code, message) {
    return new AppError(message, {
        statusCode: 422,
        details: {
            field: fieldName,
            code
        }
    });
}

export function parseIdParam(value, fieldName = "id") {
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
        const message = `Parameter '${fieldName}' must be a UUID.`;
        throw invalidInput(message, [ {
            field: fieldName,
            code: "invalid",
            message
        } ]);
    }
    return value.toLowerCase();
}

function requireNonEmptyString(value, fieldName) {
    if (typeof value !== "string" || value.trim() === "") {
        const code = typeof value === "string" || value === undefined || value === null ? "required" : "type";
        throw fieldError(fieldName, code, `Parameter '${fieldName}' is required and must be a string.`);
    }
    return value.trim();
}

function toOptionalString(value, fieldName) {
    if (value === null || value === undefined || value === "") return "";
    if (typeof value !== "string") {
        throw fieldError(fieldName, "type", `Parameter '${fieldName}' must be a string.`);
    }
    return value.trim();
}

function assertStorableString(value, fieldName) {
    if (value.includes("\0")) {
        throw fieldError(fieldName, "invalid_character", `Parameter '${fieldName}' contains a disallowed character.`);
    }
    if (value.length > FIELD_MAX_LENGTH[fieldName]) {
        throw fieldError(fieldName, "too_long", `Parameter '${fieldName}' may have at most ${FIELD_MAX_LENGTH[fieldName]} characters.`);
    }
    return value;
}

function toBoolean(value, fieldName, defaultValue = false) {
    if (value === undefined) return defaultValue;
    if (typeof value === "boolean") return value;
    throw fieldError(fieldName, "type", `Parameter '${fieldName}' must be true or false.`);
}

function toAreaTone(value) {
    const areaTone = toOptionalString(value, "areaTone") || "violet";
    if (!ALLOWED_AREA_TONES.includes(areaTone)) {
        throw fieldError("areaTone", "not_allowed", `Parameter 'areaTone' must be one of: ${ALLOWED_AREA_TONES.join(", ")}.`);
    }
    return areaTone;
}

const TASK_FIELD_PARSERS = Object.freeze({
    title: value => assertStorableString(requireNonEmptyString(value, "title"), "title"),
    description: value => assertStorableString(toOptionalString(value, "description"), "description"),
    area: value => assertStorableString(toOptionalString(value, "area") || "General", "area"),
    areaTone: value => toAreaTone(value),
    nextStep: value => assertStorableString(toOptionalString(value, "nextStep"), "nextStep"),
    completed: value => toBoolean(value, "completed", false)
});

function parseFields(source, parsers, fieldNames, validationErrors) {
    const values = {};
    for (const fieldName of fieldNames) {
        try {
            values[fieldName] = parsers[fieldName](getOwnField(source, fieldName));
        } catch (error) {
            if (!(error instanceof AppError) || error.details?.field !== fieldName) throw error;
            validationErrors.push({
                field: fieldName,
                code: error.details.code,
                message: error.message
            });
        }
    }
    return values;
}

function invalidInput(message, validationErrors) {
    return new AppError(message, {
        statusCode: 422,
        validationErrors,
        details: validationErrors.map(({field, code}) => ({
            field,
            code
        }))
    });
}

export function parsePayloadTask(body = {}) {
    assertPayloadObject(body);
    const validationErrors = [];
    const task = parseFields(body, TASK_FIELD_PARSERS, Object.keys(TASK_FIELD_PARSERS), validationErrors);
    if (validationErrors.length > 0) {
        throw invalidInput("Task payload is invalid.", validationErrors);
    }
    return task;
}

export function parsePatchTask(body = {}) {
    assertPayloadObject(body);
    const fieldNames = Object.keys(TASK_FIELD_PARSERS).filter(fieldName => Object.hasOwn(body, fieldName));
    if (fieldNames.length === 0) {
        throw invalidInput("Task update is empty.", [ {
            field: "body",
            code: "required",
            message: "At least one task field is required."
        } ]);
    }
    const validationErrors = [];
    const changes = parseFields(body, TASK_FIELD_PARSERS, fieldNames, validationErrors);
    if (validationErrors.length > 0) throw invalidInput("Task update is invalid.", validationErrors);
    return changes;
}

function toPageLimit(value) {
    if (value === undefined) {
        throw fieldError("limit", "required", "Parameter 'limit' is required when 'cursor' is used.");
    }
    if (typeof value !== "string") throw fieldError("limit", "type", "Parameter 'limit' must be a single integer.");
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || String(parsed) !== value || parsed < 1 || parsed > MAX_PAGE_SIZE) {
        throw fieldError("limit", "out_of_range", `Parameter 'limit' must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
    }
    return parsed;
}

function toCursor(value) {
    if (value === undefined || value === "") return null;
    if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
        throw fieldError("cursor", "invalid", "Parameter 'cursor' must be nextCursor from the previous page.");
    }
    return value.toLowerCase();
}

const LIST_QUERY_PARSERS = Object.freeze({
    limit: toPageLimit,
    cursor: toCursor
});

export function parseListQuery(query = {}) {
    if (!Object.hasOwn(query, "limit") && !Object.hasOwn(query, "cursor")) return null;
    const validationErrors = [];
    const page = parseFields(query, LIST_QUERY_PARSERS, [ "limit", "cursor" ], validationErrors);
    if (validationErrors.length > 0) throw invalidInput("List query is invalid.", validationErrors);
    return page;
}
