import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  createFeishuPackageStore,
  normalizeFeishuPackages,
  PackageConfigError,
  validateCustomZipOutputDirectory,
} from "../server/feishu-package-config.mjs";

test("managed Auto-Cut package store supports draft, enable, snapshot and CAS", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-store-"));
  const registryPath = path.join(directory, "autocut-packages.json");
  const workspace = path.join(directory, "workspace");
  await mkdir(workspace);
  let now = 0;
  try {
    const store = createFeishuPackageStore({
      filename: registryPath,
      now: () => new Date(++now).toISOString(),
      modelCatalog: {
        models: [{ slug: "gpt-test", supportedReasoningEfforts: ["high"] }],
      },
    });
    const draft = await store.saveDraft({
      alias: "Auto-cut-test",
      name: "Test Auto-Cut",
      projectId: "auto-cut-test",
    });
    assert.equal(draft.state, "draft");
    assert.equal(draft.revision, 1);
    assert.equal(draft.maxConcurrent, 1);
    await assert.rejects(
      () => store.enable(draft.alias, draft.revision),
      (error) => error instanceof PackageConfigError && error.code === "PACKAGE_ENABLE_INVALID",
    );

    const edited = await store.saveDraft({
      alias: draft.alias,
      name: draft.name,
      projectId: draft.projectId,
      workspacePath: workspace,
      model: "gpt-test",
      reasoningEffort: "high",
      prompt: "run the fixture workflow",
      zipSourceDirectory: workspace,
      maxConcurrent: 2,
    }, draft.revision);
    const enabled = await store.enable(edited.alias, edited.revision);
    assert.equal(enabled.state, "enabled");
    assert.equal(enabled.revision, edited.revision + 1);
    assert.equal(enabled.name, "Test Auto-Cut");

    const snapshot = await store.snapshot(enabled.alias);
    snapshot.prompt = "mutated";
    assert.equal((await store.get(enabled.alias)).prompt, "run the fixture workflow");
    await assert.rejects(
      () => store.saveDraft({ alias: enabled.alias, name: "stale", projectId: enabled.projectId }, edited.revision),
      (error) => error instanceof PackageConfigError && error.code === "PACKAGE_REVISION_CONFLICT",
    );

    const persisted = JSON.parse(await readFile(registryPath, "utf8"));
    assert.equal(persisted.version, 1);
    assert.equal(persisted.packages[enabled.alias].state, "enabled");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("custom ZIP output mode persists only with an existing writable directory", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-custom-output-"));
  const workspace = path.join(directory, "workspace");
  const custom = path.join(directory, "custom-output");
  await mkdir(workspace);
  await mkdir(custom);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createFeishuPackageStore({ packages: {} });
  const draft = await store.saveDraft({
    alias: "Auto-cut-custom-output",
    name: "Custom output",
    projectId: "custom-output",
    workspacePath: workspace,
    prompt: "fixture",
    zipOutputMode: "custom",
    zipSourceDirectory: custom,
  });
  assert.equal(draft.zipOutputMode, "custom");
  assert.equal(draft.zipSourceDirectory, path.normalize(custom));
  assert.equal((await store.snapshot(draft.alias)).zipOutputMode, "custom");
  await assert.rejects(
    () => store.saveDraft(draft.alias, {
      zipOutputMode: "custom",
      zipSourceDirectory: path.join(directory, "missing"),
    }, draft.revision),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_CUSTOM_ZIP_OUTPUT_INVALID",
  );
});

test("legacy package records omit ZIP output mode and invalid modes are rejected", () => {
  const legacy = normalizeFeishuPackages({
    AutoCutLegacy: { projectId: "legacy", zipSourceDirectory: "C:\\legacy-output" },
  });
  assert.equal(Object.hasOwn(legacy.AutoCutLegacy, "zipOutputMode"), false);
  assert.throws(
    () => normalizeFeishuPackages({ version: 1, packages: {
      invalid: { projectId: "invalid", state: "draft", zipOutputMode: "other" },
    } }),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_INVALID",
  );
});

test("custom ZIP output validation requires an absolute existing writable directory", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-custom-validate-"));
  const file = path.join(directory, "file");
  await writeFile(file, "fixture");
  t.after(() => rm(directory, { recursive: true, force: true }));
  assert.equal(await validateCustomZipOutputDirectory(directory), path.normalize(directory));
  for (const value of ["", "relative", path.join(directory, "missing"), file]) {
    await assert.rejects(
      () => validateCustomZipOutputDirectory(value),
      (error) => error instanceof PackageConfigError && error.code === "PACKAGE_CUSTOM_ZIP_OUTPUT_INVALID",
    );
  }
  if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
    const readOnly = path.join(directory, "read-only");
    await mkdir(readOnly);
    await chmod(readOnly, 0o555);
    try {
      await assert.rejects(
        () => validateCustomZipOutputDirectory(readOnly),
        (error) => error instanceof PackageConfigError && error.code === "PACKAGE_CUSTOM_ZIP_OUTPUT_INVALID",
      );
    } finally {
      await chmod(readOnly, 0o755);
    }
  }
});

