import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * VM/PMO repair loop (T1): every failure that is not a hard stop goes back to the planning AI with
 * the evidence that produced it, instead of stopping for a human to press a per-code retry button.
 *
 * This module holds the parts the orchestrator and driver share and that have no side effects on the
 * run row: how a failure is classified, the repair packet handed to the AI, the budget, and which
 * rendered round is delivered when the budget runs out. Code only guards the lines AI may not cross;
 * deciding whether a failure is a false alarm, a planning mistake or an environment problem is the
 * AI's job, made from the packet's evidence.
 */

export const REPAIR_PACKET_SCHEMA = "taskboard/vm-pmo-repair-packet";
export const REPAIR_PACKET_VERSION = 1;

/** Decided 2026-12-10: precision over cost. The budget only stops a loop that does not converge:
 * per video at most 3 hours of AI session time and 8 sessions (one planning session plus up to
 * seven repairs); a run normally stops earlier, as soon as a round passes. Provider refusals and
 * sandbox tool failures did no work and are not charged; they have their own cap. */
export const REPAIR_BUDGET_DEFAULT_MS = 3 * 60 * 60 * 1000;
export const REPAIR_BUDGET_DEFAULT_SESSIONS = 8;
export const REPAIR_ENVIRONMENT_RETRY_LIMIT = 10;
const BUDGET_MAX_MS = 2_147_483_647;
const BUDGET_MAX_SESSIONS = 20;

const CODE = /^[A-Z][A-Z0-9_]{1,100}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const ROLE = /^[a-z][a-z0-9_]{0,63}$/u;
const STAGES = new Set(["plan", "render", "qa", "qa_review"]);
const MESSAGE_LIMIT = 4000;
const REPORT_EXCERPT_LIMIT = 2000;
const HASH_LIMIT_BYTES = 64 * 1024 * 1024;

// Lines AI may not cross: the source, approval or record may not be this lesson any more, so going on
// could deliver someone else's video; the run's own state cannot be trusted.
const SOURCE_STOPS = new Set(["VM_PMO_TASK_IDENTITY_CHANGED", "VM_APPLICANT_CHANGED", "VM_PMO_RECORD_CHANGED",
  "VM_PMO_CONFIG_CHANGED", "VM_RECORD_STATUS_CHANGED", "VM_APPROVAL_REJECTED", "VM_APPROVAL_CANCELED",
  "VM_DOWNLOAD_FAILED", "VM_AUTH_EXPIRED", "VM_TASK_BINDING_CONFLICT", "VM_PMO_RETRY_PLAN_CHANGED"]);
const STATE_STOPS = new Set(["VM_PMO_STATE_INVALID", "VM_PMO_LEASE_LOST", "VM_PMO_RUN_INTERRUPTED"]);
// A session that wrote outside its boundary leaves evidence nobody can trust.
const SCOPE_VIOLATION = /_SCOPE_VIOLATION$/u;
// Failures where the AI did no work: the provider refused, or the sandbox cannot run FFmpeg.
const ENVIRONMENT = new Set(["AI_PROVIDER_FAILED", "AI_TOOLS_UNAVAILABLE"]);

function failure(code) { const error = new Error(code); error.code = code; return error; }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function timestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    && new Date(Date.parse(value)).toISOString() === value;
}
function clip(value, limit) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  return text.length > limit ? `${text.slice(0, limit)}…（已截断，原文 ${text.length} 字）` : text;
}

/**
 * What happens to a failure:
 * - `hard_stop`: stop for a human; reason `source` | `scope` | `state`.
 * - `environment`: retry without a session charge, up to REPAIR_ENVIRONMENT_RETRY_LIMIT.
 * - `repair`: hand back to the AI. Any code not named above lands here, including ones added
 *   later, so a new kind of failure does not need a new retry path.
 * A damaged file (black frames, wrong frame count) is repaired like any other failure: the plan
 * usually caused it. It is never delivered: pickDeliveryRound skips rounds with broken output.
 */
