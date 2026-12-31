import assert from "node:assert/strict";

import { join } from "node:path";

import { test } from "node:test";

import reporter, { red, table } from "../reporter.js";

const FILE_A = join(process.cwd(), "test", "unit", "a.test.js");

const FILE_B = join(process.cwd(), "test", "unit", "b.test.js");

const render = async events => {
    let output = "";
    for await (const chunk of reporter(events)) output += chunk;
    return output.replace(/\u001B\[[\d;]*m/g, "");
};

const summary = (counts, success, durationMs = 1500) => ({
    type: "test:summary",
    data: {
        file: undefined,
        success,
        duration_ms: durationMs,
        counts: {
            suites: 0,
            topLevel: counts.tests,
            skipped: 0,
            todo: 0,
            cancelled: 0,
            ...counts
        }
    }
});

test("reporter odvaja datoteke crtom, označava pad s greškom i ispisuje tablicu umjesto sumarnih linija", async () => {
    const failure = Object.assign(new Error("test failed"), {
        cause: new Error("očekivano 1")
    });
    const output = await render([ {
        type: "test:pass",
        data: {
            file: FILE_A,
            name: "prvi",
            nesting: 0,
            details: {
                duration_ms: 1.5,
                type: "test"
            }
        }
    }, {
        type: "test:fail",
        data: {
            file: FILE_B,
            name: "drugi",
            nesting: 0,
            details: {
                duration_ms: 2,
                type: "test",
                error: failure
            }
        }
    }, {
        type: "test:diagnostic",
        data: {
            message: "tests 2",
            nesting: 0
        }
    }, {
        type: "test:summary",
        data: {
            file: FILE_B,
            success: false,
            duration_ms: 3,
            counts: {
                tests: 1
            }
        }
    }, summary({
        tests: 2,
        passed: 1,
        failed: 1
    }, false) ]);
    assert.match(output, /^----- test\/unit\/a\.test\.js -+\n {2}✔ prvi \(1\.5 ms\)\n----- test\/unit\/b\.test\.js -+\n {2}✘ drugi \(2\.0 ms\)\n/);
    assert.match(output, /\n {6}\| Error: očekivano 1\n/);
    assert.doesNotMatch(output, /tests 2/);
    assert.match(output, /│ tests │ pass │ fail │ cancelled │ skipped │ todo │ duration │\n/);
    assert.match(output, /│ {5}2 │ {4}1 │ {4}1 │ {9}0 │ {7}0 │ {4}0 │ {3}1\.50 s │\n/);
    assert.match(output, /✘ Tests failed: 1 failed, 0 cancelled\.\n$/);
});

test("reporter označava preskočeni test, ne ispisuje uspješan suite i potvrđuje uspjeh", async () => {
    const output = await render([ {
        type: "test:pass",
        data: {
            file: FILE_A,
            name: "preskočen",
            nesting: 1,
            skip: "nije podržano",
            details: {
                duration_ms: 0,
                type: "test"
            }
        }
    }, {
        type: "test:pass",
        data: {
            file: FILE_A,
            name: "grupa",
            nesting: 0,
            details: {
                duration_ms: 1,
                type: "suite"
            }
        }
    }, summary({
        tests: 1,
        passed: 0,
        skipped: 1
    }, true, 12) ]);
    assert.match(output, /\n {4}- preskočen # SKIP nije podržano \(0\.0 ms\)\n/);
    assert.doesNotMatch(output, /grupa/);
    assert.match(output, /✔ All tests passed\.\n$/);
});

test("table poravnava vrijednosti udesno i boji samo ćeliju s bojom", () => {
    const output = table([ {
        label: "successful",
        value: "12"
    }, {
        label: "errors",
        value: "3",
        color: red
    } ]);
    assert.equal(output.replace(/\u001B\[[\d;]*m/g, ""), [ "┌────────────┬────────┐", "│ successful │ errors │", "├────────────┼────────┤", "│         12 │      3 │", "└────────────┴────────┘", "" ].join("\n"));
    assert.match(output, /\u001B\[1;31m {5}3\u001B\[0m/);
    assert.doesNotMatch(output, /\u001B\[[\d;]*m {8}12/);
});

test("reporter bez test:summary eventa ispisuje izvorne sumarne linije runnera", async () => {
    const output = await render([ {
        type: "test:pass",
        data: {
            file: FILE_A,
            name: "prvi",
            nesting: 0,
            details: {
                duration_ms: 1,
                type: "test"
            }
        }
    }, {
        type: "test:diagnostic",
        data: {
            message: "tests 1",
            nesting: 0
        }
    }, {
        type: "test:diagnostic",
        data: {
            message: "pass 1",
            nesting: 0
        }
    } ]);
    assert.match(output, /-{100}\nℹ tests 1\nℹ pass 1\n$/);
    assert.doesNotMatch(output, /┌/);
});
