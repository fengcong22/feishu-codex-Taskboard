import { describe, expect, it } from "vitest";
import { describeDeliveryIssue, firstDeliveryActivationIssue } from "./feishuDeliveryIssues";
import type { FeishuDeliveryConfig, FeishuFieldMetadata } from "./types";

const fields: FeishuFieldMetadata[] = [
  { fieldId: "fld_text", fieldName: "普通文本", type: 1, uiType: "Text", options: [] },
  { fieldId: "fld_status", fieldName: "状态", type: 3, uiType: "SingleSelect", options: [{ id: "opt_a", name: "A" }] },
];
const emptyWriteback = { onProcessing: [], onUploaded: [] };
function delivery(overrides: Partial<FeishuDeliveryConfig> = {}): FeishuDeliveryConfig {
  return {
    version: 1, rootPath: "C:\\delivery", courseNaming: { mode: "reuse_artifact_naming", fieldId: null },
    coursePathWriteback: { enabled: false, fieldId: null },
    writeback: { initial: emptyWriteback, first_review: emptyWriteback, final_review: emptyWriteback },
    finalDirectoryTrigger: { enabled: false, fieldId: null, optionId: null },
    ...overrides,
  } as FeishuDeliveryConfig;
}
const options = { fields, stages: {}, uploadEnabled: true, namingField: fields[0] };

describe("delivery activation issues", () => {
  it("names a missing course-path writeback field", () => {
    expect(firstDeliveryActivationIssue(delivery({ coursePathWriteback: { enabled: true, fieldId: null } }), options))
      .toBe("「飞书回写」课程目录文本字段未选择");
  });
  it("accepts a complete configuration", () => {
    expect(firstDeliveryActivationIssue(delivery({ coursePathWriteback: { enabled: true, fieldId: "fld_text" } }), options))
      .toBeNull();
  });
  it("names a missing root path", () => {
    expect(firstDeliveryActivationIssue(delivery({ rootPath: null }), options))
      .toBe("「存储与目录」课程交付总路径未填写（需要绝对路径）");
  });
  it("describes stage writeback paths and ignores unknown ones", () => {
    expect(describeDeliveryIssue("WRITEBACK_FIELD_NOT_FOUND", "delivery.writeback.initial.onProcessing[0].fieldId"))
      .toBe("「飞书回写」初稿「处理中」第 1 条回写的字段在当前表格里找不到，请刷新字段后重新选择");
    expect(describeDeliveryIssue("WRITEBACK_FIELD_REQUIRED", "something.else")).toBeNull();
    expect(describeDeliveryIssue("WRITEBACK_FIELD_REQUIRED", undefined)).toBeNull();
  });
});
