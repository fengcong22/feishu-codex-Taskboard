import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { packageModelEnvironment, packageRelayEnvironment, runLocalAutoCut, runtimeEntryForTemplate } from "../server/autocut-local-runner.mjs";

// Bound Windows directory-lock cleanup without retrying runtime operations.
const FIXTURE_CLEANUP_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

async function waitForJson(filename, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(filename, "utf8"));
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for '${filename}'`);
}

async function fixture(scriptBody) {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-autocut-runner-"));
  const localAppData = path.join(root, "localappdata");
  const workspacePath = path.join(root, "Auto-Cut Lite workspace");
  const runtimeRoot = path.join(root, "installed runtime");
  const script = path.join(runtimeRoot, "scripts", "jy_wrapper.py");
  await Promise.all([
    mkdir(path.dirname(script), { recursive: true }),
    mkdir(workspacePath, { recursive: true }),
    mkdir(path.join(localAppData, "Auto-Cut", "auto-cut-lite"), { recursive: true }),
  ]);
  await writeFile(script, scriptBody, "utf8");
  const larkDirectory = path.join(root, "user npm");
  const larkScript = path.join(larkDirectory, "node_modules", "@larksuite", "cli", "scripts", "run.js");
  await mkdir(path.dirname(larkScript), { recursive: true });
  await writeFile(path.join(larkDirectory, "lark-cli.cmd"), "fixture shim");
  await writeFile(larkScript, 'console.log(JSON.stringify({available:true,identity:"user",defaultAs:"user"}));');
  await writeFile(
    path.join(localAppData, "Auto-Cut", "auto-cut-lite", "deployment-report.json"),
    JSON.stringify({
      deployment_status: "installed",
      workspace_root: workspacePath,
      runtime_root: runtimeRoot,
      components: {
        python: { runtime_path: process.execPath },
        lark_cli: { path: path.join(larkDirectory, "lark-cli.cmd") },
      },
    }),
    "utf8",
  );
  const jobRoot = path.join(root, "job");
  const outputRoot = path.join(root, "output");
  await mkdir(path.join(jobRoot, "drafts"), { recursive: true });
  await mkdir(outputRoot);
  const run = {
    taskId: "task-fixed",
    runId: "run-fixed",
    subjectKey: "base:table",
    configVersion: 7,
    stageId: "initial",
    eventId: "event-fixed",
    manifestPath: path.join(jobRoot, "source manifest.json"),
    manifestSha256: "a".repeat(64),
    executionInputPath: path.join(jobRoot, "execution input.json"),
    draftsRoot: path.join(jobRoot, "drafts"),
    resultPath: path.join(jobRoot, "result.json"),
    packageZipPath: path.join(outputRoot, "course & exact.zip"),
  };
  return {
    root,
    localAppData,
    runtimeRoot,
    workspacePath,
    larkScript,
    run,
    packageConfig: { workspacePath },
  };
}

test("launches the installed Auto-Cut runtime with only the bound run paths and exact composite event ID", async () => {
  const capturePath = path.join(os.tmpdir(), `taskboard-runner-capture-${process.pid}-${Date.now()}.json`);
  const current = await fixture(`
