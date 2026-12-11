import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { failedQaChecks, qaShowsBrokenOutput } from "./vm-pmo-repair.mjs";
import { VM_PMO_QA_BEFORE_REVIEW, VM_PMO_QA_RESULT, VM_PMO_QA_REVIEW_RESULT } from "./vm-pmo-result-validator.mjs";

/**
 * Per-round archive of the T1 repair loop. Before a repair round plans again, the previous round's
 * plan-and-render outputs leave the attempt directory for `<runRoot>/<runId>/repairs/<attempt>-round-N/`:
 * the intent, plan and plan receipt, the MP4 with every file bound to it (its reverse ASR), the render
 * receipt, QA and the AI picture review. The attempt's analyze outputs and evidence stay, so a repair
 * never reanalyzes. The archive sits beside the AI-writable attempt directory: a repair session may
 * read it, never replace it.
 *
 * Same guarantees as archiveVmPmoQa: the round directory is created exclusively, nothing in it is
 * ever overwritten, and a call after a completed or partial move continues instead of failing.
 * `round.json` is the summary pickDeliveryRound reads; restoreVmPmoRepairRound moves a chosen round
 * back so the normal delivery path registers exactly the file QA checked.
 */

export const REPAIR_ROUND_SCHEMA = "taskboard/vm-pmo-repair-round";
export const REPAIR_ROUND_VERSION = 1;
export const REPAIR_ROUND_FILE = "round.json";
const MAX_ROUND = 64;
const HASH = /^[a-f0-9]{64}$/u;

function failure(code) { const error = new Error(code); error.code = code; return error; }
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
const INVALID = "VM_PMO_REPAIR_ARCHIVE_INVALID";
// The package's reverse ASR of the rendered MP4 (auto_cut_slicing vm_pmo qa --reverse-asr).
const OUTPUT_WORDS = "output.words.json";

async function present(file) {
  try { await lstat(file); return true; } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw failure(INVALID);
  }
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function checkedContext(context) {
  if (!object(context) || typeof context.run_dir !== "string" || !path.isAbsolute(context.run_dir))
    throw failure(INVALID);
  for (const key of ["intent_path", "plan_path", "plan_result_path", "result_path", "output_path", "qa_path",
    "qa_review_path"]) {
    const value = context[key];
    if (typeof value !== "string" || !path.isAbsolute(value) || !inside(context.run_dir, value)) throw failure(INVALID);
  }
  return context;
}

function checkedRound(round) {
  if (!Number.isSafeInteger(round) || round < 1 || round > MAX_ROUND) throw failure(INVALID);
  return round;
}

export function repairRoot(context) {
  return path.join(path.dirname(checkedContext(context).run_dir), "repairs");
}

export function repairRoundDir(context, round) {
  return path.join(repairRoot(context), `${path.basename(context.run_dir)}-round-${checkedRound(round)}`);
}

/** Every output of one plan-and-render round that exists now, as `{from, name}`. Names must be
 * unique: two outputs with the same base name could not share the round directory. */
