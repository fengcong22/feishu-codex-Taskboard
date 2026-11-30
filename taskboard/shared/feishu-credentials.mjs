import { lstat, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Feishu app credentials an operator saved from Taskboard's local settings.
 *
 * The file holds Windows DPAPI ciphertext (current Windows user) and is written only by
 * Taskboard. The Bridge reads it at startup so a saved app replaces `.env.local` without
 * ever spelling the secret out on disk, in logs or in the Bridge's own config file.
 *
 * Node built-ins only: the Bridge and Taskboard both import this module.
 */
export const LOCAL_CREDENTIALS_FILE = "local-credentials.bin";
export const LOCAL_CREDENTIALS_ENTROPY = "codex-taskboard:local-credentials:v1";
export const LOCAL_CREDENTIALS_VERSION = 1;
const MAX_FILE_BYTES = 64 * 1024;
const APP_ID = /^cli_[A-Za-z0-9]{6,64}$/u;

export function localCredentialsPath(dataDirectory) {
  if (typeof dataDirectory !== "string" || !path.isAbsolute(dataDirectory)) return null;
  return path.join(dataDirectory, LOCAL_CREDENTIALS_FILE);
}

export function validFeishuAppId(value) {
  return typeof value === "string" && APP_ID.test(value);
}

export function validFeishuAppSecret(value) {
  return typeof value === "string" && value.length >= 8 && value.length <= 512 && /^[\x21-\x7e]+$/u.test(value);
}

/** The Feishu app a stored payload holds, or null when it holds none. */
export function feishuFromPayload(payload) {
  const feishu = payload?.feishu;
  if (!feishu || typeof feishu !== "object" || Array.isArray(feishu)) return null;
  if (!validFeishuAppId(feishu.appId) || !validFeishuAppSecret(feishu.appSecret)) return null;
  return { appId: feishu.appId, appSecret: feishu.appSecret,
    updatedAt: typeof feishu.updatedAt === "string" ? feishu.updatedAt : null };
}

/** Reads and checks the stored envelope; returns the payload, or null when there is none usable. */
async function readPayload({ dataDirectory, protection } = {}) {
  const file = localCredentialsPath(dataDirectory);
  if (!file || !protection || typeof protection.unprotect !== "function" || !protection.available()) return null;
  let info;
  try { info = await lstat(file); } catch { return null; }
  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_FILE_BYTES) return null;
  let stored;
  try { stored = JSON.parse(await readFile(file, "utf8")); } catch { return null; }
  if (stored?.version !== LOCAL_CREDENTIALS_VERSION || typeof stored.ciphertext !== "string") return null;
  let payload;
  try {
    payload = JSON.parse((await protection.unprotect(Buffer.from(stored.ciphertext, "base64"))).toString("utf8"));
  } catch { return null; }
  return payload?.version === LOCAL_CREDENTIALS_VERSION ? payload : null;
}

/**
 * The saved Feishu app, or null when nothing was saved, the file is unreadable, or this
 * Windows user cannot decrypt it. Callers then fall back to their own configuration.
 */
export async function readSavedFeishuCredentials({ dataDirectory, protection } = {}) {
  return feishuFromPayload(await readPayload({ dataDirectory, protection }));
}

export { readPayload as readLocalCredentialsPayload };
