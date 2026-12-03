import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { absoluteSourcePath } from "../shared/feishu-package-options.mjs";

/**
 * Screen + camera lessons keep their recordings on the NAS: each subject types in one or more
 * source roots, and a record's folder-name field names the lesson's folder somewhere below one of
 * them (`<root>\高中化学\侯氏制碱法`). The folder is looked up by name, level by level, at most
 * MAX_DEPTH levels down; exactly one match is required.
 */
export const MAX_DEPTH = 3;
// A guard for a root typed at a disk's top: the lookup stops rather than walking a whole NAS.
export const MAX_FOLDERS_PER_ROOT = 20_000;
const SKIPPED = new Set(["$recycle.bin", "system volume information", "#recycle", "@eadir", ".snapshot"]);
const NAME_FORBIDDEN = /[\\/:*?"<>|\u0000-\u001f]/u;

function fail(code, message, details) {
  const error = new Error(message);
  error.code = code;
  error.status = 409;
  if (details) error.details = details;
  return error;
}

const sameName = process.platform === "win32"
  ? (a, b) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase()
  : (a, b) => a.normalize("NFC") === b.normalize("NFC");

/** The folder name a record gives: trimmed, unquoted; never a path. */
export function lessonFolderName(raw) {
  const value = typeof raw === "string" ? raw.trim().replace(/^"(.*)"$/u, "$1").trim() : "";
  if (!value) return "";
  if (NAME_FORBIDDEN.test(value) || value === "." || value === ".." || value.length > 255) {
    throw fail("source_folder_name_invalid",
      `素材文件夹命名“${value.slice(0, 80)}”不是一个文件夹名（不能带路径分隔符或 \\ / : * ? " < > |）`);
  }
  return value;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== "" && !path.isAbsolute(relative) && relative.split(/[\\/]/u)[0] !== "..";
}

/** Can this computer open the folder? `{ ok, code?, message, realPath?, entries? }`, never throws. */
export async function checkSourceRoot(rootPath) {
  const value = typeof rootPath === "string" ? rootPath.trim() : "";
  if (!absoluteSourcePath(value)) {
    return { ok: false, code: "source_root_not_absolute", message: "请填写完整路径，例如 Z:\\学科实录素材的传输" };
  }
  let real;
  try {
    real = await realpath(value);
  } catch (error) {
    const code = error?.code === "EACCES" || error?.code === "EPERM" ? "source_root_denied" : "source_root_missing";
    return { ok: false, code, message: code === "source_root_denied"
      ? "这台电脑没有读取这个目录的权限" : "这台电脑访问不到这个目录（盘符没映射、网络不通或路径写错）" };
  }
  try {
    if (!(await stat(real)).isDirectory()) return { ok: false, code: "source_root_not_folder", message: "这个路径不是文件夹" };
    const entries = await readdir(real, { withFileTypes: true });
    return { ok: true, message: "可以访问", realPath: real, entries: entries.filter((e) => e.isDirectory()).length };
  } catch (error) {
    const denied = error?.code === "EACCES" || error?.code === "EPERM";
    return { ok: false, code: denied ? "source_root_denied" : "source_root_unreadable",
      message: denied ? "这台电脑没有读取这个目录的权限" : "目录能找到，但读取不了里面的内容" };
  }
}

async function findInRoot(rootReal, name) {
  const found = [];
  let level = [rootReal];
  let visited = 0;
  for (let depth = 1; depth <= MAX_DEPTH && level.length; depth += 1) {
    const next = [];
    for (const dir of level) {
      let entries;
      try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory() || SKIPPED.has(entry.name.toLowerCase()) || entry.name.startsWith(".")) continue;
        visited += 1;
        if (visited > MAX_FOLDERS_PER_ROOT) {
          throw fail("source_folder_search_too_large",
            `素材根目录 ${rootReal} 下的文件夹太多，查找停止；请把根目录填到学科一级`);
        }
        const child = path.join(dir, entry.name);
        if (sameName(entry.name, name)) found.push(child);
        else next.push(child);
      }
    }
    if (found.length) break;            // the shallowest matches win: a deeper one with the same name is not looked for
    level = next;
  }
  return found;
}

/**
 * The lesson's folder: `{ root, resolvedPath }`. Codes: `source_folder_not_configured`,
 * `source_folder_name_missing`, `source_folder_name_invalid`, `source_folder_missing`,
 * `source_folder_ambiguous`, `source_folder_outside_root`.
 */
export async function findLessonFolder({ roots, rawName }) {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw fail("source_folder_not_configured", "录屏 + 实拍模式还没有填素材路径，请在学科配置里填写");
  }
  const name = lessonFolderName(rawName);
  if (!name) throw fail("source_folder_name_missing", "这条记录的素材文件夹命名是空的");
  const matches = [];
  const unreachable = [];
  for (const root of roots) {
    let rootReal;
    try {
      rootReal = await realpath(root.path);
    } catch {
      unreachable.push(root.path);
      continue;
    }
    for (const candidate of await findInRoot(rootReal, name)) {
      let real;
      try { real = await realpath(candidate); } catch { continue; }
      // a junction inside the root may point anywhere: only a folder really inside the root counts
      if (!inside(rootReal, real)) continue;
      if (!matches.some((m) => m.resolvedPath === real)) matches.push({ root, resolvedPath: real });
    }
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw fail("source_folder_ambiguous",
      `素材路径下找到 ${matches.length} 个叫“${name}”的文件夹，请改名或在记录里写得更具体：`
      + matches.slice(0, 5).map((m) => m.resolvedPath).join("；"),
      { matches: matches.map((m) => m.resolvedPath) });
  }
  const tail = unreachable.length ? `（其中访问不到：${unreachable.join("；")}）` : "";
  throw fail("source_folder_missing",
    `在素材路径下 ${MAX_DEPTH} 层以内没有找到叫“${name}”的文件夹${tail}`);
}