test("persisted package identity is immutable while execution settings remain editable", async () => {
  const store = createFeishuPackageStore({ packages: {} });
  const created = await store.saveDraft({
    alias: "auto-cut-lite",
    name: "Auto-cut-lite1.6.9",
    projectId: "auto-cut-lite",
    prompt: "initial prompt",
  });

  await assert.rejects(
    () => store.saveDraft(created.alias, { alias: "auto-cut-lite-renamed" }, created.revision),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_IDENTITY_IMMUTABLE",
  );
  await assert.rejects(
    () => store.saveDraft(created.alias, { projectId: "other-package" }, created.revision),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_IDENTITY_IMMUTABLE",
  );
  await assert.rejects(
    () => store.saveDraft(created.alias, { name: "Auto-cut-lite1.7.0" }, created.revision),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_IDENTITY_IMMUTABLE",
  );

  const updated = await store.saveDraft(created.alias, {
    name: created.name,
    prompt: "updated prompt",
    maxConcurrent: 2,
  }, created.revision);
  assert.equal(updated.alias, "auto-cut-lite");
  assert.equal(updated.projectId, "auto-cut-lite");
  assert.equal(updated.name, "Auto-cut-lite1.6.9");
  assert.equal(updated.maxConcurrent, 2);
});

test("package resource groups trim, deduplicate, and default to an empty list", () => {
  const packages = normalizeFeishuPackages({
    version: 1,
    packages: {
      "Auto-cut-resource-groups": {
        projectId: "auto-cut-resource-groups",
        state: "draft",
        resourceGroups: [" 剪映主机 ", "音频工作站", "剪映主机", "  "],
      },
      "Auto-cut-default-resource-groups": {
        projectId: "auto-cut-default-resource-groups",
        state: "draft",
      },
    },
  });

  assert.deepEqual(packages["Auto-cut-resource-groups"].resourceGroups, ["剪映主机", "音频工作站"]);
  assert.deepEqual(packages["Auto-cut-default-resource-groups"].resourceGroups, []);
  assert.throws(
    () => normalizeFeishuPackages({ version: 1, packages: {
      "Auto-cut-invalid-resource-groups": {
        projectId: "auto-cut-invalid-resource-groups",
        state: "draft",
        resourceGroups: ["剪映主机", 1],
      },
    } }),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_INVALID",
  );
});

test("package aliases support controlled Chinese subject names", async () => {
  const store = createFeishuPackageStore({ packages: {} });
  const record = await store.saveDraft({
    alias: "Auto-cut-小学语文",
    name: "小学语文 Auto-Cut",
    projectId: "auto-cut-primary-school-chinese",
  });
  assert.equal(record.alias, "Auto-cut-小学语文");
  assert.equal((await store.get("Auto-cut-小学语文")).state, "draft");
});

test("preserves valid aliases that overlap object properties or registry metadata names", async () => {
  const store = createFeishuPackageStore({ packages: {} });
  for (const [index, alias] of ["toString", "host", "version", "tables"].entries()) {
    const record = await store.saveDraft({
      alias,
      name: `Package ${alias}`,
      projectId: `auto-cut-${index}`,
    });
    assert.equal(record.alias, alias);
    assert.equal((await store.get(alias)).alias, alias);
  }
  assert.deepEqual(
    (await store.list()).map((entry) => entry.alias),
    ["toString", "host", "version", "tables"],
  );
});