export function classifyVmPmoFailure(errorCode) {
  if (typeof errorCode !== "string" || !CODE.test(errorCode)) return { action: "hard_stop", reason: "state" };
  if (SOURCE_STOPS.has(errorCode)) return { action: "hard_stop", reason: "source" };
  if (SCOPE_VIOLATION.test(errorCode)) return { action: "hard_stop", reason: "scope" };
  if (STATE_STOPS.has(errorCode)) return { action: "hard_stop", reason: "state" };
  if (ENVIRONMENT.has(errorCode)) return { action: "environment", reason: errorCode };
  return { action: "repair", reason: errorCode };
}

/** Integrity kinds of the package's QA (auto_cut_slicing/qa.py: check_id "frames", kinds
 * frame_count and black_frames). A failed one means the file itself is damaged. */
export const QA_INTEGRITY_KINDS = Object.freeze(["frame_count", "black_frames"]);

export function qaShowsBrokenOutput(report, kinds = QA_INTEGRITY_KINDS) {
  if (!object(report) || !Array.isArray(report.checks) || !kinds.length) return false;
  const wanted = new Set(kinds);
  return report.checks.some((check) => object(check) && wanted.has(check.kind) && check.status === "failed");
}

function positiveInteger(value, fallback, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!/^[1-9][0-9]{0,15}$/u.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number <= max ? number : null;
}

/** `CODEX_VM_PMO_REPAIR_BUDGET_MS` and `CODEX_VM_PMO_REPAIR_SESSIONS`: unset means the default; an
 * invalid value throws VM_PMO_AI_NOT_CONFIGURED rather than quietly using another budget. */
export function resolveVmPmoRepairBudget(environment = process.env) {
  const totalMs = positiveInteger(environment.CODEX_VM_PMO_REPAIR_BUDGET_MS, REPAIR_BUDGET_DEFAULT_MS, BUDGET_MAX_MS);
  const sessions = positiveInteger(environment.CODEX_VM_PMO_REPAIR_SESSIONS, REPAIR_BUDGET_DEFAULT_SESSIONS,
    BUDGET_MAX_SESSIONS);
  if (totalMs === null || sessions === null) throw failure("VM_PMO_AI_NOT_CONFIGURED");
  return Object.freeze({ totalMs, sessions });
}

/** One entry per AI session the run used (planning or repair), kept in the run payload as
 * `repairHistory`: `{round, stage, errorCode, startedAt, finishedAt, outcome}`. `errorCode` is the
 * failure that session was asked to repair (null for the first planning session). */
export function validRepairHistory(history) {
  return Array.isArray(history) && history.length <= BUDGET_MAX_SESSIONS + REPAIR_ENVIRONMENT_RETRY_LIMIT
    && history.every((entry, index) => object(entry)
      && Object.keys(entry).every((key) => ["round", "stage", "errorCode", "startedAt", "finishedAt", "outcome",
        "charged"].includes(key))
      && Number.isSafeInteger(entry.round) && entry.round >= 1 && entry.round <= index + 1
      && STAGES.has(entry.stage)
      && (entry.errorCode === null || typeof entry.errorCode === "string" && CODE.test(entry.errorCode))
      && timestamp(entry.startedAt) && (entry.finishedAt === null || timestamp(entry.finishedAt))
      && ["running", "completed", "failed", "timeout"].includes(entry.outcome)
      && typeof entry.charged === "boolean");
}

/** Budget spent and left. A session still running is charged up to `now`. */
export function repairBudgetState(history = [], budget, now = Date.now()) {
  if (!validRepairHistory(history) || !object(budget)) throw failure("VM_PMO_STATE_INVALID");
  let usedMs = 0, sessions = 0, environment = 0;
  for (const entry of history) {
    if (!entry.charged) { environment += 1; continue; }
    sessions += 1;
    const end = entry.finishedAt ? Date.parse(entry.finishedAt) : now;
    usedMs += Math.max(0, end - Date.parse(entry.startedAt));
  }
  const remainingMs = Math.max(0, budget.totalMs - usedMs);
  const remainingSessions = Math.max(0, budget.sessions - sessions);
  return Object.freeze({ usedMs, remainingMs, sessionsUsed: sessions, sessionsRemaining: remainingSessions,
    environmentRetries: environment,
    exhausted: remainingMs === 0 || remainingSessions === 0,
    environmentExhausted: environment >= REPAIR_ENVIRONMENT_RETRY_LIMIT });
}

/** The next step for a failed run: `{next: "stop" | "retry_environment" | "repair" | "deliver_best",
 * classification, budget, timeoutMs}`. A repair session's deadline is what is left of the budget,
 * so one long session cannot overrun the video's total. */
