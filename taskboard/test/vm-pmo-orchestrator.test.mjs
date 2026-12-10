import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createVmPmoOrchestrator } from "../server/vm-pmo-orchestrator.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vm-pmo-orchestrator-"));
  const sqlitePath = path.join(directory, "runs.sqlite");
  let db = new DatabaseSync(sqlitePath);
  const calls = [];
  const attention = [];
  let approvalStatus = "waiting_approval";
  let planResult = { status: "ready", planSha256: "d".repeat(64) };
  let canExecute = async () => true;
  let deliveryJob = null;
  let now = 1_700_000_000_000;
  const task = { id: "task_vm", status: "todo", archivedAt: null, labels: ["feishu"] };
  const origin = { source: "feishu-base", packageSource: "subject-config", eventId: "evt_vm",
    baseToken: "bas_vm", tableId: "tbl_vm", recordId: "rec_vm", subjectKey: "bas_vm:tbl_vm",
    configVersion: 4, stageId: "initial", packageAlias: "auto-cut-slicing", executionMode: "manual",
    stageSnapshot: { vmWorkflow: { fields: { outputAttachmentFieldId: "fld_output" } } } };
  const packageSnapshot = { packageAlias: "auto-cut-slicing", packageRevision: 2,
    workflowTemplate: { id: "vm_pmo_review_video", version: 1 } };
  const database = { get database() { return db; }, getTask: () => task,
    getFeishuTaskOrigin: () => origin, getFeishuTaskPackageSnapshot: () => packageSnapshot };
  const binding = { taskId: "task_vm", runId: "run_vm", vmid: "5dd7753a4723ba416403cbad", approvalJobId: "job_vm" };
  const acquisition = { receipt_path: path.join(directory, "receipt.json"), path: path.join(directory, "source.mp4"),
    sha256: "a".repeat(64), bytes: 100, duration_ms: 1000, vmid_binding: "vm_api_verified" };
  const prepared = { contextPath: path.join(directory, "execution-context.json"), inputSha256: "b".repeat(64),
    outputFilename: "课程_初稿.mp4", runnerOptions: { contextPath: path.join(directory, "execution-context.json"),
      packageRoot: directory, pythonPath: path.join(directory, "python.exe") } };
  const artifact = { kind: "review_mp4", path: path.join(directory, "review.mp4"), sha256: "c".repeat(64),
    bytes: 200, duration_ms: 1000, width: 1920, height: 1080, fps: 25, has_audio: true, full_decode_passed: true };
  const dependencies = {
    database, now: () => now,
    bindings: {
      reserve: async (taskId) => { calls.push(["reserve", taskId]); return binding; },
      reconcile: async (taskId) => { calls.push(["reconcile", taskId]); return binding; },
      status: async (taskId) => { calls.push(["status", taskId]); return { ...binding, status: approvalStatus,
        ...(approvalStatus === "ready" ? { acquisition } : {}) }; },
    },
    canExecute: (...args) => canExecute(...args),
    verifyRetryInput: async ({ run }) => {
      calls.push(["verifyRetryInput", run.runId]);
      if (approvalStatus !== "ready") { const error = new Error("approval not ready");
        error.code = "VM_PMO_RETRY_APPROVAL_NOT_READY"; throw error; }
    },
    validateSavedPlan: async ({ run }) => {
      calls.push(["validateSavedPlan", run.runId]);
      return { status: "ready", planSha256: "d".repeat(64) };
    },
    acquireSlot: async () => { calls.push(["slot"]); return { release: async () => { calls.push(["release"]); } }; },
    prepareInput: async (input) => { calls.push(["prepare", input]); return prepared; },
    runOffline: async ({ mode, onStarted }) => {
      calls.push([mode]); await onStarted({ mode, pid: 42, startedAt: new Date(now).toISOString() });
      return mode === "plan" ? planResult
        : { status: "rendered", planSha256: "d".repeat(64), artifact };
    },
    recoverOffline: async ({ mode }) => { calls.push(["recover", mode]); return null; },
    registerArtifact: async ({ result }) => { calls.push(["artifact", result]); return { artifactId: "artifact_vm" }; },
    delivery: {
      enqueue: async (input) => { calls.push(["delivery.enqueue", input]); deliveryJob ??= {
        runId: input.runId, taskId: "task_vm", artifactId: input.artifactId, state: "upload_pending",
        target: { baseToken: "bas_vm", tableId: "tbl_vm", recordId: "rec_vm", fieldId: "fld_output" } }; return deliveryJob; },
      get: () => deliveryJob,
    },
    onRunStarted: async ({ run }) => { calls.push(["processing", run.runnerStartedAt]); },
    onCompleted: async ({ run }) => { calls.push(["completed", run.runId]); },
    onAttention: async ({ run }) => { attention.push({ runId: run.runId, taskId: run.taskId,
      state: run.state, errorCode: run.errorCode, updatedAt: run.updatedAt }); },
  };
  let service = createVmPmoOrchestrator(dependencies);
  t.after(async () => { await service.close(); db.close(); await rm(directory, { recursive: true, force: true }); });
  return { calls, attention, task, origin, packageSnapshot, dependencies, prepared, artifact, binding,
    get f() { return service; }, get db() { return db; },
    setApproval(value) { approvalStatus = value; }, setDelivery(value) { deliveryJob = value; },
    setPlanResult(value) { planResult = value; },
    advance(ms) { now += ms; },
    setCanExecute(value) { canExecute = value; },
    async restart() { await service.close(); db.close(); db = new DatabaseSync(sqlitePath); service = createVmPmoOrchestrator(dependencies); },
  };
}

test("VM workflow emits one attention notification on the first transition into a blocked state", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  x.setCanExecute(async () => {
    const error = new Error("VM_PMO_CONFIG_CHANGED");
    error.code = "VM_PMO_CONFIG_CHANGED";
    throw error;
  });

  const blocked = await x.f.pump("run_vm");
  await x.f.pump("run_vm");

  assert.equal(blocked.state, "blocked");
  assert.deepEqual(x.attention.map(({ runId, taskId, state, errorCode }) => ({ runId, taskId, state, errorCode })), [{
    runId: "run_vm", taskId: "task_vm", state: "blocked", errorCode: "VM_PMO_CONFIG_CHANGED",
  }]);
});

test("registered tasks wait durably for approval without taking an execution slot", async (t) => {
  const x = await fixture(t);
  const first = await x.f.register({ taskId: "task_vm" });
  assert.equal(first.runId, "run_vm"); assert.equal(first.state, "waiting_materials");
  await x.f.pump("run_vm");
  assert.equal(x.f.get("run_vm").approvalStatus, "waiting_approval");
  assert.equal(x.calls.some(([name]) => ["slot", "prepare", "plan", "render"].includes(name)), false);
  await x.restart();
  assert.equal((await x.f.register({ taskId: "task_vm" })).runId, "run_vm");
  assert.equal(x.f.list().length, 1);
});

test("an applicant check blocked before approval can retry the same frozen task run", async (t) => {
  const x = await fixture(t);
  x.binding.approvalJobId = null;
  const reconcile = x.dependencies.bindings.reconcile;
  let blocked = true;
  x.dependencies.bindings.reconcile = async taskId => {
    if (blocked) throw Object.assign(new Error("applicant changed"), { code: "VM_APPLICANT_CHANGED" });
    return reconcile(taskId);
  };
  await x.f.register({ taskId: "task_vm" });
  assert.equal((await x.f.pump("run_vm")).errorCode, "VM_APPLICANT_CHANGED");

  blocked = false;
  x.setApproval("reserved");
  const retried = await x.f.retryApproval("run_vm");
  assert.equal(retried.runId, "run_vm");
  assert.equal(retried.state, "waiting_materials");
  assert.equal(retried.errorCode, null);
  assert.equal(x.calls.filter(([kind]) => kind === "reserve").length, 1);
  x.setApproval("waiting_approval");
  assert.equal((await x.f.pump("run_vm")).approvalStatus, "waiting_approval");
  assert.equal(x.calls.some(([kind]) => ["slot", "plan", "render"].includes(kind)), false);
});

test("a source-bound manual revision reuses approved materials in a new immutable planning attempt",async t=>{
  const x=await fixture(t);
  await x.f.register({taskId:"task_vm"});
  x.setApproval("ready");
  x.setPlanResult({status:"blocked",errorCode:"UNSUPPORTED_INSTRUCTION"});
  const blocked=await x.f.pump("run_vm");
  assert.equal(blocked.state,"blocked");
  const revision={sourceSha256:"a".repeat(64),note:"Hold the previous tail frame.",clips:[
    {startMs:0,endMs:1000,freeze:{startMs:500,endMs:750,frameMs:480}},
  ]};
  const retried=await x.f.retryManualRevision("run_vm",revision);
  assert.equal(retried.state,"ready");
  assert.equal(retried.planAttempt,2);
  assert.deepEqual(retried.manualRevision,revision);
  assert.deepEqual(retried.retryHistory.map(item=>item.errorCode),["UNSUPPORTED_INSTRUCTION"]);
  assert.equal(x.calls.filter(([name])=>name==="reserve").length,1);
  await x.restart();
  assert.deepEqual(x.f.get("run_vm").manualRevision,revision);
  await assert.rejects(x.f.retryManualRevision("run_vm",revision),{code:"VM_PMO_RETRY_NOT_ALLOWED"});
});

function storeLegacyInitialIdentity(x) {
  const run = x.f.get("run_vm");
  const { stageSnapshot, ...identity } = run.identity;
  const value = JSON.stringify(identity);
  const sha256 = createHash("sha256").update(value).digest("hex");
  x.db.prepare("UPDATE vm_pmo_runs SET identity_json = ?, identity_sha256 = ? WHERE run_id = ?")
    .run(value, sha256, run.runId);
  return { identity, value, sha256 };
}

test("pre-upgrade initial identities replay and resume the same approved run after restart", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  const legacy = storeLegacyInitialIdentity(x);
  await x.restart();

  const replay = await x.f.register({ taskId: "task_vm" });
  assert.equal(replay.runId, "run_vm");
  assert.deepEqual(replay.identity, legacy.identity);
  assert.equal((await x.f.pump("run_vm")).state, "waiting_materials");
  assert.equal(x.calls.some(([kind]) => kind === "slot"), false);
  x.setApproval("ready");
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.equal(x.calls.filter(([kind]) => kind === "reserve").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
  assert.deepEqual(x.db.prepare("SELECT identity_json,identity_sha256 FROM vm_pmo_runs WHERE run_id = ?")
    .get("run_vm"), Object.assign(Object.create(null), { identity_json: legacy.value, identity_sha256: legacy.sha256 }));
});

