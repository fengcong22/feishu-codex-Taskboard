import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  canonicalSha256,
  createSourceManifest,
  readSourceManifest,
  writeSourceManifest,
} from "../server/feishu-source-manifest.mjs";

function input(overrides = {}) {
  return {
    binding: {
      task_id: "task-1",
      run_id: "run-1",
      subject_key: "bas_demo:tbl_subject",
      config_version: 7,
      stage_id: "initial",
      event_id: "event-1",
    },
    document: {
      field_id: "fld_document",
      url: "https://example.feishu.cn/docx/AbCdEf",
    },
    sources: {
      video: { kind: "docx_section", anchor_text: "录屏" },
      review: { kind: "docx_section", anchor_text: "修改意见" },
      audio: { mode: "video_original" },
    },
    ...overrides,
  };
}

test("creates a stable manifest and digest independent of object insertion order", () => {
  const first = createSourceManifest(input());
  const second = createSourceManifest({
    sources: input().sources,
    document: input().document,
    binding: input().binding,
  });
  assert.equal(first.schema_version, 1);
  assert.equal(first.sha256, second.sha256);
  assert.equal(first.sha256, canonicalSha256(first.manifest));
  assert.equal(first.manifest.binding.stage_id, "initial");
});

test("preserves composite Bridge event IDs and their distinct canonical digests", () => {
  const digests = new Set();
  for (const eventId of [
    "event-1",
    "event-1:fld_review",
    "event-1:tbl_subject:rec_1:abc123:0:fld_review",
    "feishu:bas_demo:tbl_subject:rec_1:abc123:0:fld_review",
    "event-1_fld_review",
    `e:${"a".repeat(254)}`,
  ]) {
    const value = input();
    value.binding.event_id = eventId;
    const created = createSourceManifest(value);
    assert.equal(created.manifest.binding.event_id, eventId);
    assert.equal(createSourceManifest(created.manifest).sha256, created.sha256);
    assert.ok(!digests.has(created.sha256), "distinct event IDs must retain distinct identities");
    digests.add(created.sha256);
  }
});

test("rejects malformed composite event IDs without weakening other ID fields", () => {
  for (const eventId of [
    "", ":event", "event:", "event::field", "event:../field", "event:field/name",
    "event:field\\name", "event:field name", "event:field\nname", "event:field\0name",
    "event:field;command", "event:%3Afield", `e:${"a".repeat(255)}`,
  ]) {
    const value = input();
    value.binding.event_id = eventId;
    assert.throws(() => createSourceManifest(value), /binding\.event_id is invalid/u);
  }
  for (const field of ["task_id", "run_id"]) {
    const value = input();
    value.binding[field] = "id:segment";
    assert.throws(() => createSourceManifest(value), new RegExp(`binding\\.${field} is invalid`, "u"));
  }
  const value = input();
  value.document.field_id = "fld:document";
  assert.throws(() => createSourceManifest(value), /document\.field_id is invalid/u);
  for (const field of ["base_token", "table_id", "record_id"]) {
    const value = input();
    value.record = { base_token: "bas_demo", table_id: "tbl_subject", record_id: "rec_1", [field]: "id:segment" };
    assert.throws(() => createSourceManifest(value), new RegExp(`record\\.${field} is invalid`, "u"));
  }
});

test("accepts canonical official HTTPS Feishu Docx and Wiki document URLs", () => {
  for (const url of [
    "https://guanghe.feishu.cn/docx/Docx_123-token",
    "https://guanghe.feishu.cn/wiki/Wiki_123-token",
  ]) {
    const created = createSourceManifest(input({
      document: { field_id: "fld_document", url },
    }));
    assert.equal(created.manifest.document.url, url);
  }
});

test("rejects a non-canonical Feishu Docx token", () => {
  assert.throws(
    () => createSourceManifest(input({
      document: {
        field_id: "fld_document",
        url: "https://guanghe.feishu.cn/docx/token.with-dot",
      },
    })),
    /document\.url must be an HTTPS Feishu Docx or Wiki URL/u,
  );
});

test("rejects a non-canonical Feishu Wiki token", () => {
  assert.throws(
    () => createSourceManifest(input({
      document: {
        field_id: "fld_document",
        url: "https://guanghe.feishu.cn/wiki/%2F",
      },
    })),
    /document\.url must be an HTTPS Feishu Docx or Wiki URL/u,
  );
});

