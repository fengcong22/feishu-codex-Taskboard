import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, realpath, mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import os from "node:os";

import { prepareVmPmoRunInput } from "../server/vm-pmo-run-input.mjs";
import { validateVmPmoInput } from "../server/vm-pmo-result-validator.mjs";
import { createVmPmoAiIntentRunner, isVmPmoAiProviderFailure, vmPmoAiEnvironment } from "../server/vm-pmo-ai-intent.mjs";
import { packageWorkflowFromManifest } from "../shared/feishu-package-workflow.mjs";
import { AI_INTENT_SCOPE_VIOLATION, AI_PROVIDER_FAILED, AI_TOOLS_UNAVAILABLE, runVmPmoDriver } from "../server/vm-pmo-v3-driver.mjs";
import { checkVmPmoAiTools, defaultVmPmoAiToolDir, isVmPmoAiReconnectNotice, resolveVmPmoAiTimeoutMs,
  runCodexSession, VM_PMO_AI_ENCODING_RULES,
  VM_PMO_AI_SESSION_ISOLATION,
  VM_PMO_AI_TIMEOUT_MS } from "../server/vm-pmo-ai-session.mjs";
import { AI_INTENT_TIMEOUT_MS } from "../server/vm-pmo-ai-intent.mjs";
import { QA_REVIEW_TIMEOUT_MS } from "../server/vm-pmo-qa-review.mjs";
import { resolveVmDownloadConfig } from "../server/vm-download-config.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const V3_INTERFACE = { workflowTemplate: { id: "vm_pmo_review_video", version: 1 },
  contract: { id: "vm_pmo_review_video", version: 3 }, driverId: "vm_pmo_review_video_v3", artifactKind: "review_mp4" };

async function fixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vm-v3-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, "package");
  await mkdir(packageRoot);
  const manifestPath = path.join(packageRoot, "PACKAGE-MANIFEST.json");
  await writeFile(manifestPath, JSON.stringify({ name: "auto-cut-slicing", version: "0.3.0", interface: V3_INTERFACE }));
  const sourcePath = path.join(root, "source.mp4");
  await writeFile(sourcePath, "source");
  return { runRoot: path.join(root, "runs"), runId: "run-1", taskId: "task-1", pythonPath: path.join(root, "python.exe"),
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
    aiSession: { agent: "codex", model: "gpt-test" } };
}

test("package workflow accepts the v3 contract only with its fixed driver", () => {
  assert.equal(packageWorkflowFromManifest(V3_INTERFACE).id, "vm_pmo_review_video");
  const { driverId: _driver, ...withoutDriver } = V3_INTERFACE;
  assert.throws(() => packageWorkflowFromManifest(withoutDriver));
  assert.throws(() => packageWorkflowFromManifest({ ...V3_INTERFACE, driverId: "vm_pmo_review_video_v2" }));
});

test("v3 input plans free-form feedback through AI intent with six run-local paths", async t => {
  const args = await fixture(t);
  const prepared = await prepareVmPmoRunInput(args);
  const bound = await validateVmPmoInput({ contextPath: prepared.contextPath });
  assert.equal(bound.input.schema_version, 3);
  assert.equal(bound.input.planning_mode, "ai_intent");
  assert.deepEqual(bound.input.ai_session, { agent: "codex", model: "gpt-test", session_id: "taskboard-run-1-p1" });
  assert.equal(bound.input.instructions[0].raw_text, "开头那句重复的删掉");
  for (const key of ["evidence_dir", "intent_context_path", "intent_path", "analyze_result_path", "qa_path", "qa_review_path"])
    assert.equal(path.dirname(bound.context[key]), bound.context.run_dir);
  await assert.rejects(prepareVmPmoRunInput({ ...args, runId: "run-2", aiSession: undefined }),
    { code: "VM_PMO_AI_NOT_CONFIGURED" });
});

test("v3 manual revision keeps the deterministic rule path without an AI session", async t => {
  const args = await fixture(t);
  const prepared = await prepareVmPmoRunInput({ ...args, aiSession: undefined,
    manualRevision: { sourceSha256: args.acquisition.sha256, note: "人工返修", clips: [{ startMs: 0, endMs: 1000 }] } });
  const { input } = await validateVmPmoInput({ contextPath: prepared.contextPath });
  assert.equal(input.planning_mode, "rule");
  assert.equal(input.ai_session, undefined);
  assert.equal(input.manual_revision.clips[0].end_ms, 1000);
});

test("v3 input validation refuses mixed planning modes", async t => {
  const args = await fixture(t);
  const prepared = await prepareVmPmoRunInput(args);
  const context = JSON.parse(await readFile(prepared.contextPath, "utf8"));
  const original = JSON.parse(await readFile(path.join(context.run_dir, "input.json"), "utf8"));
  for (const change of [
    null,
    input => { delete input.ai_session; },
    input => { input.planning_mode = "rule"; },
    input => { input.planning_mode = "guess"; },
    input => { input.manual_revision = { source_sha256: input.source.sha256, note: "x", clips: [{ start_ms: 0, end_ms: 10 }] }; },
    input => { input.prior_rounds = [{ round_id: "round-0" }]; },
  ]) {
    const directory = await mkdtemp(path.join(path.dirname(context.run_dir), "tampered-"));
    const input = structuredClone(original);
    if (change) change(input);
    const bytes = Buffer.from(JSON.stringify(input));
    await writeFile(path.join(directory, "input.json"), bytes);
    const moved = Object.fromEntries(Object.entries(context).map(([key, value]) =>
      [key, typeof value === "string" && value.startsWith(context.run_dir + path.sep)
        ? path.join(directory, path.relative(context.run_dir, value)) : value]));
    await writeFile(path.join(directory, "execution-context.json"),
      JSON.stringify({ ...moved, run_dir: directory, input_sha256: sha(bytes) }));
    const checked = validateVmPmoInput({ contextPath: path.join(directory, "execution-context.json") });
    // The unchanged copy proves the rejections come from the planning fields, not the relocation.
    if (!change) assert.equal((await checked).input.planning_mode, "ai_intent");
    else await assert.rejects(checked, { code: "RUN_BINDING_MISMATCH" });
  }
});

// A hanging fake has no pid so the deadline never signals a real process on this machine.
function fakeTurn({ events = [], exitCode = 0, hang = false } = {}) {
  const seen = {};
  const spawnTurn = ({ executable, args, prompt, env, onRawEvent }) => {
    Object.assign(seen, { executable, args, prompt, env });
    const child = new EventEmitter();
    child.pid = hang ? undefined : 4242;
    let resolve;
    const completion = new Promise(done => { resolve = done; });
    child.kill = () => resolve({ exitCode: null, signal: "SIGKILL" });
    seen.child = child;
    setImmediate(() => {
      for (const event of events) onRawEvent(event);
      if (!hang) resolve({ exitCode, signal: null });
    });
    return { child, completion };
  };
  return { seen, spawnTurn };
}

