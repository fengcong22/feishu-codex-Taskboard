import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { createVmApprovalStore } from "../server/vm-approval-store.mjs";
import { vmApprovalJobIdForTaskRun } from "../server/vm-approval-workflow.mjs";
import { createVmDownloadMetadata, createVmDownloadNotifier } from "../server/vm-download-notifier.mjs";
import { createVmDownloadService } from "../server/vm-download-service.mjs";
import { prepareVmSource } from "../server/vm-source-adapter.mjs";
import { VmSourceError } from "../server/vm-source-transfer.mjs";

const vmid = "678465c3d94605d24bb9361a";
const second = "678465c3d94605d24bb9361b";
const identity = { name: "Fixture", user_id: "fixture-user", open_id: "ou_fixture", enterprise_email: "fixture@example.test", departments: ["dept"] };
const day = 86400000;
async function fixture(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vm-service-"));
  let time = 1000000000;
  let account = identity;
  let status = "connected";
  let expiresAt = null;
  let service;
  let db;
  let store;
  let firstStart = true;
  const client = options.client ?? {};
  const session = {
    snapshot: () => ({ status, account: account ? { name: account.name, userId: account.user_id } : null, expiresAt, expirySource: expiresAt === null ? "unknown" : "token", lastCheckedAt: time, errorCode: null, automaticRefreshSupported: false, crossDeviceAuthorizationSupported: false }),
    identity: () => account,
    client: () => status === "connected" ? client : null,
    check: async () => {}, beginLogin: async () => ({ loginUrl: "https://shadow.yangcong345.com/fixture", session: session.snapshot() }),
    disconnect: async () => { account = null; status = "disconnected"; }, close: async () => {},
    requireLogin: async () => { status = "auth_required"; },
  };
  function start(extra = {}) {
    db = new DatabaseSync(path.join(dir, "metadata.sqlite"));
    store = createVmApprovalStore({ file: path.join(dir, "queue.sqlite"), now: () => time });
    const metadata = createVmDownloadMetadata({ database: db, now: () => time });
    if (firstStart && options.savedSettings) metadata.write("settings", options.savedSettings);
    if (firstStart && options.savedSettingsVersion !== undefined) metadata.write("settings-version", options.savedSettingsVersion);
    firstStart = false;
    service = createVmDownloadService({ store, metadata: createVmDownloadMetadata({ database: db, now: () => time }),
      session, now: () => time, defaultOutputRoot: dir, notifier: { available: () => false }, ...options, ...extra });
    return service;
  }
  start();
  t.after(async () => { await service.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, get service() { return service; }, get store() { return store; }, session,
    advance: (ms) => { time += ms; }, account: (value) => { account = value; }, status: (value) => { status = value; },
    expiresIn: (ms) => { expiresAt = ms === null ? null : time + ms; },
    async restart(extra) { await service.close(); db.close(); return start(extra); },
    input: (vmids = [vmid]) => ({ vmids, department: "动画组", reason: "切片剪辑", outputRoot: dir }),
    update(id, mutate) { const claim = store.claim(id); const job = claim.job; mutate(job); return store.save(id, claim.leaseToken, job); },
  };
}

test("batch validates every input before enqueue; exact requests reuse persistent jobs and settings", async (t) => {
  const f = await fixture(t);
  assert.throws(() => f.service.enqueue(f.input([vmid, "bad"])), { code: "VM_APPROVAL_REQUEST_INVALID" });
  assert.equal(f.store.list().length, 0);
  assert.throws(() => f.service.enqueue(f.input(Array(51).fill(vmid))), { code: "VM_DOWNLOAD_BATCH_INVALID" });
  assert.throws(() => f.service.enqueue({ ...f.input(), allowed_origins: ["https://untrusted.test"] }));
  const jobs = f.service.enqueue(f.input([vmid, second])).jobs;
  assert.equal(jobs.length, 2);
  assert.equal(f.service.enqueue(f.input()).jobs[0].id, jobs[0].id);
  f.service.updateSettings({ outputRoot: f.dir, department: "动画组", reason: "切片剪辑", notificationsEnabled: false });
  await f.restart();
  assert.equal(f.service.snapshot().jobs.length, 2);
  assert.equal(f.service.snapshot().settings.notificationsEnabled, false);
  assert.equal(f.service.enqueue(f.input()).jobs[0].id, jobs[0].id);
});

test("a new task run queues its own approval when an identical approved request belongs to a disconnected session", async (t) => {
  const f = await fixture(t);
  const previous = f.service.enqueue(f.input()).jobs[0];
  f.update(previous.id, job => { job.status = "ready"; });
  f.status("disconnected");
  f.account(null);
  const scope = { taskId: "task-new", runId: "run-new" };
  assert.throws(() => f.service.enqueue(f.input()), { code: "VM_APPLICANT_CHANGED" });

  const current = f.service.enqueueForTask(f.input(), scope).jobs[0];

  assert.equal(current.id, vmApprovalJobIdForTaskRun(scope.taskId, scope.runId));
  assert.notEqual(current.id, previous.id);
  assert.equal(current.status, "queued");
  assert.equal(f.service.enqueueForTask(f.input(), scope).jobs[0].id, current.id);
  assert.equal(f.store.get(previous.id).status, "ready");
});

test("saved plugin input default follows the installation when its drive changes", async (t) => {
  const initialInput = path.join(os.tmpdir(), "taskboard-install-a", "input");
  const movedInput = path.join(os.tmpdir(), "taskboard-install-b", "input");
  const f = await fixture(t, { defaultOutputRoot: initialInput });
  const settings = { outputRoot: initialInput, department: "动画组", reason: "切片剪辑", notificationsEnabled: true };

  assert.equal(f.service.snapshot().settings.outputRoot, initialInput);
  f.service.updateSettings(settings);
  await f.restart({ defaultOutputRoot: movedInput });

  assert.equal(f.service.snapshot().settings.outputRoot, movedInput);
});

test("previous desktop default migrates to plugin input while custom directories remain unchanged", async (t) => {
  const pluginInput = path.join(os.tmpdir(), "taskboard-install", "input");
  const customDirectory = path.join(os.tmpdir(), "vm-custom-downloads");
  const f = await fixture(t, { defaultOutputRoot: pluginInput, savedSettings: {
    outputRoot: path.join(os.homedir(), "Desktop"), department: "动画组", reason: "切片剪辑", notificationsEnabled: true,
  }, savedSettingsVersion: 0 });

  assert.equal(f.service.snapshot().settings.outputRoot, pluginInput);
  await f.restart({ defaultOutputRoot: path.join(os.tmpdir(), "taskboard-install-moved", "input") });
  assert.equal(f.service.snapshot().settings.outputRoot, path.join(os.tmpdir(), "taskboard-install-moved", "input"));

  f.service.updateSettings({ outputRoot: customDirectory, department: "动画组", reason: "切片剪辑", notificationsEnabled: true });
  await f.restart({ defaultOutputRoot: path.join(os.tmpdir(), "taskboard-install-moved-again", "input") });
  assert.equal(f.service.snapshot().settings.outputRoot, customDirectory);
});

test("a desktop directory saved as a custom path is not migrated on restart", async (t) => {
  const desktop = path.join(os.homedir(), "Desktop");
  const f = await fixture(t, { defaultOutputRoot: path.join(os.tmpdir(), "taskboard-install", "input"),
    savedSettings: { outputRoot: desktop, department: "动画组", reason: "切片剪辑", notificationsEnabled: true },
    savedSettingsVersion: 1 });

  assert.equal(f.service.snapshot().settings.outputRoot, desktop);
  await f.restart({ defaultOutputRoot: path.join(os.tmpdir(), "taskboard-install-moved", "input") });
  assert.equal(f.service.snapshot().settings.outputRoot, desktop);
});

test("internal requestFor freezes the same server policy used by enqueue", async (t) => {
  const f = await fixture(t);
  const input = { vmid, department: "动画组", reason: "切片剪辑", outputRoot: f.dir };
  const request = f.service.requestFor(input);
  assert.deepEqual(request, {
    schema_version: 1, vmid, department: input.department, reason: input.reason,
    output_root: f.dir, allowed_origins: ["https://vm-resource.yangcong345.com"], private_endpoints: [],
  });
  assert.equal(f.store.list().length, 0);
  assert.throws(() => f.service.requestFor({ ...input, allowed_origins: ["https://other.example"] }),
    { code: "VM_DOWNLOAD_INPUT_INVALID" });
  const queued = f.service.enqueue({ vmids: [vmid], department: input.department, reason: input.reason, outputRoot: input.outputRoot }).jobs[0];
  assert.deepEqual(f.store.get(queued.id).request, request);
});

test("internal exact lookup reconciles a job without exposing its request policy", async (t) => {
  const f = await fixture(t);
  const created = f.service.enqueue(f.input()).jobs[0];
  const fingerprint = f.store.get(created.id).request_fingerprint;
  const found = f.service.lookupExact({ requestFingerprint: fingerprint });
  assert.equal(found.id, created.id);
  assert.equal(found.requestFingerprint, fingerprint);
  assert.equal(found.vmid, vmid);
  assert.equal(f.service.lookupExact({ requestFingerprint: "a".repeat(64) }), null);
  assert.equal(f.service.lookupExact({ requestFingerprint: fingerprint, jobId: "vm-other" }), null);
  assert.throws(() => f.service.lookupExact({ requestFingerprint: "invalid" }), { code: "VM_DOWNLOAD_INPUT_INVALID" });
  assert.equal(Object.hasOwn(f.service.snapshot().jobs[0], "requestFingerprint"), false);
  assert.doesNotMatch(JSON.stringify(found), /allowed_origins|private_endpoints/iu);
  await f.restart();
  assert.equal(f.service.lookupExact({ requestFingerprint: fingerprint, jobId: created.id }).id, created.id);
});

test("queue deletion removes settled rows, keeps task lookup intact, and requeues a reused request", async (t) => {
  const f = await fixture(t);
  const ready = f.service.enqueue(f.input()).jobs[0];
  f.update(ready.id, (job) => { job.status = "ready"; });
  assert.equal(f.service.cleanup([ready.id]).removedCount, 1);
  assert.deepEqual(f.service.snapshot().jobs, []);
  assert.equal(f.service.lookupExact({ requestFingerprint: f.store.get(ready.id).request_fingerprint, jobId: ready.id }).status, "ready");

  const reused = f.service.enqueue(f.input()).jobs[0];
  assert.equal(reused.id, ready.id);
  assert.equal(f.service.snapshot().jobs.length, 1);
  assert.equal(f.store.get(ready.id).queue_removed_at, undefined);
  assert.equal(f.service.cleanup([ready.id]).removedCount, 1);
  assert.deepEqual(f.service.snapshot().jobs, []);
  assert.throws(() => f.service.cleanup([]), { code: "VM_DOWNLOAD_INPUT_INVALID" });
});

test("needs-attention rows can be removed from the queue without losing approval evidence", async (t) => {
  const f = await fixture(t);
  const attention = f.service.enqueue(f.input()).jobs[0];
  f.update(attention.id, (job) => {
    job.status = "needs_attention";
    job.last_error = "VM_API_TIMEOUT";
    job.queue_hidden_at = 1;
  });

  assert.equal(f.service.snapshot().jobs[0].id, attention.id);
  assert.equal(f.service.snapshot().jobs.length, 1);
  assert.equal(f.service.remove(attention.id).removed, true);
  assert.deepEqual(f.service.snapshot().jobs, []);
  assert.equal(f.service.lookupTaskRun({ jobId: attention.id }).status, "needs_attention");
  assert.equal(f.store.get(attention.id).queue_removed_at > 0, true);

  const reused = f.service.enqueue(f.input()).jobs[0];
  assert.equal(reused.id, attention.id);
  assert.equal(f.store.get(attention.id).queue_removed_at, undefined);
  assert.equal(f.service.snapshot().jobs[0].id, attention.id);
});

test("private endpoint recovery applies the restarted service policy without submitting another application", async (t) => {
  let application;
  let submitted = 0;
  let transfers = 0;
  let allowPrivateAddress = false;
  const client = {
    getIdentity: async () => ({ raw: { feishu: identity } }),
    getVideos: async id => ({ total: 1, videos: [{ id }] }),
    getDepartments: async () => ({ data: { department_infos: [{ id: "dept", name: "动画组" }] } }),
    listApplications: async () => ({ list: application ? [application] : [] }),
    submitApplication: async () => {
      submitted++;
      application = { id: "app-recovery", instanceCode: "approval-recovery", createdAt: new Date(1000000000).toISOString(),
        applyUser: { feishuUserId: identity.user_id }, applyReason: "切片剪辑", videoUse: "ORIGINAL", videoQuality: "HIGH",
        applyStatus: "APPROVED", urlObjList: [{ id: vmid, status: "finished", url: "https://vm-resource.yangcong345.com/fixture.mp4?signature=private" }] };
    },
    getApplication: async () => application,
  };
  const acquire = (raw, config, dependencies) => prepareVmSource(raw, config, { ...dependencies,
    download: async ({ destination }) => {
      transfers++;
      if (!allowPrivateAddress) throw new VmSourceError("VM_SOURCE_ADDRESS_NOT_ALLOWED");
      const payload = Buffer.from("fixture-video");
      await writeFile(destination, payload);
      return { bytes: payload.length, sha256: createHash("sha256").update(payload).digest("hex") };
    },
    validateMedia: async () => ({ container: "mov,mp4", duration_ms: 2000,
      video: [{ width: 1280, height: 720 }], audio: [], validation: { metadata: true, full_decode: true } }),
  });
  const f = await fixture(t, { client, workerOptions: { acquire } });
  const queued = f.service.enqueue(f.input()).jobs[0];
  await f.service.wake();
  assert.equal(f.store.get(queued.id).last_error, "VM_SOURCE_ADDRESS_NOT_ALLOWED");
  assert.equal(submitted, 1);
  allowPrivateAddress = true;
  await f.restart({ privateEndpoints: [{ origin: "https://vm-resource.yangcong345.com", addresses: ["10.8.8.11"] }] });

  f.service.recover(queued.id, { confirmRepeatableResource: true });
  await f.service.wake();

  const ready = f.store.get(queued.id);
  assert.equal(ready.status, "ready");
  assert.equal(ready.application_id, "app-recovery");
  assert.equal(ready.instance_code, "approval-recovery");
  assert.deepEqual(ready.request.private_endpoints, [{ origin: "https://vm-resource.yangcong345.com", addresses: ["10.8.8.11"] }]);
  assert.equal(submitted, 1);
  assert.equal(transfers, 2);
});

test("unknown outcomes expose operator-confirmed recovery when the configured origin is allowed", async (t) => {
  const policy = [{ origin: "https://vm-resource.yangcong345.com", addresses: ["10.8.8.11"] }];
  const legacy = await fixture(t);
  const oldJob = legacy.service.enqueue(legacy.input()).jobs[0];
  await legacy.restart({ privateEndpoints: policy });
  legacy.update(oldJob.id, (job) => {
    job.status = "needs_attention";
    job.last_error = "VM_DOWNLOAD_OUTCOME_UNKNOWN";
  });
  assert.deepEqual(legacy.service.snapshot().jobs[0].recovery, { kind: "unknown_outcome" });

  const current = await fixture(t, { privateEndpoints: policy });
  const newJob = current.service.enqueue(current.input()).jobs[0];
  current.update(newJob.id, (job) => {
    job.status = "needs_attention";
    job.last_error = "VM_DOWNLOAD_OUTCOME_UNKNOWN";
  });
  const currentPublicJob = current.service.snapshot().jobs[0];
  assert.deepEqual(currentPublicJob.recovery, { kind: "unknown_outcome" });
});

test("an approved cross-application resource claim exposes a recovery action", async (t) => {
  const f = await fixture(t);
  const job = f.service.enqueue(f.input()).jobs[0];
  f.update(job.id, (value) => {
    value.status = "needs_attention";
    value.last_error = "VM_RESOURCE_ALREADY_CLAIMED";
    value.application_id = "application-2";
    value.instance_code = "approval-2";
    value.approval = { status: "APPROVED", resource_id: vmid, video_quality: "HIGH", checked_at: 1000000000 };
    value.resource_fingerprint = "a".repeat(64);
  });
  assert.deepEqual(f.service.snapshot().jobs[0].recovery, { kind: "resource_claim" });

  f.update(job.id, (value) => { delete value.approval; });
  assert.equal(f.service.snapshot().jobs[0].recovery, undefined);
});

test("logout before transfer fences the single-use download and original application resumes after reconnect", async (t) => {
  let submitted = 0, downloaded = 0, application;
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  let block = true;
  const client = Object.freeze({
    getIdentity: async () => ({ raw: { feishu: identity } }),
    getVideos: async id => ({ total: 1, videos: [{ id }] }),
    getDepartments: async () => ({ data: { department_infos: [{ id: "dept", name: "动画组" }] } }),
    listApplications: async () => ({ list: application ? [application] : [] }),
    submitApplication: async () => { submitted++; application = { id: "app", instanceCode: "instance", createdAt: new Date(1000000000).toISOString(), applyUser: { feishuUserId: identity.user_id }, applyReason: "切片剪辑", videoUse: "ORIGINAL", videoQuality: "HIGH", applyStatus: "APPROVED", urlObjList: [{ id: vmid, status: "finished", url: "https://vm-resource.yangcong345.com/fixture.mp4?signature=private" }] }; },
    getApplication: async () => application,
  });
  const acquire = async (raw, config, dependencies) => {
    if (block) { entered(); await new Promise(resolve => { release = resolve; }); block = false; }
    return prepareVmSource(raw, config, { ...dependencies,
      download: async ({ destination }) => { downloaded++; await writeFile(destination, Buffer.from("fixture")); return { bytes: 7, sha256: createHash("sha256").update("fixture").digest("hex") }; },
      validateMedia: async () => ({ container: "mov,mp4", duration_ms: 2000, video: [{ width: 1280, height: 720 }], audio: [], validation: { metadata: true, full_decode: true } }),
    });
  };
  const f = await fixture(t, { client, workerOptions: { acquire } });
  const job = f.service.enqueue(f.input()).jobs[0];
  const run = f.service.wake(); await waiting;
  await f.service.logout(); release(); await run;
  assert.equal(downloaded, 0); assert.equal(f.store.get(job.id).status, "auth_required");
  f.account(identity); f.status("connected"); await f.service.wake();
  assert.equal(submitted, 1); assert.equal(downloaded, 1);
  assert.equal(f.store.get(job.id).status, "ready");
});

test("coalesced worker waits for due times, continues after 30 minutes and restores after restart", async (t) => {
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const processJob = async (store, id, { now }) => {
    active++; maxActive = Math.max(maxActive, active); calls++;
    await new Promise(resolve => setImmediate(resolve));
    const claim = store.claim(id);
    const job = claim.job;
    job.status = "waiting_approval"; job.next_attempt_at = now() + 60000;
    store.save(id, claim.leaseToken, job);
    active--;
    return job;
  };
  const f = await fixture(t, { processJob });
  f.service.enqueue(f.input());
  await Promise.all([f.service.wake(), f.service.wake(), f.service.wake()]);
  assert.equal(calls, 1); assert.equal(maxActive, 1);
  await f.service.wake(); assert.equal(calls, 1);
  f.advance(31 * 60000); await f.service.wake(); assert.equal(calls, 2);
  f.status("disconnected"); await f.restart({ processJob });
  f.advance(60000); await f.service.wake(); assert.equal(calls, 2);
  f.status("connected"); await f.service.wake(); assert.equal(calls, 3);
});

test("auth reconnect only resumes its account and ready jobs never replay", async (t) => {
  let calls = 0;
  const f = await fixture(t, { processJob: async (store, id) => { calls++; return store.get(id); } });
  const [job, ready] = f.service.enqueue(f.input([vmid, second])).jobs;
  f.update(job.id, value => { value.status = "auth_required"; value.resume_phase = "waiting_approval"; value.next_attempt_at = null; });
  f.update(ready.id, value => { value.status = "ready"; value.next_attempt_at = null; });
  f.account({ ...identity, user_id: "another-user" });
  await f.service.wake(); assert.equal(calls, 0);
  assert.throws(() => f.service.resume(job.id), { code: "VM_APPLICANT_CHANGED" });
  f.account(identity); await f.service.wake(); assert.equal(calls, 1);
  assert.equal(f.store.get(job.id).status, "waiting_approval");
  assert.equal(f.store.get(ready.id).status, "ready");
});

test("close waits for an in-flight job before closing its store", async (t) => {
  let release;
  let entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { processJob: async (store, id) => {
    entered(); await new Promise(resolve => { release = resolve; }); return store.get(id);
  } });
  f.service.enqueue(f.input());
  const run = f.service.wake(); await enteredPromise;
  let closed = false;
  const closing = f.service.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, false);
  release(); await run; await closing;
});

