import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import {validateVmPmoManualRevision} from "./vm-pmo-manual-revision.mjs";
import { decideVmPmoRepair, validRepairHistory } from "./vm-pmo-repair.mjs";

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const TERMINAL = new Set(["completed", "blocked", "needs_attention"]);
const STATES = new Set(["waiting_materials", "ready", "preparing", "prepared", "planning", "planned",
  "rendering", "rendered", "delivery_pending", "delivery_confirmed", ...TERMINAL]);
const APPROVAL_STATES = new Set(["reserved", "queued", "submitting", "reconciling", "waiting_approval",
  "waiting_media", "acquiring", "retry_wait", "auth_required", "needs_attention", "dead_letter", "ready", "rejected", "canceled"]);
const LEASE_MS = 60_000;
const MAX_ATTEMPTS = 8;
const MAX_PLAN_ATTEMPTS = 3;
// Planning stops a human may rerun: unresolved word timing, and a package that read the intent
// differently from its fixed patterns (prerelease of the rule comparison).
// INTENT_BLOCKED: the AI stopped itself, often because an evidence command failed (for example the
// sandbox refused to replace evidence/manifest.json); the new attempt reanalyzes in a fresh directory.
const PLAN_RETRY_CODES = ["WORD_ALIGNMENT_UNRESOLVED", "INTENT_RULE_MISMATCH", "INTENT_BLOCKED"];
const PAYLOAD_KEYS = new Set(["binding", "approvalStatus", "acquisition", "prepared", "planStartedAt",
  "runnerStartedAt", "processingNotified", "planSha256", "renderResult", "artifactId", "deliveredFileToken", "completedAt",
  "planAttempt", "retryHistory", "renderRetryHistory", "renderRetryLaunchAt", "renderRetryStartedAt",
  "manualRevision", "downloadFailure", "manualSource", "materialsReadyNotified", "authRequiredSince", "aiRetryHistory",
  "stepTimeoutRetryHistory", "qaRetryHistory", "qaRetryStartedAt", "qaReviewRetryHistory", "qaReviewStartedAt",
  // T1 repair loop: one entry per AI session (planning or repair), see vm-pmo-repair.mjs.
  "repairHistory", "repairPending", "repairDelivery"]);
// QA stops a human may rerun once on the same rendered MP4: a report an older Taskboard could not
// read, or a check an older package judged wrongly. Render and plan are never repeated.
// VM_PMO_QA_BLOCKED is only reopened when QA could not transcribe the MP4 (see the runtime's archiveQa).
const QA_RETRY_CODES = ["QA_REPORT_INVALID", "VM_PMO_QA_FAILED", "VM_PMO_QA_BLOCKED"];
const CODE = /^[A-Z][A-Z0-9_]{1,100}$/u;
const EVENT = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,511}$/u;
const APPROVAL_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const approvalRef = (value) => typeof value === "string" && APPROVAL_REF.test(value);
// A paused Shadow login resumes on reconnect; only a long unattended pause counts as a failed download.
const AUTH_FAILURE_MS = 2 * 60 * 60 * 1000;
const MANUAL_SOURCE_STATES = new Set(["pending", "accepted", "failed"]);
// v3 AI intent step: blocks a human may rerun in the same attempt directory (no automatic retry).
const AI_INTENT_BLOCKS = new Set(["AI_INTENT_TIMEOUT", "AI_INTENT_MISSING", "AI_INTENT_FAILED", "AI_PROVIDER_FAILED",
  "AI_TOOLS_UNAVAILABLE"]);
const MAX_AI_RETRIES = 2;
// A provider refusal, or a sandbox that cannot run FFmpeg, did no planning work, so its reruns do
// not use the AI retry allowance; they share their own cap so a setup problem cannot be rerun without end.
const MAX_AI_PROVIDER_RETRIES = 10;
const AI_SETUP_BLOCKS = new Set(["AI_PROVIDER_FAILED", "AI_TOOLS_UNAVAILABLE"]);
const aiRetryCounts = (history = []) => ({
  provider: history.filter(entry => AI_SETUP_BLOCKS.has(entry.errorCode)).length,
  session: history.filter(entry => !AI_SETUP_BLOCKS.has(entry.errorCode)).length });
// Step 6 (AI picture review) stops a human may rerun: only the AI's reading of the frames repeats;
// the MP4, QA report and frames stay. QA_REVIEW_INVALID is the package refusing the AI's file.
const QA_REVIEW_BLOCKS = new Set(["QA_REVIEW_TIMEOUT", "QA_REVIEW_MISSING", "QA_REVIEW_FAILED", "QA_REVIEW_INVALID"]);
const MAX_QA_REVIEW_RETRIES = 2;

function failure(code) { const error = new Error(code); error.code = code; return error; }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function id(value) { return typeof value === "string" && ID.test(value); }
function packageAlias(value) {
  return typeof value === "string" && value.length > 0 && value === value.trim()
    && !["__proto__", "constructor", "prototype"].includes(value)
    && !/^[./\\]/u.test(value) && !/[\s\u0000-\u001f\u007f"'`:$<>|]/u.test(value);
}
function hash(value) { return createHash("sha256").update(value).digest("hex"); }
// T1 repair loop: the repair the next planning session is asked to make. It stays in the payload;
// it is pending while repairHistory has exactly `sessionIndex` entries (the next session's slot).
const REPAIR_STAGES = new Set(["plan", "render", "qa", "qa_review"]);
const REPAIR_PENDING_KEYS = ["round", "stage", "errorCode", "sessionIndex", "packetPath", "previousIntentPath",
  "cutEvidenceManifest"];
function validRepairPending(value) {
  const absolute = (file) => typeof file === "string" && path.isAbsolute(file);
  return object(value) && Object.keys(value).length === REPAIR_PENDING_KEYS.length
    && REPAIR_PENDING_KEYS.every((key) => Object.hasOwn(value, key))
    && Number.isSafeInteger(value.round) && value.round >= 2 && value.round <= 64
    && REPAIR_STAGES.has(value.stage) && typeof value.errorCode === "string" && CODE.test(value.errorCode)
    && Number.isSafeInteger(value.sessionIndex) && value.sessionIndex >= 0 && absolute(value.packetPath)
    && (value.previousIntentPath === null || absolute(value.previousIntentPath))
    && (value.cutEvidenceManifest === null || absolute(value.cutEvidenceManifest));
}
// T1 repair loop, budget spent: the archived round that was restored and delivered instead.
const REPAIR_DELIVERY_KEYS = ["round", "planSha256", "qaSha256"];
function validRepairDelivery(value) {
  return object(value) && Object.keys(value).length === REPAIR_DELIVERY_KEYS.length
    && REPAIR_DELIVERY_KEYS.every((key) => Object.hasOwn(value, key))
    && Number.isSafeInteger(value.round) && value.round >= 1 && value.round <= 64
    && HASH.test(value.planSha256) && HASH.test(value.qaSha256);
}
/** Which stage a render-step failure belongs to, for the repair packet. */
function repairStage(code) {
  if (code.startsWith("QA_REVIEW_")) return "qa_review";
  if (code.startsWith("VM_PMO_QA_") || code.startsWith("QA_")) return "qa";
  return "render";
}
// A repair requeues the attempt at `prepared`: analyze and evidence stay, every plan/render outcome goes.
const REPAIR_CLEARED = Object.freeze(Object.fromEntries(["planStartedAt", "planSha256", "runnerStartedAt",
  "renderResult", "renderRetryHistory", "renderRetryLaunchAt", "renderRetryStartedAt", "qaRetryHistory",
  "qaRetryStartedAt", "qaReviewRetryHistory", "qaReviewStartedAt"].map((key) => [key, undefined])));

function safeCode(error, fallback = "VM_PMO_OPERATION_FAILED") {
  return typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{1,100}$/u.test(error.code) ? error.code : fallback;
}
function json(value) {
  const text = JSON.stringify(value);
  if (typeof text !== "string" || Buffer.byteLength(text) > 2 * 1024 * 1024)
    throw failure("VM_PMO_STATE_INVALID");
  return text;
}
function timestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(Date.parse(value)).toISOString() === value;
}

