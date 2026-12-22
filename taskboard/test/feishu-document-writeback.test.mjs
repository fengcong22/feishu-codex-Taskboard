import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createTaskboardServer } from "../server/index.mjs";
import { normalizeSourceManifest } from "../server/feishu-source-manifest.mjs";
import { validatePhasedSubjectConfig } from "../server/feishu-workflow-stages.mjs";
import { validateSubjectConfig as validateBridgeSubject } from "../../src/workflow-config.mjs";

// docs/document-writeback-anchor-design.md: one write-back heading per stage; every stage types
// its own review source heading, the write-back heading never fills it in.
const SUBJECT = "bas_writeback:tbl_civics";
const EDIT = "auto-cut-autoedit";
const OLD_EDIT = "auto-cut-autoedit-old";
const INSERT_EDIT = "auto-cut-autoedit-insert";
const NONE_EDIT = "auto-cut-autoedit-review-none";
const LITE = "Auto-cut-lite";
const OPTIONS = { selfEdit: true, defaultSfx: true, bgm: false, preset: "civics-medium" };
const fields = [
  { fieldId: "fld_status", fieldName: "流程", type: 3, uiType: "SingleSelect", options: [
    { id: "opt_other", name: "其他" }, { id: "opt_initial", name: "初稿" },
    { id: "opt_first", name: "初审" }, { id: "opt_final", name: "终审" },
  ] },
  { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
  { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
];
const TRIGGERS = {
  initial: { optionId: "opt_initial", value: "初稿" },
  first_review: { optionId: "opt_first", value: "初审" },
  final_review: { optionId: "opt_final", value: "终审" },
};

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-writeback-"));
  const zipSource = path.join(directory, "zip-source");
  const workspaces = Object.fromEntries([EDIT, OLD_EDIT, INSERT_EDIT, NONE_EDIT, LITE].map((alias) => [alias, path.join(directory, alias)]));
  await Promise.all([mkdir(zipSource), ...Object.values(workspaces).map((dir) => mkdir(dir))]);
  const editInterface = { workflowTemplate: { id: "document_edit_zip", version: 1 }, artifactKind: "edit_zip", zipOutput: { relativeDirectory: "output" } };
  await writeFile(path.join(workspaces[EDIT], "PACKAGE-MANIFEST.json"), JSON.stringify({
    embedded_runtime: { version: "0.1.0" }, interface: { ...editInterface, inputs: ["document_writeback_anchor"] },
  }));
  await writeFile(path.join(workspaces[INSERT_EDIT], "PACKAGE-MANIFEST.json"), JSON.stringify({
    embedded_runtime: { version: "0.1.0" },
    interface: { ...editInterface, inputs: ["document_writeback_anchor", "document_writeback_insert_after"] },
  }));
  await writeFile(path.join(workspaces[NONE_EDIT], "PACKAGE-MANIFEST.json"), JSON.stringify({
    embedded_runtime: { version: "0.1.0" },
    interface: { ...editInterface, inputs: ["document_writeback_anchor", "draft_review_none"] },
  }));
  await writeFile(path.join(workspaces[OLD_EDIT], "PACKAGE-MANIFEST.json"), JSON.stringify({
    embedded_runtime: { version: "0.1.0" }, interface: editInterface,
  }));
  const synced = [];
  const record = (alias, extra = {}) => ({
    alias, name: alias, projectId: alias.toLowerCase(), workspacePath: workspaces[alias], zipSourceDirectory: zipSource,
    prompt: "trusted package prompt", state: "enabled", revision: 1, maxConcurrent: 1, ...extra,
  });
  const edit = { workflowTemplate: { id: "document_edit_zip", version: 1 } };
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuPackages: { packages: { [EDIT]: record(EDIT, edit), [OLD_EDIT]: record(OLD_EDIT, edit),
      [INSERT_EDIT]: record(INSERT_EDIT, edit), [NONE_EDIT]: record(NONE_EDIT, edit), [LITE]: record(LITE) } },
    feishuWorkflowSync: async (subject) => { synced.push(structuredClone(subject)); return { ok: true }; },
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  async function request(route, body, method = body === undefined ? "GET" : "POST") {
    const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
      method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  }
  const catalog = await request("/api/local/feishu/workflow/catalog", { baseToken: "bas_writeback", baseName: "回写测试",
    tables: [{ tableId: "tbl_civics", tableName: "道法", fields: structuredClone(fields) }] });
  assert.equal(catalog.status, 201, JSON.stringify(catalog.body));
  const profileRoute = (alias) => `/api/local/feishu/subjects/${encodeURIComponent(SUBJECT)}/package-workflow-drafts/${encodeURIComponent(alias)}`;
  const subjectRoute = `/api/local/feishu/workflow/subjects/${encodeURIComponent(SUBJECT)}`;
  return {
    synced, request,
    getProfile: async (alias) => (await request(profileRoute(alias))).body,
    /** Save `alias`'s profile with the given stages enabled and write-back headings. */
    async save(alias, { enabled = ["initial"], headings = {}, reviewSources = {} } = {}) {
      const profile = (await request(profileRoute(alias))).body;
      const config = {
        ...profile.config,
        statusField: { fieldId: "fld_status", fieldName: "流程" },
        documentField: { fieldId: "fld_document", fieldName: "素材文档" },
        namingField: { fieldId: "fld_name", fieldName: "命名" },
        stages: Object.fromEntries(Object.entries(profile.config.stages).map(([stageId, value]) => {
          const { documentWriteback: _previous, ...rest } = value;
          return [stageId, {
            ...rest,
            enabled: enabled.includes(stageId),
            artifactTargetPath: path.join(directory, "stage-output"),
            trigger: { fieldId: "fld_status", fieldName: "流程", ...TRIGGERS[stageId] },
            ...(reviewSources[stageId] === undefined ? {} : { reviewSource: reviewSources[stageId] }),
            ...(headings[stageId] === undefined ? {} : {
              documentWriteback: typeof headings[stageId] === "string" ? { anchorText: headings[stageId] } : headings[stageId],
            }),
          }];
        })),
        upload: { ...profile.config.upload, artifactSourceMode: "driver_report", artifactSourcePath: zipSource },
        ...(alias === LITE ? {} : { packageOptions: OPTIONS }),
      };
      return request(profileRoute(alias), { expectedRevision: profile.revision, config }, "PUT");
    },
    async enable(alias) {
      const profile = (await request(profileRoute(alias))).body;
      const subject = (await request(subjectRoute)).body.subject;
      return request(`${profileRoute(alias)}/enable`, { expectedRevision: profile.revision, expectedVersion: subject.configVersion });
    },
  };
}

test("revision stages keep their own typed review source when write-back headings are set", async (t) => {
  const f = await fixture(t);
  const saved = await f.save(EDIT, {
    enabled: ["initial", "first_review"],
    headings: { initial: "三、视频初审", first_review: "四、视频终审" },
    reviewSources: { first_review: { kind: "docx_section", anchorText: "老师初审意见" } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const stages = saved.body.config.stages;
  assert.deepEqual(stages.initial.documentWriteback, { anchorText: "三、视频初审" });
  assert.deepEqual(stages.first_review.reviewSource, { kind: "docx_section", anchorText: "老师初审意见" });
  // A stage whose review source was not touched keeps what it had; the previous heading is not copied in.
  assert.deepEqual(stages.final_review.reviewSource, { kind: "docx_section", anchorText: "修改意见" });
  assert.equal(stages.initial.reviewSource.anchorText, "修改意见");

  const enabled = await f.enable(EDIT);
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  const bridge = f.synced.at(-1).stages;
  assert.deepEqual(bridge.first_review.documentWriteback, { anchorText: "四、视频终审" });
  assert.equal(bridge.first_review.reviewSource.anchorText, "老师初审意见");
  assert.equal(Object.hasOwn(bridge.final_review, "documentWriteback"), false);
});

test("activation requires a heading for each enabled stage and the one before a revision", async (t) => {
  const f = await fixture(t);
  for (const [enabled, headings, code, stage] of [
    [["initial"], {}, "DOCUMENT_WRITEBACK_REQUIRED", "initial"],
    [["first_review"], { first_review: "视频终审" }, "DOCUMENT_WRITEBACK_REQUIRED", "initial"],
    [["initial", "first_review"], { initial: "视频初审", first_review: "视频初审" }, "DOCUMENT_WRITEBACK_DUPLICATE", "first_review"],
  ]) {
    assert.equal((await f.save(EDIT, { enabled, headings })).status, 200);
    const result = await f.enable(EDIT);
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.equal(result.body.error.code, code);
    assert.match(JSON.stringify(result.body.error), new RegExp(`stages\\.${stage}\\.`));
  }
  assert.equal(f.synced.length, 0);
  // the stage before a revision needs a heading even when it is not enabled here
  assert.equal((await f.save(EDIT, { enabled: ["first_review"], headings: { initial: "视频初审", first_review: "视频终审" } })).status, 200);
  const enabled = await f.enable(EDIT);
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
});

test("a package that does not declare the input keeps the fixed headings", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.save(OLD_EDIT)).status, 200);
  const plain = await f.enable(OLD_EDIT);
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal((await f.save(OLD_EDIT, { headings: { initial: "视频初审" } })).status, 200);   // a draft may hold one
  const refused = await f.enable(OLD_EDIT);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "DOCUMENT_WRITEBACK_UNSUPPORTED");
});

