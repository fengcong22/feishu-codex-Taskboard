import { spawn } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { withoutTaskboardLauncherEnvironment } from "../shared/codex-environment.mjs";
import { signalProcessTree } from "../shared/process-tree.mjs";
import { assertExecutablePackageWorkflow } from "./feishu-package-identity.mjs";

const PROBE_PATH = fileURLToPath(new URL("./autocut-environment-probe.mjs", import.meta.url));
const PROGRESS_PHASES = new Set([
  "preflight", "document_fetch", "asset_download", "input_compile", "source_hash",
  "source_asr", "classification", "reverse_asr", "draft_write_validate", "package_publish",
  // document_edit_zip (auto-cut-autoedit): editing and rendering, then the review-document write
  "edit", "feishu_write",
]);

/**
 * How each document → ZIP template is deployed and started. The package name selects the
 * deployment report; the arguments after the command are the same Taskboard contract.
 */
const RUNTIME_ENTRIES = Object.freeze({
  document_draft_zip: Object.freeze({
    packageName: "auto-cut-lite",
    script: Object.freeze(["scripts", "jy_wrapper.py"]),
    command: "review-document-run",
    readinessEnv: "AUTOCUT_LITE_READINESS_PATH",
  }),
  document_edit_zip: Object.freeze({
    packageName: "auto-cut-autoedit",
    module: "auto_cut_autoedit",
    command: "taskboard-run",
    readinessEnv: "AUTOEDIT_READINESS_PATH",
  }),
});

export function runtimeEntryForTemplate(template) {
  const id = template?.id ?? "document_draft_zip";
  if (!Object.hasOwn(RUNTIME_ENTRIES, id)) {
    throw runnerError("AUTOCUT_RUNTIME_UNAVAILABLE", "This package workflow has no local Auto-Cut runtime");
  }
  return RUNTIME_ENTRIES[id];
}

/**
 * The model and reasoning effort on the package card, for the edit package: it makes its own AI
 * calls (through the relay set in 本机设置 → AI 接口) and uses these for every one of them. Lite
 * runs keep their environment unchanged.
 */
export function packageModelEnvironment(packageConfig, template) {
  if (template?.id !== "document_edit_zip") return {};
  const env = {};
  if (typeof packageConfig?.model === "string" && packageConfig.model.trim()) {
    env.CODEX_AUTOCUT_MODEL = packageConfig.model.trim();
  }
  if (typeof packageConfig?.reasoningEffort === "string" && packageConfig.reasoningEffort.trim()) {
    env.CODEX_AUTOCUT_REASONING_EFFORT = packageConfig.reasoningEffort.trim();
  }
  return env;
}

/**
 * The AI interface an edit package chose on its card (a saved 本机设置 → AI 接口 profile): its
 * address and key go to that run only, so the package can use another relay than the one Codex
 * uses globally. No choice on the card: nothing is passed and the package uses Codex's own.
 */
export async function packageRelayEnvironment(packageConfig, template, resolveRelay) {
  if (template?.id !== "document_edit_zip" || !packageConfig?.aiProviderId) return {};
  let relay;
  try {
    if (typeof resolveRelay !== "function") throw new Error("no resolver");
    relay = await resolveRelay(packageConfig.aiProviderId);
  } catch {
    throw runnerError("AUTOCUT_AI_PROVIDER_UNAVAILABLE",
      "The AI interface chosen on the package card is missing or has no key; choose another one on the card");
  }
  return {
    CODEX_AUTOCUT_RELAY_NAME: relay.name,
    CODEX_AUTOCUT_RELAY_BASE_URL: relay.baseUrl,
    CODEX_AUTOCUT_RELAY_WIRE_API: relay.wireApi,
    CODEX_AUTOCUT_RELAY_API_KEY: relay.apiKey,
  };
}
const PROGRESS_STATUSES = new Set(["running", "complete", "resumed", "failed", "skipped", "retrying"]);
const MAX_PROGRESS_LINE_LENGTH = 65_536;
const ENVIRONMENT_ERRORS = {
  AUTOCUT_LARK_CLI_UNAVAILABLE: "Auto-Cut cannot access the configured Lark CLI; check the deployment and Taskboard account permissions",
  AUTOCUT_LARK_IDENTITY_UNAVAILABLE: "Auto-Cut cannot read a strict Lark user identity; check the Taskboard account's existing CLI authentication",
  AUTOCUT_READINESS_UNAVAILABLE: "Auto-Cut cannot read/write its readiness location; check AUTOCUT_LITE_READINESS_PATH and directory permissions",
  AUTOCUT_OUTPUT_UNAVAILABLE: "Auto-Cut cannot write to the bound job or ZIP directory",
  AUTOCUT_ENVIRONMENT_UNAVAILABLE: "Auto-Cut environment validation failed",
};

