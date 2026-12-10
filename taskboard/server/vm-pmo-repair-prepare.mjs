import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { createHash } from "node:crypto";

import { buildRepairPacket, collectRepairEvidence, defaultRepairCandidates, pickDeliveryRound, repairBudgetState,
  writeRepairPacket } from "./vm-pmo-repair.mjs";
import { archiveVmPmoRepairRound, listVmPmoRepairRounds, repairRoundDir,
  restoreVmPmoRepairRound } from "./vm-pmo-repair-archive.mjs";
import { VM_PMO_QA_RESULT, VM_PMO_QA_REVIEW_RESULT } from "./vm-pmo-result-validator.mjs";

/**
 * The T1 repair hook behind the orchestrator's `prepareRepair`, apart from the runtime so it can be
 * tested on a bound execution context alone.
 *
 * Round `round - 1` failed. Its outputs move beside the attempt (archiveVmPmoRepairRound); the AI then
 * reads the archived copies, the attempt's analyze evidence and its last planning sessions. The packet
 * the next planning session reads first is written once into that archived round, where the session
 * may read it but never replace it. A packet left by an interrupted earlier call is reused.
 *
 * Returns `{packetPath, previousIntentPath, cutEvidenceManifest}` for the orchestrator's repairPending.
 */

const HASH = /^[a-f0-9]{64}$/u;
const SESSION_LIMIT = 3;

function failure(code) { const error = new Error(code); error.code = code; return error; }

async function isFile(file) {
  try { return (await lstat(file)).isFile(); } catch { return false; }
}

/** The archived copies of the failed round's outputs, by role. Missing ones are dropped later. */
function archivedCandidates(context, roundDir) {
  return [["archived_intent", context.intent_path], ["archived_plan", context.plan_path],
    ["archived_plan_result", context.plan_result_path], ["archived_render_result", context.result_path],
    ["archived_qa_report", context.qa_path], ["archived_qa_result", VM_PMO_QA_RESULT],
    ["archived_qa_review", context.qa_review_path], ["archived_qa_review_result", VM_PMO_QA_REVIEW_RESULT]]
    .filter(([, file]) => typeof file === "string" && file.length > 0)
    .map(([role, file]) => ({ role, path: path.join(roundDir, path.basename(file)) }));
}

/** The attempt's latest planning sessions (report, outcome, events), oldest first. */
async function latestSessionDirs(context) {
  const sessions = path.join(path.dirname(context.run_dir), "ai-sessions");
  const names = await readdir(sessions).catch(() => []);
  return names.sort().slice(-SESSION_LIMIT).map((name) => path.join(sessions, name));
}

export async function prepareVmPmoRepairRound({ context, run, round, stage, errorCode, budget,
  now = () => new Date() }) {
  if (!context || typeof context.run_dir !== "string" || !path.isAbsolute(context.run_dir)
    || !run || typeof run.runId !== "string" || !Number.isSafeInteger(round) || round < 2)
    throw failure("VM_PMO_RUN_INPUT_INVALID");
  const failedRound = round - 1;
  const summary = await archiveVmPmoRepairRound(context, { round: failedRound,
    planSha256: HASH.test(run.planSha256 ?? "") ? run.planSha256 : null, now });
  const roundDir = repairRoundDir(context, failedRound);
  // Per-seam evidence moved with its round (vm-pmo-repair-archive keeps `<qa>-cuts`).
  const cutsManifest = path.join(roundDir, `${path.parse(context.qa_path).name}-cuts`, "manifest.json");

  const sessionDirs = await latestSessionDirs(context);
  const evidence = await collectRepairEvidence(defaultRepairCandidates(context, { sessionDirs,
    extra: [...archivedCandidates(context, roundDir), { role: "cut_evidence_manifest", path: cutsManifest }] }));

  let qaReport = null;
  if (summary.qa_path) {
    try { qaReport = JSON.parse(await readFile(summary.qa_path, "utf8")); } catch { qaReport = null; }
  }
  const history = run.repairHistory ?? [];
  const at = now();
  const packet = buildRepairPacket({ runId: run.runId, round, stage, errorCode, failedAt: at.toISOString(),
    budget: repairBudgetState(history, budget, at.getTime()), evidence, qaReport,
    previous: history.filter((entry) => entry.round > 1).map((entry) => ({ ...entry, report: "" })) });

  const packetPath = path.join(roundDir, `repair-packet-round-${round}.json`);
  try { await writeRepairPacket(packetPath, packet); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }

  return { packetPath, previousIntentPath: summary.intent_path ?? null,
    cutEvidenceManifest: await isFile(cutsManifest) ? cutsManifest : null };
}

async function fileSha256(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

/**
 * Budget spent: round `round` (the one that just failed) is archived like any other, the round with
 * the fewest open problems is chosen (pickDeliveryRound never picks a broken file) and moved back.
 * `validateRestored()` must validate the restored MP4 against its own plan with QA skipped; the
 * restored plan, MP4 and QA report must be the bytes that round was archived with.
 *
 * Returns `{round, planSha256, qaSha256, renderResult}` for the orchestrator, or null when no round
 * rendered a usable file with a plan and QA report on record.
 */
export async function deliverVmPmoBestRound({ context, run, round, validateRestored, now = () => new Date() }) {
  if (!context || typeof context.run_dir !== "string" || !path.isAbsolute(context.run_dir)
    || !run || !Number.isSafeInteger(round) || round < 1 || typeof validateRestored !== "function")
    throw failure("VM_PMO_RUN_INPUT_INVALID");
  await archiveVmPmoRepairRound(context, { round,
    planSha256: HASH.test(run.planSha256 ?? "") ? run.planSha256 : null, now });
  const candidates = (await listVmPmoRepairRounds(context)).filter((entry) =>
    HASH.test(entry.summary.plan_sha256 ?? "") && HASH.test(entry.summary.output_sha256 ?? ""));
  const chosen = pickDeliveryRound(candidates);
  if (chosen === null) return null;
  const summary = await restoreVmPmoRepairRound(context, chosen.round);
  const invalid = () => failure("VM_PMO_REPAIR_INVALID");
  if (await fileSha256(context.plan_path) !== summary.plan_sha256
    || await fileSha256(context.qa_path) !== summary.qa_sha256) throw invalid();
  const rendered = await validateRestored();
  if (rendered?.status !== "rendered" || rendered.planSha256 !== summary.plan_sha256
    || rendered.artifact?.sha256 !== summary.output_sha256) throw invalid();
  return { round: chosen.round, planSha256: summary.plan_sha256, qaSha256: summary.qa_sha256,
    renderResult: { status: "rendered", planSha256: rendered.planSha256, artifact: structuredClone(rendered.artifact) } };
}