test("only document_edit_zip subjects may name a write-back heading", async (t) => {
  const f = await fixture(t);
  const lite = await f.save(LITE, { headings: { initial: "视频初审" } });
  assert.equal(lite.status, 400, JSON.stringify(lite.body));
  assert.equal(lite.body.error.code, "DOCUMENT_WRITEBACK_UNSUPPORTED");
  assert.equal((await f.getProfile(LITE)).revision, 0);
});

test("write-back headings are validated by Taskboard and Bridge alike", () => {
  const stage = (documentWriteback, enabled = true) => ({
    enabled, trigger: { fieldId: "fld_status", fieldName: "流程", ...(enabled ? TRIGGERS.initial : { optionId: null, value: null }) },
    videoSource: { kind: "docx_section", anchorText: "录屏" }, reviewSource: { kind: "docx_section", anchorText: "意见" },
    audio: { mode: "video_original" }, nameSuffix: "_初稿", ...(documentWriteback === undefined ? {} : { documentWriteback }),
  });
  const subject = (initial) => ({
    statusField: { fieldId: "fld_status", fieldName: "流程" }, documentField: { fieldId: "fld_document", fieldName: "素材文档" },
    namingField: { fieldId: "fld_name", fieldName: "命名" },
    stages: { initial, first_review: stage(undefined, false), final_review: stage(undefined, false) },
  });
  for (const bad of [{ anchorText: 7 }, { anchorText: "长".repeat(513) }, { anchorText: "a", path: "C:\\x" }]) {
    assert.throws(() => validatePhasedSubjectConfig(subject(stage(bad))));
  }
  const ok = validatePhasedSubjectConfig(subject(stage({ anchor_text: "  视频初审 " })));
  assert.deepEqual(ok.stages.initial.documentWriteback, { anchorText: "视频初审" });
  // The write-back heading does not overwrite a revision stage's typed review source.
  assert.deepEqual(ok.stages.first_review.reviewSource, { kind: "docx_section", anchorText: "意见" });
  assert.equal(Object.hasOwn(validatePhasedSubjectConfig(subject(stage(null))).stages.initial, "documentWriteback"), false);

  const bridgeStage = (documentWriteback) => validateBridgeSubject({
    subjectKey: SUBJECT, baseToken: "bas_writeback", tableId: "tbl_civics", tableName: "道法", lifecycle: "enabled", configVersion: 1,
    ...subject(stage(documentWriteback)), packageRoute: { routeMode: "fixed", packageAlias: EDIT },
  }).stages.initial;
  assert.deepEqual(bridgeStage({ anchorText: "视频初审" }).documentWriteback, { anchorText: "视频初审" });
  assert.equal(Object.hasOwn(bridgeStage(undefined), "documentWriteback"), false);
  assert.throws(() => bridgeStage({ anchorText: "" }));
});