test("notifications deduplicate durably, retry failures and never overwrite active job state", async (t) => {
  let sends = 0;
  let fail = true;
  const notifier = { available: () => true, send: async () => { sends++; if (fail) throw new Error("secret transport text"); } };
  const f = await fixture(t, { notifier, processJob: async (store, id) => store.get(id) });
  const job = f.service.enqueue(f.input()).jobs[0];
  f.update(job.id, value => { value.status = "waiting_approval"; value.application_id = "application"; value.approval_wait_started_at = 1000000000; value.approval_deadline_at = 1000000000 + 7 * day; value.next_attempt_at = 1000000000 + 7 * day; });
  f.advance(day); await f.service.wake(); assert.equal(sends, 1);
  assert.deepEqual(f.service.snapshot().notifications, {
    lastSentAt: null, errorCode: "VM_NOTIFY_SEND_FAILED", pendingCount: 1, failedCount: 0,
    available: true, enabled: true, lastFailureCode: null,
  });
  await f.service.wake(); assert.equal(sends, 1);
  assert.doesNotMatch(JSON.stringify(f.service.snapshot()), /secret transport text/);
  fail = false; f.advance(60000); await f.service.wake(); assert.equal(sends, 2);
  assert.deepEqual(f.service.snapshot().notifications, {
    lastSentAt: 1000000000 + day + 60000, errorCode: null, pendingCount: 0, failedCount: 0,
    available: true, enabled: true, lastFailureCode: null,
  });
  await f.restart({ notifier }); await f.service.wake(); assert.equal(sends, 2);
  assert.equal(f.store.get(job.id).status, "waiting_approval");
});