function timeoutSetting(value, fallback) {
  if (value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > 2_147_483_647) {
    throw runnerError("AUTOCUT_TIMEOUT_INVALID", "Auto-Cut timeouts must be positive integer milliseconds");
  }
  return number;
}

function runnerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function collect(stream) {
  return new Promise((resolve) => {
    let value = "";
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk) => {
      if (value.length < 64 * 1024) value += chunk;
    });
    stream?.on("end", () => resolve(value));
    stream?.on("close", () => resolve(value));
    if (!stream) resolve(value);
  });
}

function notifyProgress(onProgress, event) {
  if (typeof onProgress !== "function") return;
  try {
    Promise.resolve(onProgress(event)).catch(() => {});
  } catch {}
}

function readProgress(stream, onProgress) {
  let buffer = "";
  let discardLine = false;
  const publish = (line) => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type !== "progress" || event.event !== "phase" || !PROGRESS_PHASES.has(event.phase)) return;
    const status = event.status === "started" ? "running"
      : event.status === "completed" ? "complete" : event.status;
    if (PROGRESS_STATUSES.has(status)) onProgress({ phase: event.phase, status });
  };
  // Keep complete records across chunks, and drop oversized lines through their
  // newline so a truncated stderr suffix cannot become a new progress event.
  stream?.on("data", (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      const end = chunk.indexOf("\n", offset);
      const fragment = chunk.slice(offset, end < 0 ? undefined : end);
      if (!discardLine) {
        if (buffer.length + fragment.length > MAX_PROGRESS_LINE_LENGTH) {
          buffer = "";
          discardLine = true;
        } else buffer += fragment;
      }
      if (end < 0) break;
      if (!discardLine) publish(buffer);
      buffer = "";
      discardLine = false;
      offset = end + 1;
    }
  });
  stream?.once("end", () => {
    if (buffer && !discardLine) publish(buffer);
  });
}

function runtimeEnvironment(environment, run) {
  return {
    ...Object.fromEntries(Object.entries(withoutTaskboardLauncherEnvironment(environment)).filter(
      ([key]) => !key.toUpperCase().startsWith("CODEX_AUTOCUT_"),
    )),
    CODEX_AUTOCUT_SOURCE_MANIFEST_PATH: run.manifestPath,
    CODEX_AUTOCUT_SOURCE_MANIFEST_SHA256: run.manifestSha256,
    CODEX_AUTOCUT_EXECUTION_INPUT_PATH: run.executionInputPath,
    CODEX_AUTOCUT_JOB_ROOT: path.dirname(run.manifestPath),
    CODEX_AUTOCUT_DRAFTS_ROOT: run.draftsRoot,
    CODEX_AUTOCUT_RESULT_PATH: run.resultPath,
    CODEX_AUTOCUT_PACKAGE_ZIP_PATH: run.packageZipPath,
    CODEX_AUTOCUT_TASK_ID: run.taskId,
    CODEX_AUTOCUT_RUN_ID: run.runId,
    CODEX_AUTOCUT_SUBJECT_KEY: run.subjectKey,
    CODEX_AUTOCUT_CONFIG_VERSION: String(run.configVersion),
    CODEX_AUTOCUT_STAGE_ID: run.stageId,
    CODEX_AUTOCUT_EVENT_ID: run.eventId,
  };
}