test("only an autoedit source manifest carries the write-back heading", () => {
  const manifest = {
    binding: { task_id: "t1", run_id: "r1", subject_key: SUBJECT, config_version: 1, stage_id: "initial", event_id: "e1" },
    document: { field_id: "fld_document", url: "https://example.feishu.cn/docx/doc1", writeback_anchor_text: "视频初审" },
    sources: { video: { kind: "docx_section", anchor_text: "录屏" }, review: { kind: "docx_section", anchor_text: "意见" }, audio: { mode: "video_original" } },
  };
  const edit = normalizeSourceManifest(manifest, { workflowTemplate: { id: "document_edit_zip", version: 1 } });
  assert.equal(edit.document.writeback_anchor_text, "视频初审");
  assert.throws(() => normalizeSourceManifest(manifest, { workflowTemplate: { id: "document_draft_zip", version: 1 } }),
    { code: "SOURCE_MANIFEST_FIELD_UNSUPPORTED" });
});

test("a package that declares the insert-after input accepts where a missing heading is created", async (t) => {
  const f = await fixture(t);
  const saved = await f.save(INSERT_EDIT, { enabled: ["initial", "first_review"], headings: {
    initial: { anchorText: "视频初审", insertAfterText: "  二、录屏 " }, first_review: "视频终审",
  } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.config.stages.initial.documentWriteback, { anchorText: "视频初审", insertAfterText: "二、录屏" });
  assert.deepEqual(saved.body.config.stages.first_review.documentWriteback, { anchorText: "视频终审" });
  const enabled = await f.enable(INSERT_EDIT);
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.deepEqual(f.synced.at(-1).stages.initial.documentWriteback, { anchorText: "视频初审", insertAfterText: "二、录屏" });

  for (const bad of [
    { insertAfterText: "二、录屏" },                                   // no heading of its own
    { anchorText: "视频初审", insertAfterText: "   " },
    { anchorText: "视频初审", insertAfterText: "长".repeat(513) },
    { anchorText: "视频初审", insertAfterText: " 视频初审 " },
  ]) {
    const result = await f.save(INSERT_EDIT, { headings: { initial: bad } });
    assert.equal(result.status, 400, JSON.stringify(bad));
  }
});

test("a package without the insert-after input refuses it at activation", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.save(EDIT, { headings: { initial: { anchorText: "视频初审", insertAfterText: "录屏" } } })).status, 200);
  const refused = await f.enable(EDIT);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "DOCUMENT_WRITEBACK_INSERT_AFTER_UNSUPPORTED");
  assert.match(JSON.stringify(refused.body.error), /stages\.initial\.documentWriteback\.insertAfterText/);
  assert.equal(f.synced.length, 0);
  assert.equal((await f.save(EDIT, { headings: { initial: "视频初审" } })).status, 200);
  assert.equal((await f.enable(EDIT)).status, 200);
});

