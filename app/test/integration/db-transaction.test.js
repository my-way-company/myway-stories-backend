import assert from "node:assert/strict";

import process from "node:process";

import { after, test } from "node:test";

import { closePool, executeQuery, executeTransaction, poolHealth } from "../../src/app-core/db-pg.js";

import { env } from "../../src/config/env.js";

const TASK_TABLE = `${env.PG_SCHEMA}.task`;

after(closePool);

async function assertPoolReleased() {
    assert.equal(poolHealth().active, 0);
    assert.equal(poolHealth().waiting, 0);
    const result = await executeQuery("SELECT 1 AS value");
    assert.equal(result.rows[0].value, 1);
}

test("transakcija potvrđuje uspjeh i ne vraća rezultat nakon stvarnog ili prešutnog rollbacka", {
    timeout: 1e4
}, async () => {
    const marker = `transaction-probe-${process.pid}`;
    try {
        const id = await executeTransaction(async client => {
            const result = await client.query(`INSERT INTO ${TASK_TABLE} (title) VALUES ($1) RETURNING id`, [ marker ]);
            return result.rows[0].id;
        });
        assert.equal((await executeQuery(`SELECT title FROM ${TASK_TABLE} WHERE id = $1`, [ id ])).rows[0].title, marker);
        await executeQuery(`DELETE FROM ${TASK_TABLE} WHERE id = $1`, [ id ]);
        for (const swallowSqlError of [ false, true ]) {
            await assert.rejects(executeTransaction(async client => {
                await client.query(`INSERT INTO ${TASK_TABLE} (title) VALUES ($1)`, [ marker ]);
                try {
                    await client.query("SELECT 1 / 0");
                } catch (error) {
                    if (!swallowSqlError) throw error;
                }
                return "ne smije biti vraćeno";
            }));
            assert.equal((await executeQuery(`SELECT count(*)::integer AS total FROM ${TASK_TABLE} WHERE title = $1`, [ marker ])).rows[0].total, 0);
        }
        await assertPoolReleased();
    } finally {
        await executeQuery(`DELETE FROM ${TASK_TABLE} WHERE title = $1`, [ marker ]);
    }
});

test("COMMIT bez odgovora daje 500 bez Retry-After jer je upis možda izvršen", {
    timeout: 1e4
}, async () => {
    const marker = `commit-unknown-probe-${process.pid}`;
    try {
        const error = await executeTransaction(async client => {
            await client.query(`INSERT INTO ${TASK_TABLE} (title) VALUES ($1)`, [ marker ]);
            const query = client.query;
            client.query = async (command, ...rest) => {
                if (command !== "COMMIT") return query.call(client, command, ...rest);
                client.query = query;
                await query.call(client, command);
                throw new Error("Connection terminated unexpectedly");
            };
        }).then(() => null, failure => failure);
        assert.deepEqual([ error?.statusCode, error?.retryAfterSeconds ], [ 500, null ]);
        assert.equal((await executeQuery(`SELECT count(*)::integer AS total FROM ${TASK_TABLE} WHERE title = $1`, [ marker ])).rows[0].total, 1);
        await assertPoolReleased();
    } finally {
        await executeQuery(`DELETE FROM ${TASK_TABLE} WHERE title = $1`, [ marker ]);
    }
});