test("requires an explicit state for versioned registry entries", () => {
  assert.throws(
    () => normalizeFeishuPackages({ version: 1, packages: {
      "Auto-cut-missing-state": {
        projectId: "auto-cut-missing-state",
        workspacePath: null,
        prompt: null,
      },
    } }),
    /state is required/,
  );
});

test("rejects unsupported versions and duplicate enabled project ids", () => {
  assert.throws(
    () => normalizeFeishuPackages({ version: 999, packages: {} }),
    (error) => error.code === "PACKAGE_REGISTRY_UNSUPPORTED",
  );
  assert.throws(
    () => normalizeFeishuPackages({ version: 1, packages: {
      "Auto-cut-one": { projectId: "shared", state: "enabled" },
      "Auto-cut-two": { projectId: "shared", state: "enabled" },
    } }),
    /duplicate package projectId/,
  );
});

test("rejects reserved package aliases", () => {
  assert.throws(
    () => normalizeFeishuPackages({ version: 1, packages: {
      ["__proto__"]: { alias: "__proto__", projectId: "prototype", state: "draft" },
    } }),
    /alias is invalid/,
  );
});

test("remove reports Base/table/task references and aliases remain unique", async () => {
  const refs = [
    { baseToken: "bas_demo", tableId: "tbl_math", tableName: "数学" },
    { taskId: "task-1", title: "剪辑任务" },
  ];
  const store = createFeishuPackageStore({
    packages: {
      "Auto-cut-a": {
        projectId: "auto-cut-a",
        workspacePath: "C:\\Auto-Cut\\a",
        prompt: "fixture",
      },
    },
    listReferences: async () => refs,
  });
  await assert.rejects(
    () => store.remove("Auto-cut-a", 1),
    (error) => error instanceof PackageConfigError
      && error.code === "PACKAGE_IN_USE"
      && error.details.references.length === 2,
  );
  await assert.rejects(
    () => store.saveDraft({ alias: "Auto-cut-a", name: "Duplicate", projectId: "other" }),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_ALIAS_EXISTS",
  );
});