async function sessionFixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "vm-ai-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runDir = path.join(root, "attempt-1");
  const sessionDir = path.join(root, "session");
  await mkdir(runDir);
  await mkdir(sessionDir);
  const context = { run_dir: runDir, intent_path: path.join(runDir, "edit-intent.json"),
    intent_context_path: path.join(runDir, "intent-context.json"), evidence_dir: path.join(runDir, "evidence") };
  return { root, runDir, sessionDir, context };
}

test("AI intent session runs in the run directory with the package prompt and no private credentials", async t => {
  const { sessionDir, context, runDir } = await sessionFixture(t);
  const { seen, spawnTurn } = fakeTurn({ events: [{ type: "thread.started", thread_id: "thread-1" },
    { type: "item.completed", item: { type: "agent_message", text: "报告" } }] });
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn,
    environment: { PATH: "p", USERPROFILE: "u", FEISHU_APP_SECRET: "s", CODEX_FEISHU_BRIDGE_SECRET: "b", VM_TOKEN: "v",
      PythonPath: "E:\\elsewhere" } });
  const spawned = [];
  const result = await runner.run({ context, packageRoot: "E:\\pkg", pythonPath: "C:\\py.exe", sessionDir,
    onSpawn: evidence => { spawned.push(evidence); } });
  assert.deepEqual(result, { outcome: "completed", threadId: "thread-1", report: "报告", providerFailure: false });
  assert.equal(spawned.length, 1);
  assert.deepEqual(seen.args.slice(seen.args.indexOf("-C"), seen.args.indexOf("-C") + 4), ["-C", runDir, "-s", "workspace-write"]);
  assert.ok(seen.args.includes("gpt-test"));
  assert.ok(!seen.args.includes("danger-full-access"));
  assert.ok(seen.args.includes('approval_policy="never"'));
  assert.equal(seen.args[seen.args.indexOf("sandbox_workspace_write.network_access=false") - 1], "-c");
  // The package is importable from the run directory, so the session never changes directory.
  assert.deepEqual(Object.keys(seen.env).sort(), ["PATH", "PYTHONIOENCODING", "PYTHONPATH", "PYTHONUTF8", "USERPROFILE"]);
  assert.equal(seen.env.PYTHONPATH, "E:\\pkg");
  assert.match(seen.prompt, /edit-intent\.json/u);
  assert.match(seen.prompt, /不运行 render/u);
  assert.ok(!seen.prompt.includes("Set-Location E:\\pkg"));
  assert.match(seen.prompt, /PYTHONPATH/u);
  assert.match(seen.prompt, /不要 Set-Location/u);
  assert.match(seen.prompt, /不要打印整份/u);
  assert.match(seen.prompt, /sheet\.png/u);
  assert.ok(seen.prompt.includes("包仓库：E:\\pkg"));
  assert.equal(await readFile(path.join(sessionDir, "report.txt"), "utf8"), "报告");
  assert.equal(JSON.parse(await readFile(path.join(sessionDir, "outcome.json"), "utf8")).outcome, "completed");
  assert.deepEqual(Object.keys(vmPmoAiEnvironment({ JIRA_TOKEN: "x", HOME: "h" })), ["HOME", "PYTHONUTF8", "PYTHONIOENCODING"]);
});

test("a reconnect notice is progress, not a failed turn", async t => {
  // Codex emits `error` events while it retries a dropped stream and then finishes the turn. Counting
  // one of those as the turn failing blocked a real run on 2026-12-09 that exited 0 with its intent.
  const notice = { type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion: stream closed before response.completed)" };
  assert.equal(isVmPmoAiReconnectNotice(notice), true);
  assert.equal(isVmPmoAiReconnectNotice({ type: "error", message: "  Reconnecting... 2/5 (stream closed)  " }), true);
  // Anything that is not that notice keeps the session failed, including a plain error and a turn.failed.
  for (const event of [null, undefined, {}, { type: "error" }, { type: "error", message: "" },
    { type: "error", message: "stream error: connection reset" },
    { type: "error", message: "Reconnecting..." },
    { type: "error", message: "Reconnecting... 1/5" },
    { type: "item.completed", item: { type: "error", message: "Reconnecting... 1/5 (x)" } },
    { type: "turn.failed", error: { message: "Reconnecting... 1/5 (x)" } }])
    assert.equal(isVmPmoAiReconnectNotice(event), false, JSON.stringify(event));
  const outcome = async (events, exitCode) => {
    const { sessionDir } = await sessionFixture(t);
    const { spawnTurn } = fakeTurn({ events, exitCode });
    return (await runCodexSession({ executable: "codex.exe", args: [], prompt: "p", env: {}, sessionDir,
      timeoutMs: 5_000, spawnTurn })).outcome;
  };
  assert.equal(await outcome([notice, { type: "turn.completed" }], 0), "completed");
  // A session that really stopped still fails however many notices preceded the stop.
  assert.equal(await outcome([notice, { type: "turn.failed", error: { message: "boom" } }], 0), "failed");
  assert.equal(await outcome([notice], 1), "failed");
  assert.equal(await outcome([{ type: "error", message: "stream error: connection reset" }], 0), "failed");
});

test("AI intent session is stopped at its deadline and reported as a timeout", async t => {
  const { sessionDir, context } = await sessionFixture(t);
  const { seen, spawnTurn } = fakeTurn({ hang: true });
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn, timeoutMs: 20 });
  const result = await runner.run({ context, packageRoot: "E:\\pkg", pythonPath: "C:\\py.exe", sessionDir });
  assert.equal(result.outcome, "timeout");
  assert.ok(seen.child);
  assert.equal(JSON.parse(await readFile(path.join(sessionDir, "outcome.json"), "utf8")).timeout_ms, 20);
});

