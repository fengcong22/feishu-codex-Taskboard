import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createLocalAccountStore, parseCliJson, silentWavBase64, verifyFeishuApp, verifyVolcAsr }
  from "../server/local-account-store.mjs";
import { applyVolcEnv } from "../server/volc-env.mjs";
import { createTaskboardServer } from "../server/index.mjs";
import { readSavedFeishuCredentials } from "../shared/feishu-credentials.mjs";
import { listenTaskboardOnFetchSafePort } from "../../test/fetch-safe-listen.mjs";

// Reversible stand-in for DPAPI so the tests run on every platform.
const fakeProtection = Object.freeze({
  available: () => true,
  protect: async (bytes) => Buffer.from(`enc:${bytes.toString("base64")}`),
  unprotect: async (bytes) => Buffer.from(bytes.toString().replace(/^enc:/u, ""), "base64"),
});

const FEISHU_OK = { code: 0, tenant_access_token: "t-abc" };
const FEISHU_BAD = { code: 10014, msg: "app secret invalid" };

/** A fetch stand-in: records calls, answers Feishu and Volcengine by URL. */
function fakeFetch({ feishu = FEISHU_OK, volcStatus = "20000000", volcHttp = 200 } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("open.feishu.cn")) return new Response(JSON.stringify(feishu), { status: 200 });
    if (url.includes("openspeech.bytedance.com")) {
      return new Response("{}", { status: volcHttp, headers: { "x-api-status-code": volcStatus } });
    }
    throw new Error(`unexpected ${url}`);
  };
  return { impl, calls };
}

/** A lark-cli stand-in: `whoami` reports the state, `auth login` returns a device code. */
function fakeLark({ loggedIn = false } = {}) {
  const calls = [];
  const state = { loggedIn };
  const run = async (executable, args) => {
    calls.push([executable, ...args]);
    if (args[0] === "whoami") {
      return { ok: true, code: null, stderr: "", stdout: JSON.stringify(state.loggedIn
        ? { appId: "cli_a1b2c3d4", brand: "feishu", identity: "user", available: true,
          onBehalfOf: { userName: "张三", openId: "ou_1" } }
        : { appId: "cli_a1b2c3d4", available: false }) };
    }
    if (args[0] === "auth" && args[1] === "login" && args.includes("--no-wait")) {
      return { ok: true, code: null, stderr: "", stdout: JSON.stringify({ device_code: "dev-code-123456",
        verification_url: "https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=x", expires_in: 600 }) };
    }
    if (args[0] === "auth" && args[1] === "login") { state.loggedIn = true; return { ok: true, code: null, stdout: "{}", stderr: "" }; }
    if (args[0] === "auth" && args[1] === "logout") { state.loggedIn = false; return { ok: true, code: null, stdout: "", stderr: "" }; }
    if (args[0] === "auth" && args[1] === "qrcode") return { ok: true, code: null, stdout: "█▀█\n█▄█\n", stderr: "" };
    if (args[0] === "config" && args[1] === "init") return { ok: true, code: null, stdout: "", stderr: "" };
    if (args[0] === "profile" && args[1] === "list") {
      return { ok: true, code: null, stderr: "", stdout: JSON.stringify([
        { name: "cli_a1b2c3d4", appId: "cli_a1b2c3d4", brand: "feishu", active: true, user: "张三" },
        { name: "cli_z9y8x7w6", appId: "cli_z9y8x7w6", brand: "feishu", active: false, user: "李四" },
      ]) };
    }
    if (args[0] === "profile" && args[1] === "use") return { ok: true, code: null, stdout: "", stderr: "" };
    return { ok: false, code: "EXIT", stdout: "", stderr: "unsupported" };
  };
  return { calls, run, state };
}

async function fixture(t, { fetchOptions, larkOptions } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "local-accounts-"));
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const dataDirectory = path.join(root, "data");
  const localAppData = path.join(root, "localappdata");
  const volcDir = path.join(localAppData, "Auto-Cut", "auto-cut-lite", "config");
  await mkdir(dataDirectory, { recursive: true });
  await mkdir(volcDir, { recursive: true });
  const remote = fakeFetch(fetchOptions);
  const lark = fakeLark(larkOptions);
  const store = createLocalAccountStore({ dataDirectory, environment: { LOCALAPPDATA: localAppData },
    protection: fakeProtection, fetchImpl: remote.impl, runCli: lark.run,
    now: () => new Date("2026-11-29T00:00:00.000Z") });
  return { root, dataDirectory, localAppData, volcEnv: path.join(volcDir, ".env"), store, remote, lark,
    cleanup, app(child) { const server = createTaskboardServer(child); cleanup.push(() => server.close()); return server; } };
}

