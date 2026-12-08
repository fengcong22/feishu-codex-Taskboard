import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createBridgeServer } from "../../src/server.mjs";
import { createWorkflowConfigStore } from "../../src/workflow-config-store.mjs";
import { createTaskboardServer } from "../server/index.mjs";

async function fixture(options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-api-"));
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuPackages: {
      packages: {
        "Auto-cut-A": {
          projectId: "auto-cut-a",
          workspacePath: directory,
          prompt: "fixture prompt",
        },
      },
    },
    feishuWorkflowSync: async () => ({ ok: true }),
    ...options,
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, baseUrl: `http://127.0.0.1:${address.port}`, directory };
}

async function metadataRefreshFixture() {
  const bridgeSecret = "metadata-refresh-secret";
  const requests = [];
  let reply = {
    status: 200,
    body: {
      baseToken: "bas_refresh",
      baseName: "课程表",
      tables: [{ tableId: "tbl_math", tableName: "数学", fields: [] }],
    },
  };
  const bridge = createServer(async (incoming, response) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    requests.push({
      route: incoming.url,
      client: incoming.headers["x-feishu-bridge-client"],
      secret: incoming.headers["x-feishu-bridge-secret"],
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
    });
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const testFixture = await fixture({
    feishuBridgeUrl: `http://127.0.0.1:${bridge.address().port}`,
    feishuBridgeSecret: bridgeSecret,
  });
  const seeded = await request(testFixture.baseUrl, "/api/local/feishu/workflow/catalog", {
    method: "POST",
    body: { ...reply.body, sourceUrlLabel: "https://example.feishu.cn/wiki/wik_original" },
  });
  assert.equal(seeded.response.status, 201);
  return {
    ...testFixture,
    requests,
    setReply: (next) => { reply = next; },
    close: async () => {
      await testFixture.app.close();
      await new Promise((resolve) => bridge.close(resolve));
      await rm(testFixture.directory, { recursive: true, force: true });
    },
  };
}

async function subscriptionFixture({ reply = null } = {}) {
  const bridgeSecret = "subscription-bridge-secret";
  const requests = [];
  const bridge = createServer(async (incoming, response) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    requests.push({
      route: incoming.url,
      method: incoming.method,
      client: incoming.headers["x-feishu-bridge-client"],
      secret: incoming.headers["x-feishu-bridge-secret"],
      body: Buffer.concat(chunks).toString("utf8"),
    });
    if (reply) {
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify(reply.body));
      return;
    }
    const subscribed = incoming.method === "POST";
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ subscription: { subscribed } }));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const testFixture = await fixture({
    feishuBridgeUrl: `http://127.0.0.1:${bridge.address().port}`,
    feishuBridgeSecret: bridgeSecret,
  });
  const seeded = await request(testFixture.baseUrl, "/api/local/feishu/workflow/catalog", {
    method: "POST",
    body: {
      baseToken: "bas_subscription",
      baseName: "订阅测试表",
      tables: [{ tableId: "tbl_subscription", tableName: "课程", fields: [] }],
    },
  });
  assert.equal(seeded.response.status, 201);
  return {
    ...testFixture,
    requests,
    close: async () => {
      await testFixture.app.close();
      await new Promise((resolve) => bridge.close(resolve));
      await rm(testFixture.directory, { recursive: true, force: true });
    },
  };
}

test("proxies subscription reads and mutations for configured Bases only", async () => {
  const data = await subscriptionFixture();
  try {
    const route = "/api/local/feishu/workflow/bases/bas_subscription/subscription";
    for (const [method, expected] of [["GET", false], ["POST", true], ["DELETE", false]]) {
      const result = await request(data.baseUrl, route, method === "GET" ? {} : { method, body: {} });
      assert.equal(result.response.status, 200);
      assert.deepEqual(result.body, { subscription: { subscribed: expected } });
    }
    assert.deepEqual(data.requests, [
      { route: "/api/feishu/workflow/bases/bas_subscription/subscription", method: "GET", client: "taskboard", secret: "subscription-bridge-secret", body: "" },
      { route: "/api/feishu/workflow/bases/bas_subscription/subscription", method: "POST", client: "taskboard", secret: "subscription-bridge-secret", body: "{}" },
      { route: "/api/feishu/workflow/bases/bas_subscription/subscription", method: "DELETE", client: "taskboard", secret: "subscription-bridge-secret", body: "{}" },
    ]);

    const unknown = await request(data.baseUrl, "/api/local/feishu/workflow/bases/bas_unknown/subscription");
    assert.equal(unknown.response.status, 404);
    assert.equal(unknown.body.error.code, "BASE_NOT_FOUND");
    assert.equal(data.requests.length, 3);
  } finally {
    await data.close();
  }
});

test("passes a Bridge subscription rate limit through as a distinct safe error", async () => {
  const data = await subscriptionFixture({
    reply: { status: 429, body: { error: { code: "FEISHU_SUBSCRIPTION_RATE_LIMITED", message: "Bridge request failed" } } },
  });
  try {
    const result = await request(data.baseUrl, "/api/local/feishu/workflow/bases/bas_subscription/subscription");
    assert.equal(result.response.status, 429);
    assert.equal(result.body.error.code, "FEISHU_SUBSCRIPTION_RATE_LIMITED");
    assert.equal(result.body.error.message, "飞书订阅状态查询过于频繁，请稍后自动重试");
  } finally {
    await data.close();
  }
});

test("refresh metadata reads the saved Base directly with Bridge authentication", async () => {
  const data = await metadataRefreshFixture();
  try {
    const field = {
      fieldId: "fld_new", fieldName: "新增状态", type: 3, uiType: "SingleSelect",
      options: [{ id: "opt_new", name: "新选项" }],
    };
    data.setReply({ status: 200, body: {
      baseToken: "bas_refresh", baseName: "更新后的课程表",
      tables: [{ tableId: "tbl_math", tableName: "数学", fields: [field] }],
    } });
    const before = Date.now();
    const result = await request(data.baseUrl, "/api/local/feishu/workflow/bases/bas_refresh/refresh-metadata", {
      method: "POST", body: {},
    });
    assert.equal(result.response.status, 200);
    assert.deepEqual(data.requests, [{
      route: "/api/feishu/base-preview", client: "taskboard", secret: "metadata-refresh-secret",
      body: { url: "https://feishu.cn/base/bas_refresh" },
    }]);
    assert.equal(result.body.base.baseName, "更新后的课程表");
    assert.equal(result.body.base.sourceUrlLabel, "https://example.feishu.cn/wiki/wik_original");
    assert.ok(result.body.base.metadataRefreshedAt >= before);
    assert.deepEqual(result.body.base.subjects[0].metadata.fields, [field]);
    assert.doesNotMatch(JSON.stringify(result.body), /metadata-refresh-secret/);
  } finally {
    await data.close();
  }
});

test("refresh metadata rejects unknown Bases and unrecognized inputs before reading Feishu", async () => {
  const data = await metadataRefreshFixture();
  try {
    const route = "/api/local/feishu/workflow/bases/bas_refresh/refresh-metadata";
    for (const [pathname, options, status, code] of [
      [route.replace("bas_refresh", "bas_unknown"), { method: "POST", body: {} }, 404, "BASE_NOT_FOUND"],
      [route, { method: "POST", body: { url: "https://feishu.cn/base/bas_other" } }, 400, "UNKNOWN_FIELD"],
      [`${route}?table=tbl_other`, { method: "POST", body: {} }, 400, "UNKNOWN_QUERY_PARAMETER"],
      [route, { method: "POST", body: [] }, 400, "INVALID_BODY"],
      [route, { method: "GET" }, 405, "METHOD_NOT_ALLOWED"],
    ]) {
      const result = await request(data.baseUrl, pathname, options);
      assert.equal(result.response.status, status);
      assert.equal(result.body.error.code, code);
    }
    assert.equal(data.requests.length, 0);
  } finally {
    await data.close();
  }
});

test("refresh metadata keeps cached configuration after a Bridge failure or mismatched Base", async () => {
  const data = await metadataRefreshFixture();
  try {
    const previous = await request(data.baseUrl, "/api/local/feishu/workflow/catalog");
    for (const reply of [
      { status: 502, body: { error: { code: "FEISHU_METADATA_READ_FAILED", message: "private detail" } } },
      { status: 200, body: { baseToken: "bas_other", baseName: "错误表格", tables: [] } },
      { status: 200, body: { baseToken: "bas_refresh", baseName: "错误格式", tables: [{}] } },
      { status: 200, body: { baseToken: "bas_refresh", baseName: "错误格式", tables: [{ tableId: "tbl_math", tableName: "数学", fields: null }] } },
      { status: 200, body: { baseToken: "bas_refresh", baseName: "错误格式", tables: [{ tableId: "tbl_math", tableName: "数学" }] } },
    ]) {
      data.setReply(reply);
      const result = await request(data.baseUrl, "/api/local/feishu/workflow/bases/bas_refresh/refresh-metadata", {
        method: "POST", body: {},
      });
      assert.equal(result.response.status, 502);
      assert.doesNotMatch(JSON.stringify(result.body), /private detail/);
      const current = await request(data.baseUrl, "/api/local/feishu/workflow/catalog");
      assert.deepEqual(current.body, previous.body);
    }
  } finally {
    await data.close();
  }
});

async function request(baseUrl, route, options = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { "content-type": "application/json", ...options.headers },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { response, body: await response.json() };
}

async function createViewSubjects(baseUrl, baseToken = "bas_views") {
  const created = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
    method: "POST",
    body: {
      baseToken,
      baseName: "Views Base",
      tables: [
        { tableId: "tbl_a", tableName: "Subject A", fields: [] },
        { tableId: "tbl_b", tableName: "Subject B", fields: [] },
      ],
    },
  });
  assert.equal(created.response.status, 201);
  return created.body.catalog[0].subjects;
}