test("AI steps default to 25 minutes and take a configured deadline or refuse an invalid one", async t => {
  assert.equal(VM_PMO_AI_TIMEOUT_MS, 25 * 60 * 1000);
  assert.equal(AI_INTENT_TIMEOUT_MS, VM_PMO_AI_TIMEOUT_MS);
  assert.equal(QA_REVIEW_TIMEOUT_MS, VM_PMO_AI_TIMEOUT_MS);
  for (const unset of [undefined, null, ""]) assert.equal(resolveVmPmoAiTimeoutMs(unset), VM_PMO_AI_TIMEOUT_MS);
  assert.equal(resolveVmPmoAiTimeoutMs("1800000"), 1_800_000);
  assert.equal(resolveVmPmoAiTimeoutMs(" 2400000 "), 2_400_000);
  assert.equal(resolveVmPmoAiTimeoutMs(900_000), 900_000);
  assert.equal(resolveVmPmoAiTimeoutMs("2147483647"), 2_147_483_647);
  for (const bad of ["0", "-1", "1.5", "25m", "1e6", "2147483648", "0x10", "abc", 0, -5, 1.5, true, {}])
    assert.equal(resolveVmPmoAiTimeoutMs(bad), null, String(bad));
  // The service reads both deadlines from .env.local, next to CODEX_VM_PMO_AI_MODEL.
  const root = await mkdtemp(path.join(os.tmpdir(), "vm-v3-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const envFile = path.join(root, ".env.local");
  await writeFile(envFile, ["CODEX_VM_PMO_AI_TIMEOUT_MS=1800000", "CODEX_VM_PMO_QA_REVIEW_TIMEOUT_MS=1200000", ""].join("\n"));
  const config = resolveVmDownloadConfig({ dataDirectory: root, environment: {}, envFile });
  assert.deepEqual([config.vmPmoAiTimeoutMs, config.vmPmoQaReviewTimeoutMs], ["1800000", "1200000"]);
  assert.equal(resolveVmDownloadConfig({ dataDirectory: root, environment: {} }).vmPmoAiTimeoutMs, undefined);
  // The runners record the deadline they were given and keep the default otherwise.
  const { sessionDir, context } = await sessionFixture(t);
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test",
    spawnTurn: fakeTurn({ events: [] }).spawnTurn });
  await runner.run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir });
  assert.equal(JSON.parse(await readFile(path.join(sessionDir, "outcome.json"), "utf8")).timeout_ms, VM_PMO_AI_TIMEOUT_MS);
});

test("unattended sessions keep the Codex login but load none of the user's plugins or skills", async t => {
  const { sessionDir, context } = await sessionFixture(t);
  assert.deepEqual([...VM_PMO_AI_SESSION_ISOLATION], ["--disable", "plugins", "--disable", "apps",
    "--disable", "skill_search", "-c", "skills.include_instructions=false"]);
  const isolated = (args) => {
    const at = args.indexOf(VM_PMO_AI_SESSION_ISOLATION[0]);
    assert.equal(args[0], "exec");
    assert.ok(at > 0 && at < args.indexOf("-m"), "isolation options belong to exec, before the model");
    assert.deepEqual(args.slice(at, at + VM_PMO_AI_SESSION_ISOLATION.length), [...VM_PMO_AI_SESSION_ISOLATION]);
    // The provider, key and login live in CODEX_HOME's config.toml and auth.json: keep loading them.
    assert.ok(!args.includes("--ignore-user-config"));
    assert.ok(!args.includes("--profile") && !args.includes("-p"));
  };
  const environment = { PATH: "p", CODEX_HOME: "C:/Users/u/.codex", USERPROFILE: "u" };
  const fresh = fakeTurn({ events: [] });
  await createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: fresh.spawnTurn,
    environment }).run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir });
  isolated(fresh.seen.args);
  assert.equal(fresh.seen.env.CODEX_HOME, environment.CODEX_HOME);

  const resumed = fakeTurn({ events: [] });
  const second = path.join(path.dirname(sessionDir), "session-resumed");
  await mkdir(second);
  await createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: resumed.spawnTurn,
    environment }).run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir: second,
    resumeThreadId: "thread-old" });
  isolated(resumed.seen.args);
  assert.ok(resumed.seen.args.indexOf("skills.include_instructions=false") < resumed.seen.args.indexOf("resume"));

  const { createVmPmoQaReviewRunner } = await import("../server/vm-pmo-qa-review.mjs");
  const review = fakeTurn({ events: [] });
  const third = path.join(path.dirname(sessionDir), "session-review");
  await mkdir(third);
  Object.assign(context, { qa_path: path.join(context.run_dir, "qa.json"),
    qa_review_path: path.join(context.run_dir, "qa-review.json") });
  await createVmPmoQaReviewRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: review.spawnTurn,
    environment }).run({ context, packageRoot: "E:/pkg", sessionDir: third, qaSha256: "b".repeat(64),
    request: { schema: "auto-cut-slicing/qa-review-request", schema_version: 1, items: [] } });
  isolated(review.seen.args);
  assert.equal(review.seen.env.CODEX_HOME, environment.CODEX_HOME);
});

test("unattended sessions read and write the package's Chinese files as UTF-8", async t => {
  // Windows PowerShell 5.1's default encoding reread every document as mojibake and wrote a Chinese
  // output name as "??????L1_..."; both prompts say how to read and write, and Python runs in UTF-8.
  // That output name was lost before any file write: a here-string piped to `python -` reached Python
  // as ASCII, so the prompts also forbid piping non-ASCII scripts and name the alternatives.
  const env = vmPmoAiEnvironment({ PATH: "p", PYTHONUTF8: "0", pythonioencoding: "gbk" });
  assert.deepEqual(env, { PATH: "p", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" });
  const rules = VM_PMO_AI_ENCODING_RULES.join("\n");
  assert.match(rules, /encoding="utf-8"/u);
  assert.match(rules, /ensure_ascii=False/u);
  assert.match(rules, /-Encoding UTF8/u);
  assert.match(rules, /Set-Content/u);
  assert.match(rules, /here-string/u);
  assert.match(rules, /\| python -/u);
  assert.match(rules, /\$OutputEncoding/u);
  assert.match(rules, /\\uXXXX/u);
  assert.match(rules, /\.py 文件/u);
  const { sessionDir, context } = await sessionFixture(t);
  const intent = fakeTurn({ events: [] });
  await createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: intent.spawnTurn,
    environment: { PATH: "p" } }).run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir });
  for (const line of VM_PMO_AI_ENCODING_RULES) assert.ok(intent.seen.prompt.includes(line));
  assert.equal(intent.seen.env.PYTHONUTF8, "1");
  const { createVmPmoQaReviewRunner } = await import("../server/vm-pmo-qa-review.mjs");
  const review = fakeTurn({ events: [] });
  const second = path.join(path.dirname(sessionDir), "session-review-utf8");
  await mkdir(second);
  Object.assign(context, { qa_path: path.join(context.run_dir, "qa.json"),
    qa_review_path: path.join(context.run_dir, "qa-review.json") });
  await createVmPmoQaReviewRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: review.spawnTurn,
    environment: { PATH: "p" } }).run({ context, packageRoot: "E:/pkg", sessionDir: second, qaSha256: "b".repeat(64),
    request: { schema: "auto-cut-slicing/qa-review-request", schema_version: 1, items: [] } });
  for (const line of VM_PMO_AI_ENCODING_RULES) assert.ok(review.seen.prompt.includes(line));
  assert.equal(review.seen.env.PYTHONIOENCODING, "utf-8");
});

test("AI intent session failure and unconfigured model are explicit", async t => {
  const { sessionDir, context } = await sessionFixture(t);
  const { spawnTurn } = fakeTurn({ events: [{ type: "turn.failed" }] });
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn });
  assert.equal((await runner.run({ context, packageRoot: "E:\\pkg", pythonPath: "C:\\py.exe", sessionDir })).outcome, "failed");
  assert.throws(() => createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "bad model" }),
    { code: "VM_PMO_AI_NOT_CONFIGURED" });
});