async function resolveInstalledRuntime(workspacePath, environment, entry = RUNTIME_ENTRIES.document_draft_zip) {
  if (typeof workspacePath !== "string" || !path.isAbsolute(workspacePath)) {
    throw runnerError("AUTOCUT_RUNTIME_UNAVAILABLE", "Auto-Cut package workspace is unavailable");
  }
  const localAppData = environment.LOCALAPPDATA;
  if (!localAppData || !path.isAbsolute(localAppData)) {
    throw runnerError("AUTOCUT_RUNTIME_UNAVAILABLE", "Auto-Cut local runtime is unavailable");
  }
  const reportPath = path.join(localAppData, "Auto-Cut", entry.packageName, "deployment-report.json");
  let report;
  try {
    report = JSON.parse(await readFile(reportPath, "utf8"));
  } catch {
    throw runnerError("AUTOCUT_RUNTIME_UNAVAILABLE", "Auto-Cut deployment report is unavailable");
  }
  if (
    report?.deployment_status !== "installed"
    || path.resolve(report.workspace_root ?? "") !== path.resolve(workspacePath)
    || !path.isAbsolute(report.runtime_root ?? "")
    || !path.isAbsolute(report.components?.python?.runtime_path ?? "")
  ) {
    throw runnerError("AUTOCUT_RUNTIME_UNAVAILABLE", "Auto-Cut deployment does not match the registered package");
  }
  let runtimeRoot;
  let python;
  let script;
  let pythonInfo;
  let scriptInfo;
  try {
    runtimeRoot = await realpath(report.runtime_root);
    [python, script] = await Promise.all([
      realpath(report.components.python.runtime_path),
      // A module package is started as `python -m <module>` from its runtime root.
      realpath(entry.script
        ? path.join(runtimeRoot, ...entry.script)
        : path.join(runtimeRoot, entry.module, "__main__.py")),
    ]);
    [pythonInfo, scriptInfo] = await Promise.all([stat(python), stat(script)]);
  } catch {
    throw runnerError("AUTOCUT_RUNTIME_UNAVAILABLE", "Auto-Cut local runner is unavailable");
  }
  if (!pythonInfo.isFile() || !scriptInfo.isFile()) {
    throw runnerError("AUTOCUT_RUNTIME_UNAVAILABLE", "Auto-Cut local runner is unavailable");
  }
  const larkCli = report.components?.lark_cli?.path;
  if (typeof larkCli !== "string" || !path.isAbsolute(larkCli)) {
    throw runnerError("AUTOCUT_LARK_CLI_UNAVAILABLE", ENVIRONMENT_ERRORS.AUTOCUT_LARK_CLI_UNAVAILABLE);
  }
  const readinessPath = environment[entry.readinessEnv]
    || path.join(localAppData, "Auto-Cut", entry.packageName, "runtime-readiness.json");
  const launch = entry.script ? [script, entry.command] : ["-m", entry.module, entry.command];
  return { runtimeRoot, python, script, launch, larkCli, readinessPath, readinessEnv: entry.readinessEnv };
}

