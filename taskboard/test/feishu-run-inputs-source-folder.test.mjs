import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { prepareFeishuRunInputs } from "../server/feishu-run-inputs.mjs";
import { normalizeSourceManifest } from "../server/feishu-source-manifest.mjs";

const EDIT_TEMPLATE = { id: "document_edit_zip", version: 1 };
const BASE_OPTIONS = { selfEdit: true, defaultSfx: false, bgm: false, preset: "general-medium" };
const FIELD = { fieldId: "fld_folder", fieldName: "素材文件夹" };

async function fixture(t) {
  const top = await mkdtemp(path.join(os.tmpdir(), "taskboard-source-folder-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const dirs = {
    dataDirectory: path.join(top, "data"),
    packageRoot: path.join(top, "package"),
    root: path.join(top, "nas", "学科实录素材的传输"),
    lesson: path.join(top, "nas", "学科实录素材的传输", "高中化学", "侯氏制碱法"),
    outside: path.join(top, "elsewhere", "侯氏制碱法"),
  };
  await Promise.all([dirs.dataDirectory, dirs.packageRoot, dirs.lesson, dirs.outside].map((d) => mkdir(d, { recursive: true })));
  return dirs;
}

function input(dirs, { packageOptions, sourceFolderValue, workflowTemplate = EDIT_TEMPLATE, runId = "run-1" } = {}) {
  return {
    dataDirectory: dirs.dataDirectory,
    task: { id: "task-1" },
    run: { runId, attempt: 1 },
    origin: {
      subjectKey: "bas_demo:tbl_chem", configVersion: 3, stageId: "initial", eventId: "evt-1",
      baseToken: "bas_demo", tableId: "tbl_chem", recordId: "rec-1",
    },
    subjectVersion: {
      tableName: "高中化学",
      documentField: { fieldId: "fld_document" },
      ...(packageOptions === undefined ? {} : { packageOptions }),
      stages: {
        initial: {
          nameSuffix: "_初稿",
          videoSource: { kind: "docx_section", anchorText: "录屏" },
          reviewSource: { kind: "docx_section", anchorText: "修改意见" },
          audio: { mode: "video_original" },
          artifactTargetPath: null,
        },
      },
    },
    packageSnapshot: { zipSourceDirectory: dirs.packageRoot, workflowTemplate },
    controlledContext: {
      documentLinks: ["https://guanghe.feishu.cn/docx/opaque"],
      namingDisplayValue: "侯氏制碱法",
      namingValueUnique: true,
      ...(sourceFolderValue === undefined ? {} : { sourceFolderValue }),
    },
  };
}

const configured = (dirs) => ({ ...BASE_OPTIONS, sourceFolderField: FIELD, sourceRoots: [{ id: "nas-gh2", path: dirs.root }] });

async function manifestOf(result) {
  return JSON.parse(await readFile(result.manifestPath, "utf8"));
}

test("a folder inside a source root becomes the run's folder source", async (t) => {
  const dirs = await fixture(t);
  const result = await prepareFeishuRunInputs(input(dirs, { packageOptions: configured(dirs), sourceFolderValue: `"${dirs.lesson}"` }));
  const manifest = await manifestOf(result);
  assert.deepEqual(manifest.sources.video, {
    kind: "folder", field_id: "fld_folder", root_id: "nas-gh2", root_path: dirs.root,
    resolved_path: await realpath(dirs.lesson),
  });
  assert.equal(manifest.package_options.subject_name, "高中化学");
  assert.equal(Object.hasOwn(manifest.package_options, "source_roots"), false);
  assert.deepEqual(normalizeSourceManifest(manifest, { workflowTemplate: EDIT_TEMPLATE }), manifest);
});

test("a record without a folder keeps the stage's configured source", async (t) => {
  const dirs = await fixture(t);
  for (const [k, sourceFolderValue] of [undefined, "", "  "].entries()) {
    const result = await prepareFeishuRunInputs(input(dirs, { packageOptions: configured(dirs), sourceFolderValue, runId: `run-${k}` }));
    assert.deepEqual((await manifestOf(result)).sources.video, { kind: "docx_section", anchor_text: "录屏" });
  }
});

test("a folder outside every root, the root itself, or a missing folder is blocked", async (t) => {
  const dirs = await fixture(t);
  const cases = [
    [dirs.outside, "source_folder_outside_root"],
    [dirs.root, "source_folder_outside_root"],
    [path.join(dirs.root, "..", "..", "elsewhere", "侯氏制碱法"), "source_folder_outside_root"],
    [path.join(dirs.root, "不存在"), "source_folder_missing"],
    ["高中化学\\侯氏制碱法", "source_folder_missing"],
  ];
  for (const [k, [value, code]] of cases.entries()) {
    await assert.rejects(prepareFeishuRunInputs(input(dirs, { packageOptions: configured(dirs), sourceFolderValue: value, runId: `run-${k}` })),
      { code }, value);
  }
});

test("a configured field without roots blocks a record that gives a folder", async (t) => {
  const dirs = await fixture(t);
  await assert.rejects(prepareFeishuRunInputs(input(dirs, {
    packageOptions: { ...BASE_OPTIONS, sourceFolderField: FIELD }, sourceFolderValue: dirs.lesson,
  })), { code: "source_folder_not_configured" });
});

test("without the folder field a stray folder value is ignored", async (t) => {
  const dirs = await fixture(t);
  const result = await prepareFeishuRunInputs(input(dirs, { packageOptions: BASE_OPTIONS, sourceFolderValue: dirs.lesson }));
  assert.deepEqual((await manifestOf(result)).sources.video, { kind: "docx_section", anchor_text: "录屏" });
});

test("a Lite manifest never names a folder source", async (t) => {
  const dirs = await fixture(t);
  // Passing workflowTemplate: undefined would hit input()'s default (EDIT); drop the key instead
  // so the package snapshot really has no template, which means the Lite (legacy) workflow.
  const request = input(dirs, { packageOptions: configured(dirs), sourceFolderValue: dirs.lesson });
  delete request.packageSnapshot.workflowTemplate;
  const result = await prepareFeishuRunInputs(request);
  const manifest = await manifestOf(result);
  assert.deepEqual(manifest.sources.video, { kind: "docx_section", anchor_text: "录屏" });
  const forged = { ...manifest, sources: { ...manifest.sources, video: {
    kind: "folder", field_id: "fld_folder", root_id: "nas-gh2", root_path: dirs.root, resolved_path: dirs.lesson } } };
  assert.throws(() => normalizeSourceManifest(forged, {}));
});