test("a provider refusal before any work is told apart from a failed session", async t => {
  const refusal = [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" },
    { type: "error", message: "unexpected status 402 Payment Required: {\"code\":\"INSUFFICIENT_BALANCE\"}" },
    { type: "turn.failed", error: { message: "unexpected status 402 Payment Required" } }];
  assert.equal(isVmPmoAiProviderFailure(refusal), true);
  assert.equal(isVmPmoAiProviderFailure([{ type: "error", message: "Reconnecting... 2/5 (unexpected status 429)" },
    { type: "item.completed", item: { type: "error", message: "warn" } }, { type: "turn.failed", error: {} }]), true);
  // Work done before the refusal makes it a failed session; so does an unrelated failure.
  assert.equal(isVmPmoAiProviderFailure([{ type: "item.completed", item: { type: "command_execution" } },
    ...refusal]), false);
  assert.equal(isVmPmoAiProviderFailure([{ type: "turn.failed", error: { message: "model said no" } }]), false);
  assert.equal(isVmPmoAiProviderFailure([{ type: "error", message: "unexpected status 400 Bad Request" }]), false);

  const { sessionDir, context } = await sessionFixture(t);
  const { spawnTurn } = fakeTurn({ events: refusal, exitCode: 1 });
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn });
  const result = await runner.run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir });
  assert.deepEqual([result.outcome, result.providerFailure], ["failed", true]);
  assert.equal(JSON.parse(await readFile(path.join(sessionDir, "outcome.json"), "utf8")).provider_failure, true);
});

test("a provider refusal blocks as AI_PROVIDER_FAILED and keeps the old conversation", async t => {
  const { plan, sessions } = await analyzedRun(t);
  const calls = [];
  const aiIntent = { session: { agent: "codex", model: "gpt-test" }, async run({ resumeThreadId }) {
    calls.push(resumeThreadId);
    return { outcome: "failed", threadId: null, providerFailure: true };
  } };
  assert.deepEqual(await plan(aiIntent, { resumeThreadId: "thread-old" }),
    { status: "blocked", errorCode: AI_PROVIDER_FAILED });
  assert.deepEqual(calls, ["thread-old"]);
  assert.equal((await readdir(sessions)).length, 1);
});

test("AI intent session can put a sandbox-readable FFmpeg directory first on PATH", () => {
  const env = vmPmoAiEnvironment({ Path: "C:\Windows", FEISHU_APP_ID: "x" }, { toolDir: "E:\tools\ffmpeg" });
  assert.deepEqual(Object.keys(env), ["Path", "PYTHONUTF8", "PYTHONIOENCODING"]);
  assert.equal(env.Path.split(path.delimiter)[0], "E:\tools\ffmpeg");
  assert.throws(() => createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", toolDir: "tools" }),
    { code: "VM_PMO_AI_NOT_CONFIGURED" });
});

test("without CODEX_VM_PMO_AI_TOOL_DIR the sessions use the FFmpeg the package installer copied to ProgramData", () => {
  const installed = new Set(["C:\\ProgramData\\Auto-Cut\\ffmpeg\\ffprobe.exe"]);
  const exists = (file) => installed.has(file);
  assert.equal(defaultVmPmoAiToolDir({ ProgramData: "C:\\ProgramData" }, { platform: "win32", exists }),
    "C:\\ProgramData\\Auto-Cut\\ffmpeg");
  assert.equal(defaultVmPmoAiToolDir({ PROGRAMDATA: "C:\\ProgramData" }, { platform: "win32", exists }),
    "C:\\ProgramData\\Auto-Cut\\ffmpeg");
  assert.equal(defaultVmPmoAiToolDir({ ProgramData: "D:\\Other" }, { platform: "win32", exists }), null);
  assert.equal(defaultVmPmoAiToolDir({}, { platform: "win32", exists }), null);
  assert.equal(defaultVmPmoAiToolDir({ ProgramData: "C:\\ProgramData" }, { platform: "linux", exists }), null);
});

test("the FFmpeg check runs the PATH's ffprobe inside the Codex sandbox", async () => {
  const exists = (file) => file === "C:\\ProgramData\\Auto-Cut\\ffmpeg\\ffprobe.exe";
  const env = { Path: "C:\\ProgramData\\Auto-Cut\\ffmpeg;C:\\Windows" };
  const calls = [];
  const run = (reply) => (command, args, options, done) => { calls.push({ command, args, options }); reply(done); };
  assert.deepEqual(await checkVmPmoAiTools({ codexExecutable: "codex.exe", env, platform: "win32", exists,
    run: run((done) => done(null, "ffprobe version 8.1.2\n", "")) }),
  { ok: true, detail: "C:\\ProgramData\\Auto-Cut\\ffmpeg\\ffprobe.exe" });
  assert.equal(calls[0].command, "codex.exe");
  assert.deepEqual(calls[0].args.slice(0, 1), ["sandbox"]);
  assert.deepEqual(calls[0].args.slice(-3), ["--", "C:\\ProgramData\\Auto-Cut\\ffmpeg\\ffprobe.exe", "-version"]);
  assert.ok(calls[0].args.includes("sandbox_workspace_write.network_access=false"));
  assert.equal(calls[0].options.env, env);
  const denied = await checkVmPmoAiTools({ codexExecutable: "codex.exe", env, platform: "win32", exists,
    run: run((done) => done(Object.assign(new Error("exit 1"), { code: 1 }), "",
      "windows sandbox failed: CreateProcessAsUserW failed: 5")) });
  assert.equal(denied.ok, false);
  assert.match(denied.detail, /CreateProcessAsUserW failed: 5/u);
  assert.deepEqual(await checkVmPmoAiTools({ codexExecutable: "codex.exe", env: { Path: "C:\\Windows" }, platform: "win32",
    exists, run: () => assert.fail("nothing to run") }), { ok: false, detail: "ffprobe not found on the session PATH" });
  assert.equal((await checkVmPmoAiTools({ codexExecutable: "codex", env, platform: "linux" })).ok, true);
});

test("a sandbox that cannot run FFmpeg blocks as AI_TOOLS_UNAVAILABLE before a session slot is used", async t => {
  const { session, plan, sessions } = await analyzedRun(t);
  const blocked = { ...session(() => assert.fail("AI must not start")), async preflight() { return { ok: false, detail: "denied" }; } };
  assert.deepEqual(await plan(blocked), { status: "blocked", errorCode: AI_TOOLS_UNAVAILABLE });
  const used = await readdir(sessions).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));
  assert.deepEqual(used, []);
  let ran = false;
  const ready = { ...session(async () => { ran = true; }), async preflight() { return { ok: true }; } };
  await plan(ready).catch(() => {});      // the scripted session writes no intent; only the start matters here
  assert.equal(ran, true);
});

test("the intent runner checks the same PATH its sessions get", () => {
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", toolDir: "C:\\tools" });
  assert.equal(typeof runner.preflight, "function");
});

