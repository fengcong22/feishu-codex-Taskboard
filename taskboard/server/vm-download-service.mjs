import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createVmDownloadSession } from "./vm-download-session.mjs";
import { enqueueVmApproval, extendVmApprovalWait, processVmApproval, recoverVmApprovalAcquisition, resumeVmApproval, summarizeVmApproval,
  validateVmApprovalRequest, vmApprovalJobIdForTaskRun } from "./vm-approval-workflow.mjs";
import { VmSourceError } from "./vm-source-transfer.mjs";
import { prepareVmSource } from "./vm-source-adapter.mjs";
import { revealLocalFile } from "./local-file-reveal.mjs";

const TERMINAL = new Set(["ready", "rejected", "canceled", "needs_attention", "auth_required", "dead_letter"]);
const MAX_QUEUE_CLEANUP_ITEMS = 1000;
const DAY = 86400000;
const PLUGIN_INPUT_OUTPUT_ROOT = "@taskboard-plugin-input";
const fail = code => { throw new VmSourceError(code); };
function object(value) { return value && typeof value === "object" && !Array.isArray(value); }
function keys(value, allowed) { if (!object(value) || Object.keys(value).some(key => !allowed.includes(key))) fail("VM_DOWNLOAD_INPUT_INVALID"); }
function workflowNotification(value) {
  const fields = ["subject", "taskId", "taskTitle", "recordId", "stage", "status", "occurredAt", "reason"];
  return object(value) && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
    && fields.filter(field => field !== "occurredAt").every(field => typeof value[field] === "string"
      && value[field].trim() && value[field].length <= (field === "reason" ? 800 : 512)
      && !/[\u0000-\u001f\u007f]/u.test(value[field]))
    && ["blocked", "needs_attention"].includes(value.status)
    && typeof value.occurredAt === "string" && Number.isFinite(Date.parse(value.occurredAt))
    && new Date(Date.parse(value.occurredAt)).toISOString() === value.occurredAt;
}
function accountValid(value) {
  return object(value) && typeof value.userId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/u.test(value.userId)
    && typeof value.email === "string" && value.email.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.email)
    && typeof value.epoch === "string" && /^[a-f0-9-]{36}$/u.test(value.epoch);
}

