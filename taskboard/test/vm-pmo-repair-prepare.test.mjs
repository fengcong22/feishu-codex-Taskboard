import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { prepareVmPmoRunInput } from "../server/vm-pmo-run-input.mjs";
import { validateVmPmoInput } from "../server/vm-pmo-result-validator.mjs";
import { deliverVmPmoBestRound, prepareVmPmoRepairRound } from "../server/vm-pmo-repair-prepare.mjs";
import { repairRoundDir } from "../server/vm-pmo-repair-archive.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const V3_INTERFACE = { workflowTemplate: { id: "vm_pmo_review_video", version: 1 },
  contract: { id: "vm_pmo_review_video", version: 3 }, driverId: "vm_pmo_review_video_v3", artifactKind: "review_mp4" };
const BUDGET = { totalMs: 3 * 60 * 60 * 1000, sessions: 8 };
const NOW = () => new Date("2026-12-10T06:00:00.000Z");

/** A prepared v3 attempt (same shape as the v3 tests' fixture) whose first round failed QA. */
async function failedRound(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vm-repair-prepare-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, "package");
  await mkdir(packageRoot);
  const manifestPath = path.join(packageRoot, "PACKAGE-MANIFEST.json");
  await writeFile(manifestPath, JSON.stringify({ name: "auto-cut-slicing", version: "0.3.0", interface: V3_INTERFACE }));
  const sourcePath = path.join(root, "source.mp4");
  await writeFile(sourcePath, "source");
  const prepared = await prepareVmPmoRunInput({ runRoot: path.join(root, "runs"), runId: "run-1", taskId: "task-1",
    pythonPath: path.join(root, "python.exe"),
    origin: { source: "feishu-base", packageSource: "subject-config", eventId: "event-1", baseToken: "base-1",
      tableId: "table-1", recordId: "record-1", subjectKey: "base-1:table-1", configVersion: 1, stageId: "initial",
      packageAlias: "slicing", stageSnapshot: { vmContext: { vmid: "vmid-1", title: "name", instruction: "开头那句重复的删掉" } } },
    profile: { fields: { namingFieldId: "fld-name", outputAttachmentFieldId: "fld-output" },
      stages: { initial: { instructionFieldId: "fld-instruction" } } },
    packageSnapshot: { packageAlias: "slicing", workspacePath: packageRoot,
      workflowTemplate: { id: "vm_pmo_review_video", version: 1 } },
    packageIdentity: { name: "auto-cut-slicing", version: "0.3.0", manifestSha256: sha(await readFile(manifestPath)),
      contractVersion: 3, driverId: "vm_pmo_review_video_v3" },
    acquisition: { path: sourcePath, sha256: sha("source"), bytes: 6, duration_ms: 25000,
      vmid_binding: "vm_api_verified", vmid: "vmid-1" },
    aiSession: { agent: "codex", model: "gpt-test" } });
  const { context } = await validateVmPmoInput({ contextPath: prepared.contextPath });

  // Round 1's outputs: intent, plan, a QA report with one failed check and its per-seam evidence.
  await writeFile(context.intent_path, "{\"intent\":\"round-1\"}\n");
  await writeFile(context.plan_path, "{\"plan\":\"round-1\"}\n");
  await mkdir(path.dirname(context.qa_path), { recursive: true });
  await writeFile(context.qa_path, JSON.stringify({ checks: [
    { check_id: "seam-2", kind: "seam", status: "failed", detail: "一句话被切断", evidence: { seam: 2 } },
    { check_id: "pace", kind: "pacing", status: "needs_human", detail: "节奏" },
    { check_id: "ok", kind: "seam", status: "passed" }] }) + "\n");
  const qa = path.parse(context.qa_path);
  const cuts = path.join(qa.dir, `${qa.name}-cuts`);
  await mkdir(cuts);
  await writeFile(path.join(cuts, "manifest.json"), "{\"seams\":[]}\n");
  // One finished planning session.
  const session = path.join(path.dirname(context.run_dir), "ai-sessions", "session-001");
  await mkdir(session, { recursive: true });
  await writeFile(path.join(session, "report.txt"), "plan done\n");
  await writeFile(path.join(session, "outcome.json"), "{\"outcome\":\"completed\"}\n");

  const run = { runId: "run-1", planSha256: sha("{\"plan\":\"round-1\"}\n"), repairHistory: [{ round: 1, stage: "plan", errorCode: null,
    startedAt: "2026-12-10T05:00:00.000Z", finishedAt: "2026-12-10T05:10:00.000Z", outcome: "completed", charged: true }] };
  return { context, run, session };
}

