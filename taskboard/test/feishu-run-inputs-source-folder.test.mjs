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
    twin: path.join(top, "nas", "学科实录素材的传输", "高中物理", "同名课"),
    twin2: path.join(top, "nas", "学科实录素材的传输", "高中化学", "同名课"),
    deep: path.join(top, "nas", "学科实录素材的传输", "a", "b", "c", "太深的课"),
  };
  await Promise.all([dirs.dataDirectory, dirs.packageRoot, dirs.lesson, dirs.twin, dirs.twin2, dirs.deep].map((d) => mkdir(d, { recursive: true })));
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

const configured = (dirs) => ({ ...BASE_OPTIONS, screenCamera: true, sourceFolderField: FIELD,
  sourceRoots: [{ id: "nas-gh2", path: dirs.root }] });

async function manifestOf(result) {
  return JSON.parse(await readFile(result.manifestPath, "utf8"));
}

test("the mode on: the lesson's folder is found by name under the source path", async (t) => {
  const dirs = await fixture(t);
  for (const [k, value] of ["侯氏制碱法", "  \"侯氏制碱法\" "].entries()) {
    const result = await prepareFeishuRunInputs(input(dirs, { packageOptions: configured(dirs), sourceFolderValue: value, runId: `run-${k}` }));
    const manifest = await manifestOf(result);
    assert.deepEqual(manifest.sources.video, {
      kind: "folder", field_id: "fld_folder", root_id: "nas-gh2", root_path: dirs.root,
      resolved_path: await realpath(dirs.lesson),
    });
    assert.equal(Object.hasOwn(manifest.package_options, "source_roots"), false);
    assert.deepEqual(normalizeSourceManifest(manifest, { workflowTemplate: EDIT_TEMPLATE }), manifest);
  }
});

test("the mode on: a missing, empty, ambiguous, too deep or path-like name blocks the run", async (t) => {
  const dirs = await fixture(t);
  const cases = [
    [undefined, "source_folder_name_missing"],
    ["  ", "source_folder_name_missing"],
    ["不存在", "source_folder_missing"],
    ["同名课", "source_folder_ambiguous"],
    ["太深的课", "source_folder_missing"],
    [dirs.lesson, "source_folder_name_invalid"],
    ["高中化学\\侯氏制碱法", "source_folder_name_invalid"], ["高中化学/侯氏制碱法", "source_folder_name_invalid"],
    ["..", "source_folder_name_invalid"],
  ];
  for (const [k, [value, code]] of cases.entries()) {
    await assert.rejects(prepareFeishuRunInputs(input(dirs, { packageOptions: configured(dirs), sourceFolderValue: value, runId: `run-${k}` })),
      { code }, String(value));
  }
});

// The subject cannot be enabled like this; a snapshot that somehow is stops at the options check.
test("the mode on without a field or a source path blocks the run", async (t) => {
  const dirs = await fixture(t);
  for (const [k, packageOptions] of [
    { ...BASE_OPTIONS, screenCamera: true, sourceFolderField: FIELD },
    { ...BASE_OPTIONS, screenCamera: true, sourceRoots: [{ id: "nas-1", path: dirs.root }] },
  ].entries()) {
    await assert.rejects(prepareFeishuRunInputs(input(dirs, { packageOptions, sourceFolderValue: "侯氏制碱法", runId: `run-${k}` })),
      { code: "AUTOCUT_PACKAGE_OPTIONS_MISSING" });
  }
});

test("the mode off: field and paths are ignored, the stage's source is used", async (t) => {
  const dirs = await fixture(t);
  const options = { ...configured(dirs), screenCamera: false };
  for (const [k, packageOptions] of [options, BASE_OPTIONS].entries()) {
    const result = await prepareFeishuRunInputs(input(dirs, { packageOptions, sourceFolderValue: "侯氏制碱法", runId: `run-${k}` }));
    assert.deepEqual((await manifestOf(result)).sources.video, { kind: "docx_section", anchor_text: "录屏" });
  }
});

test("a Lite manifest never names a folder source", async (t) => {
  const dirs = await fixture(t);
  // Passing workflowTemplate: undefined would hit input()'s default (EDIT); drop the key instead
  // so the package snapshot really has no template, which means the Lite (legacy) workflow.
  const request = input(dirs, { packageOptions: configured(dirs), sourceFolderValue: "侯氏制碱法" });
  delete request.packageSnapshot.workflowTemplate;
  const result = await prepareFeishuRunInputs(request);
  const manifest = await manifestOf(result);
  assert.deepEqual(manifest.sources.video, { kind: "docx_section", anchor_text: "录屏" });
  const forged = { ...manifest, sources: { ...manifest.sources, video: {
    kind: "folder", field_id: "fld_folder", root_id: "nas-gh2", root_path: dirs.root, resolved_path: dirs.lesson } } };
  assert.throws(() => normalizeSourceManifest(forged, {}));
});