export function createVmDownloadService({ store, metadata, session: injectedSession, sessionOptions = {},
  notifier = { available: () => false }, now = Date.now,
  defaultOutputRoot = path.join(os.homedir(), "Desktop"),
  allowedOrigins = ["https://vm-resource.yangcong345.com"], privateEndpoints = [],
  processJob = processVmApproval, workerOptions = {}, tickMs = 1000, revealFile = revealLocalFile,
  onReady = null } = {}) {
  if (!store || !metadata || !Number.isSafeInteger(tickMs) || tickMs < 10 || typeof revealFile !== "function") fail("VM_DOWNLOAD_INPUT_INVALID");
  let timer;
  let running;
  let requested = false;
  let started = false;
  let closed = false;
  let closePromise;
  let lastClient;
  let workerError = null;
  const session = injectedSession ?? createVmDownloadSession({ ...sessionOptions, now, onChange: () => { if (started) void wake(); } });
  const storedSettings = metadata.read("settings");
  const storedSettingsVersion = metadata.read("settings-version");
  const legacyDesktopDefault = storedSettingsVersion !== 1
    && storedSettings?.outputRoot === path.join(os.homedir(), "Desktop");
  let settings = storedSettings ?? { outputRoot: defaultOutputRoot, department: "动画组", reason: "切片剪辑", notificationsEnabled: true };
  function request(vmid, fields) {
    return validateVmApprovalRequest({ schema_version: 1, vmid, department: fields.department, reason: fields.reason,
      output_root: fields.outputRoot, allowed_origins: allowedOrigins, private_endpoints: privateEndpoints });
  }
  function validateSettings(value) {
    keys(value, ["outputRoot", "department", "reason", "notificationsEnabled"]);
    if (typeof value.outputRoot !== "string") fail("VM_DOWNLOAD_INPUT_INVALID");
    const outputRoot = value.outputRoot === PLUGIN_INPUT_OUTPUT_ROOT ? defaultOutputRoot : value.outputRoot;
    request("000000000000000000000000", { ...value, outputRoot });
    if (typeof value.notificationsEnabled !== "boolean") fail("VM_DOWNLOAD_INPUT_INVALID");
    return { outputRoot: path.resolve(outputRoot), department: value.department, reason: value.reason, notificationsEnabled: value.notificationsEnabled };
  }
  function persistSettings(value) {
    const outputRoot = path.relative(path.resolve(defaultOutputRoot), value.outputRoot) === ""
      ? PLUGIN_INPUT_OUTPUT_ROOT : value.outputRoot;
    metadata.write("settings", { ...value, outputRoot });
    metadata.write("settings-version", 1);
  }
  try {
    if (legacyDesktopDefault) settings.outputRoot = defaultOutputRoot;
    settings = validateSettings(settings);
    if (legacyDesktopDefault || storedSettings === null) persistSettings(settings);
  } catch { fail("VM_DOWNLOAD_STATE_INVALID"); }
  let lastAccount = metadata.read("account");
  if (lastAccount !== null && !accountValid(lastAccount)) fail("VM_DOWNLOAD_STATE_INVALID");
  function publicJob(job) {
    const configuredOrigin = privateEndpoints.some((endpoint) => job.request.allowed_origins.includes(endpoint.origin));
    const privateAddressFailure = job.last_error === "VM_SOURCE_ADDRESS_NOT_ALLOWED";
    const unknownOutcome = job.last_error === "VM_DOWNLOAD_OUTCOME_UNKNOWN";
    const resourceClaim = job.last_error === "VM_RESOURCE_ALREADY_CLAIMED"
      && typeof job.application_id === "string" && typeof job.instance_code === "string"
      && job.approval?.status === "APPROVED" && job.approval.resource_id === job.request?.vmid
      && job.approval.video_quality === "HIGH" && /^[a-f0-9]{64}$/u.test(job.resource_fingerprint ?? "")
      && job.receipt_path === undefined && job.acquisition === undefined;
    const recovery = job.status === "needs_attention"
      ? resourceClaim ? { kind: "resource_claim" }
        : configuredOrigin ? privateAddressFailure ? { kind: "private_address" }
          : unknownOutcome ? { kind: "unknown_outcome" } : null
        : null
      : null;
    return { ...summarizeVmApproval(job, { includeLocalRequest: true }), ...(recovery ? { recovery } : {}) };
  }
  function owner(job, required = false) {
    const identity = session.identity();
    if (required && !session.client()) fail("VM_AUTH_REQUIRED");
    if (job.requester_id && job.requester_id !== identity?.user_id) fail("VM_APPLICANT_CHANGED");
    return identity;
  }
  function bind(id, identity) {
    const claim = store.claim(id);
    if (!claim) return false;
    const job = claim.job;
    if (job.requester_id && job.requester_id !== identity.user_id) {
      store.save(id, claim.leaseToken, job); return false;
    }
    job.requester_id = identity.user_id;
    store.save(id, claim.leaseToken, job);
    return true;
  }
  function rememberAccount() {
    const client = session.client();
    const identity = session.identity();
    if (!client || !identity) return;
    if (client !== lastClient) {
      const next = { userId: identity.user_id, email: identity.enterprise_email, epoch: randomUUID() };
      if (accountValid(next)) { metadata.write("account", next); lastAccount = next; }
      lastClient = client;
    }
  }
  function hasActiveWork(jobs) {
    return jobs.some(job => job.requester_id === lastAccount?.userId
      && (!TERMINAL.has(job.status) || job.status === "auth_required"));
  }
  function queueExpiryReminder(jobs) {
    if (!settings.notificationsEnabled || !lastAccount) return null;
    const state = session.snapshot();
    const remainingMs = state.expiresAt === null ? 0 : state.expiresAt - now();
    if (hasActiveWork(jobs) && state.status === "connected" && state.expirySource === "token"
      && remainingMs > 0 && remainingMs <= 30 * 60000) {
      return metadata.enqueue({ key: `expiry:${lastAccount.userId}:${state.expiresAt}`,
        kind: "expiring", recipient: lastAccount.email });
    }
    return null;
  }
  function queueNotifications(jobs) {
    if (!settings.notificationsEnabled || !lastAccount) return;
    const state = session.snapshot();
    const enqueue = (key, kind, vmid) => metadata.enqueue({ key, kind, vmid, recipient: lastAccount.email });
    if (hasActiveWork(jobs) && ["disconnected", "auth_required"].includes(state.status)) enqueue(`auth:${lastAccount.epoch}`, "auth_required");
    queueExpiryReminder(jobs);
    for (const job of jobs) {
      if (job.requester_id !== lastAccount.userId) continue;
      if (job.status === "waiting_approval" && Number.isSafeInteger(job.approval_wait_started_at) && now() - job.approval_wait_started_at >= DAY) {
        enqueue(`approval:${job.id}:${job.approval_deadline_at}`, "approval_reminder", job.request.vmid);
      }
      let kind;
      if (["rejected", "canceled"].includes(job.status)) kind = job.status;
      else if (["needs_attention", "dead_letter"].includes(job.status)) kind = ["VM_APPROVAL_WAIT_EXPIRED", "VM_MEDIA_WAIT_EXPIRED"].includes(job.last_error) ? "wait_expired" : "failed";
      if (kind) enqueue(`job:${job.id}:${job.status}:${job.last_error}:${job.approval_deadline_at}:${job.media_deadline_at}`, kind, job.request.vmid);
    }
  }
  async function notify() {
    if (!settings.notificationsEnabled || !notifier.available()) return;
    // Bound each pass so a notification backlog cannot starve the queue.
    for (let count = 0; count < 10 && !closed && settings.notificationsEnabled; count++) {
      const item = metadata.claim();
      if (!item) break;
      if (item.kind === "expiring" && item.id !== queueExpiryReminder(store.list())) {
        metadata.dismiss(item);
        continue;
      }
      let success = false;
      let failureCode = "VM_NOTIFY_SEND_FAILED";
      try { await notifier.send({ id: item.id, recipient: item.recipient, kind: item.kind, vmid: item.vmid,
        ...(item.payload_json ? { payload: JSON.parse(item.payload_json) } : {}) }); success = true; }
      catch (error) {
        if (typeof error?.code === "string" && /^VM_NOTIFY_[A-Z0-9_]{1,80}$/u.test(error.code)) failureCode = error.code;
      }
      metadata.complete(item, success, failureCode);
    }
  }
  async function pass() {
    rememberAccount();
    for (const pending of store.list()) {
      if (closed) break;
      const client = session.client();
      const identity = session.identity();
      if (!client || !identity || (pending.requester_id && pending.requester_id !== identity.user_id)) continue;
      let job = pending;
      if (job.status === "auth_required") {
        try { job = resumeVmApproval(store, job.id, { now }); }
        catch (error) { if (error?.code === "VM_APPROVAL_JOB_BUSY") continue; throw error; }
      }
      if (TERMINAL.has(job.status) || job.next_attempt_at > now()) continue;
      if (!job.requester_id && !bind(job.id, identity)) continue;
      // A login/logout/account switch fences every subsequent API call in this job.
      const guardedClient = Object.fromEntries(Object.entries(client).map(([property, method]) => [property,
        typeof method !== "function" ? method : async (...args) => {
          if (session.client() !== client) fail("VM_AUTH_REQUIRED");
          const result = await method.apply(client, args);
          if (session.client() !== client) fail("VM_AUTH_REQUIRED");
          return result;
        },
      ]));
      const acquire = async (raw, config, dependencies) => {
        if (session.client() !== client) fail("VM_AUTH_REQUIRED");
        return (workerOptions.acquire ?? prepareVmSource)(raw, config, { ...dependencies,
          beforeTransfer: async (value) => {
            if (session.client() !== client) fail("VM_AUTH_REQUIRED");
            return dependencies.beforeTransfer(value);
          },
        });
      };
      const result = await processJob(store, job.id, { ...workerOptions, acquire, client: guardedClient, now });
      if (job.status !== "ready" && result.status === "ready") await notifyReady(result);
      if (result.status === "auth_required" && session.client() === client) await session.requireLogin();
    }
    queueNotifications(store.list());
    await notify();
  }
  function wake() {
    if (closed) return Promise.resolve();
    requested = true;
    if (!running) {
      running = Promise.resolve().then(async () => {
        do {
          requested = false;
          try { await pass(); workerError = null; }
          catch { workerError = "VM_DOWNLOAD_WORKER_FAILED"; }
        } while (requested && !closed);
      }).finally(() => { running = null; });
    }
    return running;
  }
  function kick() { if (started) void wake(); }
  /** A job that has just become ready; a listener never breaks the worker. */
  async function notifyReady(job) {
    if (typeof onReady !== "function" || !job) return;
    try { await onReady({ id: job.id, vmid: job.request?.vmid, job }); } catch { /* the job stays ready */ }
  }
  function enqueueRequests(input, scope) {
    if (closed) fail("VM_DOWNLOAD_CLOSED");
    keys(input, ["vmids", "department", "reason", "outputRoot"]);
    if (!Array.isArray(input.vmids) || input.vmids.length < 1 || input.vmids.length > 50
      || (scope && input.vmids.length !== 1)) fail("VM_DOWNLOAD_BATCH_INVALID");
    const requests = [...new Set(input.vmids)].map(vmid => request(vmid, input));
    if (scope && requests.length !== 1) fail("VM_DOWNLOAD_BATCH_INVALID");
    const taskJobId = scope ? vmApprovalJobIdForTaskRun(scope.taskId, scope.runId) : null;
    // Check all existing ownership before creating any jobs.
    const existing = store.list();
    const identity = session.client() ? session.identity() : null;
    if (!taskJobId) {
      for (const value of requests) {
        const duplicate = existing.find(job => JSON.stringify(job.request) === JSON.stringify(value));
        if (duplicate?.requester_id && duplicate.requester_id !== identity?.user_id) fail("VM_APPLICANT_CHANGED");
      }
    }
    const jobs = requests.map(value => {
      let job = enqueueVmApproval(store, value, { now,
        ...(taskJobId ? { id: taskJobId, dedupeByRequest: false } : {}) });
      if (job.queue_hidden_at !== undefined || job.queue_removed_at !== undefined) job = store.requeueItem(job.id);
      if (identity && !job.requester_id) bind(job.id, identity);
      return publicJob(store.get(job.id));
    });
    kick(); return { jobs };
  }
  return {
    requestFor(input) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      keys(input, ["vmid", "department", "reason", "outputRoot"]);
      return request(input.vmid, input);
    },
    lookupExact(input) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      keys(input, ["requestFingerprint", "jobId"]);
      if (typeof input.requestFingerprint !== "string" || !/^[a-f0-9]{64}$/u.test(input.requestFingerprint)
        || (input.jobId != null && (typeof input.jobId !== "string"
          || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(input.jobId)))) {
        fail("VM_DOWNLOAD_INPUT_INVALID");
      }
      const job = input.jobId
        ? store.get(input.jobId)
        : store.list().find((candidate) => candidate.request_fingerprint === input.requestFingerprint);
      if (!job || job.request_fingerprint !== input.requestFingerprint) return null;
      if (session.client() && job.requester_id && job.requester_id !== session.identity()?.user_id) {
        fail("VM_APPLICANT_CHANGED");
      }
      return { ...publicJob(job), requestFingerprint: job.request_fingerprint };
    },
    lookupTaskRun(input) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      keys(input, ["jobId"]);
      if (typeof input.jobId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(input.jobId)) {
        fail("VM_DOWNLOAD_INPUT_INVALID");
      }
      const job = store.get(input.jobId);
      if (!job) return null;
      if (session.client() && job.requester_id && job.requester_id !== session.identity()?.user_id) {
        fail("VM_APPLICANT_CHANGED");
      }
      // The task runtime re-derives its own acquisition from this receipt; the UI never sees it.
      return { ...publicJob(job), requestFingerprint: job.request_fingerprint,
        request: structuredClone(job.request),
        ...(typeof job.receipt_path === "string" ? { receipt_path: job.receipt_path } : {}) };
    },
    /** The verified receipt of a finished VM download for this VMID, for a run's source manifest. */
    lookupVmid(vmid) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      if (typeof vmid !== "string" || !/^[a-f0-9]{24}$/u.test(vmid)) fail("VM_DOWNLOAD_INPUT_INVALID");
      const job = store.list().find((candidate) => candidate.request?.vmid === vmid
        && candidate.status === "ready" && candidate.acquisition
        && typeof candidate.receipt_path === "string" && typeof candidate.acquisition.sha256 === "string");
      if (!job) return null;
      return { vmid: job.request.vmid, receipt: job.receipt_path,
        sha256: job.acquisition.sha256, bytes: job.acquisition.bytes,
        duration_ms: job.acquisition.duration_ms };
    },
    /**
     * Every finished download of this VMID that a later VM task may reuse instead of applying again.
     * Reads the local queue only: no VM call and no account check, because the material is already
     * on this machine. Callers must re-verify each receipt and source hash before relying on it.
     */
    listReusableForVmid(vmid) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      if (typeof vmid !== "string" || !/^[a-f0-9]{24}$/u.test(vmid)) fail("VM_DOWNLOAD_INPUT_INVALID");
      return store.list().filter((job) => job.request?.vmid === vmid && job.status === "ready"
        && object(job.acquisition) && typeof job.receipt_path === "string"
        && typeof job.acquisition.sha256 === "string"
        && typeof job.application_id === "string" && job.application_id
        && typeof job.instance_code === "string" && job.instance_code)
        .map((job) => ({ id: job.id, vmid, application_id: job.application_id, instance_code: job.instance_code,
          acquisition: { ...structuredClone(job.acquisition), receipt_path: job.receipt_path } }));
    },
    /** Any job for this VMID, so a second application is never submitted while one is under way. */
    statusForVmid(vmid) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      if (typeof vmid !== "string" || !/^[a-f0-9]{24}$/u.test(vmid)) fail("VM_DOWNLOAD_INPUT_INVALID");
      const job = store.list().find((candidate) => candidate.request?.vmid === vmid);
      return job ? { id: job.id, status: job.status } : null;
    },
    snapshot() {
      const summary = metadata.summary();
      const jobs = store.list();
      return { session: session.snapshot(), settings: structuredClone(settings), jobs: jobs
        .filter(job => job.queue_removed_at === undefined && (job.queue_hidden_at === undefined || job.status === "needs_attention")).map(publicJob),
        notifications: { ...summary, available: notifier.available() && Boolean(lastAccount), enabled: settings.notificationsEnabled,
          errorCode: !notifier.available() ? "VM_NOTIFY_NOT_CONFIGURED" : !lastAccount ? "VM_NOTIFY_RECIPIENT_UNAVAILABLE" : summary.errorCode },
        worker: { running: Boolean(running), errorCode: workerError } };
    },
    async sendTestNotification() {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      if (!settings.notificationsEnabled) fail("VM_NOTIFY_DISABLED");
      if (!notifier.available()) fail("VM_NOTIFY_NOT_CONFIGURED");
      const identity = session.identity();
      if (session.snapshot().status !== "connected" || !session.client() || !identity) fail("VM_NOTIFY_RECIPIENT_UNAVAILABLE");
      rememberAccount();
      if (!lastAccount || lastAccount.userId !== identity.user_id || lastAccount.email !== identity.enterprise_email) {
        fail("VM_NOTIFY_RECIPIENT_UNAVAILABLE");
      }
      const id = randomUUID().replaceAll("-", "");
      try {
        await notifier.send({ id, recipient: lastAccount.email, kind: "test", vmid: null });
      } catch (error) {
        fail(typeof error?.code === "string" && /^VM_NOTIFY_[A-Z0-9_]{1,80}$/u.test(error.code)
          ? error.code : "VM_NOTIFY_SEND_FAILED");
      }
      return { sent: true };
    },
    async notifyWorkflowBlocked(input) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      keys(input, ["eventKey", "subject", "taskId", "taskTitle", "recordId", "stage", "status", "occurredAt", "reason"]);
      if (typeof input.eventKey !== "string" || !/^[A-Za-z0-9:_-]{1,512}$/u.test(input.eventKey)) fail("VM_NOTIFY_INPUT_INVALID");
      const { eventKey, ...payload } = input;
      if (!workflowNotification(payload)) fail("VM_NOTIFY_INPUT_INVALID");
      rememberAccount();
      const recipient = settings.notificationsEnabled && notifier.available() && lastAccount ? lastAccount.email : null;
      const id = metadata.consumeWorkflowEdge({ key: `workflow-blocked:${eventKey}`, recipient, payload });
      if (id === null) return { queued: false };
      await wake();
      return { queued: true, id };
    },
    cleanup(jobIds) {
      if (!Array.isArray(jobIds) || jobIds.length < 1 || jobIds.length > MAX_QUEUE_CLEANUP_ITEMS
        || jobIds.some(id => typeof id !== "string") || new Set(jobIds).size !== jobIds.length) fail("VM_DOWNLOAD_INPUT_INVALID");
      return { removedCount: store.removeFromQueue(jobIds).length };
    },
    remove(id) { store.removeFromQueue([id]); return { removed: true }; },
    /** Selects a finished job's verified video in the local file manager; the path comes only from the stored job. */
    async revealFile(id) {
      if (closed) fail("VM_DOWNLOAD_CLOSED");
      const job = store.get(id);
      if (!job) fail("VM_APPROVAL_JOB_NOT_FOUND");
      const file = job.acquisition?.path, root = job.request?.output_root;
      if (job.status !== "ready" || typeof file !== "string" || !path.isAbsolute(file)
        || typeof root !== "string" || !path.isAbsolute(root)) fail("VM_DOWNLOAD_FILE_UNAVAILABLE");
      let real;
      try {
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink()) fail("VM_DOWNLOAD_FILE_MISSING");
        real = await realpath(file);
        const relative = path.relative(await realpath(root), real);
        if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) fail("VM_DOWNLOAD_FILE_UNAVAILABLE");
      } catch (error) {
        if (error instanceof VmSourceError) throw error;
        fail("VM_DOWNLOAD_FILE_MISSING");
      }
      if (await revealFile(real) !== true) fail("VM_DOWNLOAD_REVEAL_FAILED");
      return { revealed: true };
    },
    cancelUnsubmitted(id) { return publicJob(store.cancelUnsubmitted(id)); },
    updateSettings(input) { if (closed) fail("VM_DOWNLOAD_CLOSED"); settings = validateSettings(input); persistSettings(settings); kick(); return { settings: structuredClone(settings) }; },
    async beginLogin() { if (closed) fail("VM_DOWNLOAD_CLOSED"); return session.beginLogin(); },
    async logout() { await session.disconnect(); lastClient = undefined; return { session: session.snapshot() }; },
    enqueue(input) { return enqueueRequests(input); },
    enqueueForTask(input, scope) { return enqueueRequests(input, scope); },
    resume(id) { const job = store.get(id); if (!job) fail("VM_APPROVAL_JOB_NOT_FOUND"); owner(job, true); const result = resumeVmApproval(store, id, { now }); kick(); return { job: publicJob(result) }; },
    recover(id, input) {
      keys(input, ["confirmRepeatableResource"]);
      const job = store.get(id);
      if (!job) fail("VM_APPROVAL_JOB_NOT_FOUND");
      owner(job, true);
      const result = recoverVmApprovalAcquisition(store, id, { confirmRepeatableResource: input.confirmRepeatableResource, privateEndpoints, now });
      kick();
      if (job.status !== "ready" && result.status === "ready") void notifyReady(result);
      return { job: publicJob(result) };
    },
    extend(id) { const job = store.get(id); if (!job) fail("VM_APPROVAL_JOB_NOT_FOUND"); owner(job, true); const result = extendVmApprovalWait(store, id, { now }); kick(); return { job: publicJob(result) }; },
    start() {
      if (closed || started) return;
      started = true; timer = setInterval(() => { void wake(); }, tickMs); timer.unref?.();
      // Resume the saved Shadow account before the queue first looks for a client.
      void Promise.resolve(session.restore?.()).catch(() => {}).finally(() => kick());
    },
    wake,
    close() {
      closePromise ??= (async () => { closed = true; started = false; clearInterval(timer); await running; await session.close(); store.close(); })();
      return closePromise;
    },
  };
}