const { writeFileSync } = require("node:fs");
const keys = Object.keys(process.env).filter((key) => (
  key.startsWith("CODEX_AUTOCUT_")
  || key === "FEISHU_APP_ID"
  || key === "FEISHU_APP_SECRET"
));
writeFileSync(process.env.RUNNER_CAPTURE_PATH, JSON.stringify({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  env: Object.fromEntries(keys.map((key) => [key, process.env[key]])),
}));
process.stdout.write("fixture complete");
`);
  current.run.stageId = "first_review";
  try {
    current.run.eventId = "event-fixed:tbl_math:rec_1:abc123:0:fld_review";
    const result = await runLocalAutoCut({
      run: current.run,
      packageConfig: current.packageConfig,
      environment: {
        ...process.env,
        LOCALAPPDATA: current.localAppData,
        RUNNER_CAPTURE_PATH: capturePath,
        CODEX_AUTOCUT_UNTRUSTED: "must-not-reach-the-runtime",
        CODEX_AUTOCUT_EVENT_ID: "untrusted-inherited-event",
        FEISHU_APP_ID: "must-not-reach-the-runtime",
        FEISHU_APP_SECRET: "must-not-reach-the-runtime",
      },
    });
    const capture = await waitForJson(capturePath);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(capture.args, [
      "review-document-run",
      "--source-manifest", current.run.manifestPath,
      "--execution-input", current.run.executionInputPath,
      "--job-root", path.dirname(current.run.manifestPath),
      "--drafts-root", current.run.draftsRoot,
      "--package-zip", current.run.packageZipPath,
      "--result-path", current.run.resultPath,
      "--json",
    ]);
    assert.equal(await realpath(capture.cwd), await realpath(current.runtimeRoot));
    assert.deepEqual(capture.env, {
      CODEX_AUTOCUT_CONFIG_VERSION: "7",
      CODEX_AUTOCUT_DRAFTS_ROOT: current.run.draftsRoot,
      CODEX_AUTOCUT_EVENT_ID: current.run.eventId,
      CODEX_AUTOCUT_EXECUTION_INPUT_PATH: current.run.executionInputPath,
      CODEX_AUTOCUT_JOB_ROOT: path.dirname(current.run.manifestPath),
      CODEX_AUTOCUT_PACKAGE_ZIP_PATH: current.run.packageZipPath,
      CODEX_AUTOCUT_RESULT_PATH: current.run.resultPath,
      CODEX_AUTOCUT_RUN_ID: current.run.runId,
      CODEX_AUTOCUT_SOURCE_MANIFEST_PATH: current.run.manifestPath,
      CODEX_AUTOCUT_SOURCE_MANIFEST_SHA256: current.run.manifestSha256,
      CODEX_AUTOCUT_STAGE_ID: current.run.stageId,
      CODEX_AUTOCUT_SUBJECT_KEY: current.run.subjectKey,
      CODEX_AUTOCUT_TASK_ID: current.run.taskId,
    });
  } finally {
    await rm(capturePath, { force: true });
    await rm(current.root, FIXTURE_CLEANUP_OPTIONS);
  }
});

for (const scenario of ["missing-cli", "denied-auth", "invalid-readiness", "whoami-timeout"]) {
  test(`fails promptly before running Auto-Cut: ${scenario}`, async () => {
    const current = await fixture('require("node:fs").writeFileSync(process.env.UNEXPECTED_RUN, "started");');
    const capture = path.join(current.root, "unexpected-run");
    const environment = { ...process.env, LOCALAPPDATA: current.localAppData, UNEXPECTED_RUN: capture };
    let code;
    if (scenario === "missing-cli") {
      await rm(current.larkScript);
      code = "AUTOCUT_LARK_CLI_UNAVAILABLE";
    } else if (scenario === "denied-auth") {
      await writeFile(current.larkScript, 'console.error("Access denied credential=must-stay-private"); process.exit(1);');
      code = "AUTOCUT_LARK_IDENTITY_UNAVAILABLE";
    } else if (scenario === "invalid-readiness") {
      const parent = path.join(current.root, "not-a-directory");
      await writeFile(parent, "file");
      environment.AUTOCUT_LITE_READINESS_PATH = path.join(parent, "runtime-readiness.json");
      code = "AUTOCUT_READINESS_UNAVAILABLE";
    } else {
      await writeFile(current.larkScript, 'setInterval(() => {}, 1000);');
      code = "AUTOCUT_ENVIRONMENT_TIMEOUT";
    }
    try {
      await assert.rejects(runLocalAutoCut({
        run: current.run, packageConfig: current.packageConfig, environment,
        environmentTimeoutMs: scenario === "whoami-timeout" ? 800 : 5_000,
      }), (error) => error.code === code && !error.message.includes("must-stay-private"));
      await assert.rejects(readFile(capture), { code: "ENOENT" });
    } finally {
      await rm(current.root, FIXTURE_CLEANUP_OPTIONS);
    }
  });
}

test("uses the configured Lark entrypoint with no taskctl or lark-cli on PATH and preserves readiness", async () => {
  const current = await fixture('process.stdout.write("complete");');
  const readinessPath = path.join(current.localAppData, "Auto-Cut", "auto-cut-lite", "runtime-readiness.json");
  const readiness = '{"lark":{"status":"verified"},"asr":{"status":"verified"}}';
  await writeFile(readinessPath, readiness);
  try {
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
    const result = await runLocalAutoCut({
      run: current.run, packageConfig: current.packageConfig,
      environment: { ...environment, PATH: "", LOCALAPPDATA: current.localAppData },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(await readFile(readinessPath, "utf8"), readiness);
  } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
});

test("bounds a runtime stuck in preflight and suppresses raw runtime errors", async () => {
  const current = await fixture('console.log(JSON.stringify({type:"progress",event:"phase",phase:"preflight",status:"started"})); setInterval(() => {}, 1000);');
  try {
    await assert.rejects(runLocalAutoCut({
      run: current.run, packageConfig: current.packageConfig,
      environment: { ...process.env, LOCALAPPDATA: current.localAppData },
      preflightTimeoutMs: 500,
    }), { code: "AUTOCUT_PREFLIGHT_TIMEOUT" });
  } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
});

test("runtime failure does not expose arbitrary stdout or stderr", async () => {
  const current = await fixture('console.error("credential=must-stay-private"); process.exit(1);');
  try {
    await assert.rejects(runLocalAutoCut({
      run: current.run, packageConfig: current.packageConfig,
      environment: { ...process.env, LOCALAPPDATA: current.localAppData },
    }), (error) => error.code === "autocut_process_failed" && !error.message.includes("must-stay-private"));
  } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
});

test("stops a stuck post-preflight run at its overall deadline", async () => {
  const current = await fixture('console.error(JSON.stringify({type:"progress",event:"phase",phase:"preflight",status:"complete"})); setInterval(() => {}, 1000);');
  try {
    await assert.rejects(runLocalAutoCut({
      run: current.run, packageConfig: current.packageConfig,
      environment: { ...process.env, LOCALAPPDATA: current.localAppData },
      preflightTimeoutMs: 2_000, runTimeoutMs: 3_000,
    }), { code: "AUTOCUT_RUN_TIMEOUT" });
  } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
});

test("rejects a read-only readiness file before editing on Windows", { skip: process.platform !== "win32" }, async () => {
  const current = await fixture('require("node:fs").writeFileSync(process.env.UNEXPECTED_RUN, "started");');
  const readinessPath = path.join(current.localAppData, "Auto-Cut", "auto-cut-lite", "runtime-readiness.json");
  const capture = path.join(current.root, "unexpected-run");
  await writeFile(readinessPath, '{"status":"existing"}');
  await chmod(readinessPath, 0o444);
  try {
    await assert.rejects(runLocalAutoCut({
      run: current.run, packageConfig: current.packageConfig,
      environment: { ...process.env, LOCALAPPDATA: current.localAppData, UNEXPECTED_RUN: capture },
    }), { code: "AUTOCUT_READINESS_UNAVAILABLE" });
    await assert.rejects(readFile(capture), { code: "ENOENT" });
    assert.equal(await readFile(readinessPath, "utf8"), '{"status":"existing"}');
  } finally {
    await chmod(readinessPath, 0o666);
    await rm(current.root, FIXTURE_CLEANUP_OPTIONS);
  }
});

test("rejects non-user authentication and malformed whoami output without exposing it", async () => {
  const current = await fixture('throw new Error("runtime must not start");');
  try {
    for (const output of ['{ "available":true, "identity":"bot", "defaultAs":"bot" }', 'credential=must-stay-private']) {
      await writeFile(current.larkScript, `console.log(${JSON.stringify(output)});`);
      await assert.rejects(runLocalAutoCut({
        run: current.run, packageConfig: current.packageConfig,
        environment: { ...process.env, LOCALAPPDATA: current.localAppData },
      }), { code: "AUTOCUT_LARK_IDENTITY_UNAVAILABLE" });
    }
  } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
});

for (const scenario of ["js-entrypoint", "native-exe-with-old-cmd", "different-adjacent-node"]) {
  test(`rejects Windows CLI resolution that could differ from the runtime: ${scenario}`, { skip: process.platform !== "win32" }, async () => {
    const current = await fixture('require("node:fs").writeFileSync(process.env.UNEXPECTED_RUN, "started");');
    const capture = path.join(current.root, "unexpected-run");
    try {
      if (scenario !== "different-adjacent-node") {
        const reportPath = path.join(current.localAppData, "Auto-Cut", "auto-cut-lite", "deployment-report.json");
        const report = JSON.parse(await readFile(reportPath, "utf8"));
        report.components.lark_cli.path = scenario === "js-entrypoint" ? current.larkScript : process.execPath;
        await writeFile(reportPath, JSON.stringify(report));
      } else {
        await writeFile(path.join(current.root, "user npm", "node.exe"), "different Node binary");
      }
      await assert.rejects(runLocalAutoCut({
        run: current.run, packageConfig: current.packageConfig,
        environment: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path")),
          LOCALAPPDATA: current.localAppData, UNEXPECTED_RUN: capture,
          PATH: path.join(current.root, "user npm"),
        },
      }), { code: "AUTOCUT_LARK_CLI_UNAVAILABLE" });
      await assert.rejects(readFile(capture), { code: "ENOENT" });
    } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
  });
}

test("terminates the local Auto-Cut process when Taskboard shuts down", async () => {
  const readyPath = path.join(os.tmpdir(), `taskboard-runner-ready-${process.pid}-${Date.now()}.json`);
  const current = await fixture(`
