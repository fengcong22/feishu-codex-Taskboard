import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { createVmApprovalStore } from "../server/vm-approval-store.mjs";
import { enqueueVmApproval, summarizeVmApproval, vmApprovalJobIdForTaskRun } from "../server/vm-approval-workflow.mjs";
import { createVmTaskDownloadBindings } from "../server/vm-task-download-bindings.mjs";

const VMID = "678465c3d94605d24bb9361a";
const TEMPLATE = { id: "vm_pmo_review_video", version: 1 };
const SHA = "a".repeat(64);

// The binding table as it existed before reused_job_id, to prove startup adds the column.
const LEGACY_TABLE = `CREATE TABLE vm_task_download_bindings (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL UNIQUE,
  identity_sha256 TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  request_json TEXT NOT NULL,
  approval_job_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

async function fixture(t, { legacyTable = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vm-task-reuse-"));
  const taskFile = path.join(directory, "taskboard.sqlite");
  const approvalFile = path.join(directory, "approval.sqlite");
  let taskDb = new DatabaseSync(taskFile);
  let approvalStore = createVmApprovalStore({ file: approvalFile, now: () => 1_000_000 });
  taskDb.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY);");
  if (legacyTable) taskDb.exec(LEGACY_TABLE);
  const tasks = new Map();
  const origins = new Map();
  const snapshots = new Map();
  function addTask(id) {
    taskDb.prepare("INSERT INTO tasks (id) VALUES (?)").run(id);
    tasks.set(id, { id, status: "todo", archivedAt: null, labels: ["feishu"] });
    origins.set(id, {
      source: "feishu-base", packageSource: "subject-config", eventId: `event-${id}`,
      subjectKey: "base-1:table-1", baseToken: "base-1", tableId: "table-1", recordId: "record-1",
      configVersion: 4, stageId: "initial", packageAlias: "auto-cut-slicing", executionMode: "manual",
      stageSnapshot: { vmContext: { vmid: VMID }, vmWorkflow: { approval: { department: "动画组", reason: "切片剪辑" } } },
    });
    snapshots.set(id, { packageAlias: "auto-cut-slicing", packageRevision: 2, workflowTemplate: TEMPLATE });
  }
  addTask("task-1");
  let reusable = [];
  let sourceSha = SHA;
  let verifyFails = false;
  let approvalEnqueues = 0;
  const verifyCalls = [];
  const adapter = {
    lookup: ({ requestFingerprint, jobId }) => {
      const job = jobId ? approvalStore.get(jobId)
        : approvalStore.list().find((candidate) => candidate.request_fingerprint === requestFingerprint);
      if (!job || (jobId && job.id !== jobId)) return null;
      return { ...summarizeVmApproval(job, { includeLocalRequest: true }), requestFingerprint: job.request_fingerprint };
    },
    listReusable: (vmid) => reusable.filter((item) => item.vmid === vmid).map((item) => structuredClone(item)),
    enqueue: (input, scope) => {
      approvalEnqueues++;
      const job = enqueueVmApproval(approvalStore, {
        schema_version: 1, vmid: input.vmids[0], department: input.department, reason: input.reason,
        output_root: input.outputRoot, allowed_origins: ["https://vm-resource.yangcong345.com"], private_endpoints: [],
      }, { id: vmApprovalJobIdForTaskRun(scope.taskId, scope.runId), dedupeByRequest: false, now: () => 1_000_000 });
      return { jobs: [summarizeVmApproval(job, { includeLocalRequest: true })] };
    },
    wake: () => {},
  };
  const database = {
    get database() { return taskDb; },
    getTask: (id) => tasks.get(id) ?? null,
    getFeishuTaskOrigin: (id) => origins.get(id) ?? null,
    getFeishuTaskPackageSnapshot: (id) => snapshots.get(id) ?? null,
  };
  const create = () => createVmTaskDownloadBindings({
    database, approval: adapter, now: () => 1_000_000,
    resolveRequest: () => ({ schema_version: 1, vmid: VMID, department: "动画组", reason: "切片剪辑",
      output_root: directory, allowed_origins: ["https://vm-resource.yangcong345.com"], private_endpoints: [] }),
    verifyAcquisition: async (receiptPath, expected) => {
      verifyCalls.push({ receiptPath, ...expected });
      if (verifyFails) throw new Error("receipt unreadable");
      return { receipt_path: receiptPath, path: path.join(directory, "source.mp4"), sha256: sourceSha,
        bytes: 100, duration_ms: 2000, width: 1280, height: 720, vmid_binding: "vm_api_verified" };
    },
  });
  let service = create();
  t.after(async () => { approvalStore.close(); taskDb.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    directory, addTask, verifyCalls,
    get service() { return service; }, get approvalStore() { return approvalStore; },
    get approvalEnqueues() { return approvalEnqueues; },
    get taskDb() { return taskDb; },
    setReusable(value) { reusable = structuredClone(value); },
    setSourceSha(value) { sourceSha = value; },
    setVerifyFails(value) { verifyFails = value; },
    restart() {
      taskDb.close(); taskDb = new DatabaseSync(taskFile);
      approvalStore.close(); approvalStore = createVmApprovalStore({ file: approvalFile, now: () => 1_000_000 });
      service = create();
    },
  };
}

function candidate(directory, id = "earlier-job", acquisition = {}) {
  return { id, vmid: VMID, application_id: "application-1", instance_code: "instance-1",
    acquisition: { receipt_path: path.join(directory, `${id}.receipt.json`), path: path.join(directory, "source.mp4"),
      sha256: SHA, bytes: 100, duration_ms: 2000, vmid_binding: "vm_api_verified", ...acquisition } };
}

test("a new task reuses an earlier verified download of the same VMID without applying again", async (t) => {
  const f = await fixture(t);
  f.setReusable([candidate(f.directory)]);
  await f.service.reserve("task-1");
  const reconciled = await f.service.reconcile("task-1");
  assert.equal(reconciled.approvalJobId, "earlier-job");
  assert.equal(reconciled.sourceReuse, true);
  assert.equal(f.approvalEnqueues, 0);
  assert.equal(f.approvalStore.list().length, 0);
  assert.deepEqual(f.verifyCalls.at(-1), { receiptPath: path.join(f.directory, "earlier-job.receipt.json"),
    vmid: VMID, applicationId: "application-1", instanceCode: "instance-1" });

  const status = await f.service.status("task-1");
  assert.equal(status.status, "ready");
  assert.equal(status.approvalJobId, "earlier-job");
  assert.equal(status.acquisition.sha256, SHA);
  assert.equal(status.acquisition.vmid_binding, "vm_api_verified");

  // Replaying the reconcile step keeps the reuse and never applies.
  assert.equal((await f.service.reconcile("task-1")).approvalJobId, "earlier-job");
  assert.equal(f.approvalEnqueues, 0);
});

test("several tasks may reuse the same download because reuse does not claim the application", async (t) => {
  const f = await fixture(t);
  f.addTask("task-2");
  f.setReusable([candidate(f.directory)]);
  for (const taskId of ["task-1", "task-2"]) {
    await f.service.reserve(taskId);
    const reconciled = await f.service.reconcile(taskId);
    assert.equal(reconciled.approvalJobId, "earlier-job");
    assert.equal((await f.service.status(taskId)).status, "ready");
  }
  assert.equal(f.approvalEnqueues, 0);
});

test("a candidate that no longer verifies falls back to a normal application", async (t) => {
  const f = await fixture(t);
  f.addTask("task-2");
  // The recorded hash differs from the file on disk.
  f.setReusable([candidate(f.directory, "stale-job", { sha256: "b".repeat(64) })]);
  const first = await f.service.reserve("task-1");
  const reconciled = await f.service.reconcile("task-1");
  assert.equal(reconciled.approvalJobId, vmApprovalJobIdForTaskRun("task-1", first.runId));
  assert.equal(reconciled.sourceReuse, undefined);
  assert.equal(f.approvalEnqueues, 1);

  // The receipt cannot be read at all.
  f.setReusable([candidate(f.directory)]);
  f.setVerifyFails(true);
  const second = await f.service.reserve("task-2");
  assert.equal((await f.service.reconcile("task-2")).approvalJobId, vmApprovalJobIdForTaskRun("task-2", second.runId));
  assert.equal(f.approvalEnqueues, 2);
});

test("a reused source that changes before planning stops the run instead of applying again", async (t) => {
  const f = await fixture(t);
  f.setReusable([candidate(f.directory)]);
  await f.service.reserve("task-1");
  await f.service.reconcile("task-1");
  f.setSourceSha("c".repeat(64));
  await assert.rejects(f.service.status("task-1"), { code: "VM_TASK_ACQUISITION_INVALID" });
  assert.equal((await f.service.reconcile("task-1")).approvalJobId, "earlier-job");

  f.setSourceSha(SHA);
  f.setReusable([]);
  await assert.rejects(f.service.status("task-1"), { code: "VM_TASK_ACQUISITION_INVALID" });
  assert.equal(f.approvalEnqueues, 0);
});

test("a task that already owns an application keeps it when a reusable download appears later", async (t) => {
  const f = await fixture(t);
  const reserved = await f.service.reserve("task-1");
  const ownJob = vmApprovalJobIdForTaskRun("task-1", reserved.runId);
  assert.equal((await f.service.reconcile("task-1")).approvalJobId, ownJob);
  f.setReusable([candidate(f.directory)]);
  const again = await f.service.reconcile("task-1");
  assert.equal(again.approvalJobId, ownJob);
  assert.equal(again.sourceReuse, undefined);
  assert.equal(f.approvalEnqueues, 1);
});

test("reuse survives a restart and an older binding table gains the reuse column", async (t) => {
  const f = await fixture(t, { legacyTable: true });
  assert.ok(f.taskDb.prepare("PRAGMA table_info(vm_task_download_bindings)").all()
    .some((column) => column.name === "reused_job_id"));
  f.setReusable([candidate(f.directory)]);
  await f.service.reserve("task-1");
  await f.service.reconcile("task-1");
  f.restart();
  const status = await f.service.status("task-1");
  assert.equal(status.status, "ready");
  assert.equal(status.approvalJobId, "earlier-job");
  assert.equal(status.sourceReuse, true);
  assert.equal(f.approvalEnqueues, 0);
});
