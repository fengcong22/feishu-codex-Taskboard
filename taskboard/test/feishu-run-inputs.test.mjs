import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { prepareFeishuRunInputs } from "../server/feishu-run-inputs.mjs";
import { sourceManifestSha256 } from "../server/feishu-source-manifest.mjs";
import { normalizeBitableRecordChanged } from "../../src/feishu-event.mjs";

async function fixture() {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), "taskboard-run-inputs-"));
  const packageRoot = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-"));
  return { dataDirectory, packageRoot };
}

function input({ dataDirectory, packageRoot }, overrides = {}) {
  return {
    dataDirectory,
    task: { id: "task-1" },
    run: { runId: "run-1", attempt: 1 },
    origin: {
      subjectKey: "bas_demo:tbl_math",
      configVersion: 7,
      stageId: "initial",
      eventId: "evt-1",
      baseToken: "bas_demo",
      tableId: "tbl_math",
      recordId: "rec-1",
    },
    subjectVersion: {
      documentField: { fieldId: "fld_document" },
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
    packageSnapshot: { zipSourceDirectory: packageRoot },
    controlledContext: {
      documentLinks: ["https://guanghe.feishu.cn/docx/opaque"],
      namingDisplayValue: "课程001",
      namingValueUnique: true,
    },
    ...overrides,
  };
}

test("writes one immutable manifest and naming input under the run root", async () => {
  const fixtureData = await fixture();
  try {
    const result = await prepareFeishuRunInputs(input(fixtureData));
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.equal(manifest.binding.run_id, "run-1");
    assert.equal(manifest.record.record_id, "rec-1");
    assert.deepEqual(
      JSON.parse(await readFile(result.executionInputPath, "utf8")),
      { schema_version: 1, artifact_name: "课程001_初稿" },
    );
    assert.equal(result.manifestSha256, sourceManifestSha256(manifest));
    assert.equal(path.dirname(result.resultPath), path.dirname(result.manifestPath));
    assert.equal(path.extname(result.packageZipPath), ".zip");
    assert.match(result.packageZipPath, /\.taskboard-autocut[\\/]task-1[\\/]run-1[\\/]课程001_初稿\.zip$/u);
    assert.match(result.draftsRoot, /autocut-runs[\\/]task-1[\\/]run-1[\\/]drafts$/u);
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("a VM snapshot cannot create ZIP run directories or manifests", async () => {
  const data = await fixture();
  try {
    await assert.rejects(prepareFeishuRunInputs(input(data, {
      packageSnapshot: { zipSourceDirectory: data.packageRoot, workflowTemplate: { id: "vm_pmo_review_video", version: 1 } },
    })), { code: "PACKAGE_WORKFLOW_NOT_READY" });
    assert.deepEqual(await readdir(data.dataDirectory), []);
    assert.deepEqual(await readdir(data.packageRoot), []);
  } finally {
    await rm(data.dataDirectory, { recursive: true, force: true });
    await rm(data.packageRoot, { recursive: true, force: true });
  }
});

test("prepares every stage from actual Bridge composite event IDs without rewriting identity", async () => {
  const fixtureData = await fixture();
  try {
    for (const envelope of ["single", "batched", "headerless"]) {
      for (const [stageId, fieldId] of [
        ["initial", "fld_initial"], ["first_review", "fld_review"], ["final_review", "fld_review"],
      ]) {
        const table = {
          baseToken: "bas_demo", tableId: "tbl_math",
          statusField: { fieldId: "fld_initial" }, reviewStatusField: { fieldId: "fld_review" },
        };
        const action = {
          action: "record_edited", record_id: "rec_1",
          before_value: [{ field_id: fieldId, field_value: '"opt_other"' }],
          after_value: [{ field_id: fieldId, field_value: '"opt_ready"' }],
        };
        const payload = {
          ...(envelope === "headerless" ? {} : { header: { event_id: "evt-provider" } }),
          event: {
            file_token: table.baseToken, table_id: table.tableId,
            action_list: envelope === "batched" ? [action, { ...action, record_id: "rec_2" }] : [action],
          },
        };
        const [event] = normalizeBitableRecordChanged(payload, table);
        assert.ok(event);
        if (envelope !== "single" || stageId !== "initial") assert.ok(event.eventId.includes(":"));
        const request = input(fixtureData);
        request.task.id = `task-${envelope}-${stageId}`;
        request.run.runId = `run-${envelope}-${stageId}`;
        request.origin = { ...request.origin, stageId, eventId: event.eventId, recordId: event.recordId };
        request.subjectVersion.stages = { [stageId]: request.subjectVersion.stages.initial };
        const result = await prepareFeishuRunInputs(request);
        const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
        assert.equal(manifest.binding.event_id, event.eventId);
        assert.equal(manifest.binding.stage_id, stageId);
        assert.equal(sourceManifestSha256(manifest), result.manifestSha256);
        assert.equal(path.basename(path.dirname(result.manifestPath)), request.run.runId);
      }
    }
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("uses the frozen driver source when the optional package ZIP directory is absent", async () => {
  const fixtureData = await fixture();
  try {
    for (const packageSnapshot of [{}, { zipSourceDirectory: null }]) {
      const request = input(fixtureData, { packageSnapshot });
      request.subjectVersion.upload = {
        artifactSourceMode: "driver_report",
        artifactSourcePath: fixtureData.packageRoot,
        targetPath: path.join(fixtureData.dataDirectory, "upload-destination"),
      };
      request.subjectVersion.stages.initial.artifactTargetPath = path.join(fixtureData.dataDirectory, "stage-destination");
      const before = structuredClone(request);
      const result = await prepareFeishuRunInputs(request);
      assert.equal(result.packageZipPath, path.join(await realpath(fixtureData.packageRoot), ".taskboard-autocut", "task-1", "run-1", "课程001_初稿.zip"));
      assert.equal(result.stageDestinationPath, request.subjectVersion.stages.initial.artifactTargetPath);
      assert.deepEqual(request, before);
    }
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("never replaces an explicit package source with a subject upload path", async () => {
  const fixtureData = await fixture();
  try {
    const request = input(fixtureData);
    request.subjectVersion.upload = {
      artifactSourceMode: "driver_report",
      artifactSourcePath: fixtureData.dataDirectory,
    };
    const result = await prepareFeishuRunInputs(request);
    assert.equal(result.packageZipPath, path.join(await realpath(fixtureData.packageRoot), ".taskboard-autocut", "task-1", "run-1", "课程001_初稿.zip"));
    for (const zipSourceDirectory of ["", "relative/source", path.join(fixtureData.packageRoot, "missing")]) {
      request.packageSnapshot = { zipSourceDirectory };
      await assert.rejects(prepareFeishuRunInputs(request), (error) => (
        ["AUTOCUT_RUN_INPUT_INVALID", "AUTOCUT_PACKAGE_SOURCE_UNAVAILABLE"].includes(error.code)
      ));
    }
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("rejects absent package sources without a frozen absolute driver source", async () => {
  const fixtureData = await fixture();
  try {
    for (const upload of [
      undefined,
      { artifactSourceMode: "manual_select", artifactSourcePath: fixtureData.packageRoot },
      { artifactSourceMode: "driver_report", targetPath: fixtureData.packageRoot },
      { artifactSourceMode: "driver_report", artifactSourcePath: "relative/source" },
      { artifactSourceMode: "driver_report", artifactSourcePath: path.join(fixtureData.packageRoot, "missing") },
    ]) {
      const request = input(fixtureData, { packageSnapshot: {} });
      request.subjectVersion.upload = upload;
      request.subjectVersion.stages.initial.artifactTargetPath = fixtureData.packageRoot;
      await assert.rejects(prepareFeishuRunInputs(request), (error) => (
        ["AUTOCUT_RUN_INPUT_INVALID", "AUTOCUT_PACKAGE_SOURCE_UNAVAILABLE"].includes(error.code)
      ));
    }
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("blocks missing or ambiguous controlled values before writing inputs", async () => {
  const fixtureData = await fixture();
  try {
    await assert.rejects(
      prepareFeishuRunInputs(input(fixtureData, { controlledContext: { documentLinks: [], namingDisplayValue: "课程001", namingValueUnique: true } })),
      (error) => (
        error.code === "document_link_missing"
        && error.message === "Exactly one Feishu Docx or Wiki document link is required"
      ),
    );
    await assert.rejects(
      prepareFeishuRunInputs(input(fixtureData, {
        controlledContext: {
          documentLinks: [
            "https://guanghe.feishu.cn/docx/opaque",
            "https://guanghe.feishu.cn/wiki/opaque",
          ],
          namingDisplayValue: "课程001",
          namingValueUnique: true,
        },
      })),
      (error) => (
        error.code === "document_link_ambiguous"
        && error.message === "Exactly one Feishu Docx or Wiki document link is required"
      ),
    );
    await assert.rejects(
      prepareFeishuRunInputs(input(fixtureData, { controlledContext: { documentLinks: ["https://guanghe.feishu.cn/docx/opaque"], namingDisplayValue: "", namingValueUnique: true } })),
      (error) => error.code === "naming_value_missing",
    );
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("uses the Auto-Cut filename sanitizer for the frozen artifact name", async () => {
  const cases = [
    {
      namingDisplayValue: "课程:003",
      nameSuffix: "_初稿",
      expected: "课程_003_初稿",
    },
    {
      namingDisplayValue: "  课程   004  ",
      nameSuffix: "_初稿",
      expected: "课程 004_初稿",
    },
    {
      namingDisplayValue: "CON",
      nameSuffix: ".zip",
      expected: "_CON",
    },
    {
      namingDisplayValue: "课程".repeat(100),
      nameSuffix: "_初稿",
      expected: "课程".repeat(90),
    },
  ];

  for (const [index, item] of cases.entries()) {
    const fixtureData = await fixture();
    try {
      const request = input(fixtureData, {
        task: { id: `task-${index + 1}` },
        run: { runId: `run-${index + 1}`, attempt: 1 },
        controlledContext: {
          documentLinks: ["https://guanghe.feishu.cn/docx/opaque"],
          namingDisplayValue: item.namingDisplayValue,
          namingValueUnique: true,
        },
      });
      request.subjectVersion.stages.initial.nameSuffix = item.nameSuffix;
      const result = await prepareFeishuRunInputs(request);
      assert.equal(result.artifactName, item.expected);
      assert.deepEqual(
        JSON.parse(await readFile(result.executionInputPath, "utf8")),
        { schema_version: 1, artifact_name: item.expected },
      );
      assert.equal(path.basename(result.packageZipPath), `${item.expected}.zip`);
    } finally {
      await rm(fixtureData.dataDirectory, { recursive: true, force: true });
      await rm(fixtureData.packageRoot, { recursive: true, force: true });
    }
  }
});

test("keeps numbered Docx audio anchors exact in every fixed stage manifest", async () => {
  const cases = [
    ["initial", "初稿"],
    ["first_review", "初审修改"],
    ["final_review", "终审修改"],
  ];

  for (const [index, [stageId, stageName]] of cases.entries()) {
    const fixtureData = await fixture();
    try {
      const stage = {
        nameSuffix: `_${stageName}`,
        videoSource: { kind: "docx_section", anchorText: "录屏" },
        reviewSource: { kind: "docx_section", anchorText: "修改意见" },
        audio: {
          mode: "replace_original",
          source: { kind: "docx_section", anchorText: "二、PPT草稿+翻录" },
          durationToleranceSeconds: 1.5,
        },
        artifactTargetPath: null,
      };
      const request = input(fixtureData, {
        task: { id: `task-numbered-${index + 1}` },
        run: { runId: `run-numbered-${index + 1}`, attempt: 1 },
        origin: {
          subjectKey: "bas_demo:tbl_math",
          configVersion: 7,
          stageId,
          eventId: `evt-numbered-${index + 1}`,
          baseToken: "bas_demo",
          tableId: "tbl_math",
          recordId: "rec-1",
        },
        subjectVersion: {
          documentField: { fieldId: "fld_document" },
          stages: { [stageId]: stage },
        },
      });

      const result = await prepareFeishuRunInputs(request);
      const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
      assert.equal(manifest.schema_version, 1);
      assert.equal(manifest.binding.stage_id, stageId);
      assert.deepEqual(manifest.sources.audio, {
        mode: "replace_original",
        duration_tolerance_seconds: 1.5,
        source: {
          kind: "docx_section",
          anchor_text: "二、PPT草稿+翻录",
        },
      });
    } finally {
      await rm(fixtureData.dataDirectory, { recursive: true, force: true });
      await rm(fixtureData.packageRoot, { recursive: true, force: true });
    }
  }
});

test("keeps Base replacement audio on the schema-v1 replace-original contract", async () => {
  const fixtureData = await fixture();
  try {
    const request = input(fixtureData);
    request.subjectVersion.stages.initial.audio = {
      mode: "replace_original",
      source: { kind: "base_attachment", fieldId: "fld_audio" },
      durationToleranceSeconds: 3,
    };

    const result = await prepareFeishuRunInputs(request);
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.equal(manifest.schema_version, 1);
    assert.deepEqual(manifest.sources.audio, {
      mode: "replace_original",
      duration_tolerance_seconds: 3,
      source: {
        kind: "base_attachment",
        base_token: "bas_demo",
        table_id: "tbl_math",
        record_id: "rec-1",
        field_id: "fld_audio",
      },
    });
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("video-original run inputs emit only the audio mode", async () => {
  const fixtureData = await fixture();
  try {
    const request = input(fixtureData);
    request.subjectVersion.stages.initial.audio = {
      mode: "video_original",
      source: { kind: "docx_section", anchorText: "不应写入" },
      durationToleranceSeconds: 9,
    };

    const result = await prepareFeishuRunInputs(request);
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.deepEqual(manifest.sources.audio, { mode: "video_original" });
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

const EDIT_TEMPLATE = { id: "document_edit_zip", version: 1 };
const PACKAGE_OPTIONS = { selfEdit: false, defaultSfx: true, bgm: false, preset: "politics-fine" };

test("document_edit_zip run inputs hand the subject's package options to the manifest", async () => {
  const fixtureData = await fixture();
  try {
    const request = input(fixtureData);
    request.packageSnapshot.workflowTemplate = EDIT_TEMPLATE;
    request.subjectVersion.packageOptions = PACKAGE_OPTIONS;
    const result = await prepareFeishuRunInputs(request);
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.deepEqual(manifest.package_options, {
      self_edit: false, default_sfx: true, bgm: false, preset: "politics-fine", strength: "中剪",
    });
    assert.equal(result.manifestSha256, sourceManifestSha256(manifest, { workflowTemplate: EDIT_TEMPLATE }));
    // The options are part of the hashed identity: different options, different hash.
    const changed = sourceManifestSha256({ ...manifest, package_options: { ...manifest.package_options, bgm: true } },
      { workflowTemplate: EDIT_TEMPLATE });
    assert.notEqual(changed, result.manifestSha256);
    // A subject that names a strength sends it; the default above only fills an unset one.
    request.subjectVersion.packageOptions = { ...PACKAGE_OPTIONS, strength: "精剪" };
    const strong = await prepareFeishuRunInputs({ ...request, run: { ...request.run, runId: "run-strength" } });
    const strongManifest = JSON.parse(await readFile(strong.manifestPath, "utf8"));
    assert.equal(strongManifest.package_options.strength, "精剪");
    assert.equal(strong.manifestSha256, sourceManifestSha256(strongManifest, { workflowTemplate: EDIT_TEMPLATE }));
    assert.notEqual(strong.manifestSha256, result.manifestSha256);
    // The six edit-strength switches are sent and hashed when the subject has them; an older
    // level-only subject sends none and the package derives them from its strength.
    request.subjectVersion.packageOptions = { ...PACKAGE_OPTIONS, strength: "精剪",
      strengthItems: { pauseCompress: true, pauseHold: false, disfluency: true, noise: true, safeFillers: true, suggestions: true } };
    const switched = await prepareFeishuRunInputs({ ...request, run: { ...request.run, runId: "run-switched" } });
    const switchedManifest = JSON.parse(await readFile(switched.manifestPath, "utf8"));
    assert.deepEqual(switchedManifest.package_options.strength_items,
      { pauseCompress: true, pauseHold: false, disfluency: true, noise: true, safeFillers: true, suggestions: true });
    assert.equal(switchedManifest.package_options.strength, "精剪");
    assert.equal(switched.manifestSha256, sourceManifestSha256(switchedManifest, { workflowTemplate: EDIT_TEMPLATE }));
    assert.notEqual(switched.manifestSha256, strong.manifestSha256);
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("document_edit_zip run inputs name the stage's write-back heading; Lite and unset stages do not", async () => {
  const fixtureData = await fixture();
  try {
    const read = async (template, documentWriteback) => {
      const request = input(fixtureData);
      request.packageSnapshot.workflowTemplate = template;
      if (template === EDIT_TEMPLATE) request.subjectVersion.packageOptions = PACKAGE_OPTIONS;
      const stageId = request.origin.stageId;
      request.subjectVersion.stages[stageId] = { ...request.subjectVersion.stages[stageId], ...(documentWriteback ? { documentWriteback } : {}) };
      const result = await prepareFeishuRunInputs({ ...request, run: { ...request.run, runId: `run-${Math.random().toString(16).slice(2)}` } });
      return { manifest: JSON.parse(await readFile(result.manifestPath, "utf8")), sha: result.manifestSha256 };
    };
    const named = await read(EDIT_TEMPLATE, { anchorText: "视频初审" });
    assert.equal(named.manifest.document.writeback_anchor_text, "视频初审");
    assert.equal(named.sha, sourceManifestSha256(named.manifest, { workflowTemplate: EDIT_TEMPLATE }));
    assert.equal(Object.hasOwn(named.manifest.document, "writeback_insert_after_text"), false);
    const placed = await read(EDIT_TEMPLATE, { anchorText: "视频初审", insertAfterText: "二、录屏" });
    assert.equal(placed.manifest.document.writeback_insert_after_text, "二、录屏");
    assert.equal(placed.sha, sourceManifestSha256(placed.manifest, { workflowTemplate: EDIT_TEMPLATE }));
    assert.notEqual(placed.sha, named.sha);
    const unset = await read(EDIT_TEMPLATE, null);
    assert.equal(Object.hasOwn(unset.manifest.document, "writeback_anchor_text"), false);
    const legacy = await read({ id: "document_draft_zip", version: 1 }, { anchorText: "视频初审" });
    assert.equal(Object.hasOwn(legacy.manifest.document, "writeback_anchor_text"), false);
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("an autoedit initial draft without review comments writes sources.review none; nothing else may", async () => {
  const fixtureData = await fixture();
  try {
    const read = async (template, { stageId = "initial", reviewSource = { kind: "none" } } = {}) => {
      const request = input(fixtureData);
      request.packageSnapshot.workflowTemplate = template;
      if (template === EDIT_TEMPLATE) request.subjectVersion.packageOptions = PACKAGE_OPTIONS;
      const stage = { ...request.subjectVersion.stages.initial, reviewSource };
      request.origin = { ...request.origin, stageId };
      request.subjectVersion.stages = { [stageId]: stage };
      const result = await prepareFeishuRunInputs({ ...request, run: { ...request.run, runId: `run-${Math.random().toString(16).slice(2)}` } });
      return { manifest: JSON.parse(await readFile(result.manifestPath, "utf8")), sha: result.manifestSha256 };
    };
    const none = await read(EDIT_TEMPLATE);
    assert.deepEqual(none.manifest.sources.review, { kind: "none" });
    assert.equal(none.sha, sourceManifestSha256(none.manifest, { workflowTemplate: EDIT_TEMPLATE }));
    const docx = await read(EDIT_TEMPLATE, { reviewSource: { kind: "docx_section", anchorText: "修改意见" } });
    assert.notEqual(docx.sha, none.sha);
    for (const [template, stageId] of [[{ id: "document_draft_zip", version: 1 }, "initial"], [EDIT_TEMPLATE, "first_review"]]) {
      await assert.rejects(read(template, { stageId }), (error) => error.code === "AUTOCUT_SOURCE_INVALID");
    }
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("Lite run inputs never write package options, even if the snapshot carries them", async () => {
  const fixtureData = await fixture();
  try {
    const request = input(fixtureData);
    request.subjectVersion.packageOptions = PACKAGE_OPTIONS;
    const result = await prepareFeishuRunInputs(request);
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
    assert.equal(Object.hasOwn(manifest, "package_options"), false);
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

for (const [label, packageOptions] of [
  ["missing", undefined],
  ["incomplete", { ...PACKAGE_OPTIONS, preset: null }],
]) {
  test(`document_edit_zip run inputs are blocked when the package options are ${label}`, async () => {
    const data = await fixture();
    try {
      const request = input(data);
      request.packageSnapshot.workflowTemplate = EDIT_TEMPLATE;
      if (packageOptions) request.subjectVersion.packageOptions = packageOptions;
      await assert.rejects(prepareFeishuRunInputs(request), { code: "AUTOCUT_PACKAGE_OPTIONS_MISSING" });
      assert.deepEqual(await readdir(data.dataDirectory), []);
      assert.deepEqual(await readdir(data.packageRoot), []);
    } finally {
      await rm(data.dataDirectory, { recursive: true, force: true });
      await rm(data.packageRoot, { recursive: true, force: true });
    }
  });
}

test("the first output keeps the plain name; the second and later end in _v2, _v3", async () => {
  for (const [before, expected] of [[0, "课程001_初稿"], [1, "课程001_初稿_v2"], [2, "课程001_初稿_v3"], [9, "课程001_初稿_v10"]]) {
    const fixtureData = await fixture();
    try {
      const result = await prepareFeishuRunInputs(input(fixtureData, { outputsBefore: before }));
      assert.deepEqual(
        JSON.parse(await readFile(result.executionInputPath, "utf8")),
        { schema_version: 1, artifact_name: expected },
      );
      assert.equal(path.basename(result.packageZipPath), `${expected}.zip`);
    } finally {
      await rm(fixtureData.dataDirectory, { recursive: true, force: true });
      await rm(fixtureData.packageRoot, { recursive: true, force: true });
    }
  }
});

test("a long course name is cut to make room for the version, never the version itself", async () => {
  const fixtureData = await fixture();
  try {
    const result = await prepareFeishuRunInputs(input(fixtureData, {
      outputsBefore: 1,
      controlledContext: {
        documentLinks: ["https://guanghe.feishu.cn/docx/opaque"],
        namingDisplayValue: "长".repeat(300),
        namingValueUnique: true,
      },
    }));
    const name = JSON.parse(await readFile(result.executionInputPath, "utf8")).artifact_name;
    assert.ok(name.endsWith("_v2"), `the tag survived: ${name.slice(-8)}`);
    assert.ok([...name].length <= 180);
  } finally {
    await rm(fixtureData.dataDirectory, { recursive: true, force: true });
    await rm(fixtureData.packageRoot, { recursive: true, force: true });
  }
});

test("a negative or fractional count of earlier outputs is refused", async () => {
  for (const bad of [-1, 1.5, "1", Number.NaN]) {
    const fixtureData = await fixture();
    try {
      await assert.rejects(prepareFeishuRunInputs(input(fixtureData, { outputsBefore: bad })), { code: "AUTOCUT_RUN_INPUT_INVALID" });
    } finally {
      await rm(fixtureData.dataDirectory, { recursive: true, force: true });
      await rm(fixtureData.packageRoot, { recursive: true, force: true });
    }
  }
});
