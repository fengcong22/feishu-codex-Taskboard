/**
 * Per-subject options for the document_edit_zip package (auto-cut-autoedit).
 *
 * A subject stores them as `packageOptions` (camelCase); the run's source manifest carries the
 * same values as `package_options` (snake_case). Only document_edit_zip runs use them; Lite's
 * manifest must never carry the field.
 */
export const EDIT_PACKAGE_TEMPLATE_ID = "document_edit_zip";
export const PACKAGE_OPTION_PRESETS = Object.freeze(["politics-fine", "civics-medium", "english-dub", "general-medium"]);
const SWITCHES = Object.freeze(["selfEdit", "defaultSfx", "bgm"]);
const KEYS = Object.freeze([...SWITCHES, "preset"]);
// Edit intensity. Optional in a subject's options (an unset subject is treated as `中剪` when its
// manifest is built), so older saved subjects stay byte-identical instead of gaining a key.
const STRENGTHS = Object.freeze(["轻剪", "中剪", "精剪"]);
const DEFAULT_STRENGTH = "中剪";
// The six switchable parts of edit intensity. Picking a level fills them in; the subject may then
// adjust any of them. Only sent when the package declares the edit_strength_items input.
const STRENGTH_ITEMS = Object.freeze([
  "pauseCompress", "pauseHold", "disfluency", "noise", "safeFillers", "suggestions",
]);
export const STRENGTH_ITEM_DEFAULTS = Object.freeze({
  "轻剪": Object.freeze({ pauseCompress: true, pauseHold: true, disfluency: true, noise: true, safeFillers: false, suggestions: false }),
  "中剪": Object.freeze({ pauseCompress: true, pauseHold: true, disfluency: true, noise: true, safeFillers: true, suggestions: false }),
  "精剪": Object.freeze({ pauseCompress: true, pauseHold: true, disfluency: true, noise: true, safeFillers: true, suggestions: true }),
});
export const STRENGTH_ITEMS_INPUT = "edit_strength_items";
/** The six switches a level stands for, with every key present. */
export function strengthItemsFor(level) {
  return { ...(STRENGTH_ITEM_DEFAULTS[level] ?? STRENGTH_ITEM_DEFAULTS[DEFAULT_STRENGTH]) };
}
/** The level whose defaults equal these switches, or null when they were adjusted by hand. */
export function strengthLevelOf(strengthItems) {
  if (!strengthItems) return null;
  return Object.keys(STRENGTH_ITEM_DEFAULTS).find((level) =>
    STRENGTH_ITEMS.every((key) => strengthItems[key] === STRENGTH_ITEM_DEFAULTS[level][key])) ?? null;
}
/** An older subject that only names a level gains the six switches that level stands for. */
export function withStrengthItems(packageOptions) {
  if (!packageOptions || typeof packageOptions !== "object" || packageOptions.strengthItems) return packageOptions;
  if (!packageOptions.strength) return packageOptions;
  return { ...packageOptions, strengthItems: strengthItemsFor(packageOptions.strength) };
}
const MANIFEST_KEYS = Object.freeze({ selfEdit: "self_edit", defaultSfx: "default_sfx", bgm: "bgm", preset: "preset" });
// Optional: the screen + camera mode (a lesson is a screen recording and a camera clip, kept on the
// NAS). `screenCamera: true` turns it on; `sourceFolderField` is the PMO field whose value names the
// lesson's folder, found under one of `sourceRoots` (absolute folders typed in by hand). An absent
// or null value is dropped so older subject snapshots stay byte-identical.
const OPTIONAL_KEYS = Object.freeze(["screenCamera", "sourceFolderField", "sourceRoots", "strength", "strengthItems"]);
const FIELD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/u;
const ROOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const MAX_SOURCE_ROOTS = 16;
const MAX_SUBJECT_NAME = 180;

export function absoluteSourcePath(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 && !value.includes("\0")
    && (/^[A-Za-z]:[\\/]/u.test(value) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(value) || value.startsWith("/"));
}

function normalizeSourceFolderField(value) {
  const name = "packageOptions.sourceFolderField";
  if (value === null || value === undefined) return null;
  if (!plainObject(value) || Object.keys(value).some((key) => !["fieldId", "fieldName"].includes(key))
    || typeof value.fieldId !== "string" || !FIELD_ID.test(value.fieldId)
    || typeof value.fieldName !== "string" || !value.fieldName.trim() || value.fieldName.length > 256) {
    throw new PackageOptionsError("INVALID_FIELD", `${name} must be { fieldId, fieldName } or null`, name);
  }
  return { fieldId: value.fieldId, fieldName: value.fieldName.trim() };
}