async function roundFiles(context) {
  const report = path.parse(context.qa_path);
  const output = path.parse(context.output_path);
  const candidates = [context.intent_path, context.plan_path, context.plan_result_path, context.result_path,
    path.join(context.run_dir, VM_PMO_QA_RESULT), context.qa_path,
    path.join(report.dir, `${report.name}-review-request.json`), path.join(report.dir, `${report.name}-frames`),
    // Per-seam evidence (auto_cut_slicing cut-evidence) is bound to this round's MP4 and refuses an existing folder.
    path.join(report.dir, `${report.name}-cuts`),
    context.qa_review_path, path.join(context.run_dir, VM_PMO_QA_REVIEW_RESULT),
    path.join(context.run_dir, VM_PMO_QA_BEFORE_REVIEW),
    // The package writes the reverse ASR of this round's MP4 under a fixed name, not the MP4's stem, and
    // skips transcribing while it exists: left behind, the next round's QA would check its MP4 against
    // this round's words and fail on the source_sha256 mismatch.
    path.join(context.run_dir, OUTPUT_WORDS)];
  // Other files the package bound to the MP4 share its stem (<stem>.mp4, <stem>.*).
  let names = [];
  try { names = await readdir(output.dir); } catch (error) { if (error?.code !== "ENOENT") throw failure(INVALID); }
  for (const name of names) if (name === output.base || name.startsWith(`${output.name}.`))
    candidates.push(path.join(output.dir, name));
  const seen = new Set(), byName = new Set(), files = [];
  for (const from of candidates) {
    if (seen.has(from) || !inside(context.run_dir, from)) continue;
    seen.add(from);
    if (!await present(from)) continue;
    const name = path.basename(from);
    if (byName.has(name)) throw failure(INVALID);
    byName.add(name);
    files.push({ from, name });
  }
  return files;
}