test("workflow blocker notifications include trusted task context and deduplicate across wakeups", async (t) => {
  const sent = [];
  const f = await fixture(t, { notifier: { available: () => true, send: async (value) => sent.push(value) } });
  const notification = {
    eventKey: "task:task_vm:activity:7",
    subject: "数学学科",
    taskId: "task_vm",
    taskTitle: "课程002 初稿",
    recordId: "rec_001",
    stage: "initial",
    status: "blocked",
    occurredAt: "2026-10-28T02:30:00.000Z",
    reason: "词级语音对齐无法确认，请人工处理。",
  };

  const first = await f.service.notifyWorkflowBlocked(notification);
  await f.service.notifyWorkflowBlocked(notification);

  assert.equal(first.queued, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "workflow_blocked");
  assert.equal(sent[0].recipient, identity.enterprise_email);
  assert.deepEqual(sent[0].payload, {
    subject: "数学学科", taskId: "task_vm", taskTitle: "课程002 初稿", recordId: "rec_001",
    stage: "initial", status: "blocked", occurredAt: "2026-10-28T02:30:00.000Z",
    reason: "词级语音对齐无法确认，请人工处理。",
  });
  assert.equal(f.service.snapshot().notifications.pendingCount, 0);
});

test("workflow blocker notification retries the same message after restart", async (t) => {
  const sent = [];
  let fail = true;
  const notifier = { available: () => true, send: async (value) => {
    sent.push(value);
    if (fail) throw new VmSourceError("VM_NOTIFY_SEND_FAILED");
  } };
  const f = await fixture(t, { notifier });
  const notification = { eventKey: "vm-pmo:run_vm:needs_attention:1000000000", subject: "数学学科",
    taskId: "MATH-12", taskTitle: "课程002初稿", recordId: "rec_001", stage: "initial",
    status: "needs_attention", occurredAt: "2026-10-28T02:30:00.000Z", reason: "剪辑结果需要处理。" };

  const queued = await f.service.notifyWorkflowBlocked(notification);
  assert.equal(queued.queued, true);
  assert.equal(f.service.snapshot().notifications.pendingCount, 1);
  fail = false;
  await f.restart({ notifier });
  f.advance(60_000);
  await f.service.wake();

  assert.equal(sent.length, 2);
  assert.equal(sent[0].id, sent[1].id);
  assert.deepEqual(sent[1].payload, { subject: "数学学科", taskId: "MATH-12", taskTitle: "课程002初稿",
    recordId: "rec_001", stage: "initial", status: "needs_attention",
    occurredAt: "2026-10-28T02:30:00.000Z", reason: "剪辑结果需要处理。" });
  assert.equal(f.service.snapshot().notifications.pendingCount, 0);
});