const { writeFileSync } = require("node:fs");
writeFileSync(process.env.RUNNER_READY_PATH, "{}");
setInterval(() => {}, 1_000);
`);
  const controller = new AbortController();
  try {
    const pending = runLocalAutoCut({
      run: current.run,
      packageConfig: current.packageConfig,
      environment: {
        ...process.env,
        LOCALAPPDATA: current.localAppData,
        RUNNER_READY_PATH: readyPath,
      },
      signal: controller.signal,
    });
    await waitForJson(readyPath);
    controller.abort();
    await assert.rejects(
      pending,
      (error) => error?.code === "AUTOCUT_RUN_INTERRUPTED",
    );
  } finally {
    controller.abort();
    await rm(readyPath, { force: true });
    await rm(current.root, FIXTURE_CLEANUP_OPTIONS);
  }
});

test("reports an unavailable local runner when its installed script is missing", async () => {
  const current = await fixture("process.exit(0);");
  try {
    await rm(path.join(current.runtimeRoot, "scripts", "jy_wrapper.py"));
    await assert.rejects(
      runLocalAutoCut({
        run: current.run,
        packageConfig: current.packageConfig,
        environment: { ...process.env, LOCALAPPDATA: current.localAppData },
      }),
      (error) => error?.code === "AUTOCUT_RUNTIME_UNAVAILABLE"
        && error?.message === "Auto-Cut local runner is unavailable",
    );
  } finally {
    await rm(current.root, FIXTURE_CLEANUP_OPTIONS);
  }
});

test("publishes only bounded phase and status progress from streamed stderr", async () => {
  const expected = [
    { phase: "preflight", status: "running" },
    { phase: "preflight", status: "complete" },
    { phase: "document_fetch", status: "resumed" },
    { phase: "asset_download", status: "retrying" },
    { phase: "input_compile", status: "skipped" },
    { phase: "source_hash", status: "complete" },
    { phase: "source_asr", status: "running" },
    { phase: "classification", status: "failed" },
    { phase: "reverse_asr", status: "complete" },
    { phase: "draft_write_validate", status: "running" },
    { phase: "package_publish", status: "complete" },
  ];
  const progressLine = (value) => JSON.stringify({ type: "progress", event: "phase", ...value });
  const valid = expected.map((value, index) => progressLine({
    ...value,
    status: index === 0 ? "started" : index === 8 ? "completed" : value.status,
    error: "credential=must-stay-private", path: "private-directory", attempt: 2,
  }));
  const chunks = [
    "credential=must-stay-private\nnot json\nnull\n",
    `${progressLine({ phase: "unknown-phase", status: "running" })}\n`,
    `${progressLine({ phase: "preflight", status: "unknown-status" })}\n`,
    `${JSON.stringify({ type: "log", event: "phase", phase: "preflight", status: "running" })}\n`,
    `${JSON.stringify({ type: "progress", event: "other", phase: "preflight", status: "running" })}\n`,
    `${progressLine({ phase: "preflight", status: "running", padding: "x".repeat(70_000) })}\n`,
    valid[0].slice(0, 21),
    `${valid[0].slice(21)}\r\n${valid.slice(1, -1).join("\n")}\n`,
    valid.at(-1),
  ];
  const current = await fixture(`
