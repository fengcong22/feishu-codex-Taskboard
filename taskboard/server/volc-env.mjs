/** The runtime `.env` keys this settings page manages; everything else in the file is kept. */
export const VOLC_KEYS = new Set(["VOLC_ASR_APP_ID", "VOLC_ASR_ACCESS_TOKEN", "VOLC_ASR_API_KEY",
  "VOLC_ASR_RESOURCE_ID"]);

/**
 * Applies the VOLC_ASR_* keys this store manages to an existing runtime `.env`, leaving every
 * other line untouched. A value of "" removes that key.
 */
export function applyVolcEnv(source, values) {
  const wanted = new Map(Object.entries(values).filter(([key]) => VOLC_KEYS.has(key)));
  const written = new Set();
  const output = [];
  for (const line of String(source ?? "").replaceAll("\r\n", "\n").split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=/u.exec(line);
    if (!match || !wanted.has(match[1])) { output.push(line); continue; }
    const key = match[1];
    // A repeated managed key in the source collapses into the one line written here.
    if (written.has(key)) continue;
    written.add(key);
    const value = wanted.get(key);
    if (value !== "") output.push(`${key}=${value}`);
  }
  while (output.length && output.at(-1).trim() === "") output.pop();
  for (const [key, value] of wanted) if (!written.has(key) && value !== "") output.push(`${key}=${value}`);
  return output.length ? `${output.join("\n")}\n` : "";
}