/** Maps a stopped approval job to the reason recorded on the run, or null while it can still continue. */
function downloadFailureFor(status, at, authRequiredSince) {
  const evidence = status.approvalEvidence;
  const approved = approvalRef(evidence?.applicationId) && approvalRef(evidence?.instanceCode)
    ? { approved: true, applicationId: evidence.applicationId, instanceCode: evidence.instanceCode }
    : { approved: false };
  const code = CODE.test(status.error?.code ?? "") ? status.error.code : null;
  const failedAt = new Date(at).toISOString();
  if (status.status === "rejected") return { reason: "VM_APPROVAL_REJECTED", approved: false, failedAt };
  if (status.status === "canceled") return { reason: code ?? "VM_APPROVAL_CANCELED", approved: false, failedAt };
  if (status.status === "needs_attention" || status.status === "dead_letter")
    return { reason: code ?? "VM_DOWNLOAD_FAILED", ...approved, failedAt };
  if (status.status === "auth_required" && timestamp(authRequiredSince)
    && at - Date.parse(authRequiredSince) >= AUTH_FAILURE_MS) return { reason: "VM_AUTH_EXPIRED", ...approved, failedAt };
  return null;
}
function downloadFailureValue(value) {
  return object(value) && CODE.test(value.reason ?? "") && typeof value.approved === "boolean"
    && timestamp(value.failedAt)
    && (value.approved ? approvalRef(value.applicationId) && approvalRef(value.instanceCode)
      : value.applicationId === undefined && value.instanceCode === undefined)
    && Object.keys(value).every((key) => ["reason", "approved", "applicationId", "instanceCode", "failedAt"].includes(key));
}
function manualSourceValue(value) {
  return object(value) && typeof value.eventId === "string" && EVENT.test(value.eventId)
    && MANUAL_SOURCE_STATES.has(value.state) && timestamp(value.requestedAt)
    && (value.state === "failed" ? CODE.test(value.reason ?? "") : value.reason === undefined)
    && Object.keys(value).every((key) => ["eventId", "state", "requestedAt", "reason"].includes(key));
}
function operatorAcquisition(value, vmid) {
  return object(value) && value.vmid_binding === "operator_asserted" && value.vmid === vmid
    && HASH.test(value.sha256) && Number.isSafeInteger(value.bytes) && value.bytes > 0
    && Number.isSafeInteger(value.duration_ms) && value.duration_ms > 0
    && [value.path, value.receipt_path].every((file) => typeof file === "string" && path.isAbsolute(file));
}

function frozenIdentity(database, taskId, started = false) {
  const task = database.getTask(taskId);
  const origin = database.getFeishuTaskOrigin(taskId);
  const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
  const outputAttachmentFieldId = origin?.stageSnapshot?.vmWorkflow?.fields?.outputAttachmentFieldId;
  if (!task || task.id !== taskId || task.archivedAt !== null
    || !(started ? ["todo", "queued", "in_progress", "in_review", "done"] : ["todo", "queued"]).includes(task.status)
    || !task.labels?.includes("feishu") || origin?.source !== "feishu-base"
    || origin.packageSource !== "subject-config" || origin.deliverySource !== undefined
    || !["initial", "review"].includes(origin.stageId) || !["manual", "automatic"].includes(origin.executionMode)
    || ![origin.baseToken, origin.tableId, origin.recordId].every(id) || !packageAlias(origin.packageAlias)
    || typeof origin.eventId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_:-]{0,511}$/u.test(origin.eventId)
    || origin.subjectKey !== `${origin.baseToken}:${origin.tableId}`
    || !Number.isSafeInteger(origin.configVersion) || origin.configVersion < 1
    || snapshot?.packageAlias !== origin.packageAlias
    || !Number.isSafeInteger(snapshot.packageRevision) || snapshot.packageRevision < 1
    || snapshot.workflowTemplate?.id !== "vm_pmo_review_video" || snapshot.workflowTemplate.version !== 1
    || !id(outputAttachmentFieldId)
    || origin.stageId === "review" && (!object(origin.stageSnapshot?.reviewParent)
      || origin.stageSnapshot.reviewParent.reviewRound + 1 !== origin.stageSnapshot.reviewRound))
    throw failure("VM_PMO_TASK_NOT_ELIGIBLE");
  return { taskId, outputAttachmentFieldId, origin: Object.fromEntries(["source", "packageSource", "eventId", "baseToken", "tableId",
    "recordId", "subjectKey", "configVersion", "stageId", "packageAlias", "executionMode"].map((key) => [key, origin[key]])),
  stageSnapshot: structuredClone(origin.stageSnapshot),
  packageSnapshot: { packageAlias: snapshot.packageAlias, packageRevision: snapshot.packageRevision,
    workflowTemplate: { id: snapshot.workflowTemplate.id, version: snapshot.workflowTemplate.version } } };
}

function checkedBinding(value, taskId, previous) {
  if (!object(value) || value.taskId !== taskId || !id(value.runId)
    || typeof value.vmid !== "string" || !/^[a-f0-9]{24}$/u.test(value.vmid)
    || (value.approvalJobId !== null && !id(value.approvalJobId))
    || previous && (value.runId !== previous.runId || value.vmid !== previous.vmid
      || previous.approvalJobId && value.approvalJobId !== previous.approvalJobId))
    throw failure("VM_PMO_BINDING_INVALID");
  return { taskId, runId: value.runId, vmid: value.vmid, approvalJobId: value.approvalJobId };
}