test("workflow views GET requires one subjectKey and rejects unknown query parameters", async () => {
  const fixtureData = await fixture();
  try {
    const missing = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views");
    assert.equal(missing.response.status, 400);
    assert.equal(missing.body.error.code, "INVALID_QUERY_PARAMETER");

    const duplicate = await request(
      fixtureData.baseUrl,
      "/api/local/feishu/workflow/views?subjectKey=one&subjectKey=two",
    );
    assert.equal(duplicate.response.status, 400);
    assert.equal(duplicate.body.error.code, "INVALID_QUERY_PARAMETER");

    const unknown = await request(
      fixtureData.baseUrl,
      "/api/local/feishu/workflow/views?subjectKey=one&extra=true",
    );
    assert.equal(unknown.response.status, 400);
    assert.equal(unknown.body.error.code, "UNKNOWN_QUERY_PARAMETER");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow view mutations validate bodies and remain isolated by subject", async () => {
  const fixtureData = await fixture();
  try {
    const [subjectA, subjectB] = await createViewSubjects(fixtureData.baseUrl);
    const stateA = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subjectA.subjectKey)}`,
    )).body.state;
    const stateB = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subjectB.subjectKey)}`,
    )).body.state;

    const unknown = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subjectA.subjectKey,
        name: "剪辑",
        stageIds: ["todo"],
        stateRevision: stateA.revision,
        extra: true,
      },
    });
    assert.equal(unknown.response.status, 400);
    assert.equal(unknown.body.error.code, "UNKNOWN_FIELD");

    const created = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subjectA.subjectKey,
        name: "剪辑",
        stageIds: ["todo", "in_progress"],
        stateRevision: stateA.revision,
      },
    });
    assert.equal(created.response.status, 201);
    assert.equal(created.body.state.subjectKey, subjectA.subjectKey);
    assert.deepEqual(created.body.state.views.map((view) => view.name), ["全部流程", "剪辑"]);

    const unchangedB = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subjectB.subjectKey)}`,
    )).body.state;
    assert.deepEqual(unchangedB, stateB);
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow view name limits count Unicode characters consistently", async () => {
  const fixtureData = await fixture();
  try {
    const [subject] = await createViewSubjects(fixtureData.baseUrl, "bas_view_unicode");
    const initial = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    const accepted = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "😀".repeat(64),
        stageIds: ["todo"],
        stateRevision: initial.revision,
      },
    });
    assert.equal(accepted.response.status, 201);

    const rejected = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "😀".repeat(65),
        stageIds: ["todo"],
        stateRevision: accepted.body.state.revision,
      },
    });
    assert.equal(rejected.response.status, 400);
    assert.equal(rejected.body.error.code, "INVALID_FIELD");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow view reads repair the system row and discard damaged custom rows", async () => {
  const fixtureData = await fixture();
  try {
    const [subject] = await createViewSubjects(fixtureData.baseUrl, "bas_view_repair");
    const initial = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    const timestamp = new Date().toISOString();
    const sqlite = fixtureData.app.database.database;
    sqlite.prepare(`
      UPDATE feishu_unified_views
      SET name = 'Damaged all', stage_ids_json = '["todo"]', is_system = 0
      WHERE subject_key = ? AND id = 'all'
    `).run(subject.subjectKey);
    sqlite.prepare(`
      INSERT INTO feishu_unified_views
        (id, subject_key, name, stage_ids_json, is_system, revision, created_at, updated_at)
      VALUES ('bad-json', ?, 'Bad JSON', '{', 0, 1, ?, ?)
    `).run(subject.subjectKey, timestamp, timestamp);
    sqlite.prepare(`
      INSERT INTO feishu_unified_views
        (id, subject_key, name, stage_ids_json, is_system, revision, created_at, updated_at)
      VALUES ('bad-stage', ?, 'Bad stage', '["unknown"]', 0, 1, ?, ?)
    `).run(subject.subjectKey, timestamp, timestamp);
    sqlite.prepare(`
      INSERT INTO feishu_unified_views
        (id, subject_key, name, stage_ids_json, is_system, revision, created_at, updated_at)
      VALUES ('duplicate-stage', ?, 'Duplicate stage', '["todo","todo"]', 0, 1, ?, ?)
    `).run(subject.subjectKey, timestamp, timestamp);
    sqlite.prepare(`
      INSERT INTO feishu_unified_views
        (id, subject_key, name, stage_ids_json, is_system, revision, created_at, updated_at)
      VALUES ('reserved-name', ?, '全部流程', '["todo"]', 0, 1, ?, ?)
    `).run(subject.subjectKey, timestamp, timestamp);
    sqlite.prepare(`
      INSERT INTO feishu_unified_views
        (id, subject_key, name, stage_ids_json, is_system, revision, created_at, updated_at)
      VALUES ('fake-system', ?, 'Fake system', '["todo"]', 1, 1, ?, ?)
    `).run(subject.subjectKey, timestamp, timestamp);
    sqlite.prepare(`
      UPDATE feishu_unified_view_sets
      SET default_view_id = 'bad-json', active_view_id = 'bad-stage'
      WHERE subject_key = ?
    `).run(subject.subjectKey);

    const repaired = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    );
    assert.equal(repaired.response.status, 200);
    assert.equal(repaired.body.state.revision, initial.revision + 1);
    assert.equal(repaired.body.state.defaultViewId, "all");
    assert.equal(repaired.body.state.activeViewId, "all");
    assert.deepEqual(repaired.body.state.views.map((view) => view.id), ["all"]);
    assert.deepEqual(repaired.body.state.views[0], {
      ...initial.views[0],
      name: "全部流程",
      stageIds: [
        "todo", "queued", "in_progress", "blocked", "in_review",
        "completed_editing", "upload_queue", "uploading", "uploaded",
      ],
      isSystem: true,
      revision: initial.views[0].revision + 1,
      updatedAt: repaired.body.state.views[0].updatedAt,
    });
    assert.deepEqual(sqlite.prepare(`
      SELECT view_id, name, stage_ids_json, is_system, reason
      FROM feishu_unified_view_quarantine
      WHERE subject_key = ?
      ORDER BY view_id
    `).all(subject.subjectKey).map((row) => ({ ...row })), [
      {
        view_id: "bad-json",
        name: "Bad JSON",
        stage_ids_json: "{",
        is_system: 0,
        reason: "invalid_definition",
      },
      {
        view_id: "bad-stage",
        name: "Bad stage",
        stage_ids_json: '["unknown"]',
        is_system: 0,
        reason: "invalid_definition",
      },
      {
        view_id: "duplicate-stage",
        name: "Duplicate stage",
        stage_ids_json: '["todo","todo"]',
        is_system: 0,
        reason: "invalid_definition",
      },
      {
        view_id: "fake-system",
        name: "Fake system",
        stage_ids_json: '["todo"]',
        is_system: 1,
        reason: "unexpected_system_flag",
      },
      {
        view_id: "reserved-name",
        name: "全部流程",
        stage_ids_json: '["todo"]',
        is_system: 0,
        reason: "reserved_name",
      },
    ]);
    assert.deepEqual(sqlite.prepare(`
      SELECT id FROM feishu_unified_views
      WHERE subject_key = ? AND id <> 'all'
      ORDER BY id
    `).all(subject.subjectKey), []);

    const reread = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    );
    assert.deepEqual(reread.body.state, repaired.body.state);

    const reusedName = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "Bad JSON",
        stageIds: ["todo"],
        stateRevision: repaired.body.state.revision,
      },
    });
    assert.equal(reusedName.response.status, 201);

    const protectedSystem = await request(
      fixtureData.baseUrl,
      "/api/local/feishu/workflow/views/all",
      {
        method: "DELETE",
        body: {
          subjectKey: subject.subjectKey,
          stateRevision: reusedName.body.state.revision,
        },
      },
    );
    assert.equal(protectedSystem.response.status, 409);
    assert.equal(protectedSystem.body.error.code, "SYSTEM_VIEW_PROTECTED");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow view repair quarantines conflicting definitions without losing their data", async () => {
  const fixtureData = await fixture();
  try {
    const [subject] = await createViewSubjects(fixtureData.baseUrl, "bas_view_quarantine");
    await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    );
    const timestamp = new Date().toISOString();
    const sqlite = fixtureData.app.database.database;
    sqlite.prepare(`
      UPDATE feishu_unified_views
      SET name = 'Damaged all'
      WHERE subject_key = ? AND id = 'all'
    `).run(subject.subjectKey);
    sqlite.prepare(`
      INSERT INTO feishu_unified_views
        (id, subject_key, name, stage_ids_json, is_system, revision, created_at, updated_at)
      VALUES ('reserved-name', ?, '全部流程', '["todo","in_progress"]', 0, 3, ?, ?)
    `).run(subject.subjectKey, timestamp, timestamp);

    const repaired = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    );
    assert.equal(repaired.response.status, 200);
    assert.deepEqual(repaired.body.state.views.map((view) => view.id), ["all"]);

    const quarantineTable = sqlite.prepare(`
      SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name = 'feishu_unified_view_quarantine'
    `).get();
    assert.ok(quarantineTable);
    assert.deepEqual({ ...sqlite.prepare(`
      SELECT view_id, name, stage_ids_json, is_system, revision, reason
      FROM feishu_unified_view_quarantine
      WHERE subject_key = ? AND view_id = 'reserved-name'
    `).get(subject.subjectKey) }, {
      view_id: "reserved-name",
      name: "全部流程",
      stage_ids_json: '["todo","in_progress"]',
      is_system: 0,
      revision: 3,
      reason: "reserved_name",
    });
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow view repair canonicalizes persisted names before uniqueness checks", async () => {
  const fixtureData = await fixture();
  try {
    const [subject] = await createViewSubjects(fixtureData.baseUrl, "bas_view_name_repair");
    const initial = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    const timestamp = new Date().toISOString();
    const sqlite = fixtureData.app.database.database;
    sqlite.prepare(`
      UPDATE feishu_unified_views
      SET name = 'Visible'
      WHERE subject_key = ? AND id = 'all'
    `).run(subject.subjectKey);
    sqlite.prepare(`
      INSERT INTO feishu_unified_views
        (id, subject_key, name, stage_ids_json, is_system, revision, created_at, updated_at)
      VALUES ('spaced-name', ?, '  Visible  ', '["todo"]', 0, 1, ?, ?)
    `).run(subject.subjectKey, timestamp, timestamp);

    const repaired = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    assert.equal(repaired.revision, initial.revision + 1);
    assert.equal(repaired.views.find((view) => view.id === "spaced-name").name, "Visible");
    assert.deepEqual({ ...sqlite.prepare(`
      SELECT name, revision FROM feishu_unified_views
      WHERE subject_key = ? AND id = 'spaced-name'
    `).get(subject.subjectKey) }, { name: "Visible", revision: 2 });

    const duplicate = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "Visible",
        stageIds: ["queued"],
        stateRevision: repaired.revision,
      },
    });
    assert.equal(duplicate.response.status, 409);
    assert.equal(duplicate.body.error.code, "VIEW_NAME_EXISTS");

    const reread = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    assert.deepEqual(reread, repaired);
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("restoring a subject falls back to all when its frozen view is damaged", async () => {
  const fixtureData = await fixture();
  try {
    const [subject] = await createViewSubjects(fixtureData.baseUrl, "bas_view_invalid_restore");
    const initial = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    const created = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "Will be damaged",
        stageIds: ["todo"],
        stateRevision: initial.revision,
      },
    });
    const custom = created.body.state.views.find((view) => view.name === "Will be damaged");
    const selected = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views/${encodeURIComponent(custom.id)}`,
      {
        method: "PATCH",
        body: {
          subjectKey: subject.subjectKey,
          stateRevision: created.body.state.revision,
          activeViewId: custom.id,
        },
      },
    );
    await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/subjects/${encodeURIComponent(subject.subjectKey)}`,
      { method: "DELETE", body: {} },
    );

    const sqlite = fixtureData.app.database.database;
    sqlite.prepare(`
      UPDATE feishu_unified_views
      SET stage_ids_json = '["unknown"]'
      WHERE subject_key = ? AND id = ?
    `).run(subject.subjectKey, custom.id);

    await createViewSubjects(fixtureData.baseUrl, "bas_view_invalid_restore");
    const stored = sqlite.prepare(`
      SELECT active_view_id, frozen_active_view_id, read_only, revision
      FROM feishu_unified_view_sets
      WHERE subject_key = ?
    `).get(subject.subjectKey);
    assert.equal(stored.active_view_id, "all");
    assert.equal(stored.frozen_active_view_id, null);
    assert.equal(stored.read_only, 0);
    assert.equal(stored.revision, selected.body.state.revision + 2);

    const restored = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    assert.equal(restored.activeViewId, "all");
    assert.equal(restored.revision, stored.revision);
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow view routes preserve optimistic conflicts and protect removed or system views", async () => {
  const fixtureData = await fixture();
  try {
    const [subject] = await createViewSubjects(fixtureData.baseUrl, "bas_view_guards");
    const initial = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    const system = initial.views.find((view) => view.id === "all");

    const renameSystem = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views/all", {
      method: "PATCH",
      body: {
        subjectKey: subject.subjectKey,
        stateRevision: initial.revision,
        viewRevision: system.revision,
        name: "Renamed",
      },
    });
    assert.equal(renameSystem.response.status, 409);
    assert.equal(renameSystem.body.error.code, "SYSTEM_VIEW_PROTECTED");

    const deleteSystem = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views/all", {
      method: "DELETE",
      body: { subjectKey: subject.subjectKey, stateRevision: initial.revision },
    });
    assert.equal(deleteSystem.response.status, 409);
    assert.equal(deleteSystem.body.error.code, "SYSTEM_VIEW_PROTECTED");

    const created = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "Custom",
        stageIds: ["todo"],
        stateRevision: initial.revision,
      },
    });
    const custom = created.body.state.views.find((view) => view.name === "Custom");
    const stale = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views/${encodeURIComponent(custom.id)}`,
      {
        method: "PATCH",
        body: {
          subjectKey: subject.subjectKey,
          stateRevision: initial.revision,
          viewRevision: custom.revision,
          name: "Stale",
        },
      },
    );
    assert.equal(stale.response.status, 409);
    assert.equal(stale.body.error.code, "VERSION_CONFLICT");

    const updated = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views/${encodeURIComponent(custom.id)}`,
      {
        method: "PATCH",
        body: {
          subjectKey: subject.subjectKey,
          stateRevision: created.body.state.revision,
          viewRevision: custom.revision,
          name: "Updated",
          defaultViewId: custom.id,
          activeViewId: custom.id,
        },
      },
    );
    assert.equal(updated.response.status, 200);
    assert.equal(updated.body.state.revision, created.body.state.revision + 1);
    assert.equal(updated.body.state.defaultViewId, custom.id);
    assert.equal(updated.body.state.activeViewId, custom.id);
    const updatedCustom = updated.body.state.views.find((view) => view.id === custom.id);
    assert.equal(updatedCustom.name, "Updated");
    assert.equal(updatedCustom.revision, custom.revision + 1);

    const staleView = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views/${encodeURIComponent(custom.id)}`,
      {
        method: "PATCH",
        body: {
          subjectKey: subject.subjectKey,
          stateRevision: updated.body.state.revision,
          viewRevision: custom.revision,
          name: "Stale view row",
        },
      },
    );
    assert.equal(staleView.response.status, 409);
    assert.equal(staleView.body.error.code, "VERSION_CONFLICT");
    assert.deepEqual(staleView.body.error.details, {
      expectedVersion: custom.revision,
      actualVersion: updatedCustom.revision,
    });

    const deleted = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views/${encodeURIComponent(custom.id)}`,
      {
        method: "DELETE",
        body: { subjectKey: subject.subjectKey, stateRevision: updated.body.state.revision },
      },
    );
    assert.equal(deleted.response.status, 200);
    assert.deepEqual(deleted.body.state.views.map((view) => view.id), ["all"]);
    assert.equal(deleted.body.state.defaultViewId, "all");
    assert.equal(deleted.body.state.activeViewId, "all");

    await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/subjects/${encodeURIComponent(subject.subjectKey)}`,
      { method: "DELETE", body: {} },
    );
    const removedWrite = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "Removed",
        stageIds: ["todo"],
        stateRevision: deleted.body.state.revision,
      },
    });
    assert.equal(removedWrite.response.status, 409);
    assert.equal(removedWrite.body.error.code, "SUBJECT_REMOVED");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("pointer-only workflow view updates validate the path view in the body subject", async () => {
  const fixtureData = await fixture();
  try {
    const [subjectA, subjectB] = await createViewSubjects(fixtureData.baseUrl, "bas_view_pointer_scope");
    const initialA = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subjectA.subjectKey)}`,
    )).body.state;
    const initialB = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subjectB.subjectKey)}`,
    )).body.state;
    const createdA = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subjectA.subjectKey,
        name: "Subject A only",
        stageIds: ["todo"],
        stateRevision: initialA.revision,
      },
    });
    const customA = createdA.body.state.views.find((view) => view.name === "Subject A only");

    const foreignPath = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views/${encodeURIComponent(customA.id)}`,
      {
        method: "PATCH",
        body: {
          subjectKey: subjectB.subjectKey,
          stateRevision: initialB.revision,
          activeViewId: "all",
        },
      },
    );
    assert.equal(foreignPath.response.status, 404);
    assert.equal(foreignPath.body.error.code, "VIEW_NOT_FOUND");

    const missingPath = await request(
      fixtureData.baseUrl,
      "/api/local/feishu/workflow/views/missing-view",
      {
        method: "PATCH",
        body: {
          subjectKey: subjectA.subjectKey,
          stateRevision: createdA.body.state.revision,
          activeViewId: "all",
        },
      },
    );
    assert.equal(missingPath.response.status, 404);
    assert.equal(missingPath.body.error.code, "VIEW_NOT_FOUND");

    const unchangedB = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subjectB.subjectKey)}`,
    )).body.state;
    assert.deepEqual(unchangedB, initialB);
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow view lifecycle preserves active refreshes and versions real freeze transitions", async () => {
  const fixtureData = await fixture();
  try {
    const [subject] = await createViewSubjects(fixtureData.baseUrl, "bas_view_lifecycle");
    const initial = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    const created = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "My workflow",
        stageIds: ["todo", "in_progress"],
        stateRevision: initial.revision,
      },
    });
    const custom = created.body.state.views.find((view) => view.name === "My workflow");
    const selected = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views/${encodeURIComponent(custom.id)}`,
      {
        method: "PATCH",
        body: {
          subjectKey: subject.subjectKey,
          stateRevision: created.body.state.revision,
          defaultViewId: custom.id,
          activeViewId: custom.id,
        },
      },
    );
    assert.equal(selected.response.status, 200);

    await createViewSubjects(fixtureData.baseUrl, "bas_view_lifecycle");
    const refreshed = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    assert.equal(refreshed.revision, selected.body.state.revision);
    assert.equal(refreshed.defaultViewId, custom.id);
    assert.equal(refreshed.activeViewId, custom.id);
    assert.deepEqual(refreshed.views, selected.body.state.views);

    await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/subjects/${encodeURIComponent(subject.subjectKey)}`,
      { method: "DELETE", body: {} },
    );
    const removed = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    assert.equal(removed.readOnly, true);
    assert.equal(removed.activeViewId, "all");
    assert.equal(removed.defaultViewId, custom.id);
    assert.equal(removed.revision, refreshed.revision + 1);

    const removedAgain = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    assert.deepEqual(removedAgain, removed);

    await createViewSubjects(fixtureData.baseUrl, "bas_view_lifecycle");
    const restored = (await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subject.subjectKey)}`,
    )).body.state;
    assert.equal(restored.readOnly, false);
    assert.equal(restored.activeViewId, custom.id);
    assert.equal(restored.defaultViewId, custom.id);
    assert.equal(restored.revision, removed.revision + 1);

    const staleWrite = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/views", {
      method: "POST",
      body: {
        subjectKey: subject.subjectKey,
        name: "Stale client",
        stageIds: ["queued"],
        stateRevision: refreshed.revision,
      },
    });
    assert.equal(staleWrite.response.status, 409);
    assert.equal(staleWrite.body.error.code, "VERSION_CONFLICT");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("local Feishu workflow API persists preview and subject lifecycle", async () => {
  const fixtureData = await fixture();
  try {
    const preview = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: {
        baseToken: "bas_api",
        baseName: "API Base",
        tables: [{
          tableId: "tbl_a",
          tableName: "语文",
          fields: [
            {
              fieldId: "fld_status",
              fieldName: "状态",
              type: 3,
              uiType: "SingleSelect",
              options: [{ id: "opt_ready", name: "待剪辑" }],
            },
            { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
            { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
          ],
        }],
      },
    });
    assert.equal(preview.response.status, 201);
    assert.equal(preview.body.catalog[0].subjects[0].lifecycle, "draft");
    const key = encodeURIComponent("bas_api:tbl_a");
    const subjects = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/subjects");
    assert.equal(subjects.response.status, 200);
    assert.equal(subjects.body.subjects[0].subjectKey, "bas_api:tbl_a");
    const single = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}`);
    assert.equal(single.response.status, 200);
    assert.equal(single.body.subject.subjectKey, "bas_api:tbl_a");
    const draft = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}`, {
      method: "PATCH",
      body: { trigger: { fieldId: "fld_status", fieldName: "状态", startValue: "待剪辑", optionId: "opt_ready" }, title: { fieldId: null, fieldName: null }, execution: { mode: "manual", concurrencyGroup: "g", maxConcurrent: 1, resourceGroups: [] }, packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null }, upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 } },
    });
    assert.equal(draft.response.status, 200);
    const enabled = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}/enable`, { method: "POST", body: { expectedVersion: draft.body.subject.configVersion } });
    assert.equal(enabled.response.status, 200);
    assert.equal(enabled.body.subject.lifecycle, "enabled");
    const catalog = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog");
    assert.equal(catalog.body.catalog[0].subjects[0].lifecycle, "enabled");
    const hidden = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}/display`, {
      method: "PATCH", body: { displayEnabled: false },
    });
    assert.equal(hidden.response.status, 200);
    assert.equal(hidden.body.subject.displayEnabled, false);
    assert.equal(hidden.body.subject.lifecycle, "enabled");
    assert.equal(hidden.body.subject.configVersion, enabled.body.subject.configVersion);
    const shown = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}/display`, {
      method: "PATCH", body: { displayEnabled: true },
    });
    assert.equal(shown.response.status, 200);
    assert.equal(shown.body.subject.displayEnabled, true);
    assert.equal(shown.body.subject.lifecycle, "enabled");
    assert.equal(shown.body.subject.configVersion, enabled.body.subject.configVersion);
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("workflow API saves incomplete delivery drafts and reports activation requirements", async () => {
  const fixtureData = await fixture();
  try {
    const preview = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: {
        baseToken: "bas_delivery_api",
        baseName: "Delivery API Base",
        tables: [{
          tableId: "tbl_delivery",
          tableName: "数学",
          fields: [
            {
              fieldId: "fld_status",
              fieldName: "状态",
              type: 3,
              uiType: "SingleSelect",
              options: [{ id: "opt_ready", name: "待剪辑" }],
            },
            { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
            { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
          ],
        }],
      },
    });
    const subject = preview.body.catalog[0].subjects[0];
    const key = encodeURIComponent(subject.subjectKey);
    const draft = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}`, {
      method: "PATCH",
      body: {
        expectedVersion: subject.configVersion,
        upload: { ...subject.upload, enabled: true },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        delivery: {
          version: 1,
          rootPath: null,
          courseNaming: { mode: "field", fieldId: null },
          coursePathWriteback: { enabled: false, fieldId: null },
          writeback: {
            initial: { onProcessing: [], onUploaded: [] },
            first_review: { onProcessing: [], onUploaded: [] },
            final_review: { onProcessing: [], onUploaded: [] },
          },
          finalDirectoryTrigger: { enabled: false, fieldId: null, optionId: null },
        },
      },
    });
    assert.equal(draft.response.status, 200);
    assert.equal(draft.body.subject.delivery.rootPath, null);

    const activation = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}/enable`, {
      method: "POST",
      body: { expectedVersion: draft.body.subject.configVersion },
    });
    assert.equal(activation.response.status, 409);
    assert.equal(activation.body.error.code, "DELIVERY_ROOT_PATH_REQUIRED");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("Feishu removal archives its source project and preview restoration reactivates it", async () => {
  const fixtureData = await fixture();
  try {
    const previewBody = {
      baseToken: "bas_project_lifecycle",
      baseName: "Lifecycle Base",
      tables: [
        { tableId: "tbl_a", tableName: "Subject A", fields: [] },
        { tableId: "tbl_b", tableName: "Subject B", fields: [] },
      ],
    };
    const created = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: previewBody,
    });
    const subjectA = created.body.catalog[0].subjects.find((subject) => subject.tableId === "tbl_a");
    const subjectB = created.body.catalog[0].subjects.find((subject) => subject.tableId === "tbl_b");

    const removed = await request(
      fixtureData.baseUrl,
      `/api/local/feishu/workflow/subjects/${encodeURIComponent(subjectA.subjectKey)}`,
      { method: "DELETE", body: {} },
    );
    assert.equal(removed.response.status, 200);
    assert.equal(removed.body.catalog[0].subjects.some((subject) => subject.subjectKey === subjectA.subjectKey), false);

    const active = await request(fixtureData.baseUrl, "/api/projects");
    assert.equal(active.body.projects.some((project) => project.id === subjectA.projectId), false);
    assert.equal(active.body.projects.some((project) => project.id === subjectB.projectId), true);
    const history = await request(fixtureData.baseUrl, "/api/projects?includeArchived=true");
    const archivedProject = history.body.projects.find((project) => project.id === subjectA.projectId);
    assert.notEqual(archivedProject.archivedAt, null);
    assert.equal(archivedProject.source, "feishu");

    const restored = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: { ...previewBody, tables: [previewBody.tables[0]] },
    });
    assert.equal(restored.response.status, 201);
    const restoredProjects = await request(fixtureData.baseUrl, "/api/projects");
    const restoredProject = restoredProjects.body.projects.find((project) => project.id === subjectA.projectId);
    assert.equal(restoredProject.archivedAt, null);
    assert.equal(restoredProject.source, "feishu");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("preview API does not return credentials or query secrets from source URLs", async () => {
  const fixtureData = await fixture();
  try {
    const created = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: {
        baseToken: "bas_api_url",
        baseName: "URL Base",
        sourceUrlLabel: "https://user:secret@example.test/base?token=secret#fragment",
        tables: [{ tableId: "tbl_url", tableName: "语文", fields: [] }],
      },
    });
    assert.equal(created.response.status, 201);
    assert.equal(created.body.catalog[0].sourceUrlLabel, "https://example.test/base");

    const listed = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog");
    const base = listed.body.catalog.find((entry) => entry.baseToken === "bas_api_url");
    assert.equal(base.sourceUrlLabel, "https://example.test/base");
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("Wiki Base preview is proxied unchanged and stored under the resolved Base token", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-wiki-preview-"));
  const bridgeSecret = "preview-bridge-secret";
  let receivedUrl = null;
  let receivedClient = null;
  let receivedSecret = null;
  const bridge = createServer(async (incoming, response) => {
    receivedClient = incoming.headers["x-feishu-bridge-client"] ?? null;
    receivedSecret = incoming.headers["x-feishu-bridge-secret"] ?? null;
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    if (receivedClient !== "taskboard" || receivedSecret !== bridgeSecret) {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "BRIDGE_AUTH_REQUIRED" } }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    receivedUrl = body.url;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      baseToken: "bas_resolved",
      baseName: "知识库课程",
      tables: [{ tableId: "tbl_math", tableName: "小学数学", fields: [] }],
    }));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuBridgeSecret: bridgeSecret,
    feishuPackages: { packages: {} },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const wikiUrl = "https://example.feishu.cn/wiki/wik_demo?table=tbl_math";
    const result = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: { url: wikiUrl },
    });

    assert.equal(result.response.status, 201);
    assert.equal(receivedClient, "taskboard");
    assert.equal(receivedSecret, bridgeSecret);
    assert.equal(receivedUrl, wikiUrl);
    assert.equal(result.body.catalog[0].baseToken, "bas_resolved");
    assert.equal(result.body.catalog[0].subjects[0].subjectKey, "bas_resolved:tbl_math");
    assert.equal(
      result.body.catalog[0].sourceUrlLabel,
      "https://example.feishu.cn/wiki/wik_demo",
    );
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wiki Base preview maps a known Bridge error without exposing its message", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-wiki-error-"));
  const bridge = createServer(async (incoming, response) => {
    for await (const _chunk of incoming) { /* drain */ }
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({
      error: {
        code: "FEISHU_WIKI_NOT_BASE",
        message: "private Wiki node title and token",
      },
    }));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: { packages: {} },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: { url: "https://example.feishu.cn/wiki/wik_doc" },
    });

    assert.equal(result.response.status, 400);
    assert.deepEqual(result.body, {
      error: {
        code: "FEISHU_WIKI_NOT_BASE",
        message: "该知识库链接不是多维表格",
      },
    });
    assert.doesNotMatch(JSON.stringify(result.body), /private|wik_doc/i);
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wiki Base preview rejects a malformed successful Bridge response as an upstream failure", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-wiki-malformed-"));
  const malformedPreviews = [
    { baseToken: "bas_incomplete", tables: [] },
    { baseToken: "bas_incomplete", baseName: "不完整", tables: {} },
    {
      baseToken: "bas_incomplete",
      baseName: "不完整",
      tables: [{ tableId: "tbl_missing_fields", tableName: "缺少字段" }],
    },
    {
      baseToken: "bas_incomplete",
      baseName: "不完整",
      tables: [{
        tableId: "tbl_missing_type",
        tableName: "缺少字段类型",
        fields: [{ fieldId: "fld_status", fieldName: "状态", uiType: null, options: [] }],
      }],
    },
    {
      baseToken: "bas_incomplete",
      baseName: "不完整",
      metadataRefreshedAt: { internal: "private timestamp object" },
      tables: [],
    },
    {
      baseToken: "bas_incomplete",
      baseName: "不完整",
      tables: [
        { tableId: "tbl_duplicate", tableName: "重复一", fields: [] },
        { tableId: "tbl_duplicate", tableName: "重复二", fields: [] },
      ],
    },
  ];
  const bridge = createServer(async (incoming, response) => {
    for await (const _chunk of incoming) { /* drain */ }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(malformedPreviews.shift()));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: { packages: {} },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    for (const suffix of ["name", "tables", "fields", "type", "timestamp", "duplicate"]) {
      const result = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
        method: "POST",
        body: { url: `https://example.feishu.cn/wiki/wik_incomplete_${suffix}` },
      });
      assert.equal(result.response.status, 502);
      assert.deepEqual(result.body, {
        error: {
          code: "FEISHU_METADATA_INVALID_RESPONSE",
          message: "飞书返回了无法识别的多维表格信息",
        },
      });
    }
    assert.deepEqual(
      (await request(baseUrl, "/api/local/feishu/workflow/catalog")).body.catalog,
      [],
    );
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("Wiki Base preview strips unexpected Bridge properties before persisting metadata", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-wiki-sanitize-"));
  const bridge = createServer(async (incoming, response) => {
    for await (const _chunk of incoming) { /* drain */ }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      baseToken: "bas_sanitized",
      baseName: "安全课程库",
      metadataRefreshedAt: 1710000000000,
      internal: "private base details",
      tables: [{
        tableId: "tbl_subject",
        tableName: "语文",
        internal: "private table details",
        fields: [{
          fieldId: "fld_status",
          fieldName: "状态",
          type: 3,
          uiType: "SingleSelect",
          internal: "private field details",
          options: [{
            id: "opt_ready",
            name: "待剪辑",
            color: 1,
            internal: "private option details",
          }],
        }],
      }],
    }));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: { packages: {} },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: { url: "https://example.feishu.cn/wiki/wik_sanitized" },
    });

    assert.equal(result.response.status, 201);
    assert.equal(result.body.catalog[0].metadataRefreshedAt, 1710000000000);
    assert.deepEqual(result.body.catalog[0].subjects[0].metadata, {
      fields: [{
        fieldId: "fld_status",
        fieldName: "状态",
        type: 3,
        uiType: "SingleSelect",
        options: [{ id: "opt_ready", name: "待剪辑", color: 1 }],
      }],
    });
    assert.doesNotMatch(JSON.stringify(result.body), /private .* details/i);
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("default Bridge workflow sync identifies Taskboard with the dedicated client header", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-sync-header-"));
  let receivedClient = null;
  let receivedExpectedVersion = null;
  let receivedSubjectVersion = null;
  let receivedSubject = null;
  const bridge = createServer(async (incoming, response) => {
    receivedClient = incoming.headers["x-feishu-bridge-client"] ?? null;
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    if (receivedClient !== "taskboard") {
      response.writeHead(403, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "BRIDGE_CLIENT_REQUIRED" } }));
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    receivedExpectedVersion = body.expectedVersion;
    receivedSubjectVersion = body.subject?.configVersion;
    receivedSubject = body.subject;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ subject: body.subject }));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: {
      packages: {
        "Auto-cut-A": { projectId: "auto-cut-a", workspacePath: directory, prompt: "fixture prompt" },
      },
    },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const catalog = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: {
        baseToken: "bas_sync_header",
        baseName: "同步请求头",
        tables: [{
          tableId: "tbl_subject",
          tableName: "语文",
          fields: [
            {
              fieldId: "fld_status",
              fieldName: "状态",
              type: 3,
              uiType: "SingleSelect",
              options: [{ id: "opt_ready", name: "待剪辑" }],
            },
            { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
            { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
          ],
        }],
      },
    });
    const subject = catalog.body.catalog[0].subjects[0];
    const stages = structuredClone(subject.stages);
    delete stages.initial.artifactTargetPath;
    stages.initial.artifact_target_path = "D:\\private\\taskboard-sync";
    const key = encodeURIComponent(subject.subjectKey);
    const draft = await request(baseUrl, `/api/local/feishu/workflow/subjects/${key}`, {
      method: "PATCH",
      body: {
        trigger: { fieldId: "fld_status", fieldName: "状态", startValue: "待剪辑", optionId: "opt_ready" },
        execution: { mode: "manual", concurrencyGroup: "sync-header", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
        stages,
      },
    });
    const enabled = await request(baseUrl, `/api/local/feishu/workflow/subjects/${key}/enable`, {
      method: "POST",
      body: { expectedVersion: draft.body.subject.configVersion },
    });
    assert.equal(enabled.response.status, 200);
    assert.equal(receivedClient, "taskboard");
    assert.equal(receivedExpectedVersion, draft.body.subject.configVersion);
    assert.equal(receivedSubjectVersion, draft.body.subject.configVersion + 1);
    assert.equal(receivedSubject.stages.initial.artifactTargetPath, null);
    assert.equal(receivedSubject.stages.initial.artifact_target_path, undefined);
    assert.doesNotMatch(JSON.stringify(receivedSubject), /taskboard-sync/u);
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("share import asks the loopback Bridge for live diagnostics and merges local diagnostics", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-share-bridge-"));
  const legacyBridgeDiagnosticPaths = [
    ["bases.bas_share.subjects.tbl_subject.trigger.fieldName", "FIELD_NAME_MISMATCH"],
    ["bases.bas_share.subjects.tbl_subject.title.fieldName", "FIELD_NAME_MISMATCH"],
    ["bases.bas_share.subjects.tbl_subject.subjectCode.fieldName", "FIELD_NAME_MISMATCH"],
    ["bases.bas_share.subjects.tbl_subject.trigger.startValue", "OPTION_NOT_FOUND"],
    ["bases.bas_share.subjects.tbl_subject.trigger.startValue", "OPTION_AMBIGUOUS"],
    ["bases.bas_share.subjects.tbl_subject", "FEISHU_METADATA_INVALID_RESPONSE"],
  ];
  const phasedBridgeDiagnosticPaths = [
    ["bases.bas_share.subjects.tbl_subject.statusField.fieldId", "FIELD_NOT_FOUND"],
    ["bases.bas_share.subjects.tbl_subject.statusField.fieldName", "INVALID_FIELD"],
    ["bases.bas_share.subjects.tbl_subject.statusField.options", "FEISHU_METADATA_UNAVAILABLE"],
    ["bases.bas_share.subjects.tbl_subject.documentField.fieldId", "FIELD_NOT_FOUND"],
    ["bases.bas_share.subjects.tbl_subject.documentField.fieldName", "INVALID_FIELD"],
    ["bases.bas_share.subjects.tbl_subject.namingField.fieldId", "FIELD_NOT_FOUND"],
    ["bases.bas_share.subjects.tbl_subject.namingField.fieldName", "INVALID_FIELD"],
    ["bases.bas_share.subjects.tbl_subject.stages", "INVALID_FIELD"],
    ...["initial", "first_review", "final_review"].flatMap((stageId) => [
      [`bases.bas_share.subjects.tbl_subject.stages.${stageId}.trigger.fieldId`, "INVALID_FIELD"],
      [`bases.bas_share.subjects.tbl_subject.stages.${stageId}.trigger.fieldName`, "INVALID_FIELD"],
      [`bases.bas_share.subjects.tbl_subject.stages.${stageId}.trigger.optionId`, "INVALID_FIELD"],
    ]),
  ];
  let receivedClient = null;
  let receivedDryRun = null;
  let receivedPath = null;
  let receivedContentType = null;
  const bridge = createServer(async (incoming, response) => {
    receivedClient = incoming.headers["x-feishu-bridge-client"] ?? null;
    receivedPath = incoming.url;
    receivedContentType = incoming.headers["content-type"] ?? null;
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    receivedDryRun = body.dryRun;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      configuration: body.configuration,
      dryRun: body.dryRun,
      diagnostics: [{
        code: "FIELD_NOT_FOUND",
        severity: "warning",
        path: "C:\\Users\\secret\\field.txt",
        message: "SDK failed while reading C:\\Users\\secret\\field.txt",
        alias: "FEISHUAPPSECRET123",
        sdkError: "shared-secret-sdk-error",
      }, {
        code: "PACKAGE_WORKSPACE_PATH_UNBOUND",
        severity: "error",
        path: "bases.bas_share.subjects.tbl_subject.packageRoute",
        message: "Bridge package points to D:\\Auto-Cut\\secret",
      }, {
        code: "UPLOAD_TARGET_PATH_UNBOUND",
        severity: "warning",
        path: "bases.bas_share.subjects.tbl_subject.upload.targetPath",
        message: "Bridge has no Taskboard-local upload target binding",
      }, {
        code: "FIELD_NOT_FOUND",
        severity: "warning",
        path: "bases.bas_share.subjects.tbl_subject.stages.first_review.videoSource.fieldId",
        message: "Bridge reports a missing staged video attachment",
      }, {
        code: "FIELD_TYPE_INVALID",
        severity: "warning",
        path: "bases.bas_share.subjects.tbl_subject.stages.final_review.audio.source.fieldId",
        message: "Bridge reports a staged audio field with the wrong type",
      }, {
        code: "INVALID_FIELD",
        severity: "error",
        path: "bases.bas_share.subjects.tbl_subject",
        message: "Bridge reports a changed status field: C:\\Users\\secret\\status-field.txt",
      }, {
        code: "FIELD_NOT_FOUND",
        severity: "warning",
        path: "bases.bas_share.subjects.tbl_subject.stages.initial.audio.source.fieldId.extra",
        message: "Bridge supplied an unregistered staged diagnostic path",
      }, {
        code: "FIELD_NAME_MISMATCH",
        severity: "warning",
        path: "bases.bas_share.subjects.tbl_subject.subjectCode.fieldName.extra",
        message: "Bridge supplied an unregistered legacy diagnostic path",
      }, ...legacyBridgeDiagnosticPaths.map(([diagnosticPath, code]) => ({
        code,
        severity: "warning",
        path: diagnosticPath,
        message: "Bridge supplied a legacy workflow diagnostic from C:\\Users\\secret\\metadata.json",
      })), ...phasedBridgeDiagnosticPaths.map(([diagnosticPath, code]) => ({
        code,
        severity: "warning",
        path: diagnosticPath,
        message: "Bridge supplied a phased workflow diagnostic",
      }))],
    }));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: {
      packages: {
        "Auto-cut-A": { projectId: "auto-cut-a", workspacePath: directory, prompt: "fixture prompt" },
      },
    },
  });
  const configuration = {
    schemaVersion: 1,
    bases: [{
      baseToken: "bas_share",
      baseName: "共享 Base",
      subjects: [{
        subjectKey: "bas_share:tbl_subject",
        baseToken: "bas_share",
        baseName: "共享 Base",
        tableId: "tbl_subject",
        tableName: "语文",
        displayEnabled: true,
        lifecycle: "draft",
        configVersion: 1,
        trigger: { fieldId: "fld_missing", fieldName: "进度", startValue: "待制作", optionId: null },
        title: { fieldId: null, fieldName: null },
        execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: {
          routeMode: "fixed",
          packageAlias: "Auto-cut-missing",
          subjectCodeFieldId: null,
          branchMap: { B: "Auto-cut-missing-B", C: "Auto-cut-missing-C" },
        },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
        statusField: { fieldId: "fld_status", fieldName: "流程" },
        documentField: { fieldId: "fld_document", fieldName: "素材文档" },
        namingField: { fieldId: "fld_name", fieldName: "命名" },
        stages: {
          initial: {
            enabled: true,
            trigger: { fieldId: "fld_status", fieldName: "流程", optionId: "opt_initial", value: "初稿" },
            videoSource: { kind: "docx_section", anchorText: "录屏" },
            reviewSource: { kind: "docx_section", anchorText: "意见" },
            audio: { mode: "video_original" },
            artifactTargetPath: null,
            nameSuffix: "_初稿",
          },
          first_review: {
            enabled: true,
            trigger: { fieldId: "fld_status", fieldName: "流程", optionId: "opt_review", value: "初审修改" },
            videoSource: { kind: "base_attachment", fieldId: "fld_video" },
            reviewSource: { kind: "docx_section", anchorText: "意见" },
            audio: { mode: "video_original" },
            artifactTargetPath: null,
            nameSuffix: "_初审修改",
          },
          final_review: {
            enabled: true,
            trigger: { fieldId: "fld_status", fieldName: "流程", optionId: "opt_final", value: "终审修改" },
            videoSource: { kind: "docx_section", anchorText: "录屏" },
            reviewSource: { kind: "docx_section", anchorText: "意见" },
            audio: {
              mode: "replace_original",
              source: { kind: "base_attachment", fieldId: "fld_audio" },
              durationToleranceSeconds: 3,
            },
            artifactTargetPath: null,
            nameSuffix: "_终审修改",
          },
        },
      }],
    }],
  };
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const result = await request(
      `http://127.0.0.1:${address.port}`,
      "/api/local/feishu/workflow/share/import",
      { method: "POST", body: { configuration, dryRun: true } },
    );
    assert.equal(result.response.status, 200);
    assert.equal(receivedClient, "local-operator");
    assert.equal(receivedDryRun, true);
    assert.equal(receivedPath, "/api/feishu/workflow/share/import");
    assert.equal(receivedContentType, "application/json");
    assert.ok(result.body.diagnostics.some((entry) => entry.code === "FIELD_NOT_FOUND"));
    assert.ok(result.body.diagnostics.some((entry) => entry.code === "PACKAGE_ALIAS_UNAVAILABLE"));
    assert.ok(result.body.diagnostics.some((entry) => entry.code === "PACKAGE_WORKSPACE_PATH_UNBOUND"));
    assert.deepEqual(
      result.body.diagnostics
        .filter((entry) => entry.code === "UPLOAD_TARGET_PATH_UNBOUND")
        .map((entry) => entry.path),
      ["initial", "first_review", "final_review"].map((stageId) => (
        `bases.bas_share.subjects.tbl_subject.stages.${stageId}.artifactTargetPath`
      )),
    );
    assert.ok(result.body.diagnostics.some((entry) => (
      entry.code === "FIELD_NOT_FOUND"
      && entry.path === "bases.bas_share.subjects.tbl_subject.stages.first_review.videoSource.fieldId"
    )));
    assert.ok(result.body.diagnostics.some((entry) => (
      entry.code === "FIELD_TYPE_INVALID"
      && entry.path === "bases.bas_share.subjects.tbl_subject.stages.final_review.audio.source.fieldId"
    )));
    assert.ok(result.body.diagnostics.some((entry) => (
      entry.code === "INVALID_FIELD"
      && entry.path === "bases.bas_share.subjects.tbl_subject"
      && entry.message === "A configured workflow field or stage trigger no longer matches the live subject table"
    )));
    assert.equal(result.body.diagnostics.some((entry) => entry.path?.endsWith(".extra")), false);
    assert.deepEqual(
      result.body.diagnostics
        .filter((entry) => legacyBridgeDiagnosticPaths.some(([expectedPath, expectedCode]) => (
          expectedPath === entry.path && expectedCode === entry.code
        )))
        .map((entry) => [entry.path, entry.code])
        .sort(),
      legacyBridgeDiagnosticPaths.map(([diagnosticPath, code]) => [diagnosticPath, code]).sort(),
    );
    assert.deepEqual(
      result.body.diagnostics
        .map((entry) => entry.path)
        .filter((diagnosticPath) => phasedBridgeDiagnosticPaths.some(([expected]) => expected === diagnosticPath))
        .sort(),
      phasedBridgeDiagnosticPaths.map(([diagnosticPath]) => diagnosticPath).sort(),
    );
    assert.deepEqual(
      result.body.diagnostics
        .filter((entry) => entry.code === "PACKAGE_ALIAS_UNAVAILABLE")
        .map((entry) => entry.alias)
        .sort(),
      ["Auto-cut-missing", "Auto-cut-missing-B", "Auto-cut-missing-C"],
    );
    assert.doesNotMatch(
      JSON.stringify(result.body),
      /shared-secret-sdk-error|Users\\\\secret|Auto-Cut\\\\secret|FEISHUAPPSECRET123/,
    );
    assert.equal(result.body.diagnosticsOk, false);
    assert.equal(result.body.dryRun, true);
    assert.deepEqual((await request(`http://127.0.0.1:${address.port}`, "/api/local/feishu/workflow/catalog")).body.catalog, []);
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("workflow PATCH applies snake_case phased aliases and rejects shadow aliases", async () => {
  const fixtureData = await fixture();
  try {
    const metadataFields = [
      {
        fieldId: "fld_status",
        fieldName: "流程",
        type: 3,
        uiType: "SingleSelect",
        options: [
          { id: "opt_initial", name: "初稿" },
          { id: "opt_updated", name: "更新阶段" },
        ],
      },
      { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
      { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
    ];
    const created = await request(fixtureData.baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: {
        baseToken: "bas_snake_patch",
        baseName: "Snake Patch Base",
        tables: [{ tableId: "tbl_subject", tableName: "语文", fields: metadataFields }],
      },
    });
    assert.equal(created.response.status, 201);
    const key = encodeURIComponent("bas_snake_patch:tbl_subject");
    const stage = (optionId, value) => ({
      enabled: true,
      trigger: { fieldId: "fld_status", fieldName: "流程", optionId, value },
      videoSource: { kind: "docx_section", anchorText: "旧录屏" },
      reviewSource: { kind: "docx_section", anchorText: "修改意见" },
      audio: { mode: "video_original" },
      artifactTargetPath: null,
      nameSuffix: "_旧",
    });
    const first = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}`, {
      method: "PATCH",
      body: {
        trigger: { fieldId: "fld_status", fieldName: "流程", startValue: "初稿", optionId: "opt_initial" },
        title: { fieldId: null, fieldName: null },
        execution: { mode: "manual", concurrencyGroup: "g", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
        statusField: { fieldId: "fld_status", fieldName: "流程" },
        documentField: { fieldId: "fld_document", fieldName: "素材文档" },
        namingField: { fieldId: "fld_name", fieldName: "命名" },
        stages: {
          initial: stage("opt_initial", "初稿"),
          first_review: { ...stage("opt_updated", "更新阶段"), enabled: false, trigger: { fieldId: null, fieldName: null, optionId: null, value: null } },
          final_review: { ...stage("opt_updated", "更新阶段"), enabled: false, trigger: { fieldId: null, fieldName: null, optionId: null, value: null } },
        },
      },
    });
    assert.equal(first.response.status, 200);

    const updated = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}`, {
      method: "PATCH",
      body: {
        expectedVersion: first.body.subject.configVersion,
        stages: {
          initial: {
            trigger: { option_id: "opt_updated", start_value: "更新阶段" },
            video_source: { kind: "docx_section", anchor_text: "新录屏" },
            name_suffix: "_新",
          },
        },
      },
    });
    assert.equal(updated.response.status, 200);
    assert.equal(updated.body.subject.stages.initial.trigger.optionId, "opt_updated");
    assert.equal(updated.body.subject.stages.initial.trigger.value, "更新阶段");
    assert.equal(updated.body.subject.stages.initial.videoSource.anchorText, "新录屏");
    assert.equal(updated.body.subject.stages.initial.nameSuffix, "_新");

    const shadowed = await request(fixtureData.baseUrl, `/api/local/feishu/workflow/subjects/${key}`, {
      method: "PATCH",
      body: {
        expectedVersion: updated.body.subject.configVersion,
        stages: {
          initial: {
            videoSource: { kind: "docx_section", anchorText: "safe" },
            video_source: { kind: "docx_section", anchor_text: "hidden", credential: "secret" },
          },
        },
      },
    });
    assert.equal(shadowed.response.status, 400);
    assert.ok(["INVALID_FIELD", "UNKNOWN_FIELD"].includes(shadowed.body.error.code));
  } finally {
    await fixtureData.app.close();
    await rm(fixtureData.directory, { recursive: true, force: true });
  }
});

