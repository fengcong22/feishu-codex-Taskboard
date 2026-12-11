import assert from "node:assert/strict";
import test from "node:test";

import { decideRecordChange } from "../src/decide-event.mjs";

// A status field that was carried in the event but held no option (cleared / never set) is a
// known empty side, not missing evidence. A field that was not carried, or whose option set is
// unreadable, still fails closed.

function subjectConfig({ finalDirectory = false } = {}) {
  const stage = (optionId, value) => ({
    enabled: true,
    trigger: { fieldId: "fld_progress", optionId, value },
    videoSource: { kind: "docx_section", anchorText: "录屏" },
    reviewSource: { kind: "docx_section", anchorText: "意见" },
    audio: { mode: "video_original" },
    nameSuffix: `_${value}`,
  });
  return {
    subjectKey: "bas_empty:tbl_empty", configVersion: 1, lifecycle: "enabled",
    baseToken: "bas_empty", tableId: "tbl_empty", tableName: "Empty edge",
    statusField: {
      fieldId: "fld_progress", fieldName: "视频整体进度", type: "single_select",
      options: [
        { id: "opt_write", name: "待写剪辑需求" }, { id: "opt_draft", name: "待剪辑" },
        { id: "opt_first", name: "可改初审" }, { id: "opt_ready", name: "可出片" },
      ],
    },
    documentField: { fieldId: "fld_doc", fieldName: "审核文档" },
    namingField: { fieldId: "fld_name", fieldName: "课程名" },
    stages: {
      initial: stage("opt_draft", "待剪辑"),
      first_review: stage("opt_first", "可改初审"),
    },
    execution: { mode: "manual" },
    upload: { enqueueMode: "manual" },
    packageRoute: { packageAlias: "auto-cut-autoedit" },
    ...(finalDirectory ? {
      delivery: {
        version: 1,
        finalDirectoryTrigger: { enabled: true, fieldId: "fld_progress", optionId: "opt_ready" },
      },
    } : {}),
  };
}

/** Shape of a real Bridge event: field carried on both sides, empty side has no option. */
function edge(beforeOptionId, afterOptionId, overrides = {}) {
  return {
    eventId: "evt-empty", baseToken: "bas_empty", tableId: "tbl_empty", recordId: "rec_1",
    fieldId: "fld_progress", statusFieldId: "fld_progress", fieldName: "视频整体进度",
    beforePresent: true, afterPresent: true,
    beforeOptionId, afterOptionId,
    beforeOptionIds: beforeOptionId ? [beforeOptionId] : [],
    afterOptionIds: afterOptionId ? [afterOptionId] : [],
    beforeValue: "", afterValue: "",
    eventOccurredAt: 1, eventOccurredAtPresent: true, fields: {}, fieldValuesById: {},
    ...overrides,
  };
}

for (const finalDirectory of [false, true]) {
  const label = finalDirectory ? "with final directory trigger" : "without final directory trigger";

  test(`${label}: empty to the initial trigger registers the initial stage`, () => {
    const result = decideRecordChange(subjectConfig({ finalDirectory }), edge(null, "opt_draft"));
    assert.equal(result.kind, "register");
    assert.equal(result.stageId, "initial");
    assert.equal(result.archiveWaiting, false);
  });

  test(`${label}: clearing a non-stage option is ignored, not blocked`, () => {
    const result = decideRecordChange(subjectConfig({ finalDirectory }), edge("opt_write", null));
    assert.equal(result.kind, "ignored");
    assert.equal(result.reason, "new_value_not_trigger");
  });

  test(`${label}: clearing a stage trigger leaves that stage`, () => {
    const result = decideRecordChange(subjectConfig({ finalDirectory }), edge("opt_draft", null));
    assert.equal(result.kind, "archive_waiting");
    assert.equal(result.stageId, "initial");
  });

  test(`${label}: empty to a review trigger still needs a proven previous option`, () => {
    const result = decideRecordChange(subjectConfig({ finalDirectory }), edge(null, "opt_first"));
    assert.equal(result.kind, "blocked");
    assert.equal(result.reasonCode, "MISSING_STATUS_EDGE");
  });

  test(`${label}: a side that was not carried or is unreadable still fails closed`, () => {
    const subject = subjectConfig({ finalDirectory });
    const expected = finalDirectory ? "MISSING_FINAL_DIRECTORY_EDGE" : "MISSING_STATUS_EDGE";
    for (const overrides of [
      { beforePresent: false },
      { beforeOptionIds: undefined },
      { beforeOptionIds: ["opt_write"] },
    ]) {
      const result = decideRecordChange(subject, edge(null, "opt_draft", overrides));
      assert.equal(result.kind, "blocked", JSON.stringify(overrides));
      assert.equal(result.reasonCode, expected, JSON.stringify(overrides));
    }
    const { beforeOptionId, ...withoutKey } = edge(null, "opt_draft");
    void beforeOptionId;
    assert.equal(decideRecordChange(subject, withoutKey).reasonCode, expected);
  });
}

test("empty to the final directory option creates the final directory", () => {
  const result = decideRecordChange(subjectConfig({ finalDirectory: true }), edge(null, "opt_ready"));
  assert.equal(result.kind, "directory_operation");
  assert.equal(result.operationKind, "ensure_final_directory");
});

test("clearing the final directory option is ignored", () => {
  const result = decideRecordChange(subjectConfig({ finalDirectory: true }), edge("opt_ready", null));
  assert.equal(result.kind, "ignored");
  assert.equal(result.reason, "left_final_directory_trigger");
});

test("the recorded 2026-12-09 event for 八上语法复习（上） now registers", () => {
  // decisionSnapshot.event of reczz28NEogpc3oV, field and option ids replaced by the test's.
  const recorded = edge(null, "opt_draft", { beforeValue: "", afterValue: "待剪辑" });
  const result = decideRecordChange(subjectConfig({ finalDirectory: true }), recorded);
  assert.equal(result.kind, "register");
  assert.equal(result.stageId, "initial");
});