export function decideVmPmoRepair({ errorCode, history = [], budget, now = Date.now() }) {
  const classification = classifyVmPmoFailure(errorCode);
  const state = repairBudgetState(history, budget, now);
  if (classification.action === "hard_stop") return { next: "stop", classification, budget: state, timeoutMs: 0 };
  if (classification.action === "environment")
    return { next: state.environmentExhausted ? "stop" : "retry_environment", classification, budget: state,
      timeoutMs: state.remainingMs };
  if (state.exhausted) return { next: "deliver_best", classification, budget: state, timeoutMs: 0 };
  return { next: "repair", classification, budget: state, timeoutMs: state.remainingMs };
}

async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const digest = createHash("sha256");
    createReadStream(file).on("error", reject).on("data", (chunk) => digest.update(chunk))
      .on("end", () => resolve(digest.digest("hex")));
  });
}

/** Keeps the candidates that exist as regular files and binds each to its SHA-256, so the AI's
 * repair can be traced to the exact evidence it read. Large files (the MP4) are listed by path and
 * size only. Missing files are dropped: a packet never points the AI at something absent. */
export async function collectRepairEvidence(candidates = []) {
  const seen = new Set(), evidence = [];
  for (const candidate of candidates) {
    if (!object(candidate) || typeof candidate.role !== "string" || !ROLE.test(candidate.role)
      || typeof candidate.path !== "string" || !path.isAbsolute(candidate.path) || seen.has(candidate.path)) continue;
    let info;
    try { info = await stat(candidate.path); } catch { continue; }
    if (!info.isFile()) continue;
    seen.add(candidate.path);
    const entry = { role: candidate.role, path: candidate.path, bytes: info.size, sha256: null };
    if (info.size <= HASH_LIMIT_BYTES) {
      try { entry.sha256 = await sha256File(candidate.path); } catch { continue; }
    }
    evidence.push(entry);
  }
  return evidence;
}

/** The files a run directory normally holds, from the package's execution context; the caller adds
 * session evidence (report.txt, outcome.json, events.jsonl) for the sessions it wants the AI to see. */
export function defaultRepairCandidates(context, { sessionDirs = [], extra = [] } = {}) {
  if (!object(context) || typeof context.run_dir !== "string" || !path.isAbsolute(context.run_dir))
    throw failure("VM_PMO_RUN_INPUT_INVALID");
  const run = (name) => path.join(context.run_dir, name);
  const list = [
    { role: "input", path: run("input.json") },
    { role: "execution_context", path: run("execution-context.json") },
    { role: "intent_context", path: context.intent_context_path },
    { role: "intent", path: context.intent_path },
    { role: "plan", path: run("plan.json") },
    { role: "qa_report", path: context.qa_path },
    { role: "qa_result", path: run("qa-result.json") },
    { role: "qa_review", path: context.qa_review_path },
    { role: "evidence_manifest", path: typeof context.evidence_dir === "string"
      ? path.join(context.evidence_dir, "manifest.json") : null },
  ];
  sessionDirs.forEach((dir, index) => {
    if (typeof dir !== "string" || !path.isAbsolute(dir)) return;
    for (const [name, role] of [["report.txt", "session_report"], ["outcome.json", "session_outcome"],
      ["events.jsonl", "session_events"]]) list.push({ role: `${role}_${index + 1}`, path: path.join(dir, name) });
  });
  return [...list, ...extra].filter((entry) => typeof entry.path === "string");
}

/** The failed checks of a QA report, each with the report's own detail and evidence pointers, so
 * the AI starts from what QA saw rather than from an error code. */
export function failedQaChecks(report, limit = 50) {
  if (!object(report) || !Array.isArray(report.checks)) return [];
  return report.checks.filter((check) => object(check) && ["failed", "needs_human"].includes(check.status)
    && !(check.status === "needs_human" && ["listening", "pacing"].includes(check.kind)))
    .slice(0, limit).map((check) => ({ check_id: check.check_id ?? null, kind: check.kind ?? null,
      status: check.status, detail: clip(check.detail, MESSAGE_LIMIT),
      ...(check.evidence !== undefined ? { evidence: check.evidence } : {}) }));
}

