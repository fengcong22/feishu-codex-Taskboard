import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { checkSourceRoot, findLessonFolder, lessonFolderName } from "../server/feishu-source-folder.mjs";

async function tree(t) {
  const top = await mkdtemp(path.join(os.tmpdir(), "taskboard-source-root-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  await mkdir(path.join(top, "a", "课1"), { recursive: true });
  await mkdir(path.join(top, "b"), { recursive: true });
  await writeFile(path.join(top, "file.txt"), "x");
  return top;
}

test("checkSourceRoot reports reachable, missing, relative and file paths", async (t) => {
  const top = await tree(t);
  const ok = await checkSourceRoot(`  ${top}  `);
  assert.equal(ok.ok, true);
  assert.equal(ok.entries, 2);
  assert.equal(ok.realPath, await realpath(top));
  assert.equal((await checkSourceRoot(path.join(top, "nope"))).code, "source_root_missing");
  assert.equal((await checkSourceRoot("relative\dir")).code, "source_root_not_absolute");
  assert.equal((await checkSourceRoot("")).code, "source_root_not_absolute");
  assert.equal((await checkSourceRoot(path.join(top, "file.txt"))).code, "source_root_not_folder");
});

test("findLessonFolder searches several roots and skips unreachable ones", async (t) => {
  const top = await tree(t);
  const found = await findLessonFolder({
    roots: [{ id: "gone", path: path.join(top, "gone") }, { id: "nas-1", path: top }], rawName: "课1",
  });
  assert.equal(found.root.id, "nas-1");
  assert.equal(found.resolvedPath, await realpath(path.join(top, "a", "课1")));
  await assert.rejects(findLessonFolder({ roots: [{ id: "gone", path: path.join(top, "gone") }], rawName: "课1" }),
    (error) => error.code === "source_folder_missing" && error.message.includes("访问不到"));
  await assert.rejects(findLessonFolder({ roots: [], rawName: "课1" }), { code: "source_folder_not_configured" });
});

test("lessonFolderName trims and unquotes, and rejects paths", () => {
  assert.equal(lessonFolderName(' "课1" '), "课1");
  assert.equal(lessonFolderName(null), "");
  assert.throws(() => lessonFolderName("a/b"), { code: "source_folder_name_invalid" });
  assert.throws(() => lessonFolderName("Z:课"), { code: "source_folder_name_invalid" });
});
