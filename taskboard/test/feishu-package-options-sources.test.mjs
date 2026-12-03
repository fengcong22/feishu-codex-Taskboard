import assert from "node:assert/strict";
import { test } from "node:test";

import {
  manifestPackageOptions,
  normalizeManifestPackageOptions,
  normalizePackageOptions,
  sourceFolderOptions,
} from "../shared/feishu-package-options.mjs";

const BASE = { selfEdit: true, defaultSfx: false, bgm: false, preset: "general-medium" };
const FIELD = { fieldId: "fld_folder", fieldName: "素材文件夹" };
const ROOTS = [
  { id: "nas-gh2", path: "Z:\\学科实录素材的传输" },
  { id: "nas-gh3", path: "\\\\gh3\\share\\学科实录素材的传输" },
];

test("older options without source settings stay byte-identical", () => {
  assert.deepEqual(normalizePackageOptions(BASE, { requireComplete: true }), BASE);
  assert.deepEqual(normalizePackageOptions({ ...BASE, sourceFolderField: null, sourceRoots: null }), BASE);
  assert.deepEqual(normalizePackageOptions({ ...BASE, sourceRoots: [] }), BASE);
});

test("keeps a source folder field and roots, trimmed", () => {
  const result = normalizePackageOptions({
    ...BASE,
    sourceFolderField: { fieldId: "fld_folder", fieldName: " 素材文件夹 " },
    sourceRoots: [{ id: "nas-gh2", path: " Z:\\学科实录素材的传输 " }, ROOTS[1]],
  }, { requireComplete: true });
  assert.deepEqual(result, { ...BASE, sourceFolderField: FIELD, sourceRoots: ROOTS });
});

test("source settings are never required to enable a subject", () => {
  assert.doesNotThrow(() => normalizePackageOptions({ ...BASE, sourceFolderField: FIELD }, { requireComplete: true }));
});

test("rejects malformed source settings", () => {
  const bad = [
    { sourceFolderField: { fieldId: "fld folder", fieldName: "x" } },
    { sourceFolderField: { fieldId: "fld_folder", fieldName: "" } },
    { sourceFolderField: { fieldId: "fld_folder", fieldName: "x", extra: 1 } },
    { sourceRoots: [{ id: "nas", path: "relative\\path" }] },
    { sourceRoots: [{ id: "bad id", path: "Z:\\a" }] },
    { sourceRoots: [{ id: "nas", path: "Z:\\a" }, { id: "nas", path: "Y:\\b" }] },
    { sourceRoots: "Z:\\a" },
    { sourceRoots: Array.from({ length: 17 }, (_, i) => ({ id: `r${i}`, path: `Z:\\${i}` })) },
  ];
  for (const extra of bad) {
    assert.throws(() => normalizePackageOptions({ ...BASE, ...extra }), { code: "INVALID_FIELD" }, JSON.stringify(extra));
  }
});

test("sourceFolderOptions needs both the field and at least one root", () => {
  assert.equal(sourceFolderOptions(BASE), null);
  assert.equal(sourceFolderOptions({ ...BASE, sourceFolderField: FIELD }), null);
  assert.equal(sourceFolderOptions({ ...BASE, sourceRoots: ROOTS }), null);
  assert.deepEqual(sourceFolderOptions({ ...BASE, sourceFolderField: FIELD, sourceRoots: ROOTS }),
    { field: FIELD, roots: ROOTS });
});

test("manifest options carry the table name but never the source settings", () => {
  const subject = { ...BASE, sourceFolderField: FIELD, sourceRoots: ROOTS };
  assert.deepEqual(manifestPackageOptions(subject),
    { self_edit: true, default_sfx: false, bgm: false, preset: "general-medium" });
  const named = manifestPackageOptions(subject, { subjectName: " 高中化学 " });
  assert.equal(named.subject_name, "高中化学");
  assert.deepEqual(normalizeManifestPackageOptions(named), named);
});

test("manifest subject_name must be a clean non-empty string", () => {
  const base = manifestPackageOptions(BASE);
  for (const subject_name of ["", " 化学", 3, "x".repeat(181)]) {
    assert.throws(() => normalizeManifestPackageOptions({ ...base, subject_name }), { code: "INVALID_FIELD" });
  }
  assert.throws(() => normalizeManifestPackageOptions({ ...base, source_roots: [] }), { code: "UNKNOWN_FIELD" });
});