test("Bridge and the source manifest validate the insert-after heading", () => {
  const stage = (documentWriteback) => ({
    enabled: true, trigger: { fieldId: "fld_status", fieldName: "流程", ...TRIGGERS.initial },
    videoSource: { kind: "docx_section", anchorText: "录屏" }, reviewSource: { kind: "docx_section", anchorText: "意见" },
    audio: { mode: "video_original" }, nameSuffix: "_初稿", documentWriteback,
  });
  const off = { ...stage(undefined), enabled: false, trigger: { fieldId: "fld_status", fieldName: "流程", optionId: null, value: null } };
  delete off.documentWriteback;
  const bridgeStage = (documentWriteback) => validateBridgeSubject({
    subjectKey: SUBJECT, baseToken: "bas_writeback", tableId: "tbl_civics", tableName: "道法", lifecycle: "enabled", configVersion: 1,
    statusField: { fieldId: "fld_status", fieldName: "流程" }, documentField: { fieldId: "fld_document", fieldName: "素材文档" },
    namingField: { fieldId: "fld_name", fieldName: "命名" },
    stages: { initial: stage(documentWriteback), first_review: off, final_review: off },
    packageRoute: { routeMode: "fixed", packageAlias: EDIT },
  }).stages.initial;
  assert.deepEqual(bridgeStage({ anchorText: "视频初审", insertAfterText: "录屏" }).documentWriteback,
    { anchorText: "视频初审", insertAfterText: "录屏" });
  for (const bad of [{ anchorText: "视频初审", insertAfterText: "" }, { anchorText: "视频初审", insertAfterText: "视频初审" },
    { anchorText: "视频初审", insertAfterText: "长".repeat(513) }]) {
    assert.throws(() => bridgeStage(bad), JSON.stringify(bad));
  }

  const manifest = (document) => ({
    binding: { task_id: "t1", run_id: "r1", subject_key: SUBJECT, config_version: 1, stage_id: "initial", event_id: "e1" },
    document: { field_id: "fld_document", url: "https://example.feishu.cn/docx/doc1", ...document },
    sources: { video: { kind: "docx_section", anchor_text: "录屏" }, review: { kind: "docx_section", anchor_text: "意见" }, audio: { mode: "video_original" } },
  });
  const editTemplate = { workflowTemplate: { id: "document_edit_zip", version: 1 } };
  const edit = normalizeSourceManifest(manifest({ writeback_anchor_text: "视频初审", writeback_insert_after_text: "录屏" }), editTemplate);
  assert.equal(edit.document.writeback_insert_after_text, "录屏");
  assert.throws(() => normalizeSourceManifest(manifest({ writeback_insert_after_text: "录屏" }), editTemplate));
  assert.throws(() => normalizeSourceManifest(manifest({ writeback_anchor_text: "视频初审", writeback_insert_after_text: "" }), editTemplate));
  assert.throws(() => normalizeSourceManifest(
    manifest({ writeback_anchor_text: "视频初审", writeback_insert_after_text: "录屏" }),
    { workflowTemplate: { id: "document_draft_zip", version: 1 } },
  ), { code: "SOURCE_MANIFEST_FIELD_UNSUPPORTED" });
});