// Drives the driver's AI step with a ready analyze receipt and a scripted session; no package needed.
async function analyzedRun(t) {
  const args = await fixture(t);
  const prepared = await prepareVmPmoRunInput(args);
  const { context, input } = await validateVmPmoInput({ contextPath: prepared.contextPath });
  const put = async (file, text) => { await writeFile(file, text); return sha(text); };
  const alignmentSha256 = await put(path.join(context.run_dir, "alignment.words.json"), "{\"words\":[]}\n");
  const intentContextSha256 = await put(context.intent_context_path, "{\"schema\":\"intent-context\"}\n");
  await mkdir(context.evidence_dir);
  const manifestSha256 = await put(path.join(context.evidence_dir, "manifest.json"), "{\"entries\":[]}\n");
  await writeFile(context.analyze_result_path, JSON.stringify({ protocol: input.protocol, schema_version: 3,
    status: "ready", package: input.package, binding: input.binding, record: input.record,
    review_round: input.review_round, delivery_target: input.delivery_target, input_sha256: context.input_sha256,
    source_sha256: input.source.sha256, planning_mode: "ai_intent", alignment_sha256: alignmentSha256,
    intent_context_sha256: intentContextSha256, evidence_manifest_sha256: manifestSha256,
    evidence_ids: ["transcript-full"], error: null }));
  const session = (write) => ({ session: { agent: "codex", model: "gpt-test" }, async run() { await write(); return { outcome: "completed", threadId: "t" }; } });
  const plan = (aiIntent, aiHistory = null) => runVmPmoDriver({ mode: "plan", contextPath: prepared.contextPath,
    packageRoot: args.packageSnapshot.workspacePath, pythonPath: args.pythonPath, aiIntent, aiHistory });
  const sessions = path.join(path.dirname(context.run_dir), "ai-sessions");
  return { context, session, plan, sessions };
}

test("an AI session that only adds evidence passes the boundary", async t => {
  const { context, session, plan } = await analyzedRun(t);
  const result = await plan(session(() => writeFile(path.join(context.evidence_dir, "extra.json"), "{}\n")));
  assert.deepEqual(result, { status: "blocked", errorCode: "AI_INTENT_MISSING" });
});

test("an AI session that edits a protected file or writes a plan output is blocked and recorded", async t => {
  for (const [name, write, expected] of [
    ["tamper", (context) => writeFile(context.intent_context_path, "{\"tampered\":true}\n"),
      { changed_protected_files: ["intent-context.json"], unexpected_outputs: [] }],
    ["early-plan", (context) => writeFile(context.plan_result_path, "{}\n"),
      { changed_protected_files: [], unexpected_outputs: ["plan-result.json"] }],
  ]) {
    const { context, session, plan, sessions } = await analyzedRun(t);
    const result = await plan(session(async () => {
      await writeFile(context.intent_path, "{}\n");
      await write(context);
    }));
    assert.deepEqual(result, { status: "blocked", errorCode: AI_INTENT_SCOPE_VIOLATION }, name);
    const [directory] = await readdir(sessions);
    const record = JSON.parse(await readFile(path.join(sessions, directory, "scope-violation.json"), "utf8"));
    assert.deepEqual({ changed_protected_files: record.changed_protected_files,
      unexpected_outputs: record.unexpected_outputs }, expected, name);
  }
});

test("a broken attempt is refused before it uses an AI session slot", async t => {
  const { context, session, plan, sessions } = await analyzedRun(t);
  await writeFile(context.plan_path, "{}\n");
  await assert.rejects(plan(session(() => assert.fail("AI must not start"))), { code: "VM_PMO_RUN_INPUT_INVALID" });
  const used = await readdir(sessions).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));
  assert.deepEqual(used, []);
});

test("a review round resumes the previous AI conversation with the new run directory and images", async t => {
  const { sessionDir, context } = await sessionFixture(t);
  const { seen, spawnTurn } = fakeTurn({ events: [{ type: "thread.started", thread_id: "thread-old" }] });
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn });
  const result = await runner.run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir,
    resumeThreadId: "thread-old", history: { parentRunDir: "E:/runs/parent/attempt-1", imagePaths: ["E:/shots/1.png"] } });
  assert.equal(result.outcome, "completed");
  const tail = seen.args.slice(seen.args.indexOf("resume"));
  assert.deepEqual(tail, ["resume", "-i", "E:/shots/1.png", "thread-old", "-"]);
  assert.equal(seen.args[seen.args.indexOf("-C") + 1], context.run_dir);
  assert.match(seen.prompt, /新一轮审核修改/u);
  assert.ok(seen.prompt.includes("E:/runs/parent/attempt-1"));
  assert.match(seen.prompt, /审核截图/u);
  assert.match(seen.prompt, /要把工作做到底/u);
  const outcome = JSON.parse(await readFile(path.join(sessionDir, "outcome.json"), "utf8"));
  assert.deepEqual([outcome.resumed_from, outcome.images], ["thread-old", 1]);
  await assert.rejects(runner.run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir,
    resumeThreadId: "bad id;" }), { code: "VM_PMO_RUN_INPUT_INVALID" });
});

test("a repair round points the session at the repair packet and seam evidence and refuses a malformed repair", async t => {
  const { sessionDir, context, root } = await sessionFixture(t);
  const packetPath = path.join(root, "repair", "repair-packet.json");
  const manifest = path.join(root, "repair", "seams", "manifest.json");
  const previousIntentPath = path.join(root, "repairs", "attempt-1-round-1", "edit-intent.json");
  const repair = { round: 2, stage: "qa", errorCode: "VM_PMO_QA_FAILED", packetPath, cutEvidenceManifest: manifest,
    previousIntentPath };
  const first = fakeTurn({ events: [{ type: "thread.started", thread_id: "thread-old" }] });
  const runner = createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: first.spawnTurn });
  const result = await runner.run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir,
    resumeThreadId: "thread-old", history: { repair } });
  assert.equal(result.outcome, "completed");
  assert.match(first.seen.prompt, /修正轮/u);
  assert.doesNotMatch(first.seen.prompt, /新一轮审核修改/u);
  assert.ok(first.seen.prompt.includes(packetPath));
  assert.ok(first.seen.prompt.includes(manifest));
  assert.ok(first.seen.prompt.includes("VM_PMO_QA_FAILED"));
  assert.match(first.seen.prompt, /逐个接缝核对/u);
  assert.match(first.seen.prompt, /误报/u);
  assert.match(first.seen.prompt, /Taskboard 会重新渲染/u);
  assert.ok(first.seen.prompt.includes(previousIntentPath));
  assert.match(first.seen.prompt, /不要从头重写/u);
  assert.deepEqual(first.seen.args.slice(first.seen.args.indexOf("resume")), ["resume", "thread-old", "-"]);

  // Without per-seam evidence the packet is still named, but no seam checklist is promised.
  const secondDir = path.join(root, "session-2");
  await mkdir(secondDir);
  const second = fakeTurn({ events: [{ type: "thread.started", thread_id: "thread-old" }] });
  await createVmPmoAiIntentRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: second.spawnTurn })
    .run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir: secondDir, resumeThreadId: "thread-old",
      history: { repair: { ...repair, cutEvidenceManifest: null } } });
  assert.ok(second.seen.prompt.includes(packetPath));
  assert.doesNotMatch(second.seen.prompt, /逐个接缝核对/u);

  for (const bad of [{ ...repair, round: 1 }, { ...repair, packetPath: "repair-packet.json" },
    { ...repair, cutEvidenceManifest: "seams/manifest.json" }, { ...repair, errorCode: undefined },
    { ...repair, previousIntentPath: "edit-intent.json" }]) {
    await assert.rejects(runner.run({ context, packageRoot: "E:/pkg", pythonPath: "C:/py.exe", sessionDir,
      resumeThreadId: "thread-old", history: { repair: bad } }), { code: "VM_PMO_RUN_INPUT_INVALID" });
  }
});