test("workflow blocker edges skipped without delivery eligibility stay consumed after restart", async (t) => {
  for (const scenario of ["disabled", "unavailable", "no-account"]) {
    await t.test(scenario, async (t) => {
      const sent = [];
      let available = scenario !== "unavailable";
      const notifier = { available: () => available, send: async value => sent.push(value) };
      const f = await fixture(t, { notifier });
      if (scenario === "disabled") f.service.updateSettings({ ...f.service.snapshot().settings, notificationsEnabled: false });
      if (scenario === "no-account") { f.account(null); f.status("disconnected"); }
      const edge = { eventKey: "task:task_vm:activity:9", subject: "数学", taskId: "MATH-12",
        taskTitle: "课程初稿", recordId: "rec_001", stage: "initial", status: "blocked",
        occurredAt: "2026-10-28T02:30:00.000Z", reason: "需要处理。" };
      assert.equal((await f.service.notifyWorkflowBlocked(edge)).queued, false);
      available = true;
      f.account(identity); f.status("connected");
      f.service.updateSettings({ ...f.service.snapshot().settings, notificationsEnabled: true });
      await f.restart({ notifier });
      await f.service.notifyWorkflowBlocked({ ...edge, taskTitle: "已修改标题" });
      assert.equal(sent.length, 0);
      await f.service.notifyWorkflowBlocked({ ...edge, eventKey: "task:task_vm:activity:11" });
      assert.equal(sent.length, 1);
    });
  }
});

