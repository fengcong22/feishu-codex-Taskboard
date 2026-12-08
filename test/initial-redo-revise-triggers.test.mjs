/**
 * Tests for the dual initial-stage trigger ("待剪辑" redo + "修改初稿" revise).
 *
 * Covers:
 *   1. Workflow-config validation — both options, uniqueness across stages.
 *   2. Event decision — redo and revise edges each register, unrelated options ignored.
 *   3. Source manifest — every edit-package draft run writes initial_trigger (redo unless
 *      the subject's 修改初稿 option started it); Lite and runs without a recorded option omit it.
 *   4. Existing single-trigger subjects still validate and register.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { validateSubjectConfig } from "../src/workflow-config.mjs";
import { decideRecordChange } from "../src/decide-event.mjs";
import { prepareFeishuRunInputs } from "../taskboard/server/feishu-run-inputs.mjs";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function baseStage(optionId, value) {
  return {
    enabled: true,
    trigger: { fieldId: "fld_progress", optionId, value },
    videoSource: { kind: "docx_section", anchorText: "录屏" },
    reviewSource: { kind: "docx_section", anchorText: "意见" },
    audio: { mode: "video_original" },
    nameSuffix: `_${value}`,
  };
}

function subjectWithRevise({ reviseOptionId = "opt_revise", reviseValue = "修改初稿" } = {}) {
  return {
    subjectKey: "bas_a:tbl_a", configVersion: 1, lifecycle: "enabled",
    baseToken: "bas_a", tableId: "tbl_a", tableName: "数学",
    statusField: {
      fieldId: "fld_progress", fieldName: "剪辑进度", type: "single_select",
      options: [
        { id: "opt_redo", name: "待剪辑" },
        { id: reviseOptionId, name: reviseValue },
        { id: "opt_first", name: "可改初审" },
        { id: "opt_final", name: "可改终审" },
      ],
    },
    documentField: { fieldId: "fld_doc", fieldName: "审核文档" },
    namingField: { fieldId: "fld_name", fieldName: "课程名" },
    stages: {
      initial: {
        ...baseStage("opt_redo", "待剪辑"),
        reviseTrigger: { fieldId: "fld_progress", optionId: reviseOptionId, value: reviseValue },
      },
      first_review: baseStage("opt_first", "可改初审"),
      final_review: baseStage("opt_final", "可改终审"),
    },
    execution: { mode: "manual" },
    upload: { enqueueMode: "manual" },
    packageRoute: { packageAlias: "auto-cut-autoedit" },
  };
}

function singleEdge(beforeOptionId, afterOptionId) {
  return {
    eventId: "evt-1", baseToken: "bas_a", tableId: "tbl_a", recordId: "rec-1",
    fieldId: "fld_progress", statusFieldId: "fld_progress", fieldName: "剪辑进度",
    beforePresent: Boolean(beforeOptionId), afterPresent: Boolean(afterOptionId),
    beforeOptionId: beforeOptionId ?? null, afterOptionId: afterOptionId ?? null,
    beforeValue: "", afterValue: "",
    eventOccurredAt: 1, eventOccurredAtPresent: true, fields: {}, fieldValuesById: {},
  };
}

// ---------------------------------------------------------------------------
// 1. Workflow-config validation
// ---------------------------------------------------------------------------

test("validateSubjectConfig accepts initial stage with reviseTrigger", () => {
  const result = validateSubjectConfig(subjectWithRevise());
  assert.equal(result.stages.initial.reviseTrigger.optionId, "opt_revise");
  assert.equal(result.stages.initial.reviseTrigger.value, "修改初稿");
});

test("validateSubjectConfig rejects reviseTrigger on non-initial stage", () => {
  const subject = subjectWithRevise();
  subject.stages.first_review.reviseTrigger = {
    fieldId: "fld_progress", optionId: "opt_extra", value: "extra",
  };
  assert.throws(
    () => validateSubjectConfig(subject),
    /reviseTrigger is only supported on the initial stage/u,
  );
});

test("validateSubjectConfig rejects reviseTrigger with same optionId as trigger", () => {
  const subject = subjectWithRevise({ reviseOptionId: "opt_redo", reviseValue: "待剪辑" });
  assert.throws(
    () => validateSubjectConfig(subject),
    /reviseTrigger.optionId must differ from trigger.optionId/u,
  );
});

test("validateSubjectConfig rejects reviseTrigger that duplicates another stage option", () => {
  // reviseTrigger reuses opt_first which is already the first_review trigger.
  const subject = subjectWithRevise({ reviseOptionId: "opt_first", reviseValue: "可改初审" });
  assert.throws(
    () => validateSubjectConfig(subject),
    /enabled stage trigger options must be unique/u,
  );
});

test("validateSubjectConfig rejects reviseTrigger with mismatched fieldId", () => {
  const subject = subjectWithRevise();
  subject.stages.initial.reviseTrigger.fieldId = "fld_other";
  assert.throws(
    () => validateSubjectConfig(subject),
    /reviseTrigger.fieldId must match trigger.fieldId/u,
  );
});

test("validateSubjectConfig rejects reviseTrigger option not in statusField options", () => {
  const subject = subjectWithRevise();
  // opt_missing is not among the statusField options.
  subject.stages.initial.reviseTrigger = { fieldId: "fld_progress", optionId: "opt_missing", value: "不存在" };
  assert.throws(
    () => validateSubjectConfig(subject),
    /reviseTrigger.optionId is not present in statusField options/u,
  );
});

test("validateSubjectConfig rejects reviseTrigger value mismatch with statusField option", () => {
  const subject = subjectWithRevise();
  // opt_revise exists in the options, but under a different name.
  subject.stages.initial.reviseTrigger = { fieldId: "fld_progress", optionId: "opt_revise", value: "错误名称" };
  assert.throws(
    () => validateSubjectConfig(subject),
    /reviseTrigger.value does not match statusField option/u,
  );
});

// ---------------------------------------------------------------------------
// 2. Event decision
// ---------------------------------------------------------------------------

test("redo option triggers register with redo edge", () => {
  const subject = validateSubjectConfig(subjectWithRevise());
  const decision = decideRecordChange(subject, singleEdge("opt_note", "opt_redo"));
  assert.equal(decision.kind, "register");
  assert.equal(decision.stageId, "initial");
});

test("revise option triggers register with revise edge", () => {
  const subject = validateSubjectConfig(subjectWithRevise());
  const decision = decideRecordChange(subject, singleEdge("opt_note", "opt_revise"));
  assert.equal(decision.kind, "register");
  assert.equal(decision.stageId, "initial");
});

test("leaving redo option produces archive_waiting", () => {
  const subject = validateSubjectConfig(subjectWithRevise());
  const decision = decideRecordChange(subject, singleEdge("opt_redo", "opt_note"));
  assert.equal(decision.kind, "archive_waiting");
  assert.equal(decision.stageId, "initial");
});

test("leaving revise option produces archive_waiting", () => {
  const subject = validateSubjectConfig(subjectWithRevise());
  const decision = decideRecordChange(subject, singleEdge("opt_revise", "opt_note"));
  assert.equal(decision.kind, "archive_waiting");
  assert.equal(decision.stageId, "initial");
});

test("unrelated option change is ignored", () => {
  const subject = validateSubjectConfig(subjectWithRevise());
  const decision = decideRecordChange(subject, singleEdge("opt_note_a", "opt_note_b"));
  assert.equal(decision.kind, "ignored");
});

test("multi-select: ticking revise option registers initial stage", () => {
  const subject = {
    ...subjectWithRevise(),
    statusField: {
      fieldId: "fld_progress", fieldName: "剪辑进度", type: "multi_select",
      options: [
        { id: "opt_redo", name: "待剪辑" },
        { id: "opt_revise", name: "修改初稿" },
        { id: "opt_first", name: "可改初审" },
        { id: "opt_final", name: "可改终审" },
      ],
    },
  };
  const validated = validateSubjectConfig(subject);
  const event = {
    eventId: "evt-multi", baseToken: "bas_a", tableId: "tbl_a", recordId: "rec-1",
    fieldId: "fld_progress", statusFieldId: "fld_progress", fieldName: "剪辑进度",
    beforePresent: true, afterPresent: true,
    beforeOptionId: null, afterOptionId: null,
    beforeOptionIds: ["opt_note"], afterOptionIds: ["opt_note", "opt_revise"],
    beforeValue: "", afterValue: "",
    eventOccurredAt: 1, eventOccurredAtPresent: true, fields: {}, fieldValuesById: {},
  };
  const decision = decideRecordChange(validated, event);
  assert.equal(decision.kind, "register");
  assert.equal(decision.stageId, "initial");
});

// ---------------------------------------------------------------------------
// 3. Source manifest initial_trigger
// ---------------------------------------------------------------------------

async function tmpDirs() {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "tb-redo-revise-data-"));
  const packageRoot = await mkdtemp(path.join(os.tmpdir(), "tb-redo-revise-pkg-"));
  return { dataDirectory, packageRoot };
}

function runInput({ dataDirectory, packageRoot }, afterOptionId, withRevise = true, workflowTemplate = { id: "document_edit_zip", version: 1 }) {
  const stage = {
    nameSuffix: "_初稿",
    videoSource: { kind: "docx_section", anchorText: "录屏" },
    reviewSource: { kind: "docx_section", anchorText: "意见" },
    audio: { mode: "video_original" },
    artifactTargetPath: null,
    ...(withRevise ? {
      reviseTrigger: { fieldId: "fld_progress", optionId: "opt_revise", value: "修改初稿" },
    } : {}),
  };
  return {
    dataDirectory,
    task: { id: "task-rt-1" },
    run: { runId: "run-rt-1", attempt: 1 },
    origin: {
      subjectKey: "bas_a:tbl_a",
      configVersion: 1,
      stageId: "initial",
      eventId: "evt-rt-1",
      baseToken: "bas_a",
      tableId: "tbl_a",
      recordId: "rec-rt-1",
      ...(afterOptionId === undefined ? {} : { afterOptionId }),
    },
    subjectVersion: {
      documentField: { fieldId: "fld_doc" },
      packageOptions: {
        selfEdit: true, defaultSfx: false, bgm: false, preset: "general-medium",
      },
      stages: { initial: stage },
    },
    packageSnapshot: {
      workflowTemplate,
      zipSourceDirectory: packageRoot,
    },
    controlledContext: {
      documentLinks: ["https://guanghe.feishu.cn/docx/abcde"],
      namingDisplayValue: "课程001",
      namingValueUnique: true,
    },
  };
}

test("manifest contains initial_trigger:redo when triggered by redo option", async () => {
  const dirs = await tmpDirs();
  try {
    const result = await prepareFeishuRunInputs(runInput(dirs, "opt_redo", true));
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.equal(manifest.initial_trigger, "redo");
  } finally {
    await Promise.allSettled([rm(dirs.dataDirectory, { recursive: true }), rm(dirs.packageRoot, { recursive: true })]);
  }
});

test("manifest contains initial_trigger:revise when triggered by revise option", async () => {
  const dirs = await tmpDirs();
  try {
    const result = await prepareFeishuRunInputs(runInput(dirs, "opt_revise", true));
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.equal(manifest.initial_trigger, "revise");
  } finally {
    await Promise.allSettled([rm(dirs.dataDirectory, { recursive: true }), rm(dirs.packageRoot, { recursive: true })]);
  }
});

async function manifestFor(afterOptionId, withRevise, workflowTemplate) {
  const dirs = await tmpDirs();
  try {
    const input = runInput(dirs, afterOptionId, withRevise, workflowTemplate);
    if (workflowTemplate && workflowTemplate.id !== "document_edit_zip") delete input.subjectVersion.packageOptions;
    const result = await prepareFeishuRunInputs(input);
    return JSON.parse(await readFile(result.manifestPath, "utf8"));
  } finally {
    await Promise.allSettled([rm(dirs.dataDirectory, { recursive: true }), rm(dirs.packageRoot, { recursive: true })]);
  }
}

// 2026-12-08: a single-option subject's 待剪辑 used to send no initial_trigger, so the package read
// an existing draft's editor notes and stopped with no_editor_notes. 待剪辑 always cuts again.
test("single-trigger subject's 待剪辑 writes initial_trigger:redo", async () => {
  const manifest = await manifestFor("opt_redo", false);
  assert.equal(manifest.initial_trigger, "redo");
});

test("two-option subject still writes redo for 待剪辑 and revise for 修改初稿", async () => {
  assert.equal((await manifestFor("opt_redo", true)).initial_trigger, "redo");
  assert.equal((await manifestFor("opt_revise", true)).initial_trigger, "revise");
});

test("manifest omits initial_trigger when the run recorded no trigger option", async () => {
  assert.equal((await manifestFor(undefined, false)).initial_trigger, undefined);
  assert.equal((await manifestFor(undefined, true)).initial_trigger, undefined);
});

test("Lite manifest never carries initial_trigger", async () => {
  const lite = { id: "document_draft_zip", version: 1 };
  assert.equal((await manifestFor("opt_redo", false, lite)).initial_trigger, undefined);
});

// ---------------------------------------------------------------------------
// 4. Single-trigger subjects unchanged
// ---------------------------------------------------------------------------

test("existing single-trigger subject validates unchanged", () => {
  const subject = {
    subjectKey: "bas_b:tbl_b", configVersion: 1, lifecycle: "enabled",
    baseToken: "bas_b", tableId: "tbl_b", tableName: "英语",
    statusField: {
      fieldId: "fld_p", fieldName: "进度", type: "single_select",
      options: [
        { id: "opt_x", name: "待剪辑" },
        { id: "opt_y", name: "可改初审" },
        { id: "opt_z", name: "可改终审" },
      ],
    },
    documentField: { fieldId: "fld_doc2", fieldName: "文档" },
    namingField: { fieldId: "fld_name2", fieldName: "课程名" },
    stages: {
      initial: {
        enabled: true,
        trigger: { fieldId: "fld_p", optionId: "opt_x", value: "待剪辑" },
        videoSource: { kind: "docx_section", anchorText: "录屏" },
        reviewSource: { kind: "docx_section", anchorText: "意见" },
        audio: { mode: "video_original" },
        nameSuffix: "_初稿",
      },
      first_review: {
        enabled: true,
        trigger: { fieldId: "fld_p", optionId: "opt_y", value: "可改初审" },
        videoSource: { kind: "docx_section", anchorText: "录屏" },
        reviewSource: { kind: "docx_section", anchorText: "意见" },
        audio: { mode: "video_original" },
        nameSuffix: "_初审",
      },
      final_review: {
        enabled: true,
        trigger: { fieldId: "fld_p", optionId: "opt_z", value: "可改终审" },
        videoSource: { kind: "docx_section", anchorText: "录屏" },
        reviewSource: { kind: "docx_section", anchorText: "意见" },
        audio: { mode: "video_original" },
        nameSuffix: "_终审",
      },
    },
    execution: { mode: "manual" },
    upload: { enqueueMode: "manual" },
    packageRoute: { packageAlias: "auto-cut-autoedit" },
  };
  const result = validateSubjectConfig(subject);
  assert.equal(result.stages.initial.reviseTrigger, undefined);
  const event = {
    eventId: "evt-s", baseToken: "bas_b", tableId: "tbl_b", recordId: "rec-s",
    fieldId: "fld_p", statusFieldId: "fld_p", fieldName: "进度",
    beforePresent: true, afterPresent: true,
    beforeOptionId: "opt_note", afterOptionId: "opt_x",
    beforeValue: "备注", afterValue: "待剪辑",
    eventOccurredAt: 1, eventOccurredAtPresent: true, fields: {}, fieldValuesById: {},
  };
  const decision = decideRecordChange(result, event);
  assert.equal(decision.kind, "register");
  assert.equal(decision.stageId, "initial");
});
