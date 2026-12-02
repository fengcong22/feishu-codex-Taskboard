import assert from "node:assert/strict";
import { test } from "node:test";

import { CONTROLLED_CONTEXT_FIELDS, normalizeOptionalSourceFolder } from "../server/feishu-controlled-context.mjs";

test("the controlled context allows an optional source folder", () => {
  assert.ok(CONTROLLED_CONTEXT_FIELDS.includes("sourceFolderValue"));
});

test("source folder text is trimmed, empty means absent, malformed is rejected", () => {
  assert.equal(normalizeOptionalSourceFolder(undefined), undefined);
  assert.equal(normalizeOptionalSourceFolder(""), undefined);
  assert.equal(normalizeOptionalSourceFolder("   "), undefined);
  assert.equal(normalizeOptionalSourceFolder(" Z:\\素材\\化学 "), "Z:\\素材\\化学");
  for (const bad of [3, null, {}, "a\0b", "x".repeat(1025)]) {
    assert.equal(normalizeOptionalSourceFolder(bad), null, String(bad));
  }
});