test("workflow blocker replay cannot deliver the same edge to a new account", async (t) => {
  const sent = [];
  const notifier = { available: () => true, send: async value => sent.push(value) };
  const f = await fixture(t, { notifier });
  const edge = { eventKey: "task:task_vm:activity:9", subject: "数学", taskId: "MATH-12",
    taskTitle: "课程初稿", recordId: "rec_001", stage: "initial", status: "blocked",
    occurredAt: "2026-10-28T02:30:00.000Z", reason: "需要处理。" };
  await f.service.notifyWorkflowBlocked(edge);
  f.account({ ...identity, user_id: "other-user", enterprise_email: "other@example.test" });
  await f.restart({ notifier });
  await f.service.notifyWorkflowBlocked(edge);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].recipient, identity.enterprise_email);
});

test("workflow blocker notification sender formats context without exposing local paths or credentials", async () => {
  const requests = [];
  const notifier = createVmDownloadNotifier({ appId: "fixture", appSecret: "fixture-secret", createContext: async () => ({
    client: { im: { message: { create: async (request) => {
      requests.push(request);
      return { code: 0, data: { message_id: "message-1" } };
    } } } },
  }) });

  await notifier.send({ id: "d".repeat(32), recipient: identity.enterprise_email, kind: "workflow_blocked",
    vmid: null, payload: { subject: "数学学科", taskId: "task_vm", taskTitle: "课程002 初稿", recordId: "rec_001",
      stage: "initial", status: "blocked", occurredAt: "2026-10-28T02:30:00.000Z",
      reason: "词级语音对齐无法确认，请人工处理。" } });

  const text = JSON.parse(requests[0].data.content).text;
  for (const value of ["数学学科", "课程002 初稿", "rec_001", "初稿", "2026", "词级语音对齐无法确认"]) {
    assert.match(text, new RegExp(value, "u"));
  }
  assert.doesNotMatch(text, /fixture-secret|127\.0\.0\.1|[A-Z]:\\/iu);
});

