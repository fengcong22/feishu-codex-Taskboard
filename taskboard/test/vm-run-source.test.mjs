import assert from "node:assert/strict";
import { test } from "node:test";

import { requestVmRunSource } from "../server/vm-run-source.mjs";

const VMID = "0123456789abcdef01234567";
const READY = { vmid: VMID, receipt: "C:/vm/acquisition.json", sha256: "a".repeat(64),
  bytes: 1234567, duration_ms: 600000 };

function fakeDownloads({ ready = null, existing = null, settings = { outputRoot: "C:/vm-output" } } = {}) {
  const calls = [];
  return {
    calls,
    lookupVmid: (vmid) => (ready && vmid === VMID ? ready : null),
    statusForVmid: (vmid) => (existing && vmid === VMID ? existing : null),
    snapshot: () => ({ settings }),
    enqueueForTask: (input, scope) => { calls.push({ input, scope }); return { jobs: [] }; },
  };
}

test("a ready VM download is used as it is, without another application", () => {
  const downloads = fakeDownloads({ ready: READY });
  assert.deepEqual(requestVmRunSource({ downloads, vmid: VMID, department: "动画组", reason: "迭代视频",
    taskId: "task-1", runId: "run-1" }), { status: "ready", acquisition: READY });
  assert.equal(downloads.calls.length, 0);
});

test("a download already under way is not applied for again", () => {
  const downloads = fakeDownloads({ existing: { id: "vm-job-1", status: "waiting_approval" } });
  const result = requestVmRunSource({ downloads, vmid: VMID, department: "动画组", reason: "迭代视频",
    taskId: "task-1", runId: "run-1" });
  assert.deepEqual(result, { status: "pending", job: { id: "vm-job-1", status: "waiting_approval" } });
  assert.equal(downloads.calls.length, 0);
});

test("a VMID with no download is applied for, bound to the task and run", () => {
  const downloads = fakeDownloads();
  const result = requestVmRunSource({ downloads, vmid: VMID, department: "动画组", reason: "迭代视频",
    taskId: "task-1", runId: "run-1" });
  assert.deepEqual(result, { status: "requested" });
  assert.deepEqual(downloads.calls, [{
    input: { vmids: [VMID], department: "动画组", reason: "迭代视频", outputRoot: "C:/vm-output" },
    scope: { taskId: "task-1", runId: "run-1" },
  }]);
});

test("without a configured output root the application is refused", () => {
  const downloads = fakeDownloads({ settings: {} });
  assert.throws(() => requestVmRunSource({ downloads, vmid: VMID, department: "动画组", reason: "迭代视频",
    taskId: "task-1", runId: "run-1" }), { code: "VM_DOWNLOAD_UNAVAILABLE" });
  assert.equal(downloads.calls.length, 0);
});

test("a VMID that is not 24 lowercase hex is refused before any lookup", () => {
  const downloads = fakeDownloads();
  assert.throws(() => requestVmRunSource({ downloads, vmid: "0123456789ABCDEF01234567",
    department: "动画组", reason: "迭代视频", taskId: "task-1", runId: "run-1" }),
  { code: "VM_DOWNLOAD_INPUT_INVALID" });
  assert.equal(downloads.calls.length, 0);
});