function send(baseUrl, method, route, body, headers = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(baseUrl + route, { method, headers: { "content-type": "application/json",
      ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }), ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, text, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("a saved Feishu app is validated, encrypted on disk and readable by the Bridge", async (t) => {
  const x = await fixture(t);
  const result = await x.store.saveFeishuApp({ appId: "cli_abcdef123456", appSecret: "secret-value-123" });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.state.feishu.saved, true);
  assert.equal(result.state.feishu.appId, "cli_abcdef123456");
  const raw = await readFile(path.join(x.dataDirectory, "local-credentials.bin"), "utf8");
  assert.ok(!raw.includes("secret-value-123"));
  assert.ok(!JSON.stringify(result).includes("secret-value-123"));
  // The Bridge reads the same file with the same purpose label.
  assert.deepEqual(await readSavedFeishuCredentials({ dataDirectory: x.dataDirectory, protection: fakeProtection }),
    { appId: "cli_abcdef123456", appSecret: "secret-value-123", updatedAt: "2026-11-29T00:00:00.000Z" });
  // A rejected app is reported and saves nothing.
  const remote = fakeFetch({ feishu: FEISHU_BAD });
  const rejected = createLocalAccountStore({ dataDirectory: path.join(x.root, "other"),
    environment: { LOCALAPPDATA: x.localAppData }, protection: fakeProtection, fetchImpl: remote.impl });
  assert.deepEqual(await rejected.saveFeishuApp({ appId: "cli_abcdef123456", appSecret: "wrong-secret-1" }),
    { ok: false, errorCode: "FEISHU_CREDENTIALS_REJECTED", status: 10014 });
});

test("a saved Feishu app is removed without touching anything else", async (t) => {
  const x = await fixture(t);
  await x.store.saveFeishuApp({ appId: "cli_abcdef123456", appSecret: "secret-value-123" });
  const state = await x.store.removeFeishuApp();
  assert.equal(state.feishu.saved, false);
  assert.equal(await readSavedFeishuCredentials({ dataDirectory: x.dataDirectory, protection: fakeProtection }), null);
});

test("the Feishu check asks for a tenant token and never logs the secret", async () => {
  const remote = fakeFetch();
  assert.deepEqual(await verifyFeishuApp({ appId: "cli_x", appSecret: "secret-1", fetchImpl: remote.impl }), { ok: true });
  const body = JSON.parse(remote.calls[0].init.body);
  assert.deepEqual(body, { app_id: "cli_x", app_secret: "secret-1" });
});

test("the Volcengine check posts one silent second and reads the status header", async () => {
  const ok = fakeFetch();
  assert.deepEqual(await verifyVolcAsr({ appId: "123", accessToken: "token-1234", resourceId: "volc.bigasr.auc",
    fetchImpl: ok.impl }), { ok: true });
  const headers = ok.calls[0].init.headers;
  assert.equal(headers["X-Api-App-Key"], "123");
  assert.equal(headers["X-Api-Access-Key"], "token-1234");
  assert.equal(headers["X-Api-Resource-Id"], "volc.bigasr.auc");
  assert.equal(JSON.parse(ok.calls[0].init.body).audio.format, "wav");
  assert.equal(JSON.parse(ok.calls[0].init.body).audio.data, silentWavBase64());

  const bad = fakeFetch({ volcStatus: "45000001", volcHttp: 200 });
  assert.deepEqual(await verifyVolcAsr({ appId: "123", accessToken: "token-1234", fetchImpl: bad.impl }),
    { ok: false, errorCode: "VOLC_ASR_REJECTED", status: Number("45000001") });
});

test("a missing resource ID falls back to model 2.0, never the retired 1.0 ID", async (t) => {
  // 1.0 and 2.0 bill under different items, so falling back to 1.0 spends account
  // balance while a 2.0 recording package goes undeducted (2026-11-30).
  const ok = fakeFetch();
  await verifyVolcAsr({ appId: "123", accessToken: "token-1234", fetchImpl: ok.impl });
  assert.equal(ok.calls[0].init.headers["X-Api-Resource-Id"], "volc.seedasr.auc");

  const x = await fixture(t);
  await writeFile(x.volcEnv, "VOLC_ASR_APP_ID=old-app\n", "utf8");
  // Saving without a resource ID must not write the retired ID back into the file.
  await x.store.saveVolc({ mode: "api_key", apiKey: "volc-api-key-1234" });
  assert.match(await readFile(x.volcEnv, "utf8"), /^VOLC_ASR_RESOURCE_ID=volc\.seedasr\.auc$/mu);

  // The credential test posts a silent second too, so it must carry the same ID.
  await x.store.testVolc({ mode: "api_key", apiKey: "volc-api-key-1234" });
  const posted = x.remote.calls.filter((call) => call.url.includes("openspeech.bytedance.com"));
  assert.equal(posted.at(-1).init.headers["X-Api-Resource-Id"], "volc.seedasr.auc");
});

test("saving Volcengine ASR keeps the rest of the runtime .env and backs it up", async (t) => {
  const x = await fixture(t);
  await writeFile(x.volcEnv, "VOLC_ASR_APP_ID=old-app\nAUTO_CUT_AI_REVIEW=1\n", "utf8");
  const result = await x.store.saveVolc({ mode: "api_key", apiKey: "volc-api-key-1234", resourceId: "volc.bigasr.auc" });
  assert.equal(result.ok, true, JSON.stringify(result));
  const saved = await readFile(x.volcEnv, "utf8");
  assert.ok(saved.includes("AUTO_CUT_AI_REVIEW=1"));
  assert.ok(saved.includes("VOLC_ASR_API_KEY=volc-api-key-1234"));
  assert.ok(!saved.includes("old-app"));
  assert.ok((await readFile(`${x.volcEnv}.taskboard-backup`, "utf8")).includes("old-app"));
  assert.equal(result.state.mode, "api_key");
  assert.equal(result.state.apiKeyHint, "…1234");
  // Leaving the API key blank keeps it out of the file only when the caller switches modes.
  await x.store.saveVolc({ mode: "app_id_token", appId: "7654321", accessToken: "access-token-9876",
    resourceId: "volc.bigasr.auc" });
  const switched = await readFile(x.volcEnv, "utf8");
  assert.ok(!switched.includes("VOLC_ASR_API_KEY="));
  assert.ok(switched.includes("VOLC_ASR_APP_ID=7654321"));
  assert.ok(switched.includes("AUTO_CUT_AI_REVIEW=1"));
  assert.ok(!(await x.store.volcState()).apiKeyHint);
});

test("the runtime .env is rewritten without duplicating managed keys", () => {
  const out = applyVolcEnv("A=1\nVOLC_ASR_APP_ID=old\nVOLC_ASR_APP_ID=older\nB=2\n\n",
    { VOLC_ASR_APP_ID: "new", VOLC_ASR_RESOURCE_ID: "volc.bigasr.auc" });
  assert.equal(out, "A=1\nVOLC_ASR_APP_ID=new\nB=2\nVOLC_ASR_RESOURCE_ID=volc.bigasr.auc\n");
});

test("lark-cli status, device login and QR code are driven without a shell", async (t) => {
  const x = await fixture(t);
  assert.equal((await x.store.larkStatus()).loggedIn, false);
  const started = await x.store.larkLoginStart({});
  assert.deepEqual(Object.keys(started).sort(), ["deviceCode", "expiresInSeconds", "ok", "verificationUrl"]);
  const finished = await x.store.larkLoginFinish({ deviceCode: started.deviceCode });
  assert.equal(finished.ok, true);
  assert.equal(finished.status.loggedIn, true);
  assert.equal(finished.status.userName, "张三");
  const qr = await x.store.larkQrCode({ verificationUrl: started.verificationUrl });
  assert.equal(qr.ok, true);
  await x.store.larkLogout();
  assert.equal(x.lark.state.loggedIn, false);
});

test("lark-cli profiles list the apps on this computer and switch by name", async (t) => {
  const x = await fixture(t);
  const listed = await x.store.larkProfiles();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.profiles.map((profile) => [profile.appId, profile.active]),
    [["cli_a1b2c3d4", true], ["cli_z9y8x7w6", false]]);
  const switched = await x.store.larkBindApp({ existing: "profile", profileName: "cli_z9y8x7w6" });
  assert.equal(switched.ok, true);
  await assert.rejects(() => x.store.larkBindApp({ existing: "profile", profileName: "../escape" }),
    { code: "LARK_PROFILE_INVALID" });
});