test("notification metadata migrates the existing outbox and stores workflow context", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`CREATE TABLE vm_download_notifications (
    id TEXT PRIMARY KEY, recipient TEXT NOT NULL, kind TEXT NOT NULL, vmid TEXT,
    status TEXT NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL,
    lease_id TEXT, lease_until INTEGER, sent_at INTEGER, error_code TEXT
  )`);
  database.prepare(`INSERT INTO vm_download_notifications
    (id, recipient, kind, vmid, status, attempts, next_at, sent_at)
    VALUES (?, ?, ?, NULL, 'sent', 1, 1000, 1000)`)
    .run("a".repeat(32), identity.enterprise_email, "test");

  const metadata = createVmDownloadMetadata({ database, now: () => 2000 });
  const notification = { subject: "数学学科", taskId: "MATH-12", taskTitle: "课程002 初稿",
    recordId: "rec_001", stage: "initial", status: "blocked",
    occurredAt: "2026-10-28T02:30:00.000Z", reason: "需要人工处理。" };
  metadata.enqueue({ key: "workflow-blocked:task:MATH-12:activity:42",
    recipient: identity.enterprise_email, kind: "workflow_blocked", payload: notification });

  const columns = database.prepare("PRAGMA table_info(vm_download_notifications)").all().map(({ name }) => name);
  const oldRow = database.prepare("SELECT status, sent_at, payload_json FROM vm_download_notifications WHERE id = ?")
    .get("a".repeat(32));
  const queued = metadata.claim();

  assert.ok(columns.includes("payload_json"));
  assert.deepEqual({ ...oldRow }, { status: "sent", sent_at: 1000, payload_json: null });
  assert.deepEqual(JSON.parse(queued.payload_json), notification);
  database.close();
});

test("terminal notification failures are counted as history, not current transport health", async (t) => {
  const f = await fixture(t, { notifier: { available: () => true, send: async () => { throw new VmSourceError("VM_NOTIFY_FEISHU_99991672"); } } });
  const job = f.service.enqueue(f.input()).jobs[0];
  f.update(job.id, value => { value.status = "rejected"; });
  const retryDelays = [60000, 120000, 240000, 480000, 960000];
  await f.service.wake();
  for (const delay of retryDelays) { f.advance(delay); await f.service.wake(); }
  assert.deepEqual(f.service.snapshot().notifications, {
    lastSentAt: null, errorCode: null, pendingCount: 0, failedCount: 1, available: true, enabled: true,
    lastFailureCode: "VM_NOTIFY_FEISHU_99991672",
  });
});

