import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { chmod, mkdir, open, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket as WebSocketClient, WebSocketServer } from "ws";

import {
  DEFAULT_PROJECT_ID,
  JIRA_PROJECT_ID,
  TASK_STATUSES,
  isTaskPriority,
  isTaskStatus,
} from "../shared/domain.mjs";
import { resolveCodexExecutable } from "../shared/codex-executable.mjs";
import { withoutTaskboardLauncherEnvironment } from "../shared/codex-environment.mjs";
import { normalizeWorkflowSnapshot } from "../shared/workflow-control-flow.mjs";
import { AiChatService } from "./ai-chat.mjs";
import { discoverAiCatalog, resolveAiWorkspace, resolveMappedAiWorkspace } from "./ai-chat-catalog.mjs";
import { decodeComposerReferenceKey } from "./composer-reference.mjs";
import { createCloudConfigStore } from "./cloud-config.mjs";
import { createFeishuPackageStore, PackageConfigError } from "./feishu-package-config.mjs";
import { createFeishuPackageApi } from "./feishu-package-api.mjs";
import { assertExecutablePackageWorkflow, packageInterfaceInputs } from "./feishu-package-identity.mjs";
import {
  PackageWorkflowError, isZipWorkflowTemplate, normalizePackageWorkflowTemplate, workflowTemplatesEqual,
} from "../shared/feishu-package-workflow.mjs";
import { createFeishuPackageWorkflowDrafts } from "./feishu-package-workflow-drafts.mjs";
import { createPackageBoardSettings } from "./package-board-settings.mjs";
import { readVmOverview } from "./vm-overview.mjs";
import { createLinkHealthMonitor, viewBridgeDeliveryIssues } from "./link-health.mjs";
import { createFeishuSubjectShareApi } from "./feishu-subject-share.mjs";
import {
  CloudProxyError,
  createCloudProxy,
  isLocalCompanionRoute,
} from "./cloud-proxy.mjs";
import { ApiError, TaskboardDatabase } from "./database.mjs";
import { createJiraConfigStore } from "./jira-config.mjs";
import { createJiraIntegration } from "./jira-integration.mjs";
import { ProjectSummaryService } from "./project-summary.mjs";
import { codexInvocation } from "../shared/codex-invocation.mjs";
import { createFeishuWorkflowStore, subjectProjectId } from "./feishu-workflow-store.mjs";
import { STAGE_IDS } from "./feishu-workflow-stages.mjs";
import { feishuStageTaskTitle, TASK_TITLE_MAX_LENGTH } from "./feishu-task-title.mjs";
import { createFeishuWorkflowApi } from "./feishu-workflow-api.mjs";
import { createResourceScheduler } from "./resource-scheduler.mjs";
import { createFeishuExecutionCoordinator } from "./feishu-execution-coordinator.mjs";
import { runLocalAutoCut } from "./autocut-local-runner.mjs";
import { normalizeAutoCutProgress } from "./autocut-progress.mjs";
import { ArtifactServiceError, createArtifactService } from "./artifact-service.mjs";
import { createArtifactUploadWorker } from "./upload-worker.mjs";
import { createFeishuWritebackWorker } from "./feishu-writeback-worker.mjs";
import { readCurrentControlledContext } from "./feishu-controlled-context-client.mjs";
import {
  CONTROLLED_CONTEXT_FIELDS,
  normalizeOptionalCourseName,
  normalizeOptionalSourceFolder,
} from "./feishu-controlled-context.mjs";
import { createFeishuDeliveryStore } from "./feishu-delivery-store.mjs";
import { canonicalCoursePathKey, deriveStageDestination, previewCoursePath } from "./feishu-course-path.mjs";
import { createWindowsCoursePathResolver } from "./feishu-course-path-resolver.mjs";
import {
  createFeishuDirectoryOperationStore,
  createFinalDirectoryEnsurer,
} from "./feishu-directory-operation.mjs";
import { prepareFeishuRunInputs, resolveFeishuPackageSourceDirectory } from "./feishu-run-inputs.mjs";
import { checkSourceRoot } from "./feishu-source-folder.mjs";
import { checkDeliveryRoot } from "./feishu-course-path.mjs";
import { canonicalJson } from "./feishu-source-manifest.mjs";
import { stageRegistrationOrigin } from "./feishu-deleted-event.mjs";
import { createVmApprovalStore } from "./vm-approval-store.mjs";
import { vmApprovalJobIdForTaskRun } from "./vm-approval-workflow.mjs";
import { createVmDownloadService } from "./vm-download-service.mjs";
import { requestVmRunSource } from "./vm-run-source.mjs";
import { selectRunsForReadyJob } from "./vm-source-resume.mjs";
import { createVmDownloadMetadata, createVmDownloadNotifier } from "./vm-download-notifier.mjs";
import { resolveVmDownloadConfig } from "./vm-download-config.mjs";
import { createVmCredentialStore } from "./vm-credential-store.mjs";
import { openVmLoginPage } from "./vm-login-page.mjs";
import { createVmPmoRuntime } from "./vm-pmo-runtime.mjs";
import { createVmPmoAiIntentRunner, validVmPmoAiModel } from "./vm-pmo-ai-intent.mjs";
import { defaultVmPmoAiToolDir, resolveVmPmoAiTimeoutMs } from "./vm-pmo-ai-session.mjs";
import { createVmPmoQaReviewRunner } from "./vm-pmo-qa-review.mjs";
import { createAiProviderStore } from "./ai-provider-store.mjs";
import { createLocalAccountStore } from "./local-account-store.mjs";
import {validateVmPmoManualRevision} from "./vm-pmo-manual-revision.mjs";
import { describeBlockedFeishuTask } from "./blocked-notification.mjs";
import { createFeishuVmMp4Adapter } from "./vm-mp4-feishu-adapter.mjs";
import { createFeishuApiContext } from "../../src/feishu-api.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);
const JSON_BODY_LIMIT = 1024 * 1024;
const PROJECT_README_BODY_LIMIT = 3 * 1024 * 1024;
const ATTACHMENT_BODY_LIMIT = 25 * 1024 * 1024;
const ARTIFACT_MAX_BYTES = 20 * 1024 * 1024 * 1024;
const AI_CHAT_TURN_BODY_LIMIT = 25 * 1024 * 1024;
const AI_CHAT_ATTACHMENT_LIMIT = 10;
const AUTOCUT_RESULT_MAX_BYTES = 1024 * 1024;
const AUTOCUT_ARTIFACT_REPORT_TIMEOUT_MS = 5 * 60 * 1000;
const AI_CHAT_SKILL_MARKER = "\uFFFC";
const HOST_RUNTIME_TTL_MS = 3_000;
const CODEX_PLAN_TAIL_BYTES = 16 * 1024 * 1024;
const INLINE_ATTACHMENT_TYPES = new Set([
  "application/pdf",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/plain",
]);
const PROJECT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const FEISHU_PREVIEW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const SAFE_FEISHU_SYNC_ERROR_CODES = new Set([
  "BASE_NOT_FOUND",
  "FIELD_NOT_FOUND",
  "FIELD_TYPE_INVALID",
  "FEISHU_METADATA_INVALID_RESPONSE",
  "FEISHU_METADATA_READ_FAILED",
  "FEISHU_METADATA_UNAVAILABLE",
  "FEISHU_TABLE_NOT_FOUND",
  "INVALID_FIELD",
  "WORKFLOW_CONFIG_VERSION_MISMATCH",
  "WORKFLOW_PACKAGE_ALIAS_UNBOUND",
  "WORKFLOW_SUBJECT_NOT_FOUND",
  "WORKFLOW_SYNC_UNAVAILABLE",
]);
const SAFE_FEISHU_PREVIEW_ERRORS = new Map([
  ["INVALID_BASE_LINK", { status: 400, message: "请输入有效的飞书多维表格或知识库链接" }],
  ["FEISHU_WIKI_NOT_BASE", { status: 400, message: "该知识库链接不是多维表格" }],
  ["FEISHU_TABLE_NOT_FOUND", { status: 400, message: "链接中的子表不存在" }],
  ["FEISHU_METADATA_UNAVAILABLE", { status: 503, message: "飞书多维表格读取服务尚未配置" }],
  ["FEISHU_METADATA_CLIENT_INVALID", { status: 502, message: "飞书多维表格读取服务不可用" }],
  ["FEISHU_METADATA_INVALID_RESPONSE", { status: 502, message: "飞书返回了无法识别的多维表格信息" }],
  ["FEISHU_METADATA_READ_FAILED", { status: 502, message: "无法读取飞书多维表格，请检查应用权限" }],
]);
const SAFE_FEISHU_SUBSCRIPTION_ERRORS = new Map([
  ["INVALID_BASE_TOKEN", { status: 400, message: "飞书多维表格标识无效" }],
  ["FEISHU_SUBSCRIPTION_UNAVAILABLE", { status: 503, message: "飞书事件订阅服务不可用" }],
  ["FEISHU_SUBSCRIPTION_READ_FAILED", { status: 502, message: "无法读取飞书事件订阅状态，请检查应用权限" }],
  ["FEISHU_SUBSCRIPTION_RATE_LIMITED", { status: 429, message: "飞书订阅状态查询过于频繁，请稍后自动重试" }],
  ["FEISHU_SUBSCRIPTION_MUTATION_FAILED", { status: 502, message: "无法更新飞书事件订阅，请检查应用权限" }],
  ["FEISHU_SUBSCRIPTION_VERIFY_FAILED", { status: 502, message: "飞书事件订阅状态未能确认，请刷新后重试" }],
  ["FEISHU_SUBSCRIPTION_INVALID_RESPONSE", { status: 502, message: "飞书返回了无法识别的订阅状态" }],
]);
const BRIDGE_DIAGNOSTIC_PATH_PATTERN = /^bases\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const BRIDGE_DIAGNOSTIC_MESSAGES = new Map([
  ["BASE_NOT_FOUND", "The configured Base is not available in Feishu"],
  ["BASE_NAME_MISMATCH", "The configured Base name no longer matches Feishu metadata"],
  ["TABLE_NOT_FOUND", "The configured subject table is not present in this Base"],
  ["TABLE_NAME_MISMATCH", "The configured subject table name no longer matches Feishu metadata"],
  ["FIELD_NOT_FOUND", "A configured field is not present in the live subject table"],
  ["FIELD_TYPE_INVALID", "A configured field has an incompatible type in the live subject table"],
  ["FIELD_NAME_MISMATCH", "A configured field name no longer matches the live subject table"],
  ["OPTION_NOT_FOUND", "A configured trigger option is not present in the live subject table"],
  ["OPTION_AMBIGUOUS", "A configured trigger option is ambiguous in the live subject table"],
  ["INVALID_FIELD", "A configured workflow field or stage trigger no longer matches the live subject table"],
  ["FEISHU_METADATA_UNAVAILABLE", "Live Feishu metadata could not be verified"],
  ["FEISHU_METADATA_INVALID_RESPONSE", "Live Feishu metadata could not be safely interpreted"],
  ["PACKAGE_ALIAS_UNAVAILABLE", "The Auto-Cut package alias is not configured for the Bridge"],
  ["PACKAGE_WORKSPACE_PATH_UNBOUND", "The Bridge Auto-Cut package workspace is not bound on this machine"],
  ["ARTIFACT_SOURCE_PATH_UNBOUND", "The ZIP artifact source path is not bound on this machine"],
  ["UPLOAD_TARGET_PATH_UNBOUND", "The upload target path is not bound on this machine"],
]);
const PROJECT_BOARD_DISPLAY_SETTINGS_KEY_PREFIX = "taskboard.project-board-display-settings.v3.";
const TRUSTED_EMBED_ORIGINS = new Set(["app://-"]);
const TRUSTED_ORIGINS_ENV = "CODEX_TASKBOARD_TRUSTED_ORIGINS";
const CODEX_AGENT_ACTOR = {
  type: "agent",
  id: "codex-agent",
  name: "Codex Agent",
  avatarUrl: null,
};
const CONTENT_TYPES = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

function bridgeShareDiagnosticContext(configuration) {
  const aliases = new Set();
  const paths = new Set();
  for (const base of Array.isArray(configuration?.bases) ? configuration.bases : []) {
    const basePath = `bases.${base.baseToken}`;
    paths.add(basePath);
    for (const subject of Array.isArray(base.subjects) ? base.subjects : []) {
      const subjectPath = `${basePath}.subjects.${subject.tableId}`;
      for (const suffix of [
        "", ".fields", ".trigger.fieldId", ".trigger.fieldName", ".trigger.optionId", ".trigger.startValue",
        ".title.fieldId", ".title.fieldName", ".subjectCode.fieldId", ".subjectCode.fieldName",
        ".packageRoute", ".upload.artifactSourcePath", ".upload.targetPath",
      ]) paths.add(`${subjectPath}${suffix}`);
      for (const fieldName of ["statusField", "reviewStatusField", "documentField", "namingField"]) {
        const field = subject[fieldName];
        if (!field || typeof field !== "object") continue;
        paths.add(`${subjectPath}.${fieldName}.fieldId`);
        paths.add(`${subjectPath}.${fieldName}.fieldName`);
      }
      if (subject.statusField && typeof subject.statusField === "object") {
        paths.add(`${subjectPath}.statusField.options`);
      }
      if (subject.reviewStatusField && typeof subject.reviewStatusField === "object") {
        paths.add(`${subjectPath}.reviewStatusField.options`);
      }
      if (subject.stages && typeof subject.stages === "object") {
        paths.add(`${subjectPath}.stages`);
      }
      for (const stageId of STAGE_IDS) {
        const stage = subject.stages?.[stageId];
        if (!stage || typeof stage !== "object") continue;
        if (stage.trigger && typeof stage.trigger === "object") {
          paths.add(`${subjectPath}.stages.${stageId}.trigger.fieldId`);
          paths.add(`${subjectPath}.stages.${stageId}.trigger.fieldName`);
          paths.add(`${subjectPath}.stages.${stageId}.trigger.optionId`);
        }
        if (stage.videoSource?.kind === "base_attachment") {
          paths.add(`${subjectPath}.stages.${stageId}.videoSource.fieldId`);
        }
        if (stage.audio?.mode === "replace_original" && stage.audio.source?.kind === "base_attachment") {
          paths.add(`${subjectPath}.stages.${stageId}.audio.source.fieldId`);
        }
      }
      if (typeof subject.packageRoute?.packageAlias === "string") {
        aliases.add(subject.packageRoute.packageAlias);
      }
      for (const alias of Object.values(subject.packageRoute?.branchMap ?? {})) {
        if (typeof alias === "string") aliases.add(alias);
      }
    }
  }
  return { aliases, paths };
}

function copyDefinedFields(value, keys) {
  const result = {};
  for (const key of keys) {
    if (value?.[key] !== undefined) result[key] = structuredClone(value[key]);
  }
  return result;
}

function hasExplicitPhasedShape(subject) {
  if (!subject || typeof subject !== "object" || Array.isArray(subject)) return false;
  return ["statusField", "reviewStatusField", "documentField", "namingField", "stages"]
    .some((key) => subject[key] !== undefined && subject[key] !== null);
}

function bridgeShareSourceSubjects(configuration) {
  const subjects = new Map();
  for (const base of Array.isArray(configuration?.bases) ? configuration.bases : []) {
    for (const subject of Array.isArray(base?.subjects) ? base.subjects : []) {
      if (!subject || typeof subject !== "object" || Array.isArray(subject)) continue;
      const key = typeof subject.subjectKey === "string" && subject.subjectKey.trim() !== ""
        ? subject.subjectKey
        : typeof base?.baseToken === "string" && typeof subject.tableId === "string"
          ? `${base.baseToken}:${subject.tableId}`
          : null;
      if (key) subjects.set(key, subject);
    }
  }
  return subjects;
}

function safeBridgeUpload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return {
    ...structuredClone(value),
    // These bindings belong to the local Taskboard machine and must never
    // cross the Bridge/share boundary, even when an older import file carries
    // them explicitly.
    artifactSourcePath: null,
    targetPath: null,
  };
}

function safeBridgeStages(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([stageId, stage]) => {
    if (!stage || typeof stage !== "object" || Array.isArray(stage)) return [stageId, stage];
    const portableStage = structuredClone(stage);
    delete portableStage.artifact_target_path;
    portableStage.artifactTargetPath = null;
    return [stageId, portableStage];
  }));
}

function courseNamingFieldForBridge(subject) {
  const fieldId = subject?.delivery?.version === 1
    && subject.delivery.courseNaming?.mode === "field"
    ? subject.delivery.courseNaming.fieldId
    : null;
  if (typeof fieldId !== "string" || fieldId.trim() === "") return null;
  const matches = (subject?.metadata?.fields ?? []).filter((field) => field?.fieldId === fieldId);
  if (matches.length !== 1) return null;
  const field = matches[0];
  return {
    fieldId: field.fieldId,
    fieldName: field.fieldName,
    type: field.type,
    uiType: field.uiType,
  };
}

function namingFieldForBridge(subject) {
  if (!subject?.namingField) return null;
  const matches = (subject?.metadata?.fields ?? []).filter(
    (field) => field?.fieldId === subject.namingField.fieldId,
  );
  const field = matches.length === 1 ? matches[0] : null;
  const type = typeof field?.type === "string" && /^\d+$/u.test(field.type.trim())
    ? Number(field.type) : field?.type;
  const uiType = typeof field?.uiType === "string"
    ? field.uiType.replace(/[\s_-]/gu, "").toLowerCase() : null;
  const kind = type === 1 && (uiType === null || uiType === "text") ? "text"
    : type === 20 && (uiType === null || uiType === "formula") ? "formula"
      : "unknown";
  return { ...structuredClone(subject.namingField), kind };
}

function bridgeShareInspectionConfiguration(configuration, sourceConfiguration = null) {
  const workflowKeys = ["schemaVersion", "configVersion", "createdAt", "updatedAt"];
  const baseKeys = ["baseToken", "baseName", "sourceUrlLabel", "metadataRefreshedAt"];
  const subjectKeys = [
    "subjectKey", "baseToken", "baseName", "tableId", "tableName", "displayEnabled",
    "lifecycle", "configVersion", "createdAt", "updatedAt", "trigger", "title",
    "execution", "packageRoute", "upload", "statusField", "reviewStatusField", "documentField",
    "namingField", "stages",
  ];
  const sourceSubjects = bridgeShareSourceSubjects(sourceConfiguration);
  return {
    ...copyDefinedFields(configuration, workflowKeys),
    bases: (configuration?.bases ?? []).map((base) => ({
      ...copyDefinedFields(base, baseKeys),
      subjects: (base?.subjects ?? []).map((subject) => {
        const source = sourceSubjects.get(subject?.subjectKey);
        const selected = source && !hasExplicitPhasedShape(source)
          ? {
            ...Object.fromEntries(Object.entries(subject ?? {}).filter(([key]) => (
              !["statusField", "reviewStatusField", "documentField", "namingField", "stages"].includes(key)
            ))),
            ...copyDefinedFields(source, ["trigger", "title", "execution", "packageRoute", "upload"]),
          }
          : subject;
        const result = copyDefinedFields(selected, subjectKeys);
        if (Object.hasOwn(result, "upload")) result.upload = safeBridgeUpload(result.upload);
        if (Object.hasOwn(result, "stages")) result.stages = safeBridgeStages(result.stages);
        return result;
      }),
    })),
  };
}

function normalizeBridgeShareDiagnostics(value, configuration) {
  if (!Array.isArray(value)) {
    throw new ApiError(502, "FEISHU_WORKFLOW_SHARE_IMPORT_FAILED", "Feishu workflow share inspection failed");
  }
  const context = bridgeShareDiagnosticContext(configuration);
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)
      || !BRIDGE_DIAGNOSTIC_MESSAGES.has(entry.code)
      || !["info", "warning", "error"].includes(entry.severity)
      || typeof entry.message !== "string" || entry.message.trim() === "") {
      throw new ApiError(502, "FEISHU_WORKFLOW_SHARE_IMPORT_FAILED", "Feishu workflow share inspection failed");
    }
    const diagnostic = {
      code: entry.code,
      severity: entry.severity,
      message: BRIDGE_DIAGNOSTIC_MESSAGES.get(entry.code)
        ?? "Feishu Bridge reported a workflow configuration problem",
    };
    if (typeof entry.path === "string"
      && BRIDGE_DIAGNOSTIC_PATH_PATTERN.test(entry.path)
      && context.paths.has(entry.path)) {
      diagnostic.path = entry.path;
    }
    if (typeof entry.alias === "string"
      && entry.alias.trim() !== ""
      && !/^[./\\]/u.test(entry.alias)
      && !/[\u0000-\u001f\u007f"'`:$<>|]/u.test(entry.alias)
      && context.aliases.has(entry.alias)) {
      diagnostic.alias = entry.alias.trim();
    }
    return diagnostic;
  });
}

function safeFeishuSyncErrorCode(value) {
  return typeof value === "string" && SAFE_FEISHU_SYNC_ERROR_CODES.has(value)
    ? value
    : "FEISHU_WORKFLOW_SYNC_FAILED";
}

function feishuPreviewError(payload) {
  const code = payload?.error?.code;
  const safe = typeof code === "string" ? SAFE_FEISHU_PREVIEW_ERRORS.get(code) : null;
  return safe
    ? new ApiError(safe.status, code, safe.message)
    : new ApiError(502, "FEISHU_METADATA_READ_FAILED", "Feishu Base metadata preview failed");
}

function feishuSubscriptionError(payload) {
  const code = payload?.error?.code;
  const safe = typeof code === "string" ? SAFE_FEISHU_SUBSCRIPTION_ERRORS.get(code) : null;
  return safe
    ? new ApiError(safe.status, code, safe.message)
    : new ApiError(502, "FEISHU_SUBSCRIPTION_READ_FAILED", "Feishu Base subscription request failed");
}

function isFeishuPreviewText(value) {
  return typeof value === "string"
    && value.trim() !== ""
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function isFeishuPreviewId(value) {
  return typeof value === "string" && FEISHU_PREVIEW_ID_PATTERN.test(value.trim());
}

function normalizeFeishuPreviewFieldType(value) {
  if (value === null) return null;
  if (Number.isInteger(value)) return value;
  if (isFeishuPreviewText(value)) return value.trim();
  return undefined;
}

function normalizeFeishuPreviewPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || !isFeishuPreviewId(value.baseToken)
    || !isFeishuPreviewText(value.baseName)
    || !Array.isArray(value.tables)) return null;

  const metadataRefreshedAt = value.metadataRefreshedAt ?? null;
  if (metadataRefreshedAt !== null
    && (!Number.isSafeInteger(metadataRefreshedAt) || metadataRefreshedAt < 0)) return null;

  const tableIds = new Set();
  const tables = [];
  for (const table of value.tables) {
    if (!table || typeof table !== "object" || Array.isArray(table)
      || !isFeishuPreviewId(table.tableId)
      || !isFeishuPreviewText(table.tableName)
      || !Array.isArray(table.fields)) return null;
    const tableId = table.tableId.trim();
    if (tableIds.has(tableId)) return null;
    tableIds.add(tableId);

    const fieldIds = new Set();
    const fields = [];
    for (const field of table.fields) {
      if (!field || typeof field !== "object" || Array.isArray(field)
        || !isFeishuPreviewId(field.fieldId)
        || !isFeishuPreviewText(field.fieldName)
        || !Object.hasOwn(field, "type")
        || !Object.hasOwn(field, "uiType")
        || !Array.isArray(field.options)) return null;
      const fieldId = field.fieldId.trim();
      if (fieldIds.has(fieldId)) return null;
      fieldIds.add(fieldId);
      const type = normalizeFeishuPreviewFieldType(field.type);
      const uiType = field.uiType === null
        ? null
        : isFeishuPreviewText(field.uiType) ? field.uiType.trim() : undefined;
      if (type === undefined || uiType === undefined) return null;

      const optionIds = new Set();
      const options = [];
      for (const option of field.options) {
        if (!option || typeof option !== "object" || Array.isArray(option)
          || !isFeishuPreviewId(option.id)
          || !isFeishuPreviewText(option.name)
          || (option.color !== undefined && !Number.isInteger(option.color))) return null;
        const optionId = option.id.trim();
        if (optionIds.has(optionId)) return null;
        optionIds.add(optionId);
        const normalized = { id: optionId, name: option.name.trim() };
        if (option.color !== undefined) normalized.color = option.color;
        options.push(normalized);
      }
      fields.push({
        fieldId,
        fieldName: field.fieldName.trim(),
        type,
        uiType,
        options,
      });
    }
    tables.push({ tableId, tableName: table.tableName.trim(), fields });
  }

  return {
    baseToken: value.baseToken.trim(),
    baseName: value.baseName.trim(),
    metadataRefreshedAt,
    tables,
  };
}

function sendJson(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  response.end(body);
}

function sendEmpty(response, status, headers = {}) {
  response.writeHead(status, { "cache-control": "no-store", ...headers });
  response.end();
}

function toFetchRequest(request) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const init = { method: request.method, headers };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = Readable.toWeb(request);
    init.duplex = "half";
  }
  return new Request(`http://127.0.0.1${request.url}`, init);
}

async function sendFetchResponse(response, upstream) {
  response.statusCode = upstream.status;
  response.statusMessage = upstream.statusText;
  for (const [name, value] of upstream.headers) {
    if (
      name === "connection"
      || name === "content-encoding"
      || name === "content-length"
      || name === "set-cookie"
      || name === "transfer-encoding"
    ) {
      continue;
    }
    response.setHeader(name, value);
  }
  const cookies = upstream.headers.getSetCookie?.() ?? [];
  if (cookies.length > 0) response.setHeader("set-cookie", cookies);
  if (!upstream.body) {
    response.end();
    return;
  }
  await new Promise((resolve, reject) => {
    const body = Readable.fromWeb(upstream.body);
    body.once("error", reject);
    response.once("finish", resolve);
    body.pipe(response);
  });
}

function normalizeHostname(hostname) {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

function isLoopbackHostname(hostname) {
  const host = normalizeHostname(hostname);
  return host === "localhost" || host === "::1" || (isIP(host) === 4 && host.split(".")[0] === "127");
}

function isTrustedNetworkHost(hostname) {
  const host = normalizeHostname(hostname);
  if (host === "localhost" || host === "::1" || host.endsWith(".local")) return true;
  if (isIP(host) === 4) {
    const octets = host.split(".").map(Number);
    return octets[0] === 127
      || octets[0] === 10
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168)
      || (octets[0] === 169 && octets[1] === 254);
  }
  if (isIP(host) === 6) {
    return host.startsWith("fc")
      || host.startsWith("fd")
      || /^fe[89ab]/.test(host);
  }
  return false;
}

function parseTrustedOrigins(value) {
  if (value === undefined) return new Set();
  const configured = String(value).trim();
  if (!configured) {
    throw new Error(`${TRUSTED_ORIGINS_ENV} must not be empty when configured`);
  }

  const origins = new Set();
  for (const rawOrigin of configured.split(",")) {
    const origin = rawOrigin.trim();
    if (!origin || origin.includes("*")) {
      throw new Error(`${TRUSTED_ORIGINS_ENV} must be a comma-separated list of exact HTTPS origins`);
    }
    let url;
    try {
      url = new URL(origin);
    } catch {
      throw new Error(`${TRUSTED_ORIGINS_ENV} must contain valid HTTPS origins`);
    }
    if (
      url.protocol !== "https:"
      || url.username
      || url.password
      || url.pathname !== "/"
      || url.search
      || url.hash
    ) {
      throw new Error(`${TRUSTED_ORIGINS_ENV} must contain exact HTTPS origins without paths, queries, fragments, or credentials`);
    }
    if (origins.has(url.origin)) {
      throw new Error(`${TRUSTED_ORIGINS_ENV} must not contain duplicate origins`);
    }
    origins.add(url.origin);
  }
  return origins;
}

function parseRequestHost(value) {
  if (typeof value !== "string" || !value || value !== value.trim()) {
    throw new ApiError(403, "INVALID_HOST", "Request Host must be local, private, or explicitly trusted");
  }
  let url;
  try {
    url = new URL(`https://${value}`);
  } catch {
    throw new ApiError(403, "INVALID_HOST", "Request Host must be local, private, or explicitly trusted");
  }
  if (
    url.username
    || url.password
    || url.pathname !== "/"
    || url.search
    || url.hash
    || !url.hostname
  ) {
    throw new ApiError(403, "INVALID_HOST", "Request Host must be local, private, or explicitly trusted");
  }
  return { hostname: url.hostname, httpsOrigin: url.origin };
}

function assertTrustedNetworkRequest(request, allowOpaqueOrigin = false, trustedOrigins = new Set()) {
  const host = parseRequestHost(request.headers.host);
  const trustedNetworkHost = isTrustedNetworkHost(host.hostname);
  const configuredTrustedHost = !trustedNetworkHost && trustedOrigins.has(host.httpsOrigin);
  if (!trustedNetworkHost && !configuredTrustedHost) {
    throw new ApiError(403, "INVALID_HOST", "Request Host must be local, private, or explicitly trusted");
  }

  const origin = request.headers.origin;
  const configuredTrustedOrigin = trustedOrigins.has(origin);
  if (origin && !configuredTrustedOrigin && !TRUSTED_EMBED_ORIGINS.has(origin)) {
    if (!(allowOpaqueOrigin && origin === "null")) {
      let originHost;
      try {
        originHost = new URL(origin).hostname;
      } catch {
        throw new ApiError(403, "INVALID_ORIGIN", "Request Origin must be local or private");
      }
      if (!isTrustedNetworkHost(originHost)) {
        throw new ApiError(403, "INVALID_ORIGIN", "Request Origin must be local or private");
      }
    }
  }
  return configuredTrustedHost || configuredTrustedOrigin;
}

function assertLoopbackRequest(request) {
  const address = request.socket.remoteAddress;
  if (
    address !== "127.0.0.1"
    && address !== "::1"
    && address !== "::ffff:127.0.0.1"
  ) {
    throw new ApiError(403, "LOCAL_ONLY", "This endpoint is only available on this device");
  }
}

function assertPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "INVALID_BODY", "Request body must be a JSON object");
  }
}

function assertAllowedKeys(value, allowed) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new ApiError(400, "UNKNOWN_FIELD", `Unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
  }
}

function assertAllowedQuery(searchParams, allowed, routeLabel) {
  for (const key of searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", `${routeLabel} does not accept query parameter '${key}'`);
    }
    if (searchParams.getAll(key).length !== 1) {
      throw new ApiError(400, "INVALID_QUERY_PARAMETER", `Query parameter '${key}' cannot be repeated`);
    }
  }
}

function assertNoQuery(searchParams, routeLabel) {
  assertAllowedQuery(searchParams, new Set(), routeLabel);
}

function parseAfterCursor(searchParams, routeLabel) {
  assertAllowedQuery(searchParams, new Set(["after"]), routeLabel);
  const value = searchParams.get("after");
  if (value === null) return null;
  const revision = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(revision)) {
    throw new ApiError(400, "INVALID_CURSOR", "Cursor must be a non-negative integer revision");
  }
  return { value, revision };
}

function nextCursor(items, after) {
  if (items.length === 0) return after?.value ?? "0";
  return String(items.reduce(
    (revision, item) => Math.max(revision, item.changeRevision),
    0,
  ));
}

function decodeRouteSegment(value, name) {
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new ApiError(400, "INVALID_PATH", `${name} contains invalid encoding`);
  }
  if (!decoded || decoded.length > 256 || decoded.includes("\0")) {
    throw new ApiError(400, "INVALID_PATH", `${name} is invalid`);
  }
  return decoded;
}

function isLoopbackAddress(value) {
  if (typeof value !== "string") return false;
  const address = value.toLowerCase().split("%", 1)[0];
  return address === "::1"
    || address === "127.0.0.1"
    || address.startsWith("127.")
    || address === "::ffff:127.0.0.1"
    || address.startsWith("::ffff:127.");
}

function assertAiLoopbackRequest(request) {
  if (!isLoopbackAddress(request.socket.remoteAddress)) {
    throw new ApiError(403, "LOCAL_AI_LOOPBACK_REQUIRED", "Local AI routes are only available from this device");
  }
}

function hasMatchingSecret(expected, supplied) {
  if (typeof expected !== "string" || expected.length === 0
    || typeof supplied !== "string" || supplied.length === 0) return false;
  const expectedBytes = Buffer.from(expected, "utf8");
  const suppliedBytes = Buffer.from(supplied, "utf8");
  return expectedBytes.length === suppliedBytes.length
    && timingSafeEqual(expectedBytes, suppliedBytes);
}

function assertFeishuBridgeRequest(request, expectedSecret) {
  assertAiLoopbackRequest(request);
  if (typeof expectedSecret !== "string" || expectedSecret.length === 0) {
    throw new ApiError(
      503,
      "FEISHU_BRIDGE_SECRET_NOT_CONFIGURED",
      "The local Feishu Bridge secret is not configured",
    );
  }
  if (request.headers["x-taskboard-client"] !== "feishu-bridge"
    || !hasMatchingSecret(expectedSecret, request.headers["x-feishu-bridge-secret"])) {
    throw new ApiError(403, "FEISHU_BRIDGE_AUTH_FAILED", "Feishu Bridge authentication failed");
  }
}

function stringField(value, name, { required = false, nullable = false, maxLength }) {
  if (value === undefined) {
    if (required) {
      throw new ApiError(400, "INVALID_FIELD", `'${name}' is required`);
    }
    return undefined;
  }
  if (nullable && value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' must be a string${nullable ? " or null" : ""}`);
  }
  const normalized = value.trim();
  if (required && normalized.length === 0) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' cannot be empty`);
  }
  if (normalized.length > maxLength) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' cannot exceed ${maxLength} characters`);
  }
  return normalized;
}

function pathField(value, name) {
  const normalized = stringField(value, name, { nullable: true, maxLength: 4096 });
  if (normalized === "") {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' cannot be empty`);
  }
  if (normalized?.includes("\0")) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' cannot contain null bytes`);
  }
  return normalized;
}

function parseDueDate(value, name = "dueDate") {
  const date = stringField(value, name, { nullable: true, maxLength: 10 });
  if (date !== null && date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' must use YYYY-MM-DD`);
  }
  return date;
}

function parseDevelopmentContext(value) {
  if (value === null) return null;
  assertPlainObject(value);
  if (value.type === "branch") {
    assertAllowedKeys(value, new Set(["type", "branch"]));
    return {
      type: "branch",
      branch: stringField(value.branch, "developmentContext.branch", { required: true, maxLength: 512 }),
    };
  }
  if (value.type === "worktree") {
    assertAllowedKeys(value, new Set(["type", "path", "branch"]));
    const worktreePath = stringField(value.path, "developmentContext.path", { required: true, maxLength: 4096 });
    if (worktreePath.includes("\0")) {
      throw new ApiError(400, "INVALID_FIELD", "'developmentContext.path' cannot contain null bytes");
    }
    return {
      type: "worktree",
      path: worktreePath,
      branch: stringField(value.branch ?? null, "developmentContext.branch", { nullable: true, maxLength: 512 }),
    };
  }
  throw new ApiError(400, "INVALID_FIELD", "'developmentContext.type' must be branch or worktree");
}

function parseRecurrence(value) {
  if (value === null) return null;
  assertPlainObject(value);
  assertAllowedKeys(value, new Set(["interval", "unit"]));
  if (!Number.isSafeInteger(value.interval) || value.interval < 1 || value.interval > 365) {
    throw new ApiError(400, "INVALID_FIELD", "'recurrence.interval' must be an integer from 1 to 365");
  }
  if (!["day", "week", "month", "year"].includes(value.unit)) {
    throw new ApiError(400, "INVALID_FIELD", "'recurrence.unit' must be day, week, month, or year");
  }
  return { interval: value.interval, unit: value.unit };
}

function parseVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ApiError(400, "INVALID_FIELD", "'version' must be a positive integer");
  }
  return value;
}

function parseAutoCutRetry(value) {
  assertPlainObject(value);
  assertAllowedKeys(value, new Set(["version", "runConsent"]));
  const version = parseVersion(value.version);
  if (value.runConsent === undefined) return { version, autoCutRunConsent: null };

  assertPlainObject(value.runConsent);
  assertAllowedKeys(value.runConsent, new Set([
    "allowVideoAudioAsr",
    "allowConfiguredLocalOutput",
  ]));
  for (const key of ["allowVideoAudioAsr", "allowConfiguredLocalOutput"]) {
    if (value.runConsent[key] !== true) {
      throw new ApiError(400, "INVALID_FIELD", `'runConsent.${key}' must be true`);
    }
  }
  return {
    version,
    autoCutRunConsent: Object.freeze({
      allowVideoAudioAsr: true,
      allowConfiguredLocalOutput: true,
    }),
  };
}

function parseVmPmoRetry(value) {
  assertPlainObject(value);
  assertAllowedKeys(value, new Set(["version", "runConsent"]));
  const version = parseVersion(value.version);
  assertPlainObject(value.runConsent);
  assertAllowedKeys(value.runConsent, new Set(["allowVideoAudioAsr", "allowConfiguredLocalOutput"]));
  for (const key of ["allowVideoAudioAsr", "allowConfiguredLocalOutput"]) {
    if (value.runConsent[key] !== true) {
      throw new ApiError(400, "INVALID_FIELD", `'runConsent.${key}' must be true`);
    }
  }
  return { version, runConsent: {allowVideoAudioAsr:true,allowConfiguredLocalOutput:true} };
}

function parseVmPmoWritebackRetry(value) {
  assertPlainObject(value);
  assertAllowedKeys(value, new Set(["version"]));
  return {version: parseVersion(value.version)};
}

function parseVmPmoManualRevision(value) {
  assertPlainObject(value);
  assertAllowedKeys(value,new Set(["version","runConsent","manualRevision"]));
  const version=parseVersion(value.version);
  assertPlainObject(value.runConsent);
  assertAllowedKeys(value.runConsent,new Set(["allowSourceVideo","allowLocalPlanning"]));
  if (value.runConsent.allowSourceVideo !== true || value.runConsent.allowLocalPlanning !== true)
    throw new ApiError(400,"INVALID_FIELD","Explicit source and local planning consent is required");
  let manualRevision;
  try {manualRevision=validateVmPmoManualRevision(value.manualRevision);}
  catch {throw new ApiError(400,"VM_PMO_REVISION_INVALID","VM_PMO_REVISION_INVALID");}
  return {version,runConsent:{allowSourceVideo:true,allowLocalPlanning:true},manualRevision};
}

function parseWorkflowVersion(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ApiError(400, "INVALID_FIELD", "'version' must be a non-negative integer");
  }
  return value;
}

function parseWorkflowWorkspace(value) {
  assertPlainObject(value);
  assertAllowedKeys(value, new Set(["version", "tabs", "activeWorkflowId", "snapshots"]));
  if (value.version !== 1) {
    throw new ApiError(400, "INVALID_FIELD", "'workspace.version' must be 1");
  }
  if (!Array.isArray(value.tabs) || value.tabs.length === 0 || value.tabs.length > 100) {
    throw new ApiError(400, "INVALID_FIELD", "'workspace.tabs' must contain 1 to 100 workflows");
  }
  const tabs = value.tabs.map((tab, index) => {
    assertPlainObject(tab);
    assertAllowedKeys(tab, new Set(["id", "name"]));
    return {
      id: stringField(tab.id, `workspace.tabs[${index}].id`, { required: true, maxLength: 128 }),
      name: stringField(tab.name, `workspace.tabs[${index}].name`, { required: true, maxLength: 120 }),
    };
  });
  if (new Set(tabs.map((tab) => tab.id)).size !== tabs.length) {
    throw new ApiError(400, "INVALID_FIELD", "'workspace.tabs' ids must be unique");
  }
  const activeWorkflowId = stringField(value.activeWorkflowId, "workspace.activeWorkflowId", {
    required: true,
    maxLength: 128,
  });
  if (!tabs.some((tab) => tab.id === activeWorkflowId)) {
    throw new ApiError(400, "INVALID_FIELD", "'workspace.activeWorkflowId' must reference a workflow tab");
  }
  assertPlainObject(value.snapshots);
  const snapshots = Object.create(null);
  for (const tab of tabs) {
    const snapshot = value.snapshots[tab.id];
    assertPlainObject(snapshot);
    assertAllowedKeys(snapshot, new Set(["nodes", "edges", "flow", "selectedNodeId"]));
    if (!Array.isArray(snapshot.nodes) || snapshot.nodes.length > 10_000) {
      throw new ApiError(400, "INVALID_FIELD", `'workspace.snapshots.${tab.id}.nodes' must be an array`);
    }
    if (snapshot.flow === undefined && (!Array.isArray(snapshot.edges) || snapshot.edges.length > 20_000)) {
      throw new ApiError(400, "INVALID_FIELD", `'workspace.snapshots.${tab.id}.edges' must be an array`);
    }
    if (snapshot.flow !== undefined && snapshot.edges !== undefined) {
      throw new ApiError(400, "INVALID_FIELD", `'workspace.snapshots.${tab.id}' cannot contain both 'flow' and 'edges'`);
    }
    const selectedNodeId = stringField(
      snapshot.selectedNodeId ?? null,
      `workspace.snapshots.${tab.id}.selectedNodeId`,
      { nullable: true, maxLength: 256 },
    );
    try {
      snapshots[tab.id] = normalizeWorkflowSnapshot({
        nodes: snapshot.nodes,
        edges: snapshot.edges,
        flow: snapshot.flow,
        selectedNodeId,
      });
    } catch (error) {
      throw new ApiError(
        400,
        "INVALID_FIELD",
        `'workspace.snapshots.${tab.id}' is not a valid workflow: ${error.message}`,
      );
    }
  }
  return { version: 1, tabs, activeWorkflowId, snapshots };
}

function parseWorkflowWorkspaceSave(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["version", "workspace"]));
  return {
    version: parseWorkflowVersion(body.version),
    workspace: parseWorkflowWorkspace(body.workspace),
  };
}

function parseSortOrder(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1_000_000_000_000) {
    throw new ApiError(400, "INVALID_FIELD", "'sortOrder' must be a finite number between -1000000000000 and 1000000000000");
  }
  return value;
}

function parseLabels(value) {
  if (!Array.isArray(value) || value.length > 20) {
    throw new ApiError(400, "INVALID_FIELD", "'labels' must be an array with at most 20 entries");
  }
  const labels = value.map((label) => {
    if (typeof label !== "string") {
      throw new ApiError(400, "INVALID_FIELD", "Every label must be a string");
    }
    const normalized = label.trim();
    if (normalized.length === 0 || normalized.length > 64) {
      throw new ApiError(400, "INVALID_FIELD", "Labels must contain 1 to 64 characters");
    }
    return normalized;
  });
  if (new Set(labels).size !== labels.length) {
    throw new ApiError(400, "INVALID_FIELD", "Labels must be unique");
  }
  return labels;
}

function parseStatus(value, fallback) {
  const result = value ?? fallback;
  if (!isTaskStatus(result)) {
    throw new ApiError(400, "INVALID_FIELD", `'status' must be one of: ${TASK_STATUSES.join(", ")}`);
  }
  return result;
}

function parsePriority(value, fallback) {
  const result = value ?? fallback;
  if (!isTaskPriority(result)) {
    throw new ApiError(400, "INVALID_FIELD", "'priority' must be none, urgent, high, medium, or low");
  }
  return result;
}

function slugify(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function validateProjectId(value, { required = true } = {}) {
  const id = stringField(value, "id", { required, maxLength: 64 });
  if (id !== undefined && !PROJECT_ID_PATTERN.test(id)) {
    throw new ApiError(400, "INVALID_FIELD", "'id' must be a lowercase slug containing letters, numbers, or hyphens");
  }
  return id;
}

function parseProjectCreate(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["id", "name", "workspacePath"]));
  const name = stringField(body.name, "name", { required: true, maxLength: 120 });
  const id = validateProjectId(body.id ?? slugify(name));
  if (!id) {
    throw new ApiError(400, "INVALID_FIELD", "Project name must contain at least one letter or number when 'id' is omitted");
  }
  const workspacePath = stringField(body.workspacePath ?? null, "workspacePath", { nullable: true, maxLength: 4096 });
  if (workspacePath === "") {
    throw new ApiError(400, "INVALID_FIELD", "'workspacePath' cannot be empty");
  }
  if (workspacePath?.includes("\0")) {
    throw new ApiError(400, "INVALID_FIELD", "'workspacePath' cannot contain null bytes");
  }
  return { id, name, workspacePath };
}

function parseProjectLabel(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["label"]));
  return stringField(body.label, "label", { required: true, maxLength: 64 });
}

function parseProjectReadmeSave(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["content", "version"]));
  const content = body.content ?? "";
  if (typeof content !== "string") {
    throw new ApiError(400, "INVALID_FIELD", "'content' must be a string");
  }
  if (content.length > 500_000) {
    throw new ApiError(400, "INVALID_FIELD", "'content' cannot exceed 500000 characters");
  }
  const version = body.version;
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 0)) {
    throw new ApiError(400, "INVALID_FIELD", "'version' must be a non-negative integer");
  }
  return { content, version };
}

function parseThreadId(value) {
  if (value === undefined) return undefined;
  return stringField(value, "threadId", { required: true, maxLength: 256 });
}

function parseThreadBinding(value) {
  if (value === undefined || value === null) return value;
  assertPlainObject(value);
  assertAllowedKeys(value, new Set([
    "threadId",
    "codexProjectId",
    "codexProjectKind",
    "codexHostId",
    "workspacePath",
  ]));
  const threadId = stringField(value.threadId, "threadBinding.threadId", {
    required: true,
    maxLength: 256,
  });
  const identityFields = [
    value.codexProjectId,
    value.codexProjectKind,
    value.codexHostId,
    value.workspacePath,
  ];
  if (identityFields.every((field) => field === undefined)) return { threadId };
  if (identityFields.some((field) => field === undefined)) {
    throw new ApiError(400, "INVALID_FIELD", "Thread identity must include project, kind, host, and workspace");
  }
  const codexProjectId = stringField(value.codexProjectId, "threadBinding.codexProjectId", {
    required: true,
    maxLength: 256,
  });
  const codexProjectKind = value.codexProjectKind;
  const codexHostId = stringField(value.codexHostId, "threadBinding.codexHostId", {
    required: true,
    maxLength: 256,
  });
  const workspacePath = stringField(value.workspacePath, "threadBinding.workspacePath", {
    required: true,
    maxLength: 4096,
  });
  if (codexProjectKind !== "local" && codexProjectKind !== "remote") {
    throw new ApiError(400, "INVALID_FIELD", "threadBinding.codexProjectKind must be local or remote");
  }
  if (
    (codexProjectKind === "local" && codexHostId !== "local")
    || (codexProjectKind === "remote" && codexHostId === "local")
    || workspacePath.includes("\0")
  ) {
    throw new ApiError(400, "INVALID_FIELD", "Thread project identity is invalid");
  }
  return { threadId, codexProjectId, codexProjectKind, codexHostId, workspacePath };
}

function requestHeader(request, name) {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function actorFromRequest(request) {
  if (request.headers["x-taskboard-client"] === "taskctl") {
    return CODEX_AGENT_ACTOR;
  }

  const rawId = requestHeader(request, "x-taskboard-user-id");
  const rawName = requestHeader(request, "x-taskboard-user-name");
  const rawAvatarUrl = requestHeader(request, "x-taskboard-user-avatar");
  if (rawId === undefined && rawName === undefined && rawAvatarUrl === undefined) {
    return { type: "user", id: "local-user", name: "本地用户", avatarUrl: null };
  }
  if (rawId === undefined || rawName === undefined) {
    throw new ApiError(400, "INVALID_ACTOR", "User identity requires both an ID and name");
  }

  const id = stringField(rawId, "X-Taskboard-User-Id", { required: true, maxLength: 96 });
  if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(id)) {
    throw new ApiError(400, "INVALID_ACTOR", "User ID contains unsupported characters");
  }
  let decodedName;
  try {
    decodedName = decodeURIComponent(rawName);
  } catch {
    throw new ApiError(400, "INVALID_ACTOR", "User name is not valid URL-encoded text");
  }
  const name = stringField(decodedName, "X-Taskboard-User-Name", { required: true, maxLength: 120 });

  let avatarUrl = null;
  if (rawAvatarUrl !== undefined) {
    const value = stringField(rawAvatarUrl, "X-Taskboard-User-Avatar", { required: true, maxLength: 2048 });
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new ApiError(400, "INVALID_ACTOR", "User avatar URL is invalid");
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new ApiError(400, "INVALID_ACTOR", "User avatar URL must use HTTP or HTTPS");
    }
    avatarUrl = parsed.toString();
  }
  return { type: "user", id, name, avatarUrl };
}

function parseAssigneeTarget(value) {
  if (value === undefined) return undefined;
  if (value !== "current-user" && value !== "codex-agent") {
    throw new ApiError(400, "INVALID_FIELD", "'assigneeTarget' must be current-user or codex-agent");
  }
  return value;
}

function resolveAssignee(target, actor) {
  if (target === undefined) return actor;
  if (target === "codex-agent") return CODEX_AGENT_ACTOR;
  if (actor.type !== "user") {
    throw new ApiError(400, "INVALID_FIELD", "'current-user' requires a user request identity");
  }
  return actor;
}

function parseTaskCreate(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "projectId", "title", "description", "status", "priority", "labels", "sortOrder", "threadId", "threadBinding",
    "assigneeTarget", "developmentContext", "startDate", "dueDate", "recurrence",
  ]));
  const projectId = validateProjectId(body.projectId ?? DEFAULT_PROJECT_ID);
  const task = {
    projectId,
    title: stringField(body.title, "title", { required: true, maxLength: TASK_TITLE_MAX_LENGTH }),
    description: stringField(body.description ?? "", "description", { maxLength: 100_000 }),
    status: parseStatus(body.status, "backlog"),
    priority: parsePriority(body.priority, "none"),
    labels: body.labels === undefined ? [] : parseLabels(body.labels),
    sortOrder: body.sortOrder === undefined ? undefined : parseSortOrder(body.sortOrder),
    threadId: parseThreadId(body.threadId),
    threadBinding: parseThreadBinding(body.threadBinding),
    assigneeTarget: parseAssigneeTarget(body.assigneeTarget),
    developmentContext: parseDevelopmentContext(body.developmentContext ?? null),
    startDate: parseDueDate(body.startDate ?? null, "startDate"),
    dueDate: parseDueDate(body.dueDate ?? null),
    recurrence: parseRecurrence(body.recurrence ?? null),
  };
  if (task.recurrence && !task.dueDate) {
    throw new ApiError(400, "INVALID_FIELD", "A recurring issue requires 'dueDate'");
  }
  return task;
}

function parseTaskPatch(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "version", "projectId", "title", "description", "status", "priority", "labels", "threadId", "threadBinding",
    "assigneeTarget", "developmentContext", "startDate", "dueDate", "recurrence",
  ]));
  const version = parseVersion(body.version);
  const threadId = parseThreadId(body.threadId);
  const threadBinding = parseThreadBinding(body.threadBinding);
  const assigneeTarget = parseAssigneeTarget(body.assigneeTarget);
  const changes = {};
  if (body.projectId !== undefined) changes.projectId = validateProjectId(body.projectId);
  if (body.title !== undefined) changes.title = stringField(body.title, "title", { required: true, maxLength: TASK_TITLE_MAX_LENGTH });
  if (body.description !== undefined) changes.description = stringField(body.description, "description", { maxLength: 100_000 });
  if (body.status !== undefined) changes.status = parseStatus(body.status);
  if (body.priority !== undefined) changes.priority = parsePriority(body.priority);
  if (body.labels !== undefined) changes.labels = parseLabels(body.labels);
  if (body.developmentContext !== undefined) changes.developmentContext = parseDevelopmentContext(body.developmentContext);
  if (body.startDate !== undefined) changes.startDate = parseDueDate(body.startDate, "startDate");
  if (body.dueDate !== undefined) changes.dueDate = parseDueDate(body.dueDate);
  if (body.recurrence !== undefined) changes.recurrence = parseRecurrence(body.recurrence);
  if (changes.recurrence && body.dueDate === null) {
    throw new ApiError(400, "INVALID_FIELD", "A recurring issue requires 'dueDate'");
  }
  if (Object.keys(changes).length === 0 && assigneeTarget === undefined) {
    throw new ApiError(400, "INVALID_BODY", "PATCH requires at least one task field");
  }
  return { version, changes, threadId, threadBinding, assigneeTarget };
}

function parseMove(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["version", "status", "sortOrder", "threadId", "threadBinding"]));
  return {
    version: parseVersion(body.version),
    status: parseStatus(body.status),
    sortOrder: body.sortOrder === undefined ? undefined : parseSortOrder(body.sortOrder),
    threadId: parseThreadId(body.threadId),
    threadBinding: parseThreadBinding(body.threadBinding),
  };
}

function parseArchive(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["version", "threadId", "threadBinding"]));
  return {
    version: parseVersion(body.version),
    threadId: parseThreadId(body.threadId),
    threadBinding: parseThreadBinding(body.threadBinding),
  };
}

function parseRelationOrigin(value) {
  if (value === undefined) return undefined;
  if (value !== "manual" && value !== "mention") {
    throw new ApiError(400, "INVALID_FIELD", "'origin' must be manual or mention");
  }
  return value;
}

function parseRelationMutation(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["version", "threadId", "threadBinding", "origin"]));
  return {
    version: parseVersion(body.version),
    threadId: parseThreadId(body.threadId),
    threadBinding: parseThreadBinding(body.threadBinding),
    origin: parseRelationOrigin(body.origin),
  };
}

function parseIssueRelationType(value) {
  if (!["parent", "blocks", "blocked_by", "related"].includes(value)) {
    throw new ApiError(
      400,
      "INVALID_FIELD",
      "'relation type' must be parent, blocks, blocked_by, or related",
    );
  }
  return value;
}

function parseCommentCreate(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["body", "threadId", "threadBinding"]));
  return {
    body: stringField(body.body ?? "", "body", { maxLength: 100_000 }),
    threadId: parseThreadId(body.threadId),
    threadBinding: parseThreadBinding(body.threadBinding),
  };
}

function parseCommentPatch(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["version", "body", "threadId", "threadBinding"]));
  if (body.body === undefined) {
    throw new ApiError(400, "INVALID_FIELD", "'body' is required");
  }
  return {
    version: parseVersion(body.version),
    body: stringField(body.body, "body", { maxLength: 100_000 }),
    threadId: parseThreadId(body.threadId),
    threadBinding: parseThreadBinding(body.threadBinding),
  };
}

function parseAttachmentHeaders(request, { requireKind = true } = {}) {
  const encodedFilename = request.headers["x-taskboard-filename"];
  if (typeof encodedFilename !== "string") {
    throw new ApiError(400, "INVALID_FILENAME", "X-Taskboard-Filename is required");
  }
  let filename;
  try {
    filename = decodeURIComponent(encodedFilename).trim();
  } catch {
    throw new ApiError(400, "INVALID_FILENAME", "Attachment filename contains invalid encoding");
  }
  if (
    filename.length === 0
    || filename.length > 240
    || filename === "."
    || filename === ".."
    || /[\u0000-\u001f\u007f/\\]/.test(filename)
  ) {
    throw new ApiError(400, "INVALID_FILENAME", "Attachment filename is invalid");
  }

  const rawContentType = request.headers["content-type"];
  const contentType = typeof rawContentType === "string"
    ? rawContentType.split(";", 1)[0].trim().toLowerCase()
    : "application/octet-stream";
  if (contentType.length === 0 || contentType.length > 200 || !/^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/.test(contentType)) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Attachment Content-Type is invalid");
  }
  const kind = request.headers["x-taskboard-attachment-kind"] ?? (
    requireKind ? null : "attachment"
  );
  if (kind !== "inline" && kind !== "attachment") {
    throw new ApiError(
      400,
      "INVALID_ATTACHMENT_KIND",
      "X-Taskboard-Attachment-Kind must be inline or attachment",
    );
  }
  return { filename, contentType, kind };
}

function parseArtifactHeaders(request) {
  const metadata = parseAttachmentHeaders(request, { requireKind: false });
  if (!metadata.filename.toLowerCase().endsWith(".zip")) {
    throw new ApiError(400, "INVALID_ARTIFACT_TYPE", "Artifact must be a .zip file");
  }
  return metadata;
}

function parseArtifactReport(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["path", "sha256", "manifestSha256"]));
  if (
    typeof body.path !== "string"
    || body.path.length === 0
    || body.path.length > 4_096
    || body.path.includes("\0")
    || !path.isAbsolute(body.path)
  ) {
    throw new ApiError(400, "INVALID_ARTIFACT_PATH", "'path' must be an absolute ZIP file path");
  }
  if (typeof body.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(body.sha256)) {
    throw new ApiError(400, "INVALID_ARTIFACT_HASH", "'sha256' must be a lowercase SHA-256 digest");
  }
  if (
    body.manifestSha256 !== undefined
    && (typeof body.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(body.manifestSha256))
  ) {
    throw new ApiError(
      400,
      "INVALID_ARTIFACT_HASH",
      "'manifestSha256' must be a lowercase SHA-256 digest",
    );
  }
  return {
    path: body.path,
    sha256: body.sha256,
    ...(body.manifestSha256 === undefined ? {} : { manifestSha256: body.manifestSha256 }),
  };
}

function parseArtifactUploadEnqueue(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["artifactId"]));
  return {
    artifactId: stringField(body.artifactId, "artifactId", { required: true, maxLength: 256 }),
  };
}

function parseArtifactUploadRetry(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["uploadId"]));
  return {
    uploadId: stringField(body.uploadId, "uploadId", { required: true, maxLength: 256 }),
  };
}

async function readBody(request, limit, tooLargeMessage) {
  const declaredLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    throw new ApiError(413, "BODY_TOO_LARGE", tooLargeMessage);
  }

  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) {
      throw new ApiError(413, "BODY_TOO_LARGE", tooLargeMessage);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(
  request,
  limit = JSON_BODY_LIMIT,
  tooLargeMessage = "Request body cannot exceed 1 MiB",
) {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }
  const body = await readBody(request, limit, tooLargeMessage);
  const length = body.length;
  if (length === 0) {
    throw new ApiError(400, "INVALID_JSON", "Request body cannot be empty");
  }
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must contain valid JSON");
  }
}

async function assertEmptyRequestBody(request, routeLabel) {
  const body = await readBody(request, JSON_BODY_LIMIT, "Request body cannot exceed 1 MiB");
  if (body.length > 0) {
    throw new ApiError(400, "INVALID_BODY", `${routeLabel} does not accept a request body`);
  }
}

function parseTaskFilters(searchParams) {
  const allowed = new Set(["projectId", "status", "archived"]);
  for (const key of searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", `Unknown query parameter '${key}'`);
    }
    if (searchParams.getAll(key).length !== 1) {
      throw new ApiError(400, "INVALID_QUERY_PARAMETER", `Query parameter '${key}' cannot be repeated`);
    }
  }

  const projectIdValue = searchParams.get("projectId");
  const statusValue = searchParams.get("status");
  const archived = searchParams.get("archived") ?? "false";
  if (statusValue !== null && !isTaskStatus(statusValue)) {
    throw new ApiError(400, "INVALID_QUERY_PARAMETER", "Invalid task status");
  }
  if (!new Set(["true", "false", "all"]).has(archived)) {
    throw new ApiError(400, "INVALID_QUERY_PARAMETER", "'archived' must be true, false, or all");
  }
  const projectId = projectIdValue === null ? undefined : validateProjectId(projectIdValue);
  return { projectId, status: statusValue ?? undefined, archived };
}

function parseArtifactUploadListFilters(searchParams) {
  const keys = [...searchParams.keys()];
  if (keys.some((key) => key !== "projectId")) {
    throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Upload views accept only 'projectId'");
  }
  if (searchParams.getAll("projectId").length !== 1) {
    throw new ApiError(400, "INVALID_QUERY_PARAMETER", "Upload views require one 'projectId'");
  }
  return { projectId: validateProjectId(searchParams.get("projectId")) };
}

function parseTaskTreeQuery(searchParams) {
  const allowed = new Set(["direction", "depth"]);
  for (const key of searchParams.keys()) {
    if (!allowed.has(key)) {
      throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", `Unknown query parameter '${key}'`);
    }
    if (searchParams.getAll(key).length !== 1) {
      throw new ApiError(400, "INVALID_TREE_QUERY", `Query parameter '${key}' cannot be repeated`);
    }
  }
  const direction = searchParams.get("direction");
  if (direction !== "descendants" && direction !== "ancestors") {
    throw new ApiError(400, "INVALID_TREE_QUERY", "'direction' must be descendants or ancestors");
  }
  const rawDepth = searchParams.get("depth");
  const depth = Number(rawDepth);
  if (!/^\d+$/.test(rawDepth ?? "") || !Number.isSafeInteger(depth) || depth < 1 || depth > 25) {
    throw new ApiError(400, "INVALID_TREE_QUERY", "'depth' must be an integer from 1 to 25");
  }
  return { direction, depth };
}

function parseAiSandbox(value) {
  if (value === undefined) return undefined;
  if (!["read-only", "workspace-write", "danger-full-access"].includes(value)) {
    throw new ApiError(
      400,
      "INVALID_SANDBOX",
      "'sandbox' must be read-only, workspace-write, or danger-full-access",
    );
  }
  return value;
}

function parseAiSetting(value, name, maxLength) {
  const setting = stringField(value, name, { maxLength });
  if (setting === "") {
    throw new ApiError(400, "INVALID_FIELD", `'${name}' cannot be empty`);
  }
  return setting;
}

function parseAiExecutionTarget(value) {
  const fields = [
    "codexProjectId",
    "codexProjectKind",
    "codexHostId",
    "workspacePath",
  ];
  const present = fields.filter((field) => value[field] !== undefined);
  if (present.length === 0) return undefined;
  if (present.length !== fields.length) {
    throw new ApiError(400, "INVALID_CODEX_TARGET", "Codex project identity must contain all four fields");
  }
  const codexProjectKind = parseAiSetting(value.codexProjectKind, "codexProjectKind", 16);
  if (codexProjectKind !== "local" && codexProjectKind !== "remote") {
    throw new ApiError(400, "INVALID_CODEX_TARGET", "'codexProjectKind' must be local or remote");
  }
  const workspacePath = parseAiSetting(value.workspacePath, "workspacePath", 4096);
  if (workspacePath.includes("\0")) {
    throw new ApiError(400, "INVALID_CODEX_TARGET", "'workspacePath' cannot contain null bytes");
  }
  return {
    codexProjectId: parseAiSetting(value.codexProjectId, "codexProjectId", 256),
    codexProjectKind,
    codexHostId: parseAiSetting(value.codexHostId, "codexHostId", 512),
    workspacePath,
  };
}

function aiExecutionTargetFromQuery(searchParams) {
  return parseAiExecutionTarget({
    codexProjectId: searchParams.get("codexProjectId") ?? undefined,
    codexProjectKind: searchParams.get("codexProjectKind") ?? undefined,
    codexHostId: searchParams.get("codexHostId") ?? undefined,
    workspacePath: searchParams.get("workspacePath") ?? undefined,
  });
}

function parseAiThreadCreate(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set([
    "projectId",
    "issueId",
    "title",
    "model",
    "reasoningEffort",
    "sandbox",
    "codexProjectId",
    "codexProjectKind",
    "codexHostId",
    "workspacePath",
  ]));
  return {
    projectId: validateProjectId(body.projectId),
    issueId: parseAiSetting(body.issueId, "issueId", 128),
    title: parseAiSetting(body.title, "title", 160),
    model: parseAiSetting(body.model, "model", 128),
    reasoningEffort: parseAiSetting(body.reasoningEffort, "reasoningEffort", 64),
    sandbox: parseAiSandbox(body.sandbox),
    ...parseAiExecutionTarget(body),
  };
}

function parseAiThreadPatch(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["title", "model", "reasoningEffort", "sandbox"]));
  const input = {};
  if (body.title !== undefined) input.title = parseAiSetting(body.title, "title", 160);
  if (body.model !== undefined) input.model = parseAiSetting(body.model, "model", 128);
  if (body.reasoningEffort !== undefined) {
    input.reasoningEffort = parseAiSetting(body.reasoningEffort, "reasoningEffort", 64);
  }
  if (body.sandbox !== undefined) input.sandbox = parseAiSandbox(body.sandbox);
  if (Object.keys(input).length === 0) {
    throw new ApiError(400, "INVALID_BODY", "PATCH requires at least one thread setting");
  }
  return input;
}

function parseAiSkillIds(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 20) {
    throw new ApiError(400, "INVALID_FIELD", "'skillIds' must be an array with at most 20 entries");
  }
  const skillIds = value.map((skillId, index) => (
    stringField(skillId, `skillIds[${index}]`, { required: true, maxLength: 256 })
  ));
  return skillIds;
}

function parseAiAttachments(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > AI_CHAT_ATTACHMENT_LIMIT) {
    throw new ApiError(
      400,
      "INVALID_ATTACHMENT",
      `'attachments' must be an array with at most ${AI_CHAT_ATTACHMENT_LIMIT} files`,
    );
  }
  return value.map((attachment, index) => {
    assertPlainObject(attachment);
    assertAllowedKeys(attachment, new Set(["filename", "contentType", "dataBase64"]));
    const filename = stringField(attachment.filename, `attachments[${index}].filename`, {
      required: true,
      maxLength: 240,
    });
    if (/[\u0000-\u001f\u007f/\\]/.test(filename)) {
      throw new ApiError(
        400,
        "INVALID_ATTACHMENT",
        `'attachments[${index}].filename' is invalid`,
      );
    }
    const contentType = stringField(
      attachment.contentType,
      `attachments[${index}].contentType`,
      { required: true, maxLength: 256 },
    ).toLowerCase();
    const dataBase64 = stringField(
      attachment.dataBase64,
      `attachments[${index}].dataBase64`,
      { required: true, maxLength: AI_CHAT_TURN_BODY_LIMIT },
    );
    if (
      dataBase64.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)
    ) {
      throw new ApiError(
        400,
        "INVALID_ATTACHMENT",
        `'attachments[${index}].dataBase64' must contain valid base64`,
      );
    }
    const data = Buffer.from(dataBase64, "base64");
    if (data.length === 0 || data.toString("base64") !== dataBase64) {
      throw new ApiError(
        400,
        "INVALID_ATTACHMENT",
        `'attachments[${index}].dataBase64' must contain valid base64`,
      );
    }
    return { filename, contentType, data, size: data.length };
  });
}

function parseAiTurn(body) {
  assertPlainObject(body);
  if (body.contractVersion !== undefined) return parseComposerTurn(body);
  assertAllowedKeys(body, new Set([
    "message",
    "skillIds",
    "dangerFullAccessConfirmed",
    "attachments",
  ]));
  if (
    body.dangerFullAccessConfirmed !== undefined
    && typeof body.dangerFullAccessConfirmed !== "boolean"
  ) {
    throw new ApiError(400, "INVALID_FIELD", "'dangerFullAccessConfirmed' must be a boolean");
  }
  const message = stringField(body.message ?? "", "message", { maxLength: 100_000 });
  const skillIds = parseAiSkillIds(body.skillIds) ?? [];
  if (message.split(AI_CHAT_SKILL_MARKER).length - 1 !== skillIds.length) {
    throw new ApiError(400, "INVALID_FIELD", "'skillIds' must match the Skill markers in 'message'");
  }
  const attachments = parseAiAttachments(body.attachments);
  if (message === "" && attachments.length === 0) {
    throw new ApiError(
      400,
      "INVALID_MESSAGE",
      "A message or at least one attachment is required",
    );
  }
  return {
    message,
    skillIds,
    dangerFullAccessConfirmed: body.dangerFullAccessConfirmed,
    attachments,
  };
}

function parseFeishuTaskMetadata(description) {
  if (typeof description !== "string") return null;
  const marker = "<!-- feishu-codex-task:";
  const start = description.indexOf(marker);
  if (start < 0) return null;
  const end = description.indexOf("-->", start + marker.length);
  if (end < 0) return null;
  try {
    const encoded = description.slice(start + marker.length, end).trim();
    let metadata;
    if (encoded.startsWith("v1:")) {
      metadata = JSON.parse(Buffer.from(encoded.slice(3), "base64url").toString("utf8"));
    } else {
      metadata = JSON.parse(encoded);
    }
    if (
      !metadata
      || typeof metadata !== "object"
      || metadata.source !== "feishu-base"
      || (metadata.packageAlias !== undefined
        && (typeof metadata.packageAlias !== "string" || metadata.packageAlias.trim() === ""))
      || (metadata.packageSource !== undefined
        && (typeof metadata.packageSource !== "string" || metadata.packageSource.trim() === ""))
      || (metadata.deliverySource !== undefined && metadata.deliverySource !== "simulation")
    ) return null;
    return {
      ...(typeof metadata.packageAlias === "string" ? { packageAlias: metadata.packageAlias.trim() } : {}),
      ...(typeof metadata.packageSource === "string" ? { packageSource: metadata.packageSource.trim() } : {}),
      version: metadata.version === undefined ? 1 : metadata.version,
      source: "feishu-base",
      baseToken: typeof metadata.baseToken === "string" ? metadata.baseToken.trim() : "",
      tableId: typeof metadata.tableId === "string" ? metadata.tableId.trim() : "",
      recordId: typeof metadata.recordId === "string" ? metadata.recordId.trim() : "",
      eventId: typeof metadata.eventId === "string" ? metadata.eventId.trim() : "",
      ...(typeof metadata.rerunOfTaskId === "string" && metadata.rerunOfTaskId.trim()
        ? { rerunOfTaskId: metadata.rerunOfTaskId.trim() } : {}),
      ...(typeof metadata.triggerField === "string" && metadata.triggerField.trim()
        ? { triggerField: metadata.triggerField.trim() } : {}),
      ...(typeof metadata.triggerFieldId === "string" && metadata.triggerFieldId.trim()
        ? { triggerFieldId: metadata.triggerFieldId.trim() } : {}),
      ...(typeof metadata.triggerValue === "string" && metadata.triggerValue.trim()
        ? { triggerValue: metadata.triggerValue.trim() } : {}),
      ...(typeof metadata.statusFieldId === "string" && metadata.statusFieldId.trim()
        ? { statusFieldId: metadata.statusFieldId.trim() } : {}),
      ...(metadata.stageId === "initial" && metadata.beforeOptionId === null
        ? { beforeOptionId: null }
        : typeof metadata.beforeOptionId === "string" && metadata.beforeOptionId.trim()
          ? { beforeOptionId: metadata.beforeOptionId.trim() } : {}),
      ...(typeof metadata.afterOptionId === "string" && metadata.afterOptionId.trim()
        ? { afterOptionId: metadata.afterOptionId.trim() } : {}),
      ...(typeof metadata.stageId === "string" && metadata.stageId.trim()
        ? { stageId: metadata.stageId.trim() } : {}),
      ...(Number.isSafeInteger(metadata.eventOccurredAt) && metadata.eventOccurredAt >= 0
        ? { eventOccurredAt: metadata.eventOccurredAt } : {}),
      ...(metadata.deliverySource === "simulation" ? { deliverySource: "simulation" } : {}),
      mode: metadata.mode === "automatic" ? "automatic" : "manual",
      ...(typeof metadata.subjectKey === "string" && metadata.subjectKey.trim()
        ? { subjectKey: metadata.subjectKey.trim() } : {}),
      ...(Number.isSafeInteger(metadata.configVersion) && metadata.configVersion > 0
        ? { configVersion: metadata.configVersion } : {}),
      ...(metadata.executionMode === "automatic" || metadata.executionMode === "manual"
        ? { executionMode: metadata.executionMode } : {}),
      ...(metadata.uploadMode === "automatic" || metadata.uploadMode === "manual"
        ? { uploadMode: metadata.uploadMode } : {}),
      ...(typeof metadata.concurrencyGroup === "string" && metadata.concurrencyGroup.trim()
        ? { concurrencyGroup: metadata.concurrencyGroup.trim() } : {}),
      ...(Number.isSafeInteger(metadata.maxConcurrent) && metadata.maxConcurrent > 0
        ? { maxConcurrent: metadata.maxConcurrent } : {}),
      ...(Array.isArray(metadata.resourceGroups)
        ? { resourceGroups: metadata.resourceGroups.filter((group) => typeof group === "string" && group.trim() !== "") }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Parse the dedicated Bridge registration envelope.  The envelope contains
 * only opaque Feishu identity and inert controlled values; executable policy
 * is always derived from the Taskboard's stored subject snapshot.
 */
function parseFeishuStageRegistrationBody(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["event", "binding", "controlledContext"]));
  assertPlainObject(body.event);
  assertAllowedKeys(body.event, new Set([
    "eventId", "baseToken", "tableId", "recordId", "statusFieldId",
    "beforeOptionId", "afterOptionId", "occurredAt", "deliverySource",
  ]));
  const event = {
    eventId: stringField(body.event.eventId, "event.eventId", { required: true, maxLength: 256 }),
    baseToken: stringField(body.event.baseToken, "event.baseToken", { required: true, maxLength: 256 }),
    tableId: stringField(body.event.tableId, "event.tableId", { required: true, maxLength: 256 }),
    recordId: stringField(body.event.recordId, "event.recordId", { required: true, maxLength: 256 }),
    statusFieldId: stringField(body.event.statusFieldId, "event.statusFieldId", { required: true, maxLength: 256 }),
    beforeOptionId: stringField(body.event.beforeOptionId, "event.beforeOptionId", { required: true, maxLength: 256 }),
    afterOptionId: stringField(body.event.afterOptionId, "event.afterOptionId", { required: true, maxLength: 256 }),
  };
  if (body.event.occurredAt !== undefined) {
    if (!Number.isSafeInteger(body.event.occurredAt) || body.event.occurredAt < 0) {
      throw new ApiError(400, "INVALID_FIELD", "event.occurredAt must be a non-negative timestamp");
    }
    event.occurredAt = body.event.occurredAt;
  }
  if (body.event.deliverySource !== undefined) {
    if (body.event.deliverySource !== "simulation") {
      throw new ApiError(400, "INVALID_FIELD", "event.deliverySource is invalid");
    }
    event.deliverySource = "simulation";
  }

  assertPlainObject(body.binding);
  assertAllowedKeys(body.binding, new Set(["subjectKey", "configVersion", "stageId"]));
  const binding = {
    subjectKey: stringField(body.binding.subjectKey, "binding.subjectKey", { required: true, maxLength: 513 }),
    configVersion: body.binding.configVersion,
    stageId: stringField(body.binding.stageId, "binding.stageId", { required: true, maxLength: 64 }),
  };
  if (!Number.isSafeInteger(binding.configVersion) || binding.configVersion < 1) {
    throw new ApiError(400, "INVALID_FIELD", "binding.configVersion must be a positive integer");
  }
  if (!STAGE_IDS.includes(binding.stageId)) {
    throw new ApiError(400, "INVALID_FIELD", "binding.stageId is invalid");
  }

  assertPlainObject(body.controlledContext);
  assertAllowedKeys(body.controlledContext, new Set(CONTROLLED_CONTEXT_FIELDS));
  if (!Array.isArray(body.controlledContext.documentLinks)
    || body.controlledContext.documentLinks.length > 32
    || body.controlledContext.documentLinks.some((link) => (
      typeof link !== "string" || link.length > 2048 || link.includes("\0")
    ))) {
    throw new ApiError(400, "INVALID_FIELD", "controlledContext.documentLinks is invalid");
  }
  const namingDisplayValue = stringField(
    body.controlledContext.namingDisplayValue,
    "controlledContext.namingDisplayValue",
    { maxLength: 512 },
  );
  if (typeof body.controlledContext.namingValueUnique !== "boolean") {
    throw new ApiError(400, "INVALID_FIELD", "controlledContext.namingValueUnique must be a boolean");
  }
  const courseName = normalizeOptionalCourseName(body.controlledContext.courseName);
  if (courseName === null) {
    throw new ApiError(400, "INVALID_FIELD", "controlledContext.courseName is invalid");
  }
  const controlledContext = {
    documentLinks: body.controlledContext.documentLinks.map((link) => link.trim()),
    namingDisplayValue: namingDisplayValue ?? "",
    namingValueUnique: body.controlledContext.namingValueUnique,
    ...(courseName === undefined ? {} : { courseName }),
    ...controlledSourceFolder(body.controlledContext),
  };
  return { event, binding, controlledContext };
}

/** The optional source folder text from a controlled context: `{}` when absent, never resolved here. */
function controlledSourceFolder(context) {
  const sourceFolderValue = normalizeOptionalSourceFolder(context.sourceFolderValue);
  if (sourceFolderValue === null) {
    throw new ApiError(400, "INVALID_FIELD", "controlledContext.sourceFolderValue is invalid");
  }
  return sourceFolderValue === undefined ? {} : { sourceFolderValue };
}

function parseFeishuDirectoryOperationBody(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["event", "binding", "controlledContext"]));
  assertPlainObject(body.event);
  assertAllowedKeys(body.event, new Set([
    "eventId", "baseToken", "tableId", "recordId", "fieldId",
    "beforeOptionId", "afterOptionId", "occurredAt", "deliverySource",
  ]));
  const event = {
    eventId: stringField(body.event.eventId, "event.eventId", { required: true, maxLength: 256 }),
    baseToken: stringField(body.event.baseToken, "event.baseToken", { required: true, maxLength: 256 }),
    tableId: stringField(body.event.tableId, "event.tableId", { required: true, maxLength: 256 }),
    recordId: stringField(body.event.recordId, "event.recordId", { required: true, maxLength: 256 }),
    fieldId: stringField(body.event.fieldId, "event.fieldId", { required: true, maxLength: 256 }),
    beforeOptionId: stringField(body.event.beforeOptionId, "event.beforeOptionId", { required: true, maxLength: 256 }),
    afterOptionId: stringField(body.event.afterOptionId, "event.afterOptionId", { required: true, maxLength: 256 }),
  };
  if (body.event.occurredAt !== undefined) {
    if (!Number.isSafeInteger(body.event.occurredAt) || body.event.occurredAt < 0) {
      throw new ApiError(400, "INVALID_FIELD", "event.occurredAt must be a non-negative timestamp");
    }
    event.occurredAt = body.event.occurredAt;
  }
  if (body.event.deliverySource !== undefined) {
    if (body.event.deliverySource !== "simulation") {
      throw new ApiError(400, "INVALID_FIELD", "event.deliverySource is invalid");
    }
    event.deliverySource = "simulation";
  }

  assertPlainObject(body.binding);
  assertAllowedKeys(body.binding, new Set(["subjectKey", "configVersion"]));
  const binding = {
    subjectKey: stringField(body.binding.subjectKey, "binding.subjectKey", { required: true, maxLength: 513 }),
    configVersion: body.binding.configVersion,
  };
  if (!Number.isSafeInteger(binding.configVersion) || binding.configVersion < 1) {
    throw new ApiError(400, "INVALID_FIELD", "binding.configVersion must be a positive integer");
  }

  assertPlainObject(body.controlledContext);
  assertAllowedKeys(body.controlledContext, new Set(CONTROLLED_CONTEXT_FIELDS));
  if (!Array.isArray(body.controlledContext.documentLinks)
    || body.controlledContext.documentLinks.length > 32
    || body.controlledContext.documentLinks.some((link) => (
      typeof link !== "string" || link.length > 2048 || link.includes("\0")
    ))) {
    throw new ApiError(400, "INVALID_FIELD", "controlledContext.documentLinks is invalid");
  }
  const namingDisplayValue = stringField(
    body.controlledContext.namingDisplayValue,
    "controlledContext.namingDisplayValue",
    { maxLength: 512 },
  );
  if (typeof body.controlledContext.namingValueUnique !== "boolean") {
    throw new ApiError(400, "INVALID_FIELD", "controlledContext.namingValueUnique must be a boolean");
  }
  const courseName = normalizeOptionalCourseName(body.controlledContext.courseName);
  if (courseName === null || courseName === undefined) {
    throw new ApiError(400, "INVALID_FIELD", "controlledContext.courseName is required");
  }
  return {
    event,
    binding,
    controlledContext: {
      documentLinks: body.controlledContext.documentLinks.map((link) => link.trim()),
      namingDisplayValue: namingDisplayValue ?? "",
      namingValueUnique: body.controlledContext.namingValueUnique,
      courseName,
      ...controlledSourceFolder(body.controlledContext),
    },
  };
}

function parseStartAiBody(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set());
  return {};
}

function parseExecutionBody(body) {
  assertPlainObject(body);
  assertAllowedKeys(body, new Set(["trigger"]));
  const trigger = body.trigger ?? "manual";
  if (trigger === "automatic") {
    throw new ApiError(
      409,
      "AUTOMATIC_EXECUTION_NOT_ALLOWED",
      "The automatic execution trigger is reserved for server-managed workflow registration",
    );
  }
  if (!["manual", "move"].includes(trigger)) {
    throw new ApiError(400, "INVALID_FIELD", "'trigger' must be manual or move");
  }
  return { trigger };
}

function parseComposerCandidateQuery(searchParams) {
  assertAllowedQuery(
    searchParams,
    new Set([
      "projectId",
      "threadId",
      "trigger",
      "query",
      "surface",
      "codexProjectId",
      "codexProjectKind",
      "codexHostId",
      "workspacePath",
    ]),
    "GET /api/local/ai/composer/candidates",
  );
  let projectId;
  const rawProjectId = searchParams.get("projectId");
  if (rawProjectId !== null) {
    try {
      projectId = validateProjectId(rawProjectId);
    } catch {
      throw new ApiError(400, "INVALID_COMPOSER_QUERY", "Composer project id is invalid");
    }
  }
  const trigger = searchParams.get("trigger");
  if (trigger !== "/" && trigger !== "@") {
    throw new ApiError(400, "INVALID_COMPOSER_QUERY", "Composer trigger must be '/' or '@'");
  }
  const query = searchParams.get("query") ?? "";
  if (query.length > 256) {
    throw new ApiError(400, "INVALID_COMPOSER_QUERY", "Composer query cannot exceed 256 characters");
  }
  let threadId;
  try {
    threadId = parseThreadId(searchParams.get("threadId") ?? undefined);
  } catch {
    throw new ApiError(400, "INVALID_COMPOSER_QUERY", "Composer thread id is invalid");
  }
  const surface = searchParams.get("surface") ?? "ai-chat";
  if (!new Set(["ai-chat", "issue-description", "comment"]).has(surface)) {
    throw new ApiError(400, "INVALID_COMPOSER_QUERY", "Composer surface is invalid");
  }
  return {
    projectId,
    threadId,
    trigger,
    query,
    surface,
    ...aiExecutionTargetFromQuery(searchParams),
  };
}

function invalidComposerRebindRequest(message) {
  return new ApiError(400, "INVALID_COMPOSER_REBIND_REQUEST", message);
}

function assertComposerRebindKeys(value, allowed, field) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw invalidComposerRebindRequest(`'${field}.${key}' is not allowed`);
    }
  }
}

function parseComposerRebindRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidComposerRebindRequest("Composer rebind body must be an object");
  }
  assertComposerRebindKeys(
    value,
    new Set(["contractVersion", "projectId", "threadId", "document"]),
    "body",
  );
  if (value.contractVersion !== "composer.v1") {
    throw invalidComposerRebindRequest("'contractVersion' must be 'composer.v1'");
  }
  let projectId;
  try {
    projectId = validateProjectId(value.projectId);
  } catch {
    throw invalidComposerRebindRequest("'projectId' is invalid");
  }
  let threadId;
  try {
    threadId = parseThreadId(value.threadId);
  } catch {
    throw invalidComposerRebindRequest("'threadId' is invalid");
  }
  const document = value.document;
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw invalidComposerRebindRequest("'document' must be an object");
  }
  assertComposerRebindKeys(document, new Set(["version", "nodes"]), "document");
  if (document.version !== 1) {
    throw invalidComposerRebindRequest("'document.version' must be 1");
  }
  if (!Array.isArray(document.nodes) || document.nodes.length > 200) {
    throw invalidComposerRebindRequest("'document.nodes' must contain at most 200 entries");
  }
  let textLength = 0;
  const nodes = document.nodes.map((node, nodeIndex) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      throw invalidComposerRebindRequest(`'document.nodes[${nodeIndex}]' must be an object`);
    }
    if (node.type === "text") {
      assertComposerRebindKeys(node, new Set(["type", "text"]), `document.nodes[${nodeIndex}]`);
      if (typeof node.text !== "string") {
        throw invalidComposerRebindRequest(`'document.nodes[${nodeIndex}].text' must be a string`);
      }
      textLength += node.text.length;
      return { type: "text", text: node.text };
    }
    if (node.type === "unsupportedReference") {
      assertComposerRebindKeys(
        node,
        new Set(["type", "referenceUri", "label"]),
        `document.nodes[${nodeIndex}]`,
      );
      if (typeof node.label !== "string" || node.label.length === 0 || node.label.length > 256) {
        throw invalidComposerRebindRequest(`'document.nodes[${nodeIndex}].label' is invalid`);
      }
      if (typeof node.referenceUri !== "string" || node.referenceUri.length > 1_024) {
        throw invalidComposerRebindRequest(
          `'document.nodes[${nodeIndex}].referenceUri' is invalid`,
        );
      }
      const match = /^taskboard:\/\/composer-reference\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(
        node.referenceUri,
      );
      if (!match) {
        throw invalidComposerRebindRequest(
          `'document.nodes[${nodeIndex}].referenceUri' is not a composer reference marker`,
        );
      }
      try {
        decodeComposerReferenceKey(match[3]);
      } catch {
        throw invalidComposerRebindRequest(
          `'document.nodes[${nodeIndex}].referenceUri' has an invalid reference key`,
        );
      }
      const reasonCode = match[1] !== "v1"
        ? "REFERENCE_FORMAT_UNSUPPORTED"
        : !new Set(["skill", "agent"]).has(match[2])
          ? "REFERENCE_KIND_UNSUPPORTED"
          : null;
      if (!reasonCode) {
        throw invalidComposerRebindRequest(
          `'document.nodes[${nodeIndex}]' must use persistedReference for supported markers`,
        );
      }
      return {
        type: "unsupportedReference",
        referenceUri: node.referenceUri,
        label: node.label,
        reasonCode,
      };
    }
    if (node.type !== "persistedReference") {
      throw invalidComposerRebindRequest(
        `'document.nodes[${nodeIndex}].type' must be text, persistedReference or unsupportedReference`,
      );
    }
    assertComposerRebindKeys(
      node,
      new Set(["type", "referenceKind", "referenceKey", "label"]),
      `document.nodes[${nodeIndex}]`,
    );
    if (node.referenceKind !== "skill" && node.referenceKind !== "agent") {
      throw invalidComposerRebindRequest(
        `'document.nodes[${nodeIndex}].referenceKind' must be skill or agent`,
      );
    }
    if (
      typeof node.referenceKey !== "string"
      || node.referenceKey.length === 0
      || node.referenceKey.length > 512
    ) {
      throw invalidComposerRebindRequest(
        `'document.nodes[${nodeIndex}].referenceKey' is invalid`,
      );
    }
    if (typeof node.label !== "string" || node.label.length === 0 || node.label.length > 256) {
      throw invalidComposerRebindRequest(`'document.nodes[${nodeIndex}].label' is invalid`);
    }
    let stableId;
    try {
      stableId = decodeComposerReferenceKey(node.referenceKey);
    } catch {
      throw invalidComposerRebindRequest(
        `'document.nodes[${nodeIndex}].referenceKey' is not canonical base64url`,
      );
    }
    if (node.referenceKind === "skill" && stableId !== stableId.normalize("NFC")) {
      throw invalidComposerRebindRequest(
        `'document.nodes[${nodeIndex}].referenceKey' does not contain an NFC Skill name`,
      );
    }
    return {
      type: "persistedReference",
      referenceKind: node.referenceKind,
      referenceKey: node.referenceKey,
      label: node.label,
      stableId,
    };
  });
  if (textLength > 100_000) {
    throw invalidComposerRebindRequest("Composer text cannot exceed 100000 characters");
  }
  return {
    contractVersion: "composer.v1",
    projectId,
    threadId,
    document: { version: 1, nodes },
  };
}

async function resolveComposerRebindWorkspace(aiChat, input) {
  let thread;
  if (input.threadId !== undefined) {
    try {
      thread = aiChat.getThread(input.threadId);
    } catch (error) {
      if (error instanceof ApiError && error.code === "AI_CHAT_THREAD_NOT_FOUND") {
        throw new ApiError(400, "INVALID_COMPOSER_QUERY", "Composer thread does not exist");
      }
      throw error;
    }
    if (thread.origin.projectId !== input.projectId) {
      throw new ApiError(
        400,
        "INVALID_COMPOSER_QUERY",
        "Composer thread does not belong to the selected project",
      );
    }
    if (thread.origin.codexProjectKind !== "remote") {
      try {
        if (!(await stat(thread.origin.workspacePath)).isDirectory()) throw new Error("not a directory");
      } catch {
        throw new ApiError(
          409,
          "PROJECT_WORKSPACE_UNAVAILABLE",
          "The conversation workspace is not available on this device",
        );
      }
    }
    return {
      workspacePath: thread.origin.workspacePath,
      composerCatalog: aiChat.composerCatalogForThread(thread),
    };
  }
  let resolved;
  try {
    resolved = await aiChat.resolveContext(input.projectId, thread?.origin.issueId);
  } catch (error) {
    if (
      error instanceof ApiError
      && ["PROJECT_NOT_FOUND", "AI_CHAT_ISSUE_NOT_FOUND"].includes(error.code)
    ) {
      throw new ApiError(400, "INVALID_COMPOSER_QUERY", "Composer project is invalid");
    }
    throw error;
  }
  return { workspacePath: resolved.workspacePath, composerCatalog: aiChat.composerCatalog };
}

function parseComposerDocument(value) {
  assertPlainObject(value);
  assertAllowedKeys(value, new Set(["version", "nodes"]));
  if (value.version !== 1) {
    throw new ApiError(400, "INVALID_COMPOSER_DOCUMENT", "'document.version' must be 1");
  }
  if (!Array.isArray(value.nodes) || value.nodes.length > 200) {
    throw new ApiError(
      400,
      "INVALID_COMPOSER_DOCUMENT",
      "'document.nodes' must be an array with at most 200 entries",
    );
  }
  let textLength = 0;
  const nodes = value.nodes.map((node, index) => {
    assertPlainObject(node);
    if (typeof node.type !== "string" || !node.type) {
      throw new ApiError(
        400,
        "INVALID_COMPOSER_DOCUMENT",
        `'document.nodes[${index}].type' is required`,
      );
    }
    if (node.type === "text") {
      assertAllowedKeys(node, new Set(["type", "text"]));
      if (typeof node.text !== "string") {
        throw new ApiError(
          400,
          "INVALID_COMPOSER_DOCUMENT",
          `'document.nodes[${index}].text' must be a string`,
        );
      }
      textLength += node.text.length;
      return { type: "text", text: node.text };
    }
    if (node.type === "skill" || node.type === "agent") {
      assertAllowedKeys(node, new Set(["type", "candidateRef", "label"]));
      return {
        type: node.type,
        candidateRef: stringField(
          node.candidateRef,
          `document.nodes[${index}].candidateRef`,
          { required: true, maxLength: 512 },
        ),
        label: stringField(node.label, `document.nodes[${index}].label`, {
          required: true,
          maxLength: 256,
        }),
      };
    }
    return { type: node.type };
  });
  if (textLength > 100_000) {
    throw new ApiError(
      400,
      "INVALID_COMPOSER_DOCUMENT",
      "Composer text cannot exceed 100000 characters",
    );
  }
  return { version: 1, nodes };
}

function parseComposerTurn(body) {
  assertAllowedKeys(body, new Set([
    "contractVersion",
    "revision",
    "document",
    "dangerFullAccessConfirmed",
    "attachments",
  ]));
  if (body.contractVersion !== "composer.v1") {
    throw new ApiError(
      400,
      "INVALID_COMPOSER_DOCUMENT",
      "'contractVersion' must be 'composer.v1'",
    );
  }
  if (
    body.dangerFullAccessConfirmed !== undefined
    && typeof body.dangerFullAccessConfirmed !== "boolean"
  ) {
    throw new ApiError(400, "INVALID_FIELD", "'dangerFullAccessConfirmed' must be a boolean");
  }
  return {
    contractVersion: "composer.v1",
    revision: stringField(body.revision, "revision", { required: true, maxLength: 512 }),
    document: parseComposerDocument(body.document),
    dangerFullAccessConfirmed: body.dangerFullAccessConfirmed,
    attachments: parseAiAttachments(body.attachments),
  };
}

class EventHub {
  constructor({ onTaskUpdated = null } = {}) {
    this.clients = new Set();
    this.onTaskUpdated = onTaskUpdated;
    this.keepAlive = setInterval(() => {
      for (const response of this.clients) response.write(": keep-alive\n\n");
    }, 20_000);
    this.keepAlive.unref();
  }

  connect(request, response) {
    response.writeHead(200, {
      connection: "keep-alive",
      "cache-control": "no-cache, no-transform",
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    });
    response.write(": connected\n\n");
    this.clients.add(response);
    request.once("close", () => this.clients.delete(response));
  }

  emit(type, value) {
    if (type === "task.updated" && typeof this.onTaskUpdated === "function") {
      try { Promise.resolve(this.onTaskUpdated(value.task)).catch(() => {}); } catch {}
    }
    const event = {
      type,
      projectId: value.projectId ?? value.project?.id ?? value.task?.projectId,
      taskId: value.task?.id ?? value.comment?.taskId ?? value.attachment?.taskId,
      ...value,
      at: new Date().toISOString(),
    };
    const message = `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const response of this.clients) response.write(message);
  }

  close() {
    clearInterval(this.keepAlive);
    for (const response of this.clients) response.end();
    this.clients.clear();
  }
}

async function serveStatic(request, response, pathname, staticDirectory) {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    throw new ApiError(400, "INVALID_PATH", "URL path contains invalid encoding");
  }
  if (decodedPath.includes("\0")) {
    throw new ApiError(400, "INVALID_PATH", "URL path is invalid");
  }

  const root = path.resolve(staticDirectory);
  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  let filename = path.resolve(root, relativePath);
  if (filename !== root && !filename.startsWith(`${root}${path.sep}`)) {
    throw new ApiError(400, "INVALID_PATH", "URL path is outside the static directory");
  }

  let fileStats;
  try {
    fileStats = await stat(filename);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!fileStats?.isFile() && !path.extname(relativePath)) {
    filename = path.join(root, "index.html");
    try {
      fileStats = await stat(filename);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!fileStats?.isFile()) return false;

  const body = await readFile(filename);
  const headers = {
    "cache-control": path.basename(filename) === "index.html" ? "no-cache" : "public, max-age=31536000, immutable",
    "content-length": body.length,
    "content-type": CONTENT_TYPES.get(path.extname(filename).toLowerCase()) ?? "application/octet-stream",
  };
  response.writeHead(200, headers);
  response.end(request.method === "HEAD" ? undefined : body);
  return true;
}

function methodNotAllowed(response, allowed) {
  sendJson(response, 405, {
    error: { code: "METHOD_NOT_ALLOWED", message: `Allowed methods: ${allowed.join(", ")}` },
  }, { allow: allowed.join(", ") });
}

function codexProjectRoot(state, projectId) {
  if (!projectId || !state || typeof state !== "object") return null;
  const project = state["local-projects"]?.[projectId];
  const root = Array.isArray(project?.rootPaths) ? project.rootPaths[0] : null;
  return typeof root === "string" && root.trim() ? root : null;
}

async function readCodexProjectWorkspaces(codexStatePath) {
  try {
    const state = JSON.parse(await readFile(codexStatePath, "utf8"));
    const projects = state["local-projects"];
    if (!projects || typeof projects !== "object" || Array.isArray(projects)) return {};
    return Object.fromEntries(Object.keys(projects).flatMap((projectId) => {
      const root = codexProjectRoot(state, projectId);
      return root ? [[projectId, root]] : [];
    }));
  } catch {
    return {};
  }
}

function latestThreadCwd(value, threadId) {
  const matches = [];
  const stack = [value];
  while (stack.length > 0) {
    const candidate = stack.pop();
    if (!candidate || typeof candidate !== "object") continue;
    if (candidate.conversationId === threadId && typeof candidate.cwd === "string" && candidate.cwd.trim()) {
      matches.push(candidate);
    }
    stack.push(...(Array.isArray(candidate) ? candidate : Object.values(candidate)));
  }
  matches.sort((left, right) => Number(right.updatedAtMs ?? 0) - Number(left.updatedAtMs ?? 0));
  return matches[0]?.cwd ?? null;
}

async function resolveProjectWorkspace(project, codexProjectId, codexThreadId, codexStatePath, codexProcessesPath) {
  try {
    const state = JSON.parse(await readFile(codexStatePath, "utf8"));
    const assignment = state["thread-project-assignments"]?.[codexThreadId];
    const root = codexProjectRoot(state, project.id)
      ?? codexProjectRoot(state, codexProjectId)
      ?? codexProjectRoot(state, assignment?.projectId)
      ?? (typeof assignment?.cwd === "string" ? assignment.cwd : null);
    if (root) return root;
  } catch {}
  if (project.workspacePath) return project.workspacePath;
  if (!codexThreadId) return null;
  try {
    const processes = JSON.parse(await readFile(codexProcessesPath, "utf8"));
    return latestThreadCwd(processes, codexThreadId);
  } catch {
    return null;
  }
}

async function parseWorktrees(output) {
  const contexts = [];
  for (const block of output.trim().split(/\n\s*\n/)) {
    if (!block) continue;
    let worktreePath = "";
    let branch = null;
    let prunable = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) worktreePath = line.slice(9);
      if (line.startsWith("branch refs/heads/")) branch = line.slice(18);
      if (line.startsWith("prunable")) prunable = true;
    }
    if (!worktreePath || prunable) continue;
    try {
      await stat(worktreePath);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    contexts.push({ type: "worktree", path: worktreePath, branch });
  }
  return contexts;
}

export async function scanDevelopmentContexts(
  workspacePath,
  processEnv = process.env,
  executeFile = execFileAsync,
) {
  if (!workspacePath) return { workspacePath: null, contexts: [] };
  const environment = withoutTaskboardLauncherEnvironment(processEnv);
  try {
    const rootResult = await executeFile("git", ["-C", workspacePath, "rev-parse", "--show-toplevel"], {
      env: environment,
      timeout: 4_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const root = rootResult.stdout.trim();
    const [branchesResult, worktreesResult] = await Promise.all([
      executeFile("git", ["-C", root, "for-each-ref", "--format=%(refname:short)", "refs/heads"], {
        env: environment,
        timeout: 4_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      }),
      executeFile("git", ["-C", root, "worktree", "list", "--porcelain"], {
        env: environment,
        timeout: 4_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      }),
    ]);
    const branches = branchesResult.stdout.split("\n").map((branch) => branch.trim()).filter(Boolean);
    return {
      workspacePath: root,
      contexts: [
        ...branches.map((branch) => ({ type: "branch", branch })),
        ...(await parseWorktrees(worktreesResult.stdout)),
      ],
    };
  } catch {
    return { workspacePath, contexts: [] };
  }
}

async function discoverSkills(codexExecutable, workspacePath, processEnv) {
  const entries = await new Promise((resolve, reject) => {
    const invocation = codexInvocation(codexExecutable, ["app-server", "--stdio"]);
    const child = spawn(invocation.command, invocation.args, {
      cwd: workspacePath,
      env: processEnv,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let settled = false;
    let buffer = "";
    const timeout = setTimeout(() => {
      finish(new Error("Timed out while reading Codex skills"));
    }, 10_000);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.stdin.end();
      child.kill("SIGTERM");
      if (error) reject(error);
      else resolve(value);
    }

    function send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }

    function handleMessage(message) {
      if (message?.id === 1) {
        if (message.error) {
          finish(new Error("Codex app-server rejected initialization"));
          return;
        }
        send({ method: "initialized" });
        send({
          id: 2,
          method: "skills/list",
          params: { cwds: [workspacePath], forceReload: false },
        });
        return;
      }
      if (message?.id !== 2) return;
      if (message.error) {
        finish(new Error("Codex app-server could not list skills"));
        return;
      }
      finish(null, Array.isArray(message.result?.data) ? message.result.data : []);
    }

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          try {
            handleMessage(JSON.parse(line));
          } catch {}
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });
    child.stdin.on("error", (error) => finish(error));
    child.once("error", (error) => finish(error));
    child.once("exit", (code, signal) => {
      if (!settled) {
        finish(new Error(`Codex app-server exited before listing skills (${signal || code})`));
      }
    });
    child.once("spawn", () => {
      send({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "codex-taskboard", version: "0.1.0" },
          capabilities: { experimentalApi: true },
        },
      });
    });
  });

  const unique = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry?.skills)) continue;
    for (const skill of entry.skills) {
      if (
        !skill
        || typeof skill !== "object"
        || skill.enabled === false
        || typeof skill.name !== "string"
        || !skill.name.trim()
      ) {
        continue;
      }
      const id = skill.name.trim();
      if (unique.has(id)) continue;
      const displayName = typeof skill.interface?.displayName === "string"
        ? skill.interface.displayName.trim()
        : "";
      unique.set(id, {
        id,
        label: displayName || id,
        description: typeof skill.description === "string" ? skill.description.trim() : "",
        path: typeof skill.path === "string" ? skill.path.trim() : "",
        scope: ["user", "repo", "system", "admin"].includes(skill.scope)
          ? skill.scope
          : "user",
      });
    }
  }
  return [...unique.values()].sort((left, right) => left.label.localeCompare(right.label));
}

async function discoverMcpServers(codexExecutable, processEnv) {
  const invocation = codexInvocation(codexExecutable, ["mcp", "list", "--json"]);
  const result = await execFileAsync(invocation.command, invocation.args, {
    env: processEnv,
    timeout: 8_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const entries = JSON.parse(result.stdout);
  if (!Array.isArray(entries)) throw new Error("Codex returned an invalid MCP server list");
  return entries
    .filter((entry) => (
      entry
      && typeof entry === "object"
      && typeof entry.name === "string"
      && entry.name.trim()
      && entry.enabled !== false
    ))
    .map((entry) => ({
      id: entry.name.trim(),
      label: entry.name.trim(),
      transport: typeof entry.transport?.type === "string"
        ? entry.transport.type
        : "unknown",
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

async function discoverWorkflowCapabilities(resolved, workspacePath, processEnv) {
  const [skills, mcpServers] = await Promise.all([
    discoverSkills(resolved.codexExecutable, workspacePath, processEnv),
    discoverMcpServers(resolved.codexExecutable, processEnv),
  ]);
  return { skills, mcpServers };
}

export function resolveServerOptions(options = {}) {
  const environment = options.processEnv ?? process.env;
  const configuredDataDirectory = options.dataDirectory ?? environment.CODEX_TASKBOARD_DATA_DIR;
  const dataDirectory = configuredDataDirectory
    ? path.resolve(configuredDataDirectory)
    : path.join(PROJECT_ROOT, ".data");
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const instanceToken = String(
    options.instanceToken ?? environment.CODEX_TASKBOARD_INSTANCE_TOKEN ?? "",
  ).trim();
  if (instanceToken && !/^[a-z0-9-]{16,128}$/i.test(instanceToken)) {
    throw new Error("CODEX_TASKBOARD_INSTANCE_TOKEN must be an identifier");
  }
  const instanceSecret = String(
    options.instanceSecret ?? environment.CODEX_TASKBOARD_INSTANCE_SECRET ?? "",
  ).trim();
  if (instanceToken && !/^[a-f0-9-]{32,128}$/i.test(instanceSecret)) {
    throw new Error("CODEX_TASKBOARD_INSTANCE_SECRET must be set in launcher mode");
  }
  return {
    dataDirectory,
    databasePath: options.databasePath ?? path.join(dataDirectory, "taskboard.sqlite"),
    attachmentsDirectory: options.attachmentsDirectory ?? path.join(dataDirectory, "attachments"),
    artifactsDirectory: options.artifactsDirectory ?? path.join(dataDirectory, "artifacts"),
    cloudConfigPath: options.cloudConfigPath ?? path.join(dataDirectory, "cloud-companion.json"),
    feishuPackagesPath: options.feishuPackagesPath
      ?? process.env.CODEX_FEISHU_PACKAGES_PATH
      ?? path.join(dataDirectory, "feishu-packages.json"),
    feishuBridgeUrl: options.feishuBridgeUrl
      ?? process.env.CODEX_FEISHU_BRIDGE_URL
      ?? "http://127.0.0.1:47824",
    feishuBridgeSecret: options.feishuBridgeSecret
      ?? process.env.CODEX_FEISHU_BRIDGE_SECRET
      ?? null,
    jiraConfigPath: options.jiraConfigPath ?? path.join(dataDirectory, "jira-connection.json"),
    clientStoragePath: options.clientStoragePath ?? path.join(dataDirectory, "client-storage.json"),
    staticDirectory: options.staticDirectory ?? path.join(PROJECT_ROOT, "dist", "web"),
    skillPath: options.skillPath
      ?? environment.CODEX_TASKBOARD_SKILL_PATH
      ?? path.join(PROJECT_ROOT, "skills", "manage-taskboard", "SKILL.md"),
    codexExecutable: resolveCodexExecutable({ explicit: options.codexExecutable }),
    codexHome: options.codexHome ?? codexHome,
    codexStatePath: options.codexStatePath
      ?? path.join(codexHome, ".codex-global-state.json"),
    codexProcessesPath: options.codexProcessesPath
      ?? path.join(codexHome, "process_manager", "chat_processes.json"),
    instanceToken,
    instanceSecret,
    trustedOrigins: parseTrustedOrigins(environment[TRUSTED_ORIGINS_ENV]),
    version: String(
      options.version ?? environment.CODEX_TASKBOARD_VERSION ?? "development",
    ).trim(),
  };
}

export function resolvePort(value = process.env.CODEX_TASKBOARD_PORT ?? "47823") {
  const port = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CODEX_TASKBOARD_PORT must be an integer between 1 and 65535");
  }
  return port;
}

export function resolveHost(value = process.env.CODEX_TASKBOARD_HOST ?? "127.0.0.1") {
  const host = String(value).trim();
  if (host !== "127.0.0.1") {
    throw new Error("CODEX_TASKBOARD_HOST must be 127.0.0.1");
  }
  return host;
}

export function assertLoopbackListenAddress(address) {
  if (
    !address
    || typeof address === "string"
    || address.address !== "127.0.0.1"
  ) {
    throw new Error("Taskboard inherited listener must be bound to 127.0.0.1");
  }
  return address;
}

/**
 * Automatic Auto-Cut execution is a deployment policy, not a task-provided
 * flag.  Keep it disabled by default and accept only an explicit opt-in value
 * from the launcher environment (or a boolean supplied by tests/embedders).
 */
export function resolveAutomaticExecution(value = process.env.CODEX_TASKBOARD_ALLOW_AUTOMATIC_EXECUTION) {
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

export function createTaskboardServer(options = {}) {
  const resolved = resolveServerOptions(options);
  const serviceEnvironment = options.processEnv ?? process.env;
  const codexProcessEnvironment = withoutTaskboardLauncherEnvironment(
    serviceEnvironment,
  );
  const localAutoCutDeadlines = Object.fromEntries([
    ["environmentTimeoutMs", "CODEX_TASKBOARD_AUTOCUT_ENVIRONMENT_TIMEOUT_MS"],
    ["preflightTimeoutMs", "CODEX_TASKBOARD_AUTOCUT_PREFLIGHT_TIMEOUT_MS"],
    ["runTimeoutMs", "CODEX_TASKBOARD_AUTOCUT_RUN_TIMEOUT_MS"],
  ].flatMap(([name, variable]) => {
    const value = serviceEnvironment[variable];
    return value === undefined || value === "" ? [] : [[name, Number(value)]];
  }));
  const routePrefix = resolved.instanceToken ? `/${resolved.instanceToken}` : "";
  const database = new TaskboardDatabase(resolved.databasePath);
  const aiProviders = options.aiProviderStore ?? createAiProviderStore({ dataDirectory: resolved.dataDirectory,
    codexHome: resolved.codexHome });
  // Accounts bound from "账号接入": the Feishu app (DPAPI, read by the Bridge), this computer's
  // lark-cli login, and the Volcengine ASR keys the edit packages read from their runtime .env.
  const localAccounts = options.localAccountStore ?? createLocalAccountStore({
    dataDirectory: resolved.dataDirectory, environment: serviceEnvironment,
    larkCliPath: options.larkCliPath });
  let vmAiIntentRefresh = null;
  let vmDownloads;
  let vmDownloadsClosing = false;
  let vmRuntime;
  let vmAdapter;
  function vmLocalConfig() {
    return resolveVmDownloadConfig({ dataDirectory: resolved.dataDirectory, environment: serviceEnvironment,
      statePath: options.vmApprovalStatePath,
      envFile: options.vmDownloadEnvFile ?? (options.processEnv ? undefined : path.join(PROJECT_ROOT, "..", ".env.local")) });
  }
  async function getVmAdapter() {
    if (typeof options.getVmAdapter === "function") return options.getVmAdapter();
    if (!vmAdapter) {
      const config = vmLocalConfig();
      const context = await createFeishuApiContext({appId: config.appId, appSecret: config.appSecret});
      vmAdapter = createFeishuVmMp4Adapter({client: context.client});
    }
    return vmAdapter;
  }
  /** v3 driver step 2. Without CODEX_VM_PMO_AI_MODEL a v3 package cannot be activated, and an
   * invalid CODEX_VM_PMO_AI_TIMEOUT_MS leaves the step not configured rather than using another deadline. */
  function vmPmoAiIntentRunner(model, toolDir, timeout) {
    if (!validVmPmoAiModel(model) || !resolved.codexExecutable) return null;
    if (toolDir !== undefined && toolDir !== null && !path.isAbsolute(toolDir)) return null;
    const timeoutMs = resolveVmPmoAiTimeoutMs(timeout);
    if (timeoutMs === null) return null;
    return createVmPmoAiIntentRunner({codexExecutable: resolved.codexExecutable, model, environment: serviceEnvironment,
      toolDir: toolDir ?? defaultVmPmoAiToolDir(serviceEnvironment), timeoutMs});
  }
  /** The active AI provider's VM model overrides CODEX_VM_PMO_AI_MODEL, so switching providers in
   * local settings also switches VM AI planning. A run keeps the model frozen into its input. */
  function dynamicVmPmoAiIntent(fallbackModel, toolDir, timeout) {
    let model = fallbackModel ?? null;
    const refresh = () => aiProviders.activeVmModel().then((value) => { model = value ?? fallbackModel ?? null; }, () => {});
    void refresh();
    vmAiIntentRefresh = refresh;
    const runnerFor = (value) => vmPmoAiIntentRunner(value, toolDir, timeout);
    return {
      refresh,
      get session() { return runnerFor(model)?.session; },
      // No runner means run() blocks as not configured; the check has nothing to add then.
      async preflight() { const runner = runnerFor(model); return runner ? runner.preflight() : {ok: true}; },
      async run(input) {
        await refresh();
        const runner = runnerFor(model);
        const fail = (code) => { const error = new Error(code); error.code = code; return error; };
        if (!runner) throw fail("VM_PMO_AI_NOT_CONFIGURED");
        // The provider may have been switched after this run was prepared; never run another model.
        let frozen = null;
        try { frozen = JSON.parse(await readFile(path.join(input.context.run_dir, "input.json"), "utf8")).ai_session?.model; } catch {}
        if (frozen !== runner.session.model) throw fail("VM_PMO_AI_SESSION_CHANGED");
        return runner.run(input);
      },
    };
  }
  /** v3 driver step 6. Frames are attached as images and the same Codex sandbox reads them; a
   * missing runner blocks delivery rather than quietly leaving the picture items to a person. */
  function vmPmoQaReviewRunner(model, toolDir, timeout) {
    if (!validVmPmoAiModel(model) || !resolved.codexExecutable) return null;
    if (toolDir !== undefined && toolDir !== null && !path.isAbsolute(toolDir)) return null;
    const timeoutMs = resolveVmPmoAiTimeoutMs(timeout);
    if (timeoutMs === null) return null;
    return createVmPmoQaReviewRunner({codexExecutable: resolved.codexExecutable, model, environment: serviceEnvironment,
      toolDir: toolDir ?? defaultVmPmoAiToolDir(serviceEnvironment), timeoutMs});
  }
  /** Mirrors dynamicVmPmoAiIntent: the active provider's VM model wins, and a run is reviewed only
   * by the model frozen into its input.ai_session. */
  function dynamicVmPmoAiQaReview(fallbackModel, toolDir, timeout) {
    let model = fallbackModel ?? null;
    const refresh = () => aiProviders.activeVmModel().then((value) => { model = value ?? fallbackModel ?? null; }, () => {});
    void refresh();
    const runnerFor = (value) => vmPmoQaReviewRunner(value, toolDir, timeout);
    return {
      refresh,
      get session() { return runnerFor(model)?.session; },
      async run(input) {
        await refresh();
        const runner = runnerFor(model);
        if (!runner) { const error = new Error("VM_PMO_AI_NOT_CONFIGURED"); error.code = "VM_PMO_AI_NOT_CONFIGURED"; throw error; }
        let frozen = null;
        try { frozen = JSON.parse(await readFile(path.join(input.context.run_dir, "input.json"), "utf8")).ai_session?.model; } catch {}
        if (frozen !== runner.session.model) {
          const error = new Error("VM_PMO_AI_SESSION_CHANGED"); error.code = "VM_PMO_AI_SESSION_CHANGED"; throw error;
        }
        return runner.run(input);
      },
    };
  }
  function getVmRuntime() {
    if (vmRuntime) return vmRuntime;
    let config = {};
    try { config = vmLocalConfig(); } catch { /* Missing local configuration remains unavailable. */ }
    vmRuntime = options.vmPmoRuntime ?? createVmPmoRuntime({
      database,
      getPackage: alias => feishuPackages.get(alias),
      getActiveSubject: (key, occurredAt) => database.resolveFeishuSubjectVersionAt(key, occurredAt ?? Date.now()),
      getSubjectVersion: (key, version) => database.getFeishuSubjectVersion(key, version),
      getDownloads: getVmDownloads,
      getAdapter: getVmAdapter,
      getPolicy: () => database.getAutomaticExecutionSetting(automaticExecutionDefault),
      scheduler: resourceScheduler,
      dispatchWriteback: dispatchFeishuWritebackClaim,
      onTaskUpdated: task => events.emit("task.updated", {task}),
      runRoot: options.vmPmoRunRoot ?? config.vmPmoRunRoot ?? path.join(resolved.dataDirectory, "vm-pmo-runs"),
      pythonPath: options.vmPmoPythonPath ?? config.vmPmoPythonPath ?? null,
      aiIntent: options.vmPmoAiIntent ?? dynamicVmPmoAiIntent(options.vmPmoAiModel ?? config.vmPmoAiModel,
        options.vmPmoAiToolDir ?? config.vmPmoAiToolDir, options.vmPmoAiTimeoutMs ?? config.vmPmoAiTimeoutMs),
      // Step 6 reads the frames QA exports for its picture items; the same Codex and model do it.
      aiQaReview: options.vmPmoQaReview ?? dynamicVmPmoAiQaReview(options.vmPmoAiModel ?? config.vmPmoAiModel,
        options.vmPmoAiToolDir ?? config.vmPmoAiToolDir,
        options.vmPmoQaReviewTimeoutMs ?? config.vmPmoQaReviewTimeoutMs),
      coursePathResolver,
    });
    return vmRuntime;
  }
  async function vmPmoAvailable() {
    try { return (await getVmRuntime().ready()).available === true; } catch { return false; }
  }
  function getVmDownloads() {
    if (vmDownloadsClosing) throw new ApiError(503, "VM_DOWNLOAD_CLOSED", "VM download service is closing");
    if (vmDownloads) return vmDownloads;
    let store;
    try {
      const config = resolveVmDownloadConfig({ dataDirectory: resolved.dataDirectory, environment: serviceEnvironment,
        statePath: options.vmApprovalStatePath,
        envFile: options.vmDownloadEnvFile ?? (options.processEnv ? undefined : path.join(PROJECT_ROOT, "..", ".env.local")) });
      store = createVmApprovalStore({ file: config.statePath });
      vmDownloads = createVmDownloadService({ store,
        metadata: createVmDownloadMetadata({ database: database.database }),
        notifier: options.vmDownloadNotifier ?? createVmDownloadNotifier({ appId: config.appId, appSecret: config.appSecret }),
        session: options.vmDownloadSession,
        // The saved Shadow login is DPAPI ciphertext for the current Windows user, kept beside local data.
        sessionOptions: {
          credentialStore: options.vmCredentialStore
            ?? createVmCredentialStore({ file: path.join(resolved.dataDirectory, "vm-shadow-session.bin") }),
          openLoginPage: options.vmOpenLoginPage ?? openVmLoginPage,
        },
        defaultOutputRoot: path.join(PROJECT_ROOT, "input"),
        privateEndpoints: config.privateEndpoints,
        // A run waiting for this VMID starts again as soon as its download is verified.
        onReady: job => { void resumeVmSourceRun(job); },
      });
      void sweepReadyVmSources(vmDownloads);
      return vmDownloads;
    } catch (error) {
      store?.close();
      const code = ["VM_DOWNLOAD_CONFIG_INVALID", "VM_DOWNLOAD_STATE_AMBIGUOUS"].includes(error?.code) ? error.code : "VM_DOWNLOAD_UNAVAILABLE";
      throw new ApiError(503, code, "VM download service configuration or local state is unavailable");
    }
  }
  /** A VM video source's acquisition, for a run's source manifest: the VMID comes from the
   *  record's text field; a finished download is reused, one under way is waited for, and a
   *  missing one is applied for automatically, bound to this task and run. */
  async function vmAcquisitionForRun({ videoSource, origin, taskId, runId }) {
    const adapter = await getVmAdapter();
    const target = { baseToken: origin.baseToken, tableId: origin.tableId };
    const fields = await adapter.listFields(target);
    const field = Array.isArray(fields)
      ? fields.find((entry) => (entry.field_id ?? entry.fieldId) === videoSource.vmidFieldId)
      : null;
    if (!field || Number(field.type) !== 1) {
      throw new ApiError(409, "vm_source_field_missing", "VMID 字段不存在或不是文本字段，请检查学科配置");
    }
    const record = await adapter.getRecord({ ...target, recordId: origin.recordId });
    const keys = [field.field_id, field.fieldId, field.field_name, field.fieldName].filter(Boolean);
    const raw = keys.map((key) => record?.fields?.[key]).find((value) => value !== undefined);
    const vmid = typeof raw === "string" ? raw.trim() : "";
    if (!/^[a-f0-9]{24}$/u.test(vmid)) {
      throw new ApiError(409, "vm_source_vmid_invalid", "记录里的 VMID 不是 24 位小写十六进制");
    }
    const resolved = requestVmRunSource({ downloads: getVmDownloads(), vmid,
      department: videoSource.department, reason: videoSource.reason, taskId, runId });
    if (resolved.status === "ready") return resolved.acquisition;
    if (resolved.status === "requested") {
      throw new ApiError(409, "vm_source_requested",
        "已自动提交 VM 下载申请，下载完成后重试本轮剪辑");
    }
    throw new ApiError(409, "vm_source_not_ready",
      `VM 成片还在处理中（${resolved.job.status}），请等待下载完成`);
  }
  /** A finished VM download starts the run that was waiting for it. */
  async function resumeVmSourceRun(job) {
    const runs = selectRunsForReadyJob(database.listFeishuAutoCutRunsAwaitingVmSource(), job?.id);
    for (const run of runs) {
      try { await retryBlockedAutoCutTask(run.taskId); } catch { /* the task stays blocked for the operator */ }
    }
  }

  /** A download that finished while the app was down resumes its run after a restart too. */
  async function sweepReadyVmSources(downloads) {
    for (const run of database.listFeishuAutoCutRunsAwaitingVmSource()) {
      try {
        const job = downloads.lookupTaskRun?.({ jobId: vmApprovalJobIdForTaskRun(run.taskId, run.runId) });
        if (job?.status === "ready") await retryBlockedAutoCutTask(run.taskId);
      } catch { /* a job still in flight is left alone */ }
    }
  }

  async function retryBlockedAutoCutTask(taskId) {
    const task = database.getTask(taskId);
    if (!task || task.archivedAt !== null) return;
    const metadata = requireTrustedFeishuTask(task, { requirePackage: true });
    if (!isPhasedAutoCutOrigin(metadata)) return;
    // A derived task runs again only after the operator explicitly agrees.
    if (metadata.rerunOfTaskId || database.hasFeishuCurrentConfigRerun(task.id)) return;
    const ready = database.prepareFeishuAutoCutRetry(task.id, task.version, CODEX_AGENT_ACTOR);
    events.emit("task.updated", { task: ready });
    await startTrackedTask(ready.id, () => executionCoordinator.schedule(ready, metadata, "retry", {
      actor: CODEX_AGENT_ACTOR, autoCutRunConsent: false,
    }));
  }
  const deliveryStore = options.feishuDeliveryStore ?? createFeishuDeliveryStore({ database });
  const coursePathResolver = options.coursePathResolver ?? createWindowsCoursePathResolver();
  const directoryOperationStore = options.feishuDirectoryOperationStore
    ?? createFeishuDirectoryOperationStore({ database });
  const ensureFinalDirectory = options.ensureFinalDirectory
    ?? createFinalDirectoryEnsurer();
  const pendingFeishuReconciliations = new Set();
  const pendingLocalAutoCutRuns = new Set();
  const autoCutRunner = options.autoCutRunner ?? runLocalAutoCut;
  const artifactService = options.artifactService ?? createArtifactService({
    rootDirectory: resolved.artifactsDirectory,
  });
  const feishuPackages = options.feishuPackageStore ?? createFeishuPackageStore({
    filename: resolved.feishuPackagesPath,
    packages: options.feishuPackages,
    listReferences: typeof options.listFeishuPackageReferences === "function"
      ? options.listFeishuPackageReferences
      : (alias) => database.listPackageReferences(alias),
    validateVmPackage: record => getVmRuntime().validateVmPackage(record),
  });
  const feishuPackageApi = createFeishuPackageApi({
    store: feishuPackages,
    // the edit package calls the relay itself: its card model is checked against the relay in use
    getRelayModels: (providerId) => aiProviders.activeModels(providerId),
    getModelCatalog: async (workspacePath) => discoverAiCatalog({
      codexExecutable: resolved.codexExecutable,
      workspacePath,
      processEnv: codexProcessEnvironment,
    }),
  });

  function matchingFeishuTaskOrigin(task, origin, { requirePackage = false } = {}) {
    if (!task || !Array.isArray(task.labels) || !task.labels.includes("feishu")) return null;
    const marker = parseFeishuTaskMetadata(task.description);
    if (!marker || !origin) return null;
    for (const key of [
      "version", "source", "eventId", "rerunOfTaskId", "baseToken", "tableId", "recordId",
      "triggerField", "triggerFieldId", "triggerValue", "statusFieldId", "beforeOptionId",
      "afterOptionId", "stageId", "eventOccurredAt", "deliverySource", "mode", "executionMode",
      "subjectKey", "configVersion", "uploadMode", "packageAlias", "packageSource",
      "concurrencyGroup", "maxConcurrent", "resourceGroups",
    ]) {
      if (JSON.stringify(marker[key]) !== JSON.stringify(origin[key])) return null;
    }
    if (requirePackage && typeof origin.packageAlias !== "string") return null;
    return origin;
  }

  function trustedFeishuTaskOrigin(task, options = {}) {
    return matchingFeishuTaskOrigin(task, task ? database.getFeishuTaskOrigin(task.id) : null, options);
  }

  function requireTrustedFeishuTask(task, options = {}) {
    const origin = trustedFeishuTaskOrigin(task, options);
    if (!origin) {
      throw new ApiError(409, "TASK_NOT_STARTABLE", "This task is not a server-registered Feishu workflow task");
    }
    return origin;
  }

  function validateFeishuTaskRegistration(input, metadata) {
    const expectedSubjectKey = `${metadata.baseToken}:${metadata.tableId}`;
    if (metadata.subjectKey !== expectedSubjectKey) {
      throw new ApiError(
        409,
        "FEISHU_SUBJECT_IDENTITY_REQUIRED",
        "Feishu task origin must include the exact Base/table subject identity",
      );
    }
    const expectedProjectId = subjectProjectId(expectedSubjectKey);
    if (input.projectId !== expectedProjectId) {
      throw new ApiError(
        409,
        "FEISHU_PROJECT_ID_MISMATCH",
        "Feishu task project does not match its Base/table subject",
      );
    }
    if (input.status !== "todo" && input.status !== "blocked") {
      throw new ApiError(
        409,
        "FEISHU_TASK_INITIAL_STATUS_INVALID",
        "Feishu tasks may start only in todo or blocked",
      );
    }
    if (!Array.isArray(input.labels) || !input.labels.includes("feishu")) {
      throw new ApiError(
        400,
        "FEISHU_LABEL_REQUIRED",
        "Feishu tasks must include the feishu label",
      );
    }
  }

  function packageSnapshotFromRecord(packageRecord, packageAlias) {
    if (!packageRecord) return null;
    return {
      packageAlias: packageRecord.alias ?? packageAlias,
      packageRevision: packageRecord.revision ?? 1,
      workflowTemplate: normalizePackageWorkflowTemplate(packageRecord.workflowTemplate),
      name: packageRecord.name ?? packageRecord.projectName ?? packageRecord.alias ?? packageAlias,
      projectId: packageRecord.projectId ?? null,
      workspacePath: packageRecord.workspacePath,
      model: packageRecord.model ?? null,
      reasoningEffort: packageRecord.reasoningEffort ?? null,
      prompt: packageRecord.prompt,
      zipSourceDirectory: packageRecord.zipSourceDirectory ?? packageRecord.artifactSourcePath ?? null,
      ...(packageRecord.zipOutputMode ? { zipOutputMode: packageRecord.zipOutputMode } : {}),
      maxConcurrent: packageRecord.maxConcurrent,
      resourceGroups: packageRecord.resourceGroups,
    };
  }

  function feishuTaskDescriptionMarker(metadata) {
    const encoded = Buffer.from(JSON.stringify(metadata), "utf8").toString("base64url");
    return `<!-- feishu-codex-task:v1:${encoded} -->`;
  }

  function sameControlledContext(left, right) {
    return canonicalJson(left ?? null) === canonicalJson(right ?? null);
  }

  function sameRegistrationEnvelope(existing, registration) {
    if (!existing) return false;
    const { event, binding, controlledContext } = registration;
    const expected = {
      source: "feishu-base",
      eventId: event.eventId,
      baseToken: event.baseToken,
      tableId: event.tableId,
      recordId: event.recordId,
      statusFieldId: event.statusFieldId,
      beforeOptionId: event.beforeOptionId,
      afterOptionId: event.afterOptionId,
      stageId: binding.stageId,
      eventOccurredAt: event.occurredAt,
      deliverySource: event.deliverySource,
      subjectKey: binding.subjectKey,
      configVersion: binding.configVersion,
    };
    for (const key of Object.keys(expected)) {
      if (JSON.stringify(existing[key]) !== JSON.stringify(expected[key])) return false;
    }
    return sameControlledContext(existing.controlledContext, controlledContext);
  }

  function sameStageRegistration(existing, expected) {
    if (!existing) return false;
    for (const key of [
      "source", "eventId", "baseToken", "tableId", "recordId", "statusFieldId",
      "beforeOptionId", "afterOptionId", "stageId", "eventOccurredAt", "deliverySource", "subjectKey",
      "configVersion", "packageAlias", "executionMode", "uploadMode",
    ]) {
      if (JSON.stringify(existing[key]) !== JSON.stringify(expected[key])) return false;
    }
    return sameControlledContext(existing.controlledContext, expected.controlledContext);
  }

  function requireConfigRerunParent(taskId, version) {
    const task = database.getTask(taskId);
    if (!task) throw new ApiError(404, "TASK_NOT_FOUND", "The source task does not exist");
    if (task.version !== version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
    const origin = requireTrustedFeishuTask(task, { requirePackage: true });
    const snapshot = database.getFeishuTaskPackageSnapshot(task.id);
    if (!isPhasedAutoCutOrigin(origin) || origin.deliverySource === "simulation"
      || !isZipWorkflowTemplate(snapshot?.workflowTemplate)
      || task.status !== "blocked" || task.archivedAt !== null
      || database.listFeishuAutoCutRuns(task.id).at(-1)?.state !== "blocked"
      || database.getFeishuExecution(task.id)
      || database.listTaskAiStarts().some(claim => claim.taskId === task.id)) {
      throw new ApiError(409, "AUTOCUT_RERUN_NOT_ALLOWED", "Only a trusted, blocked production Auto-Cut task can use the current configuration");
    }
    return { task, origin, snapshot };
  }

  function requireCurrentConfigForRerun(parent, expectedConfigVersion = null) {
    const subject = database.resolveFeishuSubjectVersionAt(parent.origin.subjectKey, Date.now());
    if (!subject || (expectedConfigVersion !== null && subject.configVersion !== expectedConfigVersion)) {
      throw new ApiError(409, "AUTOCUT_CURRENT_CONFIG_UNAVAILABLE", "The enabled configuration changed or is unavailable. Refresh and retry.");
    }
    if (subject.baseToken !== parent.origin.baseToken || subject.tableId !== parent.origin.tableId
      || subject.workflowTemplate?.id === "vm_pmo_review_video"
      || subject.packageRoute?.packageAlias !== parent.origin.packageAlias) {
      throw new ApiError(409, "AUTOCUT_RERUN_BINDING_MISMATCH", "The current configuration must keep the source subject and Auto-Cut package");
    }
    if (subject.stages?.[parent.origin.stageId]?.enabled !== true) {
      throw new ApiError(409, "STAGE_DISABLED", "The source task's stage is not enabled in the current configuration");
    }
    return subject;
  }

  async function createCanonicalFeishuStageTask(registration, actor, rerunParent = null) {
    const { event, binding, controlledContext } = registration;
    const separator = binding.subjectKey.indexOf(":");
    if (
      separator <= 0
      || separator === binding.subjectKey.length - 1
      || binding.subjectKey.indexOf(":", separator + 1) !== -1
      || binding.subjectKey.slice(0, separator) !== event.baseToken
      || binding.subjectKey.slice(separator + 1) !== event.tableId
    ) {
      throw new ApiError(409, "FEISHU_SUBJECT_IDENTITY_REQUIRED", "Stage registration identity does not match its Base/table");
    }

    const identity = {
      baseToken: event.baseToken,
      tableId: event.tableId,
      recordId: event.recordId,
      statusFieldId: event.statusFieldId,
      stageId: binding.stageId,
      eventId: event.eventId,
    };
    if (!rerunParent) database.assertFeishuEventNotDeleted(stageRegistrationOrigin(registration), { registration: true });
    const existing = rerunParent ? null : database.findFeishuTaskByEventId(event.eventId);
    if (existing) {
      const existingOrigin = database.getFeishuTaskRegistrationOrigin(existing.id);
      if (!sameRegistrationEnvelope(existingOrigin, registration)) {
        throw new ApiError(409, "FEISHU_EVENT_BINDING_CONFLICT", "This Feishu event is already bound to a different task or stage");
      }
      return { task: existing, created: false };
    }

    const subjectVersion = database.getFeishuSubjectVersion(binding.subjectKey, binding.configVersion);
    if (!subjectVersion) {
      throw new ApiError(409, "STALE_STAGE_EVENT", "The referenced Feishu workflow version does not exist");
    }
    const activeVersion = event.occurredAt === undefined
      ? subjectVersion.lifecycle === "enabled" ? subjectVersion : null
      : database.resolveFeishuSubjectVersionAt(binding.subjectKey, event.occurredAt);
    if (!activeVersion || activeVersion.configVersion !== binding.configVersion) {
      throw new ApiError(409, "STALE_STAGE_EVENT", "The Feishu event did not occur during the configured workflow version");
    }
    if (subjectVersion.baseToken !== event.baseToken || subjectVersion.tableId !== event.tableId) {
      throw new ApiError(409, "FEISHU_SUBJECT_IDENTITY_REQUIRED", "Stage registration subject identity is invalid");
    }
    const packageAlias = subjectVersion.packageRoute?.packageAlias;
    const packageRecord = typeof feishuPackages.get === "function"
      ? await feishuPackages.get(packageAlias)
      : (await feishuPackages.read())[packageAlias] ?? null;
    if (!packageRecord) {
      throw new ApiError(409, "UNKNOWN_PACKAGE_ALIAS", "The configured Auto-Cut package is not available");
    }
    if (packageRecord.state && packageRecord.state !== "enabled") {
      throw new ApiError(409, "PACKAGE_DISABLED", "The configured Auto-Cut package is disabled");
    }
    await assertExecutablePackageWorkflow(packageRecord);
    const stage = subjectVersion.stages?.[binding.stageId];
    if (!stage || stage.enabled !== true) {
      throw new ApiError(409, "STAGE_DISABLED", "The referenced Auto-Cut stage is disabled");
    }
    const stageStatusField = binding.stageId === "initial"
      ? subjectVersion.statusField
      : subjectVersion.reviewStatusField ?? subjectVersion.statusField;
    if (!rerunParent && (
      stageStatusField?.fieldId !== event.statusFieldId
      || stage.trigger?.fieldId !== event.statusFieldId
      || (
        stage.trigger?.optionId !== event.afterOptionId
        && !(binding.stageId === "initial" && stage.reviseTrigger?.optionId === event.afterOptionId)
      )
      || event.beforeOptionId === event.afterOptionId
    )) {
      throw new ApiError(409, "FEISHU_STAGE_BINDING_MISMATCH", "The Feishu status edge does not match the configured stage");
    }

    let stageSnapshot = structuredClone(stage);
    const delivery = subjectVersion.delivery;
    const requiresCourseBinding = delivery?.version === 1
      && event.deliverySource !== "simulation"
      && (subjectVersion.upload?.enabled !== false || delivery.finalDirectoryTrigger?.enabled === true);
    if (requiresCourseBinding) {
      const courseIdentity = {
        baseToken: event.baseToken,
        tableId: event.tableId,
        recordId: event.recordId,
      };
      let courseBinding = deliveryStore.getCourseBinding(courseIdentity);
      if (!courseBinding) {
        if (!controlledContext.courseName) {
          throw new ApiError(409, "COURSE_NAME_UNAVAILABLE", "The configured course naming field is empty or invalid");
        }
        let resolvedPaths;
        try {
          resolvedPaths = await previewCoursePath({
            rootPath: delivery.rootPath,
            courseName: controlledContext.courseName,
          }, coursePathResolver);
          courseBinding = deliveryStore.ensureCourseBinding({
            identity: courseIdentity,
            subjectVersion: binding.configVersion,
            namingValue: controlledContext.courseName,
            resolvedPaths,
            trustedEventId: event.eventId,
          });
        } catch (error) {
          const code = typeof error?.code === "string" && error.code.trim()
            ? error.code.trim() : "COURSE_BINDING_FAILED";
          throw new ApiError(409, code, "The configured course delivery directory could not be bound");
        }
      }
      stageSnapshot = {
        ...stageSnapshot,
        artifactTargetPath: deriveStageDestination(courseBinding, binding.stageId),
      };
    }

    const packageSnapshot = packageSnapshotFromRecord(packageRecord, packageAlias);
    const executionMode = event.deliverySource === "simulation"
      ? "manual"
      : (subjectVersion.execution?.mode === "automatic" ? "automatic" : "manual");
    const uploadMode = subjectVersion.upload?.enqueueMode === "automatic" ? "automatic" : "manual";
    const triggerField = stageStatusField?.fieldName ?? event.statusFieldId;
    const origin = {
      version: 1,
      source: "feishu-base",
      eventId: event.eventId,
      ...(rerunParent?.origin.rerunOfTaskId ? { rerunOfTaskId: rerunParent.origin.rerunOfTaskId } : {}),
      baseToken: event.baseToken,
      tableId: event.tableId,
      recordId: event.recordId,
      triggerField,
      triggerFieldId: event.statusFieldId,
      triggerValue: stage.trigger.value,
      statusFieldId: event.statusFieldId,
      beforeOptionId: event.beforeOptionId,
      afterOptionId: event.afterOptionId,
      stageId: binding.stageId,
      ...(event.occurredAt === undefined ? {} : { eventOccurredAt: event.occurredAt }),
      ...(event.deliverySource === "simulation" ? { deliverySource: "simulation" } : {}),
      mode: executionMode,
      executionMode,
      subjectKey: binding.subjectKey,
      configVersion: binding.configVersion,
      uploadMode,
      packageAlias,
      packageSource: "subject-config",
      concurrencyGroup: `autocut:${packageAlias}`,
      maxConcurrent: packageRecord.maxConcurrent,
      resourceGroups: packageSnapshot.resourceGroups,
      stageSnapshot,
      controlledContext: structuredClone(controlledContext),
    };
    const eventRows = rerunParent ? [] : database.findFeishuTaskByRegistrationEvent(identity);
    if (eventRows.some((entry) => !sameStageRegistration(database.getFeishuTaskOrigin(entry.task.id), origin))) {
      throw new ApiError(409, "FEISHU_EVENT_BINDING_CONFLICT", "This Feishu event is already bound to a different stage");
    }
    const marker = {
      version: 1,
      source: "feishu-base",
      eventId: event.eventId,
      ...(rerunParent?.origin.rerunOfTaskId ? { rerunOfTaskId: rerunParent.origin.rerunOfTaskId } : {}),
      baseToken: event.baseToken,
      tableId: event.tableId,
      recordId: event.recordId,
      triggerField,
      triggerFieldId: event.statusFieldId,
      triggerValue: stage.trigger.value,
      statusFieldId: event.statusFieldId,
      beforeOptionId: event.beforeOptionId,
      afterOptionId: event.afterOptionId,
      stageId: binding.stageId,
      ...(event.occurredAt === undefined ? {} : { eventOccurredAt: event.occurredAt }),
      ...(event.deliverySource === "simulation" ? { deliverySource: "simulation" } : {}),
      mode: executionMode,
      executionMode,
      subjectKey: binding.subjectKey,
      configVersion: binding.configVersion,
      uploadMode,
      packageAlias,
      packageSource: "subject-config",
      concurrencyGroup: `autocut:${packageAlias}`,
      maxConcurrent: packageRecord.maxConcurrent,
      resourceGroups: origin.resourceGroups,
    };
    const taskInput = {
      projectId: subjectProjectId(binding.subjectKey),
      title: feishuStageTaskTitle({
        tableName: subjectVersion.tableName,
        recordId: event.recordId,
        nameSuffix: stage.nameSuffix,
        namingDisplayValue: controlledContext.namingDisplayValue,
      }),
      description: `${feishuTaskDescriptionMarker(marker)}\n\n${subjectVersion.tableName ?? "Auto-Cut"} ${stage.nameSuffix}`,
      status: "todo",
      priority: "high",
      labels: ["feishu"],
      sortOrder: undefined,
      threadId: undefined,
      threadBinding: undefined,
      developmentContext: null,
      startDate: null,
      dueDate: null,
      recurrence: null,
      actor,
      assignee: actor,
      feishuOrigin: origin,
      packageSnapshot,
    };
    if (rerunParent) {
      const task = database.prepareFeishuCurrentConfigRerun(rerunParent.task.id, rerunParent.task.version, taskInput, () => {
        assertTaskStartAllowed();
        const parent = requireConfigRerunParent(rerunParent.task.id, rerunParent.task.version);
        if (!sameControlledContext(parent.origin, rerunParent.origin)) {
          throw new ApiError(409, "AUTOCUT_RERUN_BINDING_MISMATCH", "The source task binding changed");
        }
        requireCurrentConfigForRerun(parent, binding.configVersion);
      });
      return { task, created: false };
    }
    try {
      const task = database.createTask(taskInput);
      return { task, created: true };
    } catch (error) {
      // A concurrent Bridge delivery may have won the unique event index.
      const winner = database.findFeishuTaskByEventId(event.eventId);
      if (winner) {
        const winnerOrigin = database.getFeishuTaskRegistrationOrigin(winner.id);
        if (sameStageRegistration(winnerOrigin, origin)) return { task: winner, created: false };
        throw new ApiError(409, "FEISHU_EVENT_BINDING_CONFLICT", "This Feishu event is already bound to a different task or stage");
      }
      throw error;
    }
  }
  async function createCanonicalFinalDirectoryOperation(registration) {
    const { event, binding, controlledContext } = registration;
    if (event.deliverySource === "simulation") {
      throw new ApiError(
        409,
        "SIMULATION_DIRECTORY_OPERATION_FORBIDDEN",
        "Simulated events cannot create course directories",
      );
    }
    const separator = binding.subjectKey.indexOf(":");
    if (
      separator <= 0
      || separator === binding.subjectKey.length - 1
      || binding.subjectKey.indexOf(":", separator + 1) !== -1
      || binding.subjectKey.slice(0, separator) !== event.baseToken
      || binding.subjectKey.slice(separator + 1) !== event.tableId
    ) {
      throw new ApiError(409, "FEISHU_SUBJECT_IDENTITY_REQUIRED", "Directory operation identity does not match its Base/table");
    }
    const subjectVersion = database.getFeishuSubjectVersion(binding.subjectKey, binding.configVersion);
    if (!subjectVersion) {
      throw new ApiError(409, "STALE_STAGE_EVENT", "The referenced Feishu workflow version does not exist");
    }
    const activeVersion = event.occurredAt === undefined
      ? subjectVersion.lifecycle === "enabled" ? subjectVersion : null
      : database.resolveFeishuSubjectVersionAt(binding.subjectKey, event.occurredAt);
    if (!activeVersion || activeVersion.configVersion !== binding.configVersion) {
      throw new ApiError(409, "STALE_STAGE_EVENT", "The Feishu event did not occur during the configured workflow version");
    }
    if (subjectVersion.baseToken !== event.baseToken || subjectVersion.tableId !== event.tableId) {
      throw new ApiError(409, "FEISHU_SUBJECT_IDENTITY_REQUIRED", "Directory operation subject identity is invalid");
    }
    const trigger = subjectVersion.delivery?.version === 1
      ? subjectVersion.delivery.finalDirectoryTrigger
      : null;
    if (!trigger?.enabled || trigger.fieldId !== event.fieldId || trigger.optionId !== event.afterOptionId
      || event.beforeOptionId === event.afterOptionId) {
      throw new ApiError(409, "FINAL_DIRECTORY_TRIGGER_MISMATCH", "The Feishu status edge does not match the final-directory trigger");
    }

    const courseIdentity = {
      baseToken: event.baseToken,
      tableId: event.tableId,
      recordId: event.recordId,
    };
    let courseBinding = deliveryStore.getCourseBinding(courseIdentity);
    if (!courseBinding) {
      let resolvedPaths;
      try {
        resolvedPaths = await previewCoursePath({
          rootPath: subjectVersion.delivery.rootPath,
          courseName: controlledContext.courseName,
        }, coursePathResolver);
        courseBinding = deliveryStore.ensureCourseBinding({
          identity: courseIdentity,
          subjectVersion: binding.configVersion,
          namingValue: controlledContext.courseName,
          resolvedPaths,
          trustedEventId: event.eventId,
        });
      } catch (error) {
        const code = typeof error?.code === "string" && error.code.trim()
          ? error.code.trim() : "COURSE_BINDING_FAILED";
        throw new ApiError(409, code, "The configured course delivery directory could not be bound");
      }
    }
    const registered = directoryOperationStore.registerFinalDirectoryOperation({
      event,
      subjectKey: binding.subjectKey,
      configVersion: binding.configVersion,
      courseBinding: {
        bindingId: courseBinding.bindingId,
        baseToken: courseBinding.baseToken,
        tableId: courseBinding.tableId,
        recordId: courseBinding.recordId,
        actualRoot: courseBinding.actualRoot,
        coursePath: courseBinding.coursePath,
      },
    });
    if (registered.operation.state === "succeeded") return registered;
    try {
      await ensureFinalDirectory({
        bindingId: courseBinding.bindingId,
        baseToken: courseBinding.baseToken,
        tableId: courseBinding.tableId,
        recordId: courseBinding.recordId,
        actualRoot: courseBinding.actualRoot,
        coursePath: courseBinding.coursePath,
      });
    } catch (error) {
      const code = typeof error?.code === "string" && error.code.trim()
        ? error.code.trim() : "FINAL_DIRECTORY_CREATE_FAILED";
      throw new ApiError(503, code, "The final course directory could not be created");
    }
    return {
      operation: directoryOperationStore.markFinalDirectoryOperationSucceeded(registered.operation.id),
      created: registered.created,
    };
  }

  const resourceScheduler = options.resourceScheduler ?? createResourceScheduler();
  const automaticExecutionDefault = options.allowAutomaticExecution === undefined
    ? resolveAutomaticExecution()
    : options.allowAutomaticExecution === true;
  // Sampled in the background so a dashboard read never touches the network.
  // Every probe here is a read: nothing starts, wakes or re-authenticates.
  const linkHealth = options.linkHealthMonitor ?? createLinkHealthMonitor({
    bridgeUrl: () => {
      const url = new URL(resolved.feishuBridgeUrl);
      return url.protocol === "http:" && url.hostname === "127.0.0.1" ? url : null;
    },
    vmSession: () => (vmDownloads ? vmDownloads.snapshot().session : null),
    automaticExecution: () => database.getAutomaticExecutionSetting(automaticExecutionDefault),
  });
  function automaticExecutionEnabled() {
    try { return database.getAutomaticExecutionSetting(automaticExecutionDefault).enabled; }
    catch { return false; }
  }
  function assertAutomaticStartAllowed(trigger, expectedVersion = null) {
    if (trigger === "automatic" && (!automaticExecutionEnabled()
      || (expectedVersion !== null && database.getAutomaticExecutionSetting(automaticExecutionDefault).version !== expectedVersion))) {
      throw new ApiError(409, "AUTOMATIC_EXECUTION_DISABLED", "Automatic execution is disabled in local settings");
    }
  }
  const taskStartAbortController = new AbortController();
  const taskStartOperations = new Set();
  const localAutoCutRunAborts = new Map();
  let closing = false;

  function assertTaskStartAllowed(signal = taskStartAbortController.signal) {
    if (closing || signal?.aborted) {
      throw new ApiError(503, "SERVER_SHUTTING_DOWN", "Taskboard is shutting down");
    }
  }

  function startTrackedTask(taskId, callback) {
    let tracked;
    tracked = Promise.resolve().then(callback);
    const operation = { taskId, promise: tracked };
    taskStartOperations.add(operation);
    void tracked.finally(() => taskStartOperations.delete(operation)).catch(() => {});
    return tracked;
  }

  async function settleTaskStarts() {
    while (taskStartOperations.size > 0) {
      await Promise.allSettled([...taskStartOperations].map((operation) => operation.promise));
    }
  }

  function cancelQueuedTaskStarts() {
    if (typeof resourceScheduler.cancel !== "function") return;
    for (const operation of taskStartOperations) {
      resourceScheduler.cancel(operation.taskId);
    }
  }

  async function syncFeishuSubjectToBridge(subject, { lifecycle, expectedVersion }) {
    let bridgeUrl;
    try {
      bridgeUrl = new URL(resolved.feishuBridgeUrl);
    } catch {
      throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    if (bridgeUrl.protocol !== "http:" || bridgeUrl.hostname !== "127.0.0.1") {
      throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    const isVm = subject.workflowTemplate?.id === "vm_pmo_review_video";
    const courseNamingField = isVm ? null : courseNamingFieldForBridge(subject);
    const safeSubject = isVm ? {
      subjectKey: subject.subjectKey, baseToken: subject.baseToken, baseName: subject.baseName,
      tableId: subject.tableId, tableName: subject.tableName, displayEnabled: subject.displayEnabled,
      lifecycle, configVersion: subject.configVersion,
      createdAt: subject.createdAt, updatedAt: subject.updatedAt,
      workflowTemplate: structuredClone(subject.workflowTemplate),
      vmWorkflow: { ...structuredClone(subject.vmWorkflow),
        finalArchive: { ...structuredClone(subject.vmWorkflow.finalArchive), directoryPath: null } },
      title: structuredClone(subject.title),
      statusField: structuredClone(subject.statusField), execution: structuredClone(subject.execution),
      packageRoute: structuredClone(subject.packageRoute),
    } : {
      subjectKey: subject.subjectKey,
      baseToken: subject.baseToken,
      baseName: subject.baseName,
      tableId: subject.tableId,
      tableName: subject.tableName,
      displayEnabled: subject.displayEnabled,
      lifecycle,
      configVersion: subject.configVersion,
      ...(subject.statusField ? { statusField: structuredClone(subject.statusField) } : {}),
      ...(subject.reviewStatusField !== undefined ? { reviewStatusField: structuredClone(subject.reviewStatusField) } : {}),
      ...(subject.documentField ? { documentField: structuredClone(subject.documentField) } : {}),
      ...(subject.namingField ? { namingField: namingFieldForBridge(subject) } : {}),
      ...(courseNamingField ? { courseNamingField } : {}),
      ...(subject.stages ? {
        stages: safeBridgeStages(subject.stages),
      } : {}),
      trigger: subject.trigger,
      title: subject.title,
      execution: subject.execution,
      packageRoute: subject.packageRoute,
      ...(subject.delivery ? {
        delivery: {
          ...structuredClone(subject.delivery),
          // Root paths are local Taskboard bindings. The Bridge only needs
          // the field and option rule to classify an incoming event.
          rootPath: null,
        },
      } : {}),
      upload: {
        ...subject.upload,
        // Upload locations are Taskboard-local bindings and are never sent to
        // the Bridge workflow catalog during lifecycle synchronization.
        artifactSourcePath: null,
        targetPath: null,
      },
    };
    let response;
    try {
      response = await fetch(new URL("/api/feishu/workflow/sync", bridgeUrl), {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-feishu-bridge-client": "taskboard",
          ...(resolved.feishuBridgeSecret ? { "x-feishu-bridge-secret": resolved.feishuBridgeSecret } : {}),
        },
        body: JSON.stringify({ lifecycle, expectedVersion, subject: safeSubject }),
      });
    } catch {
      throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!response.ok || !payload?.subject) {
      const code = safeFeishuSyncErrorCode(payload?.error?.code);
      throw new ApiError(response.status >= 400 ? response.status : 502, code, "Feishu workflow synchronization failed");
    }
    return payload.subject;
  }
  async function inspectFeishuShareImportWithBridge(configuration, { sourceConfiguration = null } = {}) {
    let bridgeUrl;
    try {
      bridgeUrl = new URL(resolved.feishuBridgeUrl);
    } catch {
      throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    if (bridgeUrl.protocol !== "http:" || bridgeUrl.hostname !== "127.0.0.1") {
      throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    let response;
    try {
      response = await fetch(new URL("/api/feishu/workflow/share/import", bridgeUrl), {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-feishu-bridge-client": "local-operator",
        },
        body: JSON.stringify({
          configuration: bridgeShareInspectionConfiguration(configuration, sourceConfiguration),
          dryRun: true,
        }),
      });
    } catch {
      throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!response.ok || !payload || typeof payload !== "object" || !Array.isArray(payload.diagnostics)) {
      throw new ApiError(
        response.status >= 400 ? response.status : 502,
        "FEISHU_WORKFLOW_SHARE_IMPORT_FAILED",
        "Feishu workflow share inspection failed",
      );
    }
    return { diagnostics: normalizeBridgeShareDiagnostics(payload.diagnostics, configuration) };
  }
  /**
   * Forward one dashboard operator action to the Bridge. Only the three fixed
   * Bridge paths are reachable, always with the shared Bridge secret; the
   * response is reduced to safe fields before it reaches the browser.
   */
  async function callBridgeOperation(path, method, body = null) {
    let bridgeUrl;
    try {
      bridgeUrl = new URL(resolved.feishuBridgeUrl);
    } catch {
      throw new ApiError(503, "BRIDGE_OPERATION_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    if (bridgeUrl.protocol !== "http:" || bridgeUrl.hostname !== "127.0.0.1"
      || typeof resolved.feishuBridgeSecret !== "string" || !resolved.feishuBridgeSecret.trim()) {
      throw new ApiError(503, "BRIDGE_OPERATION_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    let response;
    try {
      response = await fetch(new URL(path, bridgeUrl), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: {
          ...(method === "GET" ? {} : { "content-type": "application/json" }),
          "x-feishu-bridge-client": "taskboard",
          "x-feishu-bridge-secret": resolved.feishuBridgeSecret,
        },
        ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
      });
    } catch {
      throw new ApiError(503, "BRIDGE_OPERATION_UNAVAILABLE", "Feishu Bridge is unavailable");
    }
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!response.ok) {
      const code = typeof payload?.error?.code === "string" && /^[A-Z][A-Z0-9_]{1,100}$/u.test(payload.error.code)
        ? payload.error.code : "BRIDGE_OPERATION_FAILED";
      const status = response.status >= 400 && response.status < 500 ? response.status : 502;
      throw new ApiError(status, code, "Feishu Bridge request failed");
    }
    return payload;
  }
  async function manageFeishuBaseSubscription(baseToken, operation) {
    let bridgeUrl;
    try {
      bridgeUrl = new URL(resolved.feishuBridgeUrl);
    } catch {
      throw new ApiError(503, "FEISHU_SUBSCRIPTION_UNAVAILABLE", "Feishu Base subscription is unavailable");
    }
    if (bridgeUrl.protocol !== "http:" || bridgeUrl.hostname !== "127.0.0.1"
      || typeof resolved.feishuBridgeSecret !== "string" || !resolved.feishuBridgeSecret.trim()) {
      throw new ApiError(503, "FEISHU_SUBSCRIPTION_UNAVAILABLE", "Feishu Base subscription is unavailable");
    }
    const method = operation === "get" ? "GET" : operation === "subscribe" ? "POST" : operation === "unsubscribe" ? "DELETE" : null;
    if (!method) throw new ApiError(400, "INVALID_FIELD", "Invalid Feishu Base subscription operation");
    let response;
    try {
      response = await fetch(new URL(`/api/feishu/workflow/bases/${encodeURIComponent(baseToken)}/subscription`, bridgeUrl), {
        method,
        redirect: "error",
        headers: {
          ...(method === "GET" ? {} : { "content-type": "application/json" }),
          "x-feishu-bridge-client": "taskboard",
          "x-feishu-bridge-secret": resolved.feishuBridgeSecret,
        },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
    } catch {
      throw new ApiError(503, "FEISHU_SUBSCRIPTION_UNAVAILABLE", "Feishu Base subscription is unavailable");
    }
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!response.ok) throw feishuSubscriptionError(payload);
    if (!payload?.subscription || typeof payload.subscription.subscribed !== "boolean") {
      throw new ApiError(502, "FEISHU_SUBSCRIPTION_INVALID_RESPONSE", "Feishu Base subscription response is invalid");
    }
    return { subscribed: payload.subscription.subscribed };
  }
  const feishuWorkflowStore = createFeishuWorkflowStore({
    database,
    validateVmWorkflowActivation: input => getVmRuntime().validateActivation(input),
    validatePackageWorkflow: async (alias) => {
      const record = typeof feishuPackages.get === "function"
        ? await feishuPackages.get(alias) : (await feishuPackages.read())[alias];
      if (record) await assertExecutablePackageWorkflow(record);
    },
    // Read the registered template only; packageOptions follow document_edit_zip packages.
    packageWorkflowTemplate: async (alias) => {
      const record = typeof feishuPackages.get === "function"
        ? await feishuPackages.get(alias) : (await feishuPackages.read())[alias];
      if (!record) return null;
      try { return normalizePackageWorkflowTemplate(record.workflowTemplate); } catch { return null; }
    },
    // Optional inputs the package declares (document_writeback_anchor), read from its manifest.
    packageInputs: async (alias) => {
      const record = typeof feishuPackages.get === "function"
        ? await feishuPackages.get(alias) : (await feishuPackages.read())[alias];
      return record ? packageInterfaceInputs(record) : [];
    },
    // Packages that declare their ZIP output directory supply the subject's source root.
    packageZipSourceDirectory: async (alias) => {
      const record = typeof feishuPackages.get === "function"
        ? await feishuPackages.get(alias) : (await feishuPackages.read())[alias];
      return record?.zipSourceDirectory ?? record?.artifactSourcePath ?? null;
    },
    packageAliases: async () => (typeof feishuPackages.list === "function"
      ? (await feishuPackages.list()).filter((record) => record.state === "enabled").map((record) => record.alias)
      : Object.keys(await feishuPackages.read()).filter((alias) => alias)),
    syncSubject: typeof options.feishuWorkflowSync === "function"
      ? options.feishuWorkflowSync
      : syncFeishuSubjectToBridge,
  });
  const feishuPackageWorkflowDrafts = createFeishuPackageWorkflowDrafts({
    database, packageStore: feishuPackages, workflowStore: feishuWorkflowStore,
  });
  const packageBoardSettings = createPackageBoardSettings({
    database, packageStore: feishuPackages,
    getPackageBoard: scope => getVmRuntime().getPackageBoard(scope),
  });
  const feishuSubjectShareApi = createFeishuSubjectShareApi({
    database, packageStore: feishuPackages, workflowStore: feishuWorkflowStore,
  });
  const feishuWorkflowApi = createFeishuWorkflowApi({
    database,
    store: feishuWorkflowStore,
    inspectShareImport: typeof options.feishuWorkflowShareImport === "function"
      ? options.feishuWorkflowShareImport
      : inspectFeishuShareImportWithBridge,
    manageBaseSubscription: manageFeishuBaseSubscription,
    previewBase: async (url) => {
      let bridgeUrl;
      try {
        bridgeUrl = new URL(resolved.feishuBridgeUrl);
      } catch {
        throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge preview is unavailable");
      }
      if (bridgeUrl.protocol !== "http:" || bridgeUrl.hostname !== "127.0.0.1") {
        throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge preview is unavailable");
      }
      let response;
      try {
        response = await fetch(new URL("/api/feishu/base-preview", bridgeUrl), {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            "x-feishu-bridge-client": "taskboard",
            "x-feishu-bridge-secret": resolved.feishuBridgeSecret,
          },
          body: JSON.stringify({ url }),
        });
      } catch {
        throw new ApiError(503, "FEISHU_BRIDGE_UNAVAILABLE", "Feishu Bridge preview is unavailable");
      }
      let payload;
      try { payload = await response.json(); } catch { payload = null; }
      if (!response.ok) {
        throw feishuPreviewError(payload);
      }
      const preview = normalizeFeishuPreviewPayload(payload);
      if (!preview) {
        throw feishuPreviewError({ error: { code: "FEISHU_METADATA_INVALID_RESPONSE" } });
      }
      return { ...preview, sourceUrlLabel: url };
    },
  });
  function notifyBlockedTask(task) {
    if (task?.status !== "blocked") return;
    try {
      const origin = database.getFeishuTaskOrigin(task.id);
      const transition = database.latestTaskStatusChange(task.id);
      const subject = origin && database.getFeishuSubjectVersion(origin.subjectKey, origin.configVersion);
      const runs = database.listFeishuAutoCutRuns(task.id);
      const notification = describeBlockedFeishuTask({ task, transition, origin, subject, latestRun: runs.at(-1) });
      if (notification) void getVmDownloads().notifyWorkflowBlocked(notification).catch(() => {});
    } catch {}
  }
  const events = new EventHub({ onTaskUpdated: notifyBlockedTask });
  async function dispatchFeishuWritebackClaim(claim) {
    let bridgeUrl;
    try {
      bridgeUrl = new URL(resolved.feishuBridgeUrl);
    } catch {
      throw new ApiError(503, "WRITEBACK_UNAVAILABLE", "Feishu writeback is unavailable");
    }
    if (bridgeUrl.protocol !== "http:" || bridgeUrl.hostname !== "127.0.0.1"
      || typeof resolved.feishuBridgeSecret !== "string" || !resolved.feishuBridgeSecret.trim()) {
      throw new ApiError(503, "WRITEBACK_UNAVAILABLE", "Feishu writeback is unavailable");
    }
    let response;
    try {
      response = await fetch(new URL("/api/feishu/workflow/writeback", bridgeUrl), {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-feishu-bridge-client": "taskboard",
          "x-feishu-bridge-secret": resolved.feishuBridgeSecret,
        },
        body: JSON.stringify(claim),
      });
    } catch {
      throw new ApiError(503, "WRITEBACK_UNAVAILABLE", "Feishu writeback is unavailable");
    }
    let payload;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok) {
      const code = typeof payload?.error?.code === "string" && /^[A-Z0-9_]{1,128}$/u.test(payload.error.code)
        ? payload.error.code
        : "FEISHU_WRITEBACK_FAILED";
      throw new ApiError(response.status >= 400 ? response.status : 502, code, "Feishu writeback failed");
    }
    if (!payload?.writeback || !["updated", "already_applied"].includes(payload.writeback.outcome)) {
      throw new ApiError(502, "WRITEBACK_INVALID_RESPONSE", "Feishu writeback returned an invalid response");
    }
    return payload.writeback;
  }

  async function interruptLocalAutoCutRun(taskId) {
    const active = localAutoCutRunAborts.get(taskId);
    if (!active) return false;
    active.controller.abort();
    await active.completion;
    return true;
  }
  const writebackWorker = options.writebackWorker ?? createFeishuWritebackWorker({
    store: deliveryStore,
    dispatch: dispatchFeishuWritebackClaim,
    onUpdate: (writeback) => events.emit("feishu.writeback.updated", { writeback }),
  });
  const uploadWorker = options.uploadWorker ?? createArtifactUploadWorker({
    database,
    artifactService,
    validateTaskForCompletion: (task, origin) => Boolean(
      task?.status === "done" && matchingFeishuTaskOrigin(task, origin),
    ),
    onUpdate: (upload) => events.emit("artifact.upload.updated", {
      upload,
      task: upload?.taskId ? database.getTask(upload.taskId) : null,
    }),
    onPublished: enqueuePublishedDeliveryWritebacks,
  });
  function emitArtifactUploadUpdated(upload) {
    events.emit("artifact.upload.updated", {
      upload,
      task: upload?.taskId ? database.getTask(upload.taskId) : null,
    });
  }

  function wakeUploadWorker() {
    void Promise.resolve(uploadWorker.wake()).catch((error) => {
      console.error(`Artifact upload worker wake failed: ${error?.code ?? "UPLOAD_WORKER_FAILED"}`);
    });
  }

  function startUploadWorker() {
    void Promise.resolve(uploadWorker.start()).catch((error) => {
      console.error(`Artifact upload worker start failed: ${error?.code ?? "UPLOAD_WORKER_FAILED"}`);
    });
  }

  function wakeWritebackWorker() {
    void Promise.resolve(writebackWorker.wake()).catch((error) => {
      console.error(`Feishu writeback worker wake failed: ${error?.code ?? "WRITEBACK_WORKER_FAILED"}`);
    });
  }

  function startWritebackWorker() {
    void Promise.resolve(writebackWorker.start()).catch((error) => {
      console.error(`Feishu writeback worker start failed: ${error?.code ?? "WRITEBACK_WORKER_FAILED"}`);
    });
  }

  function enqueueProcessingWritebacks(task, origin, run) {
    if (!isPhasedAutoCutOrigin(origin)
      || origin.deliverySource === "simulation"
      || !run
      || run.taskId !== task?.id
      || run.stageId !== origin.stageId
      || typeof deliveryStore.recordProcessingWritebackIntents !== "function") {
      return;
    }
    const subjectVersion = database.getFeishuSubjectVersion(origin.subjectKey, origin.configVersion);
    const assignments = subjectVersion?.delivery?.version === 1
      ? subjectVersion.delivery.writeback?.[run.stageId]?.onProcessing
      : null;
    if (!Array.isArray(assignments)) return;
    const result = deliveryStore.recordProcessingWritebackIntents({
      taskId: task.id,
      runId: run.runId,
      stageId: run.stageId,
      assignments,
    });
    if (result.intents.length > 0) wakeWritebackWorker();
  }

  function enqueuePublishedDeliveryWritebacks({ upload }) {
    if (!upload?.runId || !upload.courseBindingId || !upload.taskId) return;
    const task = database.getTask(upload.taskId);
    const origin = trustedFeishuTaskOrigin(task, { requirePackage: true });
    const run = database.getFeishuAutoCutRun(upload.runId);
    if (!isPhasedAutoCutOrigin(origin)
      || origin.deliverySource === "simulation"
      || !run
      || run.taskId !== task.id
      || run.stageId !== origin.stageId
      || typeof deliveryStore.listDeliveryFacts !== "function"
      || typeof deliveryStore.enqueueWritebackIntent !== "function") {
      return;
    }
    const subjectVersion = database.getFeishuSubjectVersion(origin.subjectKey, origin.configVersion);
    const delivery = subjectVersion?.delivery;
    if (delivery?.version !== 1) return;
    const facts = deliveryStore.listDeliveryFacts(run.runId);
    if (!facts.some((fact) => fact.kind === "stage_uploaded" && fact.bindingId === upload.courseBindingId)) {
      return;
    }

    const assignments = Array.isArray(delivery.writeback?.[run.stageId]?.onUploaded)
      ? delivery.writeback[run.stageId].onUploaded
      : [];
    const intents = assignments.map((assignment, index) => deliveryStore.enqueueWritebackIntent({
      idempotencyKey: `${run.runId}:stage-uploaded:${index}`,
      taskId: task.id,
      runId: run.runId,
      courseBindingId: upload.courseBindingId,
      operation: { type: "single_select", fieldId: assignment.fieldId, optionId: assignment.optionId },
    }));

    const coursePathFact = facts.find((fact) => (
      fact.kind === "course_path" && fact.bindingId === upload.courseBindingId && fact.runId === run.runId
    ));
    if (coursePathFact && delivery.coursePathWriteback?.enabled === true) {
      const binding = deliveryStore.getCourseBinding({
        baseToken: origin.baseToken,
        tableId: origin.tableId,
        recordId: origin.recordId,
      });
      if (!binding || binding.bindingId !== upload.courseBindingId) {
        throw new ApiError(409, "ARTIFACT_DELIVERY_BINDING_INVALID", "The ZIP publication has no matching course binding");
      }
      // A rebind changes binding.displayPath, so the course-path writeback for the
      // new location needs its own key. Bindings that were never rebound keep the
      // original key so their existing succeeded writebacks still match.
      const rebinds = typeof deliveryStore.listCourseBindingRebinds === "function"
        ? deliveryStore.listCourseBindingRebinds(binding.bindingId)
        : [];
      const latestRebind = rebinds.length > 0 ? rebinds[rebinds.length - 1] : null;
      const coursePathIdempotencyKey = latestRebind
        ? `course-path:${binding.bindingId}:rebind:${latestRebind.id}`
        : `course-path:${binding.bindingId}`;
      intents.push(deliveryStore.enqueueWritebackIntent({
        idempotencyKey: coursePathIdempotencyKey,
        taskId: task.id,
        runId: run.runId,
        courseBindingId: binding.bindingId,
        operation: {
          type: "text",
          fieldId: delivery.coursePathWriteback.fieldId,
          value: binding.displayPath,
        },
      }));
    }
    if (intents.length > 0) wakeWritebackWorker();
  }

  function reconcilePublishedDeliveryWritebacks() {
    if (typeof deliveryStore.listPublishedDeliveryUploads !== "function") return;
    for (const upload of deliveryStore.listPublishedDeliveryUploads()) {
      try {
        enqueuePublishedDeliveryWritebacks({ upload });
      } catch (error) {
        console.error(`Delivery writeback reconciliation failed: ${error?.code ?? "WRITEBACK_RECONCILIATION_FAILED"}`);
      }
    }
  }
  let clientStorageWrite = Promise.resolve();

  async function readClientStorage() {
    try {
      const value = JSON.parse(await readFile(resolved.clientStoragePath, "utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
  }

  function parseClientStorageUpdate(body) {
    assertPlainObject(body);
    assertAllowedKeys(body, new Set(["key", "value"]));
    const key = stringField(body.key, "key", { required: true, maxLength: 512 });
    const value = stringField(body.value, "value", { nullable: true, maxLength: 100_000 });
    return { key, value };
  }

  async function updateClientStorage({ key, value }) {
    clientStorageWrite = clientStorageWrite.catch(() => {}).then(async () => {
      const entries = await readClientStorage();
      if (value === null) delete entries[key];
      else entries[key] = value;
      await mkdir(path.dirname(resolved.clientStoragePath), { recursive: true });
      const temporaryPath = `${resolved.clientStoragePath}.${process.pid}.tmp`;
      await writeFile(temporaryPath, `${JSON.stringify(entries)}\n`, { mode: 0o600 });
      await chmod(temporaryPath, 0o600);
      await rename(temporaryPath, resolved.clientStoragePath);
      await chmod(resolved.clientStoragePath, 0o600);
    });
    await clientStorageWrite;
  }
  const cloudConfig = options.cloudConfigStore ?? createCloudConfigStore({
    configPath: resolved.cloudConfigPath,
  });
  const jiraConfig = options.jiraConfigStore ?? createJiraConfigStore({
    configPath: resolved.jiraConfigPath,
  });
  const jira = createJiraIntegration({
    configStore: jiraConfig,
    database,
    fetch: options.jiraFetch ?? globalThis.fetch,
  });
  let hostRuntime = null;
  function currentHostThreadBinding(threadId) {
    if (
      !hostRuntime
      || hostRuntime.threadId !== threadId
      || !hostRuntime.codexProjectId
      || !hostRuntime.codexProjectKind
      || !hostRuntime.codexHostId
      || !hostRuntime.workspacePath
    ) return undefined;
    return {
      threadId,
      codexProjectId: hostRuntime.codexProjectId,
      codexProjectKind: hostRuntime.codexProjectKind,
      codexHostId: hostRuntime.codexHostId,
      workspacePath: hostRuntime.workspacePath,
    };
  }
  function resolveInputThreadBinding(input) {
    if (input.threadBinding !== undefined) return input;
    const threadBinding = currentHostThreadBinding(input.threadId);
    return threadBinding ? { ...input, threadBinding } : input;
  }
  const cloudProxy = createCloudProxy({
    configStore: cloudConfig,
    fetch: options.remoteFetch ?? globalThis.fetch,
    resolveThreadBinding: currentHostThreadBinding,
    resolveDevelopmentContext: async (projectId, context) => {
      if (!context.branch) return null;
      const config = await cloudConfig.read();
      const workspacePath = config.projectMappings[projectId];
      if (!workspacePath) return null;
      const result = await scanDevelopmentContexts(workspacePath, codexProcessEnvironment);
      return result.contexts.find((candidate) => (
        candidate.type === "worktree" && candidate.branch === context.branch
      )) ?? null;
    },
    assertTaskProjectMoveAllowed: (taskId, targetProjectId) => {
      if (!database.hasAiChatThreadProjectConflict(taskId, targetProjectId)) return;
      throw new CloudProxyError(
        409,
        "AI_CHAT_PROJECT_MOVE_BLOCKED",
        "Delete issue-linked AI conversations before moving the issue to another project",
      );
    },
  });
  async function readCloudJson(pathname) {
    const upstream = await cloudProxy.forward(new Request(`http://127.0.0.1${pathname}`, {
      headers: { accept: "application/json" },
    }));
    let payload;
    try {
      payload = await upstream.json();
    } catch {
      throw new ApiError(
        upstream.ok ? 502 : upstream.status,
        "INVALID_CLOUD_RESPONSE",
        "Cloud taskboard returned an invalid JSON response",
      );
    }
    if (!upstream.ok) {
      throw new ApiError(
        upstream.status,
        payload?.error?.code ?? "CLOUD_REQUEST_FAILED",
        payload?.error?.message ?? "Cloud taskboard request failed",
        payload?.error?.details,
      );
    }
    return payload;
  }

  async function resolveAiChatContext(projectId, issueId, codexTarget) {
    const config = await cloudConfig.read();
    if (!config.remoteUrl) {
      if (codexTarget?.codexProjectKind === "remote") {
        const project = database.getProject(projectId);
        if (!project) {
          throw new ApiError(404, "PROJECT_NOT_FOUND", `Project '${projectId}' does not exist`);
        }
        let issue;
        if (issueId !== undefined) {
          issue = database.getTask(issueId);
          if (!issue || issue.projectId !== projectId || issue.archivedAt != null) {
            throw new ApiError(
              404,
              "AI_CHAT_ISSUE_NOT_FOUND",
              `Task '${issueId}' is not an active task in project '${projectId}'`,
            );
          }
        }
        return { project, issue, addDirectories: [], ...codexTarget };
      }
      let resolvedWorkspace;
      const issue = issueId !== undefined ? database.getTask(issueId) : null;
      if (issueId !== undefined && (!issue || issue.projectId !== projectId || issue.archivedAt != null)) {
        throw new ApiError(
          404,
          "AI_CHAT_ISSUE_NOT_FOUND",
          `Task '${issueId}' is not an active task in project '${projectId}'`,
        );
      }
      const trustedOrigin = issue
        ? trustedFeishuTaskOrigin(issue, { requirePackage: true })
        : null;
      const packageCatalog = await feishuPackages.read();
      const packageSnapshot = trustedOrigin?.packageAlias && issue
        && typeof database.getFeishuTaskPackageSnapshot === "function"
        ? database.getFeishuTaskPackageSnapshot(issue.id)
        : null;
      // Subject projects are identified by Base/table, while the package
      // alias identifies the trusted Auto-Cut workspace.  Resolve a Feishu
      // task by its server-owned alias instead of requiring project IDs to
      // match.  An ordinary task must use the normal project workspace even
      // when its description contains a Feishu-looking marker.
      let packageConfig = trustedOrigin?.packageAlias
        ? packageSnapshot ?? packageCatalog[trustedOrigin.packageAlias]
        : issue
          ? null
          : Object.values(packageCatalog).find((entry) => entry.projectId === projectId);
      if (!issue) {
        const project = database.getProject(projectId);
        if (project?.source === "feishu" && project.subjectKey) {
          // Project chat follows the saved subject binding, independently of
          // the event snapshot. This does not grant trusted task provenance.
          const subject = await feishuWorkflowStore.getSubject(project.subjectKey);
          const route = subject.packageRoute;
          if (subject.projectId !== projectId || route?.routeMode !== "fixed"
            || typeof route.packageAlias !== "string" || !route.packageAlias.trim()) {
            throw new ApiError(409, "PACKAGE_ROUTE_UNAVAILABLE", "请先为当前飞书项目配置固定的 Auto-Cut 包");
          }
          packageConfig = Object.hasOwn(packageCatalog, route.packageAlias)
            ? packageCatalog[route.packageAlias]
            : null;
          if (!packageConfig) {
            throw new ApiError(409, "PACKAGE_NOT_FOUND", "当前飞书项目绑定的 Auto-Cut 包不存在，请检查本机包配置");
          }
          if (packageConfig.state !== "enabled") {
            throw new ApiError(409, "PACKAGE_DISABLED", "当前飞书项目绑定的 Auto-Cut 包尚未启用，请先启用该包");
          }
        }
      }
      if (packageConfig) {
        const project = database.getProject(projectId);
        if (!project) {
          throw new ApiError(404, "PROJECT_NOT_FOUND", `Project '${projectId}' does not exist`);
        }
        let workspacePath;
        try {
          workspacePath = await realpath(packageConfig.workspacePath);
          if (!(await stat(workspacePath)).isDirectory()) throw new Error("not a directory");
        } catch {
          throw new ApiError(
            409,
            "PACKAGE_WORKSPACE_UNAVAILABLE",
            `Configured workspace for package '${packageConfig.projectName}' is unavailable`,
          );
        }
        resolvedWorkspace = {
          workspacePath,
          // Feishu package workspaces are isolated to their configured directory.
          addDirectories: [],
          project: { ...project, workspacePath },
        };
      }
      try {
        if (!resolvedWorkspace) {
          resolvedWorkspace = await resolveAiWorkspace(
            projectId,
            resolved.codexStatePath,
            database,
          );
        }
      } catch (error) {
        if (
          !(error instanceof ApiError)
          || error.code !== "PROJECT_WORKSPACE_UNAVAILABLE"
          || projectId !== DEFAULT_PROJECT_ID
        ) {
          throw error;
        }
        resolvedWorkspace = {
          workspacePath: PROJECT_ROOT,
          addDirectories: [],
          project: database.getProject(projectId),
        };
      }
      return {
        ...resolvedWorkspace,
        issue,
        skipGitRepoCheck: Boolean(trustedOrigin && packageConfig),
        trustedAutoCutSource: trustedOrigin && packageConfig
          ? {
              source: trustedOrigin.source,
              baseToken: trustedOrigin.baseToken,
              tableId: trustedOrigin.tableId,
              recordId: trustedOrigin.recordId,
            }
          : null,
      };
    }

    const projectPayload = await readCloudJson("/api/projects");
    const project = Array.isArray(projectPayload.projects)
      ? projectPayload.projects.find((candidate) => candidate?.id === projectId)
      : null;
    if (!project) {
      throw new ApiError(404, "PROJECT_NOT_FOUND", `Project '${projectId}' does not exist`);
    }

    let issue;
    if (issueId !== undefined) {
      const issuePayload = await readCloudJson(`/api/tasks/${encodeURIComponent(issueId)}`);
      issue = issuePayload.task;
      if (!issue || issue.projectId !== projectId || issue.archivedAt != null) {
        throw new ApiError(
          404,
          "AI_CHAT_ISSUE_NOT_FOUND",
          `Task '${issueId}' is not an active task in project '${projectId}'`,
        );
      }
    }

    if (codexTarget?.codexProjectKind === "remote") {
      return { project, issue, addDirectories: [], ...codexTarget };
    }

    const resolvedWorkspace = await resolveMappedAiWorkspace(
      projectId,
      project,
      config.projectMappings,
    );
    return { ...resolvedWorkspace, issue };
  }

  const aiChat = new AiChatService({
    database,
    codexExecutable: resolved.codexExecutable,
    codexStatePath: resolved.codexStatePath,
    manageTaskboardSkillPath: resolved.skillPath,
    processEnv: codexProcessEnvironment,
    resolveContext: resolveAiChatContext,
    remoteAppServerFactory: options.remoteAppServerFactory,
  });
  const unsubscribeAiChatHints = aiChat.subscribeHints(({ threadId, type }) => {
    if (type === "ai.event" || type === "ai.run") {
      events.emit("ai.thread.updated", { threadId, hintType: type });
    }
  });
  function executionModeForMetadata(metadata) {
    return metadata?.executionMode === "automatic" || metadata?.mode === "automatic"
      ? "automatic"
      : "manual";
  }

  function artifactSourceForMetadata(metadata) {
    if (
      !metadata
      || metadata.subjectKey !== `${metadata.baseToken}:${metadata.tableId}`
      || !Number.isSafeInteger(metadata.configVersion)
      || metadata.configVersion < 1
    ) {
      return null;
    }
    const source = database.getFeishuSubjectUploadTargetByVersion(
      metadata.subjectKey,
      metadata.configVersion,
    );
    return source;
  }

  function driverArtifactSourceForMetadata(metadata) {
    const source = artifactSourceForMetadata(metadata);
    return source?.artifactSourceMode === "driver_report"
      && typeof source.artifactSourcePath === "string"
      && path.isAbsolute(source.artifactSourcePath)
      ? source
      : null;
  }

  function localArtifactReportUrl(taskId, runId) {
    const address = assertLoopbackListenAddress(server.address());
    return `http://127.0.0.1:${address.port}${routePrefix}/api/local/tasks/${encodeURIComponent(taskId)}/runs/${encodeURIComponent(runId)}/artifact-report`;
  }

  function terminalTaskStatusForRun(run, metadata, artifact = null) {
    if (run?.status === "completed") {
      return driverArtifactSourceForMetadata(metadata)
        && artifact?.validationStatus === "verified"
        ? completedTaskStatusForMetadata(metadata)
        : "in_progress";
    }
    return run?.status === "failed" || run?.status === "interrupted" ? "blocked" : null;
  }

  function completionArtifactIdForRun(status, metadata, artifact) {
    if (!driverArtifactSourceForMetadata(metadata)) return undefined;
    return ["done", "in_review"].includes(status) && artifact?.validationStatus === "verified"
      ? artifact.id
      : null;
  }

  function completedTaskStatusForMetadata(metadata) {
    return executionModeForMetadata(metadata) === "automatic" ? "done" : "in_review";
  }

  function clearFeishuExecutionAfterRun(taskId, lease = null) {
    const execution = database.getFeishuExecution(taskId);
    if (!execution || execution.state !== "running") return;
    if (lease?.leaseId && execution.leaseId && execution.leaseId !== lease.leaseId) return;
    database.clearFeishuExecution(taskId);
  }

  function assertTaskArtifactEligible(task) {
    try {
      return requireTrustedFeishuTask(task);
    } catch {
      throw new ApiError(409, "TASK_NOT_ARTIFACT_ELIGIBLE", "Only server-registered Feishu Auto-Cut tasks can store Jianying draft artifacts");
    }
  }

  function assertTaskCanAcceptArtifact(task) {
    const metadata = assertTaskArtifactEligible(task);
    if (
      metadata.configVersion !== undefined
      && artifactSourceForMetadata(metadata)?.artifactSourceMode !== "manual_select"
    ) {
      throw new ApiError(
        409,
        "MANUAL_ARTIFACT_SELECTION_REQUIRED",
        "This task's creation-time ZIP source does not allow manual artifact selection",
      );
    }
    const completedStatus = completedTaskStatusForMetadata(metadata);
    if (task.status !== "in_progress" && task.status !== completedStatus) {
      throw new ApiError(
        409,
        "TASK_NOT_ARTIFACT_READY",
        `This ${executionModeForMetadata(metadata)} task accepts artifacts only while processing or ${completedStatus}`,
      );
    }
    if (
      task.status === "in_progress"
      && database.listTaskAiStarts().some((claim) => claim.taskId === task.id)
    ) {
      throw new ApiError(
        409,
        "TASK_EDITING_IN_PROGRESS",
        "Wait for Auto-Cut to finish before selecting its Jianying draft ZIP",
      );
    }
    return metadata;
  }

  function assertArtifactReportRequest(request, claimToken) {
    assertLoopbackRequest(request);
    const authorization = request.headers.authorization;
    const suppliedToken = typeof authorization === "string" && authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : null;
    if (
      request.headers["x-taskboard-client"] !== "taskctl"
      || !hasMatchingSecret(claimToken, suppliedToken)
    ) {
      throw new ApiError(403, "ARTIFACT_REPORT_AUTH_FAILED", "Auto-Cut artifact report authentication failed");
    }
  }

  function autoCutResultError(code, message) {
    return new ApiError(409, code, message);
  }

  function assertExactResultKeys(value, allowed, name) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw autoCutResultError("autocut_result_invalid", `Auto-Cut ${name} is invalid`);
    }
    const unknown = Object.keys(value).find((key) => !allowed.has(key));
    if (unknown) {
      throw autoCutResultError("autocut_result_invalid", `Auto-Cut ${name} contains an unsupported field`);
    }
  }

  function expectedAutoCutBinding(run) {
    return {
      task_id: run.taskId,
      run_id: run.runId,
      subject_key: run.subjectKey,
      config_version: run.configVersion,
      stage_id: run.stageId,
      event_id: run.eventId,
    };
  }

  function publicAutoCutRun(run) {
    const aiRun = database.getAiChatRun(run.runId);
    const threadId = aiRun?.threadId ?? null;
    const thread = threadId ? database.getAiChatThread(threadId) : null;
    let lastPhase = null;
    const phaseStates = new Map();
    for (const event of thread ? database.listAiChatEvents(threadId) : []) {
      if (event.runId !== run.runId || event.type !== "autocut_progress") continue;
      const progress = normalizeAutoCutProgress(event.data);
      if (!progress) continue;
      phaseStates.set(progress.phase, progress.status);
      lastPhase = progress.phase;
    }
    // A later wrapper failure must not hide the first phase that never recovered.
    const failedPhase = [...phaseStates].find(([, status]) => status === "failed")?.[0] ?? null;
    return {
      runId: run.runId,
      taskId: run.taskId,
      threadId,
      executionKind: thread ? (thread.model === "local-autocut" ? "local" : "codex") : null,
      failedPhase,
      lastPhase,
      attempt: run.attempt,
      subjectKey: run.subjectKey,
      configVersion: run.configVersion,
      stageId: run.stageId,
      eventId: run.eventId,
      manifestSha256: run.manifestSha256,
      artifactName: run.artifactName,
      state: run.state,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  function assertAutoCutRunBinding(run, metadata) {
    if (
      !run
      || run.taskId !== metadata?.taskId
      || run.subjectKey !== metadata?.subjectKey
      || run.configVersion !== metadata?.configVersion
      || run.stageId !== metadata?.stageId
      || run.eventId !== metadata?.eventId
    ) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The Auto-Cut report does not match this task and run",
      );
    }
  }

  function normalizeAutoCutResult(run, value) {
    assertExactResultKeys(
      value,
      new Set([
        "schema_version", "binding", "manifest_sha256", "status",
        "package_zip", "archive_sha256", "draft_name", "error",
      ]),
      "result",
    );
    if (value.schema_version !== 1 || (value.status !== "pass" && value.status !== "blocked")) {
      throw autoCutResultError("autocut_result_invalid", "Auto-Cut result schema is invalid");
    }
    assertExactResultKeys(
      value.binding,
      new Set(["task_id", "run_id", "subject_key", "config_version", "stage_id", "event_id"]),
      "result binding",
    );
    if (canonicalJson(value.binding) !== canonicalJson(expectedAutoCutBinding(run))) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The Auto-Cut result binding does not match this task and run",
      );
    }
    if (value.manifest_sha256 !== run.manifestSha256) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The Auto-Cut result manifest does not match this run",
      );
    }
    if (value.status === "blocked") {
      if (
        Object.hasOwn(value, "package_zip")
        || Object.hasOwn(value, "archive_sha256")
        || Object.hasOwn(value, "draft_name")
      ) {
        throw autoCutResultError("autocut_result_invalid", "A blocked Auto-Cut result cannot contain a package");
      }
      assertExactResultKeys(value.error, new Set(["code", "message", "details"]), "result error");
      if (
        typeof value.error.code !== "string"
        || value.error.code.trim() === ""
        || typeof value.error.message !== "string"
        || value.error.message.trim() === ""
      ) {
        throw autoCutResultError("autocut_result_invalid", "Auto-Cut result error is invalid");
      }
      return {
        ...value,
        error: {
          code: value.error.code.trim().slice(0, 256),
          message: value.error.message.trim().slice(0, 2_000),
          ...(Object.hasOwn(value.error, "details") ? { details: value.error.details } : {}),
        },
      };
    }
    if (Object.hasOwn(value, "error")) {
      throw autoCutResultError("autocut_result_invalid", "A successful Auto-Cut result cannot contain an error");
    }
    if (
      typeof value.package_zip !== "string"
      || !path.isAbsolute(value.package_zip)
      || value.package_zip.includes("\0")
      || value.package_zip.length > 4_096
      || typeof value.archive_sha256 !== "string"
      || !/^[a-f0-9]{64}$/u.test(value.archive_sha256)
      || typeof value.draft_name !== "string"
      || value.draft_name !== run.artifactName
      || path.resolve(value.package_zip) !== path.resolve(run.packageZipPath)
    ) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The Auto-Cut result package does not match this run",
      );
    }
    return value;
  }

  /** Receipt modes and ZIP layout each document → ZIP template must prove. */
  const ZIP_DELIVERY = Object.freeze({
    document_draft_zip: Object.freeze({ workflowMode: "lite", deliveryMode: "lite_zip", layout: "jianying_draft" }),
    document_edit_zip: Object.freeze({ workflowMode: "autoedit", deliveryMode: "edit_zip", layout: "edit_bundle" }),
  });

  function zipDeliveryForTask(taskId) {
    const template = database.getFeishuTaskPackageSnapshot(taskId)?.workflowTemplate;
    return isZipWorkflowTemplate(template)
      ? ZIP_DELIVERY[template?.id ?? "document_draft_zip"]
      : ZIP_DELIVERY.document_draft_zip;
  }

  function normalizeAutoCutPackageReceipt(run, result, value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw autoCutResultError("autocut_package_receipt_invalid", "Auto-Cut package receipt is invalid");
    }
    const delivery = zipDeliveryForTask(run.taskId);
    if (
      value.schema_version !== 2
      || value.status !== "pass"
      || value.workflow_mode !== delivery.workflowMode
      || value.delivery_mode !== delivery.deliveryMode
      || value.zip_crc_pass !== true
      || value.zip_tree_identity_pass !== true
      || !Array.isArray(value.source_pairs)
    ) {
      throw autoCutResultError(
        "autocut_package_receipt_invalid",
        "Auto-Cut package receipt does not prove a validated ZIP for this package workflow",
      );
    }
    if (
      !value.binding
      || canonicalJson(value.binding) !== canonicalJson(expectedAutoCutBinding(run))
      || value.source_manifest_sha256 !== run.manifestSha256
      || value.archive_sha256 !== result.archive_sha256
      || value.draft_name !== run.artifactName
      || value.package_root_name !== run.artifactName
      || typeof value.package_zip !== "string"
      || typeof value.archive_path !== "string"
      || !path.isAbsolute(value.package_zip)
      || !path.isAbsolute(value.archive_path)
      || path.resolve(value.package_zip) !== path.resolve(run.packageZipPath)
      || path.resolve(value.archive_path) !== path.resolve(run.packageZipPath)
    ) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The Auto-Cut package receipt does not match this task and run",
      );
    }
    return value;
  }

  async function readAutoCutResult(run) {
    let details;
    let value;
    try {
      details = await stat(run.resultPath);
      if (!details.isFile() || details.size <= 0 || details.size > AUTOCUT_RESULT_MAX_BYTES) {
        throw autoCutResultError("autocut_result_invalid", "Auto-Cut result file is invalid");
      }
      value = JSON.parse(await readFile(run.resultPath, "utf8"));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error?.code === "ENOENT") {
        throw autoCutResultError("autocut_result_missing", "Auto-Cut did not produce its bound result receipt");
      }
      throw autoCutResultError("autocut_result_invalid", "Auto-Cut result receipt could not be read");
    }
    const result = normalizeAutoCutResult(run, value);
    if (result.status === "blocked") return result;

    const receiptPath = `${run.packageZipPath}.receipt.json`;
    let receiptDetails;
    let receiptValue;
    try {
      receiptDetails = await stat(receiptPath);
      if (!receiptDetails.isFile() || receiptDetails.size <= 0 || receiptDetails.size > AUTOCUT_RESULT_MAX_BYTES) {
        throw autoCutResultError("autocut_package_receipt_invalid", "Auto-Cut package receipt file is invalid");
      }
      receiptValue = JSON.parse(await readFile(receiptPath, "utf8"));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error?.code === "ENOENT") {
        throw autoCutResultError(
          "autocut_package_receipt_missing",
          "Auto-Cut did not produce the exact adjacent package receipt",
        );
      }
      throw autoCutResultError("autocut_package_receipt_invalid", "Auto-Cut package receipt could not be read");
    }
    return {
      ...result,
      packageReceipt: normalizeAutoCutPackageReceipt(run, result, receiptValue),
    };
  }

  async function phasedArtifactSource(run, metadata, report, result) {
    assertAutoCutRunBinding(run, metadata);
    if (!report.manifestSha256 || report.manifestSha256 !== run.manifestSha256) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The reported manifest does not match this Auto-Cut run",
      );
    }
    if (result.status !== "pass" || result.archive_sha256 !== report.sha256) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The reported ZIP does not match the Auto-Cut result receipt",
      );
    }
    const packageSnapshot = database.getFeishuTaskPackageSnapshot(run.taskId);
    const subjectVersion = database.getFeishuSubjectVersion(metadata.subjectKey, metadata.configVersion);
    const configuredSource = driverArtifactSourceForMetadata(metadata);
    if (!packageSnapshot || !subjectVersion || !configuredSource?.artifactSourcePath) {
      throw autoCutResultError(
        "AUTOCUT_PACKAGE_SOURCE_UNAVAILABLE",
        "The frozen Auto-Cut ZIP source is unavailable",
      );
    }
    let packageRoot;
    let configuredRoot;
    let expectedPath;
    let reportedPath;
    const packageOwnsSourceRoot = packageSnapshot.zipOutputMode === "custom";
    try {
      [packageRoot, expectedPath, reportedPath] = await Promise.all([
        realpath(resolveFeishuPackageSourceDirectory(packageSnapshot, subjectVersion)),
        realpath(run.packageZipPath),
        realpath(report.path),
      ]);
      if (!packageOwnsSourceRoot) {
        configuredRoot = await realpath(configuredSource.artifactSourcePath);
      }
    } catch {
      throw autoCutResultError(
        "ARTIFACT_SOURCE_UNAVAILABLE",
        "The reported ZIP or its frozen source root is unavailable",
      );
    }
    const relativePath = path.relative(packageRoot, expectedPath);
    if (
      (packageRoot !== configuredRoot && !packageOwnsSourceRoot)
      || expectedPath !== reportedPath
      || relativePath === ""
      || relativePath === ".."
      || relativePath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativePath)
      || path.basename(expectedPath) !== `${run.artifactName}.zip`
    ) {
      throw autoCutResultError(
        "AUTOCUT_RUN_BINDING_MISMATCH",
        "The reported ZIP path does not match this Auto-Cut run",
      );
    }
    return { artifactSourcePath: packageRoot };
  }

  async function acceptReportedArtifact(source, report, layout = "jianying_draft") {
    let sourceRoot;
    let reportedPath;
    try {
      [sourceRoot, reportedPath] = await Promise.all([
        realpath(source.artifactSourcePath),
        realpath(report.path),
      ]);
    } catch (error) {
      if (["EACCES", "ENOENT", "ENOTDIR", "EPERM"].includes(error?.code)) {
        throw new ApiError(
          409,
          "ARTIFACT_SOURCE_UNAVAILABLE",
          "The reported ZIP or its configured source root is unavailable",
        );
      }
      throw error;
    }
    const relativePath = path.relative(sourceRoot, reportedPath);
    if (
      relativePath === ""
      || relativePath === ".."
      || relativePath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativePath)
    ) {
      throw new ApiError(
        403,
        "ARTIFACT_OUTSIDE_SOURCE_ROOT",
        "The reported ZIP is outside this task's configured source root",
      );
    }
    if (!reportedPath.toLowerCase().endsWith(".zip")) {
      throw new ApiError(400, "INVALID_ARTIFACT_TYPE", "Artifact must be a .zip file");
    }

    let handle;
    try {
      handle = await open(reportedPath, "r");
      const details = await handle.stat();
      if (!details.isFile()) {
        throw new ApiError(400, "INVALID_ARTIFACT_FILE", "The reported artifact must be a regular file");
      }
      return await artifactService.acceptUpload({
        filename: path.basename(reportedPath),
        contentType: "application/zip",
        stream: handle.createReadStream({ autoClose: false }),
        layout,
      });
    } catch (error) {
      if (["EACCES", "ENOENT", "ENOTDIR", "EPERM"].includes(error?.code)) {
        throw new ApiError(409, "ARTIFACT_SOURCE_UNAVAILABLE", "The reported ZIP is unavailable");
      }
      throw error;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function sha256File(filename) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(filename)) hash.update(chunk);
    return hash.digest("hex");
  }

  async function reportLocalAutoCutArtifact(run, claimToken) {
    const result = await readAutoCutResult(run);
    if (result.status === "blocked") return result;
    let sha256;
    try {
      sha256 = await sha256File(run.packageZipPath);
    } catch {
      throw autoCutResultError("AUTOCUT_PACKAGE_SOURCE_UNAVAILABLE", "The bound Auto-Cut ZIP could not be read");
    }
    const configuredTimeout = options.localAutoCutArtifactReportTimeoutMs;
    const timeoutMs = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : AUTOCUT_ARTIFACT_REPORT_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    let payload;
    try {
      response = await fetch(localArtifactReportUrl(run.taskId, run.runId), {
        method: "POST",
        signal,
        headers: {
          authorization: `Bearer ${claimToken}`,
          "content-type": "application/json",
          "x-taskboard-client": "taskctl",
        },
        body: JSON.stringify({ path: run.packageZipPath, sha256, manifestSha256: run.manifestSha256 }),
      });
      try { payload = await response.json(); } catch (error) {
        if (signal.aborted) throw error;
      }
    } catch {
      throw autoCutResultError(
        signal.aborted ? "AUTOCUT_ARTIFACT_REPORT_TIMEOUT" : "AUTOCUT_ARTIFACT_REPORT_FAILED",
        signal.aborted ? "Taskboard timed out while registering the Auto-Cut ZIP" : "Taskboard could not register the Auto-Cut ZIP",
      );
    }
    if (!response.ok) {
      throw autoCutResultError("AUTOCUT_ARTIFACT_REPORT_FAILED", `Taskboard rejected the Auto-Cut ZIP (HTTP ${response.status})`);
    }
    const artifact = database.getTaskArtifactForRun(run.taskId, run.runId);
    if (
      !artifact
      || payload?.artifact?.id !== artifact.id
      || payload.artifact.runId !== run.runId
      || payload.artifact.taskId !== run.taskId
      || payload.artifact.sha256 !== sha256
      || payload.artifact.validationStatus !== "verified"
      || artifact.validationStatus !== "verified"
      || artifact.sha256 !== sha256
      || artifact.filename !== path.basename(run.packageZipPath)
      || database.getFeishuAutoCutRun(run.runId)?.state !== "reported"
    ) {
      throw autoCutResultError("AUTOCUT_ARTIFACT_REPORT_INVALID", "Taskboard returned an invalid Auto-Cut artifact registration response");
    }
    return result;
  }

  function assertTaskCanEnqueueArtifact(task) {
    const metadata = assertTaskArtifactEligible(task);
    if (task.status !== "done") {
      throw new ApiError(
        409,
        "TASK_NOT_UPLOAD_READY",
        "Verified ZIP artifacts can join the upload queue only after editing is accepted",
      );
    }
    return metadata;
  }

  function enqueueArtifactUpload(task, metadata, artifact, { automaticOnly = false } = {}) {
    if (metadata.deliverySource === "simulation") {
      throw new ApiError(409, "SIMULATION_UPLOAD_FORBIDDEN", "Simulated tasks cannot publish ZIP artifacts");
    }
    const workArtifact = database.getTaskArtifactForWork(artifact.id);
    if (!workArtifact || workArtifact.taskId !== task.id) {
      throw new ApiError(404, "ARTIFACT_NOT_FOUND", "The selected ZIP does not belong to this task");
    }
    if (workArtifact.validationStatus !== "verified") {
      throw new ApiError(409, "ARTIFACT_NOT_VERIFIED", "Only verified ZIP artifacts can be uploaded");
    }
    let uploadMetadata = metadata;
    if (workArtifact.runId !== null) {
      const run = database.getFeishuAutoCutRun(workArtifact.runId);
      if (run) {
        const frozen = database.getFeishuTaskConfigurationByVersion(task.id, run.configVersion);
        if (!frozen
          || frozen.metadata.subjectKey !== run.subjectKey
          || frozen.metadata.stageId !== run.stageId
          || frozen.metadata.eventId !== run.eventId
          || frozen.metadata.packageAlias !== metadata.packageAlias) {
          throw new ApiError(409, "ARTIFACT_RUN_CONFIGURATION_INVALID", "The ZIP run's frozen upload configuration is unavailable");
        }
        uploadMetadata = frozen.metadata;
      } else if (isPhasedAutoCutOrigin(metadata)) {
        throw new ApiError(409, "ARTIFACT_RUN_CONFIGURATION_INVALID", "The ZIP does not reference a registered Auto-Cut run");
      }
    }
    const uploadSubjectKey = uploadMetadata.subjectKey ?? `${uploadMetadata.baseToken}:${uploadMetadata.tableId}`;
    const snapshotTarget = Number.isSafeInteger(uploadMetadata.configVersion)
      ? database.getFeishuSubjectUploadTargetByVersion(uploadSubjectKey, uploadMetadata.configVersion)
      : database.getFeishuSubjectUploadTargetByOrigin(uploadMetadata.baseToken, uploadMetadata.tableId);
    // A task created before upload was configured has an intentionally empty
    // target in its snapshot. Let that task use the subject's current target;
    // once a target was captured, keep the creation-time binding stable.
    const stageTargetPath = isPhasedAutoCutOrigin(uploadMetadata)
      && typeof uploadMetadata.stageSnapshot.artifactTargetPath === "string"
      && uploadMetadata.stageSnapshot.artifactTargetPath.trim()
      ? uploadMetadata.stageSnapshot.artifactTargetPath.trim()
      : null;
    const target = isPhasedAutoCutOrigin(uploadMetadata)
      ? snapshotTarget && { ...snapshotTarget, targetPath: stageTargetPath }
      : snapshotTarget?.targetPath
        ? snapshotTarget
        : database.getFeishuSubjectUploadTargetByOrigin(uploadMetadata.baseToken, uploadMetadata.tableId);
    if (automaticOnly && (snapshotTarget?.enqueueMode ?? target?.enqueueMode) !== "automatic") return null;
    if (!target) {
      throw new ApiError(409, "TASK_UPLOAD_NOT_CONFIGURED", "This task is not linked to a configured subject");
    }
    if (!target.targetPath) {
      throw new ApiError(409, "UPLOAD_TARGET_NOT_CONFIGURED", "Set an upload destination for this subject first");
    }
    const deliveryConfigured = stageTargetPath && Number.isSafeInteger(uploadMetadata.configVersion)
      && database.getFeishuSubjectVersion(uploadSubjectKey, uploadMetadata.configVersion)?.delivery?.version === 1;
    let deliveryBinding = null;
    if (deliveryConfigured) {
      deliveryBinding = deliveryStore.getCourseBinding({
        baseToken: uploadMetadata.baseToken,
        tableId: uploadMetadata.tableId,
        recordId: uploadMetadata.recordId,
      });
      if (!deliveryBinding || workArtifact.runId === null || typeof uploadMetadata.stageId !== "string") {
        throw new ApiError(
          409,
          "ARTIFACT_DELIVERY_BINDING_INVALID",
          "The verified ZIP is not bound to one course delivery run",
        );
      }
      const boundTargetPath = deriveStageDestination(deliveryBinding, uploadMetadata.stageId);
      // A course moved to a new delivery root keeps its earlier course paths in
      // its rebind history; a ZIP frozen with one of them publishes under the
      // binding's current root instead.
      const frozenWithEarlierRoot = boundTargetPath !== stageTargetPath
        && deliveryStore.listCourseBindingRebinds(deliveryBinding.bindingId).some((rebind) => (
          deriveStageDestination({ coursePath: rebind.previousCoursePath }, uploadMetadata.stageId) === stageTargetPath
        ));
      if (boundTargetPath !== stageTargetPath && !frozenWithEarlierRoot) {
        throw new ApiError(
          409,
          "ARTIFACT_DELIVERY_BINDING_INVALID",
          "The frozen ZIP target no longer matches its course delivery binding",
        );
      }
      target.targetPath = boundTargetPath;
    }
    const upload = database.createArtifactUpload({
      taskId: task.id,
      artifactId: workArtifact.id,
      subjectKey: target.subjectKey ?? uploadSubjectKey,
      storageKey: workArtifact.storageKey,
      targetId: target.targetId,
      targetPath: target.targetPath,
      uploadConcurrency: target.uploadConcurrency,
      filename: workArtifact.filename,
      sha256: workArtifact.sha256,
      ...(deliveryBinding ? {
        publicationRootPath: deliveryBinding.actualRoot,
        courseBindingId: deliveryBinding.bindingId,
        runId: workArtifact.runId,
      } : {}),
    });
    emitArtifactUploadUpdated(upload);
    wakeUploadWorker();
    return upload;
  }

  function artifactForAutomaticEnqueue(task, metadata) {
    if (artifactSourceForMetadata(metadata)?.artifactSourceMode === "driver_report") {
      const artifact = database.getTaskCompletionArtifact(task.id);
      return artifact?.validationStatus === "verified" ? artifact : null;
    }
    const [artifact] = database.listTaskArtifacts(task.id);
    return artifact?.validationStatus === "verified" ? artifact : null;
  }

  function maybeAutomaticallyEnqueueCompletedTask(task, exactArtifact = null) {
    try {
      if (task?.status !== "done" || task.archivedAt !== null) {
        return { upload: null, error: null };
      }
      const metadata = trustedFeishuTaskOrigin(task);
      if (!metadata) return { upload: null, error: null };
      const artifact = exactArtifact ?? artifactForAutomaticEnqueue(task, metadata);
      if (!artifact || artifact.validationStatus !== "verified") return { upload: null, error: null };
      return {
        upload: enqueueArtifactUpload(task, metadata, artifact, { automaticOnly: true }),
        error: null,
      };
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "UPLOAD_ENQUEUE_FAILED";
      console.error(`Automatic artifact upload enqueue failed for task '${task?.id}': ${code}`);
      return {
        upload: null,
        error: {
          code,
          message: "Editing completed, but the verified ZIP could not join the upload queue",
        },
      };
    }
  }

  function reconcileAutomaticArtifactUploads() {
    let tasks;
    try {
      tasks = database.listTasks({ status: "done", archived: "false" });
    } catch (error) {
      console.error(`Automatic artifact upload recovery failed: ${error?.code ?? "UPLOAD_RECOVERY_FAILED"}`);
      return;
    }
    for (const task of tasks) {
      try {
        maybeAutomaticallyEnqueueCompletedTask(task);
      } catch (error) {
        console.error(
          `Automatic artifact upload recovery failed for task '${task.id}': ${error?.code ?? "UPLOAD_RECOVERY_FAILED"}`,
        );
      }
    }
  }

  async function reconcileFeishuTaskAfterRun(taskId, threadId, run, actor, metadata, lease = null) {
    const current = database.getTask(taskId);
    if (!current || current.threadId !== threadId) {
      if (current?.archivedAt !== null) {
        const archivedClaim = database.listTaskAiStarts().find((entry) => (
          entry.taskId === taskId
          && entry.threadId === threadId
          && entry.runId === run.id
        ));
        if (archivedClaim) {
          database.settleTaskAiStart(
            taskId,
            archivedClaim.claimToken,
            run.id,
            "blocked",
            actor,
          );
        }
      }
      clearFeishuExecutionAfterRun(taskId, lease);
      if (lease) resourceScheduler.release(lease);
      return;
    }
    const claim = database.listTaskAiStarts().find((entry) => (
      entry.taskId === taskId
      && entry.threadId === threadId
      && entry.runId === run.id
    ));
    if (!claim) {
      clearFeishuExecutionAfterRun(taskId, lease);
      if (lease) resourceScheduler.release(lease);
      return;
    }
    const currentMetadata = trustedFeishuTaskOrigin(current, { requirePackage: true });
    if (!currentMetadata) {
      const task = database.releaseTaskFromAiStart(taskId, claim.claimToken, actor);
      clearFeishuExecutionAfterRun(taskId, lease);
      events.emit("task.updated", { task });
      if (lease) resourceScheduler.release(lease);
      return;
    }
    const artifact = run?.id ? database.getTaskArtifactForRun(taskId, run.id) : null;
    const autoCutRun = run?.id ? database.getFeishuAutoCutRun(run.id) : null;
    let status;
    let completionArtifactId;
    if (autoCutRun) {
      if (run?.status === "completed") {
        try {
          const result = await readAutoCutResult(autoCutRun);
          if (result.status === "blocked") {
            database.markFeishuAutoCutRunBlocked(autoCutRun.runId, result.error);
            status = "blocked";
          } else if (
            autoCutRun.state !== "reported"
            || artifact?.validationStatus !== "verified"
            || artifact.sha256 !== result.archive_sha256
            || artifact.filename !== path.basename(autoCutRun.packageZipPath)
          ) {
            throw autoCutResultError(
              "autocut_artifact_missing",
              "Auto-Cut completed without its bound verified ZIP",
            );
          } else {
            status = completedTaskStatusForMetadata(currentMetadata);
            completionArtifactId = artifact.id;
          }
        } catch (error) {
          database.markFeishuAutoCutRunBlocked(autoCutRun.runId, error);
          status = "blocked";
        }
      } else if (run?.status === "failed" || run?.status === "interrupted") {
        let failure = autoCutResultError(
          autoCutRun.state === "blocked" && autoCutRun.errorCode
            ? autoCutRun.errorCode
            : "autocut_process_failed",
          autoCutRun.state === "blocked" && autoCutRun.errorMessage
            ? autoCutRun.errorMessage
            : typeof run?.error === "string" && run.error.trim()
              ? run.error.trim()
              : "The Auto-Cut process did not complete successfully",
        );
        try {
          const result = await readAutoCutResult(autoCutRun);
          if (result.status === "blocked") failure = result.error;
        } catch (error) {
          if (error?.code !== "autocut_result_missing") failure = error;
        }
        database.markFeishuAutoCutRunBlocked(autoCutRun.runId, failure);
        status = "blocked";
      } else {
        return;
      }
    } else {
      status = terminalTaskStatusForRun(run, currentMetadata, artifact);
      completionArtifactId = completionArtifactIdForRun(status, currentMetadata, artifact);
    }
    if (!status) return;
    const task = database.settleTaskAiStart(
      taskId,
      claim.claimToken,
      run.id,
      status,
      actor,
      completionArtifactId,
    );
    if (autoCutRun && ["done", "in_review"].includes(status)) {
      database.updateFeishuAutoCutRun(autoCutRun.runId, {
        state: "completed",
        errorCode: null,
        errorMessage: null,
      });
    }
    clearFeishuExecutionAfterRun(taskId, lease);
    events.emit("task.updated", { task });
    if (
      ["done", "in_review"].includes(status)
      && task.status === "done"
      && artifact?.validationStatus === "verified"
    ) {
      maybeAutomaticallyEnqueueCompletedTask(task, artifact);
    }
    if (lease) resourceScheduler.release(lease);
  }

  function scheduleFeishuTaskReconciliation(taskId, threadId, run, actor, metadata, lease = null) {
    const pending = reconcileFeishuTaskAfterRun(
      taskId,
      threadId,
      run,
      actor,
      metadata,
      lease,
    ).catch((error) => {
      if (lease) resourceScheduler.release(lease);
      console.error("Failed to reconcile Feishu task after Codex run", error);
    });
    pendingFeishuReconciliations.add(pending);
    void pending.finally(() => pendingFeishuReconciliations.delete(pending)).catch(() => {});
    return pending;
  }

  async function settleFeishuTaskReconciliations() {
    while (pendingFeishuReconciliations.size > 0) {
      await Promise.allSettled([...pendingFeishuReconciliations]);
    }
  }

  function reconcileClaimedFeishuTasks() {
    for (const claim of database.listTaskAiStarts()) {
      const task = database.getTask(claim.taskId);
      const metadata = task
        ? trustedFeishuTaskOrigin(task, { requirePackage: true })
        : null;
      if (!task || !task.labels.includes("feishu") || !metadata) {
        if (task) {
          try {
            const current = database.getTask(task.id);
            if (
              current
              && current.status === "in_progress"
              && current.threadId === claim.threadId
            ) {
              const ready = database.releaseTaskFromAiStart(task.id, claim.claimToken, CODEX_AGENT_ACTOR);
              events.emit("task.updated", { task: ready });
            } else {
              database.deleteTaskAiStartClaim(task.id, claim.claimToken);
            }
          } catch (error) {
            console.error("Failed to recover edited Feishu task claim", error);
          }
        } else {
          try { database.deleteTaskAiStartClaim(claim.taskId, claim.claimToken); } catch {}
        }
        continue;
      }
      if (!claim.threadId) {
        try {
          const ready = database.releaseTaskFromAiStart(task.id, claim.claimToken, CODEX_AGENT_ACTOR);
          events.emit("task.updated", { task: ready });
        } catch (error) {
          console.error("Failed to recover unbound Feishu task start", error);
        }
        continue;
      }
      const thread = database.getAiChatThread(claim.threadId);
      if (!thread) {
        try {
          const ready = database.releaseTaskFromAiStart(task.id, claim.claimToken, CODEX_AGENT_ACTOR);
          events.emit("task.updated", { task: ready });
        } catch (error) {
          console.error("Failed to recover invalid Feishu task thread", error);
        }
        continue;
      }
      if (thread.origin.issueId !== task.id) {
        console.error(`Refusing to recover Feishu task '${task.id}' from mismatched thread '${claim.threadId}'`);
        try {
          const current = database.getTask(task.id);
          if (current.status === "in_progress" && current.threadId === claim.threadId) {
            const ready = database.releaseTaskFromAiStart(task.id, claim.claimToken, CODEX_AGENT_ACTOR);
            events.emit("task.updated", { task: ready });
          } else {
            database.deleteTaskAiStartClaim(task.id, claim.claimToken);
          }
        } catch (error) {
          console.error("Failed to recover mismatched Feishu task claim", error);
        }
        continue;
      }
      const latest = claim.runId ? database.getAiChatRun(claim.runId) : null;
      if (!latest) {
        try {
          const ready = database.releaseTaskFromAiStart(task.id, claim.claimToken, CODEX_AGENT_ACTOR);
          events.emit("task.updated", { task: ready });
          if (database.listAiChatRuns(claim.threadId).length === 0) {
            try { aiChat.deleteThread(claim.threadId); } catch {}
          }
        } catch (error) {
          console.error("Failed to recover Feishu task before run", error);
        }
        continue;
      }
      if (
        database.getFeishuAutoCutRun(latest.id)
        && ["completed", "failed", "interrupted"].includes(latest.status)
      ) {
        scheduleFeishuTaskReconciliation(
          task.id,
          claim.threadId,
          latest,
          CODEX_AGENT_ACTOR,
          metadata,
        );
        continue;
      }
      const artifact = database.getTaskArtifactForRun(task.id, latest.id);
      const status = terminalTaskStatusForRun(latest, metadata, artifact);
      if (!status) {
        if (task.status !== "in_progress") {
          try { database.releaseTaskFromAiStart(task.id, claim.claimToken, CODEX_AGENT_ACTOR); } catch {}
        }
        continue;
      }
      try {
        const updated = database.settleTaskAiStart(
          task.id,
          claim.claimToken,
          latest.id,
          status,
          CODEX_AGENT_ACTOR,
          completionArtifactIdForRun(status, metadata, artifact),
        );
        clearFeishuExecutionAfterRun(task.id);
        events.emit("task.updated", { task: updated });
      } catch (error) {
        console.error("Failed to recover terminal Feishu task", error);
      }
    }
  }
  function executionRequestForTask(task, metadata, packageConfig = null) {
    const mode = executionModeForMetadata(metadata);
    const packageAlias = metadata.packageAlias || "default";
    const resourceGroups = Array.isArray(packageConfig?.resourceGroups)
      ? packageConfig.resourceGroups
      : Array.isArray(metadata.resourceGroups) ? metadata.resourceGroups : [];
    return {
      requestId: task.id,
      concurrencyGroup: `autocut:${packageAlias}`,
      maxConcurrent: Number.isSafeInteger(packageConfig?.maxConcurrent) && packageConfig.maxConcurrent > 0
        ? packageConfig.maxConcurrent
        : 1,
      resourceGroups,
      mode,
    };
  }

  function isPhasedAutoCutOrigin(origin) {
    return Boolean(
      origin
      && STAGE_IDS.includes(origin.stageId)
      && origin.packageSource === "subject-config"
      && origin.stageSnapshot
      && typeof origin.stageSnapshot === "object"
      && origin.controlledContext
      && typeof origin.controlledContext === "object"
    );
  }

  function currentExecutionMetadata(task, trigger) {
    const metadata = trustedFeishuTaskOrigin(task, { requirePackage: true });
    if (!metadata) return null;
    if (trigger === "automatic" && (
      Object.hasOwn(metadata, "deliverySource")
      || metadata.rerunOfTaskId
      || database.hasFeishuCurrentConfigRerun(task.id)
      || executionModeForMetadata(metadata) !== "automatic"
      || !isPhasedAutoCutOrigin(metadata)
    )) {
      return null;
    }
    return metadata;
  }

  function requireCurrentExecutionContext(taskId, trigger) {
    assertAutomaticStartAllowed(trigger);
    const task = database.getTask(taskId);
    const metadata = currentExecutionMetadata(task, trigger);
    if (!task || !metadata) {
      throw new ApiError(
        409,
        "TASK_NOT_STARTABLE",
        "Task execution eligibility is no longer valid",
      );
    }
    return { task, metadata };
  }

  function blockedPreparationError(error) {
    const normalized = error instanceof ApiError
      ? error
      : new ApiError(
          Number.isInteger(error?.status) ? error.status : 409,
          typeof error?.code === "string" && error.code.trim()
            ? error.code.trim()
            : "AUTOCUT_RUN_PREPARATION_FAILED",
          typeof error?.message === "string" && error.message.trim()
            ? error.message.trim()
            : "Auto-Cut run preparation failed",
        );
    normalized.feishuAutoCutPreparationBlocked = true;
    return normalized;
  }

  function normalizePackageModelError(error, packageConfig) {
    if (error?.code !== "INVALID_MODEL" && error?.code !== "INVALID_REASONING_EFFORT") {
      return error;
    }
    return new ApiError(
      409,
      "PACKAGE_MODEL_UNAVAILABLE",
      `Configured model settings for package '${packageConfig?.projectName ?? packageConfig?.name ?? "Auto-Cut"}' are unavailable`,
    );
  }

  async function startClaimedTaskWithAi(
    claimedTask,
    actor,
    metadata,
    packageConfig,
    lease,
    trigger,
    autoCutRunConsent = null,
  ) {
    const threadId = randomUUID();
    let thread;
    let unsubscribeRun = null;
    try {
      const updatedTask = database.bindTaskAiStart(
        claimedTask.id,
        claimedTask.claimToken,
        claimedTask.version,
        threadId,
        actor,
      );
      events.emit("task.updated", { task: updatedTask });
      claimedTask.version = updatedTask.version;
      thread = await aiChat.createThread({
        id: threadId,
        projectId: claimedTask.projectId,
        issueId: claimedTask.id,
        title: `${claimedTask.identifier} · ${metadata.packageAlias}`,
        ...(packageConfig.model ? { model: packageConfig.model } : {}),
        ...(packageConfig.reasoningEffort ? { reasoningEffort: packageConfig.reasoningEffort } : {}),
        sandbox: "workspace-write",
      });
      database.verifyTaskAiStart(
        claimedTask.id,
        claimedTask.claimToken,
        claimedTask.version,
        thread.id,
      );
      unsubscribeRun = aiChat.subscribe(thread.id, (event) => {
        if (event?.type !== "ai.run" || !event.run || event.run.status === "running") return;
        unsubscribeRun?.();
        unsubscribeRun = null;
        scheduleFeishuTaskReconciliation(
          claimedTask.id,
          thread.id,
          event.run,
          actor,
          metadata,
          lease,
        );
      });
    } catch (error) {
      unsubscribeRun?.();
      unsubscribeRun = null;
      try {
        const rollback = database.releaseTaskFromAiStart(
          claimedTask.id,
          claimedTask.claimToken,
          actor,
        );
        events.emit("task.updated", { task: rollback });
      } catch {}
      if (thread) {
        try { aiChat.deleteThread(thread.id); } catch {}
      }
      throw normalizePackageModelError(error, packageConfig);
    }
    let run;
    try {
      run = await aiChat.startTurn(thread.id, {
        message: packageConfig.prompt,
      }, {
        taskClaimedByServer: true,
        onRunCreated: async (createdRun) => {
          database.bindTaskAiStartRun(
            claimedTask.id,
            claimedTask.claimToken,
            thread.id,
            createdRun.id,
          );
          const task = database.getTask(claimedTask.id);
          const origin = trustedFeishuTaskOrigin(task, { requirePackage: true });
          if (!isPhasedAutoCutOrigin(origin)) {
            if (!driverArtifactSourceForMetadata(metadata)) return null;
            return {
              artifactReport: {
                url: localArtifactReportUrl(claimedTask.id, createdRun.id),
                token: claimedTask.claimToken,
              },
            };
          }
          const attempt = database.createFeishuAutoCutRun({
            runId: createdRun.id,
            taskId: task.id,
            subjectKey: origin.subjectKey,
            configVersion: origin.configVersion,
            stageId: origin.stageId,
            eventId: origin.eventId,
            resultPath: path.join(
              resolved.dataDirectory,
              "autocut-runs",
              task.id,
              createdRun.id,
              "result.json",
            ),
          });
          try {
            if (!driverArtifactSourceForMetadata(origin)) {
              throw new ApiError(
                409,
                "AUTOCUT_DRIVER_REPORT_REQUIRED",
                "Phased Auto-Cut runs require the driver report artifact source",
              );
            }
            const subjectVersion = database.getFeishuSubjectVersion(
              origin.subjectKey,
              origin.configVersion,
            );
            if (!subjectVersion) {
              throw new ApiError(409, "AUTOCUT_SUBJECT_SNAPSHOT_MISSING", "The task's subject snapshot is unavailable");
            }
            const packageSnapshot = database.getFeishuTaskPackageSnapshot(task.id);
            if (!packageSnapshot) {
              throw new ApiError(409, "AUTOCUT_PACKAGE_SNAPSHOT_MISSING", "The task's package snapshot is unavailable");
            }
            const controlledContext = await readCurrentControlledContext({
              bridgeUrl: resolved.feishuBridgeUrl,
              bridgeSecret: resolved.feishuBridgeSecret,
              origin,
            });
            const prepared = await prepareFeishuRunInputs({
              dataDirectory: resolved.dataDirectory,
              task,
              run: attempt,
              origin,
              subjectVersion,
              packageSnapshot,
              controlledContext,
              vmAcquisition: vmAcquisitionForRun,
              outputsBefore: database.countFeishuAutoCutCompletedOutputs({
                baseToken: origin.baseToken,
                tableId: origin.tableId,
                recordId: origin.recordId,
                stageId: origin.stageId,
                excludeRunId: createdRun.id,
              }),
            });
            database.markFeishuAutoCutRunPrepared(createdRun.id, prepared);
            return {
              artifactReport: {
                url: localArtifactReportUrl(task.id, createdRun.id),
                token: claimedTask.claimToken,
              },
              sourceManifest: {
                path: prepared.manifestPath,
                sha256: prepared.manifestSha256,
              },
              executionInput: { path: prepared.executionInputPath },
              autoCutBinding: {
                taskId: task.id,
                runId: createdRun.id,
                subjectKey: origin.subjectKey,
                configVersion: origin.configVersion,
                stageId: origin.stageId,
                eventId: origin.eventId,
              },
              autoCutRuntime: {
                jobRoot: prepared.jobRoot,
                draftsRoot: prepared.draftsRoot,
                resultPath: prepared.resultPath,
                packageZipPath: prepared.packageZipPath,
              },
              ...(trigger === "retry" && autoCutRunConsent
                ? { autoCutRunConsent }
                : {}),
            };
          } catch (error) {
            const failure = blockedPreparationError(error);
            database.markFeishuAutoCutRunBlocked(createdRun.id, failure);
            const blockedTask = database.settleTaskAiStart(
              task.id,
              claimedTask.claimToken,
              createdRun.id,
              "blocked",
              actor,
            );
            events.emit("task.updated", { task: blockedTask });
            throw failure;
          }
        },
      });
      const preparedAttempt = database.getFeishuAutoCutRun(run.id);
      if (preparedAttempt?.state === "prepared") {
        const runningAttempt = database.updateFeishuAutoCutRun(run.id, { state: "running" });
        enqueueProcessingWritebacks(database.getTask(claimedTask.id), metadata, runningAttempt);
      }
    } catch (error) {
      unsubscribeRun?.();
      unsubscribeRun = null;
      resourceScheduler.release(lease);
      if (error?.feishuAutoCutPreparationBlocked !== true) {
        try {
          const rollback = database.getTask(claimedTask.id)
            ? database.releaseTaskFromAiStart(
              claimedTask.id,
              claimedTask.claimToken,
              actor,
            )
            : null;
          if (!rollback) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${claimedTask.id}' does not exist`);
          events.emit("task.updated", { task: rollback });
        } catch {}
        try { aiChat.deleteThread(thread.id); } catch {}
      }
      throw normalizePackageModelError(error, packageConfig);
    }
    return {
      task: database.getTask(claimedTask.id),
      thread,
      run,
      execution: {
        executionId: lease.requestId,
        leaseId: lease.leaseId,
        state: "running",
        trigger,
        mode: executionRequestForTask(claimedTask, metadata, packageConfig).mode,
        concurrencyGroup: lease.concurrencyGroup,
        resourceGroups: lease.resourceGroups,
      },
    };
  }

  function cancelPreparedAutomaticRun(run, claimedTask, actor, error) {
    database.markFeishuAutoCutRunBlocked(run.id, error);
    database.updateAiChatRun(run.id, {
      status: "interrupted", exitCode: 1, error: error.message,
      finishedAt: new Date().toISOString(),
    });
    aiChat.publishLocalRun(run.id);
    const task = database.releaseTaskFromAiStart(claimedTask.id, claimedTask.claimToken, actor);
    clearFeishuExecutionAfterRun(claimedTask.id);
    events.emit("task.updated", { task });
  }

  async function prepareClaimedPhasedAutoCutRun(
    claimedTask,
    actor,
    metadata,
    packageConfig,
    assertStartAllowed,
    { signal, onRunCreated } = {},
  ) {
    assertStartAllowed();
    const threadId = randomUUID();
    const project = database.getProject(claimedTask.projectId);
    if (!project) {
      throw new ApiError(404, "PROJECT_NOT_FOUND", `Project '${claimedTask.projectId}' does not exist`);
    }
    const thread = database.createAiChatThread({
      id: threadId,
      title: `${claimedTask.identifier} · ${metadata.packageAlias}`,
      origin: {
        projectId: project.id,
        projectName: project.name,
        workspacePath: packageConfig.workspacePath,
        issueId: claimedTask.id,
        issueIdentifier: claimedTask.identifier,
      },
      model: "local-autocut",
      reasoningEffort: "none",
      sandbox: "workspace-write",
    });
    const boundTask = database.bindTaskAiStart(
      claimedTask.id,
      claimedTask.claimToken,
      claimedTask.version,
      thread.id,
      actor,
    );
    events.emit("task.updated", { task: boundTask });
    const run = database.createAiChatRun({ threadId: thread.id });
    onRunCreated?.(run);
    aiChat.publishLocalRun(run.id);
    aiChat.recordLocalProgress(run.id, { phase: "input_prepare", status: "running" });
    database.bindTaskAiStartRun(
      boundTask.id,
      claimedTask.claimToken,
      thread.id,
      run.id,
    );
    const origin = trustedFeishuTaskOrigin(database.getTask(boundTask.id), { requirePackage: true });
    const attempt = database.createFeishuAutoCutRun({
      runId: run.id,
      taskId: boundTask.id,
      subjectKey: origin.subjectKey,
      configVersion: origin.configVersion,
      stageId: origin.stageId,
      eventId: origin.eventId,
      resultPath: path.join(
        resolved.dataDirectory,
        "autocut-runs",
        boundTask.id,
        run.id,
        "result.json",
      ),
    });
    try {
      if (!driverArtifactSourceForMetadata(origin)) {
        throw new ApiError(
          409,
          "AUTOCUT_DRIVER_REPORT_REQUIRED",
          "Phased Auto-Cut runs require the driver report artifact source",
        );
      }
      const subjectVersion = database.getFeishuSubjectVersion(origin.subjectKey, origin.configVersion);
      if (!subjectVersion) {
        throw new ApiError(409, "AUTOCUT_SUBJECT_SNAPSHOT_MISSING", "The task's subject snapshot is unavailable");
      }
      const packageSnapshot = database.getFeishuTaskPackageSnapshot(boundTask.id);
      if (!packageSnapshot) {
        throw new ApiError(409, "AUTOCUT_PACKAGE_SNAPSHOT_MISSING", "The task's package snapshot is unavailable");
      }
      const controlledContext = await readCurrentControlledContext({
        bridgeUrl: resolved.feishuBridgeUrl,
        bridgeSecret: resolved.feishuBridgeSecret,
        origin,
        signal,
      });
      assertStartAllowed();
      const prepared = await prepareFeishuRunInputs({
        dataDirectory: resolved.dataDirectory,
        task: boundTask,
        run: attempt,
        origin,
        subjectVersion,
        packageSnapshot,
        controlledContext,
        vmAcquisition: vmAcquisitionForRun,
        outputsBefore: database.countFeishuAutoCutCompletedOutputs({
          baseToken: origin.baseToken,
          tableId: origin.tableId,
          recordId: origin.recordId,
          stageId: origin.stageId,
          excludeRunId: run.id,
        }),
      });
      assertStartAllowed();
      aiChat.recordLocalProgress(run.id, { phase: "input_prepare", status: "complete" });
      return {
        task: database.getTask(boundTask.id),
        thread,
        run,
        autoCutRun: database.markFeishuAutoCutRunPrepared(run.id, prepared),
      };
    } catch (error) {
      if (error?.code === "AUTOMATIC_EXECUTION_DISABLED") {
        cancelPreparedAutomaticRun(run, claimedTask, actor, error);
        throw error;
      }
      const interrupted = signal?.aborted || error?.code === "AUTOCUT_RUN_INTERRUPTED";
      const failure = blockedPreparationError(interrupted
        ? autoCutResultError("AUTOCUT_RUN_INTERRUPTED", "Auto-Cut was interrupted")
        : error);
      database.markFeishuAutoCutRunBlocked(run.id, failure);
      aiChat.recordLocalProgress(run.id, { phase: "input_prepare", status: "failed" });
      database.updateAiChatRun(run.id, {
        status: interrupted ? "interrupted" : "failed",
        exitCode: 1,
        error: failure.message.slice(0, 65_536),
        finishedAt: new Date().toISOString(),
      });
      aiChat.publishLocalRun(run.id);
      const blockedTask = database.settleTaskAiStart(
        boundTask.id,
        claimedTask.claimToken,
        run.id,
        "blocked",
        actor,
      );
      clearFeishuExecutionAfterRun(boundTask.id);
      events.emit("task.updated", { task: blockedTask });
      throw failure;
    }
  }

  async function startClaimedTaskWithLocalAutoCut(
    claimedTask,
    actor,
    metadata,
    packageConfig,
    lease,
    trigger,
    autoCutRunConsent = null,
    assertStartAllowed = () => assertAutomaticStartAllowed(trigger),
  ) {
    let resolveLifecycle;
    const localRunAbort = {
      runId: null,
      controller: new AbortController(),
      completion: new Promise((resolve) => { resolveLifecycle = resolve; }),
    };
    const localRunSignal = AbortSignal.any([
      taskStartAbortController.signal,
      localRunAbort.controller.signal,
    ]);
    const assertLocalRunAllowed = () => {
      assertTaskStartAllowed();
      assertStartAllowed();
      if (localRunSignal.aborted) {
        throw autoCutResultError("AUTOCUT_RUN_INTERRUPTED", "Auto-Cut was interrupted");
      }
    };
    localAutoCutRunAborts.set(claimedTask.id, localRunAbort);
    let prepared;
    try {
      prepared = await prepareClaimedPhasedAutoCutRun(
        claimedTask,
        actor,
        metadata,
        packageConfig,
        assertLocalRunAllowed,
        {
          signal: localRunSignal,
          onRunCreated(run) { localRunAbort.runId = run.id; },
        },
      );
      assertLocalRunAllowed();
      const runningAttempt = database.updateFeishuAutoCutRun(prepared.run.id, { state: "running" });
      enqueueProcessingWritebacks(prepared.task, metadata, runningAttempt);
    } catch (error) {
      if (prepared && error?.code === "AUTOMATIC_EXECUTION_DISABLED") {
        cancelPreparedAutomaticRun(prepared.run, claimedTask, actor, error);
      }
      resourceScheduler.release(lease);
      if (error?.feishuAutoCutPreparationBlocked !== true) {
        try {
          const rollback = database.releaseTaskFromAiStart(
            claimedTask.id,
            claimedTask.claimToken,
            actor,
          );
          events.emit("task.updated", { task: rollback });
        } catch {}
      }
      if (localAutoCutRunAborts.get(claimedTask.id) === localRunAbort) {
        localAutoCutRunAborts.delete(claimedTask.id);
      }
      resolveLifecycle();
      throw error;
    }

    let operation;
    operation = (async () => {
      try {
        let terminalRun;
        let activePhase = "environment_check";
        const onProgress = (progress) => {
          const event = aiChat.recordLocalProgress(prepared.run.id, progress);
          // Only accepted, persisted events may change the failure stage.
          if (event) activePhase = event.data.phase;
        };
        try {
          onProgress({ phase: "environment_check", status: "running" });
          await autoCutRunner({
            run: prepared.autoCutRun,
            packageConfig,
            environment: codexProcessEnvironment,
            resolveRelay: (providerId) => aiProviders.relayForRun(providerId),
            ...localAutoCutDeadlines,
            signal: localRunSignal,
            onProgress,
            ...(trigger === "retry" && autoCutRunConsent ? { autoCutRunConsent } : {}),
          });
          onProgress({ phase: "artifact_report", status: "running" });
          const result = await reportLocalAutoCutArtifact(prepared.autoCutRun, claimedTask.claimToken);
          if (result.status === "blocked") {
            throw autoCutResultError(result.error.code, result.error.message);
          }
          onProgress({ phase: "artifact_report", status: "complete" });
          terminalRun = database.updateAiChatRun(prepared.run.id, {
            status: "completed",
            exitCode: 0,
            error: null,
            finishedAt: new Date().toISOString(),
          });
        } catch (error) {
          database.markFeishuAutoCutRunBlocked(prepared.run.id, error);
          onProgress({ phase: activePhase, status: "failed" });
          terminalRun = database.updateAiChatRun(prepared.run.id, {
            status: error?.name === "AbortError" || error?.code === "AUTOCUT_RUN_INTERRUPTED"
              ? "interrupted"
              : "failed",
            exitCode: 1,
            error: String(error?.message ?? error).slice(0, 65_536),
            finishedAt: new Date().toISOString(),
          });
        }
        aiChat.publishLocalRun(prepared.run.id);
        await scheduleFeishuTaskReconciliation(
          prepared.task.id,
          prepared.thread.id,
          terminalRun,
          actor,
          metadata,
          lease,
        );
      } finally {
        if (localAutoCutRunAborts.get(prepared.task.id) === localRunAbort) {
          localAutoCutRunAborts.delete(prepared.task.id);
        }
        resolveLifecycle();
      }
    })();
    pendingLocalAutoCutRuns.add(operation);
    void operation.finally(() => pendingLocalAutoCutRuns.delete(operation)).catch(() => {});

    return {
      task: database.getTask(claimedTask.id),
      thread: prepared.thread,
      run: prepared.run,
      execution: {
        executionId: lease.requestId,
        leaseId: lease.leaseId,
        state: "running",
        trigger,
        mode: executionRequestForTask(claimedTask, metadata, packageConfig).mode,
        concurrencyGroup: lease.concurrencyGroup,
        resourceGroups: lease.resourceGroups,
      },
    };
  }

  async function startTaskWithAi(
    task,
    actor,
    metadata,
    {
      trigger = "manual",
      signal = taskStartAbortController.signal,
      lease: providedLease = null,
      autoCutRunConsent = null,
    } = {},
  ) {
    assertAutomaticStartAllowed(trigger);
    const policyVersion = trigger === "automatic"
      ? database.getAutomaticExecutionSetting(automaticExecutionDefault).version : null;
    const assertStartAllowed = () => assertAutomaticStartAllowed(trigger, policyVersion);
    assertTaskStartAllowed(signal);
    const packages = await feishuPackages.read();
    assertTaskStartAllowed(signal);
    ({ task, metadata } = requireCurrentExecutionContext(task.id, trigger));
    const livePackage = packages[metadata.packageAlias];
    if (!livePackage) {
      throw new ApiError(
        409,
        "UNKNOWN_PACKAGE_ALIAS",
        `Package '${metadata.packageAlias}' is not configured on this Taskboard`,
      );
    }
    if (livePackage.state && livePackage.state !== "enabled") {
      throw new ApiError(409, "PACKAGE_DISABLED", "Auto-Cut package is disabled and cannot start");
    }
    const storedSnapshot = database.getFeishuTaskPackageSnapshot(task.id);
    if (storedSnapshot && !workflowTemplatesEqual(storedSnapshot.workflowTemplate, livePackage.workflowTemplate)) {
      throw new ApiError(409, "TASK_PACKAGE_WORKFLOW_IMMUTABLE", "The saved task workflow differs from the current package");
    }
    const packageConfig = storedSnapshot
      ? {
          ...livePackage,
          ...storedSnapshot,
          maxConcurrent: livePackage.maxConcurrent,
          state: livePackage.state,
          // The edit package's card model applies from the next run on, also for tasks
          // created before it was changed (it is how the editor switches the package's AI).
          ...(livePackage.workflowTemplate?.id === "document_edit_zip"
            ? { model: livePackage.model ?? null, reasoningEffort: livePackage.reasoningEffort ?? null,
              aiProviderId: livePackage.aiProviderId ?? null }
            : {}),
        }
      : livePackage;
    await assertExecutablePackageWorkflow(packageConfig);
    // A Feishu subject project identifies the Base/table queue.  The trusted
    // package alias identifies the Auto-Cut workspace and may be shared by
    // multiple subject projects; never require the two identities to match.
    try {
      const workspacePath = await realpath(packageConfig.workspacePath);
      if (!(await stat(workspacePath)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new ApiError(
        409,
        "PACKAGE_WORKSPACE_UNAVAILABLE",
        `Configured workspace for package '${packageConfig.projectName}' is unavailable`,
      );
    }
    assertTaskStartAllowed(signal);
    const latest = requireCurrentExecutionContext(task.id, trigger);
    if (latest.metadata.packageAlias !== metadata.packageAlias) {
      throw new ApiError(409, "TASK_NOT_STARTABLE", "Task execution package changed during startup");
    }
    const latestPackages = await feishuPackages.read();
    assertTaskStartAllowed(signal);
    const latestPackage = latestPackages[metadata.packageAlias];
    if (!latestPackage) {
      throw new ApiError(
        409,
        "UNKNOWN_PACKAGE_ALIAS",
        `Package '${metadata.packageAlias}' is not configured on this Taskboard`,
      );
    }
    if (latestPackage.state && latestPackage.state !== "enabled") {
      throw new ApiError(409, "PACKAGE_DISABLED", "Auto-Cut package is disabled and cannot start");
    }
    if (!workflowTemplatesEqual(packageConfig.workflowTemplate, latestPackage.workflowTemplate)) {
      throw new ApiError(409, "TASK_PACKAGE_WORKFLOW_IMMUTABLE", "The package workflow changed during startup");
    }
    await assertExecutablePackageWorkflow(latestPackage);
    const finalContext = requireCurrentExecutionContext(task.id, trigger);
    assertStartAllowed();
    if (finalContext.metadata.packageAlias !== metadata.packageAlias) {
      throw new ApiError(409, "TASK_NOT_STARTABLE", "Task execution package changed during startup");
    }
    task = finalContext.task;
    metadata = finalContext.metadata;
    const startableTask = task.threadId
      ? database.detachFailedPreStartThreadForRetry(task.id, task.version, actor)
      : task;
    const claimedTask = database.claimTaskForAiStart(
      startableTask.id,
      startableTask.version,
      actor,
    );
    events.emit("task.updated", { task: claimedTask });
    const execution = executionRequestForTask(claimedTask, metadata, packageConfig);
    let lease = providedLease;
    try {
      if (!lease) lease = await resourceScheduler.request(execution);
      assertTaskStartAllowed(signal);
      assertStartAllowed();
      const useLocalAutoCut = isPhasedAutoCutOrigin(metadata)
        && (trigger === "automatic" || (
          trigger === "retry"
          && autoCutRunConsent?.allowVideoAudioAsr === true
          && autoCutRunConsent?.allowConfiguredLocalOutput === true
        ));
      // The edit package has no Codex prompt contract: it only runs through its local runner.
      if (!useLocalAutoCut && packageConfig.workflowTemplate?.id === "document_edit_zip") {
        throw new ApiError(
          409,
          "PACKAGE_LOCAL_RUN_REQUIRED",
          "This package runs only through the local Auto-Cut runner (automatic start or authorised retry)",
        );
      }
      const startClaimedTask = useLocalAutoCut
        ? startClaimedTaskWithLocalAutoCut
        : startClaimedTaskWithAi;
      return await startClaimedTask(
        claimedTask,
        actor,
        metadata,
        packageConfig,
        lease,
        trigger,
        autoCutRunConsent,
        assertStartAllowed,
      );
    } catch (error) {
      if (lease) resourceScheduler.release(lease);
      if (error?.feishuAutoCutPreparationBlocked !== true) {
        try {
          const rollback = database.releaseTaskFromAiStart(
            claimedTask.id,
            claimedTask.claimToken,
            actor,
          );
          events.emit("task.updated", { task: rollback });
        } catch {}
      }
      throw error;
    }
  }
  const executionCoordinator = createFeishuExecutionCoordinator({
    database,
    packageStore: feishuPackages,
    scheduler: resourceScheduler,
    allowAutomaticExecution: automaticExecutionEnabled,
    validatePackageWorkflow: async (record, snapshot) => {
      if (snapshot && !workflowTemplatesEqual(snapshot.workflowTemplate, record.workflowTemplate)) {
        throw new ApiError(409, "TASK_PACKAGE_WORKFLOW_IMMUTABLE", "The saved task workflow differs from the current package");
      }
      await assertExecutablePackageWorkflow(record);
      if (snapshot) await assertExecutablePackageWorkflow(snapshot);
    },
    resolveCurrentMetadata: (task, { trigger } = {}) => currentExecutionMetadata(task, trigger),
    onTaskUpdated: (task) => events.emit("task.updated", { task }),
    startClaimedTask: (
      task,
      metadata,
      lease,
      trigger,
      actor,
      autoCutRunConsent,
    ) => startTaskWithAi(
      task,
      actor ?? CODEX_AGENT_ACTOR,
      metadata,
      { trigger, lease, autoCutRunConsent },
    ),
  });
  reconcileClaimedFeishuTasks();
  void executionCoordinator.recover().catch((error) => {
    console.error(`Failed to recover Feishu execution queue: ${error?.code ?? "RECOVERY_FAILED"}`);
  });
  const projectSummary = new ProjectSummaryService({
    database,
    codexExecutable: resolved.codexExecutable,
    processEnv: codexProcessEnvironment,
    workspacePath: PROJECT_ROOT,
  });
  const aiEventResponses = new Set();
  const codexSessionSearches = new Map();
  const codexSessionStateCache = new Map();
  const codexSessionsDirectory = path.join(path.dirname(resolved.codexStatePath), "sessions");

  async function findCodexSession(threadId) {
    const cached = codexSessionSearches.get(threadId);
    if (cached && (cached.path || Date.now() - cached.checkedAt < 5_000)) return cached.path;

    const suffix = `-${threadId}.jsonl`;
    const directories = [codexSessionsDirectory];
    while (directories.length > 0) {
      const directory = directories.pop();
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      for (const entry of entries) {
        const entryPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          directories.push(entryPath);
        } else if (entry.isFile() && entry.name.endsWith(suffix)) {
          codexSessionSearches.set(threadId, { path: entryPath, checkedAt: Date.now() });
          return entryPath;
        }
      }
    }

    codexSessionSearches.set(threadId, { path: null, checkedAt: Date.now() });
    return null;
  }

  async function readCodexSessionState(threadId) {
    const sessionPath = await findCodexSession(threadId);
    if (!sessionPath) return null;

    const sessionStat = await stat(sessionPath);
    const cached = codexSessionStateCache.get(sessionPath);
    if (cached?.size === sessionStat.size && cached.mtimeMs === sessionStat.mtimeMs) {
      return cached.state;
    }

    const length = Math.min(sessionStat.size, CODEX_PLAN_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const handle = await open(sessionPath, "r");
    try {
      await handle.read(buffer, 0, length, sessionStat.size - length);
    } finally {
      await handle.close();
    }

    const lines = buffer.toString("utf8").split("\n");
    if (length < sessionStat.size) lines.shift();
    const records = [];
    for (const line of lines) {
      try {
        records.push(JSON.parse(line));
      } catch {}
    }

    let runningTurnId = null;
    for (const record of records) {
      const payload = record?.payload;
      if (record?.type !== "event_msg" || typeof payload?.turn_id !== "string") continue;
      if (payload.type === "task_started") runningTurnId = payload.turn_id;
      if (
        (payload.type === "task_complete" || payload.type === "turn_aborted")
        && payload.turn_id === runningTurnId
      ) {
        runningTurnId = null;
      }
    }

    let progress = null;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      const payload = record?.payload;
      if (payload?.type !== "custom_tool_call" || typeof payload.input !== "string") continue;

      let statuses = [];
      if (payload.name === "update_plan") {
        try {
          const input = JSON.parse(payload.input);
          statuses = Array.isArray(input.plan)
            ? input.plan.map((item) => item?.status).filter(Boolean)
            : [];
        } catch {}
      } else if (payload.name === "exec") {
        const callIndex = payload.input.lastIndexOf("tools.update_plan(");
        if (callIndex < 0) continue;
        statuses = [...payload.input.slice(callIndex).matchAll(
          /["']?status["']?\s*:\s*["'](completed|in_progress|pending)["']/g,
        )].map((match) => match[1]);
      }

      if (statuses.length > 0) {
        progress = {
          completed: statuses.filter((status) => status === "completed").length,
          total: statuses.length,
        };
        break;
      }
    }

    const state = {
      completed: progress?.completed ?? null,
      total: progress?.total ?? null,
      running: runningTurnId !== null,
    };
    codexSessionStateCache.set(sessionPath, {
      size: sessionStat.size,
      mtimeMs: sessionStat.mtimeMs,
      state,
    });
    return state;
  }

  const server = createServer(async (request, response) => {
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    try {
      const incomingUrl = new URL(request.url, "http://127.0.0.1");
      if (resolved.instanceToken && incomingUrl.pathname !== "/health") {
        if (incomingUrl.pathname === routePrefix) {
          response.writeHead(301, { location: `${incomingUrl.pathname}/${incomingUrl.search}` });
          response.end();
          return;
        }
        if (
          incomingUrl.pathname !== routePrefix
          && !incomingUrl.pathname.startsWith(`${routePrefix}/`)
        ) {
          throw new ApiError(404, "NOT_FOUND", "Route not found");
        }
        request.url = `${incomingUrl.pathname.slice(routePrefix.length) || "/"}${incomingUrl.search}`;
      }

      const configuredTrustedRequest = assertTrustedNetworkRequest(
        request,
        Boolean(resolved.instanceToken),
        resolved.trustedOrigins,
      );
      const origin = request.headers.origin;
      const trustedEmbedOrigin = TRUSTED_EMBED_ORIGINS.has(origin)
        || (Boolean(resolved.instanceToken) && origin === "null");
      if (trustedEmbedOrigin) {
        response.setHeader("access-control-allow-origin", origin);
        response.setHeader("access-control-allow-methods", "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS");
        response.setHeader(
          "access-control-allow-headers",
          request.headers["access-control-request-headers"] ?? "content-type",
        );
        response.setHeader("access-control-expose-headers", "x-codex-taskboard-proof");
        response.setHeader("access-control-allow-private-network", "true");
        response.setHeader("vary", "origin");
        if (request.method === "OPTIONS") {
          response.writeHead(204);
          response.end();
          return;
        }
      }
      if (resolved.instanceToken && origin === "app://-") {
        const challenge = request.headers["x-codex-taskboard-challenge"];
        if (typeof challenge !== "string" || !/^[a-f0-9]{32,128}$/i.test(challenge)) {
          throw new ApiError(401, "INVALID_INSTANCE_CHALLENGE", "Launcher challenge is required");
        }
        response.setHeader(
          "x-codex-taskboard-proof",
          createHmac("sha256", resolved.instanceSecret).update(challenge).digest("hex"),
        );
      }
      const url = new URL(request.url, "http://127.0.0.1");
      const pathname = url.pathname;
      if (pathname.startsWith("/api/local/feishu/workflow/") && !pathname.startsWith("/api/local/feishu/workflow/subject-share/")) {
        assertLoopbackRequest(request);
        const result = await feishuWorkflowApi.handle({
          method: request.method,
          pathname,
          body: request.method === "GET" ? null : await readJson(request),
          query: url.searchParams,
        });
        if (result) return sendJson(response, result.status, result.body);
      }
      const isLocalAiRoute = pathname === "/api/local/ai" || pathname.startsWith("/api/local/ai/");
      const isDevelopmentContextsRoute = /^\/api\/projects\/[^/]+\/development-contexts$/.test(pathname);
      if (
        configuredTrustedRequest
        && (
          pathname.startsWith("/api/local/")
          || pathname === "/api/device-workspaces"
          || isDevelopmentContextsRoute
        )
      ) {
        throw new ApiError(
          409,
          "LOCAL_COMPANION_REQUIRED",
          "This capability requires a device-local Taskboard origin",
        );
      }
      if (isLocalAiRoute) {
        assertAiLoopbackRequest(request);
      } else if (pathname.startsWith("/api/local/")) {
        assertLoopbackRequest(request);
      }
      if (pathname === "/api/local/feishu/package-board") {
        const result = await packageBoardSettings.handle({
          method: request.method, pathname, query: url.searchParams,
          body: request.method === "PATCH" ? await readJson(request) : null,
        });
        return sendJson(response, result.status, result.body);
      }
      if (pathname === "/api/local/feishu/vm-overview") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const params = [...url.searchParams.keys()];
        if (params.some(key => key !== "projectId") || url.searchParams.getAll("projectId").length > 1) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Unsupported VM overview query parameter");
        }
        const requested = url.searchParams.get("projectId");
        if (requested !== null && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u.test(requested)) {
          throw new ApiError(400, "INVALID_QUERY_PARAMETER", "VM overview projectId is invalid");
        }
        return sendJson(response, 200, {
          ...readVmOverview({ database, scheduler: resourceScheduler, projectId: requested }),
          linkHealth: linkHealth.snapshot(),
        });
      }
      if (/^\/api\/local\/feishu\/subjects\/[^/]+\/package-workflow-drafts\/[^/]+(?:\/enable)?$/u.test(pathname)) {
        assertNoQuery(url.searchParams, pathname);
        const result = await feishuPackageWorkflowDrafts.handle({
          method: request.method, pathname,
          body: request.method === "GET" ? null : await readJson(request),
        });
        if (result) return sendJson(response, result.status, result.body);
      }
      if (pathname.startsWith("/api/local/feishu/workflow/subject-share/")) {
        const result = await feishuSubjectShareApi.handle({
          method: request.method, pathname, query: url.searchParams,
          body: request.method === "GET" ? null : await readJson(request),
        });
        if (result) return sendJson(response, result.status, result.body);
      }
      if (pathname === "/api/local/vm-downloads" || pathname.startsWith("/api/local/vm-downloads/")) {
        assertNoQuery(url.searchParams, pathname);
        const host = parseRequestHost(request.headers.host);
        if (!isLoopbackHostname(host.hostname)) throw new ApiError(403, "INVALID_HOST", "VM downloads require a loopback Host");
        const origin = request.headers.origin;
        if (origin && origin !== "app://-") {
          let originUrl;
          try { originUrl = new URL(origin); } catch {}
          if (!originUrl || !["http:", "https:"].includes(originUrl.protocol) || !isLoopbackHostname(originUrl.hostname)) {
            throw new ApiError(403, "INVALID_ORIGIN", "VM downloads require a loopback Origin");
          }
        }
        if (origin === "app://-" && !resolved.instanceToken) throw new ApiError(403, "INVALID_ORIGIN", "VM downloads require a verified launcher");
        let input;
        if (request.method !== "GET") {
          if (request.headers["x-taskboard-client"] !== "web") throw new ApiError(403, "LOCAL_SETTINGS_CLIENT_REQUIRED", "VM downloads require an explicit web request");
          if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") throw new ApiError(415, "JSON_REQUIRED", "VM downloads require JSON");
          input = await readJson(request);
          assertPlainObject(input);
        }
        try {
          const downloads = getVmDownloads();
          if (pathname === "/api/local/vm-downloads" && request.method === "GET") return sendJson(response, 200, downloads.snapshot());
          if (pathname === "/api/local/vm-downloads/settings" && request.method === "PUT") return sendJson(response, 200, downloads.updateSettings(input));
          if (pathname === "/api/local/vm-downloads/notifications/test" && request.method === "POST") {
            assertAllowedKeys(input, new Set());
            return sendJson(response, 200, await downloads.sendTestNotification());
          }
          if (pathname === "/api/local/vm-downloads/jobs" && request.method === "POST") return sendJson(response, 201, downloads.enqueue(input));
          if (pathname === "/api/local/vm-downloads/jobs/cleanup" && request.method === "POST") {
            assertAllowedKeys(input, new Set(["jobIds"]));
            return sendJson(response, 200, downloads.cleanup(input.jobIds));
          }
          if (request.method === "POST") {
            if (["/api/local/vm-downloads/login", "/api/local/vm-downloads/logout"].includes(pathname)) {
              assertAllowedKeys(input, new Set());
              if (pathname.endsWith("/login")) return sendJson(response, 200, await downloads.beginLogin());
              return sendJson(response, 200, await downloads.logout());
            }
            const action = /^\/api\/local\/vm-downloads\/jobs\/([A-Za-z0-9_.:-]{1,128})\/(resume|extend|recover|remove|cancel-unsubmitted|reveal)$/u.exec(pathname);
            if (action) {
              if (action[2] === "recover") {
                assertAllowedKeys(input, new Set(["confirmRepeatableResource"]));
                if (input.confirmRepeatableResource !== true) throw new ApiError(400, "VM_DOWNLOAD_RECOVERY_CONFIRMATION_REQUIRED", "VM_DOWNLOAD_RECOVERY_CONFIRMATION_REQUIRED");
              } else assertAllowedKeys(input, new Set());
              if (action[2] === "reveal") return sendJson(response, 200, await downloads.revealFile(action[1]));
              const result = action[2] === "remove"
                ? downloads.remove(action[1])
                : action[2] === "cancel-unsubmitted" ? downloads.cancelUnsubmitted(action[1])
                : downloads[action[2]](action[1], input);
              return sendJson(response, 200, result);
            }
            assertAllowedKeys(input, new Set());
          }
          throw new ApiError(404, "NOT_FOUND", "VM download route not found");
        } catch (error) {
          if (error instanceof ApiError) throw error;
          const code = /^VM_[A-Z0-9_]{1,100}$/u.test(error?.code) ? error.code : "VM_DOWNLOAD_FAILED";
          const status = code === "VM_APPROVAL_JOB_NOT_FOUND" ? 404
              : ["VM_AUTH_REQUIRED", "VM_APPLICANT_CHANGED", "VM_APPROVAL_JOB_BUSY", "VM_APPROVAL_QUEUE_ITEM_NOT_CLEARABLE", "VM_APPROVAL_NOT_RESUMABLE", "VM_APPROVAL_NOT_EXTENDABLE",
              "VM_DOWNLOAD_RECOVERY_NOT_ALLOWED", "VM_DOWNLOAD_RECOVERY_ARTIFACT_PRESENT", "VM_DOWNLOAD_RECOVERY_PATH_INVALID", "VM_RESOURCE_ALREADY_CLAIMED", "VM_APPROVAL_CANCEL_NOT_ALLOWED",
              "VM_DOWNLOAD_FILE_UNAVAILABLE", "VM_DOWNLOAD_FILE_MISSING"].includes(code) ? 409
              : ["VM_DOWNLOAD_INPUT_INVALID", "VM_DOWNLOAD_BATCH_INVALID", "VM_APPROVAL_REQUEST_INVALID", "VM_APPROVAL_STORE_INPUT_INVALID"].includes(code) ? 400 : 503;
          throw new ApiError(status, code, code);
        }
      }
      const assertLocalSettingsRequest = () => {
        assertNoQuery(url.searchParams, pathname);
        const host = parseRequestHost(request.headers.host);
        if (!isLoopbackHostname(host.hostname)) throw new ApiError(403, "INVALID_HOST", "Local settings require a loopback Host");
        const origin = request.headers.origin;
        if (origin && origin !== "app://-") {
          let originUrl;
          try { originUrl = new URL(origin); } catch {}
          if (!originUrl || !["http:", "https:"].includes(originUrl.protocol)
            || !isLoopbackHostname(originUrl.hostname)) {
            throw new ApiError(403, "INVALID_ORIGIN", "Local settings require a loopback Origin");
          }
        }
        if (origin === "app://-" && !resolved.instanceToken) {
          throw new ApiError(403, "INVALID_ORIGIN", "Local settings require a verified launcher");
        }
      };
      const readLocalSettingsJson = async () => {
        if (request.headers["x-taskboard-client"] !== "web") throw new ApiError(403, "LOCAL_SETTINGS_CLIENT_REQUIRED", "Local settings require an explicit web request");
        if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
          throw new ApiError(415, "JSON_REQUIRED", "Local settings require JSON");
        }
        const input = await readJson(request);
        assertPlainObject(input);
        return input;
      };
      if (pathname === "/api/local/settings/ai-providers" || pathname.startsWith("/api/local/settings/ai-providers/")) {
        assertLocalSettingsRequest();
        const rest = pathname.slice("/api/local/settings/ai-providers".length).split("/").filter(Boolean);
        const PROFILE = ["name", "baseUrl", "wireApi", "apiKey", "model", "vmModel", "expectedVersion"];
        if (rest.length === 0) {
          if (request.method === "GET") return sendJson(response, 200, await aiProviders.list());
          if (request.method === "POST") {
            const input = await readLocalSettingsJson();
            assertAllowedKeys(input, new Set(PROFILE));
            return sendJson(response, 201, await aiProviders.create(input));
          }
          return methodNotAllowed(response, ["GET", "POST"]);
        }
        if (rest.length === 1 && ["test", "import-current"].includes(rest[0])) {
          if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
          const input = await readLocalSettingsJson();
          if (rest[0] === "test") {
            assertAllowedKeys(input, new Set(["id", "baseUrl", "apiKey"]));
            return sendJson(response, 200, await aiProviders.test(input));
          }
          assertAllowedKeys(input, new Set(["expectedVersion", "name"]));
          return sendJson(response, 201, await aiProviders.importCurrent(input));
        }
        if (rest[0] === "active-models" && (rest.length === 1 || (rest.length === 2 && /^[0-9a-f-]{36}$/u.test(rest[1])))) {
          if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
          return sendJson(response, 200, await aiProviders.activeModels(rest[1] ?? null));
        }
        const id = rest[0];
        if (!/^[0-9a-f-]{36}$/u.test(id) || rest.length > 2) throw new ApiError(404, "AI_PROVIDER_NOT_FOUND", "接口不存在");
        if (rest[1] === "activate") {
          if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
          const input = await readLocalSettingsJson();
          assertAllowedKeys(input, new Set(["expectedVersion"]));
          const result = await aiProviders.activate(id, input);
          await vmAiIntentRefresh?.();
          return sendJson(response, 200, result);
        }
        if (rest.length !== 1) throw new ApiError(404, "AI_PROVIDER_NOT_FOUND", "接口不存在");
        if (request.method === "PUT") {
          const input = await readLocalSettingsJson();
          assertAllowedKeys(input, new Set(PROFILE));
          const result = await aiProviders.update(id, input);
          await vmAiIntentRefresh?.();
          return sendJson(response, 200, result);
        }
        if (request.method === "DELETE") {
          const input = await readLocalSettingsJson();
          assertAllowedKeys(input, new Set(["expectedVersion"]));
          return sendJson(response, 200, await aiProviders.remove(id, input));
        }
        return methodNotAllowed(response, ["PUT", "DELETE"]);
      }
      if (pathname === "/api/local/settings/accounts" || pathname.startsWith("/api/local/settings/accounts/")) {
        assertLocalSettingsRequest();
        const rest = pathname.slice("/api/local/settings/accounts".length).split("/").filter(Boolean);
        const FEISHU_KEYS = new Set(["appId", "appSecret"]);
        if (rest.length === 0) {
          if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
          return sendJson(response, 200, await localAccounts.list());
        }
        const [section, action] = rest;
        if (rest.length > 2) throw new ApiError(404, "ACCOUNT_ROUTE_NOT_FOUND", "账号接入操作不存在");
        const readAccountJson = async (allowed) => {
          const input = await readLocalSettingsJson();
          assertAllowedKeys(input, allowed);
          return input;
        };
        if (section === "feishu") {
          if (!action) {
            if (request.method === "PUT") {
              const result = await localAccounts.saveFeishuApp(await readAccountJson(FEISHU_KEYS));
              if (result.ok) events.emit("local-accounts.updated", {});
              return sendJson(response, result.ok ? 200 : 400, result);
            }
            if (request.method === "DELETE") {
              await readAccountJson(new Set());
              const state = await localAccounts.removeFeishuApp();
              events.emit("local-accounts.updated", {});
              return sendJson(response, 200, state);
            }
            return methodNotAllowed(response, ["PUT", "DELETE"]);
          }
          if (action === "test" && request.method === "POST") {
            return sendJson(response, 200, await localAccounts.testFeishuApp(await readAccountJson(FEISHU_KEYS)));
          }
          throw new ApiError(404, "ACCOUNT_ROUTE_NOT_FOUND", "账号接入操作不存在");
        }
        if (section === "lark") {
          if (!action && request.method === "GET") return sendJson(response, 200, await localAccounts.larkStatus());
          if (action === "profiles" && request.method === "GET") {
            return sendJson(response, 200, await localAccounts.larkProfiles());
          }
          if (action === "bind" && request.method === "POST") {
            const input = await readAccountJson(new Set(["existing", "profileName", "appId", "appSecret", "brand"]));
            if (!["profile", "saved", "new"].includes(input.existing)) {
              throw new ApiError(400, "LARK_APP_INVALID", "existing 只能是 profile、saved 或 new");
            }
            const result = await localAccounts.larkBindApp(input);
            if (result.ok) events.emit("local-accounts.updated", {});
            return sendJson(response, result.ok ? 200 : 409, result);
          }
          if (action === "login" && request.method === "POST") {
            const input = await readAccountJson(new Set(["domain"]));
            const result = await localAccounts.larkLoginStart(input);
            return sendJson(response, result.ok ? 200 : 503, result);
          }
          if (action === "login" && request.method === "PUT") {
            const input = await readAccountJson(new Set(["deviceCode"]));
            const result = await localAccounts.larkLoginFinish(input);
            if (result.ok) events.emit("local-accounts.updated", {});
            return sendJson(response, result.ok ? 200 : 409, result);
          }
          if (action === "logout" && request.method === "POST") {
            await readAccountJson(new Set());
            const result = await localAccounts.larkLogout();
            events.emit("local-accounts.updated", {});
            return sendJson(response, 200, result);
          }
          if (action === "qrcode" && request.method === "POST") {
            const input = await readAccountJson(new Set(["verificationUrl"]));
            const result = await localAccounts.larkQrCode(input);
            return sendJson(response, result.ok ? 200 : 503, result);
          }
          throw new ApiError(404, "ACCOUNT_ROUTE_NOT_FOUND", "账号接入操作不存在");
        }
        if (section === "volc") {
          if (!action && request.method === "GET") return sendJson(response, 200, await localAccounts.volcState());
          if (action === "test" && request.method === "POST") {
            return sendJson(response, 200,
              await localAccounts.testVolc(await readAccountJson(new Set(["mode", "appId", "accessToken", "apiKey", "resourceId"]))));
          }
          if (!action && request.method === "PUT") {
            const result = await localAccounts.saveVolc(await readAccountJson(new Set(["mode", "appId", "accessToken", "apiKey", "resourceId"])));
            return sendJson(response, result.ok ? 200 : 400, result);
          }
          throw new ApiError(404, "ACCOUNT_ROUTE_NOT_FOUND", "账号接入操作不存在");
        }
        throw new ApiError(404, "ACCOUNT_ROUTE_NOT_FOUND", "账号接入操作不存在");
      }
      if (pathname === "/api/local/feishu/bridge/delivery-issues") {
        assertLocalSettingsRequest();
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const payload = await callBridgeOperation("/api/local/bridge/delivery-issues", "GET");
        return sendJson(response, 200, viewBridgeDeliveryIssues(payload));
      }
      if (pathname === "/api/local/feishu/bridge/dead-letters/acknowledge") {
        assertLocalSettingsRequest();
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const input = await readLocalSettingsJson();
        assertAllowedKeys(input, new Set(["eventIds"]));
        if (!Array.isArray(input.eventIds) || input.eventIds.length === 0 || input.eventIds.length > 200
          || input.eventIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_:-]{0,511}$/u.test(id))) {
          throw new ApiError(400, "INVALID_DEAD_LETTER_ACKNOWLEDGEMENT", "Dead-letter event ids are invalid");
        }
        const payload = await callBridgeOperation("/api/local/bridge/dead-letters/acknowledge", "POST", { eventIds: input.eventIds });
        void linkHealth.refresh?.();
        return sendJson(response, 200, {
          acknowledged: Array.isArray(payload?.acknowledged) ? payload.acknowledged.filter(id => typeof id === "string") : [],
          skipped: Array.isArray(payload?.skipped) ? payload.skipped.filter(id => typeof id === "string") : [],
        });
      }
      if (pathname === "/api/local/feishu/bridge/listener/start") {
        assertLocalSettingsRequest();
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const input = await readLocalSettingsJson();
        assertAllowedKeys(input, new Set());
        const payload = await callBridgeOperation("/api/local/bridge/listener/start", "POST", {});
        void linkHealth.refresh?.();
        const state = payload?.feishuListener?.state;
        return sendJson(response, 200, {
          listener: { state: typeof state === "string" && /^[a-z_]{1,40}$/u.test(state) ? state : null },
        });
      }
      if (pathname === "/api/local/settings/automatic-execution") {
        assertLocalSettingsRequest();
        if (request.method === "GET") {
          return sendJson(response, 200, { setting: database.getAutomaticExecutionSetting(automaticExecutionDefault) });
        }
        if (request.method === "PUT") {
          const input = await readLocalSettingsJson();
          assertAllowedKeys(input, new Set(["enabled", "expectedVersion"]));
          const setting = database.saveAutomaticExecutionSetting(input.expectedVersion, input.enabled, automaticExecutionDefault);
          if (!setting.enabled) {
            executionCoordinator.cancelPendingAutomatic();
            await vmRuntime?.cancelPendingAutomatic?.();
          }
          events.emit("automatic-execution.updated", { setting });
          return sendJson(response, 200, { setting });
        }
        return methodNotAllowed(response, ["GET", "PUT"]);
      }
      if (pathname === "/api/local/settings/source-root-check") {
        // Screen + camera mode: can this computer open a source path the subject typed in?
        // Read-only (one realpath + one directory listing), loopback web requests only.
        assertLocalSettingsRequest();
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const input = await readLocalSettingsJson();
        assertAllowedKeys(input, new Set(["path"]));
        if (typeof input.path !== "string" || input.path.length > 1024) {
          throw new ApiError(400, "INVALID_PATH", "path must be a string of at most 1024 characters");
        }
        const result = await checkSourceRoot(input.path);
        return sendJson(response, 200, { result: {
          ok: result.ok, code: result.code ?? null, message: result.message,
          realPath: result.realPath ?? null, folders: result.entries ?? null,
        } });
      }
      if (pathname === "/api/local/settings/delivery-root-check") {
        // Course delivery: can this computer open the delivery root the subject typed in, and
        // write into it (the stage ZIPs land under it)? One realpath, one listing and one tiny
        // probe file; loopback web requests only.
        assertLocalSettingsRequest();
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const input = await readLocalSettingsJson();
        assertAllowedKeys(input, new Set(["path"]));
        if (typeof input.path !== "string" || input.path.length > 1024) {
          throw new ApiError(400, "INVALID_PATH", "path must be a string of at most 1024 characters");
        }
        const result = await checkDeliveryRoot(input.path);
        return sendJson(response, 200, { result: {
          ok: result.ok, code: result.code ?? null, message: result.message,
          realPath: result.realPath ?? null, folders: result.folders ?? null,
        } });
      }
      if (pathname === "/api/local/autocut/packages"
        || pathname.startsWith("/api/local/autocut/packages/")) {
        const result = await feishuPackageApi.handle({
          method: request.method,
          pathname,
          body: request.method === "GET" ? null : (
            request.method === "DELETE" && !request.headers["content-length"]
              ? null
              : await readJson(request)
          ),
        });
        if (result) {
          const isPersistedPackageMutation = (
            request.method === "POST" && pathname === "/api/local/autocut/packages"
          ) || request.method === "PATCH"
            || request.method === "DELETE"
            || (
              request.method === "POST"
              && /^\/api\/local\/autocut\/packages\/[^/]+\/(enable|disable)$/u.test(pathname)
            );
          if (isPersistedPackageMutation) {
            events.emit("autocut.package.updated", {});
            void executionCoordinator.wake().catch((error) => {
              console.error(`Failed to wake Auto-Cut execution queue: ${error?.code ?? "QUEUE_WAKE_FAILED"}`);
            });
          }
          return sendJson(response, result.status, result.body);
        }
      }
      if (pathname === "/api/local/board-stage-labels") {
        assertNoQuery(url.searchParams, "board stage labels");
        if (request.method === "GET") {
          return sendJson(response, 200, database.getBoardStageLabels());
        }
        if (request.method === "PATCH") {
          const body = await readJson(request);
          assertPlainObject(body);
          assertAllowedKeys(body, new Set(["expectedVersion", "version", "labels"]));
          const expectedVersion = body.expectedVersion ?? body.version;
          const saved = database.saveBoardStageLabels(expectedVersion, body.labels);
          events.emit("board-stage-labels.updated", {});
          return sendJson(response, 200, saved);
        }
        return methodNotAllowed(response, ["GET", "PATCH"]);
      }
      const isMachineCapabilityRoute = pathname === "/api/meta"
        || pathname === "/api/device-workspaces"
        || isDevelopmentContextsRoute;
      const capabilityCloudConfig = isMachineCapabilityRoute
        ? await cloudConfig.read()
        : null;
      if (capabilityCloudConfig?.remoteUrl) assertLoopbackRequest(request);

      if (pathname === "/health") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        if (resolved.instanceToken) {
          const challenge = request.headers["x-codex-taskboard-challenge"];
          if (typeof challenge !== "string" || !/^[a-f0-9]{32,128}$/i.test(challenge)) {
            throw new ApiError(401, "INVALID_INSTANCE_CHALLENGE", "Launcher challenge is required");
          }
          return sendJson(response, 200, {
            status: "ok",
            product: "codex-taskboard",
            version: resolved.version,
            proof: createHmac("sha256", resolved.instanceSecret)
              .update(challenge)
              .digest("hex"),
          });
        }
        return sendJson(response, 200, { status: "ok" });
      }

      if (pathname === "/api/client-storage") {
        if (request.method === "GET") {
          await clientStorageWrite;
          const entries = await readClientStorage();
          const config = await cloudConfig.read();
          if (config.remoteUrl) {
            assertLoopbackRequest(request);
            const shared = await readCloudJson("/api/client-storage");
            for (const key of Object.keys(entries)) {
              if (key.startsWith(PROJECT_BOARD_DISPLAY_SETTINGS_KEY_PREFIX)) delete entries[key];
            }
            for (const [key, value] of Object.entries(shared.entries)) {
              if (key.startsWith(PROJECT_BOARD_DISPLAY_SETTINGS_KEY_PREFIX)) entries[key] = value;
            }
          }
          return sendJson(response, 200, { entries });
        }
        if (request.method === "PATCH") {
          const update = parseClientStorageUpdate(await readJson(request));
          const config = await cloudConfig.read();
          if (
            config.remoteUrl
            && update.key.startsWith(PROJECT_BOARD_DISPLAY_SETTINGS_KEY_PREFIX)
          ) {
            assertLoopbackRequest(request);
            return sendFetchResponse(
              response,
              await cloudProxy.forward(new Request("http://127.0.0.1/api/client-storage", {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(update),
              })),
            );
          }
          await updateClientStorage(update);
          if (update.key.startsWith(PROJECT_BOARD_DISPLAY_SETTINGS_KEY_PREFIX)) {
            events.emit("client-storage.updated", { key: update.key });
          }
          return sendEmpty(response, 204);
        }
        return methodNotAllowed(response, ["GET", "PATCH"]);
      }

      if (pathname === "/api/local/codex-thread-progress") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        if ([...url.searchParams.keys()].some((key) => key !== "threadId")) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Only 'threadId' is supported");
        }
        const threadIds = [...new Set(url.searchParams.getAll("threadId").map((value) => (
          value.trim().replace(/^(?:local|cloud):/i, "")
        )))];
        if (threadIds.length > 64 || threadIds.some((threadId) => (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(threadId)
        ))) {
          throw new ApiError(400, "INVALID_FIELD", "'threadId' must contain valid Codex thread IDs");
        }
        const entries = await Promise.all(threadIds.map(async (threadId) => (
          [threadId, await readCodexSessionState(threadId)]
        )));
        return sendJson(response, 200, { progress: Object.fromEntries(entries) });
      }

      if (pathname === "/api/local/host-runtime") {
        if (request.method === "GET") {
          const runtime = hostRuntime && Date.now() - hostRuntime.updatedAt <= HOST_RUNTIME_TTL_MS
            ? hostRuntime
            : null;
          return sendJson(response, 200, { runtime });
        }
        if (request.method === "PUT") {
          const body = await readJson(request);
          assertPlainObject(body);
          assertAllowedKeys(body, new Set([
            "threadId",
            "threadRunning",
            "threadTodoProgress",
            "codexProjectId",
            "codexProjectKind",
            "codexHostId",
            "workspacePath",
          ]));
          const threadId = stringField(body.threadId, "threadId", { required: true, maxLength: 256 });
          if (typeof body.threadRunning !== "boolean") {
            throw new ApiError(400, "INVALID_FIELD", "'threadRunning' must be a boolean");
          }
          let threadTodoProgress = null;
          if (body.threadTodoProgress != null) {
            assertPlainObject(body.threadTodoProgress);
            assertAllowedKeys(body.threadTodoProgress, new Set(["completed", "total"]));
            const { completed, total } = body.threadTodoProgress;
            if (!Number.isInteger(completed) || !Number.isInteger(total) || completed < 0 || total < 1) {
              throw new ApiError(400, "INVALID_FIELD", "'threadTodoProgress' is invalid");
            }
            threadTodoProgress = { completed: Math.min(completed, total), total };
          }
          hostRuntime = {
            threadId,
            threadRunning: body.threadRunning,
            threadTodoProgress,
            codexProjectId: stringField(body.codexProjectId ?? null, "codexProjectId", {
              nullable: true,
              maxLength: 256,
            }),
            codexProjectKind: body.codexProjectKind === "local" || body.codexProjectKind === "remote"
              ? body.codexProjectKind
              : null,
            codexHostId: stringField(body.codexHostId ?? null, "codexHostId", {
              nullable: true,
              maxLength: 256,
            }),
            workspacePath: stringField(body.workspacePath ?? null, "workspacePath", {
              nullable: true,
              maxLength: 4096,
            }),
            updatedAt: Date.now(),
          };
          return sendJson(response, 200, { runtime: hostRuntime });
        }
        return methodNotAllowed(response, ["GET", "PUT"]);
      }

      if (pathname === "/api/local/cloud-session") {
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Cloud session routes do not accept query parameters");
        }
        if (request.method === "GET") {
          const config = await cloudConfig.read();
          return sendJson(response, 200, config.remoteUrl
            ? {
              mode: "cloud",
              remoteUrl: config.remoteUrl,
              actorName: config.actorName,
              authenticated: true,
            }
            : { mode: "local", authenticated: false });
        }
        if (request.method === "PUT") {
          const body = await readJson(request);
          assertPlainObject(body);
          assertAllowedKeys(body, new Set(["remoteUrl", "actorName", "sharedKey"]));
          try {
            const config = await cloudConfig.configure({
              remoteUrl: body.remoteUrl,
              actorName: body.actorName,
              sharedKey: body.sharedKey,
            });
            return sendJson(response, 200, {
              mode: "cloud",
              remoteUrl: config.remoteUrl,
              actorName: config.actorName,
              authenticated: true,
            });
          } catch (error) {
            throw new ApiError(400, error.code ?? "INVALID_CLOUD_CONFIG", error.message);
          }
        }
        if (request.method === "DELETE") {
          await cloudConfig.clearCloud();
          return sendJson(response, 200, { mode: "local", authenticated: false });
        }
        return methodNotAllowed(response, ["GET", "PUT", "DELETE"]);
      }

      if (pathname === "/api/local/jira-connection") {
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Jira 连接接口不接受查询参数");
        }
        if (request.method === "GET") {
          return sendJson(response, 200, { connection: await jira.status() });
        }
        if (request.method === "PUT") {
          const activeCloudConfig = await cloudConfig.read();
          if (activeCloudConfig.remoteUrl) {
            throw new ApiError(
              409,
              "JIRA_LOCAL_MODE_REQUIRED",
              "Jira 连接当前仅支持本地数据模式，请先退出云端协作模式",
            );
          }
          const body = await readJson(request);
          assertPlainObject(body);
          assertAllowedKeys(body, new Set(["baseUrl", "username", "password", "projects"]));
          const baseUrl = stringField(body.baseUrl, "baseUrl", { required: true, maxLength: 2048 });
          const username = stringField(body.username ?? "", "username", { maxLength: 254 });
          const password = body.password ?? "";
          if (typeof password !== "string") {
            throw new ApiError(400, "INVALID_FIELD", "'password' must be a string");
          }
          if (password.length > 4096) {
            throw new ApiError(400, "INVALID_FIELD", "'password' cannot exceed 4096 characters");
          }
          try {
            const connection = await jira.configure({
              baseUrl,
              username,
              password,
              projects: body.projects,
            });
            events.emit("project.labels.updated", { project: database.getProject(JIRA_PROJECT_ID) });
            return sendJson(response, 200, { connection });
          } catch (error) {
            if (error instanceof ApiError) throw error;
            throw new ApiError(400, error.code ?? "INVALID_JIRA_CONFIG", error.message);
          }
        }
        return methodNotAllowed(response, ["GET", "PUT"]);
      }

      if (pathname === "/api/local/jira-connection/sync") {
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Jira 同步接口不接受查询参数");
        }
        await assertEmptyRequestBody(request, "POST /api/local/jira-connection/sync");
        const connection = await jira.sync({ force: true });
        events.emit("project.labels.updated", { project: database.getProject(JIRA_PROJECT_ID) });
        return sendJson(response, 200, { connection });
      }

      const projectMappingRoute = pathname.match(/^\/api\/local\/project-mappings\/([^/]+)$/);
      if (projectMappingRoute) {
        if (request.method !== "PUT") return methodNotAllowed(response, ["PUT"]);
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Project mapping routes do not accept query parameters");
        }
        let projectId;
        try {
          projectId = decodeURIComponent(projectMappingRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Project id contains invalid encoding");
        }
        validateProjectId(projectId);
        const body = await readJson(request);
        assertPlainObject(body);
        assertAllowedKeys(body, new Set(["workspacePath"]));
        const workspacePath = pathField(body.workspacePath, "workspacePath");
        if (!workspacePath || !path.isAbsolute(workspacePath)) {
          throw new ApiError(400, "INVALID_FIELD", "'workspacePath' must be absolute");
        }
        await cloudConfig.setProjectWorkspace(projectId, workspacePath);
        return sendJson(response, 200, { projectId, workspacePath });
      }

      if (pathname === "/api/meta") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "GET /api/meta does not accept query parameters");
        }
        return sendJson(response, 200, {
          ...(configuredTrustedRequest ? {} : { manageTaskboardSkillPath: resolved.skillPath }),
          capabilities: {
            localAiChat: !configuredTrustedRequest
              && isLoopbackAddress(request.socket.remoteAddress),
            automaticExecution: automaticExecutionEnabled(),
            vmPmoInitial: !configuredTrustedRequest && await vmPmoAvailable(),
          },
          ...(capabilityCloudConfig?.remoteUrl
            ? {
              mode: "cloud",
              realtime: {
                transport: "websocket",
                endpoint: "/api/events",
              },
              localCapabilities: { available: !configuredTrustedRequest },
            }
            : {}),
        });
      }

      if (pathname === "/api/local/ai/catalog") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        assertAllowedQuery(url.searchParams, new Set([
          "projectId",
          "codexProjectId",
          "codexProjectKind",
          "codexHostId",
          "workspacePath",
        ]), "GET /api/local/ai/catalog");
        const projectId = validateProjectId(url.searchParams.get("projectId") ?? undefined);
        return sendJson(
          response,
          200,
          await aiChat.getCatalog(projectId, undefined, aiExecutionTargetFromQuery(url.searchParams)),
        );
      }

      if (pathname === "/api/local/ai/composer/candidates") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const query = parseComposerCandidateQuery(url.searchParams);
        return sendJson(
          response,
          200,
          await aiChat.composerCatalog.candidatesForSurface(
            await aiChat.getComposerCandidates(query),
            query,
          ),
        );
      }

      if (pathname === "/api/local/ai/composer/rebind") {
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/local/ai/composer/rebind");
        const input = parseComposerRebindRequest(await readJson(request));
        const { workspacePath, composerCatalog } = await resolveComposerRebindWorkspace(aiChat, input);
        return sendJson(
          response,
          200,
          await composerCatalog.rebindPersistedReferences({
            workspacePath,
            nodes: input.document.nodes,
          }),
        );
      }

      const projectSummaryRoute = pathname.match(/^\/api\/local\/projects\/([^/]+)\/summary$/);
      if (projectSummaryRoute) {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        assertNoQuery(url.searchParams, "GET /api/local/projects/:id/summary");
        const projectId = validateProjectId(
          decodeRouteSegment(projectSummaryRoute[1], "Project id"),
        );
        return sendJson(response, 200, projectSummary.get(projectId));
      }

      if (pathname === "/api/local/ai/threads") {
        assertNoQuery(url.searchParams, "/api/local/ai/threads");
        if (request.method === "GET") {
          return sendJson(response, 200, { threads: await aiChat.listThreads() });
        }
        if (request.method === "POST") {
          const thread = await aiChat.createThread(parseAiThreadCreate(await readJson(request)));
          return sendJson(response, 201, { thread });
        }
        return methodNotAllowed(response, ["GET", "POST"]);
      }

      const aiThreadEventsRoute = pathname.match(/^\/api\/local\/ai\/threads\/([^/]+)\/events$/);
      if (aiThreadEventsRoute) {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        assertNoQuery(url.searchParams, "GET /api/local/ai/threads/:id/events");
        const threadId = decodeRouteSegment(aiThreadEventsRoute[1], "Thread id");
        await aiChat.getThreadSnapshot(threadId);
        response.writeHead(200, {
          connection: "keep-alive",
          "cache-control": "no-cache, no-transform",
          "content-type": "text/event-stream; charset=utf-8",
          "x-accel-buffering": "no",
        });
        aiEventResponses.add(response);
        const unsubscribe = aiChat.subscribe(threadId, (event) => {
          const type = event?.type === "ai.run" ? "ai.run" : "ai.event";
          response.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
        });
        response.write(": connected\n\n");
        response.write('event: ai.event\ndata: {"type":"ai.event"}\n\n');
        const keepAlive = setInterval(() => response.write(": keep-alive\n\n"), 20_000);
        keepAlive.unref();
        request.once("close", () => {
          clearInterval(keepAlive);
          unsubscribe();
          aiEventResponses.delete(response);
        });
        return;
      }

      const aiThreadTurnRoute = pathname.match(/^\/api\/local\/ai\/threads\/([^/]+)\/turns$/);
      if (aiThreadTurnRoute) {
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/local/ai/threads/:id/turns");
        const threadId = decodeRouteSegment(aiThreadTurnRoute[1], "Thread id");
        const run = await aiChat.startTurn(
          threadId,
          parseAiTurn(await readJson(
            request,
            AI_CHAT_TURN_BODY_LIMIT,
            "AI chat turn body cannot exceed 25 MiB",
          )),
        );
        return sendJson(response, 202, { run });
      }

      const aiThreadCompactRoute = pathname.match(/^\/api\/local\/ai\/threads\/([^/]+)\/compact$/);
      if (aiThreadCompactRoute) {
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/local/ai/threads/:id/compact");
        const threadId = decodeRouteSegment(aiThreadCompactRoute[1], "Thread id");
        await assertEmptyRequestBody(request, "POST /api/local/ai/threads/:id/compact");
        const thread = await aiChat.compactThread(threadId);
        return sendJson(response, 200, { thread });
      }

      const aiThreadRoute = pathname.match(/^\/api\/local\/ai\/threads\/([^/]+)$/);
      if (aiThreadRoute) {
        assertNoQuery(url.searchParams, "/api/local/ai/threads/:id");
        const threadId = decodeRouteSegment(aiThreadRoute[1], "Thread id");
        if (request.method === "GET") {
          return sendJson(response, 200, await aiChat.getThreadSnapshot(threadId));
        }
        if (request.method === "PATCH") {
          const thread = await aiChat.updateThread(threadId, parseAiThreadPatch(await readJson(request)));
          return sendJson(response, 200, { thread });
        }
        if (request.method === "DELETE") {
          await assertEmptyRequestBody(request, "DELETE /api/local/ai/threads/:id");
          await aiChat.deleteThread(threadId);
          return sendEmpty(response, 204);
        }
        return methodNotAllowed(response, ["GET", "PATCH", "DELETE"]);
      }

      const aiInterruptRoute = pathname.match(/^\/api\/local\/ai\/runs\/([^/]+)\/interrupt$/);
      if (aiInterruptRoute) {
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/local/ai/runs/:id/interrupt");
        const runId = decodeRouteSegment(aiInterruptRoute[1], "Run id");
        await assertEmptyRequestBody(request, "POST /api/local/ai/runs/:id/interrupt");
        for (const [taskId, active] of localAutoCutRunAborts) {
          if (active.runId !== runId) continue;
          await interruptLocalAutoCutRun(taskId);
          const run = database.getAiChatRun(runId);
          if (!run) throw new ApiError(404, "AI_CHAT_RUN_NOT_FOUND", `AI chat run '${runId}' does not exist`);
          return sendJson(response, 200, { run });
        }
        const run = await aiChat.interrupt(runId);
        return sendJson(response, 200, { run });
      }

      if (pathname === "/api/device-workspaces") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "GET /api/device-workspaces does not accept query parameters");
        }
        return sendJson(response, 200, {
          workspaces: await readCodexProjectWorkspaces(resolved.codexStatePath),
        });
      }


      let currentCloudConfig = null;
      if (pathname.startsWith("/api/")) {
        currentCloudConfig = await cloudConfig.read();
        if (currentCloudConfig.remoteUrl) {
          assertLoopbackRequest(request);
          if (!isLocalCompanionRoute(pathname)) {
            return sendFetchResponse(
              response,
              await cloudProxy.forward(toFetchRequest(request)),
            );
          }
        }
      }

      if (pathname === "/api/projects") {
        if (request.method === "GET") {
          const unknown = [...new Set([...url.searchParams.keys()].filter((key) => key !== "includeArchived"))];
          if (unknown.length > 0 || url.searchParams.getAll("includeArchived").length > 1) {
            throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", `Unknown query parameter: ${unknown[0] ?? "includeArchived"}`);
          }
          const includeArchivedValue = url.searchParams.get("includeArchived");
          if (includeArchivedValue !== null && !["true", "false"].includes(includeArchivedValue)) {
            throw new ApiError(400, "INVALID_QUERY_PARAMETER", "'includeArchived' must be true or false");
          }
          const projects = database.listProjects({ includeArchived: includeArchivedValue === "true" }).map((project) => ({
            ...project,
            workspacePath: project.id === DEFAULT_PROJECT_ID
              ? null
              : currentCloudConfig?.projectMappings[project.id] ?? project.workspacePath,
          }));
          return sendJson(response, 200, { projects });
        }
        if (request.method === "POST") {
          const project = database.createProject(parseProjectCreate(await readJson(request)));
          events.emit("project.created", { project });
          return sendJson(response, 201, { project });
        }
        return methodNotAllowed(response, ["GET", "POST"]);
      }

      const projectRoute = pathname.match(/^\/api\/projects\/([^/]+)$/);
      if (projectRoute) {
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Project routes do not accept query parameters");
        }
        let projectId;
        try {
          projectId = decodeURIComponent(projectRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Project id contains invalid encoding");
        }
        validateProjectId(projectId);
        if (request.method === "DELETE") {
          database.deleteProject(projectId);
          return sendEmpty(response, 204);
        }
        return methodNotAllowed(response, ["DELETE"]);
      }

      const projectArchiveRoute = pathname.match(/^\/api\/projects\/([^/]+)\/archive$/);
      if (projectArchiveRoute) {
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/projects/:id/archive");
        const projectId = decodeRouteSegment(projectArchiveRoute[1], "Project id");
        validateProjectId(projectId);
        const body = await readJson(request);
        assertPlainObject(body);
        assertAllowedKeys(body, new Set(["archived"]));
        if (typeof body.archived !== "boolean") throw new ApiError(400, "INVALID_FIELD", "'archived' must be a boolean");
        const project = database.setProjectArchived(projectId, body.archived);
        events.emit("project.updated", { project });
        return sendJson(response, 200, { project });
      }

      const workflowWorkspaceRoute = pathname.match(/^\/api\/projects\/([^/]+)\/workflow-workspace$/);
      if (workflowWorkspaceRoute) {
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Workflow workspace routes do not accept query parameters");
        }
        let projectId;
        try {
          projectId = decodeURIComponent(workflowWorkspaceRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Project id contains invalid encoding");
        }
        validateProjectId(projectId);
        if (request.method === "GET") {
          return sendJson(response, 200, { workflow: database.getWorkflowWorkspace(projectId) });
        }
        if (request.method === "PUT") {
          const input = parseWorkflowWorkspaceSave(await readJson(request));
          const workflow = database.saveWorkflowWorkspace(projectId, input.version, input.workspace);
          events.emit("workflow.updated", {
            projectId,
            workflowVersion: workflow.version,
          });
          return sendJson(response, 200, { workflow });
        }
        return methodNotAllowed(response, ["GET", "PUT"]);
      }

      const projectLabelsRoute = pathname.match(/^\/api\/projects\/([^/]+)\/labels$/);
      if (projectLabelsRoute) {
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Project label routes do not accept query parameters");
        }
        let projectId;
        try {
          projectId = decodeURIComponent(projectLabelsRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Project id contains invalid encoding");
        }
        validateProjectId(projectId);
        if (request.method !== "POST" && request.method !== "DELETE") {
          return methodNotAllowed(response, ["POST", "DELETE"]);
        }
        if (request.method === "DELETE" && projectId === JIRA_PROJECT_ID) {
          throw new ApiError(
            409,
            "JIRA_LABEL_CATALOG_DELETE_UNAVAILABLE",
            "Jira 标签目录由同步管理，不能在 Taskboard 中删除",
          );
        }
        const label = parseProjectLabel(await readJson(request));
        const project = request.method === "POST"
          ? database.addProjectLabel(projectId, label)
          : database.deleteProjectLabel(projectId, label);
        events.emit("project.labels.updated", { project });
        return sendJson(response, 200, { project });
      }

      const projectReadmeAttachmentsRoute = pathname.match(
        /^\/api\/projects\/([^/]+)\/readme\/attachments$/,
      );
      if (projectReadmeAttachmentsRoute) {
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Project README attachment routes do not accept query parameters");
        }
        let projectId;
        try {
          projectId = decodeURIComponent(projectReadmeAttachmentsRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Project id contains invalid encoding");
        }
        validateProjectId(projectId);
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const metadata = parseAttachmentHeaders(request);
        if (metadata.kind !== "inline") {
          throw new ApiError(400, "INVALID_ATTACHMENT_KIND", "Project README attachments must be inline");
        }
        const body = await readBody(request, ATTACHMENT_BODY_LIMIT, "Attachment cannot exceed 25 MiB");
        const id = randomUUID();
        await mkdir(resolved.attachmentsDirectory, { recursive: true });
        const storagePath = path.join(resolved.attachmentsDirectory, id);
        await writeFile(storagePath, body, { flag: "wx" });
        let attachment;
        try {
          attachment = database.createProjectReadmeAttachment(projectId, {
            id,
            ...metadata,
            size: body.length,
          });
        } catch (error) {
          await unlink(storagePath);
          throw error;
        }
        return sendJson(response, 201, { attachment });
      }

      const projectReadmeRoute = pathname.match(/^\/api\/projects\/([^/]+)\/readme$/);
      if (projectReadmeRoute) {
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Project README routes do not accept query parameters");
        }
        let projectId;
        try {
          projectId = decodeURIComponent(projectReadmeRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Project id contains invalid encoding");
        }
        validateProjectId(projectId);
        if (request.method === "GET") {
          return sendJson(response, 200, { readme: database.getProjectReadme(projectId) });
        }
        if (request.method === "PUT") {
          const input = parseProjectReadmeSave(await readJson(
            request,
            PROJECT_README_BODY_LIMIT,
            "Project README request cannot exceed 3 MiB",
          ));
          const readme = database.saveProjectReadme(projectId, input.content, input.version);
          events.emit("project.readme.updated", {
            projectId,
            readmeVersion: readme.version,
          });
          return sendJson(response, 200, { readme });
        }
        return methodNotAllowed(response, ["GET", "PUT"]);
      }

      const developmentContextsRoute = pathname.match(/^\/api\/projects\/([^/]+)\/development-contexts$/);
      if (developmentContextsRoute) {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const unknownQuery = [...url.searchParams.keys()].filter((key) => (
          !["codexProjectId", "codexThreadId", "workspacePath"].includes(key)
        ));
        if (unknownQuery.length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", `Unknown query parameter: ${unknownQuery[0]}`);
        }
        let projectId;
        try {
          projectId = decodeURIComponent(developmentContextsRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Project id contains invalid encoding");
        }
        validateProjectId(projectId);
        const project = currentCloudConfig.remoteUrl
          ? {
            id: projectId,
            workspacePath: projectId === DEFAULT_PROJECT_ID
              ? null
              : currentCloudConfig.projectMappings[projectId] ?? null,
          }
          : database.getProject(projectId);
        if (!project) throw new ApiError(404, "PROJECT_NOT_FOUND", `Project '${projectId}' does not exist`);
        const codexProjectId = stringField(url.searchParams.get("codexProjectId") ?? null, "codexProjectId", {
          nullable: true,
          maxLength: 128,
        });
        const codexThreadId = stringField(url.searchParams.get("codexThreadId") ?? null, "codexThreadId", {
          nullable: true,
          maxLength: 256,
        });
        const deviceWorkspacePath = stringField(
          url.searchParams.get("workspacePath") ?? null,
          "workspacePath",
          { nullable: true, maxLength: 4096 },
        );
        if (deviceWorkspacePath?.includes("\0")) {
          throw new ApiError(400, "INVALID_FIELD", "'workspacePath' cannot contain null bytes");
        }
        const workspacePath = deviceWorkspacePath ?? await resolveProjectWorkspace(
          project,
          codexProjectId,
          codexThreadId,
          resolved.codexStatePath,
          resolved.codexProcessesPath,
        );
        return sendJson(
          response,
          200,
          await scanDevelopmentContexts(workspacePath, codexProcessEnvironment),
        );
      }

      if (pathname === "/api/local/feishu/writeback/resolve" && request.method === "POST") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertNoQuery(url.searchParams, "POST /api/local/feishu/writeback/resolve");
        const body = await readJson(request);
        assertPlainObject(body);
        assertAllowedKeys(body, new Set(["operationId", "claimToken", "version"]));
        const claim = {
          operationId: stringField(body.operationId, "operationId", { required: true, maxLength: 512 }),
          claimToken: stringField(body.claimToken, "claimToken", { required: true, maxLength: 512 }),
          version: parseVersion(body.version),
        };
        if (typeof deliveryStore.resolveWritebackIntentForBridge !== "function") {
          throw new ApiError(503, "WRITEBACK_UNAVAILABLE", "The local writeback resolver is unavailable");
        }
        const intent = claim.operationId.startsWith("vm-")
          ? await getVmRuntime().resolveWriteback(claim)
          : await deliveryStore.resolveWritebackIntentForBridge(claim);
        const target = intent?.target;
        const operation = intent?.operation;
        if (!target || typeof target !== "object" || Array.isArray(target)
          || !operation || typeof operation !== "object" || Array.isArray(operation)) {
          throw new ApiError(502, "WRITEBACK_RESOLUTION_INVALID", "The local writeback resolver returned an invalid intent");
        }
        const safeOperation = operation.type === "single_select"
          ? { type: operation.type, fieldId: operation.fieldId, optionId: operation.optionId,
            ...(operation.guard ? { guard: operation.guard } : {}) }
          : operation.type === "text"
            ? { type: operation.type, fieldId: operation.fieldId, value: operation.value }
            : null;
        if (!safeOperation) {
          throw new ApiError(502, "WRITEBACK_RESOLUTION_INVALID", "The local writeback resolver returned an invalid operation");
        }
        return sendJson(response, 200, {
          target: {
            baseToken: target.baseToken,
            tableId: target.tableId,
            recordId: target.recordId,
          },
          operation: safeOperation,
        });
      }

      if (pathname === "/api/local/feishu/directory-operations" && request.method === "POST") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertNoQuery(url.searchParams, "POST /api/local/feishu/directory-operations");
        const result = await createCanonicalFinalDirectoryOperation(
          parseFeishuDirectoryOperationBody(await readJson(request)),
        );
        return sendJson(response, result.created ? 201 : 200, { operation: result.operation });
      }

      if (pathname === "/api/local/feishu/vm/tasks") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertNoQuery(url.searchParams, "POST /api/local/feishu/vm/tasks");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertTaskStartAllowed();
        const result = await getVmRuntime().register(await readJson(request), actorFromRequest(request));
        events.emit(result.created ? "task.created" : "task.updated", {task: result.task});
        return sendJson(response, result.created ? 201 : 200, {task: result.task});
      }

      if (pathname === "/api/local/feishu/vm/manual-source") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertNoQuery(url.searchParams, "POST /api/local/feishu/vm/manual-source");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const result = await getVmRuntime().submitManualSource(await readJson(request));
        return sendJson(response, result.state === "accepted" ? 202 : 200, {result});
      }

      if (pathname === "/api/local/feishu/vm/final-archive") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertNoQuery(url.searchParams, "POST /api/local/feishu/vm/final-archive");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const result = await getVmRuntime().enqueueFinalArchive(await readJson(request));
        return sendJson(response, result.created ? 201 : 200, {job: result.job});
      }

      if (pathname === "/api/local/feishu/vm/final-archive/retry-directory") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertNoQuery(url.searchParams, "POST /api/local/feishu/vm/final-archive/retry-directory");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const result=await getVmRuntime().retryFinalArchiveDirectory(await readJson(request));
        return sendJson(response,202,{job:result.job});
      }

      if (pathname === "/api/local/feishu/tasks" && request.method === "POST") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        const actor = actorFromRequest(request);
        const rawBody = await readJson(request);
        if (
          rawBody
          && typeof rawBody === "object"
          && !Array.isArray(rawBody)
          && Object.hasOwn(rawBody, "event")
          && Object.hasOwn(rawBody, "binding")
          && Object.hasOwn(rawBody, "controlledContext")
        ) {
          const registration = parseFeishuStageRegistrationBody(rawBody);
          const result = await createCanonicalFeishuStageTask(registration, actor);
          const task = result.task;
          events.emit(result.created ? "task.created" : "task.updated", { task });
          if (automaticExecutionEnabled() && ["todo", "queued"].includes(task.status)) {
            const metadata = currentExecutionMetadata(task, "automatic");
            if (metadata) {
              assertTaskStartAllowed();
              await startTrackedTask(task.id, () => executionCoordinator.schedule(
                task, metadata, "automatic", { actor: CODEX_AGENT_ACTOR },
              ));
            }
          }
          return sendJson(response, result.created ? 201 : 200, { task });
        }
        const { assigneeTarget, ...input } = parseTaskCreate(rawBody);
        const metadata = parseFeishuTaskMetadata(input.description);
        if (!metadata || !metadata.baseToken || !metadata.tableId || !metadata.recordId || !metadata.eventId) {
          throw new ApiError(400, "INVALID_FEISHU_ORIGIN", "Feishu task description does not contain valid workflow metadata");
        }
        if (metadata.rerunOfTaskId) {
          throw new ApiError(400, "INVALID_FEISHU_ORIGIN", "Configuration reruns can only be derived by Taskboard");
        }
        validateFeishuTaskRegistration(input, metadata);
        database.assertFeishuEventNotDeleted(metadata);
        let packageSnapshot;
        if (metadata.packageAlias) {
          const packageRecord = typeof feishuPackages.get === "function"
            ? await feishuPackages.get(metadata.packageAlias)
            : null;
          if (typeof feishuPackages.get === "function" && !packageRecord) {
            throw new ApiError(
              409,
              "UNKNOWN_PACKAGE_ALIAS",
              `Package '${metadata.packageAlias}' is not configured on this Taskboard`,
            );
          }
          if (packageRecord) {
            await assertExecutablePackageWorkflow(packageRecord);
            packageSnapshot = packageSnapshotFromRecord(packageRecord, metadata.packageAlias);
          }
        }
        const create = packageSnapshot || !metadata.packageAlias
          ? database.createFeishuTask
          : database.createTask;
        const task = create.call(database, {
          ...input,
          actor,
          assignee: resolveAssignee(assigneeTarget, actor),
          feishuOrigin: metadata,
        }, packageSnapshot);
        events.emit("task.created", { task });
        return sendJson(response, 201, { task });
      }

      const feishuTaskArchiveRoute = pathname.match(/^\/api\/local\/feishu\/tasks\/([^/]+)\/archive$/);
      if (feishuTaskArchiveRoute) {
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertNoQuery(url.searchParams, "POST /api/local/feishu/tasks/:id/archive");
        const id = decodeRouteSegment(feishuTaskArchiveRoute[1], "Task id");
        const body = await readJson(request);
        assertPlainObject(body);
        assertAllowedKeys(body, new Set(["version"]));
        const version = parseVersion(body.version);
        const task = database.getTask(id);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
        requireTrustedFeishuTask(task);
        const archived = database.archiveFeishuTask(id, version, actorFromRequest(request));
        executionCoordinator.cancel(id);
        await interruptLocalAutoCutRun(id);
        events.emit("task.archived", { task: archived });
        return sendJson(response, 200, { task: archived });
      }

      if (pathname === "/api/local/feishu/tasks" && request.method === "GET") {
        assertFeishuBridgeRequest(request, resolved.feishuBridgeSecret);
        assertAllowedQuery(url.searchParams, new Set([
          "eventId", "projectId", "archived", "status", "baseToken", "tableId", "recordId",
          "triggerFieldId", "triggerField", "triggerValue",
        ]), "GET /api/local/feishu/tasks");
        const archivedQuery = url.searchParams.get("archived");
        if (archivedQuery !== null && archivedQuery !== "all" && archivedQuery !== "false") {
          throw new ApiError(400, "INVALID_QUERY_PARAMETER", "'archived' must be all or false");
        }
        const eventId = url.searchParams.get("eventId");
        const projectId = url.searchParams.get("projectId");
        if (eventId) {
          const task = database.findFeishuTaskByEventId(eventId, projectId || null);
          return sendJson(response, 200, {
            task: task
              && (archivedQuery !== "false" || task.archivedAt === null)
              && trustedFeishuTaskOrigin(task)
              ? task
              : null,
          });
        }
        const scope = {
          projectId: projectId || null,
          status: url.searchParams.get("status") || null,
          archived: url.searchParams.get("archived") === "false" ? false : undefined,
          baseToken: url.searchParams.get("baseToken") ?? undefined,
          tableId: url.searchParams.get("tableId") ?? undefined,
          recordId: url.searchParams.get("recordId") ?? undefined,
          triggerFieldId: url.searchParams.get("triggerFieldId") ?? undefined,
          triggerField: url.searchParams.get("triggerField") ?? undefined,
          triggerValue: url.searchParams.get("triggerValue") ?? undefined,
        };
        const tasks = database.listFeishuTasks(scope).filter((task) => trustedFeishuTaskOrigin(task));
        return sendJson(response, 200, { tasks });
      }

      if (pathname === "/api/tasks") {
        if (request.method === "GET") {
          const filters = parseTaskFilters(url.searchParams);
          if (!filters.projectId || filters.projectId === JIRA_PROJECT_ID) await jira.sync();
          return sendJson(response, 200, { tasks: database.listTasks(filters) });
        }
        if (request.method === "POST") {
          const actor = actorFromRequest(request);
          const { assigneeTarget, ...parsedInput } = parseTaskCreate(await readJson(request));
          const input = resolveInputThreadBinding(parsedInput);
          if (input.projectId === JIRA_PROJECT_ID) {
            throw new ApiError(
              409,
              "JIRA_CREATE_UNAVAILABLE",
              "请在 Jira 中新建议题，Taskboard 当前只同步已分配给你的任务",
            );
          }
          const task = database.createTask({
            ...input,
            actor,
            assignee: resolveAssignee(assigneeTarget, actor),
          });
          events.emit("task.created", { task });
          if (automaticExecutionEnabled() && !closing) {
            const metadata = parseFeishuTaskMetadata(task.description);
            if (metadata && trustedFeishuTaskOrigin(task) && executionModeForMetadata(metadata) === "automatic") {
              void startTrackedTask(task.id, () => executionCoordinator.schedule(
                task, metadata, "automatic", { actor: CODEX_AGENT_ACTOR },
              ))
                .catch((error) => {
                  if (["SERVER_SHUTTING_DOWN", "REQUEST_CANCELLED"].includes(error?.code)) return;
                  console.error(`Automatic execution failed for task '${task.id}': ${error.code ?? "EXECUTION_FAILED"}`);
                });
            }
          }
          return sendJson(response, 201, { task });
        }
        return methodNotAllowed(response, ["GET", "POST"]);
      }

      if (pathname === "/api/events") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "GET /api/events does not accept query parameters");
        }
        events.connect(request, response);
        return;
      }

      const taskRelationRoute = pathname.match(
        /^\/api\/tasks\/([^/]+)\/relations\/([^/]+)\/([^/]+)$/,
      );
      if (taskRelationRoute) {
        let taskId;
        let type;
        let relatedTaskId;
        try {
          taskId = decodeURIComponent(taskRelationRoute[1]);
          type = decodeURIComponent(taskRelationRoute[2]);
          relatedTaskId = decodeURIComponent(taskRelationRoute[3]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Issue relation path contains invalid encoding");
        }
        if (
          taskId.length === 0
          || taskId.length > 128
          || relatedTaskId.length === 0
          || relatedTaskId.length > 128
        ) {
          throw new ApiError(400, "INVALID_PATH", "Issue relation task id is invalid");
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Issue relation routes do not accept query parameters");
        }
        const relationType = parseIssueRelationType(type);
        if (request.method === "POST") {
          const { version, threadId, threadBinding, origin } = resolveInputThreadBinding(
            parseRelationMutation(await readJson(request)),
          );
          const result = database.addTaskRelation(
            taskId,
            version,
            relationType,
            relatedTaskId,
            threadId,
            threadBinding,
            actorFromRequest(request),
            origin,
          );
          events.emit("task.relation.updated", result);
          return sendJson(response, 200, result);
        }
        if (request.method === "DELETE") {
          const { version, threadId, threadBinding, origin } = resolveInputThreadBinding(
            parseRelationMutation(await readJson(request)),
          );
          const result = database.removeTaskRelation(
            taskId,
            version,
            relationType,
            relatedTaskId,
            threadId,
            threadBinding,
            actorFromRequest(request),
            origin,
          );
          events.emit("task.relation.updated", result);
          return sendJson(response, 200, result);
        }
        return methodNotAllowed(response, ["POST", "DELETE"]);
      }

      const taskActivitiesRoute = pathname.match(/^\/api\/tasks\/([^/]+)\/activities$/);
      if (taskActivitiesRoute) {
        let taskId;
        try {
          taskId = decodeURIComponent(taskActivitiesRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Task id contains invalid encoding");
        }
        if (taskId.length === 0 || taskId.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Task id is invalid");
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Activity routes do not accept query parameters");
        }
        if (request.method === "GET") {
          return sendJson(response, 200, { activities: database.listTaskActivities(taskId) });
        }
        return methodNotAllowed(response, ["GET"]);
      }

      const taskCommentsRoute = pathname.match(/^\/api\/tasks\/([^/]+)\/comments$/);
      if (taskCommentsRoute) {
        let taskId;
        try {
          taskId = decodeURIComponent(taskCommentsRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Task id contains invalid encoding");
        }
        if (taskId.length === 0 || taskId.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Task id is invalid");
        }
        if (request.method === "GET") {
          const after = parseAfterCursor(url.searchParams, "Comment routes");
          const comments = after
            ? database.listCommentsAfter(taskId, after)
            : database.listComments(taskId);
          return sendJson(response, 200, {
            comments,
            nextCursor: nextCursor(comments, after),
          });
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Comment routes do not accept query parameters");
        }
        if (request.method === "POST") {
          const comment = database.createComment(taskId, {
            ...resolveInputThreadBinding(parseCommentCreate(await readJson(request))),
            actor: actorFromRequest(request),
          });
          const task = database.getTask(taskId);
          events.emit("comment.created", { comment, task });
          return sendJson(response, 201, { comment });
        }
        return methodNotAllowed(response, ["GET", "POST"]);
      }

      const commentRoute = pathname.match(/^\/api\/comments\/([^/]+)$/);
      if (commentRoute) {
        let id;
        try {
          id = decodeURIComponent(commentRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Comment id contains invalid encoding");
        }
        if (id.length === 0 || id.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Comment id is invalid");
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Comment routes do not accept query parameters");
        }
        if (request.method === "PATCH") {
          const patch = resolveInputThreadBinding(parseCommentPatch(await readJson(request)));
          const comment = database.updateComment(
            id,
            patch.version,
            patch.body,
            patch.threadId,
            patch.threadBinding,
          );
          const task = database.getTask(comment.taskId);
          events.emit("comment.updated", { comment, task });
          return sendJson(response, 200, { comment });
        }
        if (request.method === "DELETE") {
          const { version } = parseArchive(await readJson(request));
          const comment = database.deleteComment(id, version);
          for (const attachment of comment.attachments) {
            try {
              await unlink(path.join(resolved.attachmentsDirectory, attachment.id));
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          }
          const task = database.getTask(comment.taskId);
          events.emit("comment.deleted", { comment, task });
          return sendEmpty(response, 204);
        }
        return methodNotAllowed(response, ["PATCH", "DELETE"]);
      }

      const commentAttachmentsRoute = pathname.match(/^\/api\/comments\/([^/]+)\/attachments$/);
      if (commentAttachmentsRoute) {
        let commentId;
        try {
          commentId = decodeURIComponent(commentAttachmentsRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Comment id contains invalid encoding");
        }
        if (commentId.length === 0 || commentId.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Comment id is invalid");
        }
        if (request.method === "GET") {
          const after = parseAfterCursor(url.searchParams, "Attachment routes");
          const attachments = database.listCommentAttachments(commentId, after);
          return sendJson(response, 200, {
            attachments,
            nextCursor: nextCursor(attachments, after),
          });
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Attachment routes do not accept query parameters");
        }
        if (request.method === "POST") {
          const comment = database.getComment(commentId);
          if (!comment) throw new ApiError(404, "COMMENT_NOT_FOUND", `Comment '${commentId}' does not exist`);
          const metadata = parseAttachmentHeaders(request);
          const body = await readBody(request, ATTACHMENT_BODY_LIMIT, "Attachment cannot exceed 25 MiB");
          const id = randomUUID();
          await mkdir(resolved.attachmentsDirectory, { recursive: true });
          const storagePath = path.join(resolved.attachmentsDirectory, id);
          await writeFile(storagePath, body, { flag: "wx" });
          let attachment;
          try {
            attachment = database.createCommentAttachment(commentId, { id, ...metadata, size: body.length });
          } catch (error) {
            await unlink(storagePath);
            throw error;
          }
          const task = database.getTask(comment.taskId);
          events.emit("attachment.created", { attachment, comment: database.getComment(commentId), task });
          return sendJson(response, 201, { attachment });
        }
        return methodNotAllowed(response, ["GET", "POST"]);
      }

      const taskAttachmentsRoute = pathname.match(/^\/api\/tasks\/([^/]+)\/attachments$/);
      if (taskAttachmentsRoute) {
        let taskId;
        try {
          taskId = decodeURIComponent(taskAttachmentsRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Task id contains invalid encoding");
        }
        if (taskId.length === 0 || taskId.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Task id is invalid");
        }
        if (request.method === "GET") {
          const after = parseAfterCursor(url.searchParams, "Attachment routes");
          const attachments = database.listAttachments(taskId, after);
          return sendJson(response, 200, {
            attachments,
            nextCursor: nextCursor(attachments, after),
          });
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Attachment routes do not accept query parameters");
        }
        if (request.method === "POST") {
          const task = database.getTask(taskId);
          if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
          const metadata = parseAttachmentHeaders(request);
          const body = await readBody(request, ATTACHMENT_BODY_LIMIT, "Attachment cannot exceed 25 MiB");
          const id = randomUUID();
          await mkdir(resolved.attachmentsDirectory, { recursive: true });
          const storagePath = path.join(resolved.attachmentsDirectory, id);
          await writeFile(storagePath, body, { flag: "wx" });
          let attachment;
          try {
            attachment = database.createAttachment(taskId, { id, ...metadata, size: body.length });
          } catch (error) {
            await unlink(storagePath);
            throw error;
          }
          events.emit("attachment.created", { attachment, task });
          return sendJson(response, 201, { attachment });
        }
        return methodNotAllowed(response, ["GET", "POST"]);
      }

      const vmPmoAiTranscriptRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-ai-transcript$/);
      if (vmPmoAiTranscriptRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "/api/local/tasks/:id/vm-pmo-ai-transcript");
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const taskId = decodeRouteSegment(vmPmoAiTranscriptRoute[1], "Task id");
        if (!database.getTask(taskId)) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1) return sendJson(response, 200, {runId:null,sessions:[]});
        return sendJson(response, 200, await getVmRuntime().getTaskAiTranscript(taskId));
      }

      const vmPmoRunRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-run$/);
      if (vmPmoRunRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "/api/local/tasks/:id/vm-pmo-run");
        const taskId = decodeRouteSegment(vmPmoRunRoute[1], "Task id");
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (request.method === "GET") {
          const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
          if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
            || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
            || snapshot.workflowTemplate.version !== 1) return sendJson(response, 200, {run:null});
          return sendJson(response, 200, {run:await getVmRuntime().getTaskRun(taskId)});
        }
        if (request.method !== "POST") return methodNotAllowed(response, ["GET", "POST"]);
        const body = parseVmPmoRetry(await readJson(request));
        if (body.version !== task.version) {
          throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        }
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1) {
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        }
        const run = await getVmRuntime().retryPlanning(taskId, body);
        return sendJson(response, 202, {run});
      }

      const vmPmoApprovalRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-approval-retry$/);
      if (vmPmoApprovalRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-approval-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoApprovalRetryRoute[1], "Task id");
        const body = parseVmPmoWritebackRetry(await readJson(request));
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        let run;
        try { run = await getVmRuntime().retryApproval(taskId, body); }
        catch (error) {
          if (error instanceof ApiError) throw error;
          if (["VM_PMO_RETRY_NOT_ALLOWED", "VERSION_CONFLICT"].includes(error?.code))
            throw new ApiError(409, error.code, error.code);
          if (error?.code === "VM_PMO_RUN_NOT_FOUND")
            throw new ApiError(404, error.code, error.code);
          throw error;
        }
        return sendJson(response, 202, {run});
      }

      const vmPmoWritebackRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-writeback-retry$/);
      const vmPmoManualRevisionRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-manual-revision$/);
      if (vmPmoManualRevisionRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams,"POST /api/local/tasks/:id/vm-pmo-manual-revision");
        if (request.method !== "POST") return methodNotAllowed(response,["POST"]);
        const taskId=decodeRouteSegment(vmPmoManualRevisionRoute[1],"Task id");
        const body=parseVmPmoManualRevision(await readJson(request));
        const task=database.getTask(taskId);
        if (!task) throw new ApiError(404,"TASK_NOT_FOUND",`Task '${taskId}' does not exist`);
        if (body.version !== task.version) throw new ApiError(409,"VERSION_CONFLICT","The task changed. Refresh and retry.");
        const snapshot=database.getFeishuTaskPackageSnapshot(taskId);
        if (task.archivedAt !== null || database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409,"VM_PMO_RETRY_NOT_ALLOWED","Only an active registered VM/PMO task can be revised");
        let run;
        try {run=await getVmRuntime().retryManualRevision(taskId,body);}
        catch(error) {
          if (error instanceof ApiError) throw error;
          if (["VM_PMO_RETRY_NOT_ALLOWED","VM_PMO_RETRY_LIMIT","VM_PMO_REVISION_INVALID",
            "VM_PMO_RETRY_SOURCE_CHANGED","VM_PMO_RETRY_APPROVAL_NOT_READY","VERSION_CONFLICT"].includes(error?.code))
            throw new ApiError(409,error.code,error.code);
          if (error?.code === "VM_PMO_RUN_NOT_FOUND") throw new ApiError(404,error.code,error.code);
          throw error;
        }
        return sendJson(response,202,{run});
      }
      const vmPmoStepTimeoutRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-step-timeout-retry$/);
      if (vmPmoStepTimeoutRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-step-timeout-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoStepTimeoutRetryRoute[1], "Task id");
        const body = parseVmPmoWritebackRetry(await readJson(request));
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        let run;
        try {run = await getVmRuntime().retryStepTimeout(taskId, body);}
        catch (error) {
          if (error instanceof ApiError) throw error;
          if (typeof error?.code === "string"
            && /^(?:VM_[A-Z0-9_]+|SOURCE_HASH_MISMATCH|RUN_BINDING_MISMATCH|PLAN_INVALID)$/u.test(error.code))
            throw new ApiError(409, error.code, error.code);
          throw error;
        }
        return sendJson(response, 202, {run});
      }
      const vmPmoRenderRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-render-retry$/);
      if (vmPmoRenderRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-render-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoRenderRetryRoute[1], "Task id");
        const body = parseVmPmoWritebackRetry(await readJson(request));
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        let run;
        try {run = await getVmRuntime().retryFailedRender(taskId, body);}
        catch (error) {
          if (error instanceof ApiError) throw error;
          if (typeof error?.code === "string"
            && /^(?:VM_[A-Z0-9_]+|SOURCE_HASH_MISMATCH|RUN_BINDING_MISMATCH|PLAN_INVALID)$/u.test(error.code))
            throw new ApiError(409, error.code, error.code);
          throw error;
        }
        return sendJson(response, 202, {run});
      }
      const vmPmoQaRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-qa-retry$/);
      if (vmPmoQaRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-qa-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoQaRetryRoute[1], "Task id");
        const body = await readJson(request);
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body?.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        let run;
        try {run = await getVmRuntime().retryQa(taskId, body);}
        catch (error) {
          if (error instanceof ApiError) throw error;
          if (typeof error?.code === "string"
            && /^(?:VM_[A-Z0-9_]+|SOURCE_HASH_MISMATCH|RUN_BINDING_MISMATCH|PLAN_INVALID|MEDIA_VALIDATION_FAILED)$/u.test(error.code))
            throw new ApiError(409, error.code, error.code);
          throw error;
        }
        return sendJson(response, 202, {run});
      }
      const vmPmoResumeSourceRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-resume-source$/);
      if (vmPmoResumeSourceRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-resume-source");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoResumeSourceRoute[1], "Task id");
        const body = parseVmPmoWritebackRetry(await readJson(request));
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RESUME_NOT_ALLOWED", "Only a registered VM/PMO task can use this recovery");
        let run;
        try {run = await getVmRuntime().resumeDownloadedSource(taskId, body);}
        catch (error) {
          if (error instanceof ApiError) throw error;
          if (typeof error?.code === "string" && /^(?:VM_[A-Z0-9_]+|SOURCE_HASH_MISMATCH|RUN_BINDING_MISMATCH)$/u.test(error.code))
            throw new ApiError(409, error.code, error.code);
          throw error;
        }
        return sendJson(response, 202, {run});
      }
      const vmPmoAiIntentRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-ai-intent-retry$/);
      if (vmPmoAiIntentRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-ai-intent-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoAiIntentRetryRoute[1], "Task id");
        const body = await readJson(request);
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body?.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        let run;
        try {run = await getVmRuntime().retryAiIntent(taskId, body);}
        catch (error) {
          if (error instanceof ApiError) throw error;
          if (typeof error?.code === "string" && /^(?:VM_[A-Z0-9_]+|SOURCE_HASH_MISMATCH|RUN_BINDING_MISMATCH)$/u.test(error.code))
            throw new ApiError(409, error.code, error.code);
          throw error;
        }
        return sendJson(response, 202, {run});
      }
      const vmPmoQaReviewRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-qa-review-retry$/);
      if (vmPmoQaReviewRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-qa-review-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoQaReviewRetryRoute[1], "Task id");
        const body = await readJson(request);
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body?.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        let run;
        try {run = await getVmRuntime().retryQaReview(taskId, body);}
        catch (error) {
          if (error instanceof ApiError) throw error;
          if (typeof error?.code === "string" && /^(?:VM_[A-Z0-9_]+|SOURCE_HASH_MISMATCH|RUN_BINDING_MISMATCH)$/u.test(error.code))
            throw new ApiError(409, error.code, error.code);
          throw error;
        }
        return sendJson(response, 202, {run});
      }
      const vmPmoPlanValidationRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/vm-pmo-plan-validation-retry$/);
      if (vmPmoPlanValidationRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-plan-validation-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoPlanValidationRetryRoute[1], "Task id");
        const body = parseVmPmoWritebackRetry(await readJson(request));
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        const run = await getVmRuntime().retryValidatedPlan(taskId, body);
        return sendJson(response, 202, {run});
      }

      if (vmPmoWritebackRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/vm-pmo-writeback-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(vmPmoWritebackRetryRoute[1], "Task id");
        const body = parseVmPmoWritebackRetry(await readJson(request));
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (body.version !== task.version) throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        const snapshot = database.getFeishuTaskPackageSnapshot(taskId);
        if (database.getFeishuTaskOrigin(taskId)?.source !== "feishu-base"
          || snapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
          || snapshot.workflowTemplate.version !== 1)
          throw new ApiError(409, "VM_PMO_RETRY_NOT_ALLOWED", "Only a registered VM/PMO task can use this retry");
        const run = await getVmRuntime().retryWriteback(taskId, body);
        return sendJson(response, 202, {run});
      }

      const autoCutRerunRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/autocut-rerun-current$/);
      if (autoCutRerunRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/autocut-rerun-current");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(autoCutRerunRoute[1], "Task id");
        const { version, autoCutRunConsent } = parseAutoCutRetry(await readJson(request));
        if (!autoCutRunConsent) throw new ApiError(400, "INVALID_FIELD", "This execution requires explicit runConsent");
        assertTaskStartAllowed();
        const parent = requireConfigRerunParent(taskId, version);
        const subject = requireCurrentConfigForRerun(parent);
        const stage = subject.stages[parent.origin.stageId];
        const actor = actorFromRequest(request);
        let controlledContext;
        try {
          controlledContext = await readCurrentControlledContext({
            bridgeUrl: resolved.feishuBridgeUrl, bridgeSecret: resolved.feishuBridgeSecret,
            origin: { ...parent.origin, configVersion: subject.configVersion },
            signal: taskStartAbortController.signal,
          });
        } catch (error) { throw blockedPreparationError(error); }
        assertTaskStartAllowed();
        requireCurrentConfigForRerun(requireConfigRerunParent(taskId, version), subject.configVersion);
        const result = await createCanonicalFeishuStageTask({
          event: { eventId: parent.origin.eventId, baseToken: parent.origin.baseToken,
            tableId: parent.origin.tableId, recordId: parent.origin.recordId,
            statusFieldId: stage.trigger.fieldId },
          binding: { subjectKey: parent.origin.subjectKey, configVersion: subject.configVersion, stageId: parent.origin.stageId },
          controlledContext,
        }, actor, parent);
        const metadata = requireTrustedFeishuTask(result.task, { requirePackage: true });
        if (result.task.archivedAt !== null) throw new ApiError(409, "TASK_ARCHIVED", "The task was archived");
        events.emit("task.updated", { task: result.task });
        return sendJson(response, 202, await startTrackedTask(result.task.id, () => (
          executionCoordinator.schedule(result.task, metadata, "retry", { actor, autoCutRunConsent })
        )));
      }

      const autoCutRetryRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/autocut-retry$/);
      if (autoCutRetryRoute) {
        assertAiLoopbackRequest(request);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/autocut-retry");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(autoCutRetryRoute[1], "Task id");
        const { version, autoCutRunConsent } = parseAutoCutRetry(await readJson(request));
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        const metadata = requireTrustedFeishuTask(task, { requirePackage: true });
        if (!isPhasedAutoCutOrigin(metadata)) {
          throw new ApiError(409, "AUTOCUT_RETRY_NOT_ALLOWED", "Only a blocked phased Auto-Cut task can be retried");
        }
        if ((metadata.rerunOfTaskId || database.hasFeishuCurrentConfigRerun(task.id)) && !autoCutRunConsent) {
          throw new ApiError(400, "INVALID_FIELD", "A derived task retry requires explicit runConsent");
        }
        const ready = database.prepareFeishuAutoCutRetry(
          task.id,
          version,
          actorFromRequest(request),
        );
        events.emit("task.updated", { task: ready });
        return sendJson(response, 202, await startTrackedTask(ready.id, () => (
          executionCoordinator.schedule(ready, metadata, "retry", {
            actor: actorFromRequest(request),
            autoCutRunConsent,
          })
        )));
      }

      const autoCutRunsRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/autocut-runs$/);
      if (autoCutRunsRoute) {
        assertNoQuery(url.searchParams, "/api/local/tasks/:id/autocut-runs");
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const taskId = decodeRouteSegment(autoCutRunsRoute[1], "Task id");
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        const metadata = assertTaskArtifactEligible(task);
        if (!isPhasedAutoCutOrigin(metadata)) {
          throw new ApiError(409, "TASK_NOT_PHASED_AUTOCUT", "This task has no phased Auto-Cut attempts");
        }
        return sendJson(response, 200, {
          runs: database.listFeishuAutoCutRuns(task.id).map(publicAutoCutRun),
        });
      }

      const artifactReportRoute = pathname.match(
        /^\/api\/local\/tasks\/([^/]+)\/runs\/([^/]+)\/artifact-report$/,
      );
      if (artifactReportRoute) {
        assertNoQuery(url.searchParams, "/api/local/tasks/:taskId/runs/:runId/artifact-report");
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const taskId = decodeRouteSegment(artifactReportRoute[1], "Task id");
        const runId = decodeRouteSegment(artifactReportRoute[2], "Run id");
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (task.archivedAt !== null) {
          throw new ApiError(409, "TASK_ARCHIVED", "Archived tasks cannot accept Auto-Cut artifact reports");
        }
        const metadata = assertTaskArtifactEligible(task);
        const configuredSource = driverArtifactSourceForMetadata(metadata);
        if (!configuredSource) {
          throw new ApiError(
            409,
            "TASK_NOT_DRIVER_REPORT_ELIGIBLE",
            "This task was not created with an Auto-Cut driver report source",
          );
        }
        const claim = database.getTaskAiStartForArtifactReport(task.id, runId);
        if (!claim) {
          throw new ApiError(
            409,
            "ARTIFACT_REPORT_RUN_NOT_ACTIVE",
            "The specified Auto-Cut run no longer owns an active task claim",
          );
        }
        assertArtifactReportRequest(request, claim.claimToken);
        const report = parseArtifactReport(await readJson(request));
        const autoCutRun = database.getFeishuAutoCutRun(runId);
        let acceptedResult = null;
        let source = configuredSource;
        if (autoCutRun) {
          acceptedResult = await readAutoCutResult(autoCutRun);
          source = await phasedArtifactSource(autoCutRun, metadata, report, acceptedResult);
        } else if (report.manifestSha256 !== undefined) {
          throw autoCutResultError(
            "AUTOCUT_RUN_BINDING_MISMATCH",
            "A legacy Auto-Cut run cannot report a phased manifest",
          );
        }
        const stored = await acceptReportedArtifact(source, report, zipDeliveryForTask(task.id).layout);
        let artifact;
        try {
          if (stored.sha256 !== report.sha256) {
            throw new ApiError(
              409,
              "ARTIFACT_HASH_MISMATCH",
              "The reported ZIP changed before Taskboard could verify it",
            );
          }
          if (autoCutRun && stored.draftRoot !== autoCutRun.artifactName) {
            throw autoCutResultError(
              "AUTOCUT_RUN_BINDING_MISMATCH",
              "The reported ZIP draft root does not match this Auto-Cut run",
            );
          }
          const existing = database.getTaskArtifactForRun(task.id, runId);
          if (existing && existing.filename === stored.filename && existing.sha256 === stored.sha256) {
            const existingWork = database.getTaskArtifactForWork(existing.id);
            const existingContent = existingWork
              ? await artifactService.getStoredArtifactStats(existingWork.storageKey)
              : null;
            if (!existingContent?.isFile()) {
              throw new ApiError(
                409,
                "ARTIFACT_CONTENT_MISSING",
                "This run's ZIP is already registered but its local content is missing",
              );
            }
          }
          const currentTask = database.getTask(task.id);
          if (!currentTask || currentTask.archivedAt !== null) {
            throw new ApiError(409, "TASK_START_STATE_CHANGED", "Task state changed before storing the run artifact");
          }
          const currentMetadata = assertTaskArtifactEligible(currentTask);
          if (!driverArtifactSourceForMetadata(currentMetadata)) {
            throw new ApiError(
              409,
              "TASK_NOT_DRIVER_REPORT_ELIGIBLE",
              "This task no longer accepts Auto-Cut artifact reports",
            );
          }
          let currentAutoCutRun = null;
          if (autoCutRun) {
            currentAutoCutRun = database.getFeishuAutoCutRun(runId);
            assertAutoCutRunBinding(currentAutoCutRun, currentMetadata);
            const currentResult = await readAutoCutResult(currentAutoCutRun);
            await phasedArtifactSource(currentAutoCutRun, currentMetadata, report, currentResult);
            if (canonicalJson(currentResult) !== canonicalJson(acceptedResult)) {
              throw autoCutResultError(
                "AUTOCUT_RUN_BINDING_MISMATCH",
                "The Auto-Cut result changed while storing its ZIP",
              );
            }
          }
          artifact = database.createTaskArtifact(task.id, {
            ...stored,
            sourceMode: "driver_report",
            runId,
            requiredRunClaim: { runId, claimToken: claim.claimToken },
            ...(currentAutoCutRun ? { requiredAutoCutRun: currentAutoCutRun } : {}),
            requiredTaskStatus: "in_progress",
            completedTaskStatus: null,
            actor: CODEX_AGENT_ACTOR,
          });
        } catch (error) {
          await artifactService.removeStoredArtifact(stored.storageKey);
          throw error;
        }
        const created = artifact.id === stored.id;
        if (!created) await artifactService.removeStoredArtifact(stored.storageKey);
        const currentTask = database.getTask(task.id);
        if (created) events.emit("artifact.created", { artifact, task: currentTask });
        return sendJson(response, created ? 201 : 200, { artifact, task: currentTask });
      }

      const taskArtifactsRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/artifacts$/);
      if (taskArtifactsRoute) {
        assertNoQuery(url.searchParams, "/api/local/tasks/:id/artifacts");
        const taskId = decodeRouteSegment(taskArtifactsRoute[1], "Task id");
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (request.method === "GET") {
          assertTaskArtifactEligible(task);
          return sendJson(response, 200, { artifacts: database.listTaskArtifacts(task.id) });
        }
        if (request.method === "POST") {
          const metadata = assertTaskCanAcceptArtifact(task);
          const completedTaskStatus = completedTaskStatusForMetadata(metadata);
          const artifactHeaders = parseArtifactHeaders(request);
          const declaredLength = Number(request.headers["content-length"] ?? 0);
          if (Number.isFinite(declaredLength) && declaredLength > ARTIFACT_MAX_BYTES) {
            throw new ApiError(413, "ARTIFACT_TOO_LARGE", "ZIP artifact cannot exceed 20 GiB");
          }
          const stored = await artifactService.acceptUpload({
            ...artifactHeaders,
            stream: request,
            layout: zipDeliveryForTask(task.id).layout,
          });
          let artifact;
          try {
            const currentTask = database.getTask(task.id);
            if (!currentTask) {
              throw new ApiError(409, "TASK_START_STATE_CHANGED", "Task changed before storing the ZIP artifact");
            }
            assertTaskCanAcceptArtifact(currentTask);
            const existing = database.listTaskArtifacts(task.id).find((candidate) => (
              candidate.filename === stored.filename && candidate.sha256 === stored.sha256
            ));
            if (existing) {
              const existingWork = database.getTaskArtifactForWork(existing.id);
              const existingContent = existingWork
                ? await artifactService.getStoredArtifactStats(existingWork.storageKey)
                : null;
              if (!existingContent?.isFile()) {
                throw new ApiError(
                  409,
                  "ARTIFACT_CONTENT_MISSING",
                  "A matching ZIP is already registered but its local content is missing; remove it before re-uploading",
                );
              }
            }
            artifact = database.createTaskArtifact(task.id, {
              ...stored,
              requiredTaskStatus: "in_progress",
              completedTaskStatus,
              actor: actorFromRequest(request),
            });
          } catch (error) {
            await artifactService.removeStoredArtifact(stored.storageKey);
            throw error;
          }
          const created = artifact.id === stored.id;
          if (!created) await artifactService.removeStoredArtifact(stored.storageKey);
          const updatedTask = database.getTask(task.id);
          if (created) events.emit("artifact.created", { artifact, task: updatedTask });
          if (updatedTask.version !== task.version) events.emit("task.updated", { task: updatedTask });
          const automaticUpload = maybeAutomaticallyEnqueueCompletedTask(updatedTask);
          return sendJson(response, created ? 201 : 200, {
            artifact,
            task: updatedTask,
            ...(automaticUpload.upload ? { upload: automaticUpload.upload } : {}),
            ...(automaticUpload.error ? { uploadEnqueueError: automaticUpload.error } : {}),
          });
        }
        return methodNotAllowed(response, ["GET", "POST"]);
      }

      if (pathname === "/api/local/artifact-uploads") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const { projectId } = parseArtifactUploadListFilters(url.searchParams);
        const items = database.listArtifactUploadItems(projectId).filter(({ task }) => (
          Boolean(matchingFeishuTaskOrigin(task, task.feishuOrigin))
        ));
        return sendJson(response, 200, { items });
      }

      if (pathname === "/api/local/task-artifact-summaries") {
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const { projectId } = parseArtifactUploadListFilters(url.searchParams);
        const summaries = database.listTaskArtifactSummaryItems(projectId)
          .filter(({ task, origin }) => Boolean(matchingFeishuTaskOrigin(task, origin)))
          .map(({ summary }) => summary);
        return sendJson(response, 200, { summaries });
      }

      const taskArtifactUploadRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/upload(?:\/(retry))?$/);
      if (taskArtifactUploadRoute) {
        assertLoopbackRequest(request);
        const taskId = decodeRouteSegment(taskArtifactUploadRoute[1], "Task id");
        const action = taskArtifactUploadRoute[2] ?? null;
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        if (action === null && request.method === "GET") {
          assertNoQuery(url.searchParams, "GET /api/local/tasks/:id/upload");
          assertTaskArtifactEligible(task);
          return sendJson(response, 200, { uploads: database.listTaskArtifactUploads(task.id) });
        }
        if (action === "retry" && request.method === "POST") {
          assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/upload/retry");
          const metadata = assertTaskArtifactEligible(task);
          if (metadata.deliverySource === "simulation") {
            throw new ApiError(409, "SIMULATION_UPLOAD_FORBIDDEN", "Simulated tasks cannot publish ZIP artifacts");
          }
          const { uploadId } = parseArtifactUploadRetry(await readJson(request));
          const existing = database.getArtifactUpload(uploadId);
          if (!existing || existing.taskId !== task.id) {
            throw new ApiError(404, "ARTIFACT_NOT_FOUND", "The upload queue item does not belong to this task");
          }
          const upload = database.retryArtifactUpload(uploadId);
          if (!upload) {
            throw new ApiError(409, "UPLOAD_NOT_RETRYABLE", "Only failed upload queue items can be retried");
          }
          emitArtifactUploadUpdated(upload);
          wakeUploadWorker();
          return sendJson(response, 202, { upload });
        }
        return methodNotAllowed(response, action === null ? ["GET", "POST"] : ["POST"]);
      }

      const taskCourseBindingRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/course-binding(?:\/(rebind))?$/);
      if (taskCourseBindingRoute) {
        // The course delivery root is frozen when a record first binds. When
        // that folder is gone (renamed, moved to the NAS), the operator can move
        // the course to the subject's current root while nothing has been
        // published under the old one; failed uploads are requeued there.
        assertLoopbackRequest(request);
        assertNoQuery(url.searchParams, pathname);
        if (request.headers["x-taskboard-client"] !== "web") {
          throw new ApiError(403, "LOCAL_SETTINGS_CLIENT_REQUIRED", "Course rebinding requires an explicit web request");
        }
        const taskId = decodeRouteSegment(taskCourseBindingRoute[1], "Task id");
        const action = taskCourseBindingRoute[2] ?? null;
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        const metadata = assertTaskArtifactEligible(task);
        if (metadata.deliverySource === "simulation") {
          throw new ApiError(409, "SIMULATION_UPLOAD_FORBIDDEN", "Simulated tasks cannot publish ZIP artifacts");
        }
        const binding = deliveryStore.getCourseBinding({
          baseToken: metadata.baseToken,
          tableId: metadata.tableId,
          recordId: metadata.recordId,
        });
        if (!binding) throw new ApiError(404, "COURSE_BINDING_NOT_FOUND", "This record has no course delivery binding");
        const subjectKey = metadata.subjectKey ?? `${metadata.baseToken}:${metadata.tableId}`;
        const active = database.resolveFeishuSubjectVersionAt(subjectKey, Date.now());
        const currentRoot = active?.delivery?.version === 1 && typeof active.delivery.rootPath === "string"
          && active.delivery.rootPath.trim()
          ? active.delivery.rootPath.trim()
          : null;
        const sameRoot = (left, right) => {
          try { return canonicalCoursePathKey(left) === canonicalCoursePathKey(right); } catch { return false; }
        };
        const blocker = currentRoot === null
          ? "DELIVERY_ROOT_NOT_CONFIGURED"
          : sameRoot(currentRoot, binding.actualRoot)
            ? "COURSE_BINDING_ALREADY_CURRENT"
            : deliveryStore.courseBindingRebindBlocker(binding.bindingId);
        if (action === null) {
          if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
          return sendJson(response, 200, { courseBinding: {
            bindingId: binding.bindingId,
            courseName: binding.courseName,
            actualRoot: binding.actualRoot,
            coursePath: binding.coursePath,
            currentRoot,
            rebindable: blocker === null,
            blocker,
          } });
        }
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        const body = await readJson(request);
        assertPlainObject(body);
        assertAllowedKeys(body, new Set(["version", "expectedActualRoot"]));
        if (body.version !== task.version) {
          throw new ApiError(409, "VERSION_CONFLICT", "The task changed. Refresh and retry.");
        }
        if (body.expectedActualRoot !== binding.actualRoot) {
          throw new ApiError(409, "COURSE_BINDING_CHANGED", "The course binding changed. Refresh and retry.");
        }
        if (blocker) throw new ApiError(409, blocker, "This course cannot move to the current delivery root");
        const check = await checkDeliveryRoot(currentRoot);
        if (!check.ok) throw new ApiError(409, "DELIVERY_ROOT_UNREACHABLE", check.message);
        let rebound;
        try {
          const resolvedPaths = await previewCoursePath({
            rootPath: currentRoot,
            courseName: binding.courseName,
          }, coursePathResolver);
          rebound = deliveryStore.rebindCourseBinding({
            bindingId: binding.bindingId,
            expectedActualRoot: binding.actualRoot,
            resolvedPaths,
            subjectVersion: active.configVersion,
          });
        } catch (error) {
          const code = typeof error?.code === "string" && error.code.trim() ? error.code.trim() : "COURSE_BINDING_FAILED";
          throw new ApiError(409, code, "The course could not move to the current delivery root");
        }
        const uploads = rebound.requeuedUploadIds.map((id) => database.getArtifactUpload(id)).filter(Boolean);
        for (const upload of uploads) emitArtifactUploadUpdated(upload);
        if (uploads.length > 0) wakeUploadWorker();
        return sendJson(response, 200, {
          courseBinding: {
            bindingId: rebound.binding.bindingId,
            courseName: rebound.binding.courseName,
            actualRoot: rebound.binding.actualRoot,
            coursePath: rebound.binding.coursePath,
            currentRoot,
            rebindable: false,
            blocker: "COURSE_BINDING_ALREADY_CURRENT",
          },
          uploads,
        });
      }

      const taskArtifactUploadQueueRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/upload-queue$/);
      if (taskArtifactUploadQueueRoute) {
        assertLoopbackRequest(request);
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/upload-queue");
        const taskId = decodeRouteSegment(taskArtifactUploadQueueRoute[1], "Task id");
        const task = database.getTask(taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${taskId}' does not exist`);
        const { artifactId } = parseArtifactUploadEnqueue(await readJson(request));
        const metadata = assertTaskCanEnqueueArtifact(task);
        const artifact = database.getTaskArtifactForWork(artifactId);
        if (!artifact || artifact.taskId !== task.id) {
          throw new ApiError(404, "ARTIFACT_NOT_FOUND", "The selected ZIP does not belong to this task");
        }
        if (artifact.validationStatus !== "verified") {
          throw new ApiError(409, "ARTIFACT_NOT_VERIFIED", "Only verified ZIP artifacts can be uploaded");
        }
        const upload = enqueueArtifactUpload(task, metadata, artifact);
        return sendJson(response, 202, { upload });
      }

      const artifactDownloadRoute = pathname.match(/^\/api\/local\/artifacts\/([^/]+)\/download$/);
      if (artifactDownloadRoute) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return methodNotAllowed(response, ["GET", "HEAD"]);
        }
        assertNoQuery(url.searchParams, "/api/local/artifacts/:id/download");
        const artifactId = decodeRouteSegment(artifactDownloadRoute[1], "Artifact id");
        const artifact = database.getTaskArtifactForWork(artifactId);
        if (!artifact) throw new ApiError(404, "ARTIFACT_NOT_FOUND", `Artifact '${artifactId}' does not exist`);
        const task = database.getTask(artifact.taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${artifact.taskId}' does not exist`);
        assertTaskArtifactEligible(task);
        const details = await artifactService.getStoredArtifactStats(artifact.storageKey);
        if (!details?.isFile()) {
          throw new ApiError(404, "ARTIFACT_CONTENT_MISSING", "Artifact file is no longer available");
        }
        const encodedFilename = encodeURIComponent(artifact.filename).replace(/['()*]/g, (character) => (
          `%${character.charCodeAt(0).toString(16).toUpperCase()}`
        ));
        response.writeHead(200, {
          "cache-control": "private, no-store",
          "content-disposition": `attachment; filename*=UTF-8''${encodedFilename}`,
          "content-length": details.size,
          "content-security-policy": "sandbox; default-src 'none'",
          "content-type": "application/zip",
        });
        if (request.method === "HEAD") {
          response.end();
          return;
        }
        const stream = artifactService.createDownloadStream(artifact.storageKey);
        await new Promise((resolve, reject) => {
          stream.once("error", reject);
          response.once("error", reject);
          response.once("finish", resolve);
          stream.pipe(response);
        });
        return;
      }

      const artifactRoute = pathname.match(/^\/api\/local\/artifacts\/([^/]+)$/);
      if (artifactRoute) {
        if (request.method !== "DELETE") return methodNotAllowed(response, ["DELETE"]);
        assertNoQuery(url.searchParams, "/api/local/artifacts/:id");
        const artifactId = decodeRouteSegment(artifactRoute[1], "Artifact id");
        const artifact = database.getTaskArtifactForWork(artifactId);
        if (!artifact) throw new ApiError(404, "ARTIFACT_NOT_FOUND", `Artifact '${artifactId}' does not exist`);
        const task = database.getTask(artifact.taskId);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${artifact.taskId}' does not exist`);
        assertTaskArtifactEligible(task);
        database.deleteTaskArtifact(artifact.id);
        await artifactService.removeStoredArtifact(artifact.storageKey);
        events.emit("artifact.deleted", { artifact, task });
        return sendEmpty(response, 204);
      }

      const attachmentContentRoute = pathname.match(/^\/api\/attachments\/([^/]+)\/(content|download)$/);
      if (attachmentContentRoute) {
        let id;
        try {
          id = decodeURIComponent(attachmentContentRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Attachment id contains invalid encoding");
        }
        if (id.length === 0 || id.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Attachment id is invalid");
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Attachment routes do not accept query parameters");
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          return methodNotAllowed(response, ["GET", "HEAD"]);
        }
        const attachment = database.getAttachment(id) ?? database.getProjectReadmeAttachment(id);
        if (!attachment) throw new ApiError(404, "ATTACHMENT_NOT_FOUND", `Attachment '${id}' does not exist`);
        const body = await readFile(path.join(resolved.attachmentsDirectory, attachment.id));
        const encodedFilename = encodeURIComponent(attachment.filename).replace(/['()*]/g, (character) => (
          `%${character.charCodeAt(0).toString(16).toUpperCase()}`
        ));
        const canOpenInline = attachmentContentRoute[2] === "content"
          && (
            INLINE_ATTACHMENT_TYPES.has(attachment.contentType)
            || attachment.contentType.startsWith("video/")
          );
        response.writeHead(200, {
          "cache-control": "private, no-store",
          "content-disposition": `${canOpenInline ? "inline" : "attachment"}; filename*=UTF-8''${encodedFilename}`,
          "content-length": body.length,
          "content-security-policy": "sandbox; default-src 'none'",
          "content-type": canOpenInline ? attachment.contentType : "application/octet-stream",
        });
        response.end(request.method === "HEAD" ? undefined : body);
        return;
      }

      const attachmentRoute = pathname.match(/^\/api\/attachments\/([^/]+)$/);
      if (attachmentRoute) {
        let id;
        try {
          id = decodeURIComponent(attachmentRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Attachment id contains invalid encoding");
        }
        if (id.length === 0 || id.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Attachment id is invalid");
        }
        if ([...url.searchParams.keys()].length > 0) {
          throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "Attachment routes do not accept query parameters");
        }
        if (request.method !== "DELETE") return methodNotAllowed(response, ["DELETE"]);
        const attachment = database.getAttachment(id);
        if (!attachment) throw new ApiError(404, "ATTACHMENT_NOT_FOUND", `Attachment '${id}' does not exist`);
        try {
          await unlink(path.join(resolved.attachmentsDirectory, attachment.id));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        database.deleteAttachment(id);
        const task = database.getTask(attachment.taskId);
        events.emit("attachment.deleted", { attachment, task });
        return sendEmpty(response, 204);
      }

      const executeTaskRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/execute$/);
      if (executeTaskRoute) {
        assertAiLoopbackRequest(request);
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/execute");
        const id = decodeRouteSegment(executeTaskRoute[1], "Task id");
        const { trigger } = parseExecutionBody(await readJson(request));
        const task = database.getTask(id);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
        if (task.status !== "todo" && task.status !== "queued") {
          throw new ApiError(409, "TASK_NOT_STARTABLE", "Only ready tasks can be executed");
        }
        const metadata = requireTrustedFeishuTask(task, { requirePackage: true });
        return sendJson(response, 202, await startTrackedTask(task.id, () => executionCoordinator.schedule(
          task, metadata, trigger, { actor: actorFromRequest(request) },
        )));
      }

      const packageRefreshRoute = pathname.match(/^\/api\/local\/tasks\/([^/]+)\/package-refresh$/);
      if (packageRefreshRoute) {
        assertAiLoopbackRequest(request);
        if (request.method !== "POST") return methodNotAllowed(response, ["POST"]);
        assertNoQuery(url.searchParams, "POST /api/local/tasks/:id/package-refresh");
        const id = decodeRouteSegment(packageRefreshRoute[1], "Task id");
        const body = await readJson(request);
        assertPlainObject(body);
        assertAllowedKeys(body, new Set(["version"]));
        const version = parseVersion(body.version);
        const task = database.getTask(id);
        if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
        const origin = requireTrustedFeishuTask(task, { requirePackage: true });
        const packageRecord = typeof feishuPackages.get === "function"
          ? await feishuPackages.get(origin.packageAlias)
          : (await feishuPackages.read())[origin.packageAlias] ?? null;
        if (!packageRecord) {
          throw new ApiError(409, "UNKNOWN_PACKAGE_ALIAS", "The task's Auto-Cut package is no longer configured");
        }
        if (packageRecord.state && packageRecord.state !== "enabled") {
          throw new ApiError(409, "PACKAGE_DISABLED", "Enable the Auto-Cut package before refreshing this task");
        }
        await assertExecutablePackageWorkflow(packageRecord);
        const snapshot = packageSnapshotFromRecord(packageRecord, origin.packageAlias);
        const refreshed = database.refreshFeishuTaskPackageSnapshot(
          task.id,
          version,
          snapshot,
          actorFromRequest(request),
        );
        events.emit("task.updated", { task: refreshed });
        return sendJson(response, 200, { task: refreshed });
      }

      const taskTreeRoute = pathname.match(/^\/api\/tasks\/([^/]+)\/tree$/);
      if (taskTreeRoute) {
        let id;
        try {
          id = decodeURIComponent(taskTreeRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Task id contains invalid encoding");
        }
        if (id.length === 0 || id.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Task id is invalid");
        }
        if (request.method !== "GET") return methodNotAllowed(response, ["GET"]);
        const { direction, depth } = parseTaskTreeQuery(url.searchParams);
        return sendJson(response, 200, { tree: database.getTaskTree(id, direction, depth) });
      }

      const taskRoute = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(archive|restore|move|start-ai))?$/);
      if (taskRoute) {
        let id;
        try {
          id = decodeURIComponent(taskRoute[1]);
        } catch {
          throw new ApiError(400, "INVALID_PATH", "Task id contains invalid encoding");
        }
        if (id.length === 0 || id.length > 128) {
          throw new ApiError(400, "INVALID_PATH", "Task id is invalid");
        }
        const action = taskRoute[2];
        if (!action && request.method === "GET") {
          if ([...url.searchParams.keys()].length > 0) {
            throw new ApiError(400, "UNKNOWN_QUERY_PARAMETER", "GET /api/tasks/:id does not accept query parameters");
          }
          const task = database.getTask(id);
          if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
          return sendJson(response, 200, { task });
        }
        if (!action && request.method === "PATCH") {
          const actor = actorFromRequest(request);
          const {
            version,
            changes,
            threadId,
            threadBinding,
            assigneeTarget,
          } = resolveInputThreadBinding(parseTaskPatch(await readJson(request)));
          const current = database.getTask(id);
          if (!current) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
          let jiraChanged = false;
          if (current.source !== "jira" && changes.projectId === JIRA_PROJECT_ID) {
            throw new ApiError(
              409,
              "JIRA_PROJECT_MOVE_UNAVAILABLE",
              "本地任务不能移入 Jira 同步项目",
            );
          }
          if (current.source === "jira") {
            if (current.version !== version) {
              throw new ApiError(409, "VERSION_CONFLICT", "Task changed since it was last read", {
                expectedVersion: version,
                actualVersion: current.version,
              });
            }
            if (current.archivedAt !== null) {
              throw new ApiError(409, "TASK_ARCHIVED", "Archived tasks cannot be updated");
            }
            if (Object.hasOwn(changes, "projectId")) {
              throw new ApiError(409, "JIRA_PROJECT_MOVE_UNAVAILABLE", "Jira 任务不能移到本地项目");
            }
            if (assigneeTarget !== undefined) {
              throw new ApiError(409, "JIRA_ASSIGNEE_UNAVAILABLE", "请在 Jira 中修改经办人");
            }
            const dueDate = Object.hasOwn(changes, "dueDate") ? changes.dueDate : current.dueDate;
            const recurrence = Object.hasOwn(changes, "recurrence")
              ? changes.recurrence
              : current.recurrence;
            if (recurrence && !dueDate) {
              throw new ApiError(400, "INVALID_FIELD", "A recurring issue requires a due date");
            }
            jiraChanged = await jira.updateTask(current, changes);
          }
          if (assigneeTarget !== undefined) {
            changes.assignee = resolveAssignee(assigneeTarget, actor);
          }
          let task;
          try {
            task = database.updateTask(id, version, changes, threadId, threadBinding, actor);
          } catch (error) {
            if (jiraChanged) {
              try {
                await jira.reconcile();
              } catch {
                throw new ApiError(
                  502,
                  "JIRA_RECONCILE_FAILED",
                  "Jira 已更新，但 Taskboard 重新同步失败，请手动同步",
                );
              }
            }
            throw error;
          }
          events.emit("task.updated", { task });
          const automaticUpload = maybeAutomaticallyEnqueueCompletedTask(task);
          return sendJson(response, 200, {
            task,
            ...(automaticUpload.upload ? { upload: automaticUpload.upload } : {}),
            ...(automaticUpload.error ? { uploadEnqueueError: automaticUpload.error } : {}),
          });
        }
        if (!action && request.method === "DELETE") {
          const current = database.getTask(id);
          if (current?.source === "jira") {
            throw new ApiError(409, "JIRA_DELETE_UNAVAILABLE", "Jira 任务不能从 Taskboard 永久删除");
          }
          const { version } = parseArchive(await readJson(request));
          const deleted = database.deleteArchivedTask(id, version);
          for (const attachmentId of deleted.attachmentIds) {
            try {
              await unlink(path.join(resolved.attachmentsDirectory, attachmentId));
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
          }
          for (const storageKey of deleted.artifactStorageKeys) {
            await artifactService.removeStoredArtifact(storageKey);
          }
          events.emit("task.deleted", { task: deleted.task });
          return sendEmpty(response, 204);
        }
        if (action === "start-ai" && request.method === "POST") {
          assertAiLoopbackRequest(request);
          await parseStartAiBody(await readJson(request));
          const task = database.getTask(id);
          if (!task) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
          if (task.status !== "todo" && task.status !== "queued") {
            throw new ApiError(
              409,
              "TASK_NOT_STARTABLE",
              "Only ready tasks can be started with Codex",
            );
          }
          const metadata = requireTrustedFeishuTask(task, { requirePackage: true });
          return sendJson(response, 202, await startTrackedTask(task.id, () => executionCoordinator.schedule(
            task, metadata, "manual", { actor: actorFromRequest(request) },
          )));
        }
        if (action === "move" && request.method === "POST") {
          const move = resolveInputThreadBinding(parseMove(await readJson(request)));
          const current = database.getTask(id);
          if (!current) throw new ApiError(404, "TASK_NOT_FOUND", `Task '${id}' does not exist`);
          const marker = parseFeishuTaskMetadata(current.description);
          if (current?.status === "queued" && move.status === "in_progress") {
            throw new ApiError(
              409,
              "TASK_EXECUTION_PENDING",
              "Queued executions start automatically when their package slot is available",
            );
          }
          if (current.status === "todo" && move.status === "in_progress" && marker) {
            assertAiLoopbackRequest(request);
            const metadata = requireTrustedFeishuTask(current, { requirePackage: true });
            return sendJson(response, 202, await startTrackedTask(current.id, () => executionCoordinator.schedule(
              current, metadata, "move", { actor: actorFromRequest(request) },
            )));
          }
          if (current.source === "jira") {
            if (current.version !== move.version) {
              throw new ApiError(409, "VERSION_CONFLICT", "Task changed since it was last read", {
                expectedVersion: move.version,
                actualVersion: current.version,
              });
            }
            if (current.archivedAt !== null) {
              throw new ApiError(409, "TASK_ARCHIVED", "Archived tasks cannot be moved");
            }
            await jira.moveTask(current, move.status);
          }
          const task = database.moveTask(
            id,
            move.version,
            move.status,
            move.sortOrder,
            move.threadId,
            move.threadBinding,
            actorFromRequest(request),
          );
          events.emit("task.moved", { task });
          const automaticUpload = maybeAutomaticallyEnqueueCompletedTask(task);
          return sendJson(response, 200, {
            task,
            ...(automaticUpload.upload ? { upload: automaticUpload.upload } : {}),
            ...(automaticUpload.error ? { uploadEnqueueError: automaticUpload.error } : {}),
          });
        }
        if (action === "archive" && request.method === "POST") {
          const current = database.getTask(id);
          if (current?.source === "jira") {
            throw new ApiError(409, "JIRA_ARCHIVE_UNAVAILABLE", "Jira 任务由同步范围自动管理，不能手动归档");
          }
          const { version, threadId, threadBinding } = resolveInputThreadBinding(
            parseArchive(await readJson(request)),
          );
          const task = database.archiveTask(
            id,
            version,
            threadId,
            threadBinding,
            actorFromRequest(request),
          );
          executionCoordinator.cancel(id);
          await interruptLocalAutoCutRun(id);
          events.emit("task.archived", { task });
          return sendJson(response, 200, { task });
        }
        if (action === "restore" && request.method === "POST") {
          const { version, threadId, threadBinding } = resolveInputThreadBinding(
            parseArchive(await readJson(request)),
          );
          const current = database.getTask(id);
          if (current?.source === "jira") {
            throw new ApiError(409, "JIRA_RESTORE_UNAVAILABLE", "Jira 任务由同步范围自动管理，不能手动恢复");
          }
          const restore = () => database.restoreTask(
            id,
            version,
            threadId,
            threadBinding,
            actorFromRequest(request),
          );
          // Use the registered origin, never a description marker or label.
          // Preserve the database's missing/version/archive errors first.
          const origin = current?.archivedAt != null && current.version === version
            ? database.getFeishuTaskOrigin(id) : null;
          let task;
          try {
            task = origin?.packageAlias
              ? await feishuPackages.withEnabledPackageForRestore(origin.packageAlias, restore)
              : restore();
          } catch (error) {
            if (error instanceof PackageConfigError) {
              throw new ApiError(error.status, error.code, error.message, error.details);
            }
            throw error;
          }
          events.emit("task.restored", { task });
          return sendJson(response, 200, { task });
        }
        return methodNotAllowed(response, action ? ["POST"] : ["GET", "PATCH", "DELETE"]);
      }

      if (pathname.startsWith("/api/")) {
        throw new ApiError(404, "NOT_FOUND", "API route not found");
      }
      if (await serveStatic(request, response, pathname, resolved.staticDirectory)) return;
      throw new ApiError(404, "NOT_FOUND", "Resource not found");
    } catch (error) {
      if (response.headersSent) {
        response.destroy(error);
        return;
      }
      if (error instanceof ApiError || error instanceof PackageWorkflowError || error instanceof PackageConfigError) {
        const payload = { error: { code: error.code, message: error.message } };
        if (error.details !== undefined) payload.error.details = error.details;
        sendJson(response, error.status, payload);
        return;
      }
      if (error instanceof CloudProxyError) {
        const payload = { error: { code: error.code, message: error.message } };
        if (error.details !== undefined) payload.error.details = error.details;
        sendJson(response, error.status, payload);
        return;
      }
      if (error instanceof ArtifactServiceError) {
        sendJson(response, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      // Only the safe error code is logged; messages and stacks may carry local paths or record data.
      console.error("INTERNAL_ERROR", typeof error?.code === "string" ? error.code : "");
      sendJson(response, 500, { error: { code: "INTERNAL_ERROR", message: "Internal server error" } });
    }
  });

  const cloudRealtimeServer = new WebSocketServer({ noServer: true });
  const cloudRealtimeSockets = new Set();

  function rejectWebSocketUpgrade(socket, status, message) {
    const body = `${message}\n`;
    socket.end([
      `HTTP/1.1 ${status} ${message}`,
      "Connection: close",
      "Content-Type: text/plain; charset=utf-8",
      `Content-Length: ${Buffer.byteLength(body)}`,
      "",
      body,
    ].join("\r\n"));
  }

  function closeOrTerminateWebSocket(webSocket, code, reason) {
    if (webSocket.readyState !== WebSocketClient.OPEN) {
      webSocket.terminate();
      return;
    }
    if (code >= 1000 && ![1004, 1005, 1006, 1015].includes(code)) {
      webSocket.close(code, reason);
    } else {
      webSocket.terminate();
    }
  }

  server.on("upgrade", async (request, socket, head) => {
    let remoteSocket;
    try {
      const incomingUrl = new URL(request.url, "http://127.0.0.1");
      if (resolved.instanceToken) {
        if (!incomingUrl.pathname.startsWith(`${routePrefix}/`)) {
          rejectWebSocketUpgrade(socket, 404, "Not Found");
          return;
        }
        request.url = `${incomingUrl.pathname.slice(routePrefix.length) || "/"}${incomingUrl.search}`;
      }
      assertTrustedNetworkRequest(
        request,
        Boolean(resolved.instanceToken),
        resolved.trustedOrigins,
      );
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname !== "/api/events" || [...url.searchParams.keys()].length > 0) {
        rejectWebSocketUpgrade(socket, 404, "Not Found");
        return;
      }
      assertLoopbackRequest(request);
      const target = await cloudProxy.webSocketTarget("/api/events");
      remoteSocket = new WebSocketClient(target.url, { headers: target.headers });
      const pendingMessages = [];
      const queueMessage = (data, isBinary) => pendingMessages.push({ data, isBinary });
      remoteSocket.on("message", queueMessage);
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          remoteSocket.off("open", onOpen);
          remoteSocket.off("error", onError);
          remoteSocket.off("close", onClose);
        };
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onError = (error) => {
          cleanup();
          reject(error);
        };
        const onClose = () => {
          cleanup();
          reject(new Error("Cloud realtime connection closed before opening"));
        };
        remoteSocket.once("open", onOpen);
        remoteSocket.once("error", onError);
        remoteSocket.once("close", onClose);
      });
      cloudRealtimeServer.handleUpgrade(request, socket, head, (localSocket) => {
        const pair = { localSocket, remoteSocket };
        cloudRealtimeSockets.add(pair);
        const removePair = () => cloudRealtimeSockets.delete(pair);
        const forwardMessage = (data, isBinary) => {
          if (localSocket.readyState === WebSocketClient.OPEN) {
            localSocket.send(data, { binary: isBinary });
          }
        };

        remoteSocket.off("message", queueMessage);
        remoteSocket.on("message", forwardMessage);
        for (const { data, isBinary } of pendingMessages) forwardMessage(data, isBinary);

        localSocket.on("message", () => {
          localSocket.close(1008, "Client messages are not supported");
        });
        localSocket.on("close", (code, reason) => {
          removePair();
          closeOrTerminateWebSocket(remoteSocket, code, reason);
        });
        localSocket.on("error", () => remoteSocket.terminate());

        remoteSocket.on("close", (code, reason) => {
          removePair();
          closeOrTerminateWebSocket(localSocket, code, reason);
        });
        remoteSocket.on("error", () => {
          if (localSocket.readyState === WebSocketClient.OPEN) {
            localSocket.close(1011, "Cloud realtime connection failed");
          }
        });
      });
    } catch (error) {
      remoteSocket?.terminate();
      rejectWebSocketUpgrade(socket, error?.status ?? 502, "WebSocket connection failed");
    }
  });

  let listening = false;
  return {
    database,
    aiChat,
    server,
    options: resolved,
    async listen({ host = "127.0.0.1", port = resolvePort(), fd = null } = {}) {
      const resolvedHost = resolveHost(host);
      if (fd !== null && (!Number.isInteger(fd) || fd < 3 || fd > 255)) {
        throw new Error("Taskboard server listen fd must be an inherited file descriptor");
      }
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        if (fd === null) server.listen(port, resolvedHost);
        else server.listen({ fd });
      });
      let address;
      try {
        address = assertLoopbackListenAddress(server.address());
      } catch (error) {
        await new Promise((resolve) => {
          server.close(() => resolve());
        });
        throw error;
      }
      listening = true;
      reconcileAutomaticArtifactUploads();
      reconcilePublishedDeliveryWritebacks();
      startUploadWorker();
      startWritebackWorker();
      try { getVmDownloads().start(); } catch { /* Fail closed for downloads while keeping other local tools available. */ }
      // Opt-in: a probe must never run in a test or an injected server that
      // stands up a fake Bridge and asserts on the exact requests it receives.
      if (options.sampleLinkHealth === true) linkHealth.start();
      const runtime = getVmRuntime();
      if (await vmPmoAvailable()) await runtime.start();
      else await runtime.startFinalArchive();
      return address;
    },
    async close() {
      closing = true;
      await linkHealth.close();
      await vmRuntime?.close();
      vmDownloadsClosing = true;
      const vmDownloadsClosed = vmDownloads?.close();
      taskStartAbortController.abort();
      cancelQueuedTaskStarts();
      for (const { localSocket, remoteSocket } of cloudRealtimeSockets) {
        localSocket.terminate();
        remoteSocket.terminate();
      }
      cloudRealtimeSockets.clear();
      cloudRealtimeServer.close();
      events.close();
      unsubscribeAiChatHints();
      for (const response of aiEventResponses) response.end();
      aiEventResponses.clear();
      await executionCoordinator.close();
      await settleTaskStarts();
      if (pendingLocalAutoCutRuns.size > 0) {
        await Promise.allSettled([...pendingLocalAutoCutRuns]);
      }
      const serverClosed = listening
        ? new Promise((resolve, reject) => {
            server.close((error) => error ? reject(error) : resolve());
          })
        : Promise.resolve();
      await uploadWorker.close();
      await writebackWorker.close();
      await aiChat.close();
      await settleFeishuTaskReconciliations();
      await projectSummary.close();
      await serverClosed;
      listening = false;
      await vmDownloadsClosed;
      database.close();
    },
  };
}