test("CLI JSON parsing finds the one object a command printed", () => {
  assert.deepEqual(parseCliJson('noise\n{"a":{"b":1}}\ntail'), { a: { b: 1 } });
  assert.deepEqual(parseCliJson('{"text":"}"}'), { text: "}" });
  assert.equal(parseCliJson("no json"), null);
});

test("account endpoints are loopback, web-client only and never echo a secret", async (t) => {
  const x = await fixture(t);
  const app = x.app({ dataDirectory: x.dataDirectory, codexHome: path.join(x.root, "codex"),
    codexExecutable: process.execPath, localAccountStore: x.store, larkCliPath: null });
  const address = await listenTaskboardOnFetchSafePort(app);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const route = "/api/local/settings/accounts";
  const web = { "x-taskboard-client": "web" };

  // Reads are open to the loopback UI, exactly like the AI provider list; writes need the web client.
  const listed = await send(baseUrl, "GET", route);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.feishu.saved, false);
  assert.equal(typeof listed.body.lark.loggedIn, "boolean");
  assert.equal(typeof listed.body.volc.available, "boolean");

  const feishu = { appId: "cli_abcdef123456", appSecret: "secret-value-123" };
  assert.equal((await send(baseUrl, "PUT", `${route}/feishu`, feishu)).status, 403);
  assert.equal((await send(baseUrl, "PUT", `${route}/feishu`, feishu, { ...web, host: "example.com" })).status, 403);
  assert.equal((await send(baseUrl, "PUT", `${route}/feishu`, { ...feishu, extra: 1 }, web)).status, 400);
  const saved = await send(baseUrl, "PUT", `${route}/feishu`, feishu, web);
  assert.equal(saved.status, 200);
  assert.ok(!saved.text.includes("secret-value-123"));
  assert.equal(saved.body.state.feishu.saved, true);
  const tested = await send(baseUrl, "POST", `${route}/feishu/test`, { appId: feishu.appId, appSecret: "" }, web);
  assert.deepEqual(tested.body, { ok: true });
  // A blank secret on test uses the saved one, so no secret has to be retyped.
  assert.equal((await send(baseUrl, "DELETE", `${route}/feishu`, {}, web)).body.feishu.saved, false);

  const login = await send(baseUrl, "POST", `${route}/lark/login`, {}, web);
  assert.equal(login.status, 200);
  assert.equal(login.body.ok, true);
  assert.equal((await send(baseUrl, "PUT", `${route}/lark/login`, { deviceCode: "short" }, web)).status, 400);
  assert.equal((await send(baseUrl, "GET", `${route}/lark/profiles`, undefined, web)).body.ok, true);
  assert.equal((await send(baseUrl, "POST", `${route}/lark/bind`, { existing: "bind" }, web)).status, 400);

  const volc = await send(baseUrl, "PUT", `${route}/volc`, { mode: "api_key", apiKey: "volc-api-key-1234" }, web);
  assert.equal(volc.status, 200, volc.text);
  assert.ok(!volc.text.includes("volc-api-key-1234"));
});

test("a saved app that lark-cli does not use is reported as a mismatch", async (t) => {
  const x = await fixture(t, { larkOptions: { loggedIn: true } });
  await x.store.saveFeishuApp({ appId: "cli_other00000000", appSecret: "secret-value-123" });
  const state = await x.store.list();
  assert.equal(state.feishu.matchesLark, false);
  assert.equal(state.lark.appId, "cli_a1b2c3d4");
});

test("the credentials file is not readable by another purpose label", async (t) => {
  const x = await fixture(t);
  await x.store.saveFeishuApp({ appId: "cli_abcdef123456", appSecret: "secret-value-123" });
  const otherPurpose = Object.freeze({ available: () => true,
    protect: fakeProtection.protect, unprotect: async () => Buffer.from("{}") });
  assert.equal(await readSavedFeishuCredentials({ dataDirectory: x.dataDirectory, protection: otherPurpose }), null);
  const info = await stat(path.join(x.dataDirectory, "local-credentials.bin"));
  assert.ok(info.isFile());
});
