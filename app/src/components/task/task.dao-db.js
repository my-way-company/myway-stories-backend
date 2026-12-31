import { executeQuery, executeTransaction } from "../../app-core/db-pg.js";

import { AppError } from "../../app-core/errors.js";

import { dbTableName } from "../../config/enums.js";

import { env } from "../../config/env.js";

const {PG_SCHEMA} = env;

function generateSelectTaskQuery(whereClause = "") {
    return `\n    SELECT\n      id,\n      title,\n      description,\n      area,\n      area_tone AS "areaTone",\n      next_step AS "nextStep",\n      completed,\n      created_at AS "createdAt",\n      updated_at AS "updatedAt"\n    FROM ${PG_SCHEMA}."${dbTableName.TASK}"\n    ${whereClause}\n    ORDER BY id DESC\n  `;
}

function requireTaskOwner(ownerSubject) {
    if (ownerSubject === null || typeof ownerSubject === "string") return ownerSubject;
    throw new AppError("Task ownership context is missing or invalid.");
}

function ownerCondition(ownerSubject, params) {
    const owner = requireTaskOwner(ownerSubject);
    if (owner === null) return "owner_subject IS NULL";
    params.push(owner);
    return `owner_subject = $${params.length}`;
}

export async function selectTasks({ownerSubject, limit, beforeId = null}) {
    const params = [ limit ];
    const conditions = [ ownerCondition(ownerSubject, params) ];
    if (beforeId !== null) {
        params.push(beforeId);
        conditions.push(`id < $${params.length}`);
    }
    const result = await executeQuery(`${generateSelectTaskQuery(`WHERE ${conditions.join(" AND ")}`)} LIMIT $1`, params);
    return result.rows;
}

export async function selectTask({id, ownerSubject}) {
    const params = [ id ];
    const result = await executeQuery(generateSelectTaskQuery(`WHERE id = $1 AND ${ownerCondition(ownerSubject, params)}`), params);
    return result.rows[0] ?? null;
}

export function withTaskTransaction(fn) {
    return executeTransaction(async tx => {
        await executeQuery("SET TRANSACTION ISOLATION LEVEL READ COMMITTED", [], tx);
        return fn(tx);
    });
}

export async function lockOwnerQuota(tx, ownerSubject) {
    await executeQuery("SELECT pg_advisory_xact_lock($1::integer, hashtext(coalesce($2::varchar, '')))", [ 17001, requireTaskOwner(ownerSubject) ], tx);
}

export async function countOwnerTasks(tx, {ownerSubject, upTo}) {
    const params = [ upTo ];
    const result = await executeQuery(`SELECT count(*)::integer AS total FROM (SELECT 1 FROM ${PG_SCHEMA}."${dbTableName.TASK}" WHERE ${ownerCondition(ownerSubject, params)} LIMIT $1) AS owner_tasks`, params, tx);
    return result.rows[0].total;
}

export async function insertTask(tx, {task, ownerSubject}) {
    const {title, description, area, areaTone, nextStep, completed} = task;
    const params = [ title, description, area, areaTone, nextStep, completed, requireTaskOwner(ownerSubject) ];
    const query = `\n    INSERT INTO ${PG_SCHEMA}."${dbTableName.TASK}" (\n      title,\n      description,\n      area,\n      area_tone,\n      next_step,\n      completed,\n      owner_subject\n    ) VALUES ($1, $2, $3, $4, $5, $6, $7)\n    RETURNING id`;
    const result = await executeQuery(query, params, tx);
    return result.rows[0] ?? null;
}

const COLUMN_BY_FIELD = Object.freeze({
    title: "title",
    description: "description",
    area: "area",
    areaTone: "area_tone",
    nextStep: "next_step",
    completed: "completed"
});

export async function updateTaskFields({id, task, ownerSubject}) {
    const fields = Object.keys(task).filter(field => Object.hasOwn(COLUMN_BY_FIELD, field));
    if (fields.length === 0) throw new AppError("Task update has no fields.");
    const params = [ id ];
    const assignments = fields.map(field => {
        params.push(task[field]);
        return `${COLUMN_BY_FIELD[field]} = $${params.length}`;
    });
    const query = `\n    UPDATE ${PG_SCHEMA}."${dbTableName.TASK}"\n    SET ${assignments.join(", ")}\n    WHERE id = $1 AND ${ownerCondition(ownerSubject, params)}\n    RETURNING id`;
    const result = await executeQuery(query, params);
    return result.rows[0] ?? null;
}

export async function deleteTask({id, ownerSubject}) {
    const params = [ id ];
    const query = `DELETE FROM ${PG_SCHEMA}."${dbTableName.TASK}" WHERE id = $1 AND ${ownerCondition(ownerSubject, params)} RETURNING id`;
    const result = await executeQuery(query, params);
    return result.rows[0] ?? null;
}