test("legacy initial compatibility still rejects a changed frozen origin", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  storeLegacyInitialIdentity(x);
  x.origin.recordId = "rec_other";
  await x.restart();
  await assert.rejects(x.f.register({ taskId: "task_vm" }), { code: "VM_PMO_TASK_IDENTITY_CHANGED" });
  const blocked = await x.f.pump("run_vm");
  assert.equal(blocked.errorCode, "VM_PMO_TASK_IDENTITY_CHANGED");
  assert.equal(x.calls.some(([kind]) => kind === "reconcile"), false);
});

test("new initial identities still reject a changed stage snapshot", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.origin.stageSnapshot.instructionFieldId = "fld_changed";
  await x.restart();
  await assert.rejects(x.f.register({ taskId: "task_vm" }), { code: "VM_PMO_TASK_IDENTITY_CHANGED" });
  assert.equal((await x.f.pump("run_vm")).errorCode, "VM_PMO_TASK_IDENTITY_CHANGED");
});

for (const legacyIdentity of [false, true]) test(`a ready approval can recover a binding-conflict run before rendering starts (legacy identity: ${legacyIdentity})`, async (t) => {
  const x = await fixture(t);
  const registered = await x.f.register({ taskId: "task_vm" });
  if (legacyIdentity) storeLegacyInitialIdentity(x);
  x.db.prepare(`UPDATE vm_pmo_runs SET state = 'needs_attention',error_code = 'VM_TASK_BINDING_CONFLICT',
    attempt_count = 8 WHERE run_id = ?`).run(registered.runId);
  x.setApproval("ready");

  await x.f.recoverBindingConflicts();

  const recovered = x.f.get(registered.runId);
  assert.equal(recovered.state, "delivery_pending");
  assert.equal(recovered.runId, registered.runId);
  assert.equal(recovered.approvalStatus, "ready");
  assert.equal(x.calls.filter(([kind]) => kind === "reserve").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
});

test("a manual alignment retry revalidates the same approval and starts a new planning attempt", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  let planAttempts = 0;
  x.dependencies.prepareInput = async ({ run }) => {
    const contextPath = path.join(path.dirname(x.prepared.contextPath), `attempt-${run.planAttempt}.json`);
    const result = { ...x.prepared, contextPath, inputSha256: String(run.planAttempt).repeat(64),
      runnerOptions: { ...x.prepared.runnerOptions, contextPath } };
    x.calls.push(["prepareAttempt", run.planAttempt]);
    return result;
  };
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    x.calls.push([mode]);
    await onStarted({ mode, pid: 42, startedAt: new Date(x.f.get("run_vm").updatedAt).toISOString() });
    if (mode === "plan" && ++planAttempts === 1) {
      return { status: "blocked", errorCode: "WORD_ALIGNMENT_UNRESOLVED" };
    }
    return mode === "plan" ? { status: "ready", planSha256: "d".repeat(64) }
      : { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
  };
  await x.restart();

  const blocked = await x.f.pump("run_vm");
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.errorCode, "WORD_ALIGNMENT_UNRESOLVED");
  assert.equal(blocked.runnerStartedAt, undefined);

  const queued = await x.f.retryPlan("run_vm");
  assert.equal(queued.state, "ready");
  assert.equal(queued.planAttempt, 2);
  assert.deepEqual(queued.retryHistory.map(entry => entry.errorCode), ["WORD_ALIGNMENT_UNRESOLVED"]);

  const result = await x.f.pump("run_vm");
  assert.equal(result.state, "delivery_pending");
  assert.equal(result.planAttempt, 2);
  assert.deepEqual(x.calls.filter(([kind]) => kind === "prepareAttempt").map(([, attempt]) => attempt), [1, 2]);
  assert.equal(x.calls.filter(([kind]) => kind === "reserve").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "verifyRetryInput").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "plan").length, 2);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
});

test("manual validation recovery resumes a saved plan without another approval, plan, or download", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    x.calls.push([mode]);
    await onStarted({ mode, pid: 42, startedAt: "2026-10-16T00:00:00.000Z" });
    if (mode === "plan") { const error = new Error("plan rejected"); error.code = "PLAN_INVALID"; throw error; }
    return { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
  };
  await x.restart();
  const failed = await x.f.pump("run_vm");
  assert.equal(failed.state, "needs_attention");
  assert.equal(failed.errorCode, "PLAN_INVALID");
  assert.equal(failed.runnerStartedAt, undefined);

  const resumed = await x.f.retryValidatedPlan("run_vm");
  assert.equal(resumed.state, "planned");
  assert.equal(resumed.planSha256, "d".repeat(64));
  assert.equal(resumed.planAttempt, 1);
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.equal(x.calls.filter(([kind]) => kind === "reserve").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "verifyRetryInput").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "validateSavedPlan").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "plan").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
});

test("manual validation recovery refuses unready approval and any render evidence", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: "2026-10-16T00:00:00.000Z" });
    const error = new Error("plan rejected"); error.code = "PLAN_INVALID"; throw error;
  };
  await x.restart();
  await x.f.pump("run_vm");
  x.setApproval("waiting_approval");
  await assert.rejects(x.f.retryValidatedPlan("run_vm"), { code: "VM_PMO_RETRY_APPROVAL_NOT_READY" });
  assert.equal(x.f.get("run_vm").state, "needs_attention");

  x.setApproval("ready");
  const current = x.f.get("run_vm");
  const payload = { binding: current.binding, approvalStatus: current.approvalStatus,
    acquisition: current.acquisition, prepared: current.prepared,
    planStartedAt: current.planStartedAt, runnerStartedAt: "2026-10-16T00:00:00.000Z",
    planAttempt: current.planAttempt, retryHistory: current.retryHistory };
  x.db.prepare("UPDATE vm_pmo_runs SET payload_json = ? WHERE run_id = ?")
    .run(JSON.stringify(payload), "run_vm");
  await assert.rejects(x.f.retryValidatedPlan("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" });
});

test("manual render recovery reuses the approved source and saved plan after start evidence fails", async (t) => {
  const x = await fixture(t);
  await x.f.register({taskId:"task_vm"});
  x.setApproval("ready");
  let renderStarts = 0;
  x.dependencies.runOffline = async ({mode,onStarted,beforeSpawn,assertBeforeSpawn,onLaunched}) => {
    x.calls.push([mode]);
    if (mode === "render" && renderStarts > 0) {
      await beforeSpawn();
      assertBeforeSpawn();
      onLaunched();
    }
    await onStarted({mode,pid:42,startedAt:new Date(1_700_000_000_000 + renderStarts * 1000).toISOString()});
    if (mode === "render" && renderStarts++ === 0) {
      const error = new Error("start evidence failed");error.code = "VM_PMO_START_EVIDENCE_FAILED";throw error;
    }
    return mode === "plan" ? {status:"ready",planSha256:"d".repeat(64)}
      : {status:"rendered",planSha256:"d".repeat(64),artifact:x.artifact};
  };
  await x.restart();
  const failed = await x.f.pump("run_vm");
  assert.equal(failed.state,"needs_attention");
  assert.equal(failed.errorCode,"VM_PMO_START_EVIDENCE_FAILED");
  assert.ok(failed.runnerStartedAt);
  x.task.status = "in_progress";

  const retried = await x.f.retryFailedRender("run_vm");
  assert.equal(retried.state,"planned");
  assert.equal(retried.runnerStartedAt,failed.runnerStartedAt);
  assert.deepEqual(retried.renderRetryHistory,[failed.runnerStartedAt]);
  assert.equal((await x.f.pump("run_vm")).state,"delivery_pending");
  assert.ok(x.f.get("run_vm").renderRetryStartedAt);
  assert.equal(x.calls.filter(([kind]) => kind === "reserve").length,1);
  assert.equal(x.calls.filter(([kind]) => kind === "verifyRetryInput").length,1);
  assert.equal(x.calls.filter(([kind]) => kind === "validateSavedPlan").length,1);
  assert.equal(x.calls.filter(([kind]) => kind === "plan").length,1);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length,2);
  await assert.rejects(x.f.retryFailedRender("run_vm"),{code:"VM_PMO_RETRY_NOT_ALLOWED"});
});

test("manual render recovery checks policy before spawning and retains its attempt when disabled",async t=>{
  const x=await fixture(t);
  await x.f.register({taskId:"task_vm"});x.setApproval("ready");
  let rendering=0;
  let policyEnabled=true;
  x.dependencies.canExecute=async()=>{
    if (!policyEnabled) {const error=new Error("disabled");
      error.code="AUTOMATIC_EXECUTION_DISABLED";throw error;}
    return true;
  };
  x.dependencies.runOffline=async ({mode,onStarted,beforeSpawn,assertBeforeSpawn,onLaunched})=>{
    if (mode === "render" && rendering++ === 1) {
      policyEnabled=false;
      await beforeSpawn();
      assertBeforeSpawn();
      onLaunched();
    }
    await onStarted({mode,pid:42,startedAt:new Date(1_700_000_000_000 + rendering * 1000).toISOString()});
    if (mode === "render" && rendering === 1) {
      const error=new Error("start failed");error.code="VM_PMO_START_EVIDENCE_FAILED";throw error;
    }
    return mode === "plan" ? {status:"ready",planSha256:"d".repeat(64)}
      : {status:"rendered",planSha256:"d".repeat(64),artifact:x.artifact};
  };
  await x.restart();
  assert.equal((await x.f.pump("run_vm")).errorCode,"VM_PMO_START_EVIDENCE_FAILED");
  await x.f.retryFailedRender("run_vm");
  const result=await x.f.pump("run_vm");
  assert.equal(result.state,"needs_attention");
  assert.equal(result.errorCode,"VM_PMO_START_EVIDENCE_FAILED");
  assert.equal(result.renderRetryStartedAt,undefined);
  assert.equal(result.renderRetryHistory,undefined);
});

test("manual render recovery preserves its attempt when policy changes during validation",async t=>{
  const x=await fixture(t);
  await x.f.register({taskId:"task_vm"});x.setApproval("ready");
  x.dependencies.runOffline=async ({mode,onStarted})=>{
    await onStarted({mode,pid:42,startedAt:"2026-10-16T00:00:00.000Z"});
    if (mode === "render") {const error=new Error("start failed");
      error.code="VM_PMO_START_EVIDENCE_FAILED";throw error;}
    return {status:"ready",planSha256:"d".repeat(64)};
  };
  await x.restart();
  await x.f.pump("run_vm");
  const error=new Error("disabled");error.code="AUTOMATIC_EXECUTION_DISABLED";
  await assert.rejects(x.f.retryFailedRender("run_vm",{beforeCommit:()=>{throw error;}}),
    {code:"AUTOMATIC_EXECUTION_DISABLED"});
  assert.equal(x.f.get("run_vm").state,"needs_attention");
  assert.equal(x.f.get("run_vm").renderRetryHistory,undefined);
});

