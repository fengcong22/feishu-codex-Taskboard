import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LOCAL_CREDENTIALS_ENTROPY, readSavedFeishuCredentials } from "../taskboard/shared/feishu-credentials.mjs";

// Reversible stand-in for DPAPI; the real one is exercised on Windows only.
const protection = Object.freeze({
  available: () => true,
  protect: async (bytes) => Buffer.from(`enc:${bytes.toString("base64")}`),
  unprotect: async (bytes) => Buffer.from(bytes.toString().replace(/^enc:/u, ""), "base64"),
});

async function dataDirectory(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-credentials-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

test("the Bridge falls back to .env.local when no app was bound", async (t) => {
  assert.equal(await readSavedFeishuCredentials({ dataDirectory: await dataDirectory(t), protection }), null);
});

test("the Bridge reads the app Taskboard saved, and nothing from an unrelated file", async (t) => {
  const directory = await dataDirectory(t);
  const payload = { version: 1, feishu: { appId: "cli_abcdef123456", appSecret: "secret-value-123",
    updatedAt: "2026-11-29T00:00:00.000Z" } };
  await writeFile(path.join(directory, "local-credentials.bin"), JSON.stringify({ version: 1,
    ciphertext: (await protection.protect(Buffer.from(JSON.stringify(payload), "utf8"))).toString("base64") }));
  assert.deepEqual(await readSavedFeishuCredentials({ dataDirectory: directory, protection }), payload.feishu);

  // A crafted payload with an unusable app is ignored rather than used.
  await writeFile(path.join(directory, "local-credentials.bin"), JSON.stringify({ version: 1,
    ciphertext: (await protection.protect(Buffer.from(JSON.stringify({ version: 1,
      feishu: { appId: "not-an-app", appSecret: "x" } }), "utf8"))).toString("base64") }));
  assert.equal(await readSavedFeishuCredentials({ dataDirectory: directory, protection }), null);
});

test("an unreadable or unsupported file never breaks startup", async (t) => {
  const directory = await dataDirectory(t);
  await writeFile(path.join(directory, "local-credentials.bin"), "not json");
  assert.equal(await readSavedFeishuCredentials({ dataDirectory: directory, protection }), null);
  await writeFile(path.join(directory, "local-credentials.bin"), JSON.stringify({ version: 99, ciphertext: "AAA=" }));
  assert.equal(await readSavedFeishuCredentials({ dataDirectory: directory, protection }), null);
  // Nothing is read on a platform without DPAPI.
  assert.equal(await readSavedFeishuCredentials({ dataDirectory: directory,
    protection: { ...protection, available: () => false } }), null);
});

test("the purpose label keeps Bridge and Taskboard on the same ciphertext", () => {
  assert.equal(LOCAL_CREDENTIALS_ENTROPY, "codex-taskboard:local-credentials:v1");
});