test("a review round falls back to a fresh session when the old conversation cannot be reopened", async t => {
  const { context, plan, sessions } = await analyzedRun(t);
  const calls = [];
  const aiIntent = { session: { agent: "codex", model: "gpt-test" }, async run({ resumeThreadId, history }) {
    calls.push({ resumeThreadId, parentRunDir: history?.parentRunDir });
    return resumeThreadId ? { outcome: "failed", threadId: null } : { outcome: "completed", threadId: "fresh" };
  } };
  const result = await plan(aiIntent, { resumeThreadId: "thread-old", parentRunDir: "E:/runs/p/attempt-1" });
  assert.deepEqual(result, { status: "blocked", errorCode: "AI_INTENT_MISSING" });
  assert.deepEqual(calls, [{ resumeThreadId: "thread-old", parentRunDir: "E:/runs/p/attempt-1" },
    { resumeThreadId: null, parentRunDir: "E:/runs/p/attempt-1" }]);
  const names = (await readdir(sessions)).sort();
  assert.equal(names.length, 2);
  assert.ok(JSON.parse(await readFile(path.join(sessions, names[0], "resume-failed.json"), "utf8")).resume_thread_id);
  void context;
});

test("review input carries earlier rounds as read-only prior_rounds", async t => {
  const args = await fixture(t);
  await assert.rejects(prepareVmPmoRunInput({ ...args, priorRounds: [{ round_id: "x", instructions: "no" }] }),
    { code: "VM_PMO_INPUT_UNTRUSTED" });
  const initial = await prepareVmPmoRunInput({ ...args, priorRounds: [{ round_id: "initial",
    instructions: [{ instruction_id: "instruction-1", raw_text: "旧意见" }] }] });
  const input = JSON.parse(await readFile(path.join(path.dirname(initial.contextPath), "input.json"), "utf8"));
  // Only review rounds have earlier rounds to show.
  assert.equal(input.prior_rounds, undefined);
});

const CUT = [{ source_start_us: 0, duration_us: 3_300_000, target_start_us: 0 },
  { source_start_us: 4_000_000, duration_us: 1_600_000, target_start_us: 3_300_000 }];

async function rebasedArgs(t) {
  const args = await fixture(t);
  args.origin.stageId = "review";
  args.origin.stageSnapshot = { ...args.origin.stageSnapshot, reviewRound: 1,
    vmContext: { ...args.origin.stageSnapshot.vmContext, instruction: "结尾那句话没说完，补完整" },
    reviewParent: { runId: "parent-run", artifactId: "parent-artifact", deliveryId: "delivery-1",
      localPath: "E:/parent.mp4", sha256: "e".repeat(64), bytes: 10, durationMs: 4_900, reviewRound: 0 },
    reviewSource: { basis: "vm_original", rootRunId: "parent-run", acquisition: structuredClone(args.acquisition) } };
  args.profile.stages.review = { instructionFieldId: "fld-review" };
  args.rebase = { rounds: [{ instructionId: "round-0", sourceFieldId: "fld-instruction", rawText: "0:00-0:05.60" }],
    timeMaps: [{ time_map_id: "cut-0", plan_sha256: "f".repeat(64), segments: CUT }] };
  return args;
}

test("a review on the original source re-applies every round and maps the reviewed cut", async t => {
  const args = await rebasedArgs(t);
  const prepared = await prepareVmPmoRunInput(args);
  const { input } = await validateVmPmoInput({ contextPath: prepared.contextPath });
  assert.equal(input.source.timeline_basis, "vm_original");
  assert.equal(input.source.sha256, args.acquisition.sha256);
  assert.equal(input.review_round.source_basis, "vm_original");
  assert.equal(input.review_round.parent.sha256, "e".repeat(64));
  assert.deepEqual(input.instructions.map((item) => [item.instruction_id, item.timeline_basis, item.applicability, item.time_map_id]),
    [["round-0", "vm_original", "carried_over", undefined],
      ["round-1", "previous_review_video", "current_round", "cut-0"]]);
  assert.deepEqual(input.time_maps[0].segments, CUT);
  assert.equal(input.prior_rounds, undefined);
});

test("a review on the original source refuses another source, rule planning or a broken chain", async t => {
  for (const [name, change] of [
    ["other file", (args) => { args.origin.stageSnapshot.reviewSource.acquisition.sha256 = "0".repeat(64); }],
    ["missing round", (args) => { args.rebase.rounds = []; }],
    ["wrong map", (args) => { args.rebase.timeMaps[0].time_map_id = "cut-x"; args.rebase.rounds.push({
      instructionId: "round-1", sourceFieldId: "fld-review", rawText: "x", timeMapId: "cut-0" }); }],
    ["rule planning", (args) => { args.manualRevision = { sourceSha256: args.acquisition.sha256, note: "x",
      clips: [{ startMs: 0, endMs: 1000 }] }; }],
  ]) {
    const args = await rebasedArgs(t);
    args.runId = `run-${name.replace(/ /gu, "-")}`;
    change(args);
    await assert.rejects(prepareVmPmoRunInput(args), { code: "VM_PMO_REVIEW_SOURCE_INVALID" }, name);
  }
});

test("QA reports from the package's mechanical picture checks are accepted", async () => {
  const { validVmPmoQaChecks } = await import("../server/vm-pmo-result-validator.mjs");
  const row = (check_id, kind, extra = {}) => ({ check_id, intent_id: null, kind, status: "passed",
    method: "automatic", evidence_ids: [], target_start_us: 0, target_end_us: null, detail: "ok", ...extra });
  // The package groups frame checks under one id; the kind tells them apart.
  const checks = ["frame_count", "frame_timing", "black_frames", "blurred_frames", "luma_flashes", "still_frames"]
    .map(kind => row("frames", kind));
  checks.push(row("speech", "speech_present"),
    row("frames-0", "opening_frame", { status: "needs_human", frames: ["t0us_after.png"] }));
  assert.equal(validVmPmoQaChecks(checks), true);
  assert.equal(validVmPmoQaChecks([...checks, row("frames", "still_frames")]), false);
  assert.equal(validVmPmoQaChecks([row("frames", "unknown_kind")]), false);
  assert.equal(validVmPmoQaChecks([row("frames-0", "opening_frame", { frames: [] })]), false);
  assert.equal(validVmPmoQaChecks([row("frames-0", "opening_frame", { other: 1 })]), false);
});