test("manual render recovery retains its retry when the child never spawns",async t=>{
  const x=await fixture(t);
  await x.f.register({taskId:"task_vm"});x.setApproval("ready");
  let renderCount=0;
  x.dependencies.runOffline=async ({mode,onStarted,beforeSpawn})=>{
    if (mode === "render" && renderCount++ === 1) {
      await beforeSpawn();
      const error=new Error("spawn failed");error.code="VM_PMO_PROCESS_UNAVAILABLE";throw error;
    }
    await onStarted({mode,pid:42,startedAt:"2026-10-16T00:00:00.000Z"});
    if (mode === "render") {const error=new Error("start failed");
      error.code="VM_PMO_START_EVIDENCE_FAILED";throw error;}
    return {status:"ready",planSha256:"d".repeat(64)};
  };
  await x.restart();
  await x.f.pump("run_vm");
  await x.f.retryFailedRender("run_vm");
  const result=await x.f.pump("run_vm");
  assert.equal(result.state,"needs_attention");
  assert.equal(result.errorCode,"VM_PMO_START_EVIDENCE_FAILED");
  assert.equal(result.renderRetryHistory,undefined);
});

test("manual alignment retry rejects unready approval and package failures", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: "2026-10-16T00:00:00.000Z" });
    return { status: "blocked", errorCode: "WORD_ALIGNMENT_UNRESOLVED" };
  };
  await x.restart();
  await x.f.pump("run_vm");
  x.setApproval("waiting_approval");
  await assert.rejects(x.f.retryPlan("run_vm"), { code: "VM_PMO_RETRY_APPROVAL_NOT_READY" });
  assert.equal(x.f.get("run_vm").state, "blocked");

  const y = await fixture(t);
  await y.f.register({ taskId: "task_vm" });
  y.setApproval("ready");
  y.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: "2026-10-16T00:00:00.000Z" });
    return { status: "blocked", errorCode: "OPERATION_UNSUPPORTED" };
  };
  await y.restart();
  await y.f.pump("run_vm");
  await assert.rejects(y.f.retryPlan("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" });
  assert.equal(y.f.get("run_vm").state, "blocked");
});

test("binding-conflict recovery never reruns a run that already started rendering", async (t) => {
  const x = await fixture(t);
  const registered = await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  await x.f.pump(registered.runId);
  x.db.prepare(`UPDATE vm_pmo_runs SET state = 'needs_attention',error_code = 'VM_TASK_BINDING_CONFLICT'
    WHERE run_id = ?`).run(registered.runId);

  await x.f.recoverBindingConflicts();

  assert.equal(x.f.get(registered.runId).state, "needs_attention");
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
});

test("review tasks reuse their confirmed parent MP4 without any approval lookup or enqueue", async (t) => {
  const x = await fixture(t);
  x.origin.stageId = "review";
  x.origin.stageSnapshot.reviewRound = 1;
  x.origin.stageSnapshot.reviewParent = { runId: "run_parent", artifactId: "artifact_parent",
    deliveryId: "delivery_parent", localPath: path.join(path.dirname(x.prepared.contextPath), "parent.mp4"),
    sha256: "e".repeat(64), bytes: 256, durationMs: 1_000, reviewRound: 0 };
  x.origin.stageSnapshot.vmWorkflow.stages = { review: { enabled: true } };
  x.origin.stageSnapshot.vmContext = { vmid: "5dd7753a4723ba416403cbad", title: "课程",
    instruction: "删除‘上一章’", statusOptionId: "opt_review" };

  const registered = await x.f.register({ taskId: "task_vm" });
  assert.equal(registered.state, "ready");
  assert.equal(registered.approvalStatus, "ready");
  assert.equal(registered.binding.approvalJobId, null);
  const result = await x.f.pump(registered.runId);
  assert.equal(result.state, "delivery_pending");
  assert.equal(x.calls.some(([name]) => ["reserve", "reconcile", "status"].includes(name)), false);
  assert.equal(x.calls.find(([name]) => name === "prepare")[1].acquisition.path,
    x.origin.stageSnapshot.reviewParent.localPath);
});

test("trusted Chinese package aliases retain their identity through approval and rendering", async (t) => {
  const x = await fixture(t);
  x.origin.packageAlias = "自动切片包";
  x.packageSnapshot.packageAlias = "自动切片包";
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  const run = await x.f.pump("run_vm");
  assert.equal(run.state, "delivery_pending");
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
});

test("verified material leads to immutable input, plan, render, and delivery", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  const result = await x.f.pump("run_vm");
  assert.equal(result.state, "delivery_pending");
  assert.equal(result.prepared.inputSha256, "b".repeat(64));
  assert.equal(result.artifactId, "artifact_vm");
  assert.equal(result.runnerStartedAt, "2023-11-14T22:13:20.000Z");
  assert.deepEqual(x.calls.filter(([kind]) => !["reserve", "reconcile", "status"].includes(kind)).map(([kind]) => kind),
    ["prepare", "slot", "plan", "render", "processing", "release", "artifact", "delivery.enqueue"]);
});

test("only attachment readback completes a run and restart does not rerender", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" }); x.setApproval("ready"); await x.f.pump("run_vm");
  await x.restart();
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  x.setDelivery({ runId: "run_vm", taskId: "task_vm", artifactId: "artifact_vm", state: "delivered",
    fileToken: "file_vm", target: { baseToken: "bas_vm", tableId: "tbl_vm", recordId: "rec_vm", fieldId: "fld_output" } });
  assert.equal((await x.f.pump("run_vm")).state, "completed");
  assert.equal((await x.f.pump("run_vm")).state, "completed");
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "completed").length, 1);
});

test("simulation, untrusted origins, and identity drift never acquire a slot", async (t) => {
  const x = await fixture(t);
  x.origin.deliverySource = "simulation";
  await assert.rejects(x.f.register({ taskId: "task_vm" }), { code: "VM_PMO_TASK_NOT_ELIGIBLE" });
  assert.equal(x.calls.length, 0);
  delete x.origin.deliverySource;
  await x.f.register({ taskId: "task_vm" }); x.setApproval("ready"); x.origin.recordId = "rec_other";
  assert.equal((await x.f.pump("run_vm")).state, "blocked");
  assert.equal(x.f.get("run_vm").errorCode, "VM_PMO_TASK_IDENTITY_CHANGED");
  assert.equal(x.calls.some(([kind]) => kind === "slot"), false);
});

test("approval rejection is retained and automatic execution policy is checked after waiting", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("rejected");
  assert.equal((await x.f.pump("run_vm")).state, "blocked");
  const y = await fixture(t); await y.f.register({ taskId: "task_vm" }); y.setApproval("ready");
  y.dependencies.canExecute = async () => false;
  await y.restart();
  assert.equal((await y.f.pump("run_vm")).state, "waiting_materials");
  assert.equal(y.calls.some(([kind]) => kind === "slot"), false);
});

test("runner start evidence and a valid rendered artifact are mandatory", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  x.dependencies.runOffline = async () => ({ status: "ready", planSha256: "d".repeat(64) }); await x.restart();
  const failed = await x.f.pump("run_vm");
  assert.equal(failed.state, "needs_attention"); assert.equal(failed.errorCode, "VM_PMO_START_NOT_CONFIRMED");
  assert.equal(x.calls.some(([kind]) => kind === "delivery.enqueue"), false);
});

test("restart with uncertain render validates its receipt and never respawns it", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  await x.f.pump("run_vm");
  x.db.prepare("UPDATE vm_pmo_runs SET state = 'rendering', lease_token = NULL, lease_until = NULL WHERE run_id = ?").run("run_vm");
  x.dependencies.recoverOffline = async ({ mode }) => { x.calls.push(["recover", mode]);
    return { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact }; };
  await x.restart();
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
  assert.deepEqual(x.calls.filter(([kind]) => kind === "recover"), [["recover", "render"]]);
});

test("missing recovery evidence remains visible and never reruns the process", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  await x.f.pump("run_vm");
  x.db.prepare("UPDATE vm_pmo_runs SET state = 'rendering', lease_token = NULL, lease_until = NULL WHERE run_id = ?").run("run_vm");
  await x.restart();
  const failed = await x.f.pump("run_vm");
  assert.equal(failed.state, "needs_attention"); assert.equal(failed.errorCode, "VM_PMO_RUN_OUTCOME_UNKNOWN");
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
});

test("a second worker cannot execute a run while its durable lease is owned", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  x.db.prepare("UPDATE vm_pmo_runs SET lease_token = 'other', lease_until = ? WHERE run_id = ?")
    .run(1_700_000_030_000, "run_vm");
  assert.equal((await x.f.pump("run_vm")).state, "waiting_materials");
  assert.equal(x.calls.some(([kind]) => kind === "slot"), false);
});

test("a cancelled automatic policy blocks approval side effects and never backfills", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" });
  let enabled = false;
  x.dependencies.canExecute = async () => {
    if (!enabled) { const error = new Error("disabled"); error.code = "AUTOMATIC_EXECUTION_DISABLED"; throw error; }
    return true;
  };
  await x.restart();
  const canceled = await x.f.pump("run_vm");
  assert.equal(canceled.state, "blocked"); assert.equal(canceled.errorCode, "AUTOMATIC_EXECUTION_DISABLED");
  assert.equal(x.calls.some(([kind]) => kind === "reconcile"), false);
  enabled = true; x.advance(10_000);
  assert.equal((await x.f.pump("run_vm")).state, "blocked");
  assert.equal(x.calls.some(([kind]) => kind === "slot"), false);
});

test("completion requires the frozen attachment field and is revalidated after restart", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  await x.f.pump("run_vm");
  x.setDelivery({ runId: "run_vm", taskId: "task_vm", artifactId: "artifact_vm", state: "delivered",
    fileToken: "file_vm", target: { baseToken: "bas_vm", tableId: "tbl_vm", recordId: "rec_vm", fieldId: "fld_other" } });
  assert.equal((await x.f.pump("run_vm")).state, "blocked");
  assert.equal(x.calls.some(([kind]) => kind === "completed"), false);
});

test("unknown or corrupted stored payload fields fail closed", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" });
  const row = x.db.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get("run_vm");
  x.db.prepare("UPDATE vm_pmo_runs SET payload_json = ? WHERE run_id = ?")
    .run(JSON.stringify({ ...JSON.parse(row.payload_json), state: "completed" }), "run_vm");
  assert.throws(() => x.f.get("run_vm"), { code: "VM_PMO_STATE_INVALID" });
  assert.equal(x.calls.some(([kind]) => kind === "slot"), false);
});

