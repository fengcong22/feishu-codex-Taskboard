import { spawn } from "node:child_process";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ApiError } from "./database.mjs";
import { createWindowsDpapi } from "../shared/dpapi.mjs";
import { applyVolcEnv, sharedVolcEnvPath } from "./volc-env.mjs";
import {
  LOCAL_CREDENTIALS_ENTROPY, LOCAL_CREDENTIALS_VERSION, localCredentialsPath, feishuFromPayload,
  readLocalCredentialsPayload, validFeishuAppId, validFeishuAppSecret,
} from "../shared/feishu-credentials.mjs";

/**
 * Accounts an operator binds from the "账号接入" settings page on this computer.
 *
 * - Feishu app: App ID / Secret are validated against Feishu's tenant token endpoint, then kept
 *   only as Windows DPAPI ciphertext in the Taskboard data directory. The Bridge reads that file
 *   at startup, so binding an app never writes a plaintext secret anywhere.
 * - lark-cli: the edit packages read and write Feishu through `lark-cli` with this computer's own
 *   login. Taskboard drives its device-code login and reports the bound app and user.
 * - Volcengine ASR ("豆包语音"): the Auto-Cut runtime reads a plain `.env` file under LOCALAPPDATA.
 *   Taskboard writes the VOLC_ASR_* keys it manages there, after backing the file up.
 */
const MAX_FILE_BYTES = 128 * 1024;
const LARK_TIMEOUT_MS = 20_000;
const LARK_LOGIN_TIMEOUT_MS = 30_000;
const FEISHU_TIMEOUT_MS = 15_000;
const VOLC_TIMEOUT_MS = 20_000;
const VOLC_SUBMIT_URL = "https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit";
// The recording standard model (2.0). Model 1.0 (volc.bigasr.auc) bills under a
// separate item, so defaulting to it spends account balance while a 2.0 package
// goes undeducted (2026-11-30).
const VOLC_DEFAULT_RESOURCE = "volc.seedasr.auc";
const VOLC_RESOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/u;
const VOLC_TOKEN = /^[\x21-\x7e]{8,4096}$/u;

function invalid(code, message) { return new ApiError(400, code, message); }

function child(executable, args, { timeout, env, input, maxBuffer = 256 * 1024 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    // Node refuses to spawn a .cmd/.bat itself, so a Windows npm shim goes through cmd.exe.
    const shim = process.platform === "win32" && /\.(cmd|bat)$/iu.test(executable);
    const command = shim ? "cmd.exe" : executable;
    const argv = shim ? ["/d", "/s", "/c", executable, ...args] : args;
    let spawned;
    try {
      spawned = spawn(command, argv, { windowsHide: true, env: env ?? process.env, windowsVerbatimArguments: shim,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    } catch (error) { finish({ ok: false, code: "SPAWN_FAILED", stdout: "", stderr: String(error?.code ?? "") }); return; }
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { try { spawned.kill(); } catch {} finish({ ok: false, code: "TIMEOUT", stdout, stderr }); }, timeout);
    spawned.stdout.setEncoding("utf8"); spawned.stderr.setEncoding("utf8");
    spawned.stdout.on("data", (chunk) => { if (stdout.length < maxBuffer) stdout += chunk; });
    spawned.stderr.on("data", (chunk) => { if (stderr.length < maxBuffer) stderr += chunk; });
    spawned.once("error", (error) => { clearTimeout(timer); finish({ ok: false, code: "SPAWN_FAILED", stdout, stderr: String(error?.code ?? "") }); });
    spawned.once("close", (code) => { clearTimeout(timer); finish({ ok: code === 0, code: code === 0 ? null : "EXIT", stdout, stderr }); });
    if (input !== undefined) { spawned.stdin.once("error", () => {}); spawned.stdin.end(input); }
  });
}

/** The first JSON object printed by a CLI, if any. */
export function parseCliJson(text) {
  if (typeof text !== "string") return null;
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0, inString = false, escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") inString = false;
      continue;
    }
    if (character === "\"") { inString = true; continue; }
    if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, index + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