async function sha256(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

/** What QA said about the archived round; a round without a readable QA report has null counts,
 * which pickDeliveryRound never chooses. */
async function qaSummary(target, context) {
  const qaFile = path.join(target, path.basename(context.qa_path));
  if (!await present(qaFile)) return { qaSha256: null, counts: null, brokenOutput: null };
  let text;
  try { text = await readFile(qaFile); } catch { throw failure(INVALID); }
  let report = null;
  try { report = JSON.parse(text.toString("utf8")); } catch {}
  if (!object(report)) return { qaSha256: null, counts: null, brokenOutput: null };
  const open = failedQaChecks(report, Infinity);
  return {
    qaSha256: createHash("sha256").update(text).digest("hex"),
    counts: { failed: open.filter((check) => check.status === "failed").length,
      needs_human: open.filter((check) => check.status === "needs_human").length },
    brokenOutput: qaShowsBrokenOutput(report),
  };
}

function validSummary(value, round) {
  return object(value) && value.schema === REPAIR_ROUND_SCHEMA && value.schema_version === REPAIR_ROUND_VERSION
    && value.round === round && Array.isArray(value.files)
    && value.files.every((entry) => object(entry) && typeof entry.name === "string" && entry.name === path.basename(entry.name)
      && typeof entry.relative === "string" && !path.isAbsolute(entry.relative) && !entry.relative.startsWith(".."))
    && (value.plan_sha256 === null || HASH.test(value.plan_sha256))
    && (value.qa_sha256 === null || HASH.test(value.qa_sha256));
}

async function readSummary(target, round) {
  let value;
  try { value = JSON.parse(await readFile(path.join(target, REPAIR_ROUND_FILE), "utf8")); } catch { throw failure(INVALID); }
  if (!validSummary(value, round)) throw failure(INVALID);
  return value;
}

/** Moves round `round`'s outputs into its round directory and returns the round summary. */
export async function archiveVmPmoRepairRound(context, { round, planSha256 = null, now = () => new Date() } = {}) {
  checkedContext(context);
  checkedRound(round);
  if (planSha256 !== null && !HASH.test(planSha256)) throw failure(INVALID);
  const root = repairRoot(context);
  const target = repairRoundDir(context, round);
  const summaryFile = path.join(target, REPAIR_ROUND_FILE);
  const files = await roundFiles(context);
  if (!files.length) {
    // Already archived (the run was not requeued yet): return what was recorded.
    if (await present(summaryFile)) return readSummary(target, round);
    throw failure(INVALID);
  }
  await mkdir(root, { recursive: true });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw failure(INVALID);
  let earlier = [];
  try { await mkdir(target); } catch (error) {
    // A partial earlier move may have left the directory; it is reused only if nothing there would be replaced.
    if (error?.code !== "EEXIST") throw failure(INVALID);
    const kept = await lstat(target);
    if (!kept.isDirectory() || kept.isSymbolicLink()) throw failure(INVALID);
    earlier = await readdir(target);
    if (earlier.includes(REPAIR_ROUND_FILE) || files.some((file) => earlier.includes(file.name))) throw failure(INVALID);
  }
  // The record of where each file came from is written before anything moves, so a move that stops
  // half way can still be restored.
  const moved = files.map((file) => ({ name: file.name, relative: path.relative(context.run_dir, file.from) }));
  const pending = path.join(target, "round.pending.json");
  let carried = [];
  try { carried = JSON.parse(await readFile(pending, "utf8")); } catch {}
  const record = [...(Array.isArray(carried) ? carried : []), ...moved];
  await writeFile(pending, JSON.stringify(record, null, 2) + "\n", "utf8");
  for (const file of files) await rename(file.from, path.join(target, file.name));

  const qa = await qaSummary(target, context);
  const output = path.join(target, path.basename(context.output_path));
  const summary = {
    schema: REPAIR_ROUND_SCHEMA, schema_version: REPAIR_ROUND_VERSION, round,
    archived_at: now().toISOString(), plan_sha256: planSha256,
    files: record,
    output_path: await present(output) ? output : null,
    output_sha256: await present(output) ? await sha256(output) : null,
    qa_path: qa.qaSha256 ? path.join(target, path.basename(context.qa_path)) : null,
    qa_sha256: qa.qaSha256, counts: qa.counts, broken_output: qa.brokenOutput,
    intent_path: record.some((entry) => entry.name === path.basename(context.intent_path))
      ? path.join(target, path.basename(context.intent_path)) : null,
  };
  await writeFile(summaryFile, JSON.stringify(summary, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  await rename(pending, path.join(target, "round.moved.json"));
  return summary;
}

/** Every archived round of this attempt as pickDeliveryRound candidates, oldest first. */
export async function listVmPmoRepairRounds(context) {
  const root = repairRoot(context);
  const prefix = `${path.basename(context.run_dir)}-round-`;
  let names = [];
  try { names = await readdir(root); } catch (error) { if (error?.code !== "ENOENT") throw failure(INVALID); }
  const rounds = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const round = Number(name.slice(prefix.length));
    if (!Number.isSafeInteger(round) || String(round) !== name.slice(prefix.length)) continue;
    if (!await present(path.join(root, name, REPAIR_ROUND_FILE))) continue;
    const summary = await readSummary(path.join(root, name), round);
    rounds.push({ round, qaSha256: summary.qa_sha256, counts: summary.counts, brokenOutput: summary.broken_output === true,
      aiOverrides: [], summary });
  }
  return rounds.sort((a, b) => a.round - b.round);
}

/** Moves an archived round back into the attempt directory, for delivery on an exhausted budget.
 * Refused when anything it would put back is already there, so a newer round is never replaced. */
export async function restoreVmPmoRepairRound(context, round) {
  checkedContext(context);
  const target = repairRoundDir(context, round);
  const summary = await readSummary(target, round);
  const moves = summary.files.map((entry) => ({ from: path.join(target, entry.name),
    to: path.join(context.run_dir, entry.relative) }));
  if (moves.some((move) => !inside(context.run_dir, move.to))) throw failure(INVALID);
  for (const move of moves) {
    if (await present(move.to)) throw failure("VM_PMO_REPAIR_RESTORE_CONFLICT");
    if (!await present(move.from)) throw failure(INVALID);
  }
  if (summary.output_sha256 && await sha256(path.join(target, path.basename(context.output_path))) !== summary.output_sha256)
    throw failure(INVALID);
  for (const move of moves) {
    await mkdir(path.dirname(move.to), { recursive: true });
    await rename(move.from, move.to);
  }
  await writeFile(path.join(target, "restored.json"), JSON.stringify({ round, files: summary.files.map((entry) => entry.relative) },
    null, 2) + "\n", { encoding: "utf8", flag: "wx" });
  return summary;
}