const gone = file => access(file).then(() => false, () => true);

test("a failed round is archived and the repair packet is written into it once", async t => {
  const { context, run, session } = await failedRound(t);
  const input = { context, run, round: 2, stage: "qa", errorCode: "VM_PMO_QA_FAILED", budget: BUDGET, now: NOW };
  const result = await prepareVmPmoRepairRound(input);

  const roundDir = repairRoundDir(context, 1);
  const qa = path.parse(context.qa_path);
  const cutsManifest = path.join(roundDir, `${qa.name}-cuts`, "manifest.json");
  assert.deepEqual(result, { packetPath: path.join(roundDir, "repair-packet-round-2.json"),
    previousIntentPath: path.join(roundDir, path.basename(context.intent_path)), cutEvidenceManifest: cutsManifest });
  // The originals left the attempt; analyze outputs stay.
  for (const file of [context.intent_path, context.plan_path, context.qa_path, path.join(qa.dir, `${qa.name}-cuts`)])
    assert.ok(await gone(file), file);
  assert.equal(await readFile(result.previousIntentPath, "utf8"), "{\"intent\":\"round-1\"}\n");

  const text = await readFile(result.packetPath, "utf8");
  const packet = JSON.parse(text);
  assert.deepEqual([packet.run_id, packet.round, packet.stage, packet.error_code, packet.failed_at],
    ["run-1", 2, "qa", "VM_PMO_QA_FAILED", "2026-12-10T06:00:00.000Z"]);
  // Listening and pacing calls are left to a person; only the cut seam is the AI's to repair.
  assert.deepEqual(packet.failed_checks.map(check => check.check_id), ["seam-2"]);
  const roles = new Map(packet.evidence.map(entry => [entry.role, entry.path]));
  assert.equal(roles.get("archived_intent"), result.previousIntentPath);
  assert.equal(roles.get("archived_plan"), path.join(roundDir, path.basename(context.plan_path)));
  assert.equal(roles.get("archived_qa_report"), path.join(roundDir, path.basename(context.qa_path)));
  assert.equal(roles.get("cut_evidence_manifest"), cutsManifest);
  assert.equal(roles.get("session_report_1"), path.join(session, "report.txt"));
  // Nothing that was moved is still pointed at in the attempt directory.
  assert.equal(roles.get("intent"), undefined);
  assert.equal(roles.get("qa_report"), undefined);
  for (const entry of packet.evidence) assert.match(entry.sha256 ?? "", /^[a-f0-9]{64}$/u, entry.role);
  assert.deepEqual(packet.previous_repairs, []);

  // An interrupted orchestrator calls again: same answer, the packet is not rewritten.
  const again = await prepareVmPmoRepairRound({ ...input, now: () => new Date("2026-12-10T07:00:00.000Z") });
  assert.deepEqual(again, result);
  assert.equal(await readFile(result.packetPath, "utf8"), text);
});

