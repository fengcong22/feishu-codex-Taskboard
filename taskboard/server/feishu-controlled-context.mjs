export const CONTROLLED_CONTEXT_FIELDS = Object.freeze([
  "documentLinks",
  "namingDisplayValue",
  "namingValueUnique",
  "courseName",
  "sourceFolderValue",
]);

const INVALID_COURSE_NAME_CHARACTER = /[<>:"/\\|?*\p{Cc}]/u;

export function isSafeCourseName(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 180
    && value !== "."
    && value !== ".."
    && !value.endsWith(".")
    && !value.endsWith(" ")
    && !INVALID_COURSE_NAME_CHARACTER.test(value);
}

/**
 * Older Bridge payloads represent an unavailable optional value as an empty
 * string. Normalize that sentinel away before persisting or using it.
 */
export function normalizeOptionalCourseName(value) {
  if (value === undefined || value === "") return undefined;
  return isSafeCourseName(value) ? value : null;
}

/**
 * The lesson's source folder as typed in the PMO field: opaque text, never resolved here (the run
 * inputs check it against the subject's source roots). Absent or empty means not given; null means
 * invalid.
 */
export function normalizeOptionalSourceFolder(value) {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || value.length > 1024 || value.includes("\0")) return null;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