for (const [name, url] of [
  ["empty userinfo", "https://@guanghe.feishu.cn/wiki/Token"],
  ["an authority control character", "https://guanghe.feishu.\tcn/wiki/Token"],
  ["a dot segment", "https://guanghe.feishu.cn/wiki/Extra/../Token"],
  ["a doubled slash and dot segment", "https://guanghe.feishu.cn/wiki//../Token"],
]) {
  test(`rejects a Feishu document URL containing ${name}`, () => {
    assert.throws(
      () => createSourceManifest(input({
        document: { field_id: "fld_document", url },
      })),
      /document\.url must be an HTTPS Feishu Docx or Wiki URL/u,
    );
  });
}

test("rejects non-document Feishu URLs with the allowed document types", () => {
  assert.throws(
    () => createSourceManifest(input({
      document: {
        field_id: "fld_document",
        url: "https://guanghe.feishu.cn/base/UnsupportedBaseToken",
      },
    })),
    /document\.url must be an HTTPS Feishu Docx or Wiki URL/u,
  );
});

test("base attachment sources inherit the canonical record identity used by Auto-Cut", () => {
  const created = createSourceManifest(input({
    binding: {
      task_id: "task-1",
      run_id: "run-1",
      subject_key: "bas_demo:tbl_math",
      config_version: 7,
      stage_id: "initial",
      event_id: "evt-1",
    },
    record: {
      base_token: "bas_demo",
      table_id: "tbl_math",
      record_id: "rec_1",
    },
    document: {
      field_id: "fld_document",
      url: "https://guanghe.feishu.cn/docx/opaque-token",
    },
    sources: {
      video: { kind: "base_attachment", field_id: "fld_video" },
      review: { kind: "docx_section", anchor_text: "review" },
      audio: {
        mode: "replace_original",
        duration_tolerance_seconds: 3,
        source: { kind: "base_attachment", field_id: "fld_audio" },
      },
    },
  }));
  const recordIdentity = {
    base_token: "bas_demo",
    table_id: "tbl_math",
    record_id: "rec_1",
  };
  assert.deepEqual(created.manifest.sources.video, {
    kind: "base_attachment",
    ...recordIdentity,
    field_id: "fld_video",
  });
  assert.deepEqual(created.manifest.sources.audio.source, {
    kind: "base_attachment",
    ...recordIdentity,
    field_id: "fld_audio",
  });
  assert.equal(created.sha256, "f77a0143746714042bfd0373710ce9141131f483d9672f7f35b923b7b1350b5d");
});

test("preserves numbered Docx replacement audio on the schema-v1 contract", () => {
  const created = createSourceManifest(input({
    sources: {
      ...input().sources,
      audio: {
        mode: "replace_original",
        duration_tolerance_seconds: 1.5,
        source: {
          kind: "docx_section",
          anchor_text: "二、PPT草稿+翻录",
        },
      },
    },
  }));

  assert.equal(created.manifest.schema_version, 1);
  assert.deepEqual(created.manifest.sources.audio, {
    mode: "replace_original",
    duration_tolerance_seconds: 1.5,
    source: {
      kind: "docx_section",
      anchor_text: "二、PPT草稿+翻录",
    },
  });
});

test("canonical video-original audio contains no inactive replacement properties", () => {
  const created = createSourceManifest(input({
    sources: {
      ...input().sources,
      audio: {
        mode: "video_original",
        duration_tolerance_seconds: 8,
        source: { kind: "docx_section", anchor_text: "不应写入" },
      },
    },
  }));

  assert.deepEqual(created.manifest.sources.audio, { mode: "video_original" });
});

test("rejects a manifest that promotes a local path or command", () => {
  assert.throws(
    () => createSourceManifest({ ...input(), command: "powershell" }),
    /unsupported|command/i,
  );
  assert.throws(
    () => createSourceManifest({ ...input(), sources: { ...input().sources, video: { kind: "docx_section", anchor_text: "录屏", path: "C:\\video.mp4" } } }),
    /unsupported|path/i,
  );
});