/** Reads a small, plain (non-symlinked) file; returns null when absent. */
async function readSmallFile(file) {
  let info;
  try { info = await lstat(file); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) throw new ApiError(409,
    "ACCOUNT_FILE_INVALID", `${path.basename(file)} 不是可管理的普通文件`);
  return readFile(file, "utf8");
}

async function atomicWrite(file, data) {
  const temporary = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await writeFile(temporary, data, { mode: 0o600 });
  try { await rename(temporary, file); } catch (error) { await rm(temporary, { force: true }); throw error; }
}

/** Asks Feishu for a tenant token; this is the check a saved app must pass. */
export async function verifyFeishuApp({ appId, appSecret, fetchImpl = globalThis.fetch }) {
  let response;
  try {
    response = await fetchImpl("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST", headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      signal: AbortSignal.timeout(FEISHU_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return { ok: false, errorCode: timedOut ? "FEISHU_CREDENTIALS_TIMEOUT" : "FEISHU_CREDENTIALS_UNREACHABLE" };
  }
  let body = null;
  try { body = await response.json(); } catch {}
  if (!response.ok) return { ok: false, errorCode: "FEISHU_CREDENTIALS_UNREACHABLE", status: response.status };
  if (body?.code !== 0 || typeof body?.tenant_access_token !== "string" || !body.tenant_access_token) {
    // 99991663/10014/10003/10015: bad app id or secret, or an app that is not enabled.
    const code = Number(body?.code);
    return { ok: false, errorCode: "FEISHU_CREDENTIALS_REJECTED",
      ...(Number.isFinite(code) ? { status: code } : {}) };
  }
  return { ok: true };
}

/**
 * Sends one silent 1 kHz second of 16-bit PCM WAV to Volcengine's recording-ASR submit endpoint.
 * A rejected key or app is reported as such; an accepted submission proves the credentials.
 */
export async function verifyVolcAsr({ appId, accessToken, apiKey, resourceId, fetchImpl = globalThis.fetch }) {
  const payload = {
    user: { uid: "taskboard" },
    audio: { data: silentWavBase64(), format: "wav" },
    request: { model_name: "bigmodel", enable_itn: true, enable_punc: true, enable_ddc: true },
  };
  const headers = { "content-type": "application/json; charset=utf-8",
    "X-Api-Resource-Id": resourceId || VOLC_DEFAULT_RESOURCE, "X-Api-Request-Id": globalThis.crypto.randomUUID(),
    "X-Api-Sequence": "-1" };
  if (apiKey) headers["X-Api-Key"] = apiKey;
  else { headers["X-Api-App-Key"] = appId; headers["X-Api-Access-Key"] = accessToken; }
  let response;
  try {
    response = await fetchImpl(VOLC_SUBMIT_URL, { method: "POST", headers, body: JSON.stringify(payload),
      signal: AbortSignal.timeout(VOLC_TIMEOUT_MS) });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    return { ok: false, errorCode: timedOut ? "VOLC_ASR_TIMEOUT" : "VOLC_ASR_UNREACHABLE" };
  }
  const status = response.headers.get("x-api-status-code") ?? "";
  if (response.status === 401 || response.status === 403 || /^4[0-9]{7}$/u.test(status)) {
    return { ok: false, errorCode: "VOLC_ASR_REJECTED", status: Number(status) || response.status };
  }
  if (!response.ok) return { ok: false, errorCode: "VOLC_ASR_REJECTED", status: response.status };
  // 20000000 done, 20000001/2 running, or any accepted submission: the credentials were accepted.
  return { ok: true };
}

/** One second of silence as a mono 16 kHz 16-bit WAV, base64. */
export function silentWavBase64() {
  const samples = 16_000;
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0, "ascii"); buffer.writeUInt32LE(36 + samples * 2, 4); buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii"); buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22); buffer.writeUInt32LE(16_000, 24); buffer.writeUInt32LE(32_000, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii"); buffer.writeUInt32LE(samples * 2, 40);
  return buffer.toString("base64");
}

