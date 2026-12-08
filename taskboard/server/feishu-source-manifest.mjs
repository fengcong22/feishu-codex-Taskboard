import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { isEditPackageTemplate, normalizeManifestPackageOptions } from "../shared/feishu-package-options.mjs";

export const SOURCE_MANIFEST_SCHEMA_VERSION = 1;
const STAGE_IDS = new Set(["initial", "first_review", "final_review"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*(?::[A-Za-z0-9][A-Za-z0-9_-]*)*$/u;

function error(message, code = "INVALID_SOURCE_MANIFEST") {
  const result = new Error(`SOURCE_MANIFEST_INVALID: ${message}`);
  result.code = code;
  return result;
}

function object(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw error(`${name} must be an object`);
  return value;
}

function text(value, name, { max = 4096 } = {}) {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0") || value.length > max) {
    throw error(`${name} is invalid`);
  }
  return value.trim();
}

function id(value, name) {
  const result = text(value, name, { max: 256 });
  if (!ID.test(result)) throw error(`${name} is invalid`);
  return result;
}

function eventId(value) {
  const result = text(value, "binding.event_id", { max: 256 });
  // Bridge suffixes watched fields and batch identities; preserve their separators.
  if (!EVENT_ID.test(result)) throw error("binding.event_id is invalid");
  return result;
}

function assertAllowed(value, allowed, name) {
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) throw error(`${name}.${unknown} is unsupported`, "SOURCE_MANIFEST_FIELD_UNSUPPORTED");
}