test("preparation retries stop after a finite persisted budget", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  x.dependencies.prepareInput = async () => { const error = new Error("temporary"); error.code = "VM_PMO_PREPARE_UNAVAILABLE"; throw error; };
  await x.restart();
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const result = await x.f.pump("run_vm");
    assert.equal(result.attemptCount, attempt);
    assert.equal(result.state, attempt === 8 ? "needs_attention" : "preparing");
    x.advance(300_001);
    if (attempt === 3) await x.restart();
  }
  assert.equal((await x.f.pump("run_vm")).attemptCount, 8);
  assert.equal(x.calls.some(([kind]) => kind === "slot"), false);
});

test("corrupted persisted render evidence is rejected before artifact registration", async (t) => {
  const x = await fixture(t); await x.f.register({ taskId: "task_vm" }); x.setApproval("ready");
  await x.f.pump("run_vm");
  const row = x.db.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get("run_vm");
  const payload = JSON.parse(row.payload_json);
  payload.renderResult.artifact.full_decode_passed = false;
  x.db.prepare("UPDATE vm_pmo_runs SET state = 'rendered', payload_json = ? WHERE run_id = ?")
    .run(JSON.stringify(payload), "run_vm");
  assert.throws(() => x.f.get("run_vm"), { code: "VM_PMO_STATE_INVALID" });
});

test("an AI intent timeout reruns only the AI step in the same attempt, at most twice", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  const outcomes = ["AI_INTENT_TIMEOUT", "AI_INTENT_MISSING", "AI_INTENT_FAILED"];
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    x.calls.push([mode]);
    await onStarted({ mode, pid: 42, startedAt: new Date(x.f.get("run_vm").updatedAt).toISOString() });
    if (mode === "plan" && outcomes.length) return { status: "blocked", errorCode: outcomes.shift() };
    return mode === "plan" ? { status: "ready", planSha256: "d".repeat(64) }
      : { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
  };
  await x.restart();

  assert.equal((await x.f.pump("run_vm")).errorCode, "AI_INTENT_TIMEOUT");
  await assert.rejects(x.f.retryPlan("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" });
  const first = await x.f.retryAiIntent("run_vm");
  assert.equal(first.state, "prepared");
  assert.equal(first.planAttempt ?? 1, 1);
  assert.deepEqual(first.aiRetryHistory.map(entry => entry.errorCode), ["AI_INTENT_TIMEOUT"]);
  assert.equal((await x.f.pump("run_vm")).errorCode, "AI_INTENT_MISSING");
  assert.equal((await x.f.retryAiIntent("run_vm")).aiRetryHistory.length, 2);
  assert.equal((await x.f.pump("run_vm")).errorCode, "AI_INTENT_FAILED");
  await assert.rejects(x.f.retryAiIntent("run_vm"), { code: "VM_PMO_RETRY_LIMIT" });
  assert.equal(x.calls.filter(([kind]) => kind === "prepare").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "plan").length, 3);
  assert.equal(x.calls.filter(([kind]) => kind === "verifyRetryInput").length, 2);
  assert.equal(x.calls.filter(([kind]) => kind === "reserve").length, 1);
});

test("provider refusals rerun the AI step without using the two AI retries", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  const outcomes = ["AI_PROVIDER_FAILED", "AI_PROVIDER_FAILED", "AI_INTENT_TIMEOUT", "AI_INTENT_FAILED",
    "AI_INTENT_MISSING"];
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: new Date(x.f.get("run_vm").updatedAt).toISOString() });
    if (mode === "plan" && outcomes.length) return { status: "blocked", errorCode: outcomes.shift() };
    return mode === "plan" ? { status: "ready", planSha256: "d".repeat(64) }
      : { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
  };
  await x.restart();
  for (const expected of ["AI_PROVIDER_FAILED", "AI_PROVIDER_FAILED", "AI_INTENT_TIMEOUT", "AI_INTENT_FAILED"]) {
    assert.equal((await x.f.pump("run_vm")).errorCode, expected);
    await x.f.retryAiIntent("run_vm");
  }
  // Two provider reruns plus the two session reruns: the session allowance is now used up.
  assert.equal((await x.f.pump("run_vm")).errorCode, "AI_INTENT_MISSING");
  assert.equal(x.f.get("run_vm").aiRetryHistory.length, 4);
  await assert.rejects(x.f.retryAiIntent("run_vm"), { code: "VM_PMO_RETRY_LIMIT" });
});

test("an AI sandbox that cannot run FFmpeg reruns like a provider refusal, outside the two AI retries", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  const outcomes = ["AI_TOOLS_UNAVAILABLE", "AI_PROVIDER_FAILED", "AI_INTENT_TIMEOUT", "AI_INTENT_FAILED",
    "AI_INTENT_MISSING"];
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: new Date(x.f.get("run_vm").updatedAt).toISOString() });
    if (mode === "plan" && outcomes.length) return { status: "blocked", errorCode: outcomes.shift() };
    return mode === "plan" ? { status: "ready", planSha256: "d".repeat(64) }
      : { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
  };
  await x.restart();
  for (const expected of ["AI_TOOLS_UNAVAILABLE", "AI_PROVIDER_FAILED", "AI_INTENT_TIMEOUT", "AI_INTENT_FAILED"]) {
    assert.equal((await x.f.pump("run_vm")).errorCode, expected);
    await x.f.retryAiIntent("run_vm");
  }
  assert.equal((await x.f.pump("run_vm")).errorCode, "AI_INTENT_MISSING");
  await assert.rejects(x.f.retryAiIntent("run_vm"), { code: "VM_PMO_RETRY_LIMIT" });
});

test("AI intent rerun is refused for package plan blocks and unready approval", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  x.setPlanResult({ status: "blocked", errorCode: "INTENT_BLOCKED" });
  assert.equal((await x.f.pump("run_vm")).errorCode, "INTENT_BLOCKED");
  await assert.rejects(x.f.retryAiIntent("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" });

  const y = await fixture(t);
  await y.f.register({ taskId: "task_vm" });
  y.setApproval("ready");
  y.setPlanResult({ status: "blocked", errorCode: "AI_INTENT_TIMEOUT" });
  assert.equal((await y.f.pump("run_vm")).errorCode, "AI_INTENT_TIMEOUT");
  y.setApproval("waiting_approval");
  await assert.rejects(y.f.retryAiIntent("run_vm"), { code: "VM_PMO_RETRY_APPROVAL_NOT_READY" });
  assert.equal(y.f.get("run_vm").state, "blocked");
});

async function materialFixture(t, { ready = true, failed = true } = {}) {
  const x = await fixture(t);
  const events = [];
  let status = { status: "waiting_approval" };
  x.dependencies.bindings.status = async () => ({ ...x.binding, ...status });
  x.dependencies.materialEdges = async () => ({ materialsReady: ready, downloadFailed: failed });
  x.dependencies.onMaterialsReady = async ({ run }) => { events.push(["materials_ready", run.runId]); };
  x.dependencies.onDownloadFailed = async ({ run, slot }) => { events.push(["download_failed", slot, run.errorCode]); };
  await x.restart();
  return Object.assign(x, { events, setStatus(value) { status = value; } });
}

const APPROVED = { approvalEvidence: { applicationId: "app_vm", instanceCode: "inst_vm" } };

test("without a download-failed option a stopped approval keeps the previous waiting behavior", async (t) => {
  const x = await materialFixture(t, { ready: false, failed: false });
  await x.f.register({ taskId: "task_vm" });
  x.setStatus({ status: "needs_attention", error: { code: "VM_MEDIA_WAIT_EXPIRED" }, ...APPROVED });
  const run = await x.f.pump("run_vm");
  assert.equal(run.state, "waiting_materials");
  assert.deepEqual(x.events, []);
});

test("a stopped approved download blocks the run, records the cause and writes download failed once", async (t) => {
  const x = await materialFixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setStatus({ status: "dead_letter", error: { code: "VM_SOURCE_TIMEOUT" }, ...APPROVED });
  const run = await x.f.pump("run_vm");
  assert.equal(run.state, "blocked");
  assert.equal(run.errorCode, "VM_DOWNLOAD_FAILED");
  assert.deepEqual({ ...run.downloadFailure, failedAt: undefined }, { reason: "VM_SOURCE_TIMEOUT", approved: true,
    applicationId: "app_vm", instanceCode: "inst_vm", failedAt: undefined });
  await x.f.pump("run_vm");
  assert.deepEqual(x.events, [["download_failed", "auto", "VM_DOWNLOAD_FAILED"]]);
  assert.equal(x.attention.length, 1);
  assert.equal(x.calls.some(([name]) => ["slot", "prepare", "plan", "render"].includes(name)), false);
});

test("a rejected application is a failure that cannot take an operator source", async (t) => {
  const x = await materialFixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setStatus({ status: "rejected" });
  const run = await x.f.pump("run_vm");
  assert.equal(run.errorCode, "VM_DOWNLOAD_FAILED");
  assert.equal(run.downloadFailure.reason, "VM_APPROVAL_REJECTED");
  assert.equal(run.downloadFailure.approved, false);
  assert.throws(() => x.f.requestManualSource("run_vm", { eventId: "evt_manual" }),
    { code: "VM_PMO_MANUAL_SOURCE_NOT_ALLOWED" });
});

test("a Shadow login pause fails only after two unattended hours", async (t) => {
  const x = await materialFixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setStatus({ status: "auth_required", ...APPROVED });
  assert.equal((await x.f.pump("run_vm")).state, "waiting_materials");
  x.advance(60 * 60 * 1000);
  x.setStatus({ status: "waiting_media", ...APPROVED });
  const resumed = await x.f.pump("run_vm");
  assert.equal(resumed.authRequiredSince, undefined);
  x.setStatus({ status: "auth_required", ...APPROVED });
  x.advance(60 * 60 * 1000);
  assert.equal((await x.f.pump("run_vm")).state, "waiting_materials");
  x.advance(2 * 60 * 60 * 1000);
  const failed = await x.f.pump("run_vm");
  assert.equal(failed.errorCode, "VM_DOWNLOAD_FAILED");
  assert.equal(failed.downloadFailure.reason, "VM_AUTH_EXPIRED");
});

test("a verified VM download writes materials ready once before editing", async (t) => {
  const x = await materialFixture(t);
  x.dependencies.bindings.status = async () => ({ ...x.binding, status: "ready", acquisition: {
    receipt_path: path.join(os.tmpdir(), "receipt.json"), path: path.join(os.tmpdir(), "source.mp4"),
    sha256: "a".repeat(64), bytes: 100, duration_ms: 1000, vmid_binding: "vm_api_verified" } });
  await x.restart();
  await x.f.register({ taskId: "task_vm" });
  const run = await x.f.pump("run_vm");
  assert.equal(run.materialsReadyNotified, true);
  await x.f.pump("run_vm");
  assert.deepEqual(x.events, [["materials_ready", "run_vm"]]);
  assert.equal(x.calls.some(([name]) => name === "prepare"), true);
});

