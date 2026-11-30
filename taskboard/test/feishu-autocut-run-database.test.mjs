import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { TaskboardDatabase } from "../server/database.mjs";

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-autocut-runs-"));
  const database = new TaskboardDatabase(path.join(directory, "taskboard.sqlite"));
  const project = database.createProject({ id: "project-1", name: "测试项目", workspacePath: null });
  const task = database.createTask({
    id: "task-1",
    projectId: project.id,
    title: "Auto-Cut 测试任务",
    description: "",
    status: "todo",
    priority: "none",
    labels: [],
    actor: { type: "user", id: "tester", name: "测试者", avatarUrl: null },
    assignee: { type: "user", id: "tester", name: "测试者", avatarUrl: null },
    startDate: null,
    dueDate: null,
  });
  return { directory, database, task };
}

test("persists immutable Auto-Cut run bindings and ordered attempts", async () => {
  const { directory, database, task } = await fixture();
  try {
    const first = database.createFeishuAutoCutRun({
      runId: "run-1",
      taskId: task.id,
      subjectKey: "bas_demo:tbl_subject",
      configVersion: 7,
      stageId: "initial",
      eventId: "event-1",
      manifestPath: "C:\\private\\run-1\\source-manifest.json",
      manifestSha256: "a".repeat(64),
      executionInputPath: "C:\\private\\run-1\\execution_input.json",
      resultPath: "C:\\private\\run-1\\result.json",
      attempt: 1,
    });
    assert.equal(first.state, "preparing");
    assert.equal(first.attempt, 1);
    const second = database.createFeishuAutoCutRun({
      ...first,
      runId: "run-2",
      manifestPath: "C:\\private\\run-2\\source-manifest.json",
      executionInputPath: "C:\\private\\run-2\\execution_input.json",
      resultPath: "C:\\private\\run-2\\result.json",
      attempt: 2,
    });
    assert.deepEqual(database.listFeishuAutoCutRuns(task.id).map((entry) => entry.attempt), [1, 2]);
    const updated = database.updateFeishuAutoCutRun("run-1", {
      state: "blocked",
      errorCode: "docx_anchor_missing",
      errorMessage: "素材目录不存在",
    });
    assert.equal(updated.state, "blocked");
    assert.equal(database.getFeishuAutoCutRun("run-1").errorCode, "docx_anchor_missing");
    assert.equal(second.runId, "run-2");
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("run state updates reject a binding change", async () => {
  const { directory, database, task } = await fixture();
  try {
    database.createFeishuAutoCutRun({
      runId: "run-1",
      taskId: task.id,
      subjectKey: "bas_demo:tbl_subject",
      configVersion: 7,
      stageId: "initial",
      eventId: "event-1",
      manifestPath: "C:\\private\\run-1\\source-manifest.json",
      manifestSha256: "b".repeat(64),
      executionInputPath: "C:\\private\\run-1\\execution_input.json",
      resultPath: "C:\\private\\run-1\\result.json",
      attempt: 1,
    });
    assert.throws(
      () => database.updateFeishuAutoCutRun("run-1", { stageId: "final_review" }),
      /immutable|binding/i,
    );
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// A task bound to a course record and stage, as Taskboard registers it (only the columns the
// count reads); and a run of it in the given state.
function bindRecord(database, taskId, { base = "bas_demo", table = "tbl_subject", record = "rec-1" } = {}) {
  database.database.prepare(`
    INSERT INTO feishu_task_origins (task_id, metadata_json, subject_key, base_token, table_id, record_id, created_at, updated_at)
    VALUES (?, '{}', ?, ?, ?, ?, '2026-11-30T00:00:00Z', '2026-11-30T00:00:00Z')
  `).run(taskId, `${base}:${table}`, base, table, record);
}

function addRun(database, taskId, runId, attempt, { state, stageId = "initial" }) {
  database.createFeishuAutoCutRun({
    runId, taskId, subjectKey: "bas_demo:tbl_subject", configVersion: 7, stageId, eventId: `event-${runId}`,
    manifestPath: `C:\private\${runId}\source-manifest.json`, manifestSha256: "c".repeat(64),
    executionInputPath: `C:\private\${runId}\execution_input.json`, resultPath: `C:\private\${runId}\result.json`,
    attempt,
  });
  if (state !== "preparing") database.updateFeishuAutoCutRun(runId, { state });
}

const COUNT = { baseToken: "bas_demo", tableId: "tbl_subject", recordId: "rec-1", stageId: "initial" };

test("the next ZIP's number counts only runs that produced one, of this record and stage", async () => {
  const { directory, database, task } = await fixture();
  try {
    bindRecord(database, task.id);
    assert.equal(database.countFeishuAutoCutCompletedOutputs(COUNT), 0);
    addRun(database, task.id, "run-1", 1, { state: "blocked" });          // stopped: no ZIP
    addRun(database, task.id, "run-2", 2, { state: "completed" });        // the first output
    addRun(database, task.id, "run-3", 3, { state: "blocked" });
    assert.equal(database.countFeishuAutoCutCompletedOutputs(COUNT), 1);
    addRun(database, task.id, "run-4", 4, { state: "completed" });
    assert.equal(database.countFeishuAutoCutCompletedOutputs(COUNT), 2);
    // another stage of the same record is numbered on its own
    assert.equal(database.countFeishuAutoCutCompletedOutputs({ ...COUNT, stageId: "first_review" }), 0);
    // another record in the same table is too
    assert.equal(database.countFeishuAutoCutCompletedOutputs({ ...COUNT, recordId: "rec-2" }), 0);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the run being prepared is not counted, so preparing it again gives the same name", async () => {
  const { directory, database, task } = await fixture();
  try {
    bindRecord(database, task.id);
    addRun(database, task.id, "run-1", 1, { state: "completed" });
    addRun(database, task.id, "run-2", 2, { state: "completed" });
    assert.equal(database.countFeishuAutoCutCompletedOutputs({ ...COUNT, excludeRunId: "run-2" }), 1);
    assert.equal(database.countFeishuAutoCutCompletedOutputs({ ...COUNT, excludeRunId: "run-2" }), 1);
    assert.equal(database.countFeishuAutoCutCompletedOutputs({ ...COUNT, excludeRunId: null }), 2);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("outputs of different tasks on the same record count together (a re-registered task)", async () => {
  const { directory, database, task } = await fixture();
  try {
    const other = database.createTask({
      id: "task-2", projectId: task.projectId, title: "again", description: "", status: "todo", priority: "none",
      labels: [], actor: { type: "user", id: "tester", name: "测试者", avatarUrl: null },
      assignee: { type: "user", id: "tester", name: "测试者", avatarUrl: null }, startDate: null, dueDate: null,
    });
    bindRecord(database, task.id);
    bindRecord(database, other.id);
    addRun(database, task.id, "run-a", 1, { state: "completed" });
    addRun(database, other.id, "run-b", 1, { state: "completed" });
    assert.equal(database.countFeishuAutoCutCompletedOutputs(COUNT), 2);
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the count refuses missing identifiers instead of counting everything", async () => {
  const { directory, database } = await fixture();
  try {
    for (const missing of ["baseToken", "tableId", "recordId", "stageId"]) {
      assert.throws(() => database.countFeishuAutoCutCompletedOutputs({ ...COUNT, [missing]: "" }), /required/);
    }
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
