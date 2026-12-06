import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { inspectAutoCutPackageWorkspace } from "../server/feishu-package-identity.mjs";

test("a source checkout shows the installed commit suffix", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taskboard-identity-"));
  const workspace = path.join(root, "workspace");
  const local = path.join(root, "local");
  const installed = path.join(local, "Auto-Cut", "auto-cut-autoedit");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(workspace, ".codex-plugin"), { recursive: true });
  await mkdir(installed, { recursive: true });
  await writeFile(path.join(workspace, ".codex-plugin", "plugin.json"), JSON.stringify({
    name: "auto-cut-autoedit", version: "0.2.0", interface: {},
  }));
  await writeFile(path.join(workspace, "PACKAGE-MANIFEST.json"), JSON.stringify({
    name: "auto-cut-autoedit", version: "0.2.0",
    embedded_runtime: { name: "auto-cut-autoedit", version: "0.2.0", version_relationship: "same" },
    interface: { workflowTemplate: { id: "document_edit_zip", version: 1 },
                 zipOutput: { relativeDirectory: "output" } },
  }));
  await writeFile(path.join(installed, "deployment-report.json"), JSON.stringify({
    deployment_status: "installed", workspace_root: workspace, plugin_version: "0.2.0+4d16096",
    source_commit: "4d16096a6ce9b026f737967bac91acf3762adda6",
  }));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = local;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  });

  const identity = await inspectAutoCutPackageWorkspace({ workspacePath: workspace, existingPackages: [] });

  assert.equal(identity.pluginVersion, "0.2.0+4d16096");
  assert.equal(identity.runtimeVersion, "0.2.0+4d16096");
  assert.equal(identity.displayName, "Auto-cut-autoedit0.2.0+4d16096");
});