test("share import sends only package-bound subjects through the real Bridge validator", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-share-real-bridge-"));
  const metadataFields = [
    {
      fieldId: "fld_status",
      fieldName: "流程",
      type: 3,
      uiType: "SingleSelect",
      options: [
        { id: "opt_initial", name: "初稿" },
        { id: "opt_review", name: "初审修改" },
        { id: "opt_final", name: "终审修改" },
      ],
    },
    { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
    { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
  ];
  const stage = (optionId, value) => ({
    enabled: true,
    trigger: { fieldId: "fld_status", fieldName: "流程", optionId, value },
    videoSource: { kind: "docx_section", anchorText: `${value}录屏` },
    reviewSource: { kind: "docx_section", anchorText: `${value}意见` },
    audio: { mode: "video_original" },
    artifactTargetPath: null,
    nameSuffix: `_${value}`,
  });
  const configuration = {
    schemaVersion: 1,
    bases: [{
      baseToken: "bas_real_share",
      baseName: "真实共享 Base",
      subjects: [{
        subjectKey: "bas_real_share:tbl_subject",
        baseToken: "bas_real_share",
        baseName: "真实共享 Base",
        tableId: "tbl_subject",
        tableName: "语文",
        displayEnabled: true,
        lifecycle: "draft",
        configVersion: 1,
        trigger: { fieldId: "fld_status", fieldName: "流程", startValue: "初稿", optionId: "opt_initial" },
        title: { fieldId: null, fieldName: null },
        execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
        metadata: { fields: metadataFields },
        statusField: { fieldId: "fld_status", fieldName: "流程" },
        documentField: { fieldId: "fld_document", fieldName: "素材文档" },
        namingField: { fieldId: "fld_name", fieldName: "命名" },
        stages: {
          initial: stage("opt_initial", "初稿"),
          first_review: stage("opt_review", "初审修改"),
          final_review: stage("opt_final", "终审修改"),
        },
      }],
    }],
  };
  const realBridgeStore = createWorkflowConfigStore({
    filename: path.join(directory, "bridge-workflow.json"),
    packageAliases: { "Auto-cut-A": { workspacePath: directory } },
    metadataReader: {
      preview: async ({ baseToken }) => ({
        baseToken,
        baseName: "真实共享 Base",
        tables: [{ tableId: "tbl_subject", tableName: "语文", fields: metadataFields }],
      }),
    },
  });
  const unboundSubject = structuredClone(configuration.bases[0].subjects[0]);
  unboundSubject.subjectKey = "bas_real_share:tbl_unbound";
  unboundSubject.tableId = "tbl_unbound";
  unboundSubject.tableName = "尚未选包";
  unboundSubject.packageRoute.packageAlias = null;
  configuration.bases[0].subjects.push(unboundSubject);
  let bridgeConfiguration = null;
  const bridge = createBridgeServer({
    host: "127.0.0.1",
    port: 0,
    configSummary: { tables: 0, packages: 1 },
    workflowStore: {
      ...realBridgeStore,
      importShareable: async (value, options) => {
        bridgeConfiguration = structuredClone(value);
        return realBridgeStore.importShareable(value, options);
      },
    },
  });
  const bridgeAddress = await bridge.listen();
  const app = createTaskboardServer({
    dataDirectory: path.join(directory, "taskboard"),
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: {
      packages: {
        "Auto-cut-A": { projectId: "auto-cut-a", workspacePath: directory, prompt: "fixture prompt" },
      },
    },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const result = await request(
      `http://127.0.0.1:${address.port}`,
      "/api/local/feishu/workflow/share/import",
      { method: "POST", body: { configuration, dryRun: true } },
    );

    assert.equal(result.response.status, 200);
    assert.equal(result.body.diagnosticsOk, true);
    assert.equal(bridgeConfiguration.bases[0].subjects.length, 1);
    assert.equal(result.body.configuration.bases[0].subjects.length, 2);
    assert.ok(result.body.diagnostics.some((entry) => entry.code === "PACKAGE_ALIAS_REQUIRED" && entry.path.includes("tbl_unbound")));
    const [bridgeSubject] = bridgeConfiguration.bases[0].subjects;
    assert.equal(Object.hasOwn(bridgeSubject, "projectId"), false);
    assert.equal(Object.hasOwn(bridgeSubject, "metadata"), false);
  } finally {
    await app.close();
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("share import preserves safe legacy diagnostics from the real Bridge validator", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-share-real-legacy-"));
  const legacySubject = (tableId, overrides = {}) => ({
    subjectKey: `bas_legacy_share:${tableId}`,
    baseToken: "bas_legacy_share",
    baseName: "Legacy Base",
    tableId,
    tableName: tableId,
    displayEnabled: true,
    lifecycle: "draft",
    configVersion: 1,
    trigger: { fieldId: "fld_status", fieldName: "Status", startValue: "Ready", optionId: null },
    title: { fieldId: null, fieldName: null },
    execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
    packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
    upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
    // Some legacy exports wrote explicit null phased keys. They still carry
    // only the legacy trigger contract and must retain legacy diagnostics.
    statusField: null,
    documentField: null,
    namingField: null,
    stages: null,
    ...overrides,
  });
  const configuration = {
    schemaVersion: 1,
    bases: [{
      baseToken: "bas_legacy_share",
      baseName: "Legacy Base",
      sourceUrlLabel: null,
      metadataRefreshedAt: null,
      subjects: [
        legacySubject("tbl_names", {
          title: { fieldId: "fld_title", fieldName: "Title" },
          packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: "fld_subject", branchMap: null },
        }),
        legacySubject("tbl_missing"),
        legacySubject("tbl_ambiguous"),
        legacySubject("tbl_text_trigger", {
          trigger: { fieldId: "fld_status", fieldName: "Status", startValue: "Ready", optionId: "opt_ready" },
        }),
        legacySubject("tbl_invalid"),
      ],
    }],
  };
  const statusField = (fieldName, options) => ({
    fieldId: "fld_status",
    fieldName,
    type: 3,
    uiType: "SingleSelect",
    options,
  });
  const invalidTable = {
    tableId: "tbl_invalid",
    tableName: "tbl_invalid",
    fields: [statusField("Status", [{ id: "opt_ready", name: "Ready" }])],
  };
  const realBridgeStore = createWorkflowConfigStore({
    filename: path.join(directory, "bridge-workflow.json"),
    packageAliases: { "Auto-cut-A": { workspacePath: directory } },
    metadataReader: {
      preview: async ({ baseToken }) => ({
        baseToken,
        baseName: "Legacy Base",
        tables: [{
          tableId: "tbl_names",
          tableName: "tbl_names",
          fields: [
            statusField("Renamed secret status", [{ id: "opt_ready", name: "Ready" }]),
            { fieldId: "fld_title", fieldName: "Renamed secret title", type: 1, uiType: "Text", options: [] },
            { fieldId: "fld_subject", fieldName: "Renamed secret subject", type: 1, uiType: "Text", options: [] },
          ],
        }, {
          tableId: "tbl_missing",
          tableName: "tbl_missing",
          fields: [statusField("Status", [{ id: "opt_other", name: "Other" }])],
        }, {
          tableId: "tbl_ambiguous",
          tableName: "tbl_ambiguous",
          fields: [statusField("Status", [
            { id: "opt_ready_a", name: "Ready" },
            { id: "opt_ready_b", name: "Ready" },
          ])],
        }, {
          tableId: "tbl_text_trigger",
          tableName: "tbl_text_trigger",
          fields: [{ fieldId: "fld_status", fieldName: "Status", type: 1, uiType: "Text", options: [] }],
        }, invalidTable, structuredClone(invalidTable)],
      }),
    },
  });
  const bridge = createBridgeServer({
    host: "127.0.0.1",
    port: 0,
    configSummary: { tables: 0, packages: 1 },
    workflowStore: realBridgeStore,
  });
  const bridgeAddress = await bridge.listen();
  const app = createTaskboardServer({
    dataDirectory: path.join(directory, "taskboard"),
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: {
      packages: {
        "Auto-cut-A": { projectId: "auto-cut-a", workspacePath: directory, prompt: "fixture prompt" },
      },
    },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const result = await request(
      `http://127.0.0.1:${address.port}`,
      "/api/local/feishu/workflow/share/import",
      { method: "POST", body: { configuration, dryRun: true } },
    );

    assert.equal(result.response.status, 200);
    assert.deepEqual(
      result.body.diagnostics
        .filter((entry) => [
          "FIELD_NAME_MISMATCH", "OPTION_NOT_FOUND", "OPTION_AMBIGUOUS",
          "FEISHU_METADATA_INVALID_RESPONSE",
        ].includes(entry.code))
        .map((entry) => [entry.code, entry.path]),
      [
        ["FIELD_NAME_MISMATCH", "bases.bas_legacy_share.subjects.tbl_names.trigger.fieldName"],
        ["FIELD_NAME_MISMATCH", "bases.bas_legacy_share.subjects.tbl_names.title.fieldName"],
        ["OPTION_NOT_FOUND", "bases.bas_legacy_share.subjects.tbl_missing.trigger.startValue"],
        ["OPTION_AMBIGUOUS", "bases.bas_legacy_share.subjects.tbl_ambiguous.trigger.startValue"],
        ["OPTION_NOT_FOUND", "bases.bas_legacy_share.subjects.tbl_text_trigger.trigger.optionId"],
        ["FEISHU_METADATA_INVALID_RESPONSE", "bases.bas_legacy_share.subjects.tbl_invalid"],
      ],
    );
    assert.deepEqual(
      Object.fromEntries(result.body.diagnostics
        .filter((entry) => [
          "FIELD_NAME_MISMATCH", "OPTION_NOT_FOUND", "OPTION_AMBIGUOUS",
          "FEISHU_METADATA_INVALID_RESPONSE",
        ].includes(entry.code))
        .map((entry) => [entry.code, entry.message])),
      {
        FIELD_NAME_MISMATCH: "A configured field name no longer matches the live subject table",
        OPTION_NOT_FOUND: "A configured trigger option is not present in the live subject table",
        OPTION_AMBIGUOUS: "A configured trigger option is ambiguous in the live subject table",
        FEISHU_METADATA_INVALID_RESPONSE: "Live Feishu metadata could not be safely interpreted",
      },
    );
    assert.doesNotMatch(
      JSON.stringify(result.body.diagnostics),
      /Renamed secret|no longer matches Feishu metadata|missing or ambiguous/u,
    );
    assert.equal(result.body.diagnosticsOk, false);
  } finally {
    await app.close();
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("share import rejects a non-loopback Bridge before changing the local catalog", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-share-non-loopback-"));
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: "http://localhost:47824",
    feishuPackages: {
      packages: {
        "Auto-cut-A": { projectId: "auto-cut-a", workspacePath: directory, prompt: "fixture prompt" },
      },
    },
  });
  const configuration = {
    schemaVersion: 1,
    bases: [{
      baseToken: "bas_rejected",
      baseName: "拒绝导入 Base",
      subjects: [{
        subjectKey: "bas_rejected:tbl_subject",
        baseToken: "bas_rejected",
        baseName: "拒绝导入 Base",
        tableId: "tbl_subject",
        tableName: "语文",
        displayEnabled: true,
        lifecycle: "draft",
        configVersion: 1,
        trigger: { fieldId: "fld_status", fieldName: "进度", startValue: "待制作", optionId: null },
        title: { fieldId: null, fieldName: null },
        execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
      }],
    }],
  };
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await request(baseUrl, "/api/local/feishu/workflow/share/import", {
      method: "POST",
      body: { configuration, dryRun: false },
    });
    assert.equal(result.response.status, 503);
    assert.equal(result.body.error.code, "FEISHU_BRIDGE_UNAVAILABLE");
    assert.deepEqual((await request(baseUrl, "/api/local/feishu/workflow/catalog")).body.catalog, []);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("share import refuses Bridge redirects without forwarding the operator request", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-share-redirect-"));
  let redirectedRequests = 0;
  const redirected = createServer(async (incoming, response) => {
    redirectedRequests += 1;
    for await (const _chunk of incoming) { /* drain */ }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ configuration: {}, diagnostics: [] }));
  });
  await new Promise((resolve, reject) => {
    redirected.once("error", reject);
    redirected.listen(0, "127.0.0.1", resolve);
  });
  const redirectedAddress = redirected.address();
  const bridge = createServer(async (incoming, response) => {
    for await (const _chunk of incoming) { /* drain */ }
    response.writeHead(307, {
      location: `http://127.0.0.1:${redirectedAddress.port}/captured`,
    });
    response.end();
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: {
      packages: {
        "Auto-cut-A": { projectId: "auto-cut-a", workspacePath: directory, prompt: "fixture prompt" },
      },
    },
  });
  const configuration = {
    schemaVersion: 1,
    bases: [{
      baseToken: "bas_redirect",
      baseName: "重定向 Base",
      subjects: [{
        subjectKey: "bas_redirect:tbl_subject",
        baseToken: "bas_redirect",
        baseName: "重定向 Base",
        tableId: "tbl_subject",
        tableName: "语文",
        displayEnabled: true,
        lifecycle: "draft",
        configVersion: 1,
        trigger: { fieldId: "fld_status", fieldName: "进度", startValue: "待制作", optionId: null },
        title: { fieldId: null, fieldName: null },
        execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
      }],
    }],
  };
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const result = await request(
      `http://127.0.0.1:${address.port}`,
      "/api/local/feishu/workflow/share/import",
      { method: "POST", body: { configuration, dryRun: false } },
    );
    assert.equal(result.response.status, 503);
    assert.equal(result.body.error.code, "FEISHU_BRIDGE_UNAVAILABLE");
    assert.equal(redirectedRequests, 0);
    assert.deepEqual((await request(`http://127.0.0.1:${address.port}`, "/api/local/feishu/workflow/catalog")).body.catalog, []);
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await new Promise((resolve) => redirected.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("committed share import returns diagnostics recomputed at commit time", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-share-recheck-"));
  let packageReads = 0;
  const packageConfig = {
    "Auto-cut-A": {
      projectId: "auto-cut-a",
      projectName: "Auto-cut-A",
      workspacePath: directory,
      prompt: "fixture prompt",
    },
  };
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuPackageStore: {
      async read() {
        packageReads += 1;
        // Preview checks both workflow compatibility and alias diagnostics;
        // the package disappears before the commit performs those reads again.
        return packageReads <= 2 ? packageConfig : {};
      },
    },
    feishuWorkflowShareImport: async (configuration) => ({ configuration, diagnostics: [] }),
  });
  const configuration = {
    schemaVersion: 1,
    bases: [{
      baseToken: "bas_recheck",
      baseName: "重检 Base",
      subjects: [{
        subjectKey: "bas_recheck:tbl_subject",
        baseToken: "bas_recheck",
        baseName: "重检 Base",
        tableId: "tbl_subject",
        tableName: "语文",
        displayEnabled: true,
        lifecycle: "draft",
        configVersion: 1,
        trigger: { fieldId: "fld_status", fieldName: "进度", startValue: "待制作", optionId: null },
        title: { fieldId: null, fieldName: null },
        execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
      }],
    }],
  };
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const result = await request(baseUrl, "/api/local/feishu/workflow/share/import", {
      method: "POST",
      body: { configuration, dryRun: false },
    });
    assert.equal(result.response.status, 200);
    assert.equal(packageReads, 4);
    assert.ok(result.body.diagnostics.some((entry) => entry.code === "PACKAGE_ALIAS_UNAVAILABLE"));
    assert.equal(result.body.diagnosticsOk, false);
    assert.equal((await request(baseUrl, "/api/local/feishu/workflow/catalog")).body.catalog[0].subjects[0].lifecycle, "draft");
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("workflow sync preserves staged field type errors and maps untrusted Bridge error codes to a safe local error", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-feishu-sync-error-"));
  let requestCount = 0;
  const bridge = createServer(async (incoming, response) => {
    for await (const _chunk of incoming) { /* drain */ }
    requestCount += 1;
    response.writeHead(409, { "content-type": "application/json" });
    response.end(JSON.stringify({
      error: {
        code: requestCount === 1 ? "FEISHUAPPSECRET_LEAK" : "FIELD_TYPE_INVALID",
        message: requestCount === 1
          ? "secret workspace path should never cross the boundary"
          : "stages.initial.audio.source.fieldId has an incompatible type",
      },
    }));
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });
  const bridgeAddress = bridge.address();
  const app = createTaskboardServer({
    dataDirectory: directory,
    codexExecutable: process.execPath,
    feishuBridgeUrl: `http://127.0.0.1:${bridgeAddress.port}`,
    feishuPackages: {
      packages: {
        "Auto-cut-A": { projectId: "auto-cut-a", workspacePath: directory, prompt: "fixture prompt" },
      },
    },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const preview = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: {
        baseToken: "bas_sync_error",
        baseName: "同步错误 Base",
        tables: [{
          tableId: "tbl_subject",
          tableName: "语文",
          fields: [
            {
              fieldId: "fld_status",
              fieldName: "进度",
              type: 3,
              uiType: "SingleSelect",
              options: [{ id: "opt_ready", name: "待制作" }],
            },
            { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
            { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
          ],
        }],
      },
    });
    assert.equal(preview.response.status, 201);
    const key = encodeURIComponent("bas_sync_error:tbl_subject");
    const draft = await request(baseUrl, `/api/local/feishu/workflow/subjects/${key}`, {
      method: "PATCH",
      body: {
        trigger: { fieldId: "fld_status", fieldName: "进度", startValue: "待制作", optionId: "opt_ready" },
        execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
      },
    });
    assert.equal(draft.response.status, 200);
    const enabled = await request(baseUrl, `/api/local/feishu/workflow/subjects/${key}/enable`, {
      method: "POST",
      body: { expectedVersion: draft.body.subject.configVersion },
    });
    assert.equal(enabled.response.status, 409);
    assert.equal(enabled.body.error.code, "FEISHU_WORKFLOW_SYNC_FAILED");
    assert.doesNotMatch(JSON.stringify(enabled.body), /FEISHUAPPSECRET|secret workspace/i);

    const typePreview = await request(baseUrl, "/api/local/feishu/workflow/catalog", {
      method: "POST",
      body: {
        baseToken: "bas_sync_type_error",
        baseName: "同步字段类型错误 Base",
        tables: [{
          tableId: "tbl_subject",
          tableName: "语文",
          fields: [
            {
              fieldId: "fld_status",
              fieldName: "进度",
              type: 3,
              uiType: "SingleSelect",
              options: [{ id: "opt_ready", name: "待制作" }],
            },
            { fieldId: "fld_document", fieldName: "素材文档", type: 1, uiType: "Text", options: [] },
            { fieldId: "fld_name", fieldName: "命名", type: 1, uiType: "Text", options: [] },
          ],
        }],
      },
    });
    assert.equal(typePreview.response.status, 201);
    const typeKey = encodeURIComponent("bas_sync_type_error:tbl_subject");
    const typeDraft = await request(baseUrl, `/api/local/feishu/workflow/subjects/${typeKey}`, {
      method: "PATCH",
      body: {
        trigger: { fieldId: "fld_status", fieldName: "进度", startValue: "待制作", optionId: "opt_ready" },
        execution: { mode: "manual", concurrencyGroup: "default", maxConcurrent: 1, resourceGroups: [] },
        packageRoute: { routeMode: "fixed", packageAlias: "Auto-cut-A", subjectCodeFieldId: null, branchMap: null },
        upload: { enqueueMode: "manual", artifactSourceMode: "manual_select", artifactSourcePath: null, targetId: null, targetPath: null, uploadConcurrency: 1 },
      },
    });
    assert.equal(typeDraft.response.status, 200);
    const typeEnabled = await request(baseUrl, `/api/local/feishu/workflow/subjects/${typeKey}/enable`, {
      method: "POST",
      body: { expectedVersion: typeDraft.body.subject.configVersion },
    });
    assert.equal(typeEnabled.response.status, 409);
    assert.equal(typeEnabled.body.error.code, "FIELD_TYPE_INVALID");
    assert.doesNotMatch(JSON.stringify(typeEnabled.body), /stages\.initial|fieldId|incompatible type/i);
  } finally {
    await app.close();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