function validateUrl(value) {
  const raw = text(value, "document.url", { max: 2048 });
  let parsed;
  try { parsed = new URL(raw); } catch { throw error("document.url is invalid"); }
  const canonicalUrl = parsed.toString();
  if (
    canonicalUrl !== raw
    || parsed.protocol !== "https:"
    || !(parsed.hostname === "feishu.cn" || parsed.hostname.endsWith(".feishu.cn"))
    || !/^\/(?:docx|wiki)\/[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(parsed.pathname)
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw error("document.url must be an HTTPS Feishu Docx or Wiki URL");
  }
  return canonicalUrl;
}

const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/u;

function absolutePath(value, name) {
  const result = text(value, name, { max: 1024 });
  if (!ABSOLUTE_PATH.test(result)) throw error(`${name} must be an absolute path`);
  return result;
}

function normalizeSource(value, name, { allowBase = true, allowFolder = false, record = null,
  allowVm = false } = {}) {
  const source = object(value, name);
  assertAllowed(source, new Set(["kind", "anchor_text", "field_id", "base_token", "table_id", "record_id",
    ...(allowFolder ? ["root_id", "root_path", "resolved_path"] : []),
    ...(allowVm ? ["vmid", "sha256", "bytes", "duration_ms", "receipt"] : [])]), name);
  const kind = text(source.kind, `${name}.kind`, { max: 64 });
  if (kind === "folder" && allowFolder) {
    assertAllowed(source, new Set(["kind", "field_id", "root_id", "root_path", "resolved_path"]), name);
    return {
      kind,
      field_id: id(source.field_id, `${name}.field_id`),
      root_id: id(source.root_id, `${name}.root_id`),
      root_path: absolutePath(source.root_path, `${name}.root_path`),
      resolved_path: absolutePath(source.resolved_path, `${name}.resolved_path`),
    };
  }
  if (kind === "vm" && allowVm) {
    // An already finished video Taskboard fetched from VM: the receipt is this computer's file,
    // and the digest, bytes and length are checked again by the package against the video.
    assertAllowed(source, new Set(["kind", "vmid", "sha256", "bytes", "duration_ms", "receipt"]), name);
    const vmid = text(source.vmid, `${name}.vmid`, { max: 24 });
    if (!/^[a-f0-9]{24}$/u.test(vmid)) throw error(`${name}.vmid is invalid`);
    const sha256 = text(source.sha256, `${name}.sha256`, { max: 64 });
    if (!/^[a-f0-9]{64}$/u.test(sha256)) throw error(`${name}.sha256 is invalid`);
    for (const key of ["bytes", "duration_ms"]) {
      if (!Number.isSafeInteger(source[key]) || source[key] <= 0) throw error(`${name}.${key} is invalid`);
    }
    return {
      kind,
      vmid,
      sha256,
      bytes: source.bytes,
      duration_ms: source.duration_ms,
      receipt: absolutePath(source.receipt, `${name}.receipt`),
    };
  }
  if (kind === "docx_section") {
    return { kind, anchor_text: text(source.anchor_text, `${name}.anchor_text`, { max: 512 }) };
  }
  if (kind === "base_attachment" && allowBase) {
    const identity = record ?? {};
    return {
      kind,
      base_token: id(source.base_token ?? identity.base_token, `${name}.base_token`),
      table_id: id(source.table_id ?? identity.table_id, `${name}.table_id`),
      record_id: id(source.record_id ?? identity.record_id, `${name}.record_id`),
      field_id: id(source.field_id, `${name}.field_id`),
    };
  }
  throw error(`${name}.kind is invalid`);
}

/** An autoedit initial draft may read no review comments; the stage is checked once bound. */
function reviewSource(value, { allowNone }) {
  if (allowNone && value && typeof value === "object" && !Array.isArray(value) && value.kind === "none") {
    assertAllowed(value, new Set(["kind"]), "sources.review");
    return { kind: "none" };
  }
  return normalizeSource(value, "sources.review", { allowBase: false });
}

function normalizeBinding(value) {
  const binding = object(value, "binding");
  assertAllowed(binding, new Set(["task_id", "run_id", "subject_key", "config_version", "stage_id", "event_id"]), "binding");
  const configVersion = binding.config_version;
  if (!Number.isSafeInteger(configVersion) || configVersion < 1) throw error("binding.config_version is invalid");
  const stageId = text(binding.stage_id, "binding.stage_id", { max: 64 });
  if (!STAGE_IDS.has(stageId)) throw error("binding.stage_id is invalid");
  const subjectKey = text(binding.subject_key, "binding.subject_key", { max: 513 });
  if (!subjectKey.includes(":") || subjectKey.includes("\0")) throw error("binding.subject_key is invalid");
  return {
    task_id: id(binding.task_id, "binding.task_id"),
    run_id: id(binding.run_id, "binding.run_id"),
    subject_key: subjectKey,
    config_version: configVersion,
    stage_id: stageId,
    event_id: eventId(binding.event_id),
  };
}

function rejectExecutableKeys(value, name = "manifest") {
  object(value, name);
  for (const key of Object.keys(value)) {
    // Opaque Base identifiers such as `base_token` are part of the manifest
    // contract. Reject only fields that carry a path, executable instruction,
    // or an actual credential rather than matching every key containing
    // "token".
    if (/(?:^|_)(?:access|refresh|id|api)_?token$|(?:secret|credential|password|command|prompt|shell|executable|local_path|output_path|working_directory)/iu.test(key)) {
      throw error(`${name}.${key} is unsupported`, "SOURCE_MANIFEST_FIELD_UNSUPPORTED");
    }
    const child = value[key];
    if (child && typeof child === "object") {
      if (Array.isArray(child)) child.forEach((entry, index) => entry && typeof entry === "object" && rejectExecutableKeys(entry, `${name}.${key}[${index}]`));
      else rejectExecutableKeys(child, `${name}.${key}`);
    }
  }
}

/** Stable JSON serialization used for run identity and report validation. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

export function canonicalSha256(value) {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function manifestValue(value) {
  // Accept the result wrapper returned by createSourceManifest as well as a
  // raw normalized manifest, so callers can pass either representation.
  return value && typeof value === "object" && value.manifest
    && typeof value.manifest === "object" ? value.manifest : value;
}

export function canonicalSourceManifestJson(value, options = {}) {
  return canonicalJson(normalizeSourceManifest(manifestValue(value), options));
}

export function sourceManifestSha256(value, options = {}) {
  return createHash("sha256")
    .update(canonicalSourceManifestJson(value, options), "utf8")
    .digest("hex");
}

/**
 * `workflowTemplate` is the run's frozen package template. Only document_edit_zip accepts the
 * top-level `package_options`; any other template (Lite) rejects it like any unknown field.
 */
export function normalizeSourceManifest(value, { workflowTemplate } = {}) {
  const input = object(value, "source manifest");
  rejectExecutableKeys(input);
  const packageOptionsAllowed = isEditPackageTemplate(workflowTemplate);
  assertAllowed(input, new Set(["schema_version", "binding", "record", "document", "sources",
    ...(packageOptionsAllowed ? ["package_options"] : []),
    ...(packageOptionsAllowed ? ["initial_trigger"] : [])]), "manifest");
  if (input.schema_version !== undefined && input.schema_version !== SOURCE_MANIFEST_SCHEMA_VERSION) {
    throw error(`schema_version must be ${SOURCE_MANIFEST_SCHEMA_VERSION}`, "SOURCE_MANIFEST_SCHEMA_UNSUPPORTED");
  }
  const document = object(input.document, "document");
  // Only an autoedit manifest may name the heading the round is written back under.
  assertAllowed(document, new Set(["field_id", "url",
    ...(packageOptionsAllowed ? ["writeback_anchor_text", "writeback_insert_after_text"] : [])]), "document");
  if (document.writeback_insert_after_text !== undefined && document.writeback_anchor_text === undefined) {
    throw error("document.writeback_insert_after_text requires document.writeback_anchor_text");
  }
  const sources = object(input.sources, "sources");
  assertAllowed(sources, new Set(["video", "review", "audio"]), "sources");
  const record = input.record === undefined
    ? null
    : (() => {
        const value = object(input.record, "record");
        assertAllowed(value, new Set(["base_token", "table_id", "record_id"]), "record");
        return {
          base_token: id(value.base_token, "record.base_token"),
          table_id: id(value.table_id, "record.table_id"),
          record_id: id(value.record_id, "record.record_id"),
        };
      })();
  const normalized = {
    schema_version: SOURCE_MANIFEST_SCHEMA_VERSION,
    binding: normalizeBinding(input.binding),
    ...(record === null ? {} : { record }),
    document: {
      field_id: id(document.field_id, "document.field_id"),
      url: validateUrl(document.url),
      ...(document.writeback_anchor_text === undefined ? {} : {
        writeback_anchor_text: text(document.writeback_anchor_text, "document.writeback_anchor_text", { max: 512 }),
      }),
      ...(document.writeback_insert_after_text === undefined ? {} : {
        writeback_insert_after_text: text(document.writeback_insert_after_text, "document.writeback_insert_after_text", { max: 512 }),
      }),
    },
    sources: {
      // Only an autoedit manifest may name a source folder or a VM video; Lite keeps its two kinds.
      video: normalizeSource(sources.video, "sources.video",
        { record, allowFolder: packageOptionsAllowed, allowVm: packageOptionsAllowed }),
      review: reviewSource(sources.review, { allowNone: packageOptionsAllowed }),
      audio: null,
    },
  };
  const audio = object(sources.audio, "sources.audio");
  assertAllowed(audio, new Set(["mode", "duration_tolerance_seconds", "source"]), "sources.audio");
  const mode = text(audio.mode, "sources.audio.mode", { max: 64 });
  if (mode === "video_original") {
    normalized.sources.audio = { mode };
  } else if (mode === "replace_original") {
    const tolerance = audio.duration_tolerance_seconds ?? 3;
    if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance <= 0) {
      throw error("sources.audio.duration_tolerance_seconds must be positive");
    }
    normalized.sources.audio = {
      mode,
      duration_tolerance_seconds: tolerance,
      source: normalizeSource(audio.source, "sources.audio.source", { record }),
    };
  } else {
    throw error("sources.audio.mode is invalid");
  }
  if (input.package_options !== undefined) {
    try { normalized.package_options = normalizeManifestPackageOptions(input.package_options); }
    catch (cause) { throw error(`${cause.path ?? "package_options"} is invalid`); }
  }
  if (normalized.sources.review.kind === "none" && normalized.binding.stage_id !== "initial") {
    throw error("sources.review kind 'none' is only valid on the initial stage");
  }
  if (input.initial_trigger !== undefined) {
    // Only the edit template's initial stage may carry the redo/revise trigger
    // marker; every other stage or template rejects it like an unknown field.
    if (normalized.binding.stage_id !== "initial") {
      throw error("initial_trigger is only valid on the initial stage");
    }
    const trigger = text(input.initial_trigger, "initial_trigger", { max: 16 });
    if (trigger !== "redo" && trigger !== "revise") {
      throw error("initial_trigger must be 'redo' or 'revise'");
    }
    normalized.initial_trigger = trigger;
  }
  return normalized;
}

export function createSourceManifest(value, options = {}) {
  const manifest = normalizeSourceManifest(value, options);
  return {
    schema_version: SOURCE_MANIFEST_SCHEMA_VERSION,
    manifest,
    sha256: canonicalSha256(manifest),
  };
}

export async function writeSourceManifest(filename, value, options = {}) {
  const created = createSourceManifest(value, options);
  const target = path.resolve(filename);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(created.manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, target);
  } catch (error) {
    try { await rename(temporary, `${target}.${Date.now()}.tmp`); } catch {}
    throw error;
  }
  return { ...created, path: target };
}

export async function readSourceManifest(filename, options = {}) {
  const target = path.resolve(filename);
  const parsed = JSON.parse(await readFile(target, "utf8"));
  const created = createSourceManifest(parsed, options);
  return { ...created, path: target };
}