test("an approved failed run binds one verified operator source and continues the same run", async (t) => {
  const x = await materialFixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setStatus({ status: "needs_attention", error: { code: "VM_DOWNLOAD_OUTCOME_UNKNOWN" }, ...APPROVED });
  await x.f.pump("run_vm");
  const pending = x.f.requestManualSource("run_vm", { eventId: "evt_manual" });
  assert.equal(pending.manualSource.state, "pending");
  assert.equal(x.f.requestManualSource("run_vm", { eventId: "evt_manual" }).manualSource.state, "pending");
  assert.throws(() => x.f.requestManualSource("run_vm", { eventId: "evt_other" }),
    { code: "VM_PMO_MANUAL_SOURCE_NOT_ALLOWED" });
  const acquisition = { receipt_path: path.join(os.tmpdir(), "manual", "acquisition.json"),
    path: path.join(os.tmpdir(), "manual", "source.mp4"), sha256: "e".repeat(64), bytes: 100,
    duration_ms: 1000, vmid_binding: "operator_asserted", vmid: x.binding.vmid };
  assert.throws(() => x.f.completeManualSource("run_vm", { eventId: "evt_manual",
    acquisition: { ...acquisition, vmid: "000000000000000000000000" } }), { code: "VM_PMO_ACQUISITION_INVALID" });
  const accepted = x.f.completeManualSource("run_vm", { eventId: "evt_manual", acquisition });
  assert.equal(accepted.state, "ready");
  assert.equal(accepted.errorCode, null);
  assert.equal(accepted.manualSource.state, "accepted");
  assert.equal(accepted.acquisition.vmid_binding, "operator_asserted");
  await x.f.pump("run_vm");
  const prepare = x.calls.find(([name]) => name === "prepare");
  assert.equal(prepare[1].acquisition.sha256, "e".repeat(64));
  assert.deepEqual(x.events.filter(([kind]) => kind === "materials_ready"), []);
});

test("a refused operator source stays blocked and a later status edge may try again", async (t) => {
  const x = await materialFixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setStatus({ status: "dead_letter", ...APPROVED });
  await x.f.pump("run_vm");
  x.f.requestManualSource("run_vm", { eventId: "evt_manual" });
  const refused = x.f.completeManualSource("run_vm", { eventId: "evt_manual", failureCode: "VM_MANUAL_SOURCE_MISSING" });
  assert.equal(refused.state, "blocked");
  assert.deepEqual([refused.manualSource.state, refused.manualSource.reason], ["failed", "VM_MANUAL_SOURCE_MISSING"]);
  assert.equal(x.f.requestManualSource("run_vm", { eventId: "evt_second" }).manualSource.eventId, "evt_second");
  await x.restart();
  assert.equal(x.f.get("run_vm").manualSource.state, "pending");
});

test("a review on the original source cuts the root's verified original, not the parent MP4", async (t) => {
  const x = await fixture(t);
  x.origin.stageId = "review";
  x.origin.stageSnapshot.reviewRound = 1;
  x.origin.stageSnapshot.reviewParent = { runId: "run_parent", artifactId: "artifact_parent",
    deliveryId: "delivery_parent", localPath: path.join(path.dirname(x.prepared.contextPath), "parent.mp4"),
    sha256: "e".repeat(64), bytes: 256, durationMs: 1_000, reviewRound: 0 };
  const original = { path: path.join(path.dirname(x.prepared.contextPath), "original.mp4"), sha256: "a".repeat(64),
    bytes: 100, duration_ms: 1000, vmid_binding: "vm_api_verified",
    receipt_path: path.join(path.dirname(x.prepared.contextPath), "receipt.json") };
  x.origin.stageSnapshot.reviewSource = { basis: "vm_original", rootRunId: "run_parent", acquisition: original };
  x.origin.stageSnapshot.vmWorkflow.stages = { review: { enabled: true } };
  x.origin.stageSnapshot.vmContext = { vmid: "5dd7753a4723ba416403cbad", title: "课程",
    instruction: "结尾那句话没说完", statusOptionId: "opt_review" };

  const registered = await x.f.register({ taskId: "task_vm" });
  assert.deepEqual([registered.state, registered.acquisition], ["ready", original]);
  assert.equal((await x.f.pump(registered.runId)).state, "delivery_pending");
  assert.equal(x.calls.find(([name]) => name === "prepare")[1].acquisition.path, original.path);
  assert.equal(x.calls.some(([name]) => ["reserve", "reconcile", "status"].includes(name)), false);
});

test("a timed-out plan can be rerun once from the same frozen input",async t=>{
  const x=await fixture(t);
  await x.f.register({taskId:"task_vm"});x.setApproval("ready");
  let planning=0;
  x.dependencies.runOffline=async ({mode,onStarted})=>{
    x.calls.push([mode]);
    await onStarted({mode,pid:42,startedAt:new Date(1_700_000_000_000+planning*1000).toISOString()});
    if (mode === "plan" && planning++ === 0) {
      const error=new Error("step timed out");error.code="VM_PMO_RUN_TIMEOUT";throw error;
    }
    return mode === "plan" ? {status:"ready",planSha256:"d".repeat(64)}
      : {status:"rendered",planSha256:"d".repeat(64),artifact:x.artifact};
  };
  await x.restart();
  const failed=await x.f.pump("run_vm");
  assert.equal(failed.state,"needs_attention");
  assert.equal(failed.errorCode,"VM_PMO_RUN_TIMEOUT");
  // Nothing was produced, so the run owns no plan or render evidence yet.
  assert.equal(failed.planSha256,undefined);
  assert.equal(failed.renderResult,undefined);
  assert.equal(failed.artifactId,undefined);

  const retried=await x.f.retryStepTimeout("run_vm");
  assert.equal(retried.state,"prepared");
  assert.equal(retried.errorCode,null);
  assert.equal(retried.stepTimeoutRetryHistory.length,1);
  assert.equal(retried.stepTimeoutRetryHistory[0].stage,"plan");
  // The failed stage starts clean, so its start evidence is gone.
  assert.equal(retried.planStartedAt,undefined);

  assert.equal((await x.f.pump("run_vm")).state,"delivery_pending");
  // One retry per run, enforced by the persisted history.
  await assert.rejects(x.f.retryStepTimeout("run_vm"),{code:"VM_PMO_RETRY_NOT_ALLOWED"});
});

test("a timed-out render reuses the saved plan instead of replanning",async t=>{
  const x=await fixture(t);
  await x.f.register({taskId:"task_vm"});x.setApproval("ready");
  let rendering=0;
  x.dependencies.runOffline=async ({mode,onStarted})=>{
    x.calls.push([mode]);
    await onStarted({mode,pid:42,startedAt:new Date(1_700_000_000_000+rendering*1000).toISOString()});
    if (mode === "render" && rendering++ === 0) {
      const error=new Error("step timed out");error.code="VM_PMO_RUN_TIMEOUT";throw error;
    }
    return mode === "plan" ? {status:"ready",planSha256:"d".repeat(64)}
      : {status:"rendered",planSha256:"d".repeat(64),artifact:x.artifact};
  };
  await x.restart();
  const failed=await x.f.pump("run_vm");
  assert.equal(failed.errorCode,"VM_PMO_RUN_TIMEOUT");
  assert.ok(failed.planSha256,"the plan survived the render timeout");

  const retried=await x.f.retryStepTimeout("run_vm");
  assert.equal(retried.state,"planned");
  assert.equal(retried.stepTimeoutRetryHistory[0].stage,"render");
  assert.equal(retried.planSha256,failed.planSha256);
  assert.equal(retried.runnerStartedAt,undefined);
  await x.f.pump("run_vm");
  // The saved plan is reused, so planning is not repeated for the retry.
  const modes = x.calls.filter((entry) => entry[0] === "plan" || entry[0] === "render");
  assert.equal(modes.filter((entry) => entry[0] === "render").length, 2);
  assert.ok(modes.length >= 2);
});

test("a timeout retry is refused once the run produced output or already retried",async t=>{
  const x=await fixture(t);
  await x.f.register({taskId:"task_vm"});x.setApproval("ready");
  let rendering=0;
  x.dependencies.runOffline=async ({mode,onStarted})=>{
    x.calls.push([mode]);
    await onStarted({mode,pid:42,startedAt:new Date(1_700_000_000_000+rendering*1000).toISOString()});
    if (mode === "render" && rendering++ === 0) {
      const error=new Error("step timed out");error.code="VM_PMO_RUN_TIMEOUT";throw error;
    }
    return mode === "plan" ? {status:"ready",planSha256:"d".repeat(64)}
      : {status:"rendered",planSha256:"d".repeat(64),artifact:x.artifact};
  };
  await x.restart();
  await x.f.pump("run_vm");
  // Unknown runs are rejected before any state is inspected.
  await assert.rejects(x.f.retryStepTimeout("missing_run"),{code:"VM_PMO_RUN_NOT_FOUND"});
  // The first retry is allowed, and a second one is refused by its history.
  await x.f.retryStepTimeout("run_vm");
  await assert.rejects(x.f.retryStepTimeout("run_vm"),{code:"VM_PMO_RETRY_NOT_ALLOWED"});
});

test("a download that finished after an unknown outcome continues the same run with that material", async (t) => {
  const x = await fixture(t);
  // The approval queue reports an unknown outcome, so the run stops on download failed — as in production.
  const base = x.dependencies.bindings.status;
  x.dependencies.bindings.status = async (taskId) => ({ ...(await base(taskId)), status: "needs_attention",
    error: { code: "VM_DOWNLOAD_OUTCOME_UNKNOWN" }, approvalEvidence: { applicationId: "app_1", instanceCode: "inst_1" } });
  x.dependencies.materialEdges = async () => ({ downloadFailed: true });
  // Dependencies are captured when the service is created, so rebuild it with the new adapters.
  await x.restart();
  await x.f.register({ taskId: "task_vm" });
  const blocked = await x.f.pump("run_vm");
  assert.deepEqual([blocked.state, blocked.errorCode], ["blocked", "VM_DOWNLOAD_FAILED"]);
  assert.equal(blocked.downloadFailure.reason, "VM_DOWNLOAD_OUTCOME_UNKNOWN");
  assert.equal(blocked.downloadFailure.approved, true);

  // The verified material of this run: a receipt plus the file it names, as the download queue produces it.
  const material = { vmid: "5dd7753a4723ba416403cbad", receipt_path: path.join(path.dirname(x.prepared.contextPath), "receipt.json"),
    path: path.join(path.dirname(x.prepared.contextPath), "source.mp4"), sha256: "a".repeat(64), bytes: 100,
    duration_ms: 1000, width: 1920, height: 1080, vmid_binding: "vm_api_verified" };
  const resumed = await x.f.resumeDownloadedSource("run_vm", material);
  assert.deepEqual([resumed.state, resumed.acquisition], ["ready", material]);
  // The failure record stays as evidence of what happened; only the state and approval move on.
  assert.equal(resumed.errorCode, null);
  assert.equal(resumed.approvalStatus, "ready");
  assert.equal(resumed.downloadFailure.reason, "VM_DOWNLOAD_OUTCOME_UNKNOWN");
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.equal(x.calls.find(([name]) => name === "prepare")[1].acquisition.path, material.path);
  assert.equal(x.calls.filter(([name]) => name === "reserve").length, 1);
});