function preparedValue(value) {
  if (!object(value) || !HASH.test(value.inputSha256) || !object(value.runnerOptions)
    || ![value.contextPath, value.runnerOptions.contextPath, value.runnerOptions.pythonPath,
      value.runnerOptions.packageRoot].every((file) => typeof file === "string" && path.isAbsolute(file) && !file.includes("\0"))
    || value.contextPath !== value.runnerOptions.contextPath
    || typeof value.outputFilename !== "string" || value.outputFilename !== path.basename(value.outputFilename)
    || !/^[^\u0000-\u001f<>:"/\\|?*]+\.mp4$/iu.test(value.outputFilename)
    || Object.keys(value.runnerOptions).some((key) => !["contextPath", "pythonPath", "packageRoot", "ffprobePath", "ffmpegPath", "timeoutMs"].includes(key)))
    throw failure("VM_PMO_PREPARATION_INVALID");
  return { contextPath: value.contextPath, inputSha256: value.inputSha256,
    outputFilename: value.outputFilename, runnerOptions: structuredClone(value.runnerOptions) };
}

function checkedResult(result, mode, previousPlanSha256) {
  if (!object(result)) throw failure("VM_PMO_RUN_RESULT_INVALID");
  if (["blocked", "failed"].includes(result.status)) return { status: result.status, errorCode: safeCode({ code: result.errorCode }, "VM_PMO_PACKAGE_BLOCKED") };
  if (!HASH.test(result.planSha256) || previousPlanSha256 && result.planSha256 !== previousPlanSha256)
    throw failure("VM_PMO_RUN_RESULT_INVALID");
  if (mode === "plan") {
    if (result.status !== "ready") throw failure("VM_PMO_RUN_RESULT_INVALID");
    return { status: "ready", planSha256: result.planSha256 };
  }
  const artifact = result.artifact;
  if (result.status !== "rendered" || artifact?.kind !== "review_mp4"
    || typeof artifact.path !== "string" || !path.isAbsolute(artifact.path) || !HASH.test(artifact.sha256)
    || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1
    || !Number.isSafeInteger(artifact.duration_ms) || artifact.duration_ms < 1
    || artifact.width !== 1920 || artifact.height !== 1080 || artifact.fps !== 25
    || artifact.has_audio !== true || artifact.full_decode_passed !== true)
    throw failure("VM_PMO_RUN_RESULT_INVALID");
  return { status: "rendered", planSha256: result.planSha256, artifact: structuredClone(artifact) };
}

/** Durable orchestration only. Network, immutable file preparation, scheduler and runner adapters
 * are injected. Every adapter is server-owned; this service never interprets a task description.
 * prepareInput/registerArtifact and both notification hooks must be idempotent by runId.
 * recoverOffline must validate an existing receipt or return null, and must never launch a process. */
export function createVmPmoOrchestrator({ database, bindings, canExecute, acquireSlot, prepareInput,
  runOffline, recoverOffline, registerArtifact, delivery, verifyRetryInput, validateSavedPlan,
  archiveQa = async () => { throw failure("VM_PMO_RETRY_NOT_ALLOWED"); },
  // T1 repair loop, both or neither: `repairBudget` from resolveVmPmoRepairBudget, and
  // `prepareRepair({run, round, stage, errorCode, decision})` which archives the round, writes the
  // repair packet and returns {packetPath, previousIntentPath, cutEvidenceManifest}, or null for a run
  // that is not AI intent (it then stops as before).
  repairBudget = null, prepareRepair = null,
  // Budget spent: `deliverBestRound({run, round, stage, errorCode, decision})` archives the failed round,
  // restores the best archived one and returns {round, planSha256, qaSha256, renderResult}, or null
  // when no round rendered a usable file (the run then stops for a person).
  deliverBestRound = null,
  onRunStarted = async () => {},
  onCompleted = async () => {}, onAttention = async () => {},
  materialEdges = async () => ({}), onMaterialsReady = async () => {}, onDownloadFailed = async () => {},
  now = Date.now, tickMs = 5_000 } = {}) {
  const db = database?.database;
  if (!db || [database?.getTask, database?.getFeishuTaskOrigin, database?.getFeishuTaskPackageSnapshot,
    bindings?.reserve, bindings?.reconcile, bindings?.status, canExecute, acquireSlot, prepareInput,
    runOffline, recoverOffline, registerArtifact, delivery?.enqueue, delivery?.get, verifyRetryInput,
    validateSavedPlan, archiveQa, onRunStarted,
    onCompleted, onAttention, materialEdges, onMaterialsReady, onDownloadFailed, now]
    .some((callback) => typeof callback !== "function")
    || !Number.isSafeInteger(tickMs) || tickMs < 100)
    throw failure("VM_PMO_SERVICE_INVALID");
  db.exec(`CREATE TABLE IF NOT EXISTS vm_pmo_runs (
    run_id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE, identity_json TEXT NOT NULL,
    identity_sha256 TEXT NOT NULL, state TEXT NOT NULL, payload_json TEXT NOT NULL,
    lease_token TEXT, lease_until INTEGER, attempt_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL, error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`);
  const active = new Map();
  let closed = false;
  let timer;
  // Wake passes in flight: close waits for them so no pass pumps after the service is closed.
  const passes = new Set();

  function fromRow(row) {
    if (!row) return null;
    let identity, payload;
    try { identity = JSON.parse(row.identity_json); payload = JSON.parse(row.payload_json); }
    catch { throw failure("VM_PMO_STATE_INVALID"); }
    if (!id(row.run_id) || !id(row.task_id) || !object(identity) || !object(payload)
      || Object.keys(payload).some((key) => !PAYLOAD_KEYS.has(key))
      || identity.taskId !== row.task_id || !id(identity.outputAttachmentFieldId)
      || row.identity_sha256 !== hash(row.identity_json)
      || !STATES.has(row.state) || !Number.isSafeInteger(row.attempt_count) || row.attempt_count < 0)
      throw failure("VM_PMO_STATE_INVALID");
    try {
      checkedBinding(payload.binding, row.task_id);
      if (payload.binding.runId !== row.run_id || !APPROVAL_STATES.has(payload.approvalStatus)
        || ["planStartedAt", "runnerStartedAt", "completedAt"].some((key) => payload[key] !== undefined && !timestamp(payload[key]))
        || payload.prepared !== undefined && !preparedValue(payload.prepared)
        || payload.planSha256 !== undefined && !HASH.test(payload.planSha256)
        || payload.artifactId !== undefined && !id(payload.artifactId)
        || payload.deliveredFileToken !== undefined && !id(payload.deliveredFileToken)
        || payload.processingNotified !== undefined && typeof payload.processingNotified !== "boolean")
        throw failure("VM_PMO_STATE_INVALID");
      if (payload.renderRetryLaunchAt !== undefined && (!timestamp(payload.renderRetryLaunchAt)
        || !payload.renderRetryHistory?.length)
        || payload.renderRetryStartedAt !== undefined && (!timestamp(payload.renderRetryStartedAt)
          || !payload.renderRetryHistory?.length))
        throw failure("VM_PMO_STATE_INVALID");
      if (payload.qaRetryHistory !== undefined && (!Array.isArray(payload.qaRetryHistory)
        || payload.qaRetryHistory.length !== 1 || payload.qaRetryHistory.some((entry) => !object(entry)
          || Object.keys(entry).length !== 3 || !QA_RETRY_CODES.includes(entry.errorCode)
          || !timestamp(entry.failedAt) || !timestamp(entry.runnerStartedAt)))
        || payload.qaRetryStartedAt !== undefined && (!timestamp(payload.qaRetryStartedAt)
          || !payload.qaRetryHistory?.length))
        throw failure("VM_PMO_STATE_INVALID");
      if (payload.renderResult !== undefined
        && checkedResult(payload.renderResult, "render", payload.planSha256).status !== "rendered")
        throw failure("VM_PMO_STATE_INVALID");
      if (payload.manualRevision !== undefined) validateVmPmoManualRevision(payload.manualRevision);
      if (payload.repairHistory !== undefined && !validRepairHistory(payload.repairHistory)
        || payload.repairPending !== undefined && !validRepairPending(payload.repairPending)
        || payload.repairDelivery !== undefined && (!validRepairDelivery(payload.repairDelivery)
          || payload.repairDelivery.planSha256 !== payload.planSha256))
        throw failure("VM_PMO_STATE_INVALID");
      if (payload.downloadFailure !== undefined && !downloadFailureValue(payload.downloadFailure)
        || payload.manualSource !== undefined && !manualSourceValue(payload.manualSource)
        || payload.materialsReadyNotified !== undefined && payload.materialsReadyNotified !== true
        || payload.authRequiredSince !== undefined && !timestamp(payload.authRequiredSince))
        throw failure("VM_PMO_STATE_INVALID");
      if (payload.planAttempt !== undefined && (!Number.isSafeInteger(payload.planAttempt)
        || payload.planAttempt < 1 || payload.planAttempt > MAX_PLAN_ATTEMPTS)
        || payload.retryHistory !== undefined && (!Array.isArray(payload.retryHistory)
          || payload.retryHistory.length > MAX_PLAN_ATTEMPTS - 1
          || payload.retryHistory.some((entry) => !object(entry) || !Number.isSafeInteger(entry.planAttempt)
            || entry.planAttempt < 1 || entry.planAttempt >= MAX_PLAN_ATTEMPTS
            || !["WORD_ALIGNMENT_UNRESOLVED","UNSUPPORTED_INSTRUCTION","INTENT_RULE_MISMATCH","INTENT_BLOCKED"].includes(entry.errorCode)
            || !timestamp(entry.failedAt)
            || !HASH.test(entry.inputSha256)))
        || payload.aiRetryHistory !== undefined && (!Array.isArray(payload.aiRetryHistory)
          || aiRetryCounts(payload.aiRetryHistory).session > MAX_AI_RETRIES
          || aiRetryCounts(payload.aiRetryHistory).provider > MAX_AI_PROVIDER_RETRIES
          || payload.aiRetryHistory.some((entry) => !object(entry) || Object.keys(entry).length !== 2
            || !AI_INTENT_BLOCKS.has(entry.errorCode) || !timestamp(entry.failedAt)))
        || payload.renderRetryHistory !== undefined && (!Array.isArray(payload.renderRetryHistory)
          || payload.renderRetryHistory.length > 1
          || payload.renderRetryHistory.some(value => !timestamp(value)))
        || payload.qaReviewRetryHistory !== undefined && (!Array.isArray(payload.qaReviewRetryHistory)
          || payload.qaReviewRetryHistory.length > MAX_QA_REVIEW_RETRIES
          || payload.qaReviewRetryHistory.some((entry) => !object(entry) || Object.keys(entry).length !== 2
            || !QA_REVIEW_BLOCKS.has(entry.errorCode) || !timestamp(entry.failedAt)))
        || payload.qaReviewStartedAt !== undefined && (!timestamp(payload.qaReviewStartedAt)
          || !payload.qaReviewRetryHistory?.length))
        throw failure("VM_PMO_STATE_INVALID");
    } catch { throw failure("VM_PMO_STATE_INVALID"); }
    return { runId: row.run_id, taskId: row.task_id, state: row.state, identity,
      ...payload, attemptCount: row.attempt_count, nextAttemptAt: row.next_attempt_at,
      errorCode: row.error_code, createdAt: row.created_at, updatedAt: row.updated_at,
      leaseToken: row.lease_token, leaseUntil: row.lease_until };
  }
  function get(runId) {
    if (!id(runId)) throw failure("VM_PMO_INPUT_INVALID");
    return fromRow(db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId));
  }
  function getForTask(taskId) {
    if (!id(taskId)) throw failure("VM_PMO_INPUT_INVALID");
    return fromRow(db.prepare("SELECT * FROM vm_pmo_runs WHERE task_id = ?").get(taskId));
  }
  function list() { return db.prepare("SELECT * FROM vm_pmo_runs ORDER BY created_at, run_id").all().map(fromRow); }
  function assertCurrent(run) {
    // A requeued repair round has already rendered once (the task went in_progress), even though the
    // requeue cleared runnerStartedAt, so its identity is checked as a started run.
    const current = frozenIdentity(database, run.taskId, Boolean(run.runnerStartedAt || run.repairPending));
    // Pre-review initial runs froze the same identity without a stageSnapshot.
    // Preserve their evidence and all original checks; new/review runs stay strict.
    if (run.identity.origin?.stageId === "initial" && !Object.hasOwn(run.identity, "stageSnapshot")) {
      const { stageSnapshot, ...legacyCurrent } = current;
      if (json(legacyCurrent) === json(run.identity)) return;
    }
    if (json(current) !== json(run.identity)) throw failure("VM_PMO_TASK_IDENTITY_CHANGED");
  }
  function update(runId, owner, state, patch = {}, errorCode = null, attempts, next = now()) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    if (!row || row.lease_token !== owner || row.lease_until <= now()) throw failure("VM_PMO_LEASE_LOST");
    const payload = { ...JSON.parse(row.payload_json), ...patch };
    const changed = db.prepare(`UPDATE vm_pmo_runs SET state = ?, payload_json = ?, error_code = ?,
      attempt_count = ?, next_attempt_at = ?, updated_at = ? WHERE run_id = ? AND lease_token = ? AND lease_until > ?`)
      .run(state, json(payload), errorCode, attempts ?? row.attempt_count, next, now(), runId, owner, now());
    if (changed.changes !== 1) throw failure("VM_PMO_LEASE_LOST");
    const updated = get(runId);
    if (["blocked", "needs_attention"].includes(state) && row.state !== state) {
      try { Promise.resolve(onAttention({ run: updated })).catch(() => {}); } catch {}
    }
    return updated;
  }
  async function register({ taskId } = {}) {
    if (closed || !id(taskId)) throw failure("VM_PMO_INPUT_INVALID");
    const existing = fromRow(db.prepare("SELECT * FROM vm_pmo_runs WHERE task_id = ?").get(taskId));
    if (existing) { assertCurrent(existing); return existing; }
    const identity = frozenIdentity(database, taskId);
    const reviewParent = identity.origin.stageId === "review" ? identity.stageSnapshot.reviewParent : null;
    const binding = checkedBinding(reviewParent ? { taskId, runId: randomUUID(),
      vmid: identity.stageSnapshot.vmContext?.vmid, approvalJobId: null }
      : await bindings.reserve(taskId), taskId);
    if (json(frozenIdentity(database, taskId)) !== json(identity)) throw failure("VM_PMO_TASK_IDENTITY_CHANGED");
    const value = json(identity);
    // A rebased review cuts the original VM source verified for the root initial run; otherwise the parent MP4.
    const reviewSource = reviewParent ? identity.stageSnapshot.reviewSource : undefined;
    const payload = reviewParent ? { binding, approvalStatus: "ready", acquisition: reviewSource
      ? structuredClone(reviewSource.acquisition) : {
        path: reviewParent.localPath, sha256: reviewParent.sha256, bytes: reviewParent.bytes,
        duration_ms: reviewParent.durationMs, vmid_binding: "managed_review_parent",
        vmid: identity.stageSnapshot.vmContext.vmid,
      }, planAttempt: 1, retryHistory: [] } : { binding, approvalStatus: "reserved", planAttempt: 1, retryHistory: [] };
    db.prepare(`INSERT INTO vm_pmo_runs (run_id, task_id, identity_json, identity_sha256,
      state, payload_json, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(binding.runId, taskId, value, hash(value), reviewParent ? "ready" : "waiting_materials",
        json(payload), now(), now(), now());
    const saved = get(binding.runId);
    if (!saved || json(saved.identity) !== value || saved.taskId !== taskId)
      throw failure("VM_PMO_TASK_IDENTITY_CHANGED");
    return saved;
  }
  async function recoverBindingConflict(runId) {
    let run = get(runId);
    if (!run || run.state !== "needs_attention" || run.errorCode !== "VM_TASK_BINDING_CONFLICT"
      || run.runnerStartedAt || run.planStartedAt || run.prepared || run.planSha256 || run.renderResult
      || run.artifactId || run.deliveredFileToken) return run;
    assertCurrent(run);
    const status = await bindings.status(run.taskId);
    checkedBinding(status, run.taskId, run.binding);
    if (status.status !== "ready" || status.acquisition?.vmid_binding !== "vm_api_verified") return get(runId);
    assertCurrent(run);

    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    if (!row) throw failure("VM_PMO_RUN_NOT_FOUND");
    let payload;
    try { payload = JSON.parse(row.payload_json); } catch { throw failure("VM_PMO_STATE_INVALID"); }
    if (payload.runnerStartedAt || payload.planStartedAt || payload.prepared || payload.planSha256
      || payload.renderResult || payload.artifactId || payload.deliveredFileToken) return get(runId);
    const nextPayload = json({ ...payload, binding: run.binding, approvalStatus: "ready",
      acquisition: structuredClone(status.acquisition) });
    db.exec("BEGIN IMMEDIATE");
    try {
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'ready',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND state = 'needs_attention'
        AND error_code = 'VM_TASK_BINDING_CONFLICT' AND identity_sha256 = ? AND payload_json = ?
        AND lease_token IS NULL`).run(nextPayload, now(), now(), runId, row.identity_sha256, row.payload_json);
      db.exec("COMMIT");
      if (changed.changes !== 1) return get(runId);
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return pump(runId);
  }
  async function recoverBindingConflicts() {
    const results = [];
    for (const run of list()) {
      if (run.state !== "needs_attention" || run.errorCode !== "VM_TASK_BINDING_CONFLICT"
        || run.runnerStartedAt || run.planStartedAt || run.prepared || run.planSha256 || run.renderResult
        || run.artifactId || run.deliveredFileToken) continue;
      try {
        const recovered = await recoverBindingConflict(run.runId);
        results.push({ runId: run.runId, state: recovered?.state ?? "missing" });
      } catch (error) {
        results.push({ runId: run.runId, state: "needs_attention", errorCode: safeCode(error) });
      }
    }
    return results;
  }
  async function retryApproval(runId, {beforeCommit = () => {},manualRevision} = {}) {
    const run = get(runId);
    if (!run || run.state !== "blocked" || run.errorCode !== "VM_APPLICANT_CHANGED"
      || run.identity.origin.stageId !== "initial" || run.approvalStatus !== "reserved"
      || run.binding.approvalJobId !== null || run.acquisition || run.prepared || run.planStartedAt
      || run.runnerStartedAt || run.planSha256 || run.renderResult || run.artifactId
      || run.deliveredFileToken || run.completedAt || run.leaseToken)
      throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    assertCurrent(run);
    const status = await bindings.status(run.taskId);
    checkedBinding(status,run.taskId,run.binding);
    if (status.status !== "reserved" || status.approvalJobId !== null)
      throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    if (run.manualRevision !== undefined) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    const revision = manualRevision === undefined ? undefined : validateVmPmoManualRevision(manualRevision);
    const row = db.prepare("SELECT identity_sha256,payload_json FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const nextPayload = revision === undefined ? row.payload_json
      : json({...JSON.parse(row.payload_json),manualRevision:revision});
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      assertCurrent(run);
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'waiting_materials',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'blocked' AND error_code = 'VM_APPLICANT_CHANGED'
        AND identity_sha256 = ? AND payload_json = ? AND lease_token IS NULL`)
        .run(nextPayload,now(),now(),runId,run.taskId,row.identity_sha256,row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) {db.exec("ROLLBACK");throw error;}
    return get(runId);
  }
  async function retryManualRevision(runId,manualRevision,{beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (run?.state === "blocked" && run.errorCode === "VM_PMO_RECORD_CHANGED") {
      if (run.identity.origin.stageId !== "initial" || !run.manualRevision || !run.acquisition
        || (run.planAttempt ?? 1) <= 1 || (run.planAttempt ?? 1) > MAX_PLAN_ATTEMPTS
        || run.prepared || run.planStartedAt || run.runnerStartedAt || run.planSha256
        || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt || run.leaseToken
        || json(validateVmPmoManualRevision(manualRevision)) !== json(run.manualRevision))
        throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      assertCurrent(run);
      await verifyRetryInput({run});
      db.exec("BEGIN IMMEDIATE");
      try {
        beforeCommit();
        assertCurrent(run);
        const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'ready',error_code = NULL,
          attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
          AND state = 'blocked' AND error_code = 'VM_PMO_RECORD_CHANGED'
          AND identity_sha256 = ? AND payload_json = ? AND lease_token IS NULL`)
          .run(now(),now(),runId,run.taskId,row.identity_sha256,row.payload_json);
        if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
        db.exec("COMMIT");
      } catch(error) {db.exec("ROLLBACK");throw error;}
      return get(runId);
    }
    if (!run || run.state !== "blocked" || run.errorCode !== "UNSUPPORTED_INSTRUCTION"
      || !run.planStartedAt || !run.prepared || !run.acquisition || run.runnerStartedAt
      || run.planSha256 || run.renderResult || run.artifactId || run.deliveredFileToken
      || run.completedAt || run.leaseToken) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    const planAttempt = run.planAttempt ?? 1;
    if (planAttempt >= MAX_PLAN_ATTEMPTS) throw failure("VM_PMO_RETRY_LIMIT");
    assertCurrent(run);
    await verifyRetryInput({run});
    const revision = validateVmPmoManualRevision(manualRevision,
      {sourceSha256:run.acquisition.sha256,durationMs:run.acquisition.duration_ms});
    assertCurrent(run);
    const history = [...(run.retryHistory ?? []),{planAttempt,errorCode:run.errorCode,
      failedAt:new Date(now()).toISOString(),inputSha256:run.prepared.inputSha256}];
    const nextValue = Object.fromEntries(Object.entries(run).filter(([key])=>PAYLOAD_KEYS.has(key)));
    delete nextValue.prepared;
    delete nextValue.planStartedAt;
    nextValue.planAttempt = planAttempt + 1;
    nextValue.retryHistory = history;
    nextValue.manualRevision = revision;
    const nextPayload = json(nextValue);
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      assertCurrent(run);
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'ready',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'blocked' AND error_code = 'UNSUPPORTED_INSTRUCTION'
        AND identity_sha256 = ? AND payload_json = ? AND lease_token IS NULL`)
        .run(nextPayload,now(),now(),runId,run.taskId,row.identity_sha256,row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch(error) {db.exec("ROLLBACK");throw error;}
    return get(runId);
  }
  async function retryPlan(runId, {beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || run.state !== "blocked" || !PLAN_RETRY_CODES.includes(run.errorCode)
      || !run.planStartedAt || !run.prepared || !run.acquisition || run.runnerStartedAt
      || run.planSha256 || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt)
      throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    const planAttempt = run.planAttempt ?? 1;
    if (planAttempt >= MAX_PLAN_ATTEMPTS) throw failure("VM_PMO_RETRY_LIMIT");
    assertCurrent(run);
    await verifyRetryInput({ run });
    assertCurrent(run);

    const history = [...(run.retryHistory ?? []), { planAttempt, errorCode: run.errorCode,
      failedAt: new Date(now()).toISOString(), inputSha256: run.prepared.inputSha256 }];
    const nextValue = Object.fromEntries(Object.entries(run).filter(([key]) => PAYLOAD_KEYS.has(key)));
    delete nextValue.prepared;
    delete nextValue.planStartedAt;
    nextValue.planAttempt = planAttempt + 1;
    nextValue.retryHistory = history;
    const nextPayload = json(nextValue);
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'ready',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'blocked' AND error_code IN (${PLAN_RETRY_CODES.map(() => "?").join(", ")})
        AND payload_json = ? AND lease_token IS NULL`)
        .run(nextPayload, now(), now(), runId, run.taskId, ...PLAN_RETRY_CODES, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(runId);
  }
  /** Rerun only the AI intent step of the same attempt: same input, analyze result and evidence.
   * The driver moves any intent left behind into the new session's evidence directory. */
  async function retryAiIntent(runId, {beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || run.state !== "blocked" || !AI_INTENT_BLOCKS.has(run.errorCode)
      || !run.planStartedAt || !run.prepared || !run.acquisition || run.runnerStartedAt
      || run.planSha256 || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt)
      throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    const counts = aiRetryCounts(run.aiRetryHistory);
    if (AI_SETUP_BLOCKS.has(run.errorCode) ? counts.provider >= MAX_AI_PROVIDER_RETRIES
      : counts.session >= MAX_AI_RETRIES) throw failure("VM_PMO_RETRY_LIMIT");
    assertCurrent(run);
    await verifyRetryInput({ run });
    assertCurrent(run);
    const payload = JSON.parse(row.payload_json);
    payload.aiRetryHistory = [...(run.aiRetryHistory ?? []),
      { errorCode: run.errorCode, failedAt: new Date(now()).toISOString() }];
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'prepared',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'blocked' AND error_code = ? AND payload_json = ? AND lease_token IS NULL`)
        .run(json(payload), now(), now(), runId, run.taskId, run.errorCode, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(runId);
  }
  /** A run whose approved download produced a verified file may continue with that file after a stop
   * that left no work behind: the download reported "outcome unknown"; the record's status option
   * stopped preparation; or a later subject version carries every binding unchanged and the run
   * stopped on config drift. The caller re-verifies the bound approval and the receipt, and nothing
   * is re-requested or re-approved. */
  const RESUME_CODES = ["VM_DOWNLOAD_FAILED", "VM_RECORD_STATUS_CHANGED", "VM_PMO_CONFIG_CHANGED"];
  // The same fields a retry re-verifies; the receipt and bytes must be this run's own evidence.
  const ACQUISITION_KEYS = ["receipt_path", "path", "sha256", "bytes", "duration_ms", "vmid_binding"];
  async function resumeDownloadedSource(runId, acquisition, {beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || run.state !== "blocked" || !RESUME_CODES.includes(run.errorCode)
      // An unknown outcome needs proof the application was approved; an adopted material already has it.
      || run.errorCode === "VM_DOWNLOAD_FAILED" && run.downloadFailure?.approved !== true
      // Config drift is only resumable when a material was already adopted under that approval.
      || run.errorCode === "VM_PMO_CONFIG_CHANGED" && !run.acquisition
      || run.identity.origin.stageId !== "initial" || run.prepared || run.planStartedAt
      || run.runnerStartedAt || run.planSha256 || run.renderResult || run.artifactId
      || run.deliveredFileToken || run.completedAt || run.leaseToken
      || run.manualSource !== undefined
      || !object(acquisition) || acquisition.vmid_binding !== "vm_api_verified"
      || acquisition.vmid !== undefined && acquisition.vmid !== run.binding.vmid
      // A material adopted earlier is reused as-is; the verified one only fills an empty slot.
      || run.acquisition !== undefined
        && ACQUISITION_KEYS.some(key => run.acquisition[key] !== acquisition[key]))
      throw failure("VM_PMO_RESUME_NOT_ALLOWED");
    assertCurrent(run);
    // The receipt was verified against the approved application, so the run's approval is ready again;
    // leaving the earlier stop recorded here would refuse its own planning retry.
    const payload = json({ ...JSON.parse(row.payload_json), approvalStatus: "ready",
      acquisition: structuredClone(acquisition) });
    const codes = RESUME_CODES.map(() => "?").join(", ");
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      // Taskboard's own "materials ready" write, or the operator, may already have moved the status.
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'ready',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'blocked' AND error_code IN (${codes}) AND payload_json = ? AND lease_token IS NULL`)
        .run(payload, now(), now(), runId, run.taskId, ...RESUME_CODES, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RESUME_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(runId);
  }
  async function retryValidatedPlan(runId, {beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || run.state !== "needs_attention" || run.errorCode !== "PLAN_INVALID"
      || !run.planStartedAt || !run.prepared || !run.acquisition || run.runnerStartedAt
      || run.planSha256 || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt)
      throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    assertCurrent(run);
    await verifyRetryInput({ run });
    const checked = checkedResult(await validateSavedPlan({ run }), "plan");
    assertCurrent(run);
    const payload = json({ ...JSON.parse(row.payload_json), planSha256: checked.planSha256 });
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'planned',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'needs_attention' AND error_code = 'PLAN_INVALID' AND payload_json = ? AND lease_token IS NULL`)
        .run(payload, now(), now(), runId, run.taskId, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(runId);
  }
  /** A picture review that timed out, wrote nothing, failed, or wrote a file the package refused may
   * be read again by a new AI session the operator authorized. Render and QA are not repeated: the
   * render step re-enters in `qa-review` mode, keeps the first render start evidence and records the
   * AI session's spawn as this rerun's start. Each rerun is spent whether or not it succeeds. */
  async function retryQaReview(runId, {beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || run.state !== "blocked" || !QA_REVIEW_BLOCKS.has(run.errorCode)
      || !run.runnerStartedAt || !run.planSha256 || !run.prepared || !run.acquisition
      || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt
      || run.qaRetryHistory?.length && !run.qaRetryStartedAt)
      throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    if ((run.qaReviewRetryHistory?.length ?? 0) >= MAX_QA_REVIEW_RETRIES) throw failure("VM_PMO_RETRY_LIMIT");
    assertCurrent(run);
    await verifyRetryInput({ run });
    const checked = checkedResult(await validateSavedPlan({ run }), "plan");
    if (checked.planSha256 !== run.planSha256) throw failure("VM_PMO_RETRY_PLAN_CHANGED");
    assertCurrent(run);
    const payload = JSON.parse(row.payload_json);
    payload.qaReviewRetryHistory = [...(run.qaReviewRetryHistory ?? []),
      { errorCode: run.errorCode, failedAt: new Date(now()).toISOString() }];
    delete payload.qaReviewStartedAt;
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'planned',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'blocked' AND error_code = ? AND payload_json = ? AND lease_token IS NULL`)
        .run(json(payload), now(), now(), runId, run.taskId, run.errorCode, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(runId);
  }
  async function retryFailedRender(runId, {beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || run.state !== "needs_attention" || run.errorCode !== "VM_PMO_START_EVIDENCE_FAILED"
      || !run.runnerStartedAt || !run.planSha256 || !run.prepared || !run.acquisition
      || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt
      || run.renderRetryHistory?.length) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    assertCurrent(run);
    await verifyRetryInput({run});
    beforeCommit();
    const checked = checkedResult(await validateSavedPlan({run}),"plan");
    if (checked.planSha256 !== run.planSha256) throw failure("VM_PMO_RETRY_PLAN_CHANGED");
    assertCurrent(run);
    const payload = JSON.parse(row.payload_json);
    payload.renderRetryHistory = [run.runnerStartedAt];
    delete payload.processingNotified;
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'planned',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'needs_attention' AND error_code = 'VM_PMO_START_EVIDENCE_FAILED'
        AND payload_json = ? AND lease_token IS NULL`)
        .run(json(payload),now(),now(),runId,run.taskId,row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) {db.exec("ROLLBACK");throw error;}
    return get(runId);
  }
  /** Rerun the package QA once on the same rendered MP4. The caller re-verifies the approval,
   * receipt and source, the saved plan and the MP4; the previous QA files are archived (never
   * overwritten) before the run is queued. The pending rerun runs only QA, keeps the first render
   * start evidence, and still waits on the automatic-execution switch. */
  async function retryQa(runId, {beforeCommit = () => {}} = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || !(run.state === "needs_attention" && run.errorCode === "QA_REPORT_INVALID"
        || run.state === "blocked" && ["VM_PMO_QA_FAILED", "VM_PMO_QA_BLOCKED"].includes(run.errorCode))
      || !run.runnerStartedAt || !run.planSha256 || !run.prepared || !run.acquisition
      || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt
      || run.renderRetryLaunchAt && !run.renderRetryStartedAt)
      throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    if (run.qaRetryHistory?.length || run.qaReviewRetryHistory?.length) throw failure("VM_PMO_RETRY_LIMIT");
    assertCurrent(run);
    await verifyRetryInput({ run });
    assertCurrent(run);
    beforeCommit();
    await archiveQa({ run });
    assertCurrent(run);
    const payload = JSON.parse(row.payload_json);
    payload.qaRetryHistory = [{ errorCode: run.errorCode, failedAt: new Date(now()).toISOString(),
      runnerStartedAt: run.runnerStartedAt }];
    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'planned',payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = ? AND error_code = ? AND payload_json = ? AND lease_token IS NULL`)
        .run(json(payload), now(), now(), runId, run.taskId, run.state, run.errorCode, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(runId);
  }
  /**
   * A run that hit the step timeout is stuck in `needs_attention` with no way
   * back: the failed child was signalled, so neither stage left a result, and
   * no retry entry covers this code. The operator can rerun the same stage
   * once from the same frozen plan/input. A run that already produced output is
   * never reopened — that evidence may belong to a stage that finished.
   */
  async function retryStepTimeout(runId, { beforeCommit = () => {} } = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run) throw failure("VM_PMO_RUN_NOT_FOUND");
    if (run.state !== "needs_attention" || run.errorCode !== "VM_PMO_RUN_TIMEOUT"
      || !run.prepared || !run.acquisition || !run.planStartedAt
      || run.renderResult || run.artifactId || run.deliveredFileToken || run.completedAt
      || run.stepTimeoutRetryHistory?.length) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    assertCurrent(run);
    await verifyRetryInput({ run });

    // Timed out while planning: nothing was produced, so plan again.
    // Timed out while rendering: the saved plan is reused and only render reruns.
    const timedOutInRender = Boolean(run.planSha256);
    if (timedOutInRender) {
      const checked = checkedResult(await validateSavedPlan({ run }), "plan");
      if (checked.planSha256 !== run.planSha256) throw failure("VM_PMO_RETRY_PLAN_CHANGED");
    }
    assertCurrent(run);

    const payload = JSON.parse(row.payload_json);
    payload.stepTimeoutRetryHistory = [{
      errorCode: run.errorCode,
      failedAt: new Date(run.updatedAt).toISOString(),
      stage: timedOutInRender ? "render" : "plan",
    }];
    // The retried stage must start clean, so its own start evidence is cleared.
    if (timedOutInRender) delete payload.runnerStartedAt;
    else { delete payload.planStartedAt; delete payload.planSha256; }
    payload.processingNotified = false;

    db.exec("BEGIN IMMEDIATE");
    try {
      beforeCommit();
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = ?,payload_json = ?,error_code = NULL,
        attempt_count = 0,next_attempt_at = ?,updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'needs_attention' AND error_code = 'VM_PMO_RUN_TIMEOUT'
        AND payload_json = ? AND lease_token IS NULL`)
        .run(timedOutInRender ? "planned" : "prepared", json(payload), now(), now(),
          runId, run.taskId, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(runId);
  }
  function claim(runId) {
    const owner = randomUUID();
    const changed = db.prepare(`UPDATE vm_pmo_runs SET lease_token = ?, lease_until = ?
      WHERE run_id = ? AND state NOT IN ('completed', 'blocked', 'needs_attention')
        AND next_attempt_at <= ? AND (lease_token IS NULL OR lease_until <= ?)`)
      .run(owner, now() + LEASE_MS, runId, now(), now());
    return changed.changes === 1 ? owner : null;
  }
  async function notifyDownloadFailed(run, slot) {
    try { await onDownloadFailed({ run, slot }); } catch { /* The runtime re-enqueues on its next start. */ }
  }
  function manualSourceEligible(run) {
    return run?.state === "blocked" && run.errorCode === "VM_DOWNLOAD_FAILED"
      && run.identity.origin.stageId === "initial" && run.downloadFailure?.approved === true
      && !run.acquisition && !run.prepared && !run.planStartedAt && !run.runnerStartedAt && !run.planSha256
      && !run.renderResult && !run.artifactId && !run.deliveredFileToken && !run.completedAt && !run.leaseToken;
  }
  function changeBlockedRun(run, row, state, payload, errorCode) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const changed = db.prepare(`UPDATE vm_pmo_runs SET state = ?, payload_json = ?, error_code = ?,
        attempt_count = 0, next_attempt_at = ?, updated_at = ? WHERE run_id = ? AND task_id = ?
        AND state = 'blocked' AND error_code = 'VM_DOWNLOAD_FAILED' AND payload_json = ? AND lease_token IS NULL`)
        .run(state, json(payload), errorCode, now(), now(), run.runId, run.taskId, row.payload_json);
      if (changed.changes !== 1) throw failure("VM_PMO_MANUAL_SOURCE_NOT_ALLOWED");
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
    return get(run.runId);
  }
  /** Records an operator source request for an approved run whose automatic download stopped. */
  function requestManualSource(runId, { eventId } = {}) {
    if (typeof eventId !== "string" || !EVENT.test(eventId)) throw failure("VM_PMO_INPUT_INVALID");
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run) throw failure("VM_PMO_RUN_NOT_FOUND");
    if (run.manualSource?.eventId === eventId) return run;
    if (!manualSourceEligible(run) || run.manualSource?.state === "pending")
      throw failure("VM_PMO_MANUAL_SOURCE_NOT_ALLOWED");
    assertCurrent(run);
    const payload = { ...JSON.parse(row.payload_json),
      manualSource: { eventId, state: "pending", requestedAt: new Date(now()).toISOString() } };
    return changeBlockedRun(run, row, "blocked", payload, "VM_DOWNLOAD_FAILED");
  }
  /** Completes a pending request: binds the verified operator source, or records why it was refused. */
  function completeManualSource(runId, { eventId, acquisition, failureCode } = {}) {
    const row = db.prepare("SELECT * FROM vm_pmo_runs WHERE run_id = ?").get(runId);
    const run = fromRow(row);
    if (!run || run.manualSource?.eventId !== eventId || run.manualSource.state !== "pending"
      || !manualSourceEligible(run)) throw failure("VM_PMO_MANUAL_SOURCE_NOT_ALLOWED");
    assertCurrent(run);
    const payload = JSON.parse(row.payload_json);
    if (acquisition !== undefined) {
      if (!operatorAcquisition(acquisition, run.binding.vmid)) throw failure("VM_PMO_ACQUISITION_INVALID");
      payload.acquisition = structuredClone(acquisition);
      payload.manualSource = { ...run.manualSource, state: "accepted" };
      // The operator already moved the status to the ready option.
      payload.materialsReadyNotified = true;
      return changeBlockedRun(run, row, "ready", payload, null);
    }
    payload.manualSource = { ...run.manualSource, state: "failed",
      reason: CODE.test(failureCode ?? "") ? failureCode : "VM_MANUAL_SOURCE_FAILED" };
    return changeBlockedRun(run, row, "blocked", payload, "VM_DOWNLOAD_FAILED");
  }
  async function notifyStarted(run, owner) {
    if (run.runnerStartedAt && !run.processingNotified) {
      await onRunStarted({ run });
      return update(run.runId, owner, run.state, { processingNotified: true });
    }
    return run;
  }
  const repairEnabled = () => repairBudget !== null && typeof prepareRepair === "function";
  /** One entry per planning session in repairHistory; the pending repair (if any) names its round. */
  function recordSession(run, owner, checked) {
    const history = run.repairHistory ?? [];
    const pending = run.repairPending?.sessionIndex === history.length ? run.repairPending : null;
    const code = checked.status === "ready" ? null : checked.errorCode;
    const entry = { round: pending ? pending.round : 1, stage: pending ? pending.stage : "plan",
      errorCode: pending ? pending.errorCode : null, startedAt: run.planStartedAt,
      finishedAt: new Date(now()).toISOString(),
      outcome: code === null ? "completed" : code === "AI_INTENT_TIMEOUT" ? "timeout" : "failed",
      charged: !AI_SETUP_BLOCKS.has(code) };
    const next = [...history, entry];
    // A history the module would refuse is never written; the run keeps its last valid one.
    if (!validRepairHistory(next)) return run;
    return update(run.runId, owner, run.state, { repairHistory: next });
  }
  function requeueForRepair(run, owner, pending) {
    return update(run.runId, owner, "prepared", { ...REPAIR_CLEARED, repairPending: pending }, null, 0);
  }
  /** Budget spent after a render-step failure: the best archived round rejoins normal delivery at
   * `rendered`. A planning failure has no render start to register under, so it still stops. */
  async function deliverBest(run, owner, mode, errorCode, decision, block) {
    if (mode === "plan" || typeof deliverBestRound !== "function" || !run.runnerStartedAt) return block();
    const history = run.repairHistory ?? [];
    const round = Math.max(1, ...history.map((entry) => entry.round));
    const stage = repairStage(errorCode);
    const best = await deliverBestRound({ run, round, stage, errorCode, decision });
    if (best === null) return block();
    const repairDelivery = { round: best?.round, planSha256: best?.planSha256, qaSha256: best?.qaSha256 };
    if (!validRepairDelivery(repairDelivery)) throw failure("VM_PMO_REPAIR_INVALID");
    let checked;
    try { checked = checkedResult(best.renderResult, "render", best.planSha256); }
    catch { throw failure("VM_PMO_REPAIR_INVALID"); }
    if (checked.status !== "rendered") throw failure("VM_PMO_REPAIR_INVALID");
    return update(run.runId, owner, "rendered", { repairPending: undefined, planSha256: best.planSha256,
      renderResult: checked, repairDelivery });
  }
  /** A failed step goes back to the planning AI unless it is a hard stop; once the budget is spent
   * the best archived round is delivered (render-step failures only). */
  async function failedStep(run, owner, mode, errorCode) {
    const block = () => update(run.runId, owner, "blocked", {}, errorCode);
    if (!repairEnabled()) return block();
    const history = run.repairHistory ?? [];
    let decision;
    try { decision = decideVmPmoRepair({ errorCode, history, budget: repairBudget, now: now() }); }
    catch { return block(); }
    const previous = run.repairPending ?? null;
    if (decision.next === "retry_environment") {
      // Nothing was planned: the same repair (or the first planning) runs again, uncharged.
      if (mode !== "plan") return block();
      return requeueForRepair(run, owner, previous ? { ...previous, sessionIndex: history.length } : undefined);
    }
    if (decision.next === "deliver_best") return deliverBest(run, owner, mode, errorCode, decision, block);
    if (decision.next !== "repair") return block();
    const round = Math.max(1, ...history.map((entry) => entry.round)) + 1;
    const stage = mode === "plan" ? "plan" : repairStage(errorCode);
    // A failure to archive or write the packet is not swallowed: execute() records it on the run.
    const prepared = await prepareRepair({ run, round, stage, errorCode, decision });
    if (prepared === null) return block();
    const pending = { round, stage, errorCode, sessionIndex: history.length,
      packetPath: prepared?.packetPath, previousIntentPath: prepared?.previousIntentPath ?? null,
      cutEvidenceManifest: prepared?.cutEvidenceManifest ?? null };
    if (!validRepairPending(pending)) throw failure("VM_PMO_REPAIR_INVALID");
    return requeueForRepair(run, owner, pending);
  }
  async function offline(run, owner, mode, signal, recovering) {
    const key = mode === "plan" ? "planStartedAt" : mode === "qa" ? "qaRetryStartedAt"
      : mode === "qa-review" ? "qaReviewStartedAt" : "runnerStartedAt";
    let started = recovering ? Boolean(run[key]) : false;
    const options = { ...run.prepared.runnerOptions, taskId:run.taskId,runId:run.runId,
      planAttempt:run.planAttempt ?? 1,inputSha256:run.prepared.inputSha256,mode,signal };
    const renderRetry = mode === "render" && Boolean(run.renderRetryHistory?.length);
    let launched = false;
    const assertLease = () => {
      const current = get(run.runId);
      if (current?.state !== "rendering" || current.leaseToken !== owner)
        throw failure("VM_PMO_RETRY_NOT_ALLOWED");
    };
    const assertBeforeSpawn = () => {
      assertLease();
      if (get(run.runId).renderRetryLaunchAt) throw failure("VM_PMO_RETRY_NOT_ALLOWED");
      run = update(run.runId,owner,"rendering",{renderRetryLaunchAt:new Date(now()).toISOString()});
    };
    let result;
    try { result = recovering ? await recoverOffline(options)
      : await runOffline({ ...options,
        beforeSpawn: mode === "render" && run.renderRetryHistory?.length
          ? async () => {
            assertLease();
            const current=get(run.runId);
            await canExecute({run:current});
            assertLease();
          } : null,
        assertBeforeSpawn: renderRetry ? assertBeforeSpawn : null,
        onLaunched: renderRetry
          ? () => { launched = true; } : null,
        onStarted: async (evidence) => {
        if (started || evidence?.mode !== mode || !Number.isSafeInteger(evidence.pid) || evidence.pid < 1
          || !timestamp(evidence.startedAt)) throw failure("VM_PMO_START_NOT_CONFIRMED");
        started = true;
        run = update(run.runId, owner, run.state, { [key]: evidence.startedAt,
          ...(mode === "render" && run.renderRetryHistory?.length
            ? {renderRetryStartedAt:evidence.startedAt} : {}) });
        if (mode === "render") run = await notifyStarted(run, owner);
      } });
    } catch (error) {
      if (renderRetry && !launched) error.preLaunch = true;
      throw error;
    }
    if (!result && recovering) throw failure("VM_PMO_RUN_OUTCOME_UNKNOWN");
    if (!started) throw failure("VM_PMO_START_NOT_CONFIRMED");
    const checked = checkedResult(result, mode, mode === "plan" ? null : run.planSha256);
    if (mode === "plan" && repairEnabled()) run = recordSession(run, owner, checked);
    if (["blocked", "failed"].includes(checked.status)) return failedStep(run, owner, mode, checked.errorCode);
    return mode === "plan" ? update(run.runId, owner, "planned", { planSha256: checked.planSha256 })
      : update(run.runId, owner, "rendered", { renderResult: checked });
  }
  async function processRun(runId, owner, signal) {
    let run = get(runId);
    assertCurrent(run);
    if (run.state === "waiting_materials") {
      if (!await canExecute({ run })) return run;
      assertCurrent(run);
      const binding = checkedBinding(await bindings.reconcile(run.taskId), run.taskId, run.binding);
      const status = await bindings.status(run.taskId);
      checkedBinding(status, run.taskId, binding);
      if (!APPROVAL_STATES.has(status.status)) throw failure("VM_PMO_APPROVAL_STATE_INVALID");
      assertCurrent(run);
      // The login pause is timed on the run: the approval job refreshes its own timestamps while paused.
      const authRequiredSince = status.status === "auth_required"
        ? run.authRequiredSince ?? new Date(now()).toISOString() : undefined;
      run = update(runId, owner, "waiting_materials", { binding, approvalStatus: status.status, authRequiredSince });
      const edges = run.identity.origin.stageId === "initial" ? await materialEdges({ run }) : {};
      const failed = edges.downloadFailed ? downloadFailureFor(status, now(), run.authRequiredSince) : null;
      if (failed) {
        run = update(runId, owner, "blocked", { downloadFailure: failed }, "VM_DOWNLOAD_FAILED");
        await notifyDownloadFailed(run, "auto");
        return run;
      }
      if (["rejected", "canceled"].includes(status.status))
        return update(runId, owner, "blocked", {}, `VM_PMO_APPROVAL_${status.status.toUpperCase()}`);
      if (status.status !== "ready") return run;
      const acquired = status.acquisition;
      if (!object(acquired) || acquired.vmid_binding !== "vm_api_verified"
        || !HASH.test(acquired.sha256) || !Number.isSafeInteger(acquired.bytes) || acquired.bytes < 1
        || !Number.isSafeInteger(acquired.duration_ms) || acquired.duration_ms < 1
        || ![acquired.path, acquired.receipt_path].every((file) => typeof file === "string" && path.isAbsolute(file)))
        throw failure("VM_PMO_ACQUISITION_INVALID");
      run = update(runId, owner, "ready", { acquisition: structuredClone(acquired) });
    }
    if (run.state === "ready" && run.identity.origin.stageId === "initial" && run.acquisition
      && run.materialsReadyNotified !== true && (await materialEdges({ run })).materialsReady) {
      // Writeback intents are idempotent by run; the flag only avoids repeating the enqueue.
      // A progress write must never hold back editing, so a failed enqueue is not retried here.
      let queued = false;
      try { await onMaterialsReady({ run }); queued = true; } catch {}
      if (queued) run = update(runId, owner, "ready", { materialsReadyNotified: true });
    }
    const reviewSource = run.identity.origin.stageId === "review" ? run.identity.stageSnapshot.reviewSource : undefined;
    if (reviewSource !== undefined) {
      const acquired = run.acquisition;
      if (!object(acquired) || reviewSource?.basis !== "vm_original" || !object(reviewSource.acquisition)
        || json(acquired) !== json(reviewSource.acquisition)) throw failure("VM_PMO_REVIEW_SOURCE_INVALID");
    } else if (run.identity.origin.stageId === "review") {
      const parent = run.identity.stageSnapshot.reviewParent;
      const acquired = run.acquisition;
      if (!object(acquired) || acquired.vmid_binding !== "managed_review_parent"
        || acquired.path !== parent.localPath || acquired.sha256 !== parent.sha256
        || acquired.bytes !== parent.bytes || acquired.duration_ms !== parent.durationMs
        || acquired.vmid !== run.identity.stageSnapshot.vmContext?.vmid)
        throw failure("VM_PMO_REVIEW_PARENT_INVALID");
    }
    if (["ready", "preparing", "prepared", "planned"].includes(run.state)) {
      if (!await canExecute({ run })) return run;
      assertCurrent(run);
    }
    if (["ready", "preparing"].includes(run.state)) {
      run = update(runId, owner, "preparing");
      const prepared = preparedValue(await prepareInput({ run, acquisition: run.acquisition,
        planAttempt: run.planAttempt ?? 1 }));
      assertCurrent(run);
      run = update(runId, owner, "prepared", { prepared });
    }
    // A queued QA rerun reuses the rendered MP4: the render step only reruns its QA (and review).
    // A queued review rerun reuses the MP4 and QA report: only the AI reads the frames again.
    const renderMode = () => (run.qaReviewRetryHistory?.length ? "qa-review"
      : run.qaRetryHistory?.length ? "qa" : "render");
    if (["planning", "rendering"].includes(run.state))
      run = await offline(run, owner, run.state === "planning" ? "plan" : renderMode(), signal, true);
    if (["prepared", "planned"].includes(run.state)) {
      if (!await canExecute({ run })) return run;
      const slot = await acquireSlot({ run });
      if (slot === null) return run;
      if (!slot || typeof slot.release !== "function") throw failure("VM_PMO_SLOT_INVALID");
      try {
        if (!await canExecute({ run })) return run;
        assertCurrent(run);
        if (run.state === "prepared") {
          run = update(runId, owner, "planning");
          run = await offline(run, owner, "plan", signal, false);
        }
        if (run.state === "planned") {
          assertCurrent(run);
          if (!await canExecute({ run })) return run;
          run = update(runId, owner, "rendering");
          run = await offline(run, owner, renderMode(), signal, false);
        }
      } finally { await slot.release(); }
    }
    if (TERMINAL.has(run.state)) return run;
    if (run.state === "rendered") {
      run = await notifyStarted(run, owner);
      const registered = await registerArtifact({ run, prepared: run.prepared, result: run.renderResult });
      if (!id(registered?.artifactId)) throw failure("VM_PMO_ARTIFACT_INVALID");
      run = update(runId, owner, "delivery_pending", { artifactId: registered.artifactId });
    }
    if (run.state === "delivery_pending") {
      let job = await delivery.get(runId);
      if (!job) job = await delivery.enqueue({ runId, artifactId: run.artifactId });
      if (job?.runId !== runId || job.taskId !== run.taskId || job.artifactId !== run.artifactId
        || ["baseToken", "tableId", "recordId"].some((key) => job.target?.[key] !== run.identity.origin[key])
        || job.target?.fieldId !== run.identity.outputAttachmentFieldId)
        throw failure("VM_PMO_DELIVERY_IDENTITY_INVALID");
      if (["conflict", "upload_uncertain", "dead_letter"].includes(job.state))
        return update(runId, owner, "needs_attention", {}, safeCode({ code: job.errorCode }, "VM_PMO_DELIVERY_FAILED"));
      if (job.state !== "delivered") return run;
      if (!id(job.fileToken)) throw failure("VM_PMO_DELIVERY_IDENTITY_INVALID");
      run = update(runId, owner, "delivery_confirmed", { deliveredFileToken: job.fileToken });
    }
    if (run.state === "delivery_confirmed") {
      const job = await delivery.get(runId);
      if (job?.state !== "delivered" || job.fileToken !== run.deliveredFileToken
        || job.runId !== runId || job.taskId !== run.taskId || job.artifactId !== run.artifactId
        || ["baseToken", "tableId", "recordId"].some((key) => job.target?.[key] !== run.identity.origin[key])
        || job.target?.fieldId !== run.identity.outputAttachmentFieldId)
        throw failure("VM_PMO_DELIVERY_IDENTITY_INVALID");
      await onCompleted({ run, delivery: job });
      run = update(runId, owner, "completed", { completedAt: new Date(now()).toISOString() });
    }
    return run;
  }
  async function execute(runId) {
    const owner = claim(runId);
    if (!owner) return get(runId);
    const controller = new AbortController();
    const lease = setInterval(() => {
      try {
        const renewed = db.prepare(`UPDATE vm_pmo_runs SET lease_until = ? WHERE run_id = ?
          AND lease_token = ? AND lease_until > ?`).run(now() + LEASE_MS, runId, owner, now());
        if (renewed.changes !== 1) controller.abort();
      } catch { controller.abort(); }
    }, LEASE_MS / 3);
    lease.unref?.();
    try { return await processRun(runId, owner, controller.signal); }
    catch (error) {
      const code = safeCode(error);
      const current = get(runId);
      if (code === "VM_PMO_LEASE_LOST" || current?.leaseToken !== owner || current?.leaseUntil <= now()) return current;
      if (error.preLaunch && current.state === "rendering" && current.renderRetryHistory?.length
        && !current.renderRetryStartedAt) {
        const row = db.prepare("SELECT payload_json FROM vm_pmo_runs WHERE run_id = ?").get(runId);
        const payload = JSON.parse(row.payload_json);
        delete payload.renderRetryHistory;
        delete payload.renderRetryLaunchAt;
        delete payload.renderRetryStartedAt;
        const changed = db.prepare(`UPDATE vm_pmo_runs SET state = 'needs_attention',payload_json = ?,
          error_code = ?,updated_at = ? WHERE run_id = ? AND lease_token = ? AND payload_json = ?`)
          .run(json(payload),"VM_PMO_START_EVIDENCE_FAILED",now(),runId,owner,row.payload_json);
        if (changed.changes !== 1) throw failure("VM_PMO_LEASE_LOST");
        return get(runId);
      }
      const uncertain = ["planning", "rendering"].includes(current.state);
      const invalid = /(?:INVALID|CHANGED|NOT_ELIGIBLE|START_NOT_CONFIRMED|UNKNOWN)$/u.test(code)
        || ["AUTOMATIC_EXECUTION_DISABLED", "VM_PMO_POLICY_CHANGED"].includes(code);
      const attempts = current.attemptCount + 1;
      return update(runId, owner, uncertain ? "needs_attention" : invalid ? "blocked"
        : attempts >= MAX_ATTEMPTS ? "needs_attention" : current.state, {}, code, attempts,
      now() + Math.min(5_000 * 2 ** (attempts - 1), 300_000));
    } finally {
      clearInterval(lease);
      db.prepare("UPDATE vm_pmo_runs SET lease_token = NULL, lease_until = NULL WHERE run_id = ? AND lease_token = ?")
        .run(runId, owner);
    }
  }
  function pump(runId) {
    if (closed || !id(runId)) return Promise.reject(failure("VM_PMO_INPUT_INVALID"));
    if (!get(runId)) return Promise.reject(failure("VM_PMO_RUN_NOT_FOUND"));
    if (active.has(runId)) return active.get(runId);
    const running = execute(runId).finally(() => active.delete(runId));
    active.set(runId, running);
    return running;
  }
  function wake() {
    if (closed) return Promise.resolve();
    // Every eligible run is pumped at once, and each tick runs its own pass instead of sharing one.
    // A pump can last minutes (waiting on VM approval, or the 25-minute unattended AI session), and a
    // shared in-flight drain meant a run registered after it began was not pumped until that earlier
    // run finished: two real drafts 19 s apart left the second at attempt 0 with no lease for the
    // whole first plan. Per-tick passes pick up whatever is due now; pump dedupes by run, so a run
    // already in progress is never started twice, and acquireSlot and its concurrency group still
    // decide how many actually render together. A waiting run is reconciled once per tick, as before.
    let runs;
    // A read failure must stay a rejected promise: the tick calls wake() without awaiting it, and a
    // synchronous throw there would be an uncaught exception in the timer instead of a skipped tick.
    try { runs = list(); } catch (error) { return Promise.reject(error); }
    const due = runs.filter((run) => !TERMINAL.has(run.state) && run.nextAttemptAt <= now());
    const pass = Promise.allSettled(due.map((run) => pump(run.runId))).finally(() => { passes.delete(pass); });
    passes.add(pass);
    return pass;
  }
  return Object.freeze({ register, get, getForTask, list, pump, wake, retryApproval, retryManualRevision,
    retryPlan, retryValidatedPlan, retryAiIntent, retryQa, retryQaReview, resumeDownloadedSource,
    retryFailedRender,
    retryStepTimeout,
    recoverBindingConflicts,
    requestManualSource,
    completeManualSource,
    start() { if (closed || timer) return; timer = setInterval(() => { void wake().catch(() => {}); }, tickMs);
      timer.unref?.(); void wake().catch(() => {}); },
    async close() { closed = true; clearInterval(timer); await Promise.allSettled([...active.values(), ...passes]); },
  });
}
