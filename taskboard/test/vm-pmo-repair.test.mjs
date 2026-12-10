import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildRepairPacket, classifyVmPmoFailure, collectRepairEvidence, decideVmPmoRepair, deliveryNote,
  failedQaChecks, pickDeliveryRound, qaShowsBrokenOutput, repairBudgetState, REPAIR_BUDGET_DEFAULT_MS,
  REPAIR_BUDGET_DEFAULT_SESSIONS, REPAIR_ENVIRONMENT_RETRY_LIMIT, REPAIR_PACKET_SCHEMA, resolveVmPmoRepairBudget,
  writeRepairPacket } from "../server/vm-pmo-repair.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const T0 = Date.parse("2026-12-10T00:00:00.000Z");
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const budget = { totalMs: 3 * 60 * MIN, sessions: 8 };

/** A history of sessions, each `minutes` long, back to back from T0. */
function history(specs) {
  let at = T0;
  return specs.map((spec, index) => {
    const { minutes = 30, charged = true, outcome = "failed", running = false, stage = "plan" } = spec;
    const entry = { round: index + 1, stage, errorCode: index === 0 ? null : "VM_PMO_QA_FAILED",
      startedAt: iso(at), finishedAt: running ? null : iso(at + minutes * MIN), outcome: running ? "running" : outcome,
      charged };
    at += minutes * MIN;
    return entry;
  });
}

