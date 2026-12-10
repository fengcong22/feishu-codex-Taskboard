import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { archiveVmPmoRepairRound, listVmPmoRepairRounds, REPAIR_ROUND_SCHEMA, repairRoundDir,
  restoreVmPmoRepairRound } from "../server/vm-pmo-repair-archive.mjs";
import { pickDeliveryRound } from "../server/vm-pmo-repair.mjs";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const exists = async (file) => { try { await lstat(file); return true; } catch { return false; } };
const PLAN = sha("plan");

async function attempt(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vm-repair-archive-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, "run-1", "attempt-1");
  await mkdir(path.join(runDir, "evidence"), { recursive: true });
  const at = (name) => path.join(runDir, name);
  const context = { run_dir: runDir, intent_path: at("edit-intent.json"), plan_path: at("plan.json"),
    plan_result_path: at("plan-result.json"), result_path: at("result.json"), output_path: at("output.mp4"),
    qa_path: at("qa.json"), qa_review_path: at("qa-review.json") };
  // Analyze outputs: a repair round reuses them, so they never move.
  await writeFile(at("input.json"), "{}");
  await writeFile(path.join(runDir, "evidence", "manifest.json"), "{}");
  return { root, runDir, context, at };
}

const QA_ONE = { checks: [
  { check_id: "seam-001", kind: "seam", status: "failed", detail: "cut mid-word" },
  { check_id: "pic-1", kind: "picture", status: "needs_human" },
  { check_id: "listen", kind: "listening", status: "needs_human" },
  { check_id: "frames", kind: "black_frames", status: "passed" }] };

async function renderedRound(at, { mp4 = "mp4-1", qa = QA_ONE } = {}) {
  await writeFile(at("edit-intent.json"), JSON.stringify({ mp4 }));
  await writeFile(at("plan.json"), "{}");
  await writeFile(at("plan-result.json"), "{}");
  await writeFile(at("result.json"), "{}");
  await writeFile(at("output.mp4"), mp4);
  await writeFile(at("output.words.json"), "[]");
  await writeFile(at("qa-result.json"), "{}");
  await writeFile(at("qa.json"), JSON.stringify(qa));
  await writeFile(at("qa-review-request.json"), "{}");
  await mkdir(at("qa-frames"), { recursive: true });
  await writeFile(path.join(at("qa-frames"), "f1.png"), "png");
  // Per-seam evidence the package writes beside the QA report; bound to this round's MP4.
  await mkdir(at("qa-cuts"), { recursive: true });
  await writeFile(path.join(at("qa-cuts"), "cuts.json"), "{}");
}

test("a round's outputs leave the attempt; analyze outputs stay; the summary counts what QA left open", async t => {
  const { context, at } = await attempt(t);
  await renderedRound(at);
  const summary = await archiveVmPmoRepairRound(context, { round: 1, planSha256: PLAN });
  const target = repairRoundDir(context, 1);
  assert.equal(summary.schema, REPAIR_ROUND_SCHEMA);
  for (const name of ["edit-intent.json", "plan.json", "plan-result.json", "result.json", "output.mp4",
    "output.words.json", "qa-result.json", "qa.json", "qa-review-request.json", "qa-frames", "qa-cuts"]) {
    assert.equal(await exists(at(name)), false, `${name} left the attempt`);
    assert.equal(await exists(path.join(target, name)), true, `${name} is archived`);
  }
  assert.equal(await exists(at("input.json")), true);
  assert.equal(await exists(path.join(context.run_dir, "evidence", "manifest.json")), true);
  // Listening and pacing items for a person are not open problems; picture needs_human is.
  assert.deepEqual(summary.counts, { failed: 1, needs_human: 1 });
  assert.equal(summary.broken_output, false);
  assert.equal(summary.output_sha256, sha("mp4-1"));
  assert.equal(summary.qa_sha256, sha(JSON.stringify(QA_ONE)));
  assert.equal(summary.intent_path, path.join(target, "edit-intent.json"));
  assert.equal(summary.plan_sha256, PLAN);
  assert.equal(await exists(path.join(target, "round.pending.json")), false);
  // A second call after the move returns what was recorded.
  assert.deepEqual(await archiveVmPmoRepairRound(context, { round: 1, planSha256: PLAN }), summary);
});

test("archived rounds are listed for delivery and a broken round is never chosen", async t => {
  const { context, at } = await attempt(t);
  await renderedRound(at, { mp4: "mp4-1" });
  await archiveVmPmoRepairRound(context, { round: 1 });
  await renderedRound(at, { mp4: "mp4-2", qa: { checks: [{ check_id: "frames", kind: "black_frames", status: "failed" }] } });
  await archiveVmPmoRepairRound(context, { round: 2 });
  await renderedRound(at, { mp4: "mp4-3", qa: { checks: [
    { check_id: "a", kind: "seam", status: "failed" }, { check_id: "b", kind: "seam", status: "failed" }] } });
  await archiveVmPmoRepairRound(context, { round: 3 });
  const rounds = await listVmPmoRepairRounds(context);
  assert.deepEqual(rounds.map((entry) => entry.round), [1, 2, 3]);
  assert.deepEqual(rounds.map((entry) => entry.brokenOutput), [false, true, false]);
  // Round 2 has the fewest failed checks but a broken file; round 1 beats round 3.
  assert.equal(pickDeliveryRound(rounds).round, 1);
});

