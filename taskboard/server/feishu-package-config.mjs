import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { packageWorkflowFromManifest, workflowTemplatesEqual, PackageWorkflowError } from "../shared/feishu-package-workflow.mjs";
import { assertExecutablePackageWorkflow, resolvePackageWorkflowFromWorkspace } from "./feishu-package-identity.mjs";

const REGISTRY_VERSION = 1;
const STATES = new Set(["draft", "enabled", "disabled"]);
const RESERVED_PACKAGE_ALIASES = new Set(["__proto__", "constructor", "prototype"]);
const ZIP_OUTPUT_MODES = new Set(["package_default", "custom"]);
const registryMutationQueues = new Map();

export class PackageConfigError extends Error {
  constructor(code, message, details = undefined, status = 409) {
    super(message);
    this.name = "PackageConfigError";
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

function nowIso() { return new Date().toISOString(); }
function clone(value) { return value === undefined ? undefined : structuredClone(value); }

function mutationQueueFor(filename) {
  if (!filename) return Promise.resolve();
  const key = path.resolve(filename);
  if (!registryMutationQueues.has(key)) registryMutationQueues.set(key, Promise.resolve());
  return registryMutationQueues.get(key);
}

function enqueueRegistryMutation(filename, operation) {
  if (!filename) return operation();
  const key = path.resolve(filename);
  const previous = mutationQueueFor(filename);
  const result = previous.catch(() => {}).then(operation);
  registryMutationQueues.set(key, result.catch(() => {}));
  return result;
}

function requireText(value, name, { optional = false } = {}) {
  if (value === undefined || value === null) {
    if (optional) return null;
    throw new PackageConfigError("PACKAGE_INVALID", `${name} must be a non-empty string`, undefined, 400);
  }
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    throw new PackageConfigError("PACKAGE_INVALID", `${name} must be a non-empty string`, undefined, 400);
  }
  return value.trim();
}

function optionalPath(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const result = requireText(value, name);
  if (!path.isAbsolute(result) || result.includes("\0")) {
    throw new PackageConfigError("PACKAGE_INVALID", `${name} must be absolute`, undefined, 400);
  }
  return path.normalize(result);
}

function packageAlias(value, name = "package alias") {
  const result = requireText(value, name);
  if (RESERVED_PACKAGE_ALIASES.has(result)
    || /^[./\\]/u.test(result) || /[\s\u0000-\u001f\u007f"'`:$<>|]/u.test(result)) {
    throw new PackageConfigError("PACKAGE_INVALID", `${name} is invalid`, undefined, 400);
  }
  return result;
}

function positiveInteger(value, name, fallback = 1) {
  if (value === undefined || value === null || value === "") return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new PackageConfigError("PACKAGE_INVALID", `${name} must be a positive integer`, undefined, 400);
  }
  return value;
}

/** Validate an explicitly selected custom ZIP directory without creating it. */
export async function validateCustomZipOutputDirectory(directory) {
  if (typeof directory !== "string" || !directory.trim() || directory.includes("\0")) {
    throw new PackageConfigError("PACKAGE_CUSTOM_ZIP_OUTPUT_INVALID", "Custom ZIP output directory must be a non-empty absolute directory", undefined, 409);
  }
  const normalized = path.normalize(directory.trim());
  if (!path.isAbsolute(normalized)) {
    throw new PackageConfigError("PACKAGE_CUSTOM_ZIP_OUTPUT_INVALID", "Custom ZIP output directory must be an absolute directory", undefined, 409);
  }
  try {
    if (!(await stat(normalized)).isDirectory()) throw new Error("not a directory");
    await access(normalized, fsConstants.W_OK);
  } catch {
    throw new PackageConfigError("PACKAGE_CUSTOM_ZIP_OUTPUT_INVALID", "Custom ZIP output directory is unavailable or not writable", undefined, 409);
  }
  return normalized;
}

function resourceGroups(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PackageConfigError("PACKAGE_INVALID", `${name} must be an array`, undefined, 400);
  }
  const groups = [];
  const seen = new Set();
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || entry.includes("\0")) {
      throw new PackageConfigError("PACKAGE_INVALID", `${name}[${index}] must be a string`, undefined, 400);
    }
    const group = entry.trim();
    if (!group || seen.has(group)) continue;
    seen.add(group);
    groups.push(group);
  }
  return groups;
}

function plainObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PackageConfigError("PACKAGE_INVALID", `${name} must be an object`, undefined, 400);
  }
  return value;
}

function assertDraftFields(value) {
  for (const field of ["state", "updatedAt", "revision", "expectedRevision"]) {
    if (Object.hasOwn(value, field)) {
      throw new PackageConfigError("PACKAGE_INVALID", `${field} is managed by the package store`, undefined, 400);
    }
  }
}

function normalizeRecord(aliasKey, raw, { now = nowIso, legacy = false, requireState = false } = {}) {
  const entry = plainObject(raw, `packages.${aliasKey}`);
  const workflowTemplate = packageWorkflowFromManifest(entry);
  const alias = packageAlias(entry.alias ?? aliasKey);
  const name = requireText(entry.name ?? entry.projectName ?? alias, `packages.${alias}.name`);
  const projectId = requireText(entry.projectId ?? alias, `packages.${alias}.projectId`);
  const workspacePath = optionalPath(entry.workspacePath, `packages.${alias}.workspacePath`);
  const zipSourceDirectory = optionalPath(
    entry.zipSourceDirectory ?? entry.artifactSourcePath,
    `packages.${alias}.zipSourceDirectory`,
  );
  let zipOutputMode;
  if (Object.hasOwn(entry, "zipOutputMode")) {
    if (!ZIP_OUTPUT_MODES.has(entry.zipOutputMode)) {
      throw new PackageConfigError("PACKAGE_INVALID", `packages.${alias}.zipOutputMode is invalid`, undefined, 400);
    }
    zipOutputMode = entry.zipOutputMode;
  }
  // Edit packages: which saved AI interface (本机设置 → AI 接口) the runs use; absent = the one in use.
  let aiProviderId = null;
  if (entry.aiProviderId !== undefined && entry.aiProviderId !== null && entry.aiProviderId !== "") {
    if (typeof entry.aiProviderId !== "string" || !/^[0-9a-f-]{36}$/u.test(entry.aiProviderId)) {
      throw new PackageConfigError("PACKAGE_INVALID", `packages.${alias}.aiProviderId is invalid`, undefined, 400);
    }
    aiProviderId = entry.aiProviderId;
  }
  const model = entry.model === undefined || entry.model === null || entry.model === ""
    ? null : requireText(entry.model, `packages.${alias}.model`);
  const reasoningEffort = entry.reasoningEffort === undefined
    || entry.reasoningEffort === null || entry.reasoningEffort === ""
    ? null : requireText(entry.reasoningEffort, `packages.${alias}.reasoningEffort`);
  const prompt = entry.prompt === undefined || entry.prompt === null || entry.prompt === ""
    ? null : requireText(entry.prompt, `packages.${alias}.prompt`);
  if (requireState && entry.state === undefined) {
    throw new PackageConfigError("PACKAGE_INVALID", `packages.${alias}.state is required`, undefined, 400);
  }
  const state = entry.state === undefined ? (legacy ? "enabled" : "draft") : entry.state;
  if (!STATES.has(state)) {
    throw new PackageConfigError("PACKAGE_INVALID", `packages.${alias}.state is invalid`, undefined, 400);
  }
  const revision = entry.revision === undefined ? 1 : entry.revision;
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new PackageConfigError("PACKAGE_INVALID", `packages.${alias}.revision must be a positive integer`, undefined, 400);
  }
  const updatedAt = typeof entry.updatedAt === "string" && entry.updatedAt.trim()
    ? entry.updatedAt.trim() : now();
  const record = {
    alias,
    name,
    // Retain the old field while the existing execution path is migrated to
    // the canonical display name in a later slice.
    projectName: name,
    projectId,
    workspacePath,
    model,
    reasoningEffort,
    prompt,
    zipSourceDirectory,
    maxConcurrent: positiveInteger(entry.maxConcurrent, `packages.${alias}.maxConcurrent`),
    resourceGroups: resourceGroups(entry.resourceGroups, `packages.${alias}.resourceGroups`),
    state,
    revision,
    updatedAt,
  };
  if (zipOutputMode !== undefined) record.zipOutputMode = zipOutputMode;
  if (aiProviderId) record.aiProviderId = aiProviderId;
  if (Object.hasOwn(entry, "workflowTemplate")) record.workflowTemplate = workflowTemplate;
  return record;
}

