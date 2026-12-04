import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { prepareFeishuRunInputs } from "../server/feishu-run-inputs.mjs";

const EDIT_TEMPLATE = { id: "document_edit_zip", version: 1 };
const VMID = "0123456789abcdef01234567";
const VM_SOURCE = { kind: "vm", vmidFieldId: "fld_vmid", department: "动画组", reason: "迭代视频" };

async function fixture(t) {
  const top = await mkdtemp(path.join(os.tmpdir(), "taskboard-run-inputs-vm-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const dirs = { dataDirectory: path.join(top, "data"), packageRoot: path.join(top, "package") };
  await Promise.all([dirs.dataDirectory, dirs.packageRoot].map((dir) => mkdir(dir, { recursive: true })));
  return dirs;
}

function input(dirs, { videoSource = VM_SOURCE } = {}) {
  return {
    dataDirectory: dirs.dataDirectory,
    task: { id: "task-1" },
    run: { runId: "run-1", attempt: 1 },
    origin: {
      subjectKey: "bas_demo:tbl_chem", configVersion: 3, stageId: "initial", eventId: "evt-1",
      baseToken: "bas_demo", tableId: "tbl_chem", recordId: "rec-1",
    },
    subjectVersion: {
      documentField: { fieldId: "fld_document" },
      packageOptions: { selfEdit: true, defaultSfx: false, bgm: false, preset: "general-medium" },
      stages: {
        initial: {
          nameSuffix: "_初稿",
          videoSource,
          reviewSource: { kind: "docx_section", anchorText: "修改意见" },
          audio: { mode: "video_original" },
          artifactTargetPath: null,
        },
      },
    },
    packageSnapshot: { zipSourceDirectory: dirs.packageRoot, workflowTemplate: EDIT_TEMPLATE },
    controlledContext: {
      documentLinks: ["https://guanghe.feishu.cn/docx/opaque"],
      namingDisplayValue: "侯氏制碱法",
      namingValueUnique: true,
    },
  };
}

test("a VM video source comes from the acquisition the approval queue wrote", async (t) => {
  const dirs = await fixture(t);
  const receipt = path.join(dirs.dataDirectory, "acquisition.json");
  const seen = [];
  const result = await prepareFeishuRunInputs({
    ...input(dirs),
    vmAcquisition: async (request) => {
      seen.push(request);
      return { vmid: VMID, sha256: "a".repeat(64), bytes: 1234567, duration_ms: 600000, receipt };
    },
  });
  const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
  assert.deepEqual(manifest.sources.video, {
    kind: "vm", vmid: VMID, sha256: "a".repeat(64), bytes: 1234567, duration_ms: 600000, receipt,
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].videoSource, VM_SOURCE);
  assert.deepEqual(seen[0].origin, input(dirs).origin);
});

test("a VM video source without a ready acquisition blocks the run", async (t) => {
  const dirs = await fixture(t);
  await assert.rejects(prepareFeishuRunInputs(input(dirs)), { code: "vm_source_not_ready" });
});

test("a VM acquisition that does not fill the manifest is rejected", async (t) => {
  const dirs = await fixture(t);
  await assert.rejects(prepareFeishuRunInputs({
    ...input(dirs),
    vmAcquisition: async () => ({ vmid: VMID }),
  }), { code: "INVALID_SOURCE_MANIFEST" });
});