test("a chosen round is moved back intact and never replaces a newer file", async t => {
  const { context, at } = await attempt(t);
  await renderedRound(at, { mp4: "mp4-1" });
  await archiveVmPmoRepairRound(context, { round: 1 });
  // A newer round's MP4 is in place: restoring would replace it.
  await writeFile(at("output.mp4"), "newer");
  await assert.rejects(restoreVmPmoRepairRound(context, 1), { code: "VM_PMO_REPAIR_RESTORE_CONFLICT" });
  assert.equal(await readFile(at("output.mp4"), "utf8"), "newer");
  assert.equal(await exists(path.join(repairRoundDir(context, 1), "output.mp4")), true, "nothing moved on refusal");

  await rm(at("output.mp4"));
  const summary = await restoreVmPmoRepairRound(context, 1);
  assert.equal(summary.round, 1);
  assert.equal(await readFile(at("output.mp4"), "utf8"), "mp4-1");
  assert.equal(await exists(path.join(at("qa-frames"), "f1.png")), true);
  assert.equal(await exists(path.join(at("qa-cuts"), "cuts.json")), true);
  assert.equal(await exists(path.join(repairRoundDir(context, 1), "restored.json")), true);
  await assert.rejects(restoreVmPmoRepairRound(context, 1), { code: "VM_PMO_REPAIR_RESTORE_CONFLICT" });
});

test("a tampered archived MP4 is refused on restore", async t => {
  const { context, at } = await attempt(t);
  await renderedRound(at, { mp4: "mp4-1" });
  await archiveVmPmoRepairRound(context, { round: 1 });
  await writeFile(path.join(repairRoundDir(context, 1), "output.mp4"), "swapped");
  await assert.rejects(restoreVmPmoRepairRound(context, 1), { code: "VM_PMO_REPAIR_ARCHIVE_INVALID" });
  assert.equal(await exists(at("output.mp4")), false);
});

test("malformed input, an empty round and an occupied partial archive are refused", async t => {
  const { context, at } = await attempt(t);
  const invalid = { code: "VM_PMO_REPAIR_ARCHIVE_INVALID" };
  await assert.rejects(archiveVmPmoRepairRound(context, { round: 1 }), invalid, "nothing to archive");
  await renderedRound(at);
  for (const round of [0, 65, 1.5, "1"]) await assert.rejects(archiveVmPmoRepairRound(context, { round }), invalid);
  await assert.rejects(archiveVmPmoRepairRound(context, { round: 1, planSha256: "short" }), invalid);
  await assert.rejects(archiveVmPmoRepairRound({ ...context, run_dir: "attempt-1" }, { round: 1 }), invalid);
  await assert.rejects(archiveVmPmoRepairRound({ ...context, qa_path: path.join(os.tmpdir(), "qa.json") }, { round: 1 }),
    invalid, "an output outside the attempt");
  // A leftover directory already holding one of this round's names is never overwritten.
  await mkdir(repairRoundDir(context, 1), { recursive: true });
  await writeFile(path.join(repairRoundDir(context, 1), "output.mp4"), "older");
  await assert.rejects(archiveVmPmoRepairRound(context, { round: 1 }), invalid);
  assert.equal(await readFile(path.join(repairRoundDir(context, 1), "output.mp4"), "utf8"), "older");
  assert.equal(await exists(at("output.mp4")), true);
  assert.deepEqual(await listVmPmoRepairRounds(context), [], "a directory without round.json is not a round");
  void readdir;
});

test("the reverse ASR of the MP4 leaves with its round even when the MP4 is not named output", async t => {
  const { context: base, at } = await attempt(t);
  // Real runs name the MP4 after the lesson; output.words.json does not share that stem.
  const context = { ...base, output_path: at("lesson-draft.mp4") };
  const words = JSON.stringify({ schema_version: 1, source_sha256: sha("mp4-1"), words: [] });
  await writeFile(at("edit-intent.json"), "{}");
  await writeFile(at("plan.json"), "{}");
  await writeFile(at("result.json"), "{}");
  await writeFile(at("lesson-draft.mp4"), "mp4-1");
  await writeFile(at("output.words.json"), words);
  await writeFile(at("qa-result.json"), "{}");
  await writeFile(at("qa.json"), JSON.stringify(QA_ONE));
  const summary = await archiveVmPmoRepairRound(context, { round: 1, planSha256: PLAN });
  const target = repairRoundDir(context, 1);
  assert.equal(await exists(at("output.words.json")), false, "the next round's QA must transcribe its own MP4");
  assert.equal(await readFile(path.join(target, "output.words.json"), "utf8"), words);
  assert.ok(summary.files.some((entry) => entry.name === "output.words.json"));
  assert.equal(summary.output_sha256, sha("mp4-1"));
  // Delivering this round brings its words back beside its MP4.
  await restoreVmPmoRepairRound(context, 1);
  assert.equal(await readFile(at("output.words.json"), "utf8"), words);
  assert.equal(await readFile(at("lesson-draft.mp4"), "utf8"), "mp4-1");
});