const chunks = ${JSON.stringify(chunks)};
process.stdout.write(${JSON.stringify(`${progressLine({ phase: "document_fetch", status: "failed" })}\n`)});
const next = () => {
  if (!chunks.length) return;
  process.stderr.write(chunks.shift());
  setTimeout(next, 10);
};
next();
`);
  const events = [];
  try {
    await runLocalAutoCut({
      run: current.run, packageConfig: current.packageConfig,
      environment: { ...process.env, LOCALAPPDATA: current.localAppData },
      onProgress: (event) => events.push(event),
    });
    assert.deepEqual(events, [
      { phase: "environment_check", status: "running" },
      { phase: "environment_check", status: "complete" },
      ...expected,
    ]);
  } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
});

for (const failure of ["throw", "reject"]) {
  test(`progress callbacks cannot interrupt a run when they ${failure}`, async () => {
    const current = await fixture('console.error(JSON.stringify({type:"progress",event:"phase",phase:"preflight",status:"complete"}));');
    const events = [];
    try {
      const result = await runLocalAutoCut({
        run: current.run, packageConfig: current.packageConfig,
        environment: { ...process.env, LOCALAPPDATA: current.localAppData },
        onProgress: (event) => {
          events.push(event);
          const error = new Error("callback failure must not affect execution");
          if (failure === "throw") throw error;
          return Promise.reject(error);
        },
      });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(events, [
        { phase: "environment_check", status: "running" },
        { phase: "environment_check", status: "complete" },
        { phase: "preflight", status: "complete" },
      ]);
    } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
  });
}

test("an environment failure never publishes environment completion", async () => {
  const current = await fixture('throw new Error("runtime must not start");');
  const events = [];
  await writeFile(current.larkScript, 'process.exit(1);');
  try {
    await assert.rejects(runLocalAutoCut({
      run: current.run, packageConfig: current.packageConfig,
      environment: { ...process.env, LOCALAPPDATA: current.localAppData },
      onProgress: (event) => events.push(event),
    }), { code: "AUTOCUT_LARK_IDENTITY_UNAVAILABLE" });
    assert.deepEqual(events, [{ phase: "environment_check", status: "running" }]);
  } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
});

for (const status of ["completed", "resumed"]) {
  test(`streamed preflight ${status} clears its watchdog while publishing progress`, async () => {
    const current = await fixture(`
