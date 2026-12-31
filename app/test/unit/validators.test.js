import assert from "node:assert/strict";

import { test } from "node:test";

import { parseIdParam, parseListQuery, parsePatchTask, parsePayloadTask } from "../../src/components/task/task.validators.js";

const TASK_ID = "0198f6a2-3c4d-7e5f-8a9b-0c1d2e3f4a5b";

function inputError(fn) {
    try {
        fn();
    } catch (error) {
        return {
            statusCode: error.statusCode,
            fields: (error.validationErrors ?? []).map(({field, code}) => [ field, code ])
        };
    }
    assert.fail("Expected an input error.");
}

test("parsePayloadTask normalizira minimalni task i postavlja zadane vrijednosti", () => {
    assert.deepEqual(parsePayloadTask({
        title: "  Task  "
    }), {
        title: "Task",
        description: "",
        area: "General",
        areaTone: "violet",
        nextStep: "",
        completed: false
    });
});

test("parsePayloadTask vraća sve greške polja odjednom kao 422", () => {
    assert.deepEqual(inputError(() => parsePayloadTask({
        title: "",
        areaTone: "black",
        completed: "yes"
    })), {
        statusCode: 422,
        fields: [ [ "title", "required" ], [ "areaTone", "not_allowed" ], [ "completed", "type" ] ]
    });
});

test("completed prihvaća samo JSON boolean", () => {
    assert.equal(parsePayloadTask({
        title: "Task",
        completed: true
    }).completed, true);
    for (const completed of [ null, "", "true", "false", 1 ]) {
        assert.deepEqual(inputError(() => parsePayloadTask({
            title: "Task",
            completed
        })), {
            statusCode: 422,
            fields: [ [ "completed", "type" ] ]
        });
    }
});

test("granice duljine i nul znak daju too_long i invalid_character", () => {
    assert.equal(parsePayloadTask({
        title: "a".repeat(120)
    }).title.length, 120);
    assert.deepEqual(inputError(() => parsePayloadTask({
        title: "a".repeat(121),
        description: "a\0b"
    })), {
        statusCode: 422,
        fields: [ [ "title", "too_long" ], [ "description", "invalid_character" ] ]
    });
});

test("tijelo koje nije JSON objekt vraća 422 za polje body", () => {
    for (const body of [ null, [], "text" ]) {
        assert.deepEqual(inputError(() => parsePayloadTask(body)), {
            statusCode: 422,
            fields: [ [ "body", "type" ] ]
        });
    }
});

test("parsePatchTask provjerava i vraća samo poslana polja", () => {
    assert.deepEqual(parsePatchTask({
        completed: true,
        unknown: "x"
    }), {
        completed: true
    });
    assert.deepEqual(inputError(() => parsePatchTask({})), {
        statusCode: 422,
        fields: [ [ "body", "required" ] ]
    });
    assert.deepEqual(inputError(() => parsePatchTask({
        completed: null
    })), {
        statusCode: 422,
        fields: [ [ "completed", "type" ] ]
    });
});

test("parseIdParam prihvaća UUID i vraća ga malim slovima, a ostalo odbija s 422", () => {
    assert.equal(parseIdParam(TASK_ID.toUpperCase()), TASK_ID);
    for (const value of [ `${TASK_ID}0`, TASK_ID.replaceAll("-", ""), `{${TASK_ID}}`, ` ${TASK_ID}`, TASK_ID.slice(0, -1), TASK_ID.replace("a", "g"), undefined ]) {
        assert.deepEqual(inputError(() => parseIdParam(value)), {
            statusCode: 422,
            fields: [ [ "id", "invalid" ] ]
        }, String(value));
    }
});

test("parseListQuery: bez parametara null, a limit i cursor se provjeravaju", () => {
    assert.equal(parseListQuery({}), null);
    assert.deepEqual(parseListQuery({
        limit: "2"
    }), {
        limit: 2,
        cursor: null
    });
    assert.deepEqual(parseListQuery({
        limit: "2",
        cursor: TASK_ID.toUpperCase()
    }), {
        limit: 2,
        cursor: TASK_ID
    });
    assert.deepEqual(inputError(() => parseListQuery({
        cursor: TASK_ID
    })), {
        statusCode: 422,
        fields: [ [ "limit", "required" ] ]
    });
    for (const limit of [ "0", "101", "1.5", "abc", [ "1", "2" ] ]) {
        assert.equal(inputError(() => parseListQuery({
            limit
        })).statusCode, 422, String(limit));
    }
});
