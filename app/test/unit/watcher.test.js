import assert from "node:assert/strict";

import { test } from "node:test";

import { createDebounce, parseOptionalPositiveInteger, shouldRestart } from "../../watcher.js";

test("restart izazivaju samo .js i .json datoteke koje nisu testovi", () => {
    assert.equal(shouldRestart("server.js"), true);
    assert.equal(shouldRestart("config/routes.json"), true);
    for (const file of [ "api.test.js", "types.ts", "README.md" ]) {
        assert.equal(shouldRestart(file), false, file);
    }
});

test("parseOptionalPositiveInteger vraća zadanu vrijednost ili pozitivan cijeli broj", () => {
    assert.equal(parseOptionalPositiveInteger(undefined, "NAME", 15e3), 15e3);
    assert.equal(parseOptionalPositiveInteger("", "NAME", 15e3), 15e3);
    assert.equal(parseOptionalPositiveInteger("250", "NAME", 15e3), 250);
    for (const value of [ "0", "-1", "1.5", "abc" ]) {
        assert.throws(() => parseOptionalPositiveInteger(value, "NAME", 15e3), /NAME must be a positive integer/, value);
    }
});

test("createDebounce poziva funkciju jednom, sa zadnjim argumentima, tek nakon mirovanja", t => {
    t.mock.timers.enable({
        apis: [ "setTimeout" ]
    });
    const calls = [];
    const debounced = createDebounce(value => calls.push(value), 300);
    debounced("a");
    debounced("b");
    t.mock.timers.tick(299);
    assert.deepEqual(calls, []);
    t.mock.timers.tick(1);
    assert.deepEqual(calls, [ "b" ]);
    debounced("c");
    debounced.cancel();
    t.mock.timers.tick(300);
    assert.deepEqual(calls, [ "b" ]);
});