test("an initial draft may read no review comments only with a package that declares it", async (t) => {
  const f = await fixture(t);
  const none = { initial: { kind: "none" } };
  const saved = await f.save(NONE_EDIT, { enabled: ["initial", "first_review"], reviewSources: none,
    headings: { initial: "视频初审", first_review: "视频终审" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.config.stages.initial.reviewSource, { kind: "none" });
  // The revision keeps its own review source; the draft's write-back heading is not copied into it.
  assert.deepEqual(saved.body.config.stages.first_review.reviewSource, { kind: "docx_section", anchorText: "修改意见" });
  const enabled = await f.enable(NONE_EDIT);
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.deepEqual(f.synced.at(-1).stages.initial.reviewSource, { kind: "none" });

  // Extra keys, and none on a revision stage, are refused outright.
  for (const reviewSources of [{ initial: { kind: "none", anchorText: "修改意见" } }, { final_review: { kind: "none" } }]) {
    const result = await f.save(NONE_EDIT, { reviewSources });
    assert.equal(result.status, 400, JSON.stringify(reviewSources));
  }
  // A package without the capability, and Lite, refuse it on save.
  for (const alias of [EDIT, LITE]) {
    const refused = await f.save(alias, { reviewSources: none, headings: alias === LITE ? {} : { initial: "视频初审" } });
    assert.ok([400, 409].includes(refused.status), JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "REVIEW_SOURCE_NONE_UNSUPPORTED", JSON.stringify(refused.body));
  }
});

test("Bridge and the source manifest accept review none only for an autoedit initial draft", () => {
  const stage = (reviewSource, overrides = {}) => ({
    enabled: true, trigger: { fieldId: "fld_status", fieldName: "流程", ...TRIGGERS.initial },
    videoSource: { kind: "docx_section", anchorText: "录屏" }, reviewSource,
    audio: { mode: "video_original" }, nameSuffix: "_初稿", ...overrides,
  });
  const off = (reviewSource) => stage(reviewSource, { enabled: false, trigger: { fieldId: "fld_status", fieldName: "流程", optionId: null, value: null } });
  const docx = { kind: "docx_section", anchorText: "意见" };
  const bridge = (stages) => validateBridgeSubject({
    subjectKey: SUBJECT, baseToken: "bas_writeback", tableId: "tbl_civics", tableName: "道法", lifecycle: "enabled", configVersion: 1,
    statusField: { fieldId: "fld_status", fieldName: "流程" }, documentField: { fieldId: "fld_document", fieldName: "素材文档" },
    namingField: { fieldId: "fld_name", fieldName: "命名" },
    stages, packageRoute: { routeMode: "fixed", packageAlias: NONE_EDIT },
  }).stages;
  assert.deepEqual(bridge({ initial: stage({ kind: "none" }), first_review: off(docx), final_review: off(docx) }).initial.reviewSource,
    { kind: "none" });
  assert.throws(() => bridge({ initial: stage({ kind: "none", anchorText: "意见" }), first_review: off(docx), final_review: off(docx) }));
  assert.throws(() => bridge({ initial: stage(docx), first_review: off({ kind: "none" }), final_review: off(docx) }));

  const manifest = (stageId) => ({
    binding: { task_id: "t1", run_id: "r1", subject_key: SUBJECT, config_version: 1, stage_id: stageId, event_id: "e1" },
    document: { field_id: "fld_document", url: "https://example.feishu.cn/docx/doc1" },
    sources: { video: { kind: "docx_section", anchor_text: "录屏" }, review: { kind: "none" }, audio: { mode: "video_original" } },
  });
  const editTemplate = { workflowTemplate: { id: "document_edit_zip", version: 1 } };
  assert.deepEqual(normalizeSourceManifest(manifest("initial"), editTemplate).sources.review, { kind: "none" });
  // 修改初稿 reads the editor's notes on the latest version, not the comments section: allowed.
  const revise = normalizeSourceManifest({ ...manifest("initial"), initial_trigger: "revise" }, editTemplate);
  assert.deepEqual([revise.sources.review, revise.initial_trigger], [{ kind: "none" }, "revise"]);
  assert.throws(() => normalizeSourceManifest(manifest("first_review"), editTemplate));
  const extra = manifest("initial");
  extra.sources.review.anchor_text = "意见";
  assert.throws(() => normalizeSourceManifest(extra, editTemplate));
  assert.throws(() => normalizeSourceManifest(manifest("initial"), { workflowTemplate: { id: "document_draft_zip", version: 1 } }));
});