test("manual test notification uses the verified account without creating a queue job", async (t) => {
  const sent = [];
  const f = await fixture(t, { notifier: { available: () => true, send: async (value) => sent.push(value) } });
  const result = await f.service.sendTestNotification();

  assert.deepEqual(result, { sent: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0].id, /^[a-f0-9]{32}$/u);
  assert.deepEqual({ recipient: sent[0].recipient, kind: sent[0].kind, vmid: sent[0].vmid }, {
    recipient: identity.enterprise_email, kind: "test", vmid: null,
  });
  assert.deepEqual(f.service.snapshot().jobs, []);
  assert.equal(f.store.list().length, 0);
});

test("manual test notification returns only a safe notifier error code", async (t) => {
  const f = await fixture(t, { notifier: { available: () => true, send: async () => {
    throw new VmSourceError("VM_NOTIFY_FEISHU_99991672");
  } } });

  await assert.rejects(f.service.sendTestNotification(), { code: "VM_NOTIFY_FEISHU_99991672" });
  assert.deepEqual(f.service.snapshot().jobs, []);
});

test("expiry reminders start thirty minutes before expiry and remain deduplicated across restart", async (t) => {
  const sent = [];
  const notifier = { available: () => true, send: async value => { sent.push(value); } };
  const f = await fixture(t, { notifier, processJob: async (store, id) => store.get(id) });
  const job = f.service.enqueue(f.input()).jobs[0];
  f.expiresIn(30 * 60_000 + 1);
  await f.service.wake();
  assert.equal(sent.length, 0);
  f.advance(1);
  await f.service.wake();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "expiring");
  assert.equal(sent[0].recipient, identity.enterprise_email);
  assert.equal(sent[0].vmid, null);
  f.advance(15 * 60_000);
  await f.service.wake();
  await f.restart({ notifier });
  await f.service.wake();
  assert.equal(sent.length, 1);
  assert.equal(f.store.get(job.id).status, "queued");

  // A rotated credential with a new expiry gets its own reminder.
  f.expiresIn(31 * 60_000);
  await f.service.wake();
  assert.equal(sent.length, 1);
  f.advance(60_000);
  await f.service.wake();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].id, sent[1].id);
});

test("expiry reminders require a future known expiry, a connected account and active work", async (t) => {
  for (const scenario of ["unknown", "expired", "expires_now", "disconnected", "idle", "settled", "disabled"]) {
    await t.test(scenario, async (t) => {
      const sent = [];
      const f = await fixture(t, { notifier: { available: () => true, send: async value => { sent.push(value); } },
        processJob: async (store, id) => store.get(id) });
      const job = scenario === "idle" ? null : f.service.enqueue(f.input()).jobs[0];
      f.expiresIn(scenario === "unknown" ? null : scenario === "expired" ? -1 : scenario === "expires_now" ? 0 : 10 * 60_000);
      if (scenario === "disconnected") f.status("disconnected");
      if (scenario === "settled") f.update(job.id, value => { value.status = "ready"; });
      if (scenario === "disabled") f.service.updateSettings({ ...f.service.snapshot().settings, notificationsEnabled: false });
      await f.service.wake();
      assert.equal(sent.filter(value => value.kind === "expiring").length, 0);
    });
  }
});

test("pending expiry reminders are discarded when their session or active work is no longer current", async (t) => {
  for (const scenario of ["expired", "rotated", "settled", "disconnected"]) {
    await t.test(scenario, async (t) => {
      let attempts = 0;
      const sent = [];
      const notifier = { available: () => true, send: async value => {
        attempts++;
        if (attempts === 1) throw new Error("temporary notification failure");
        sent.push(value);
      } };
      const f = await fixture(t, { notifier, processJob: async (store, id) => store.get(id) });
      const job = f.service.enqueue(f.input()).jobs[0];
      f.expiresIn(scenario === "expired" ? 30_000 : 10 * 60_000);
      await f.service.wake();
      assert.equal(attempts, 1);
      if (scenario === "rotated") f.expiresIn(60 * 60_000);
      if (scenario === "settled") f.update(job.id, value => { value.status = "ready"; });
      if (scenario === "disconnected") f.status("disconnected");
      f.advance(60_000);
      await f.restart({ notifier });
      await f.service.wake();
      assert.equal(sent.filter(value => value.kind === "expiring").length, 0);
      assert.equal(f.service.snapshot().notifications.errorCode, null);
      f.advance(5 * 60_000);
      await f.service.wake();
      assert.equal(sent.filter(value => value.kind === "expiring").length, 0);
    });
  }
});

test("official SDK notification adapter uses verified email, safe text and stable idempotency ID", async () => {
  const requests = [];
  const notifier = createVmDownloadNotifier({ appId: "fixture", appSecret: "fixture-secret", createContext: async () => ({ client: { im: { message: { create: async value => { requests.push(value); return { code: 0, data: { message_id: "message" } }; } } } } }) });
  await notifier.send({ id: "a".repeat(32), recipient: identity.enterprise_email, kind: "auth_required", vmid: null });
  assert.equal(requests[0].params.receive_id_type, "email");
  assert.equal(requests[0].data.receive_id, identity.enterprise_email);
  assert.equal(requests[0].data.uuid, "a".repeat(32));
  assert.doesNotMatch(requests[0].data.content, /http|token|fixture-secret/iu);
  const authText = JSON.parse(requests[0].data.content).text;
  assert.match(authText, /Taskboard.*顶部栏.*VM 状态菜单/u);
  assert.match(authText, /重新连接账号/u);
  await notifier.send({ id: "b".repeat(32), recipient: identity.enterprise_email, kind: "expiring", vmid: null });
  const expiryText = JSON.parse(requests[1].data.content).text;
  assert.match(expiryText, /30 分钟/u);
  assert.match(expiryText, /Taskboard.*顶部栏.*VM 状态菜单/u);
  assert.match(expiryText, /重新连接账号.*Shadow.*登录/u);
  assert.doesNotMatch(requests[1].data.content, /http|token|fixture-secret|127\.0\.0\.1/iu);
});