test("production shape: a run that stopped on download failed keeps the material it already adopted", async (t) => {
  const x = await fixture(t);
  const material = { vmid: "5dd7753a4723ba416403cbad",
    receipt_path: path.join(path.dirname(x.prepared.contextPath), "receipt.json"),
    path: path.join(path.dirname(x.prepared.contextPath), "source.mp4"), sha256: "a".repeat(64), bytes: 100,
    duration_ms: 1000, width: 1920, height: 1080, vmid_binding: "vm_api_verified" };
  const base = x.dependencies.bindings.status;
  // The queue reported the outcome as unknown after the file was already downloaded and adopted, so
  // the run ends blocked/VM_DOWNLOAD_FAILED while it still holds a verified acquisition.
  x.dependencies.bindings.status = async (taskId) => ({ ...(await base(taskId)), status: "needs_attention",
    error: { code: "VM_DOWNLOAD_OUTCOME_UNKNOWN" }, approvalEvidence: { applicationId: "app_1", instanceCode: "inst_1" } });
  x.dependencies.materialEdges = async () => ({ downloadFailed: true });
  await x.restart();
  await x.f.register({ taskId: "task_vm" });
  const blocked = await x.f.pump("run_vm");
  assert.deepEqual([blocked.state, blocked.errorCode], ["blocked", "VM_DOWNLOAD_FAILED"]);
  // Write the adopted material into the payload, as the production stop left it.
  const row = x.db.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get("run_vm");
  x.db.prepare("UPDATE vm_pmo_runs SET payload_json = ? WHERE run_id = ?").run(JSON.stringify({
    ...JSON.parse(row.payload_json), acquisition: material }), "run_vm");
  // The same material resumes the run; a different one is refused, because this run already adopted one.
  await assert.rejects(x.f.resumeDownloadedSource("run_vm", { ...material, sha256: "f".repeat(64) }),
    { code: "VM_PMO_RESUME_NOT_ALLOWED" });
  const resumed = await x.f.resumeDownloadedSource("run_vm", material);
  assert.deepEqual([resumed.state, resumed.errorCode], ["ready", null]);
  assert.deepEqual(resumed.acquisition, material);
});

test("a run stopped only because the record's status option changed continues with its adopted material", async (t) => {
  const x = await fixture(t);
  // The material was adopted, then preparation refused the record because the status had moved on.
  x.dependencies.prepareInput = async (input) => {
    x.calls.push(["prepare", input]);
    const error = new Error("VM_RECORD_STATUS_CHANGED");
    error.code = "VM_RECORD_STATUS_CHANGED";
    throw error;
  };
  await x.restart();
  x.setApproval("ready");
  await x.f.register({ taskId: "task_vm" });
  const blocked = await x.f.pump("run_vm");
  assert.deepEqual([blocked.state, blocked.errorCode], ["blocked", "VM_RECORD_STATUS_CHANGED"]);
  assert.equal(blocked.prepared, undefined);
  // Such a run always carries the earlier download failure that bound the material to an approval.
  const row = x.db.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get("run_vm");
  x.db.prepare("UPDATE vm_pmo_runs SET payload_json = ? WHERE run_id = ?").run(JSON.stringify({
    ...JSON.parse(row.payload_json),
    downloadFailure: { reason: "VM_DOWNLOAD_OUTCOME_UNKNOWN", approved: true, applicationId: "app_1",
      instanceCode: "inst_1", failedAt: "2026-11-19T02:49:07.233Z" } }), "run_vm");
  const material = { ...blocked.acquisition, vmid: "5dd7753a4723ba416403cbad" };

  // The same material is reused; a different one is refused, since this run already holds evidence.
  await assert.rejects(x.f.resumeDownloadedSource("run_vm", { ...material, sha256: "e".repeat(64) }),
    { code: "VM_PMO_RESUME_NOT_ALLOWED" });
  x.dependencies.prepareInput = async (input) => { x.calls.push(["prepare", input]); return x.prepared; };
  await x.restart();
  const resumed = await x.f.resumeDownloadedSource("run_vm", material);
  assert.deepEqual([resumed.state, resumed.errorCode], ["ready", null]);
  assert.equal(resumed.acquisition.sha256, material.sha256);
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.equal(x.calls.filter(([name]) => name === "reserve").length, 1);
});

test("resume refuses a run that already planned, rendered or used another reason", async (t) => {
  const x = await fixture(t);
  await assert.rejects(x.f.resumeDownloadedSource("run_vm", { vmid_binding: "vm_api_verified", vmid: "5dd7753a4723ba416403cbad" }),
    { code: "VM_PMO_RESUME_NOT_ALLOWED" });
  x.setApproval("ready");
  await x.f.register({ taskId: "task_vm" });
  await x.f.pump("run_vm");
  assert.equal(x.f.get("run_vm").state, "delivery_pending");
  await assert.rejects(x.f.resumeDownloadedSource("run_vm", { vmid_binding: "vm_api_verified", vmid: "5dd7753a4723ba416403cbad" }),
    { code: "VM_PMO_RESUME_NOT_ALLOWED" });
});

test("a run stopped on config drift resumes only while it holds the material it adopted", async (t) => {
  const x = await fixture(t);
  const row = () => x.db.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get("run_vm");
  const material = { vmid: "5dd7753a4723ba416403cbad",
    receipt_path: path.join(path.dirname(x.prepared.contextPath), "receipt.json"),
    path: path.join(path.dirname(x.prepared.contextPath), "source.mp4"), sha256: "a".repeat(64), bytes: 100,
    duration_ms: 1000, width: 1920, height: 1080, vmid_binding: "vm_api_verified" };
  const stop = (payload, errorCode) => {
    x.db.prepare("UPDATE vm_pmo_runs SET state = 'blocked', error_code = ?, payload_json = ? WHERE run_id = ?")
      .run(errorCode, JSON.stringify(payload), "run_vm");
  };
  await x.f.register({ taskId: "task_vm" });
  const payload = JSON.parse(row().payload_json);
  // Without an adopted material the drift is not resumable: nothing proves which video this run owns.
  stop(payload, "VM_PMO_CONFIG_CHANGED");
  await assert.rejects(x.f.resumeDownloadedSource("run_vm", material), { code: "VM_PMO_RESUME_NOT_ALLOWED" });
  stop({ ...payload, acquisition: material }, "VM_PMO_CONFIG_CHANGED");
  const resumed = await x.f.resumeDownloadedSource("run_vm", material);
  assert.deepEqual([resumed.state, resumed.errorCode], ["ready", null]);
  assert.deepEqual(resumed.acquisition, material);
});

test("a rule mismatch can be replanned from the same input without another download", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  x.setPlanResult({ status: "blocked", errorCode: "INTENT_RULE_MISMATCH" });
  const blocked = await x.f.pump("run_vm");
  assert.deepEqual([blocked.state, blocked.errorCode], ["blocked", "INTENT_RULE_MISMATCH"]);
  assert.equal(blocked.prepared !== undefined && blocked.planSha256 === undefined, true);
  // The package was fixed; the same run replans from its frozen input, and no new approval is taken.
  x.setPlanResult({ status: "ready", planSha256: "d".repeat(64) });
  const queued = await x.f.retryPlan("run_vm");
  assert.deepEqual([queued.state, queued.errorCode], ["ready", null]);
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.equal(x.calls.filter(([name]) => name === "reserve").length, 1);
  assert.equal(x.calls.filter(([name]) => name === "plan").length, 2);
});

test("an AI intent that blocked itself can be replanned and is recorded in the retry history", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  // e.g. an evidence command the sandbox refused; the AI stopped and wrote a blocked intent.
  x.setPlanResult({ status: "blocked", errorCode: "INTENT_BLOCKED" });
  const blocked = await x.f.pump("run_vm");
  assert.deepEqual([blocked.state, blocked.errorCode], ["blocked", "INTENT_BLOCKED"]);
  x.setPlanResult({ status: "ready", planSha256: "d".repeat(64) });
  const queued = await x.f.retryPlan("run_vm");
  assert.deepEqual([queued.state, queued.errorCode], ["ready", null]);
  assert.deepEqual(queued.retryHistory.map(entry => entry.errorCode), ["INTENT_BLOCKED"]);
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.equal(x.calls.filter(([name]) => name === "reserve").length, 1);
  assert.equal(x.calls.filter(([name]) => name === "plan").length, 2);
});

