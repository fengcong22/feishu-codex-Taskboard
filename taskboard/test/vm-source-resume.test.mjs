import assert from "node:assert/strict";
import { test } from "node:test";

import { vmApprovalJobIdForTaskRun } from "../server/vm-approval-workflow.mjs";
import { selectRunsForReadyJob } from "../server/vm-source-resume.mjs";

test("only the blocked run whose VM download finished is resumed", () => {
  const jobId = vmApprovalJobIdForTaskRun("task-1", "run-1");
  const runs = [
    { taskId: "task-1", runId: "run-1" },
    { taskId: "task-2", runId: "run-2" },
  ];
  assert.deepEqual(selectRunsForReadyJob(runs, jobId), [{ taskId: "task-1", runId: "run-1" }]);
  assert.deepEqual(selectRunsForReadyJob(runs, "vm-other"), []);
  assert.deepEqual(selectRunsForReadyJob(null, jobId), []);
  assert.deepEqual(selectRunsForReadyJob(runs, ""), []);
  assert.deepEqual(selectRunsForReadyJob([null, { taskId: 1 }], jobId), []);
});