test("a round without seam evidence names none, and round 1 is not a repair", async t => {
  const { context, run } = await failedRound(t);
  const qa = path.parse(context.qa_path);
  await rm(path.join(qa.dir, `${qa.name}-cuts`), { recursive: true });
  const result = await prepareVmPmoRepairRound({ context, run, round: 2, stage: "render",
    errorCode: "VM_PMO_RENDER_FAILED", budget: BUDGET, now: NOW });
  assert.equal(result.cutEvidenceManifest, null);
  const packet = JSON.parse(await readFile(result.packetPath, "utf8"));
  assert.equal(packet.evidence.some(entry => entry.role === "cut_evidence_manifest"), false);

  await assert.rejects(prepareVmPmoRepairRound({ context, run, round: 1, stage: "qa", errorCode: "VM_PMO_QA_FAILED",
    budget: BUDGET, now: NOW }), { code: "VM_PMO_RUN_INPUT_INVALID" });
});

/** Writes a rendered round into the attempt: plan, MP4 and a QA report with `failed` failed checks. */
async function renderedRound(context, label, failed) {
  const planText = `{"plan":"${label}"}\n`;
  const mp4 = `mp4-${label}`;
  const qaText = JSON.stringify({ checks: Array.from({ length: failed }, (_, index) =>
    ({ check_id: `seam-${index}`, kind: "seam", status: "failed", detail: "切断" })) }) + "\n";
  await writeFile(context.intent_path, `{"intent":"${label}"}\n`);
  await writeFile(context.plan_path, planText);
  await writeFile(context.output_path, mp4);
  await writeFile(context.qa_path, qaText);
  return { planSha256: sha(planText), outputSha256: sha(mp4), qaSha256: sha(qaText) };
}

test("a spent budget restores the round with the fewest failed checks and checks it is that round", async t => {
  const { context, run } = await failedRound(t);
  const qa = path.parse(context.qa_path);
  await rm(path.join(qa.dir, `${qa.name}-cuts`), { recursive: true });
  const one = await renderedRound(context, "round-1", 1);
  await prepareVmPmoRepairRound({ context, run: { ...run, planSha256: one.planSha256 }, round: 2, stage: "qa",
    errorCode: "VM_PMO_QA_FAILED", budget: BUDGET, now: NOW });
  const two = await renderedRound(context, "round-2", 3);

  const seen = [];
  const restored = await deliverVmPmoBestRound({ context, run: { ...run, planSha256: two.planSha256 }, round: 2, now: NOW,
    validateRestored: async () => { seen.push(await readFile(context.plan_path, "utf8"));
      return { status: "rendered", planSha256: one.planSha256, artifact: { kind: "review_mp4", sha256: one.outputSha256 } }; } });
  assert.deepEqual(restored, { round: 1, planSha256: one.planSha256, qaSha256: one.qaSha256,
    renderResult: { status: "rendered", planSha256: one.planSha256, artifact: { kind: "review_mp4", sha256: one.outputSha256 } } });
  // Round 1 is back in the attempt; round 2 stays archived.
  assert.deepEqual(seen, ["{\"plan\":\"round-1\"}\n"]);
  assert.equal(await readFile(context.output_path, "utf8"), "mp4-round-1");
  assert.equal(await readFile(path.join(repairRoundDir(context, 2), path.basename(context.output_path)), "utf8"), "mp4-round-2");
});

test("a restored render that is not the archived round is refused, and no usable round means null", async t => {
  const { context, run } = await failedRound(t);
  const qa = path.parse(context.qa_path);
  await rm(path.join(qa.dir, `${qa.name}-cuts`), { recursive: true });
  const one = await renderedRound(context, "round-1", 1);
  await assert.rejects(deliverVmPmoBestRound({ context, run: { ...run, planSha256: one.planSha256 }, round: 1, now: NOW,
    validateRestored: async () => ({ status: "rendered", planSha256: one.planSha256,
      artifact: { kind: "review_mp4", sha256: "f".repeat(64) } }) }), { code: "VM_PMO_REPAIR_INVALID" });

  // A round that never rendered an MP4 cannot be delivered.
  const bare = await failedRound(t);
  assert.equal(await deliverVmPmoBestRound({ context: bare.context, run: bare.run, round: 1, now: NOW,
    validateRestored: async () => assert.fail("nothing to validate") }), null);
});
