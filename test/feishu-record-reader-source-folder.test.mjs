import assert from "node:assert/strict";
import { test } from "node:test";

import { createFeishuControlledContextReader, readControlledRecordContext } from "../src/feishu-record-reader.mjs";

const OPTIONS = { selfEdit: true, defaultSfx: false, bgm: false, preset: "general-medium" };
const ON = { ...OPTIONS, screenCamera: true };

function readerFor(fields) {
  return createFeishuControlledContextReader({
    client: { bitable: { v1: { appTableRecord: { get: async () => ({ code: 0, data: { record: { fields } } }) } } } },
  });
}

function table(packageOptions) {
  return {
    baseToken: "bas_demo", tableId: "tbl_demo",
    documentField: { fieldId: "fld_doc", fieldName: "文档" },
    namingField: { fieldId: "fld_name", fieldName: "命名", kind: "text" },
    ...(packageOptions ? { packageOptions } : {}),
  };
}

const identity = { baseToken: "bas_demo", tableId: "tbl_demo", recordId: "rec_demo" };

test("reads the configured source folder field, joining split text segments", async () => {
  const reader = readerFor({
    fld_folder: [{ type: "text", text: "Z:\\学科实录素材的传输" }, { type: "text", text: "\\高中化学\\侯氏制碱法 " }],
  });
  const result = await reader.read(table({ ...ON,
    sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" } }), identity);
  assert.equal(result.sourceFolderValue, "Z:\\学科实录素材的传输\\高中化学\\侯氏制碱法");
  const normalized = await readControlledRecordContext(reader, table({ ...ON,
    sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" } }), identity);
  assert.equal(normalized.sourceFolderValue, result.sourceFolderValue);
});

test("an empty configured field gives an empty value", async () => {
  const result = await readerFor({}).read(table({ ...ON,
    sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" } }), identity);
  assert.equal(result.sourceFolderValue, "");
});

test("no source folder key when the mode is off or the field is not configured", async () => {
  for (const options of [undefined, OPTIONS, ON,
    { ...OPTIONS, sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" } }]) {
    const reader = readerFor({ fld_folder: "Z:\\x" });
    const result = await reader.read(table(options), identity);
    assert.equal(Object.hasOwn(result, "sourceFolderValue"), false);
    const normalized = await readControlledRecordContext(reader, table(options), identity);
    assert.equal(Object.hasOwn(normalized, "sourceFolderValue"), false);
  }
});
