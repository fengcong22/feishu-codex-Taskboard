import { pathToFileURL } from "node:url";

import { createTaskboardServer, resolveHost, resolvePort, resolveServerOptions } from "./app.mjs";
import { createWindowsDpapi } from "../shared/dpapi.mjs";
import { LOCAL_CREDENTIALS_ENTROPY, readSavedFeishuCredentials } from "../shared/feishu-credentials.mjs";

export {
  createTaskboardServer,
  assertLoopbackListenAddress,
  resolveAutomaticExecution,
  resolveHost,
  resolvePort,
  resolveServerOptions,
} from "./app.mjs";

async function main() {
  // An app bound from 本机设置 → 账号接入 replaces .env.local for every Feishu caller in this
  // process, including VM downloads and writebacks. Child processes never inherit it
  // (withoutTaskboardLauncherEnvironment strips both names), and nothing logs it.
  const savedFeishuApp = await readSavedFeishuCredentials({
    dataDirectory: resolveServerOptions().dataDirectory,
    protection: createWindowsDpapi(LOCAL_CREDENTIALS_ENTROPY),
  });
  if (savedFeishuApp) {
    process.env.FEISHU_APP_ID = savedFeishuApp.appId;
    process.env.FEISHU_APP_SECRET = savedFeishuApp.appSecret;
  }
  // The real process is the only place that samples the Bridge: tests must
  // never reach a live or fake Bridge from a background probe.
  const app = createTaskboardServer({ sampleLinkHealth: true });
  const host = resolveHost();
  const listenFd = process.env.CODEX_TASKBOARD_LISTEN_FD === undefined
    ? null
    : Number(process.env.CODEX_TASKBOARD_LISTEN_FD);
  const address = await app.listen({ host, port: resolvePort(), fd: listenFd });
  console.log(`Codex Taskboard listening on http://127.0.0.1:${address.port}`);

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await app.close();
  };
  process.once("SIGINT", () => close().then(() => process.exit(0)));
  process.once("SIGTERM", () => close().then(() => process.exit(0)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