test("a QA stop reruns only QA once on the same MP4 and keeps the first render start", async (t) => {
  for (const [stop, state] of [["QA_REPORT_INVALID", "needs_attention"], ["VM_PMO_QA_FAILED", "blocked"],
    ["VM_PMO_QA_BLOCKED", "blocked"]]) {
    const x = await fixture(t);
    await x.f.register({ taskId: "task_vm" });
    x.setApproval("ready");
    let qaRuns = 0;
    x.dependencies.archiveQa = async ({ run }) => { x.calls.push(["archiveQa", run.runId]); };
    x.dependencies.runOffline = async ({ mode, onStarted }) => {
      x.calls.push([mode]);
      await onStarted({ mode, pid: 42, startedAt: new Date(1_700_000_000_000 + x.calls.length * 1000).toISOString() });
      if (mode === "plan") return { status: "ready", planSha256: "d".repeat(64) };
      if (mode === "render") {
        if (stop === "VM_PMO_QA_FAILED") return { status: "failed", errorCode: stop };
        if (stop === "VM_PMO_QA_BLOCKED") return { status: "blocked", errorCode: stop };
        const error = new Error(stop); error.code = stop; throw error;
      }
      qaRuns += 1;
      return { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
    };
    await x.restart();
    const stopped = await x.f.pump("run_vm");
    assert.deepEqual([stopped.state, stopped.errorCode], [state, stop]);
    assert.ok(stopped.runnerStartedAt);

    x.setApproval("waiting_approval");
    await assert.rejects(x.f.retryQa("run_vm"), { code: "VM_PMO_RETRY_APPROVAL_NOT_READY" });
    assert.equal(x.calls.filter(([kind]) => kind === "archiveQa").length, 0);
    x.setApproval("ready");

    const queued = await x.f.retryQa("run_vm");
    assert.equal(queued.state, "planned");
    assert.deepEqual(queued.qaRetryHistory.map(entry => [entry.errorCode, entry.runnerStartedAt]),
      [[stop, stopped.runnerStartedAt]]);
    assert.equal((await x.f.pump("run_vm")).state, "delivery_pending", stop);
    const done = x.f.get("run_vm");
    assert.equal(done.runnerStartedAt, stopped.runnerStartedAt);
    assert.ok(done.qaRetryStartedAt);
    assert.equal(qaRuns, 1);
    assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
    assert.equal(x.calls.filter(([kind]) => kind === "plan").length, 1);
    assert.equal(x.calls.filter(([kind]) => kind === "archiveQa").length, 1);
    await assert.rejects(x.f.retryQa("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" });
  }
});

/** A run whose render step fails with `codes` in turn (null = rendered), with the repair loop on. */
async function repairFixture(t, { codes, budget = { totalMs: 3 * 60 * 60 * 1000, sessions: 8 }, prepared = "packet" }) {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  const repairs = [];
  let renders = 0;
  x.dependencies.repairBudget = budget;
  x.dependencies.prepareRepair = async (input) => {
    repairs.push(input);
    if (prepared === null) return null;
    return { packetPath: path.join(os.tmpdir(), `packet-${input.round}.json`),
      previousIntentPath: path.join(os.tmpdir(), `intent-${input.round}.json`),
      cutEvidenceManifest: path.join(os.tmpdir(), `cuts-${input.round}.json`) };
  };
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    x.calls.push([mode]);
    await onStarted({ mode, pid: 42, startedAt: new Date(1_700_000_000_000 + x.calls.length * 1000).toISOString() });
    if (mode === "plan") return { status: "ready", planSha256: "d".repeat(64) };
    const code = codes[renders++] ?? null;
    return code ? { status: "failed", errorCode: code }
      : { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
  };
  await x.restart();
  return { x, repairs };
}

test("a failed QA goes back to the planning AI with a repair packet and the repaired round is delivered", async (t) => {
  const { x, repairs } = await repairFixture(t, { codes: ["VM_PMO_QA_FAILED"] });
  const requeued = await x.f.pump("run_vm");
  assert.deepEqual([requeued.state, requeued.errorCode], ["prepared", null]);
  assert.equal(repairs.length, 1);
  assert.deepEqual([repairs[0].round, repairs[0].stage, repairs[0].errorCode], [2, "qa", "VM_PMO_QA_FAILED"]);
  assert.deepEqual(requeued.repairPending, { round: 2, stage: "qa", errorCode: "VM_PMO_QA_FAILED", sessionIndex: 1,
    packetPath: path.join(os.tmpdir(), "packet-2.json"), previousIntentPath: path.join(os.tmpdir(), "intent-2.json"),
    cutEvidenceManifest: path.join(os.tmpdir(), "cuts-2.json") });
  // The first round's plan and render outcomes are gone; its planning session is recorded.
  for (const key of ["planStartedAt", "planSha256", "runnerStartedAt", "renderResult"])
    assert.equal(requeued[key], undefined, key);
  assert.deepEqual(requeued.repairHistory.map((entry) => [entry.round, entry.stage, entry.errorCode, entry.outcome,
    entry.charged]), [[1, "plan", null, "completed", true]]);

  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  const done = x.f.get("run_vm");
  assert.deepEqual(done.repairHistory.map((entry) => [entry.round, entry.stage, entry.errorCode]),
    [[1, "plan", null], [2, "qa", "VM_PMO_QA_FAILED"]]);
  assert.equal(x.calls.filter(([kind]) => kind === "plan").length, 2);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 2);
  assert.equal(x.calls.filter(([kind]) => kind === "prepare").length, 1, "a repair never re-prepares the input");
});

test("a hard stop, a run that is not AI intent and a spent budget still stop for a person", async (t) => {
  const hard = await repairFixture(t, { codes: ["VM_APPROVAL_REJECTED"] });
  const stopped = await hard.x.f.pump("run_vm");
  assert.deepEqual([stopped.state, stopped.errorCode], ["blocked", "VM_APPROVAL_REJECTED"]);
  assert.equal(hard.repairs.length, 0);

  const rule = await repairFixture(t, { codes: ["VM_PMO_QA_FAILED"], prepared: null });
  const ruleStopped = await rule.x.f.pump("run_vm");
  assert.deepEqual([ruleStopped.state, ruleStopped.errorCode], ["blocked", "VM_PMO_QA_FAILED"]);
  assert.equal(rule.repairs.length, 1);
  assert.equal(ruleStopped.repairPending, undefined);

  // One session allowed: the first planning session spends it.
  const spent = await repairFixture(t, { codes: ["VM_PMO_QA_FAILED"], budget: { totalMs: 3 * 60 * 60 * 1000, sessions: 1 } });
  const spentStopped = await spent.x.f.pump("run_vm");
  assert.deepEqual([spentStopped.state, spentStopped.errorCode], ["blocked", "VM_PMO_QA_FAILED"]);
  assert.equal(spent.repairs.length, 0);
});

test("a spent budget delivers the best archived round through normal delivery, or stops when there is none", async (t) => {
  const spent = { totalMs: 3 * 60 * 60 * 1000, sessions: 1 };
  const best = { round: 1, planSha256: "d".repeat(64), qaSha256: "e".repeat(64) };
  const { x } = await repairFixture(t, { codes: ["VM_PMO_QA_FAILED"], budget: spent });
  const asked = [];
  x.dependencies.deliverBestRound = async (input) => {
    asked.push(input);
    return { ...best, renderResult: { status: "rendered", planSha256: best.planSha256, artifact: x.artifact } };
  };
  await x.restart();
  const delivered = await x.f.pump("run_vm");
  assert.deepEqual([delivered.state, delivered.errorCode], ["delivery_pending", null]);
  assert.deepEqual(delivered.repairDelivery, best);
  assert.equal(delivered.planSha256, best.planSha256);
  assert.deepEqual([asked.length, asked[0].round, asked[0].stage, asked[0].errorCode], [1, 1, "qa", "VM_PMO_QA_FAILED"]);
  assert.equal(asked[0].decision.next, "deliver_best");
  assert.equal(x.calls.filter(([kind]) => kind === "artifact").length, 1);

  // No usable round: stop for a person, exactly as before.
  const none = await repairFixture(t, { codes: ["VM_PMO_QA_FAILED"], budget: spent });
  none.x.dependencies.deliverBestRound = async () => null;
  await none.x.restart();
  const stopped = await none.x.f.pump("run_vm");
  assert.deepEqual([stopped.state, stopped.errorCode], ["blocked", "VM_PMO_QA_FAILED"]);
  assert.equal(stopped.repairDelivery, undefined);

  // A planning failure has no render to deliver under; the hook is not asked.
  const plan = await repairFixture(t, { codes: [], budget: spent });
  let planAsked = 0;
  plan.x.dependencies.deliverBestRound = async () => { planAsked += 1; return null; };
  plan.x.setPlanResult({ status: "blocked", errorCode: "INTENT_RULE_MISMATCH" });
  plan.x.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: new Date(1_700_000_000_000).toISOString() });
    return { status: "blocked", errorCode: "INTENT_RULE_MISMATCH" };
  };
  await plan.x.restart();
  const planStopped = await plan.x.f.pump("run_vm");
  assert.deepEqual([planStopped.state, planStopped.errorCode], ["blocked", "INTENT_RULE_MISMATCH"]);
  assert.equal(planAsked, 0);
});

test("a QA rerun is allowed once, waits on the switch, and not for other stops", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  x.dependencies.archiveQa = async () => {};
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: new Date(1_700_000_000_000).toISOString() });
    return mode === "plan" ? { status: "ready", planSha256: "d".repeat(64) }
      : { status: "failed", errorCode: "VM_PMO_QA_FAILED" };
  };
  await x.restart();
  assert.equal((await x.f.pump("run_vm")).errorCode, "VM_PMO_QA_FAILED");
  await x.f.retryQa("run_vm");
  // The queued rerun waits while automatic execution is off.
  x.setCanExecute(async () => false);
  assert.equal((await x.f.pump("run_vm")).state, "planned");
  x.setCanExecute(async () => true);
  assert.equal((await x.f.pump("run_vm")).errorCode, "VM_PMO_QA_FAILED");
  await assert.rejects(x.f.retryQa("run_vm"), { code: "VM_PMO_RETRY_LIMIT" });

  const y = await fixture(t);
  await y.f.register({ taskId: "task_vm" });
  y.setApproval("ready");
  y.setPlanResult({ status: "blocked", errorCode: "INTENT_BLOCKED" });
  assert.equal((await y.f.pump("run_vm")).errorCode, "INTENT_BLOCKED");
  await assert.rejects(y.f.retryQa("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" });
});

test("an AI picture review stop reruns only the review, twice at most, keeping the render start", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  const reviews = [];
  let next = "QA_REVIEW_TIMEOUT";
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    x.calls.push([mode]);
    await onStarted({ mode, pid: 42, startedAt: new Date(1_700_000_000_000 + x.calls.length * 1000).toISOString() });
    if (mode === "plan") return { status: "ready", planSha256: "d".repeat(64) };
    if (mode === "qa-review") reviews.push(next);
    return next ? { status: "blocked", errorCode: next }
      : { status: "rendered", planSha256: "d".repeat(64), artifact: x.artifact };
  };
  await x.restart();
  const stopped = await x.f.pump("run_vm");
  assert.deepEqual([stopped.state, stopped.errorCode], ["blocked", "QA_REVIEW_TIMEOUT"]);
  // A review stop is not a QA stop: QA itself is not rerun for it.
  await assert.rejects(x.f.retryQa("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" });

  next = "QA_REVIEW_INVALID";
  const queued = await x.f.retryQaReview("run_vm");
  assert.deepEqual([queued.state, queued.runnerStartedAt], ["planned", stopped.runnerStartedAt]);
  assert.equal(queued.qaReviewStartedAt, undefined);
  const again = await x.f.pump("run_vm");
  assert.deepEqual([again.state, again.errorCode], ["blocked", "QA_REVIEW_INVALID"]);
  assert.ok(again.qaReviewStartedAt);
  assert.equal(again.runnerStartedAt, stopped.runnerStartedAt);

  next = null;
  await x.f.retryQaReview("run_vm");
  // The queued rerun waits while automatic execution is off, like any step that has not started.
  x.setCanExecute(async () => false);
  assert.equal((await x.f.pump("run_vm")).state, "planned");
  x.setCanExecute(async () => true);
  assert.equal((await x.f.pump("run_vm")).state, "delivery_pending");
  assert.deepEqual(reviews, ["QA_REVIEW_INVALID", null]);
  assert.deepEqual(x.f.get("run_vm").qaReviewRetryHistory.map(entry => entry.errorCode),
    ["QA_REVIEW_TIMEOUT", "QA_REVIEW_INVALID"]);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 1);
  assert.equal(x.calls.filter(([kind]) => kind === "plan").length, 1);
});

