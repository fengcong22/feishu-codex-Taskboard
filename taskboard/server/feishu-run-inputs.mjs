import { mkdir, realpath, stat, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { assertPackageWorkflowExecutable } from "../shared/feishu-package-workflow.mjs";
import { isEditPackageTemplate, manifestPackageOptions, sourceFolderOptions } from "../shared/feishu-package-options.mjs";
import { findLessonFolder } from "./feishu-source-folder.mjs";

import {
  createSourceManifest,
  writeSourceManifest,
} from "./feishu-source-manifest.mjs";

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const INVALID_ARTIFACT_NAME_CHARS = /[<>:"/\\|?*\u0000-\u001f]+/gu;
const ARTIFACT_NAME_WHITESPACE = /\s+/gu;
const WINDOWS_RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
]);
const MAX_ARTIFACT_NAME_CHARS = 180;

function fail(code, message, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function text(value, name) {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    throw fail("AUTOCUT_RUN_INPUT_INVALID", `${name} is invalid`, 400);
  }
  return value.trim();
}

function identifier(value, name) {
  const normalized = text(value, name);
  if (!RUN_ID.test(normalized)) throw fail("AUTOCUT_RUN_INPUT_INVALID", `${name} is invalid`, 400);
  return normalized;
}

/**
 * The ZIP of the Nth output of one course record and stage: the first keeps the plain name,
 * the second and later end in "_v2", "_v3" ... so each can be placed in the destination folder
 * beside the ones before it (the upload never overwrites a different ZIP with the same name).
 * The tag is appended after the name is cut to length, in room reserved for it, so a long
 * course name cannot cut it off and make two versions the same.
 */
export function versionTag(producedBefore) {
  if (!Number.isSafeInteger(producedBefore) || producedBefore < 0) {
    throw fail("AUTOCUT_RUN_INPUT_INVALID", "The number of earlier outputs is invalid", 400);
  }
  return producedBefore === 0 ? "" : `_v${producedBefore + 1}`;
}

function safeName(value, name, tag = "") {
  const requested = text(value, name);
  let normalized = requested
    .replace(INVALID_ARTIFACT_NAME_CHARS, "_")
    .replace(ARTIFACT_NAME_WHITESPACE, " ")
    .replace(/^[ .]+|[ .]+$/gu, "");
  while (normalized.includes("..")) normalized = normalized.replaceAll("..", "_");
  if (normalized.toLowerCase().endsWith(".zip")) {
    normalized = normalized.slice(0, -4).replace(/[ .]+$/gu, "");
  }
  const room = MAX_ARTIFACT_NAME_CHARS - [...tag].length;
  const characters = [...normalized];
  if (characters.length > room) {
    normalized = characters.slice(0, room).join("").replace(/[ .]+$/gu, "");
  }
  if (!normalized) normalized = "_";
  normalized += tag;
  const [stem] = normalized.split(".", 1);
  if (WINDOWS_RESERVED_NAMES.has(stem.toUpperCase())) normalized = `_${normalized}`;
  return normalized;
}

function sourceToManifest(source, name) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw fail("AUTOCUT_SOURCE_INVALID", `${name} is invalid`, 409);
  }
  const kind = source.kind;
  if (kind === "docx_section") {
    return { kind, anchor_text: text(source.anchorText ?? source.anchor_text, `${name}.anchorText`) };
  }
  if (kind === "base_attachment") {
    return {
      kind,
      field_id: identifier(source.fieldId ?? source.field_id, `${name}.fieldId`),
    };
  }
  throw fail("AUTOCUT_SOURCE_INVALID", `${name}.kind is unsupported`, 409);
}

/**
 * An autoedit initial draft may read no review comments (`{ kind: "none" }`, enabled only for a
 * package declaring draft_review_none); every other template and stage names a real source.
 */
function reviewSourceToManifest({ workflowTemplate, stageId, source }) {
  if (source?.kind === "none") {
    if (!isEditPackageTemplate(workflowTemplate) || stageId !== "initial") {
      throw fail("AUTOCUT_SOURCE_INVALID", "reviewSource.kind is unsupported", 409);
    }
    return { kind: "none" };
  }
  return sourceToManifest(source, "reviewSource");
}