test("enable rejects an unsupported model and reasoning effort", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-model-"));
  const workspace = path.join(directory, "workspace");
  await mkdir(workspace);
  try {
    const store = createFeishuPackageStore({
      packages: {},
      modelCatalog: { models: [{ slug: "gpt-test", supportedReasoningEfforts: ["low"] }] },
    });
    const draft = await store.saveDraft({
      alias: "Auto-cut-model",
      name: "Model",
      projectId: "auto-cut-model",
      workspacePath: workspace,
      model: "missing-model",
      reasoningEffort: "high",
      prompt: "fixture",
    });
    await assert.rejects(
      () => store.enable(draft.alias, draft.revision),
      (error) => error instanceof PackageConfigError && error.code === "PACKAGE_MODEL_UNAVAILABLE",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("enable rejects a missing model catalog", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-no-catalog-"));
  const workspace = path.join(directory, "workspace");
  await mkdir(workspace);
  try {
    const store = createFeishuPackageStore({ packages: {} });
    const draft = await store.saveDraft({
      alias: "Auto-cut-no-catalog",
      name: "No catalog",
      projectId: "auto-cut-no-catalog",
      workspacePath: workspace,
      model: "gpt-test",
      reasoningEffort: "high",
      prompt: "fixture",
    });
    await assert.rejects(
      () => store.enable(draft.alias, draft.revision),
      (error) => error instanceof PackageConfigError && error.code === "PACKAGE_MODEL_CATALOG_UNAVAILABLE",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("concurrent mutations serialize compare-and-swap against the latest revision", async () => {
  const store = createFeishuPackageStore({ packages: {} });
  const draft = await store.saveDraft({ alias: "Auto-cut-race", name: "Race", projectId: "auto-cut-race" });
  const results = await Promise.allSettled([
    store.saveDraft("Auto-cut-race", { prompt: "first" }, draft.revision),
    store.saveDraft("Auto-cut-race", { prompt: "second" }, draft.revision),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(results.filter((entry) => entry.status === "rejected")[0].reason.code, "PACKAGE_REVISION_CONFLICT");
  assert.equal((await store.get("Auto-cut-race")).revision, 2);
});

test("separate stores sharing a registry serialize compare-and-swap", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-shared-race-"));
  const filename = path.join(directory, "packages.json");
  try {
    const firstStore = createFeishuPackageStore({ filename });
    const secondStore = createFeishuPackageStore({ filename });
    const draft = await firstStore.saveDraft({ alias: "Auto-cut-shared", name: "Shared", projectId: "shared" });
    const results = await Promise.allSettled([
      firstStore.saveDraft("Auto-cut-shared", { prompt: "first" }, draft.revision),
      secondStore.saveDraft("Auto-cut-shared", { prompt: "second" }, draft.revision),
    ]);
    assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
    assert.equal(results.filter((entry) => entry.status === "rejected")[0].reason.code, "PACKAGE_REVISION_CONFLICT");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("separate stores sharing a registry serialize remove and update", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-shared-remove-"));
  const filename = path.join(directory, "packages.json");
  try {
    const firstStore = createFeishuPackageStore({ filename });
    const secondStore = createFeishuPackageStore({ filename });
    const draft = await firstStore.saveDraft({ alias: "Auto-cut-shared-remove", name: "Shared", projectId: "shared-remove" });
    const results = await Promise.allSettled([
      secondStore.saveDraft(draft.alias, { prompt: "updated" }, draft.revision),
      firstStore.remove(draft.alias, draft.revision),
    ]);
    assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
    assert.ok(["PACKAGE_REVISION_CONFLICT", "PACKAGE_NOT_FOUND"].includes(
      results.filter((entry) => entry.status === "rejected")[0].reason.code,
    ));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malformed registry fails closed instead of becoming an empty catalog", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-malformed-"));
  const filename = path.join(directory, "packages.json");
  await writeFile(filename, "{not-json", "utf8");
  try {
    const store = createFeishuPackageStore({ filename });
    await assert.rejects(() => store.list(), (error) => error.code === "PACKAGE_REGISTRY_INVALID");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("store saveDraft rejects server-managed fields", async () => {
  const store = createFeishuPackageStore({ packages: {} });
  await assert.rejects(
    () => store.saveDraft({ alias: "Auto-cut-managed", name: "Managed", projectId: "managed", state: "enabled" }),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_INVALID",
  );
  await assert.rejects(
    () => store.saveDraft({ alias: "Auto-cut-managed", name: "Managed", projectId: "managed", updatedAt: "2099-01-01T00:00:00.000Z" }),
    (error) => error instanceof PackageConfigError && error.code === "PACKAGE_INVALID",
  );
});

test("enabled-package operations serialize with deletion in either order", async () => {
  const alias = "Auto-cut-restore-race";
  let referenced = false;
  const store = createFeishuPackageStore({
    packages: { [alias]: { projectId: "restore-race", state: "enabled" } },
    listReferences: () => referenced ? [{ type: "task", taskId: "restored" }] : [],
  });
  assert.equal(typeof store.withEnabledPackage, "function");
  const restoreFirst = await Promise.allSettled([
    store.withEnabledPackage(alias, () => { referenced = true; return "restored"; }),
    store.remove(alias, 1),
  ]);
  assert.equal(restoreFirst[0].value, "restored");
  assert.equal(restoreFirst[1].reason.code, "PACKAGE_IN_USE");
  referenced = false;
  const deleteFirst = await Promise.allSettled([
    store.remove(alias, 1),
    store.withEnabledPackage(alias, () => { referenced = true; }),
  ]);
  assert.equal(deleteFirst[0].status, "fulfilled");
  assert.equal(deleteFirst[1].reason.code, "PACKAGE_NOT_FOUND");
  assert.equal(referenced, false);
});

test("enabled-package operations share the mutation queue across stores on one registry", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-package-restore-race-"));
  const filename = path.join(directory, "packages.json");
  const alias = "Auto-cut-shared-restore";
  try {
    await writeFile(filename, JSON.stringify({ [alias]: { projectId: "shared-restore", state: "enabled" } }));
    let enterCheck;
    let releaseCheck;
    const checking = new Promise((resolve) => { enterCheck = resolve; });
    const resume = new Promise((resolve) => { releaseCheck = resolve; });
    const first = createFeishuPackageStore({ filename, listReferences: async () => {
      enterCheck();
      await resume;
      return [];
    } });
    const second = createFeishuPackageStore({ filename });
    assert.equal(typeof second.withEnabledPackage, "function");
    let restored = false;
    const deleting = first.remove(alias, 1);
    await checking;
    const restoring = second.withEnabledPackage(alias, () => { restored = true; });
    const results = Promise.allSettled([deleting, restoring]);
    releaseCheck();
    const settled = await results;
    assert.equal(settled[0].status, "fulfilled");
    assert.equal(settled[1].reason.code, "PACKAGE_NOT_FOUND");
    assert.equal(restored, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an edit package's model is checked against the relay in use, not Codex's catalog", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "taskboard-edit-model-"));
  const workspace = path.join(directory, "workspace");
  await mkdir(workspace);
  await writeFile(path.join(workspace, "PACKAGE-MANIFEST.json"), JSON.stringify({
    embedded_runtime: { version: "0.1.0" },
    interface: { workflowTemplate: { id: "document_edit_zip", version: 1 }, artifactKind: "edit_zip",
      zipOutput: { relativeDirectory: "output" } },
  }));
  try {
    // A Codex catalog without the model: only the relay's list counts for the edit package.
    const store = createFeishuPackageStore({ packages: {}, modelCatalog: { models: [] } });
    const draft = await store.saveDraft({
      alias: "Auto-cut-edit",
      name: "Edit",
      projectId: "auto-cut-edit",
      workspacePath: workspace,
      model: "claude-opus-5-5",
      reasoningEffort: "high",
      prompt: "fixture",
    });
    await assert.rejects(
      () => store.enable(draft.alias, draft.revision, {
        getRelayModels: async () => ({ ok: true, models: ["gpt-6-astra"], provider: "主用" }),
      }),
      (error) => error.code === "PACKAGE_MODEL_UNAVAILABLE" && error.message.includes("主用") && error.message.includes("claude-opus-5-5"),
    );
    const enabled = await store.enable(draft.alias, draft.revision, {
      getRelayModels: async () => ({ ok: true, models: ["gpt-6-astra", "claude-opus-5-5"], provider: "主用" }),
    });
    assert.equal(enabled.state, "enabled");
    // a relay that does not list its models does not stop enabling (the run checks again)
    const other = await store.saveDraft({
      alias: "Auto-cut-edit-2", name: "Edit 2", projectId: "auto-cut-edit-2", workspacePath: workspace,
      model: "any-model", reasoningEffort: "ultra", prompt: "fixture",
    });
    assert.equal((await store.enable(other.alias, other.revision, {
      getRelayModels: async () => ({ ok: false, errorCode: "AI_PROVIDER_MODELS_UNAVAILABLE" }),
    })).state, "enabled");
    // a package that chose its own interface is checked against that interface's models
    const chosen = "11111111-1111-4111-8111-111111111111";
    const third = await store.saveDraft({
      alias: "Auto-cut-edit-3", name: "Edit 3", projectId: "auto-cut-edit-3", workspacePath: workspace,
      model: "claude-opus-5-5", reasoningEffort: "high", prompt: "fixture", aiProviderId: chosen,
    });
    assert.equal(third.aiProviderId, chosen);
    const asked = [];
    await store.enable(third.alias, third.revision, {
      getRelayModels: async (id) => { asked.push(id); return { ok: true, models: ["claude-opus-5-5"], provider: "Claude" }; },
    });
    assert.deepEqual(asked, [chosen]);
    await assert.rejects(() => store.saveDraft({ alias: "Auto-cut-edit-4", name: "Edit 4", projectId: "auto-cut-edit-4",
      workspacePath: workspace, prompt: "fixture", aiProviderId: "not-an-id" }), { code: "PACKAGE_INVALID" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