/** Normalize a versioned registry or the legacy package map. */
export function normalizeFeishuPackages(value, { now = nowIso } = {}) {
  const root = plainObject(value, "Feishu package configuration");
  const wrapped = root.packages !== undefined;
  const versioned = root.version !== undefined;
  if (versioned && (!Number.isSafeInteger(root.version) || root.version !== REGISTRY_VERSION)) {
    throw new PackageConfigError(
      "PACKAGE_REGISTRY_UNSUPPORTED",
      "Package registry version is unsupported",
      undefined,
      503,
    );
  }
  const source = wrapped ? plainObject(root.packages, "packages") : root;
  const packages = {};
  const projectIds = new Set();
  for (const [key, raw] of Object.entries(source)) {
    const record = normalizeRecord(key, raw, { now, legacy: !versioned, requireState: versioned });
    if (Object.hasOwn(packages, record.alias)) {
      throw new PackageConfigError("PACKAGE_ALIAS_EXISTS", `duplicate package alias: ${record.alias}`, undefined, 409);
    }
    if (record.state === "enabled") {
      if (projectIds.has(record.projectId)) {
        throw new PackageConfigError("PACKAGE_INVALID", `duplicate package projectId: ${record.projectId}`, undefined, 400);
      }
      projectIds.add(record.projectId);
    }
    packages[record.alias] = record;
  }
  return packages;
}

function catalogModels(catalog) {
  if (Array.isArray(catalog)) return catalog;
  return Array.isArray(catalog?.models) ? catalog.models : [];
}

function validateModel(record, catalog) {
  if (!record.model || !record.reasoningEffort) {
    throw new PackageConfigError(
      "PACKAGE_ENABLE_INVALID",
      "Auto-Cut package requires a model and reasoning effort before enabling",
    );
  }
  if (!catalog) {
    throw new PackageConfigError(
      "PACKAGE_MODEL_CATALOG_UNAVAILABLE",
      "Codex model catalog is unavailable",
      undefined,
      503,
    );
  }
  const model = catalogModels(catalog).find((candidate) => (
    candidate?.slug === record.model || candidate?.id === record.model
  ));
  if (!model) {
    throw new PackageConfigError("PACKAGE_MODEL_UNAVAILABLE", `Model '${record.model}' is not available on this machine`);
  }
  const efforts = Array.isArray(model.supportedReasoningEfforts)
    ? model.supportedReasoningEfforts
    : Array.isArray(model.supported_reasoning_levels)
      ? model.supported_reasoning_levels.flatMap((entry) => (
        typeof entry === "string" ? [entry] : typeof entry?.effort === "string" ? [entry.effort] : []
      ))
      : [];
  if (!efforts.includes(record.reasoningEffort)) {
    throw new PackageConfigError(
      "PACKAGE_MODEL_UNAVAILABLE",
      `Reasoning effort '${record.reasoningEffort}' is not supported by model '${record.model}'`,
    );
  }
}

// The edit package (document_edit_zip) makes its AI calls through the relay in use, not through
// Codex's catalog: any model the relay offers can be chosen, and these efforts are passed on.
export const EDIT_PACKAGE_REASONING_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"]);

function validateRelayModel(record, relay) {
  if (!record.model || !record.reasoningEffort) {
    throw new PackageConfigError(
      "PACKAGE_ENABLE_INVALID",
      "Auto-Cut package requires a model and reasoning effort before enabling",
    );
  }
  if (!EDIT_PACKAGE_REASONING_EFFORTS.includes(record.reasoningEffort)) {
    throw new PackageConfigError("PACKAGE_MODEL_UNAVAILABLE", `Reasoning effort '${record.reasoningEffort}' is not supported`);
  }
  // A relay that does not list its models is not a reason to refuse: the run checks again.
  if (relay?.ok && Array.isArray(relay.models) && !relay.models.includes(record.model)) {
    const where = relay.provider ? `“${relay.provider}”` : "";
    throw new PackageConfigError("PACKAGE_MODEL_UNAVAILABLE", `当前中转站${where}没有模型 '${record.model}'`);
  }
}