/** document_edit_zip runs hand the subject's options to the package; other templates never do. */
function packageOptionsFor(workflowTemplate, subjectVersion) {
  if (!isEditPackageTemplate(workflowTemplate)) return undefined;
  try {
    return manifestPackageOptions(subjectVersion?.packageOptions, { subjectName: subjectVersion?.tableName });
  } catch {
    throw fail("AUTOCUT_PACKAGE_OPTIONS_MISSING", "The subject version has no complete package options for this package");
  }
}

/**
 * The run's video source. A document_edit_zip subject with the screen + camera mode on takes the
 * lesson's folder: the record's folder-name field names it, and it is looked up under the
 * subject's source paths (`findLessonFolder`). A record that names no folder, or one that is not
 * found, blocks the run rather than falling back. With the mode off (or another template) the
 * stage's configured source is used, unchanged. autoedit checks the folder again on its side.
 */
export async function videoSourceFor({ workflowTemplate, subjectVersion, stage, controlledContext,
  origin, taskId, runId, vmAcquisition }) {
  const configuredSource = stage.videoSource ?? stage.video_source;
  const fallback = () => sourceToManifest(configuredSource, "videoSource");
  if (!isEditPackageTemplate(workflowTemplate)) return fallback();
  if (configuredSource?.kind === "vm") {
    // An already finished video from VM (an iteration): Taskboard's approval queue downloaded it
    // and wrote the acquisition receipt; this run only maps that receipt into the manifest. The
    // receipt must be ready before the run starts — the queue is asked for it earlier, not here.
    if (typeof vmAcquisition !== "function") {
      throw fail("vm_source_not_ready",
        "VM 成片还没有下载好：先在 Taskboard 的 VM 队列申请并等待下载完成", 409);
    }
    const acquired = await vmAcquisition({ videoSource: configuredSource, origin, controlledContext,
      taskId, runId });
    if (!acquired || typeof acquired !== "object" || Array.isArray(acquired)) {
      throw fail("vm_source_not_ready", "VM 采集回执不可用", 409);
    }
    return {
      kind: "vm",
      vmid: acquired.vmid,
      sha256: acquired.sha256,
      bytes: acquired.bytes,
      duration_ms: acquired.duration_ms,
      receipt: acquired.receipt,
    };
  }
  const configured = sourceFolderOptions(subjectVersion?.packageOptions);
  if (!configured) return fallback();
  if (!configured.field || !configured.roots) {
    throw fail("source_folder_not_configured",
      "录屏 + 实拍模式还没有选素材文件夹命名字段或填素材路径，请在学科配置里补全");
  }
  const { root, resolvedPath } = await findLessonFolder({
    roots: configured.roots, rawName: controlledContext?.sourceFolderValue,
  });
  return {
    kind: "folder",
    field_id: configured.field.fieldId,
    root_id: root.id,
    root_path: root.path,
    resolved_path: resolvedPath,
  };
}

function stageFor(origin, subjectVersion) {
  const stageId = text(origin.stageId ?? origin.stage_id, "origin.stageId");
  const stages = subjectVersion?.stages;
  const stage = stages?.[stageId];
  if (!stage || typeof stage !== "object") throw fail("AUTOCUT_STAGE_CONFIG_MISSING", `Stage '${stageId}' is unavailable`);
  return { stageId, stage };
}

