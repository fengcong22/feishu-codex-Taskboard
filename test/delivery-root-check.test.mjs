import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkDeliveryRoot } from "../taskboard/server/feishu-course-path.mjs";

test("accepts a folder this computer can write into", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "delivery-root-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = await checkDeliveryRoot(dir);
  assert.equal(result.ok, true);
  assert.equal(result.code, undefined);
  assert.match(result.message, /可以访问/);
  assert.equal(result.folders, 0);
});

test("a missing folder, a file and a relative path each say what is wrong", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "delivery-root-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missing = await checkDeliveryRoot(join(dir, "没有这个目录"));
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "delivery_root_missing");
  assert.match(missing.message, /访问不到/);

  const file = join(dir, "a.txt");
  await writeFile(file, "x");
  const notFolder = await checkDeliveryRoot(file);
  assert.equal(notFolder.ok, false);
  assert.equal(notFolder.code, "delivery_root_not_folder");

  const relative = await checkDeliveryRoot("交付根目录");
  assert.equal(relative.ok, false);
  assert.equal(relative.code, "delivery_root_not_absolute");

  const empty = await checkDeliveryRoot("  ");
  assert.equal(empty.ok, false);
  assert.equal(empty.code, "delivery_root_empty");
});
