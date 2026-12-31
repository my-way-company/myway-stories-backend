import { relative } from "node:path";

import { inspect } from "node:util";

const paint = code => text => `[${code}m${text}[0m`;

const green = paint("1;32");

export const red = paint("1;31");

const yellow = paint("1;33");

export const dim = paint("2");

export const PASS_MARK = green("✔");

export const FAIL_MARK = red("✘");

const SKIP_MARK = yellow("-");

const LINE_WIDTH = 100;

const SUMMARY_DIAGNOSTIC = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \d+(\.\d+)?$/;

const indentFor = nesting => "  ".repeat(Math.max(nesting ?? 0, 0) + 1);

const formatDuration = (ms = 0) => ms < 1e3 ? `${ms.toFixed(1)} ms` : `${(ms / 1e3).toFixed(2)} s`;

export const separator = (title = "") => {
    const head = title ? `----- ${title} ` : "";
    return `${head}${"-".repeat(Math.max(LINE_WIDTH - head.length, 5))}\n`;
};

const isMarked = value => value !== undefined && value !== false;

const testLine = (data, passed) => {
    let mark = passed ? PASS_MARK : FAIL_MARK;
    let note = "";
    if (isMarked(data.skip) || isMarked(data.todo)) {
        const [label, reason] = isMarked(data.skip) ? [ "SKIP", data.skip ] : [ "TODO", data.todo ];
        mark = SKIP_MARK;
        note = yellow(` # ${label}${typeof reason === "string" ? ` ${reason}` : ""}`);
    }
    return `${indentFor(data.nesting)}${mark} ${data.name}${note} ${dim(`(${formatDuration(data.details?.duration_ms)})`)}\n`;
};

const errorBlock = data => {
    const error = data.details?.error;
    if (error === undefined) return "";
    const shown = error.cause ?? error;
    const text = typeof shown === "string" ? shown : inspect(shown, {
        depth: 4
    });
    const prefix = `${indentFor(data.nesting)}    | `;
    return `${text.trimEnd().split("\n").map(line => `${prefix}${line}`).join("\n")}\n`;
};

const diagnosticLine = ({level, message, nesting}) => {
    const mark = level === "error" ? red("✘") : level === "warn" ? yellow("!") : "ℹ";
    return `${indentFor(nesting)}${mark} ${message}\n`;
};

export const table = cells => {
    const widths = cells.map(({label, value}) => Math.max(label.length, value.length));
    const border = (left, middle, right) => `${left}${widths.map(width => "─".repeat(width + 2)).join(middle)}${right}\n`;
    const row = render => `│${cells.map((cell, index) => ` ${render(cell, widths[index])} `).join("│")}│\n`;
    return [ border("┌", "┬", "┐"), row(({label}, width) => label.padEnd(width)), border("├", "┼", "┤"), row(({value, color}, width) => color ? color(value.padStart(width)) : value.padStart(width)), border("└", "┴", "┘") ].join("");
};

const summaryTable = ({counts, duration_ms: durationMs}) => {
    const cells = [ [ "tests", counts.tests ], [ "pass", counts.passed, green ], [ "fail", counts.failed, red ], [ "cancelled", counts.cancelled, red ], [ "skipped", counts.skipped, yellow ], [ "todo", counts.todo, yellow ] ].map(([label, value, color]) => ({
        label,
        value: String(value),
        color: value > 0 ? color : undefined
    }));
    cells.push({
        label: "duration",
        value: formatDuration(durationMs)
    });
    return table(cells);
};

const resultLine = ({counts, success}) => success ? `${PASS_MARK} All tests passed.\n` : `${FAIL_MARK} Tests failed: ${counts.failed} failed, ${counts.cancelled} cancelled.\n`;

export default async function* reporter(source) {
    let currentFile;
    let cumulativeSummary;
    let lastSummary;
    const summaryDiagnostics = [];
    for await (const {type, data} of source) {
        switch (type) {
          case "test:pass":
          case "test:fail":
            {
                const passed = type === "test:pass";
                if (passed && data.details?.type === "suite") break;
                const file = data.file ? relative(process.cwd(), data.file) : undefined;
                if (file !== undefined && file !== currentFile) {
                    currentFile = file;
                    yield separator(file);
                }
                yield testLine(data, passed);
                if (!passed) yield errorBlock(data);
                break;
            }

          case "test:diagnostic":
            if (SUMMARY_DIAGNOSTIC.test(data.message)) summaryDiagnostics.push(data.message); else yield diagnosticLine(data);
            break;

          case "test:stdout":
          case "test:stderr":
            yield data.message.endsWith("\n") ? data.message : `${data.message}\n`;
            break;

          case "test:summary":
            if (data.file === undefined) cumulativeSummary = data; else lastSummary = data;
            break;

          default:
            break;
        }
    }
    yield separator();
    const summary = cumulativeSummary ?? lastSummary;
    if (summary === undefined) {
        for (const message of summaryDiagnostics) yield `ℹ ${message}\n`;
        return;
    }
    yield summaryTable(summary);
    yield resultLine(summary);
}