test("notification sender preserves a safe Feishu rejection code and drops response text", async () => {
  const secretText = "private response with credential material";
  const notifier = createVmDownloadNotifier({ appId: "fixture", appSecret: "fixture-secret", createContext: async () => ({
    client: { im: { message: { create: async () => ({ code: 99991672, msg: secretText }) } } },
  }) });

  await assert.rejects(notifier.send({ id: "c".repeat(32), recipient: identity.enterprise_email, kind: "test", vmid: null }), (error) => {
    assert.equal(error.code, "VM_NOTIFY_FEISHU_99991672");
    assert.doesNotMatch(error.message, /private response|credential material/u);
    return true;
  });
});

test("only a finished job's stored video inside its output folder is revealed", async (t) => {
  const revealed = [];
  const f = await fixture(t, { revealFile: async (file) => { revealed.push(file); return true; } });
  const [ready, waiting] = f.service.enqueue(f.input([vmid, second])).jobs;
  const folder = path.join(f.dir, `vm-${vmid}-fixture`);
  await (await import("node:fs/promises")).mkdir(folder);
  const file = path.join(folder, "source.mp4");
  await writeFile(file, "video");
  f.update(ready.id, (job) => { job.status = "ready"; job.acquisition = { path: file, receipt_path: path.join(folder, "acquisition.json") }; });

  assert.deepEqual(await f.service.revealFile(ready.id), { revealed: true });
  assert.equal(revealed.length, 1);
  assert.equal(path.basename(revealed[0]), "source.mp4");
  await assert.rejects(f.service.revealFile(waiting.id), { code: "VM_DOWNLOAD_FILE_UNAVAILABLE" });
  await assert.rejects(f.service.revealFile("missing-job"), { code: "VM_APPROVAL_JOB_NOT_FOUND" });

  const outside = path.join(os.tmpdir(), `vm-reveal-outside-${Date.now()}.mp4`);
  await writeFile(outside, "video");
  t.after(() => rm(outside, { force: true }));
  f.update(ready.id, (job) => { job.acquisition = { ...job.acquisition, path: outside }; });
  await assert.rejects(f.service.revealFile(ready.id), { code: "VM_DOWNLOAD_FILE_UNAVAILABLE" });

  f.update(ready.id, (job) => { job.acquisition = { ...job.acquisition, path: path.join(folder, "moved.mp4") }; });
  await assert.rejects(f.service.revealFile(ready.id), { code: "VM_DOWNLOAD_FILE_MISSING" });
  assert.equal(revealed.length, 1);
});

test("a finished download is found by its VMID for a run's source manifest", async (t) => {
  const f = await fixture(t);
  const [ready, waiting] = f.service.enqueue(f.input([vmid, second])).jobs;
  const folder = path.join(f.dir, `vm-${vmid}-fixture`);
  await mkdir(folder);
  const receipt = path.join(folder, "acquisition.json");
  const acquisition = { path: path.join(folder, "source.mp4"), receipt_path: receipt,
    sha256: "a".repeat(64), bytes: 1234567, duration_ms: 600000 };
  f.update(ready.id, (job) => { job.status = "ready"; job.receipt_path = receipt; job.acquisition = acquisition; });

  assert.deepEqual(f.service.lookupVmid(vmid),
    { vmid, receipt, sha256: acquisition.sha256, bytes: acquisition.bytes, duration_ms: acquisition.duration_ms });
  assert.deepEqual(f.service.statusForVmid(vmid), { id: ready.id, status: "ready" });
  assert.deepEqual(f.service.statusForVmid(second), { id: waiting.id, status: "queued" });
  assert.equal(f.service.lookupVmid(second), null);            // still waiting, not ready
  assert.equal(f.service.statusForVmid("b".repeat(24)), null);
  assert.throws(() => f.service.lookupVmid("invalid"), { code: "VM_DOWNLOAD_INPUT_INVALID" });
  assert.throws(() => f.service.statusForVmid("invalid"), { code: "VM_DOWNLOAD_INPUT_INVALID" });
  assert.equal(waiting.status === "ready", false);
});

test("a download that becomes ready is announced once and never again", async (t) => {
  const announced = [];
  const processJob = async (store, id) => {
    const claim = store.claim(id);
    const job = claim.job;
    job.status = "ready";
    job.receipt_path = "C:/vm/acquisition.json";
    job.acquisition = { path: "C:/vm/source.mp4", sha256: "a".repeat(64), bytes: 7, duration_ms: 2000 };
    return store.save(id, claim.leaseToken, job);
  };
  const f = await fixture(t, { processJob, onReady: (job) => announced.push(job.id) });
  const [job] = f.service.enqueue(f.input()).jobs;
  await f.service.wake();
  assert.deepEqual(announced, [job.id]);
  await f.service.wake();
  assert.deepEqual(announced, [job.id]);          // a ready job never replays
});