async function atomicJson(filename, value) {
  const temporary = `${filename}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, filename);
  } catch (error) {
    try { await rename(temporary, `${filename}.${Date.now()}.tmp`); } catch {}
    throw error;
  }
}

function packageZipFilename(artifactName) {
  return `${artifactName}.zip`;
}

export function resolveFeishuPackageSourceDirectory(packageSnapshot, subjectVersion) {
  assertPackageWorkflowExecutable(packageSnapshot?.workflowTemplate);
  const packageSource = packageSnapshot?.zipSourceDirectory ?? packageSnapshot?.artifactSourcePath;
  // ZIP source is optional in a package registry. The task's immutable local
  // subject version also binds an approved driver source; upload destinations
  // and live settings must never substitute for that frozen source.
  const subjectSource = subjectVersion?.upload?.artifactSourceMode === "driver_report"
    ? subjectVersion.upload.artifactSourcePath
    : undefined;
  const directory = text(packageSource ?? subjectSource, "packageSnapshot.zipSourceDirectory");
  if (!path.isAbsolute(directory)) {
    throw fail("AUTOCUT_PACKAGE_SOURCE_UNAVAILABLE", "The package ZIP source directory must be absolute");
  }
  return directory;
}

/**
 * Build the immutable files and paths used by one trusted phased Auto-Cut run.
 * All source descriptors remain opaque; no Feishu cell is interpreted as a
 * path, command, or prompt.
 */
export async function prepareFeishuRunInputs({
  dataDirectory,
  task,
  run,
  origin,
  subjectVersion,
  packageSnapshot,
  controlledContext,
  // Resolves a VM video source to its acquisition receipt. The approval queue has already
  // downloaded and verified it; absent means no VM source is wired for this run.
  vmAcquisition,
  // How many runs of this record and stage already produced a ZIP (not counting this one):
  // the name carries it from the second on. 0 keeps the plain name.
  outputsBefore = 0,
}) {
  const workflowTemplate = assertPackageWorkflowExecutable(packageSnapshot?.workflowTemplate);
  const packageOptions = packageOptionsFor(workflowTemplate, subjectVersion);
  const root = path.resolve(text(dataDirectory, "dataDirectory"));
  const taskId = identifier(task?.id ?? origin?.taskId, "task.id");
  const runId = identifier(run?.runId ?? run?.id, "run.id");
  const { stageId, stage } = stageFor(origin, subjectVersion);
  const subjectKey = text(origin.subjectKey, "origin.subjectKey");
  const configVersion = origin.configVersion;
  if (!Number.isSafeInteger(configVersion) || configVersion < 1) {
    throw fail("AUTOCUT_RUN_INPUT_INVALID", "origin.configVersion is invalid", 400);
  }
  const eventId = text(origin.eventId, "origin.eventId");
  const baseToken = text(origin.baseToken, "origin.baseToken");
  const tableId = text(origin.tableId, "origin.tableId");
  const recordId = text(origin.recordId, "origin.recordId");
  const links = controlledContext?.documentLinks;
  if (!Array.isArray(links) || links.length === 0) {
    throw fail("document_link_missing", "Exactly one Feishu Docx or Wiki document link is required");
  }
  if (links.length !== 1) {
    throw fail("document_link_ambiguous", "Exactly one Feishu Docx or Wiki document link is required");
  }
  if (typeof controlledContext?.namingDisplayValue !== "string"
    || controlledContext.namingDisplayValue.trim() === "") {
    throw fail("naming_value_missing", "The naming field result is empty");
  }
  const naming = text(controlledContext.namingDisplayValue, "namingDisplayValue");
  if (controlledContext?.namingValueUnique !== true) {
    throw fail("naming_value_not_unique", "The naming field result is not proven unique");
  }
  const suffix = text(stage.nameSuffix ?? stage.name_suffix, "stage.nameSuffix");
  const artifactName = safeName(`${naming}${suffix}`, "artifactName", versionTag(outputsBefore));
  const jobRoot = path.join(root, "autocut-runs", taskId, runId);
  const draftsRoot = path.join(jobRoot, "drafts");
  await mkdir(draftsRoot, { recursive: true, mode: 0o700 });

  const packageDirectory = resolveFeishuPackageSourceDirectory(packageSnapshot, subjectVersion);
  let packageRoot;
  try {
    packageRoot = await realpath(packageDirectory);
    if (!(await stat(packageRoot)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw fail("AUTOCUT_PACKAGE_SOURCE_UNAVAILABLE", "The package ZIP source directory is unavailable");
  }
  const outputRoot = path.join(packageRoot, ".taskboard-autocut", taskId, runId);
  await mkdir(outputRoot, { recursive: true, mode: 0o700 });
  const packageZipPath = path.join(outputRoot, packageZipFilename(artifactName));
  const resultPath = path.join(jobRoot, "result.json");
  const manifestPath = path.join(jobRoot, "source-manifest.json");
  const executionInputPath = path.join(jobRoot, "execution_input.json");
  const manifestInput = {
    binding: {
      task_id: taskId,
      run_id: runId,
      subject_key: subjectKey,
      config_version: configVersion,
      stage_id: stageId,
      event_id: eventId,
    },
    record: {
      base_token: baseToken,
      table_id: tableId,
      record_id: recordId,
    },
    document: {
      field_id: text(subjectVersion?.documentField?.fieldId, "documentField.fieldId"),
      url: links[0],
      // The heading this round is written back under: frozen in the subject version, which only
      // carries it when the package declared it understands it (checked at activation).
      ...(isEditPackageTemplate(workflowTemplate) && stage.documentWriteback?.anchorText
        ? {
          writeback_anchor_text: text(stage.documentWriteback.anchorText, "stage.documentWriteback.anchorText"),
          // Where the package creates that heading when the document lacks it; absent when unset.
          ...(stage.documentWriteback.insertAfterText
            ? { writeback_insert_after_text: text(stage.documentWriteback.insertAfterText, "stage.documentWriteback.insertAfterText") }
            : {}),
        }
        : {}),
    },
    sources: {
      video: await videoSourceFor({ workflowTemplate, subjectVersion, stage, controlledContext,
        origin, taskId, runId, vmAcquisition }),
      review: reviewSourceToManifest({ workflowTemplate, stageId, source: stage.reviewSource ?? stage.review_source }),
      audio: (() => {
        const audio = stage.audio;
        if (!audio || typeof audio !== "object" || Array.isArray(audio)) throw fail("AUTOCUT_AUDIO_INVALID", "Stage audio configuration is invalid");
        const mode = text(audio.mode, "audio.mode");
        if (mode === "video_original") return { mode };
        if (mode !== "replace_original") throw fail("AUTOCUT_AUDIO_INVALID", "audio.mode is invalid");
        const tolerance = audio.durationToleranceSeconds ?? audio.duration_tolerance_seconds ?? 3;
        if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
          throw fail("AUTOCUT_AUDIO_INVALID", "audio.durationToleranceSeconds is invalid");
        }
        return {
          mode,
          duration_tolerance_seconds: tolerance,
          source: sourceToManifest(audio.source, "audio.source"),
        };
      })(),
    },
    ...(packageOptions === undefined ? {} : { package_options: packageOptions }),
    // Every edit-package draft run says which option started it: the subject's 修改初稿 option
    // (reviseTrigger) edits the latest draft from its editor's notes, any other trigger option
    // (待剪辑) cuts the draft again from the source. A subject without a reviseTrigger therefore
    // always sends "redo": without the field the package would read an existing draft's editor
    // notes and stop with no_editor_notes when that column is empty (2026-12-08). Lite never
    // takes the field; a run without a recorded option (older registrations) omits it.
    ...(stageId === "initial" && isEditPackageTemplate(workflowTemplate) && origin.afterOptionId
      ? {
        initial_trigger: stage.reviseTrigger?.optionId !== undefined
          && origin.afterOptionId === stage.reviseTrigger.optionId
          ? "revise"
          : "redo",
      }
      : {}),
  };
  const manifestOptions = { workflowTemplate };
  const created = createSourceManifest(manifestInput, manifestOptions);
  await writeSourceManifest(manifestPath, created.manifest, manifestOptions);
  await atomicJson(executionInputPath, { schema_version: 1, artifact_name: artifactName });
  return {
    manifestPath,
    manifestSha256: created.sha256,
    executionInputPath,
    resultPath,
    packageZipPath,
    artifactName,
    draftsRoot,
    stageDestinationPath: stage.artifactTargetPath ?? stage.artifact_target_path ?? null,
    attempt: run?.attempt ?? null,
    jobRoot,
  };
}