process.stderr.write('{"type":"progress","event":"phase","phase":"preflight",');
setTimeout(() => process.stderr.write('"status":"${status}"}\\n'), 20);
setTimeout(() => {}, 900);
`);
    const events = [];
    try {
      const result = await runLocalAutoCut({
        run: current.run, packageConfig: current.packageConfig,
        environment: { ...process.env, LOCALAPPDATA: current.localAppData },
        preflightTimeoutMs: 600, runTimeoutMs: 3_000,
        onProgress: (event) => events.push(event),
      });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(events.at(-1), {
        phase: "preflight", status: status === "completed" ? "complete" : status,
      });
    } finally { await rm(current.root, FIXTURE_CLEANUP_OPTIONS); }
  });
}


test("each document ZIP template has its own deployed runtime entry", () => {
  assert.deepEqual(runtimeEntryForTemplate(undefined), runtimeEntryForTemplate({ id: "document_draft_zip", version: 1 }));
  assert.equal(runtimeEntryForTemplate({ id: "document_draft_zip", version: 1 }).packageName, "auto-cut-lite");
  assert.equal(runtimeEntryForTemplate({ id: "document_draft_zip", version: 1 }).command, "review-document-run");
  const edit = runtimeEntryForTemplate({ id: "document_edit_zip", version: 1 });
  assert.deepEqual([edit.packageName, edit.module, edit.command, edit.readinessEnv],
    ["auto-cut-autoedit", "auto_cut_autoedit", "taskboard-run", "AUTOEDIT_READINESS_PATH"]);
  assert.throws(() => runtimeEntryForTemplate({ id: "vm_pmo_review_video", version: 1 }), { code: "AUTOCUT_RUNTIME_UNAVAILABLE" });
});

test("an edit package's chosen AI interface goes to its run only; none chosen passes nothing", async () => {
  const edit = { id: "document_edit_zip", version: 1 };
  const resolve = async (id) => ({ name: "Claude 接口", baseUrl: "https://relay.example", wireApi: "responses", apiKey: `key-${id}` });
  assert.deepEqual(await packageRelayEnvironment({ aiProviderId: "p1" }, edit, resolve), {
    CODEX_AUTOCUT_RELAY_NAME: "Claude 接口", CODEX_AUTOCUT_RELAY_BASE_URL: "https://relay.example",
    CODEX_AUTOCUT_RELAY_WIRE_API: "responses", CODEX_AUTOCUT_RELAY_API_KEY: "key-p1" });
  assert.deepEqual(await packageRelayEnvironment({ aiProviderId: null }, edit, resolve), {});
  assert.deepEqual(await packageRelayEnvironment({ aiProviderId: "p1" }, { id: "document_draft_zip", version: 1 }, resolve), {});
  await assert.rejects(() => packageRelayEnvironment({ aiProviderId: "gone" }, edit, async () => { throw new Error("missing"); }),
    { code: "AUTOCUT_AI_PROVIDER_UNAVAILABLE" });
});

test("the edit package gets the card model and reasoning effort; Lite runs do not", () => {
  const edit = { id: "document_edit_zip", version: 1 };
  assert.deepEqual(packageModelEnvironment({ model: " gpt-6-astra ", reasoningEffort: "ultra" }, edit),
    { CODEX_AUTOCUT_MODEL: "gpt-6-astra", CODEX_AUTOCUT_REASONING_EFFORT: "ultra" });
  assert.deepEqual(packageModelEnvironment({ model: null, reasoningEffort: "" }, edit), {});
  assert.deepEqual(packageModelEnvironment({ model: "gpt-6.1-sol", reasoningEffort: "ultra" }, { id: "document_draft_zip", version: 1 }), {});
});

// Spawning a .cmd shim needs a shell on Windows, which the runner never uses; POSIX only.
test("a document_edit_zip package starts its own deployed module with the same run contract",
  { skip: process.platform === "win32" && "needs a POSIX shim standing in for python" }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-autoedit-runner-"));
  const capturePath = path.join(root, "capture.json");
  try {
    const localAppData = path.join(root, "localappdata");
    const workspacePath = path.join(root, "autoedit workspace");
    const runtimeRoot = path.join(root, "autoedit runtime");
    const entry = path.join(runtimeRoot, "auto_cut_autoedit", "__main__.py");
    await Promise.all([
      mkdir(path.dirname(entry), { recursive: true }),
      mkdir(workspacePath, { recursive: true }),
      mkdir(path.join(localAppData, "Auto-Cut", "auto-cut-autoedit"), { recursive: true }),
    ]);
    // Node stands in for Python: "-m auto_cut_autoedit" resolves to this script through a shim.
    await writeFile(path.join(workspacePath, "PACKAGE-MANIFEST.json"), JSON.stringify({
      embedded_runtime: { version: "0.1.0" },
      interface: { workflowTemplate: { id: "document_edit_zip", version: 1 }, artifactKind: "edit_zip",
        zipOutput: { relativeDirectory: "output" } },
    }));
    await writeFile(entry, "fixture");
    const fakePython = path.join(root, "fake-python.mjs");
    await writeFile(fakePython, `