/** Builds the packet the repair session reads first. Pure: the caller writes it with
 * writeRepairPacket into a directory the session may read but not replace. */
export function buildRepairPacket({ runId, round, stage, errorCode, errorMessage = "", failedAt, budget,
  evidence = [], qaReport = null, previous = [], rejected = [] }) {
  if (typeof runId !== "string" || !Number.isSafeInteger(round) || round < 1 || !STAGES.has(stage)
    || typeof errorCode !== "string" || !CODE.test(errorCode) || !timestamp(failedAt) || !object(budget))
    throw failure("VM_PMO_RUN_INPUT_INVALID");
  return {
    schema: REPAIR_PACKET_SCHEMA, schema_version: REPAIR_PACKET_VERSION,
    run_id: runId, round, stage, error_code: errorCode, error_message: clip(errorMessage, MESSAGE_LIMIT),
    failed_at: failedAt,
    budget: { used_ms: budget.usedMs, remaining_ms: budget.remainingMs,
      sessions_used: budget.sessionsUsed, sessions_remaining: budget.sessionsRemaining },
    failed_checks: failedQaChecks(qaReport),
    evidence: evidence.map((entry) => ({ role: entry.role, path: entry.path, bytes: entry.bytes,
      sha256: entry.sha256 })),
    // Why the package refused the last intent (validator messages, verbatim). autoedit returns a
    // rejected answer with its reason so the agent corrects itself instead of repeating the mistake.
    rejected: (Array.isArray(rejected) ? rejected : []).slice(0, 50).map((entry) => clip(entry, MESSAGE_LIMIT)),
    // What earlier repairs concluded, so the next one does not try the same thing again.
    previous_repairs: previous.slice(-BUDGET_MAX_SESSIONS).map((entry) => ({ round: entry.round, stage: entry.stage,
      error_code: entry.errorCode ?? null, outcome: entry.outcome, report_excerpt: clip(entry.report, REPORT_EXCERPT_LIMIT) })),
  };
}

export async function writeRepairPacket(file, packet) {
  if (typeof file !== "string" || !path.isAbsolute(file) || packet?.schema !== REPAIR_PACKET_SCHEMA)
    throw failure("VM_PMO_RUN_INPUT_INVALID");
  const text = JSON.stringify(packet, null, 2) + "\n";
  await writeFile(file, text, { encoding: "utf8", flag: "wx" });
  return createHash("sha256").update(text).digest("hex");
}

/**
 * When the budget is spent, the round to deliver: fewest failed checks, then fewest AI-uncertain
 * items, then the latest round. A round with broken output is never chosen. Returns null when no
 * round rendered a usable file, which the caller treats as a stop. Each candidate is
 * `{round, qaSha256, counts: {failed, needs_human}, brokenOutput, aiOverrides: [check_id]}`.
 */
export function pickDeliveryRound(candidates = []) {
  const usable = candidates.filter((item) => object(item) && Number.isSafeInteger(item.round)
    && typeof item.qaSha256 === "string" && HASH.test(item.qaSha256) && object(item.counts)
    && Number.isSafeInteger(item.counts.failed) && Number.isSafeInteger(item.counts.needs_human)
    && item.brokenOutput !== true);
  if (!usable.length) return null;
  return [...usable].sort((a, b) => a.counts.failed - b.counts.failed
    || a.counts.needs_human - b.counts.needs_human || b.round - a.round)[0];
}

/** The note written back with a round delivered on an exhausted budget: what is still uncertain
 * and which checks the AI judged as false alarms, so the teacher's first review knows where to look. */
export function deliveryNote(chosen, report) {
  if (!object(chosen)) return "";
  const open = failedQaChecks(report);
  const lines = [`AI 修正预算已用完，交付第 ${chosen.round} 轮成片（问题最少的一版）。`];
  if (open.length) {
    lines.push("仍未确认的项：");
    for (const check of open) lines.push(`- ${check.check_id ?? "未命名检查"}（${check.status}）：${clip(check.detail, 300)}`);
  }
  if (Array.isArray(chosen.aiOverrides) && chosen.aiOverrides.length)
    lines.push(`AI 判为误报并改判的检查：${chosen.aiOverrides.join("、")}。依据见运行目录的复核记录。`);
  return lines.join("\n");
}