test("the AI picture review session attaches the frames, binds the QA hash and keeps the boundary", async t => {
  const { createVmPmoQaReviewRunner, qaReviewRequestPath } = await import("../server/vm-pmo-qa-review.mjs");
  const { sessionDir, context, runDir } = await sessionFixture(t);
  Object.assign(context, { qa_path: path.join(runDir, "qa.json"), qa_review_path: path.join(runDir, "qa-review.json") });
  assert.equal(qaReviewRequestPath(context), path.join(runDir, "qa-review-request.json"));
  const frame = (file) => ({ file, path: path.join(runDir, "qa-frames", file), sha256: "a".repeat(64) });
  const request = { schema: "auto-cut-slicing/qa-review-request", schema_version: 1,
    frames_dir: path.join(runDir, "qa-frames"), items: [
      { check_id: "frames-0", kind: "opening_frame", detail: "opening", frames: [frame("t0us_after.png")],
        questions: [{ question_id: "opening_clean", text: "clean?" }] },
      { check_id: "seam-1", kind: "seam_frames", detail: "seam", frames: [frame("seam1_after.png"), frame("bad.txt")],
        questions: [{ question_id: "seam_clean", text: "clean?" }] }] };
  const { seen, spawnTurn } = fakeTurn({ events: [{ type: "thread.started", thread_id: "thread-r" },
    { type: "item.completed", item: { type: "agent_message", text: "画面干净" } }] });
  const runner = createVmPmoQaReviewRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn,
    environment: { PATH: "p", FEISHU_APP_SECRET: "s", CODEX_FEISHU_BRIDGE_SECRET: "b" } });
  await assert.rejects(runner.run({ context, packageRoot: "E:\\pkg", sessionDir, request, qaSha256: "nope" }),
    { code: "VM_PMO_RUN_INPUT_INVALID" });
  const result = await runner.run({ context, packageRoot: "E:\\pkg", sessionDir, request, qaSha256: "b".repeat(64) });
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.attachments, ["t0us_after.png", "seam1_after.png"]);
  assert.deepEqual(seen.args.filter((_, index) => seen.args[index - 1] === "-i"),
    [frame("t0us_after.png").path, frame("seam1_after.png").path]);
  assert.ok(seen.args.includes("sandbox_workspace_write.network_access=false"));
  assert.deepEqual(Object.keys(seen.env), ["PATH", "PYTHONUTF8", "PYTHONIOENCODING"]);
  assert.ok(seen.prompt.includes("qa_sha256 写 " + "b".repeat(64)));
  assert.ok(seen.prompt.includes("\"model\": \"gpt-test\""));
  assert.match(seen.prompt, /不要猜成 clean/u);
  assert.match(seen.prompt, /不修改质检报告/u);
  const outcome = JSON.parse(await readFile(path.join(sessionDir, "outcome.json"), "utf8"));
  assert.deepEqual([outcome.step, outcome.thread_id, outcome.images], ["qa_review", "thread-r", 2]);

  const hang = fakeTurn({ hang: true });
  const slow = createVmPmoQaReviewRunner({ codexExecutable: "codex.exe", model: "gpt-test", spawnTurn: hang.spawnTurn, timeoutMs: 20 });
  const second = path.join(path.dirname(sessionDir), "session-2");
  await mkdir(second);
  assert.equal((await slow.run({ context, packageRoot: "E:\\pkg", sessionDir: second, request,
    qaSha256: "b".repeat(64) })).outcome, "timeout");
});

// A checked QA, the review the AI wrote and the package's merge, without media: validateVmPmoQa
// only reads receipts and reports, so the step-6 binding rules can be exercised directly.
async function reviewedQaRun(t) {
  const { validateVmPmoQa, vmPmoQaReviewable } = await import("../server/vm-pmo-result-validator.mjs");
  const args = await fixture(t);
  const prepared = await prepareVmPmoRunInput(args);
  const bound = await validateVmPmoInput({ contextPath: prepared.contextPath });
  const { context, input } = bound;
  const planSha256 = "c".repeat(64), artifact = { sha256: "e".repeat(64) };
  const plan = { intent_sha256: "f".repeat(64), output_id: "output-1" };
  const base = { protocol: input.protocol, schema_version: 3, package: input.package, binding: input.binding,
    record: input.record, review_round: input.review_round, delivery_target: input.delivery_target,
    input_sha256: context.input_sha256, source_sha256: input.source.sha256 };
  const row = (check_id, kind, status, extra = {}) => ({ check_id, intent_id: null, kind, status,
    method: "automatic", evidence_ids: [], target_start_us: 0, target_end_us: null, detail: "d", ...extra });
  const report = { schema: "auto-cut-slicing/qa-report", schema_version: 1,
    bindings: { intent_sha256: plan.intent_sha256, plan_sha256: planSha256, output_id: plan.output_id,
      output_sha256: artifact.sha256, source_sha256s: [input.source.sha256], output_alignment_sha256: null },
    overall: "ready_for_review", limitations: ["l"],
    checks: [row("coverage", "coverage_complete", "passed"),
      row("frames-0", "opening_frame", "needs_human", { frames: ["t0.png"] }),
      row("seam-1", "seam_frames", "needs_human", { frames: ["s1.png"] }),
      row("listen", "listening", "needs_human")] };
  const counts = (value) => value.checks.reduce((all, item) => ({ ...all, [item.status]: (all[item.status] ?? 0) + 1 }), {});
  const text = (value) => JSON.stringify(value, null, 2) + "\n";
  const originalText = text(report);
  await writeFile(context.qa_path, originalText);
  await writeFile(path.join(context.run_dir, "qa-result.json"), JSON.stringify({ ...base, status: "checked",
    plan_sha256: planSha256, qa_sha256: sha(originalText), overall: report.overall, counts: counts(report),
    reverse_asr: false, error: null }));
  const check = (review = "require") => validateVmPmoQa({ contextPath: prepared.contextPath, expectedBound: bound,
    plan, planSha256, artifact, review });
  /** What `vm_pmo qa-review` leaves behind for the given verdicts (clean -> ai_reviewed, defect -> failed). */
  async function merge(verdicts) {
    const reviewer = { agent: "codex", model: "gpt-test" };
    const answers = { schema: "auto-cut-slicing/qa-review", schema_version: 1, qa_sha256: sha(originalText), reviewer,
      frames_sha256: { "t0.png": "1".repeat(64), "s1.png": "2".repeat(64) },
      items: [["frames-0", "opening_clean", "t0.png"], ["seam-1", "seam_clean", "s1.png"]].map(([id, question, file]) => ({
        check_id: id, question_id: question, verdict: verdicts[id], observation: id + " 看过", frames: [file] })) };
    const answersText = text(answers);
    await writeFile(context.qa_review_path, answersText);
    const merged = structuredClone(report);
    for (const item of merged.checks) {
      const verdict = verdicts[item.check_id];
      if (!verdict) continue;
      item.status = verdict === "clean" ? "ai_reviewed" : verdict === "defect" ? "failed" : "needs_human";
      item.method = "ai_visual";
      item.detail = "AI visual review: " + item.detail;
      item.frames_sha256 = { [item.frames[0]]: answers.frames_sha256[item.frames[0]] };
    }
    merged.overall = merged.checks.some((item) => item.status === "failed") ? "failed" : "ready_for_review";
    merged.review = { ...reviewer, path: context.qa_review_path };
    const mergedText = text(merged);
    await writeFile(path.join(context.run_dir, "qa.before-review.json"), originalText);
    await writeFile(context.qa_path, mergedText);
    await writeFile(path.join(context.run_dir, "qa-review-result.json"), JSON.stringify({ ...base, status: "reviewed",
      plan_sha256: planSha256, qa_sha256_before: sha(originalText), qa_sha256: sha(mergedText),
      review_sha256: sha(answersText), overall: merged.overall, counts: counts(merged), error: null }));
  }
  return { context, base, planSha256, originalText, check, merge, report, vmPmoQaReviewable };
}