async function runProcess(command, args, options, { signal, timeoutMs, timeoutCode, preflightTimeoutMs, onProgress } = {}) {
  if (signal?.aborted) throw runnerError("AUTOCUT_RUN_INTERRUPTED", "Auto-Cut was interrupted");
  const child = spawn(command, args, {
    ...options,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let failure;
  const terminate = (code, message) => {
    if (failure) return;
    failure = runnerError(code, message);
    signalProcessTree(child, "SIGTERM");
  };
  const abort = () => terminate("AUTOCUT_RUN_INTERRUPTED", "Auto-Cut was interrupted");
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const deadline = setTimeout(() => terminate(timeoutCode, "Auto-Cut exceeded its configured time limit"), timeoutMs);
  let preflightDeadline;
  if (preflightTimeoutMs) {
    preflightDeadline = setTimeout(() => terminate("AUTOCUT_PREFLIGHT_TIMEOUT", "Auto-Cut preflight stopped making progress; check CLI and readiness access"), preflightTimeoutMs);
  }
  if (preflightTimeoutMs || onProgress) {
    // Auto-cut-lite emits progress JSON on stderr; stdout is its final result.
    readProgress(child.stderr, (event) => {
      if (event.phase === "preflight" && ["complete", "resumed"].includes(event.status)) {
        clearTimeout(preflightDeadline);
      }
      notifyProgress(onProgress, event);
    });
  }
  let exitCode;
  try {
    exitCode = await new Promise((resolve, reject) => {
      child.once("error", () => reject(runnerError("AUTOCUT_PROCESS_UNAVAILABLE", "Auto-Cut could not start the configured process")));
      child.once("close", (code) => resolve(code ?? 1));
    });
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(deadline);
    clearTimeout(preflightDeadline);
  }
  if (failure) throw failure;
  return { exitCode, stdout: await stdout, stderr: await stderr };
}

export async function runLocalAutoCut({
  run, packageConfig, environment = process.env, signal, onProgress, resolveRelay,
  environmentTimeoutMs = environment.CODEX_TASKBOARD_AUTOCUT_ENVIRONMENT_TIMEOUT_MS,
  preflightTimeoutMs = environment.CODEX_TASKBOARD_AUTOCUT_PREFLIGHT_TIMEOUT_MS,
  runTimeoutMs = environment.CODEX_TASKBOARD_AUTOCUT_RUN_TIMEOUT_MS,
} = {}) {
  const template = await assertExecutablePackageWorkflow(packageConfig);
  const entry = runtimeEntryForTemplate(template);
  environmentTimeoutMs = timeoutSetting(environmentTimeoutMs, 30_000);
  preflightTimeoutMs = timeoutSetting(preflightTimeoutMs, 120_000);
  runTimeoutMs = timeoutSetting(runTimeoutMs, 2 * 60 * 60 * 1_000);
  notifyProgress(onProgress, { phase: "environment_check", status: "running" });
  const { runtimeRoot, python, launch, larkCli, readinessPath, readinessEnv } = await resolveInstalledRuntime(
    packageConfig.workspacePath,
    environment,
    entry,
  );
  const runtimeEnv = { ...runtimeEnvironment(environment, run), ...packageModelEnvironment(packageConfig, template),
    ...await packageRelayEnvironment(packageConfig, template, resolveRelay) };
  const pathKeys = Object.keys(runtimeEnv).filter((key) => key.toLowerCase() === "path");
  const existingPath = pathKeys.map((key) => runtimeEnv[key]).filter(Boolean).join(path.delimiter);
  for (const key of pathKeys) delete runtimeEnv[key];
  runtimeEnv.PATH = [path.dirname(larkCli), path.dirname(process.execPath), existingPath].filter(Boolean).join(path.delimiter);
  // Python 3.12+ on Windows must not prefer an executable in cwd over this PATH.
  if (process.platform === "win32") runtimeEnv.NoDefaultCurrentDirectoryInExePath = "1";
  runtimeEnv[readinessEnv] = readinessPath;
  const probe = await runProcess(process.execPath, [PROBE_PATH, JSON.stringify({
    larkCli, readinessPath,
    directories: [path.dirname(run.manifestPath), run.draftsRoot, path.dirname(run.packageZipPath)],
  })], { cwd: runtimeRoot, env: runtimeEnv }, {
    signal, timeoutMs: environmentTimeoutMs, timeoutCode: "AUTOCUT_ENVIRONMENT_TIMEOUT",
  });
  let receipt;
  try { receipt = JSON.parse(probe.stdout); } catch {}
  if (probe.exitCode !== 0 || receipt?.ok !== true) {
    const code = Object.hasOwn(ENVIRONMENT_ERRORS, receipt?.code) ? receipt.code : "AUTOCUT_ENVIRONMENT_UNAVAILABLE";
    throw runnerError(code, ENVIRONMENT_ERRORS[code]);
  }
  notifyProgress(onProgress, { phase: "environment_check", status: "complete" });
  const args = [
    ...launch,
    "--source-manifest", run.manifestPath,
    "--execution-input", run.executionInputPath,
    "--job-root", path.dirname(run.manifestPath),
    "--drafts-root", run.draftsRoot,
    "--package-zip", run.packageZipPath,
    "--result-path", run.resultPath,
    "--json",
  ];
  const result = await runProcess(python, args, {
    cwd: runtimeRoot,
    env: runtimeEnv,
  }, { signal, timeoutMs: runTimeoutMs, timeoutCode: "AUTOCUT_RUN_TIMEOUT", preflightTimeoutMs, onProgress });
  if (signal?.aborted) {
    throw runnerError("AUTOCUT_RUN_INTERRUPTED", "Auto-Cut was interrupted");
  }
  if (result.exitCode !== 0) {
    throw runnerError(
      "autocut_process_failed",
      "The Auto-Cut process did not complete successfully; inspect its bound result receipt",
    );
  }
  return result;
}