test("writes and reads the exact canonical manifest", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-source-manifest-"));
  try {
    const target = path.join(directory, "source-manifest.json");
    const value = input();
    value.binding.event_id = "evt-roundtrip:fld_review";
    const created = await writeSourceManifest(target, value);
    const loaded = await readSourceManifest(target);
    assert.equal(loaded.sha256, created.sha256);
    assert.deepEqual(loaded.manifest, created.manifest);
    assert.match(await readFile(target, "utf8"), /"schema_version"\s*:\s*1/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const EDIT_TEMPLATE = { id: "document_edit_zip", version: 1 };
const MANIFEST_OPTIONS = { self_edit: true, default_sfx: true, bgm: false, preset: "civics-medium" };

test("package_options is accepted only for a document_edit_zip run and is part of the digest", () => {
  const created = createSourceManifest(input({ package_options: MANIFEST_OPTIONS }), { workflowTemplate: EDIT_TEMPLATE });
  assert.deepEqual(created.manifest.package_options, MANIFEST_OPTIONS);
  assert.notEqual(created.sha256, createSourceManifest(input(), { workflowTemplate: EDIT_TEMPLATE }).sha256);
  for (const workflowTemplate of [undefined, { id: "document_draft_zip", version: 1 }]) {
    assert.throws(
      () => createSourceManifest(input({ package_options: MANIFEST_OPTIONS }), { workflowTemplate }),
      (error) => error.code === "SOURCE_MANIFEST_FIELD_UNSUPPORTED" && /manifest\.package_options is unsupported/u.test(error.message),
    );
  }
});

test("package_options must hold exactly the four set options", () => {
  for (const value of [
    { ...MANIFEST_OPTIONS, bgm: null },
    { ...MANIFEST_OPTIONS, preset: "unknown-preset" },
    { ...MANIFEST_OPTIONS, extra: true },
    { self_edit: true, default_sfx: true, bgm: false },
    "civics-medium",
  ]) {
    assert.throws(() => createSourceManifest(input({ package_options: value }), { workflowTemplate: EDIT_TEMPLATE }),
      /SOURCE_MANIFEST_INVALID: package_options/u);
  }
});

test("a document_edit_zip manifest round-trips its package_options through disk", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "source-manifest-options-"));
  try {
    const target = path.join(directory, "source-manifest.json");
    const written = await writeSourceManifest(target, input({ package_options: MANIFEST_OPTIONS }), { workflowTemplate: EDIT_TEMPLATE });
    const loaded = await readSourceManifest(target, { workflowTemplate: EDIT_TEMPLATE });
    assert.equal(loaded.sha256, written.sha256);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")).package_options, MANIFEST_OPTIONS);
    await assert.rejects(readSourceManifest(target), { code: "SOURCE_MANIFEST_FIELD_UNSUPPORTED" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a VM video carries its acquisition receipt and is a video source only", () => {
  const vm = {
    kind: "vm",
    vmid: "0123456789abcdef01234567",
    sha256: "a".repeat(64),
    bytes: 1234567,
    duration_ms: 600000,
    receipt: "C:/jobs/run-1/acquisition.json",
  };
  const sources = { ...input().sources, video: vm };
  const created = createSourceManifest(input({ sources }), { workflowTemplate: EDIT_TEMPLATE });
  assert.deepEqual(created.manifest.sources.video, vm);
  for (const bad of [
    { ...vm, vmid: "0123456789abcdef0123456" },              // 23 hex
    { ...vm, vmid: "0123456789ABCDEF01234567" },              // not lower case
    { ...vm, sha256: "a".repeat(63) },
    { ...vm, bytes: 0 },
    { ...vm, bytes: "1234567" },
    { ...vm, duration_ms: -1 },
    { ...vm, receipt: "acquisition.json" },                   // not absolute
    { ...vm, note: "x" },
  ]) {
    assert.throws(() => createSourceManifest(input({ sources: { ...sources, video: bad } }), { workflowTemplate: EDIT_TEMPLATE }),
      /SOURCE_MANIFEST_INVALID: sources\.video/u);
  }
  // the review section keeps its two kinds, and Lite keeps its two kinds
  assert.throws(() => createSourceManifest(input({ sources: { ...sources, review: vm } }), { workflowTemplate: EDIT_TEMPLATE }),
    /SOURCE_MANIFEST_INVALID: sources\.review/u);
  assert.throws(() => createSourceManifest(input({ sources }), { workflowTemplate: "review_document_zip" }),
    /SOURCE_MANIFEST_INVALID: sources\.video/u);
});