test("a picture item QA left with frames is reviewed before delivery", async t => {
  const { check, report, vmPmoQaReviewable } = await reviewedQaRun(t);
  assert.deepEqual(vmPmoQaReviewable(report).map(row => row.check_id), ["frames-0", "seam-1"]);
  assert.equal((await check("pending")).status, "checked");
  await assert.rejects(check(), { code: "QA_REVIEW_REQUIRED" });
});

test("the package's review receipt binds the merged report, the review file and the report QA wrote", async t => {
  for (const [name, verdicts, overall, counts] of [
    ["clean", { "frames-0": "clean", "seam-1": "clean" }, "ready_for_review", { passed: 1, ai_reviewed: 2, needs_human: 1 }],
    ["defect", { "frames-0": "clean", "seam-1": "defect" }, "failed", { passed: 1, ai_reviewed: 1, failed: 1, needs_human: 1 }],
    ["unclear", { "frames-0": "unclear", "seam-1": "clean" }, "ready_for_review", { passed: 1, ai_reviewed: 1, needs_human: 2 }],
  ]) {
    const { check, merge } = await reviewedQaRun(t);
    await merge(verdicts);
    const checked = await check();
    assert.deepEqual([checked.status, checked.overall, checked.counts], ["checked", overall, counts], name);
    assert.deepEqual(checked.review.items.map(item => item.verdict), [verdicts["frames-0"], verdicts["seam-1"]], name);
    assert.equal(checked.review.overallBefore, "ready_for_review", name);
  }
});

test("a review receipt that does not match what is on disk is refused", async t => {
  const tamper = [
    ["merged report edited", async (x) => {
      const merged = JSON.parse(await readFile(x.context.qa_path, "utf8"));
      merged.checks[0].detail = "edited";
      await writeFile(x.context.qa_path, JSON.stringify(merged, null, 2) + "\n");
    }, "QA_REVIEW_RESULT_INVALID"],
    ["review file edited", (x) => writeFile(x.context.qa_review_path, "{\"schema\":\"x\"}\n"), "QA_REVIEW_RESULT_INVALID"],
    ["review file missing", (x) => rm(x.context.qa_review_path), "QA_REVIEW_RESULT_INVALID"],
    ["pre-review copy changed", (x) => writeFile(path.join(x.context.run_dir, "qa.before-review.json"), "{}\n"),
      "QA_REPORT_INVALID"],
    ["automatic row rewritten", async (x) => {
      // A merge that also changes a row the AI may not answer, with every hash recomputed to match.
      const merged = JSON.parse(await readFile(x.context.qa_path, "utf8"));
      merged.checks[3].status = "not_run";
      const mergedText = JSON.stringify(merged, null, 2) + "\n";
      await writeFile(x.context.qa_path, mergedText);
      const file = path.join(x.context.run_dir, "qa-review-result.json");
      const receipt = JSON.parse(await readFile(file, "utf8"));
      const counts = merged.checks.reduce((all, item) => ({ ...all, [item.status]: (all[item.status] ?? 0) + 1 }), {});
      await writeFile(file, JSON.stringify({ ...receipt, qa_sha256: sha(mergedText), counts }));
    }, "QA_REVIEW_RESULT_INVALID"],
  ];
  for (const [name, change, code] of tamper) {
    const x = await reviewedQaRun(t);
    await x.merge({ "frames-0": "clean", "seam-1": "clean" });
    await change(x);
    await assert.rejects(x.check(), { code }, name);
  }
});

test("a review the package refused leaves qa.json unchanged and blocks; only missing or invalid files may rerun", async t => {
  for (const [packageCode, errorCode] of [["REVIEW_INVALID", "QA_REVIEW_INVALID"], ["REVIEW_MISSING", "QA_REVIEW_INVALID"],
    ["PLAN_CHANGED", "QA_REVIEW_BLOCKED"]]) {
    const { context, base, planSha256, originalText, check } = await reviewedQaRun(t);
    await writeFile(path.join(context.run_dir, "qa-review-result.json"), JSON.stringify({ ...base, status: "blocked",
      plan_sha256: planSha256, qa_sha256_before: sha(originalText), qa_sha256: null, review_sha256: null,
      overall: null, counts: null, error: { code: packageCode, message: "refused" } }));
    const checked = await check();
    assert.deepEqual([checked.status, checked.errorCode, checked.packageCode], ["blocked", errorCode, packageCode]);
    // A refused merge that still left its copy behind is not the package's documented outcome.
    await writeFile(path.join(context.run_dir, "qa.before-review.json"), originalText);
    await assert.rejects(check(), { code: "QA_REVIEW_RESULT_INVALID" });
  }
});

test("the approval summary shows each AI verdict once the package merged the review", async t => {
  const { readVmPmoRunReview } = await import("../server/vm-pmo-run-review.mjs");
  const { context, merge } = await reviewedQaRun(t);
  await merge({ "frames-0": "clean", "seam-1": "unclear" });
  const summary = await readVmPmoRunReview(context);
  assert.deepEqual(summary.qa.visualReview.items.map(item => [item.checkId, item.verdict, item.observation]),
    [["frames-0", "clean", "frames-0 看过"], ["seam-1", "unclear", "seam-1 看过"]]);
  assert.deepEqual(summary.qa.aiReviewed.map(item => item.checkId), ["frames-0"]);
  assert.deepEqual(summary.qa.needsHuman.map(item => item.checkId), ["seam-1", "listen"]);
  assert.equal(summary.qaReviewError, null);
});