function normalizeSourceRoots(value) {
  const name = "packageOptions.sourceRoots";
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > MAX_SOURCE_ROOTS) {
    throw new PackageOptionsError("INVALID_FIELD", `${name} must be a list of at most ${MAX_SOURCE_ROOTS} roots`, name);
  }
  const ids = new Set();
  const roots = value.map((root, index) => {
    const where = `${name}[${index}]`;
    const rootPath = typeof root?.path === "string" ? root.path.trim() : root?.path;
    if (!plainObject(root) || Object.keys(root).some((key) => !["id", "path"].includes(key))
      || typeof root.id !== "string" || !ROOT_ID.test(root.id) || !absoluteSourcePath(rootPath)) {
      throw new PackageOptionsError("INVALID_FIELD", `${where} must be { id, path } with an absolute path`, where);
    }
    if (ids.has(root.id)) throw new PackageOptionsError("INVALID_FIELD", `${where}.id is repeated`, `${where}.id`);
    ids.add(root.id);
    return { id: root.id, path: rootPath };
  });
  return roots.length ? roots : null;
}

export class PackageOptionsError extends Error {
  constructor(code, message, path = "packageOptions") {
    super(message);
    this.name = "PackageOptionsError";
    this.code = code;
    this.path = path;
  }
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

export function isEditPackageTemplate(template) {
  return template?.id === EDIT_PACKAGE_TEMPLATE_ID && (template.version ?? 1) === 1;
}

function normalizeStrengthItems(value) {
  const name = "packageOptions.strengthItems";
  if (value === null || value === undefined) return null;
  if (!plainObject(value)) throw new PackageOptionsError("INVALID_FIELD", `${name} must be an object`, name);
  const unknown = Object.keys(value).find((key) => !STRENGTH_ITEMS.includes(key));
  if (unknown) throw new PackageOptionsError("UNKNOWN_FIELD", `${name}.${unknown} is not supported`, `${name}.${unknown}`);
  const result = {};
  for (const key of STRENGTH_ITEMS) {
    const entry = value[key] ?? null;
    if (entry !== null && typeof entry !== "boolean") {
      throw new PackageOptionsError("INVALID_FIELD", `${name}.${key} must be true or false`, `${name}.${key}`);
    }
    result[key] = entry;
  }
  return result;
}

/**
 * Canonical `packageOptions`: all four keys, each a value or null while drafting.
 * `requireComplete` (an enabled subject) demands an explicit true/false per switch and a preset.
 */
export function normalizePackageOptions(value, { requireComplete = false } = {}) {
  if (!plainObject(value)) throw new PackageOptionsError("INVALID_FIELD", "packageOptions must be an object");
  const unknown = Object.keys(value).find((key) => !KEYS.includes(key) && !OPTIONAL_KEYS.includes(key));
  if (unknown) throw new PackageOptionsError("UNKNOWN_FIELD", `packageOptions.${unknown} is not supported`, `packageOptions.${unknown}`);
  const result = {};
  for (const key of SWITCHES) {
    const entry = value[key] ?? null;
    if (entry !== null && typeof entry !== "boolean") {
      throw new PackageOptionsError("INVALID_FIELD", `packageOptions.${key} must be true or false`, `packageOptions.${key}`);
    }
    result[key] = entry;
  }
  const preset = value.preset ?? null;
  if (preset !== null && !PACKAGE_OPTION_PRESETS.includes(preset)) {
    throw new PackageOptionsError("INVALID_FIELD", "packageOptions.preset is not supported", "packageOptions.preset");
  }
  result.preset = preset;
  const strength = value.strength ?? null;
  if (strength !== null && !STRENGTHS.includes(strength)) {
    throw new PackageOptionsError("INVALID_FIELD", "packageOptions.strength is invalid", "packageOptions.strength");
  }
  // An unset strength is left out, so a subject saved before it existed stays as it was.
  if (strength) result.strength = strength;
  // The six parts of the intensity; absent in a subject that has never used them. The store (or
  // the editor) converts an older level-only subject with strengthItemsFor when the package
  // declares the switches, so a package that does not know them never receives the field.
  const strengthItems = normalizeStrengthItems(value.strengthItems);
  if (strengthItems) result.strengthItems = strengthItems;
  const screenCamera = value.screenCamera ?? null;
  if (screenCamera !== null && typeof screenCamera !== "boolean") {
    throw new PackageOptionsError("INVALID_FIELD", "packageOptions.screenCamera must be true or false", "packageOptions.screenCamera");
  }
  if (screenCamera) result.screenCamera = true;
  const sourceFolderField = normalizeSourceFolderField(value.sourceFolderField);
  if (sourceFolderField) result.sourceFolderField = sourceFolderField;
  const sourceRoots = normalizeSourceRoots(value.sourceRoots);
  if (sourceRoots) result.sourceRoots = sourceRoots;
  if (requireComplete) {
    const missing = KEYS.find((key) => result[key] === null);
    if (missing) {
      throw new PackageOptionsError("PACKAGE_OPTIONS_REQUIRED", `packageOptions.${missing} is required before enabling`, `packageOptions.${missing}`);
    }
    // The mode is on: a subject must say where the lessons are before it can run.
    if (result.screenCamera && !result.sourceFolderField) {
      throw new PackageOptionsError("PACKAGE_OPTIONS_REQUIRED", "packageOptions.sourceFolderField is required for the screen + camera mode", "packageOptions.sourceFolderField");
    }
    if (result.screenCamera && !result.sourceRoots) {
      throw new PackageOptionsError("PACKAGE_OPTIONS_REQUIRED", "packageOptions.sourceRoots is required for the screen + camera mode", "packageOptions.sourceRoots");
    }
    if (result.strengthItems) {
      const missingItem = STRENGTH_ITEMS.find((key) => result.strengthItems[key] === null);
      if (missingItem) {
        throw new PackageOptionsError("PACKAGE_OPTIONS_REQUIRED", `packageOptions.strengthItems.${missingItem} is required before enabling`, `packageOptions.strengthItems.${missingItem}`);
      }
    }
  }
  return result;
}

/** The manifest's `package_options` from a subject snapshot's complete `packageOptions`. */
export function manifestPackageOptions(packageOptions, { subjectName } = {}) {
  const options = normalizePackageOptions(packageOptions, { requireComplete: true });
  const result = Object.fromEntries(KEYS.map((key) => [MANIFEST_KEYS[key], options[key]]));
  // The package treats a missing strength as `中剪`; send the default explicitly anyway.
  result.strength = options.strength ?? DEFAULT_STRENGTH;
  // Only sent when the subject has the six switches (a package that declares edit_strength_items).
  if (options.strengthItems) result.strength_items = { ...options.strengthItems };
  // The table name gives autoedit the subject (series still comes from the course name).
  const name = typeof subjectName === "string" ? subjectName.trim() : "";
  if (name && name.length <= MAX_SUBJECT_NAME && !name.includes("\0")) result.subject_name = name;
  return result;
}

/**
 * The subject's screen + camera settings, or null when the mode is off. With the mode on, `field`
 * or `roots` may still be null in a draft; a run then stops with `source_folder_not_configured`.
 */
export function sourceFolderOptions(packageOptions) {
  const options = normalizePackageOptions(packageOptions ?? {}, { requireComplete: false });
  if (!options.screenCamera) return null;
  return { field: options.sourceFolderField ?? null, roots: options.sourceRoots ?? null };
}

/** Validate a manifest's `package_options`: the four required keys, plus optional `strength`. */
export function normalizeManifestPackageOptions(value) {
  if (!plainObject(value)) throw new PackageOptionsError("INVALID_FIELD", "package_options must be an object", "package_options");
  const allowed = [...Object.values(MANIFEST_KEYS), "subject_name", "strength", "strength_items"];
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new PackageOptionsError("UNKNOWN_FIELD", `package_options.${unknown} is unsupported`, `package_options.${unknown}`);
  const result = {};
  for (const key of SWITCHES) {
    const name = MANIFEST_KEYS[key];
    if (typeof value[name] !== "boolean") {
      throw new PackageOptionsError("INVALID_FIELD", `package_options.${name} must be true or false`, `package_options.${name}`);
    }
    result[name] = value[name];
  }
  if (!PACKAGE_OPTION_PRESETS.includes(value.preset)) {
    throw new PackageOptionsError("INVALID_FIELD", "package_options.preset is invalid", "package_options.preset");
  }
  result.preset = value.preset;
  if (Object.hasOwn(value, "strength")) {
    if (!STRENGTHS.includes(value.strength)) {
      throw new PackageOptionsError("INVALID_FIELD", "package_options.strength is invalid", "package_options.strength");
    }
    result.strength = value.strength;
  }
  if (Object.hasOwn(value, "strength_items")) {
    const raw = value.strength_items;
    if (!plainObject(raw)) {
      throw new PackageOptionsError("INVALID_FIELD", "package_options.strength_items must be an object", "package_options.strength_items");
    }
    const unknownItem = Object.keys(raw).find((key) => !STRENGTH_ITEMS.includes(key));
    if (unknownItem) {
      throw new PackageOptionsError("UNKNOWN_FIELD", `package_options.strength_items.${unknownItem} is unsupported`, `package_options.strength_items.${unknownItem}`);
    }
    for (const key of STRENGTH_ITEMS) {
      if (typeof raw[key] !== "boolean") {
        throw new PackageOptionsError("INVALID_FIELD", `package_options.strength_items.${key} must be true or false`, `package_options.strength_items.${key}`);
      }
    }
    result.strength_items = Object.fromEntries(STRENGTH_ITEMS.map((key) => [key, raw[key]]));
  }
  if (Object.hasOwn(value, "subject_name")) {
    const name = value.subject_name;
    if (typeof name !== "string" || !name.trim() || name !== name.trim() || name.length > MAX_SUBJECT_NAME || name.includes("\0")) {
      throw new PackageOptionsError("INVALID_FIELD", "package_options.subject_name is invalid", "package_options.subject_name");
    }
    result.subject_name = name;
  }
  return result;
}