async function assertDirectory(value, code, field) {
  if (!value || !path.isAbsolute(value)) throw new PackageConfigError(code, `${field} must be an absolute directory`);
  try {
    if (!(await stat(value)).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new PackageConfigError(code, `${field} is unavailable`);
  }
}

async function assertSafeRegistryPath(filename) {
  if (!filename) return;
  try {
    const info = await lstat(filename);
    if (info.isSymbolicLink() || info.nlink > 1) {
      throw new PackageConfigError("PACKAGE_REGISTRY_UNSAFE", "Package registry must be a single-link regular file");
    }
    if (!info.isFile()) throw new PackageConfigError("PACKAGE_REGISTRY_UNSAFE", "Package registry must be a regular file");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
}

export function createFeishuPackageStore({
  filename,
  packages,
  now = nowIso,
  listReferences = async () => [],
  modelCatalog = null,
  getModelCatalog = null,
  validateVmPackage = null,
} = {}) {
  let inline = packages === undefined ? null : normalizeFeishuPackages(packages, { now });
  let mutationQueue = mutationQueueFor(filename);

  async function assertRegistryExecutable(record) {
    if (record.workflowTemplate?.id !== "vm_pmo_review_video") return assertExecutablePackageWorkflow(record);
    // This callback belongs to the local host, never to a cell, request body or package manifest.
    const actual = await resolvePackageWorkflowFromWorkspace(record);
    if (!workflowTemplatesEqual(actual.workflowTemplate, record.workflowTemplate)) {
      throw new PackageWorkflowError("PACKAGE_WORKFLOW_MISMATCH");
    }
    if (typeof validateVmPackage !== "function" || await validateVmPackage(clone(record)) !== true) {
      throw new PackageWorkflowError("PACKAGE_WORKFLOW_NOT_READY");
    }
  }

  async function readCatalog() {
    if (inline !== null) return clone(inline);
    if (!filename) return {};
    await assertSafeRegistryPath(filename);
    try {
      return normalizeFeishuPackages(JSON.parse(await readFile(filename, "utf8")), { now });
    } catch (error) {
      if (error?.code === "ENOENT") return {};
      if (error instanceof SyntaxError) {
        throw new PackageConfigError("PACKAGE_REGISTRY_INVALID", "Package registry is malformed", undefined, 503);
      }
      throw error;
    }
  }

  async function persistCatalog(next) {
    const normalized = normalizeFeishuPackages({ version: REGISTRY_VERSION, packages: next }, { now });
    if (inline !== null) {
      inline = normalized;
      return clone(normalized);
    }
    if (!filename) throw new PackageConfigError("PACKAGE_REGISTRY_UNAVAILABLE", "Package registry path is not configured", undefined, 503);
    await assertSafeRegistryPath(filename);
    await mkdir(path.dirname(filename), { recursive: true });
    const temporaryPath = `${filename}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify({ version: REGISTRY_VERSION, packages: normalized }, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporaryPath, 0o600);
    await rename(temporaryPath, filename);
    await chmod(filename, 0o600);
    return clone(normalized);
  }

  function enqueueMutation(operation) {
    if (filename) return enqueueRegistryMutation(filename, operation);
    const result = mutationQueue.catch(() => {}).then(operation);
    mutationQueue = result.catch(() => {});
    return result;
  }

  async function current(alias) {
    const catalog = await readCatalog();
    const normalizedAlias = packageAlias(alias);
    return {
      catalog,
      alias: normalizedAlias,
      record: Object.hasOwn(catalog, normalizedAlias) ? catalog[normalizedAlias] : null,
    };
  }

  function assertRevision(record, expectedRevision) {
    if (expectedRevision === undefined || expectedRevision === null) {
      throw new PackageConfigError("PACKAGE_REVISION_REQUIRED", "Package revision is required for this mutation");
    }
    if (expectedRevision !== record.revision) {
      throw new PackageConfigError(
        "PACKAGE_REVISION_CONFLICT",
        `Package '${record.alias}' has changed; reload it before saving`,
        { expectedRevision, actualRevision: record.revision },
      );
    }
  }

  function saveDraft(input, expectedRevision = undefined, patch = undefined) {
    let originalAlias = null;
    let changes = input;
    if (typeof input === "string") {
      originalAlias = packageAlias(input);
      if (patch !== undefined) {
        changes = expectedRevision;
        expectedRevision = patch;
      } else {
        changes = expectedRevision;
        expectedRevision = changes?.expectedRevision;
      }
    }
    changes = plainObject(changes, "package");
    const aliasFromChanges = changes.alias === undefined ? originalAlias : packageAlias(changes.alias);
    if (!aliasFromChanges) throw new PackageConfigError("PACKAGE_INVALID", "package alias is required", undefined, 400);
    return enqueueMutation(async () => {
      assertDraftFields(changes);
      const catalog = await readCatalog();
    const lookupAlias = originalAlias ?? aliasFromChanges;
    const existing = Object.hasOwn(catalog, lookupAlias) ? catalog[lookupAlias] : null;
    if (existing && !originalAlias && expectedRevision === undefined && changes.expectedRevision === undefined) {
      throw new PackageConfigError("PACKAGE_ALIAS_EXISTS", `Package alias '${aliasFromChanges}' already exists`);
    }
    if (existing) assertRevision(existing, expectedRevision ?? changes.expectedRevision);
    if (existing && originalAlias && aliasFromChanges !== existing.alias) {
      throw new PackageConfigError("PACKAGE_IDENTITY_IMMUTABLE", `Package '${existing.alias}' routing identity cannot be changed`);
    }
    if (existing && originalAlias && changes.projectId !== undefined
      && requireText(changes.projectId, "package projectId") !== existing.projectId) {
      throw new PackageConfigError("PACKAGE_IDENTITY_IMMUTABLE", `Package '${existing.alias}' routing identity cannot be changed`);
    }
    if (existing && originalAlias && changes.name !== undefined
      && requireText(changes.name, "package name") !== existing.name) {
      throw new PackageConfigError("PACKAGE_IDENTITY_IMMUTABLE", `Package '${existing.alias}' routing identity cannot be changed`);
    }
    if (!existing && Object.hasOwn(catalog, aliasFromChanges)) {
      throw new PackageConfigError("PACKAGE_ALIAS_EXISTS", `Package alias '${aliasFromChanges}' already exists`);
    }
    const base = existing ?? { alias: aliasFromChanges, name: aliasFromChanges, projectId: aliasFromChanges, state: "draft" };
    const record = normalizeRecord(aliasFromChanges, { ...base, ...changes, alias: aliasFromChanges }, { now, legacy: false });
    if (existing && !workflowTemplatesEqual(existing.workflowTemplate, record.workflowTemplate)) {
      throw new PackageConfigError("PACKAGE_IDENTITY_IMMUTABLE", "Package workflow identity cannot be changed; register a new alias", undefined, 409);
    }
    const workflow = await resolvePackageWorkflowFromWorkspace(record);
    if (existing && !workflowTemplatesEqual(existing.workflowTemplate, workflow.workflowTemplate)) {
      throw new PackageConfigError("PACKAGE_IDENTITY_IMMUTABLE", "Package workflow identity cannot be changed; register a new alias", undefined, 409);
    }
    if (workflow.declared) record.workflowTemplate = workflow.workflowTemplate;
    if (record.state === "enabled") await assertRegistryExecutable(record);
    if (record.zipOutputMode === "custom") {
      record.zipSourceDirectory = await validateCustomZipOutputDirectory(record.zipSourceDirectory);
    }
    if (existing && originalAlias && aliasFromChanges !== originalAlias) delete catalog[originalAlias];
    if (existing && record.alias !== existing.alias && Object.hasOwn(catalog, record.alias)) {
      throw new PackageConfigError("PACKAGE_ALIAS_EXISTS", `Package alias '${record.alias}' already exists`);
    }
    record.revision = (existing?.revision ?? 0) + 1;
    record.updatedAt = now();
    catalog[record.alias] = record;
      return (await persistCatalog(catalog))[record.alias];
    });
  }

  function enable(alias, expectedRevision, options = {}) {
    return enqueueMutation(async () => {
    const currentValue = await current(alias);
    if (!currentValue.record) throw new PackageConfigError("PACKAGE_NOT_FOUND", `Package '${alias}' does not exist`, undefined, 404);
    assertRevision(currentValue.record, expectedRevision);
    const record = clone(currentValue.record);
    await assertRegistryExecutable(record);
    await assertDirectory(record.workspacePath, "PACKAGE_ENABLE_INVALID", "workspacePath");
    if (!record.prompt) throw new PackageConfigError("PACKAGE_ENABLE_INVALID", "prompt is required before enabling");
    if (!Number.isSafeInteger(record.maxConcurrent) || record.maxConcurrent <= 0) throw new PackageConfigError("PACKAGE_ENABLE_INVALID", "maxConcurrent must be a positive integer");
    if (record.zipOutputMode === "custom") {
      record.zipSourceDirectory = await validateCustomZipOutputDirectory(record.zipSourceDirectory);
    } else if (record.zipSourceDirectory) {
      await assertDirectory(record.zipSourceDirectory, "PACKAGE_ENABLE_INVALID", "zipSourceDirectory");
    }
    const templateId = record.workflowTemplate?.id;
    if (templateId === "document_edit_zip") {
      validateRelayModel(record, typeof options.getRelayModels === "function"
        ? await options.getRelayModels(record.aiProviderId ?? null) : null);
    } else if (templateId !== "vm_pmo_review_video") {
      const catalog = options.modelCatalog ?? (typeof options.getModelCatalog === "function"
        ? await options.getModelCatalog(record.workspacePath)
        : typeof getModelCatalog === "function" ? await getModelCatalog(record.workspacePath) : modelCatalog);
      validateModel(record, catalog);
    }
    record.state = "enabled";
    record.revision += 1;
    record.updatedAt = now();
    currentValue.catalog[record.alias] = record;
    return (await persistCatalog(currentValue.catalog))[record.alias];
    });
  }

  function disable(alias, expectedRevision) {
    return enqueueMutation(async () => {
    const currentValue = await current(alias);
    if (!currentValue.record) throw new PackageConfigError("PACKAGE_NOT_FOUND", `Package '${alias}' does not exist`, undefined, 404);
    assertRevision(currentValue.record, expectedRevision);
    const record = { ...currentValue.record, state: "disabled", revision: currentValue.record.revision + 1, updatedAt: now() };
    currentValue.catalog[record.alias] = record;
    return (await persistCatalog(currentValue.catalog))[record.alias];
    });
  }

  function remove(alias, expectedRevision = undefined) {
    return enqueueMutation(async () => {
    const currentValue = await current(alias);
    if (!currentValue.record) throw new PackageConfigError("PACKAGE_NOT_FOUND", `Package '${alias}' does not exist`, undefined, 404);
    assertRevision(currentValue.record, expectedRevision);
    const references = await listReferences(currentValue.alias);
    if (Array.isArray(references) && references.length > 0) {
      throw new PackageConfigError("PACKAGE_IN_USE", `Package '${currentValue.alias}' is still referenced`, { references: clone(references) });
    }
    delete currentValue.catalog[currentValue.alias];
    await persistCatalog(currentValue.catalog);
    return clone(currentValue.record);
    });
  }

  // Keep validation and the dependent task mutation in the same queue as
  // remove/disable. A separate get() followed by a restore can race deletion.
  function withEnabledPackageRecord(alias, operation, validateExecutable) {
    return enqueueMutation(async () => {
      const { record } = await current(alias);
      if (!record) {
        throw new PackageConfigError("PACKAGE_NOT_FOUND", "原 Auto-Cut 包已删除，无法恢复任务；请先配置并启用原包");
      }
      if (record.state !== "enabled") {
        throw new PackageConfigError("PACKAGE_DISABLED", "原 Auto-Cut 包尚未启用，无法恢复任务；请先启用原包");
      }
      if (validateExecutable) await assertExecutablePackageWorkflow(record);
      return operation(clone(record));
    });
  }

  function withEnabledPackage(alias, operation) {
    return withEnabledPackageRecord(alias, operation, true);
  }

  function withEnabledPackageForRestore(alias, operation) {
    return withEnabledPackageRecord(alias, operation, false);
  }

  return {
    read: readCatalog,
    async list() { return Object.values(await readCatalog()).map(clone); },
    async get(alias) {
      const result = await current(alias);
      return result.record ? clone(result.record) : null;
    },
    saveDraft,
    enable,
    disable,
    remove,
    withEnabledPackage,
    withEnabledPackageForRestore,
    async references(alias) { return clone(await listReferences(packageAlias(alias))); },
    async snapshot(alias) {
      const result = await current(alias);
      if (!result.record) throw new PackageConfigError("PACKAGE_NOT_FOUND", `Package '${alias}' does not exist`, undefined, 404);
      return clone(result.record);
    },
    setInline(value) { inline = normalizeFeishuPackages(value, { now }); },
  };
}