export function createLocalAccountStore({ dataDirectory, environment = process.env,
  protection = createWindowsDpapi(LOCAL_CREDENTIALS_ENTROPY), fetchImpl = globalThis.fetch,
  larkCliPath = null, runCli = child, now = () => new Date() } = {}) {
  const credentialsFile = localCredentialsPath(dataDirectory);
  // Same resolution as the VM/PMO runner, so the settings page writes the file the package reads.
  const volcEnvFile = sharedVolcEnvPath(environment) ?? "";
  const volcEnvAvailable = Boolean(volcEnvFile);
  const larkExecutable = typeof larkCliPath === "string" && path.isAbsolute(larkCliPath)
    ? larkCliPath
    : (process.platform === "win32" ? "lark-cli.cmd" : "lark-cli");
  let queue = Promise.resolve();
  const serial = (work) => { const next = queue.then(work, work); queue = next.catch(() => {}); return next; };

  function assertFeishuAvailable() {
    if (!protection.available() || !credentialsFile) throw new ApiError(503, "FEISHU_CREDENTIALS_STORE_UNAVAILABLE",
      "此平台无法加密保存飞书凭据");
  }
  async function saveFeishu({ appId, appSecret }) {
    const payload = await readLocalCredentialsPayload({ dataDirectory, protection });
    const feishu = { appId, appSecret, updatedAt: now().toISOString() };
    const next = { version: LOCAL_CREDENTIALS_VERSION, ...(payload ?? {}), feishu };
    await atomicWrite(credentialsFile, `${JSON.stringify({ version: LOCAL_CREDENTIALS_VERSION,
      ciphertext: (await protection.protect(Buffer.from(JSON.stringify(next), "utf8"))).toString("base64") })}\n`);
    return feishu;
  }
  async function clearFeishu() {
    const payload = await readLocalCredentialsPayload({ dataDirectory, protection });
    if (!payload?.feishu) return;
    const { feishu: _removed, ...rest } = payload;
    await atomicWrite(credentialsFile, `${JSON.stringify({ version: LOCAL_CREDENTIALS_VERSION,
      ciphertext: (await protection.protect(Buffer.from(JSON.stringify(rest), "utf8"))).toString("base64") })}\n`);
  }

  async function larkCli(args, options = {}) {
    return runCli(larkExecutable, args, { timeout: options.timeout ?? LARK_TIMEOUT_MS,
      env: { ...environment, ...(options.env ?? {}) } });
  }

  /** App and user lark-cli is logged in as on this computer, from its own status output. */
  async function larkStatus() {
    const result = await larkCli(["whoami", "--json"]);
    if (!result.ok) {
      const notFound = result.code === "SPAWN_FAILED" || /ENOENT/u.test(result.stderr);
      return { available: !notFound, loggedIn: false,
        ...(notFound ? { errorCode: "LARK_CLI_UNAVAILABLE" }
          : { errorCode: "LARK_CLI_NOT_LOGGED_IN" }) };
    }
    const info = parseCliJson(result.stdout);
    if (!info || info.available !== true) return { available: true, loggedIn: false, errorCode: "LARK_CLI_NOT_LOGGED_IN" };
    return { available: true, loggedIn: true, appId: typeof info.appId === "string" ? info.appId : null,
      brand: typeof info.brand === "string" ? info.brand : null,
      identity: typeof info.identity === "string" ? info.identity : null,
      userName: typeof info.onBehalfOf?.userName === "string" ? info.onBehalfOf.userName : null,
      openId: typeof info.onBehalfOf?.openId === "string" ? info.onBehalfOf.openId : null };
  }

  /** The app profiles lark-cli already has on this computer, and which one is active. */
  async function larkProfiles() {
    const result = await larkCli(["profile", "list"]);
    if (!result.ok) return { ok: false, errorCode: "LARK_PROFILES_UNAVAILABLE" };
    let parsed;
    try { parsed = JSON.parse(result.stdout); } catch { return { ok: false, errorCode: "LARK_PROFILES_UNAVAILABLE" }; }
    if (!Array.isArray(parsed)) return { ok: false, errorCode: "LARK_PROFILES_UNAVAILABLE" };
    const profiles = parsed.filter((entry) => entry && typeof entry.name === "string" && typeof entry.appId === "string")
      .map((entry) => ({ name: entry.name.slice(0, 128), appId: entry.appId.slice(0, 64),
        brand: typeof entry.brand === "string" ? entry.brand.slice(0, 16) : null,
        active: entry.active === true, userName: typeof entry.user === "string" ? entry.user.slice(0, 128) : null }));
    return { ok: true, profiles, active: profiles.find((profile) => profile.active)?.name ?? null };
  }

  /**
   * Points lark-cli at an app. `profile` switches to a profile it already has; anything else adds
   * the app as a profile and makes it active, so several apps can coexist instead of one being
   * overwritten. `config bind` is deliberately not used: it binds an AI Agent workspace and locks
   * an identity policy, which is not what picking an app for this computer means.
   */
  async function larkBindApp(input) {
    if (input.existing === "profile") {
      const name = typeof input.profileName === "string" ? input.profileName.trim() : "";
      if (!name || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(name)) {
        throw invalid("LARK_PROFILE_INVALID", "请选择一个 lark-cli 配置");
      }
      const result = await larkCli(["profile", "use", name]);
      if (!result.ok) return { ok: false, errorCode: "LARK_PROFILE_SWITCH_FAILED" };
      return { ok: true, status: await larkStatus() };
    }
    if (input.existing === "saved") {
      // The app already bound for the Bridge: reuse that secret instead of making the operator
      // type it twice, so both halves use one app.
      const saved = await readLocalCredentialsPayload({ dataDirectory, protection });
      const app = feishuFromPayload(saved);
      if (!app) return { ok: false, errorCode: "LARK_SAVED_APP_MISSING" };
      const result = await runCli(larkExecutable, ["profile", "add", "--name", app.appId,
        "--app-id", app.appId, "--brand", "feishu", "--app-secret-stdin", "--use"],
      { timeout: LARK_LOGIN_TIMEOUT_MS, env: environment, input: app.appSecret });
      if (!result.ok) return { ok: false, errorCode: "LARK_APP_BIND_FAILED" };
      return { ok: true, status: await larkStatus() };
    }
    if (!validFeishuAppId(input.appId) || !validFeishuAppSecret(input.appSecret)) {
      throw invalid("LARK_APP_INVALID", "App ID 应以 cli_ 开头，App Secret 不能为空");
    }
    const result = await runCli(larkExecutable, ["profile", "add", "--name", input.appId,
      "--app-id", input.appId, "--brand", input.brand === "lark" ? "lark" : "feishu", "--app-secret-stdin", "--use"],
    { timeout: LARK_LOGIN_TIMEOUT_MS, env: environment, input: input.appSecret });
    if (!result.ok) return { ok: false, errorCode: "LARK_APP_BIND_FAILED" };
    return { ok: true, status: await larkStatus() };
  }

  /** Starts a device-code login: the operator authorizes in the browser, then `finish` redeems it. */
  async function larkLoginStart({ domain = "all" } = {}) {
    const args = ["auth", "login", "--no-wait", "--json"];
    if (domain && domain !== "all") args.push("--domain", String(domain).slice(0, 64));
    const result = await larkCli(args);
    if (!result.ok) return { ok: false, errorCode: "LARK_LOGIN_UNAVAILABLE" };
    const info = parseCliJson(result.stdout);
    if (!info?.device_code || !info?.verification_url) return { ok: false, errorCode: "LARK_LOGIN_UNAVAILABLE" };
    return { ok: true, deviceCode: info.device_code, verificationUrl: info.verification_url,
      expiresInSeconds: Number.isSafeInteger(info.expires_in) ? info.expires_in : 600 };
  }
  async function larkLoginFinish({ deviceCode }) {
    if (typeof deviceCode !== "string" || !/^[A-Za-z0-9._~-]{8,2048}$/u.test(deviceCode)) {
      throw invalid("LARK_DEVICE_CODE_INVALID", "设备码格式不正确");
    }
    const result = await larkCli(["auth", "login", "--device-code", deviceCode], { timeout: LARK_LOGIN_TIMEOUT_MS });
    const status = await larkStatus();
    if (!result.ok) return { ok: false, errorCode: "LARK_LOGIN_PENDING", status };
    return { ok: true, status };
  }
  async function larkLogout() {
    await larkCli(["auth", "logout"]);
    return { ok: true, status: await larkStatus() };
  }
  async function larkQrCode({ verificationUrl }) {
    if (typeof verificationUrl !== "string" || !verificationUrl.startsWith("https://")) {
      throw invalid("LARK_LOGIN_URL_INVALID", "授权链接无效");
    }
    const result = await larkCli(["auth", "qrcode", "--ascii", verificationUrl]);
    if (!result.ok || !result.stdout.trim()) return { ok: false, errorCode: "LARK_QR_UNAVAILABLE" };
    return { ok: true, ascii: result.stdout.slice(0, 8192) };
  }

  /** Volcengine ASR config the edit packages read: what is saved, and whether a test passed. */
  async function volcState() {
    if (!volcEnvAvailable) return { available: false, configured: false };
    let source = "";
    try { source = (await readSmallFile(volcEnvFile)) ?? ""; } catch { return { available: false, configured: false }; }
    const values = Object.fromEntries(source.replace(/\r\n/gu, "\n").split("\n")
      .map((line) => /^\s*([A-Z0-9_]+)\s*=(.*)$/u.exec(line)).filter(Boolean)
      .map((match) => [match[1], match[2].trim().replace(/^["']|["']$/gu, "")]));
    const appId = values.VOLC_ASR_APP_ID ?? "";
    const accessToken = values.VOLC_ASR_ACCESS_TOKEN ?? "";
    const apiKey = values.VOLC_ASR_API_KEY ?? "";
    return { available: true, configured: Boolean((apiKey && apiKey.length >= 8) || (appId && accessToken)),
      appId: appId || null, resourceId: values.VOLC_ASR_RESOURCE_ID ?? null,
      mode: apiKey ? "api_key" : (appId && accessToken ? "app_id_token" : null),
      accessTokenHint: accessToken ? `…${accessToken.slice(-4)}` : null,
      apiKeyHint: apiKey ? `…${apiKey.slice(-4)}` : null,
      path: volcEnvFile };
  }
  /** Saves one authentication mode into the runtime `.env`; the other mode's keys are removed. */
  async function saveVolc(input) {
    if (!volcEnvAvailable) throw new ApiError(503, "VOLC_ASR_STORE_UNAVAILABLE", "本机没有 Auto-Cut 运行时配置目录");
    const mode = input.mode === "api_key" ? "api_key" : "app_id_token";
    const resourceId = typeof input.resourceId === "string" && input.resourceId.trim() ? input.resourceId.trim()
      : VOLC_DEFAULT_RESOURCE;
    if (!VOLC_RESOURCE.test(resourceId)) throw invalid("VOLC_ASR_INVALID", "Resource ID 不是有效值");
    let appId = "", accessToken = "", apiKey = "";
    if (mode === "api_key") {
      apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
      if (!VOLC_TOKEN.test(apiKey)) throw invalid("VOLC_ASR_INVALID", "API Key 应为 8 位以上、不含空格的字符");
    } else {
      appId = typeof input.appId === "string" ? input.appId.trim() : "";
      accessToken = typeof input.accessToken === "string" ? input.accessToken.trim() : "";
      if (!/^[A-Za-z0-9-]{4,64}$/u.test(appId)) throw invalid("VOLC_ASR_INVALID", "App ID 不是有效值");
      if (!VOLC_TOKEN.test(accessToken)) throw invalid("VOLC_ASR_INVALID", "Access Token 应为 8 位以上、不含空格的字符");
    }
    const check = await verifyVolcAsr({ appId, accessToken, apiKey, resourceId, fetchImpl });
    if (!check.ok) return check;
    let source = "";
    try { source = (await readSmallFile(volcEnvFile)) ?? ""; } catch (error) {
      throw new ApiError(409, "VOLC_ASR_ENV_INVALID", "本机 Auto-Cut 配置不是可管理的普通文件");
    }
    if (source) await atomicWrite(`${volcEnvFile}.taskboard-backup`, source);
    await atomicWrite(volcEnvFile, applyVolcEnv(source, {
      VOLC_ASR_APP_ID: mode === "app_id_token" ? appId : "",
      VOLC_ASR_ACCESS_TOKEN: mode === "app_id_token" ? accessToken : "",
      VOLC_ASR_API_KEY: mode === "api_key" ? apiKey : "",
      VOLC_ASR_RESOURCE_ID: resourceId,
    }));
    return { ok: true, state: await volcState() };
  }
  async function testVolc(input) {
    const resourceId = typeof input.resourceId === "string" && input.resourceId.trim() ? input.resourceId.trim() : VOLC_DEFAULT_RESOURCE;
    if (!VOLC_RESOURCE.test(resourceId)) throw invalid("VOLC_ASR_INVALID", "Resource ID 不是有效值");
    const mode = input.mode === "api_key" ? "api_key" : "app_id_token";
    const appId = typeof input.appId === "string" ? input.appId.trim() : "";
    const accessToken = typeof input.accessToken === "string" ? input.accessToken.trim() : "";
    const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    if (mode === "api_key" ? !VOLC_TOKEN.test(apiKey) : !(appId && VOLC_TOKEN.test(accessToken))) {
      throw invalid("VOLC_ASR_INVALID", "请先填写完整的凭据");
    }
    return verifyVolcAsr({ appId, accessToken, apiKey, resourceId, fetchImpl });
  }

  async function list() {
    const saved = await readLocalCredentialsPayload({ dataDirectory, protection }).catch(() => null);
    const feishu = feishuFromPayload(saved);
    const [lark, volc] = await Promise.all([larkStatus().catch(() => ({ available: false, loggedIn: false,
      errorCode: "LARK_CLI_UNAVAILABLE" })), volcState().catch(() => ({ available: false, configured: false }))]);
    return { feishu: { available: protection.available() && Boolean(credentialsFile),
      saved: Boolean(feishu), appId: feishu?.appId ?? null, updatedAt: feishu?.updatedAt ?? null,
      // An app saved here that lark-cli does not use yet is a real, reportable mismatch.
      matchesLark: Boolean(feishu && lark.appId && feishu.appId === lark.appId) },
    lark, volc };
  }

  const saveFeishuApp = (input) => serial(async () => {
    assertFeishuAvailable();
    const appId = typeof input.appId === "string" ? input.appId.trim() : "";
    const appSecret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
    if (!validFeishuAppId(appId)) throw invalid("FEISHU_APP_ID_INVALID", "App ID 应以 cli_ 开头");
    if (!validFeishuAppSecret(appSecret)) throw invalid("FEISHU_APP_SECRET_INVALID", "App Secret 应为 8 位以上、不含空格的字符");
    const check = await verifyFeishuApp({ appId, appSecret, fetchImpl });
    if (!check.ok) return { ok: false, ...check };
    const saved = await saveFeishu({ appId, appSecret });
    return { ok: true, state: await list(), savedAt: saved.updatedAt };
  });
  const removeFeishuApp = () => serial(async () => { assertFeishuAvailable(); await clearFeishu(); return list(); });
  const testFeishuApp = async (input) => {
    const appId = typeof input.appId === "string" ? input.appId.trim() : "";
    let appSecret = typeof input.appSecret === "string" ? input.appSecret.trim() : "";
    if (!appSecret) {
      const saved = feishuFromPayload(await readLocalCredentialsPayload({ dataDirectory, protection }));
      if (saved && saved.appId === appId) appSecret = saved.appSecret;
    }
    if (!validFeishuAppId(appId) || !validFeishuAppSecret(appSecret)) throw invalid("FEISHU_APP_ID_INVALID", "请先填写 App ID 和 App Secret");
    return verifyFeishuApp({ appId, appSecret, fetchImpl });
  };

  return Object.freeze({ list, saveFeishuApp, removeFeishuApp, testFeishuApp, larkStatus, larkProfiles, larkBindApp,
    larkLoginStart, larkLoginFinish, larkLogout, larkQrCode, saveVolc, testVolc, volcState,
    credentialsFile, volcEnvFile });
}
