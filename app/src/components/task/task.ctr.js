import { logger } from "../../app-core/logger.js";

import { loadTasks as loadTasksSvc, loadTask as loadTaskSvc, createTask as createTaskSvc, updateTask as updateTaskSvc, deleteTask as deleteTaskSvc } from "./task.svc.js";

import { parseIdParam, parseListQuery, parsePatchTask, parsePayloadTask } from "./task.validators.js";

export async function loadTasks(req, res) {
    const page = parseListQuery(req.query);
    logger.debug({
        tag: "task",
        action: "loadTasks",
        limit: page?.limit
    }, "task > loadTasks");
    const response = await loadTasksSvc({
        ownerSubject: req.authSubject,
        page
    });
    res.status(200).json(response);
}

export async function loadTask(req, res) {
    const id = parseIdParam(req.params.id);
    logger.debug({
        tag: "task",
        action: "loadTask",
        id
    }, "task > loadTask");
    const response = await loadTaskSvc({
        id,
        ownerSubject: req.authSubject
    });
    res.status(200).json(response);
}

export async function createTask(req, res) {
    const task = parsePayloadTask(req.body);
    logger.debug({
        tag: "task",
        action: "createTask",
        titleLength: task.title.length,
        areaTone: task.areaTone,
        completed: task.completed
    }, "task > createTask");
    const response = await createTaskSvc({
        task,
        ownerSubject: req.authSubject
    });
    res.status(201).json(response);
}

export async function updateTask(req, res) {
    const id = parseIdParam(req.params.id);
    const task = parsePatchTask(req.body);
    logger.debug({
        tag: "task",
        action: "updateTask",
        id,
        fields: Object.keys(task)
    }, "task > updateTask");
    const response = await updateTaskSvc({
        id,
        task,
        ownerSubject: req.authSubject
    });
    res.status(200).json(response);
}

export async function deleteTask(req, res) {
    const id = parseIdParam(req.params.id);
    logger.debug({
        tag: "task",
        action: "deleteTask",
        id
    }, "task > deleteTask");
    const response = await deleteTaskSvc({
        id,
        ownerSubject: req.authSubject
    });
    res.status(200).json(response);
}