import { writeFileSync } from "node:fs";
writeFileSync(process.env.RUNNER_CAPTURE_PATH, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
  readiness: process.env.AUTOEDIT_READINESS_PATH ?? null, lite: process.env.AUTOCUT_LITE_READINESS_PATH ?? null,
  stage: process.env.CODEX_AUTOCUT_STAGE_ID, model: process.env.CODEX_AUTOCUT_MODEL ?? null,
  effort: process.env.CODEX_AUTOCUT_REASONING_EFFORT ?? null }));
`);
    const larkDirectory = path.join(root, "user npm");
    const larkScript = path.join(larkDirectory, "node_modules", "@larksuite", "cli", "scripts", "run.js");
    await mkdir(path.dirname(larkScript), { recursive: true });
    await writeFile(path.join(larkDirectory, "lark-cli.cmd"), "fixture shim");
    await writeFile(larkScript, 'console.log(JSON.stringify({available:true,identity:"user",defaultAs:"user"}));');
    await writeFile(path.join(localAppData, "Auto-Cut", "auto-cut-autoedit", "deployment-report.json"), JSON.stringify({
      deployment_status: "installed", workspace_root: workspacePath, runtime_root: runtimeRoot,
      components: { python: { runtime_path: process.execPath }, lark_cli: { path: path.join(larkDirectory, "lark-cli.cmd") } },
    }));
    const jobRoot = path.join(root, "job");
    const outputRoot = path.join(root, "output");
    await mkdir(path.join(jobRoot, "drafts"), { recursive: true });
    await mkdir(outputRoot);
    const run = {
      taskId: "task-edit", runId: "run-edit", subjectKey: "base:table", configVersion: 2, stageId: "first_review",
      eventId: "event-edit", manifestPath: path.join(jobRoot, "source-manifest.json"), manifestSha256: "b".repeat(64),
      executionInputPath: path.join(jobRoot, "execution_input.json"), draftsRoot: path.join(jobRoot, "drafts"),
      resultPath: path.join(jobRoot, "result.json"), packageZipPath: path.join(outputRoot, "课程_初审修改.zip"),
    };
    // process.execPath (node) receives ["-m", "auto_cut_autoedit", ...]; node rejects "-m", so wrap it:
    // NODE_OPTIONS cannot help here, therefore the report points python at a cmd/sh shim around node.
    const shim = process.platform === "win32" ? path.join(root, "python.cmd") : path.join(root, "python");
    await writeFile(shim, process.platform === "win32"
      ? `@"${process.execPath}" "${fakePython}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fakePython}" "$@"\n`);
    await chmod(shim, 0o755);
    const report = JSON.parse(await readFile(path.join(localAppData, "Auto-Cut", "auto-cut-autoedit", "deployment-report.json"), "utf8"));
    report.components.python.runtime_path = shim;
    await writeFile(path.join(localAppData, "Auto-Cut", "auto-cut-autoedit", "deployment-report.json"), JSON.stringify(report));
    await runLocalAutoCut({
      run,
      packageConfig: { workspacePath, workflowTemplate: { id: "document_edit_zip", version: 1 }, model: "card-model",
        reasoningEffort: "ultra" },
      environment: { ...process.env, LOCALAPPDATA: localAppData, RUNNER_CAPTURE_PATH: capturePath,
        CODEX_AUTOCUT_MODEL: "stale-inherited-model" },
    });
    const capture = await waitForJson(capturePath);
    assert.deepEqual(capture.args, [
      "-m", "auto_cut_autoedit", "taskboard-run",
      "--source-manifest", run.manifestPath,
      "--execution-input", run.executionInputPath,
      "--job-root", path.dirname(run.manifestPath),
      "--drafts-root", run.draftsRoot,
      "--package-zip", run.packageZipPath,
      "--result-path", run.resultPath,
      "--json",
    ]);
    assert.equal(await realpath(capture.cwd), await realpath(runtimeRoot));
    assert.equal(capture.readiness, path.join(localAppData, "Auto-Cut", "auto-cut-autoedit", "runtime-readiness.json"));
    assert.equal(capture.stage, "first_review");
    assert.deepEqual([capture.model, capture.effort], ["card-model", "ultra"]);
  } finally {
    await rm(root, FIXTURE_CLEANUP_OPTIONS);
  }
});

test("a document_edit_zip package without its own deployment report does not fall back to Lite", async () => {
  const current = await fixture('require("node:fs").writeFileSync(process.env.UNEXPECTED_RUN, "started");');
  const capture = path.join(current.root, "unexpected-run");
  try {
    await writeFile(path.join(current.workspacePath, "PACKAGE-MANIFEST.json"), JSON.stringify({
      embedded_runtime: { version: "0.1.0" },
      interface: { workflowTemplate: { id: "document_edit_zip", version: 1 }, artifactKind: "edit_zip" },
    }));
    await assert.rejects(runLocalAutoCut({
      run: current.run,
      packageConfig: { workspacePath: current.workspacePath, workflowTemplate: { id: "document_edit_zip", version: 1 } },
      environment: { ...process.env, LOCALAPPDATA: current.localAppData, UNEXPECTED_RUN: capture },
    }), { code: "AUTOCUT_RUNTIME_UNAVAILABLE" });
    await assert.rejects(readFile(capture), { code: "ENOENT" });
  } finally {
    await rm(current.root, FIXTURE_CLEANUP_OPTIONS);
  }
});