test("an AI picture review rerun stops at its limit and is not offered for other review stops", async (t) => {
  const x = await fixture(t);
  await x.f.register({ taskId: "task_vm" });
  x.setApproval("ready");
  let code = "QA_REVIEW_MISSING";
  x.dependencies.runOffline = async ({ mode, onStarted }) => {
    await onStarted({ mode, pid: 42, startedAt: new Date(1_700_000_000_000).toISOString() });
    return mode === "plan" ? { status: "ready", planSha256: "d".repeat(64) } : { status: "blocked", errorCode: code };
  };
  await x.restart();
  await x.f.pump("run_vm");
  x.setApproval("waiting_approval");
  await assert.rejects(x.f.retryQaReview("run_vm"), { code: "VM_PMO_RETRY_APPROVAL_NOT_READY" });
  x.setApproval("ready");
  await x.f.retryQaReview("run_vm");
  await x.f.pump("run_vm");
  await x.f.retryQaReview("run_vm");
  assert.equal((await x.f.pump("run_vm")).errorCode, "QA_REVIEW_MISSING");
  await assert.rejects(x.f.retryQaReview("run_vm"), { code: "VM_PMO_RETRY_LIMIT" });

  for (const stop of ["QA_REVIEW_SCOPE_VIOLATION", "QA_REVIEW_BLOCKED", "VM_PMO_QA_REVIEW_DEFECT"]) {
    const y = await fixture(t);
    await y.f.register({ taskId: "task_vm" });
    y.setApproval("ready");
    code = stop;
    y.dependencies.runOffline = x.dependencies.runOffline;
    await y.restart();
    assert.equal((await y.f.pump("run_vm")).errorCode, stop);
    await assert.rejects(y.f.retryQaReview("run_vm"), { code: "VM_PMO_RETRY_NOT_ALLOWED" }, stop);
  }
});

/** Two tasks in one database, so a scheduler pass has more than one eligible run to pick up. */
async function pairingFixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "vm-pmo-orchestrator-pair-"));
  const db = new DatabaseSync(path.join(directory, "runs.sqlite"));
  let now = 1_700_000_000_000;
  const ids = ["a", "b"];
  const tasks = Object.fromEntries(ids.map(k => [`task_${k}`, { id: `task_${k}`, status: "todo",
    archivedAt: null, labels: ["feishu"] }]));
  const origins = Object.fromEntries(ids.map(k => [`task_${k}`, { source: "feishu-base",
    packageSource: "subject-config", eventId: `evt_${k}`, baseToken: `bas_${k}`, tableId: `tbl_${k}`,
    recordId: `rec_${k}`, subjectKey: `bas_${k}:tbl_${k}`, configVersion: 4, stageId: "initial",
    packageAlias: "auto-cut-slicing", executionMode: "manual",
    stageSnapshot: { vmWorkflow: { fields: { outputAttachmentFieldId: "fld_output" } } } }]));
  const snapshots = Object.fromEntries(ids.map(k => [`task_${k}`, { packageAlias: "auto-cut-slicing",
    packageRevision: 2, workflowTemplate: { id: "vm_pmo_review_video", version: 1 } }]));
  const database = { get database() { return db; }, getTask: id => tasks[id],
    getFeishuTaskOrigin: id => origins[id], getFeishuTaskPackageSnapshot: id => snapshots[id] };
  const bindingFor = id => ({ taskId: id, runId: `run_${id.slice(-1)}`, vmid: "5dd7753a4723ba416403cbad",
    approvalJobId: `job_${id}` });
  const acquisitionFor = () => ({ receipt_path: path.join(directory, "receipt.json"),
    path: path.join(directory, "source.mp4"), sha256: "a".repeat(64), bytes: 100, duration_ms: 1000,
    vmid_binding: "vm_api_verified" });
  const artifact = { kind: "review_mp4", path: path.join(directory, "review.mp4"),
    sha256: "c".repeat(64), bytes: 200, duration_ms: 1000, width: 1920, height: 1080, fps: 25,
    has_audio: true, full_decode_passed: true };
  const deliveryJobs = new Map();
  let holdInitialMaterials = null;
  const dependencies = {
    database, now: () => now,
    bindings: {
      reserve: async taskId => bindingFor(taskId),
      reconcile: async taskId => bindingFor(taskId),
      status: async taskId => ({ ...bindingFor(taskId), status: "ready", acquisition: acquisitionFor() }),
    },
    canExecute: async () => true,
    verifyRetryInput: async () => {},
    validateSavedPlan: async () => ({ status: "ready", planSha256: "d".repeat(64) }),
    acquireSlot: async () => ({ release: async () => {} }),
    prepareInput: async ({ run }) => ({ contextPath: path.join(directory, `${run.runId}.json`),
      inputSha256: "b".repeat(64), outputFilename: `${run.runId}.mp4`,
      runnerOptions: { contextPath: path.join(directory, `${run.runId}.json`), packageRoot: directory,
        pythonPath: path.join(directory, "python.exe") } }),
    runOffline: async ({ mode, onStarted }) => {
      await onStarted({ mode, pid: 42, startedAt: new Date(now).toISOString() });
      return mode === "plan" ? { status: "ready", planSha256: "d".repeat(64) }
        : { status: "rendered", planSha256: "d".repeat(64), artifact };
    },
    recoverOffline: async () => null,
    registerArtifact: async ({ run }) => ({ artifactId: `artifact_${run.runId}` }),
    delivery: {
      enqueue: async input => { deliveryJobs.set(input.runId, {
        runId: input.runId, taskId: input.taskId, artifactId: input.artifactId, state: "upload_pending",
        target: { baseToken: input.taskId === "task_a" ? "bas_a" : "bas_b",
          tableId: input.taskId === "task_a" ? "tbl_a" : "tbl_b", recordId: input.taskId === "task_a" ? "rec_a" : "rec_b",
          fieldId: "fld_output" } }); return deliveryJobs.get(input.runId); },
      get: runId => deliveryJobs.get(runId),
    },
    onRunStarted: async () => {}, onCompleted: async () => {}, onAttention: async () => {},
    // Run A is held inside the same long step a real run spends minutes on (approval, then the AI session).
    materialEdges: async ({ run }) => { if (run.taskId === "task_a" && holdInitialMaterials) await holdInitialMaterials; return {}; },
  };
  const service = createVmPmoOrchestrator(dependencies);
  t.after(async () => { await service.close(); db.close(); await rm(directory, { recursive: true, force: true }); });
  return { service,
    hold() { let release; holdInitialMaterials = new Promise(r => { release = r; });
      return { release: async () => { holdInitialMaterials = null; await release(); } }; },
    advance(ms) { now += ms; } };
}

test("a run registered while an earlier one is stuck in a long step is still picked up", async (t) => {
  const x = await pairingFixture(t);
  const hold = x.hold();
  await x.service.register({ taskId: "task_a" });
  x.advance(19_000);
  // This is the real sequence: the scheduler was already draining run A when the second draft
  // arrived, so the next tick must not wait for A (a 25-minute AI session) before touching B.
  const stuck = x.service.wake();
  try {
    await new Promise(r => setTimeout(r, 50));
    assert.equal(x.service.get("run_a").state, "waiting_materials");
    const second = await x.service.register({ taskId: "task_b" });
    assert.ok(second.createdAt > x.service.get("run_a").createdAt);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && x.service.get("run_b").state === "waiting_materials") {
      // A scheduler tick never awaits a pass: the pass for the stuck run may last minutes.
      void x.service.wake().catch(() => {});
      await new Promise(r => setTimeout(r, 20));
    }
    assert.notEqual(x.service.get("run_b").state, "waiting_materials",
      "the second run was still waiting for the first one to finish");
    assert.equal(x.service.get("run_a").state, "waiting_materials");
    assert.equal(x.service.get("run_a").attemptCount, 0, "run A was disturbed while held");
  } finally { await hold.release(); }
  await stuck;
});

test("one eligible run does not hold up another in the same pass", async (t) => {
  const x = await pairingFixture(t);
  await x.service.register({ taskId: "task_a" });
  x.advance(19_000);
  await x.service.register({ taskId: "task_b" });
  const hold = x.hold();
  const pass = x.service.wake();
  try {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && x.service.get("run_b").state === "waiting_materials") {
      await new Promise(r => setTimeout(r, 20));
    }
    assert.notEqual(x.service.get("run_b").state, "waiting_materials");
    assert.equal(x.service.get("run_a").state, "waiting_materials");
  } finally { await hold.release(); }
  await pass;
});

test("a repair round still starts after the first render moved the task to in_progress", async (t) => {
  const { x, repairs } = await repairFixture(t, { codes: ["VM_PMO_QA_FAILED"] });
  // Production: the runtime marks the task in_progress when the render starts, and a requeue
  // (unlike a stop) leaves it there while runnerStartedAt is cleared.
  x.dependencies.onRunStarted = async ({ run }) => {
    x.calls.push(["processing", run.runnerStartedAt]);
    x.task.status = "in_progress";
  };
  await x.restart();
  const requeued = await x.f.pump("run_vm");
  assert.deepEqual([requeued.state, requeued.errorCode], ["prepared", null]);
  assert.equal(requeued.runnerStartedAt, undefined);
  assert.equal(x.task.status, "in_progress");
  assert.equal(repairs.length, 1);

  const done = await x.f.pump("run_vm");
  assert.deepEqual([done.state, done.errorCode], ["delivery_pending", null]);
  assert.deepEqual(x.f.get("run_vm").repairHistory.map((entry) => [entry.round, entry.stage, entry.errorCode]),
    [[1, "plan", null], [2, "qa", "VM_PMO_QA_FAILED"]]);
  assert.equal(x.calls.filter(([kind]) => kind === "plan").length, 2);
  assert.equal(x.calls.filter(([kind]) => kind === "render").length, 2);
});