async function tempDir(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vm-repair-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("failures are classified into hard stops, environment retries and repairs", () => {
  for (const code of ["VM_PMO_TASK_IDENTITY_CHANGED", "VM_APPROVAL_REJECTED", "VM_DOWNLOAD_FAILED", "VM_AUTH_EXPIRED"])
    assert.deepEqual(classifyVmPmoFailure(code), { action: "hard_stop", reason: "source" }, code);
  for (const code of ["AI_INTENT_SCOPE_VIOLATION", "QA_REVIEW_SCOPE_VIOLATION"])
    assert.deepEqual(classifyVmPmoFailure(code), { action: "hard_stop", reason: "scope" }, code);
  for (const code of ["VM_PMO_STATE_INVALID", "VM_PMO_LEASE_LOST", "VM_PMO_RUN_INTERRUPTED"])
    assert.deepEqual(classifyVmPmoFailure(code), { action: "hard_stop", reason: "state" }, code);
  for (const code of [undefined, null, "", "lower_case", "A", 42])
    assert.deepEqual(classifyVmPmoFailure(code), { action: "hard_stop", reason: "state" }, String(code));
  for (const code of ["AI_PROVIDER_FAILED", "AI_TOOLS_UNAVAILABLE"])
    assert.deepEqual(classifyVmPmoFailure(code), { action: "environment", reason: code });
  // Every other code goes back to the AI, including codes added later.
  for (const code of ["VM_PMO_QA_FAILED", "AI_INTENT_FAILED", "AI_INTENT_TIMEOUT", "QA_REVIEW_FAILED", "SOME_FUTURE_CODE"])
    assert.deepEqual(classifyVmPmoFailure(code), { action: "repair", reason: code });
});

test("the budget defaults to precision over cost and refuses an invalid override", () => {
  assert.deepEqual(resolveVmPmoRepairBudget({}),
    { totalMs: REPAIR_BUDGET_DEFAULT_MS, sessions: REPAIR_BUDGET_DEFAULT_SESSIONS });
  assert.equal(REPAIR_BUDGET_DEFAULT_MS, 3 * 60 * MIN);
  assert.equal(REPAIR_BUDGET_DEFAULT_SESSIONS, 8);
  assert.deepEqual(resolveVmPmoRepairBudget({ CODEX_VM_PMO_REPAIR_BUDGET_MS: " 600000 ", CODEX_VM_PMO_REPAIR_SESSIONS: "12" }),
    { totalMs: 600_000, sessions: 12 });
  for (const environment of [{ CODEX_VM_PMO_REPAIR_BUDGET_MS: "0" }, { CODEX_VM_PMO_REPAIR_BUDGET_MS: "1.5" },
    { CODEX_VM_PMO_REPAIR_BUDGET_MS: "-5" }, { CODEX_VM_PMO_REPAIR_BUDGET_MS: "2147483648" },
    { CODEX_VM_PMO_REPAIR_SESSIONS: "21" }, { CODEX_VM_PMO_REPAIR_SESSIONS: "many" }])
    assert.throws(() => resolveVmPmoRepairBudget(environment), { code: "VM_PMO_AI_NOT_CONFIGURED" }, JSON.stringify(environment));
});

test("budget state charges real sessions, counts a running one up to now and leaves environment retries free", () => {
  const spent = repairBudgetState(history([{}, {}, { charged: false, minutes: 5 }]), budget, T0 + 999 * MIN);
  assert.deepEqual({ ...spent }, { usedMs: 60 * MIN, remainingMs: 120 * MIN, sessionsUsed: 2, sessionsRemaining: 6,
    environmentRetries: 1, exhausted: false, environmentExhausted: false });
  const running = repairBudgetState(history([{}, { running: true }]), budget, T0 + 40 * MIN);
  assert.equal(running.usedMs, 40 * MIN);
  assert.equal(running.sessionsUsed, 2);
  const overTime = repairBudgetState(history([{ minutes: 200 }]), budget, T0);
  assert.deepEqual([overTime.remainingMs, overTime.exhausted], [0, true]);
  assert.equal(repairBudgetState(history(Array(8).fill({ minutes: 1 })), budget).exhausted, true);
  for (const bad of [[{ round: 1 }], history([{}]).map((entry) => ({ ...entry, extra: 1 })),
    history([{}]).map((entry) => ({ ...entry, round: 2 })), history([{}]).map((entry) => ({ ...entry, stage: "deliver" })),
    history([{}]).map((entry) => ({ ...entry, startedAt: "yesterday" })), "not a list"])
    assert.throws(() => repairBudgetState(bad, budget), { code: "VM_PMO_STATE_INVALID" });
  assert.throws(() => repairBudgetState([], null), { code: "VM_PMO_STATE_INVALID" });
});

test("the next step stops, retries the environment, repairs or delivers the best round", () => {
  const now = T0 + 999 * MIN;
  const stop = decideVmPmoRepair({ errorCode: "VM_APPROVAL_REJECTED", history: history([{}]), budget, now });
  assert.deepEqual([stop.next, stop.classification.reason, stop.timeoutMs], ["stop", "source", 0]);

  const repair = decideVmPmoRepair({ errorCode: "VM_PMO_QA_FAILED", history: history([{}, {}]), budget, now });
  assert.equal(repair.next, "repair");
  // One long repair session can never overrun the video's total.
  assert.equal(repair.timeoutMs, 120 * MIN);

  const environment = decideVmPmoRepair({ errorCode: "AI_PROVIDER_FAILED", history: history([{}]), budget, now });
  assert.deepEqual([environment.next, environment.timeoutMs], ["retry_environment", 150 * MIN]);
  const tooMany = history([{}, ...Array(REPAIR_ENVIRONMENT_RETRY_LIMIT).fill({ charged: false, minutes: 1 })]);
  assert.equal(decideVmPmoRepair({ errorCode: "AI_TOOLS_UNAVAILABLE", history: tooMany, budget, now }).next, "stop");
  // Environment retries do not use up the repair budget.
  assert.equal(decideVmPmoRepair({ errorCode: "VM_PMO_QA_FAILED", history: tooMany, budget, now }).next, "repair");

  const spent = history(Array(8).fill({ minutes: 10 }));
  const deliver = decideVmPmoRepair({ errorCode: "VM_PMO_QA_FAILED", history: spent, budget, now });
  assert.deepEqual([deliver.next, deliver.timeoutMs], ["deliver_best", 0]);
  // A hard stop wins even when the budget is spent.
  assert.equal(decideVmPmoRepair({ errorCode: "AI_INTENT_SCOPE_VIOLATION", history: spent, budget, now }).next, "stop");
});

test("broken output is recognised from the package's integrity checks only", () => {
  assert.equal(qaShowsBrokenOutput({ checks: [{ kind: "black_frames", status: "failed" }] }), true);
  assert.equal(qaShowsBrokenOutput({ checks: [{ kind: "frame_count", status: "failed" }] }), true);
  assert.equal(qaShowsBrokenOutput({ checks: [{ kind: "black_frames", status: "passed" },
    { kind: "listening", status: "failed" }] }), false);
  for (const report of [null, {}, { checks: "x" }, { checks: [null] }]) assert.equal(qaShowsBrokenOutput(report), false);
});

test("the delivered round is the one with fewest problems, never one with broken output", () => {
  const round = (number, failed, needsHuman, extra = {}) => ({ round: number, qaSha256: sha(String(number)),
    counts: { failed, needs_human: needsHuman }, brokenOutput: false, ...extra });
  assert.equal(pickDeliveryRound([round(1, 3, 0), round(2, 1, 4), round(3, 1, 2)]).round, 3);
  assert.equal(pickDeliveryRound([round(1, 1, 2), round(2, 1, 2)]).round, 2, "ties go to the latest round");
  assert.equal(pickDeliveryRound([round(1, 0, 0, { brokenOutput: true }), round(2, 5, 5)]).round, 2);
  assert.equal(pickDeliveryRound([round(1, 0, 0, { brokenOutput: true })]), null);
  assert.equal(pickDeliveryRound([round(1, 0, 0, { qaSha256: "short" }), { round: 2 }, null]), null);
  assert.equal(pickDeliveryRound([]), null);

  const note = deliveryNote(round(3, 1, 0, { aiOverrides: ["seam-002"] }),
    { checks: [{ check_id: "seam-004", kind: "seam", status: "failed", detail: "半个字" }] });
  assert.match(note, /第 3 轮/u);
  assert.match(note, /seam-004（failed）：半个字/u);
  assert.match(note, /seam-002/u);
  assert.equal(deliveryNote(null, {}), "");
});

test("failed QA checks keep QA's own detail and leave out listening and pacing items meant for a person", () => {
  const checks = failedQaChecks({ checks: [
    { check_id: "a", kind: "seam", status: "failed", detail: "x".repeat(5000), evidence: { frame: "f.png" } },
    { check_id: "b", kind: "listening", status: "needs_human", detail: "listen" },
    { check_id: "c", kind: "pacing", status: "needs_human" },
    { check_id: "d", kind: "picture", status: "needs_human", detail: "look" },
    { check_id: "e", kind: "listening", status: "failed", detail: "cut word" },
    { check_id: "f", kind: "seam", status: "passed" }] });
  assert.deepEqual(checks.map((check) => check.check_id), ["a", "d", "e"]);
  assert.deepEqual(checks[0].evidence, { frame: "f.png" });
  assert.match(checks[0].detail, /已截断，原文 5000 字/u);
  assert.equal("evidence" in checks[1], false);
  assert.deepEqual(failedQaChecks(null), []);
});

test("evidence is bound to its hash; missing, relative and repeated paths are dropped", async t => {
  const root = await tempDir(t);
  const qa = path.join(root, "qa.json");
  await writeFile(qa, "{\"checks\":[]}");
  const evidence = await collectRepairEvidence([
    { role: "qa_report", path: qa }, { role: "qa_again", path: qa }, { role: "missing", path: path.join(root, "none.json") },
    { role: "relative", path: "qa.json" }, { role: "Bad Role", path: qa }, { role: "folder", path: root }, null]);
  assert.deepEqual(evidence, [{ role: "qa_report", path: qa, bytes: 13, sha256: sha("{\"checks\":[]}") }]);
});

test("the repair packet carries the failure, budget, evidence and earlier conclusions and is written once", async t => {
  const root = await tempDir(t);
  const state = repairBudgetState(history([{}]), budget, T0);
  const failedAt = iso(T0 + 31 * MIN);
  const packet = buildRepairPacket({ runId: "run-1", round: 2, stage: "qa", errorCode: "VM_PMO_QA_FAILED",
    errorMessage: "qa failed", failedAt, budget: state,
    evidence: [{ role: "qa_report", path: path.join(root, "qa.json"), bytes: 2, sha256: sha("{}"), extra: "dropped" }],
    qaReport: { checks: [{ check_id: "seam-001", kind: "seam", status: "failed", detail: "cut mid-word" }] },
    previous: [{ round: 1, stage: "plan", errorCode: null, outcome: "completed", report: "r".repeat(3000) }],
    rejected: ["keep range overlaps"] });
  assert.equal(packet.schema, REPAIR_PACKET_SCHEMA);
  assert.deepEqual(packet.budget, { used_ms: 30 * MIN, remaining_ms: 150 * MIN, sessions_used: 1, sessions_remaining: 7 });
  assert.deepEqual(packet.failed_checks.map((check) => check.check_id), ["seam-001"]);
  assert.deepEqual(Object.keys(packet.evidence[0]), ["role", "path", "bytes", "sha256"]);
  assert.deepEqual(packet.rejected, ["keep range overlaps"]);
  assert.match(packet.previous_repairs[0].report_excerpt, /已截断/u);

  const file = path.join(root, "repair-packet.json");
  const digest = await writeRepairPacket(file, packet);
  assert.equal(digest, sha(await readFile(file, "utf8")));
  await assert.rejects(writeRepairPacket(file, packet), { code: "EEXIST" });
  await assert.rejects(writeRepairPacket("relative.json", packet), { code: "VM_PMO_RUN_INPUT_INVALID" });
  await assert.rejects(writeRepairPacket(path.join(root, "other.json"), { schema: "x" }), { code: "VM_PMO_RUN_INPUT_INVALID" });

  for (const bad of [{ round: 0 }, { stage: "deliver" }, { errorCode: "bad" }, { failedAt: "now" }, { budget: null }])
    assert.throws(() => buildRepairPacket({ runId: "run-1", round: 2, stage: "qa", errorCode: "VM_PMO_QA_FAILED",
      failedAt, budget: state, ...bad }), { code: "VM_PMO_RUN_INPUT_INVALID" }, JSON.stringify(bad));
});
