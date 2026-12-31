import { DomainError } from "../../app-core/errors.js";

import { withTaskTransaction, lockOwnerQuota, countOwnerTasks, insertTask, selectTasks, selectTask, updateTaskFields, deleteTask as deleteTaskDao } from "./task.dao-db.js";

import { env } from "../../config/env.js";

const {TASK_PUBLIC_MAX_ROWS, TASK_LIST_MAX_ROWS} = env;

export async function loadTasks({ownerSubject, page = null}) {
    if (page !== null) {
        const rows = await selectTasks({
            ownerSubject,
            limit: page.limit + 1,
            beforeId: page.cursor
        });
        const items = rows.slice(0, page.limit);
        return {
            items,
            nextCursor: rows.length > page.limit ? items.at(-1).id : null
        };
    }
    const rows = await selectTasks({
        ownerSubject,
        limit: TASK_LIST_MAX_ROWS + 1
    });
    if (rows.length > TASK_LIST_MAX_ROWS) {
        throw new DomainError("Task list exceeds the configured limit.", {
            kind: "limit_exceeded"
        });
    }
    return {
        items: rows,
        nextCursor: null
    };
}

export async function loadTask({id, ownerSubject}) {
    return await selectTask({
        id,
        ownerSubject
    });
}

export async function createTask({task, ownerSubject}) {
    const limit = ownerSubject === null ? TASK_PUBLIC_MAX_ROWS : TASK_LIST_MAX_ROWS;
    return await withTaskTransaction(async tx => {
        await lockOwnerQuota(tx, ownerSubject);
        const total = await countOwnerTasks(tx, {
            ownerSubject,
            upTo: limit
        });
        if (total >= limit) throw new DomainError("Task limit reached.", {
            kind: "conflict"
        });
        return insertTask(tx, {
            task,
            ownerSubject
        });
    });
}

export async function updateTask({id, task, ownerSubject}) {
    return await updateTaskFields({
        id,
        task,
        ownerSubject
    });
}

export async function deleteTask({id, ownerSubject}) {
    return await deleteTaskDao({
        id,
        ownerSubject
    });
}
