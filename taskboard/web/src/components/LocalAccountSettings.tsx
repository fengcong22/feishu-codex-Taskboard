import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  ApiError, bindLarkApp, finishLarkLogin, getLarkProfiles, getLarkQrCode, getLocalAccounts, logoutLark,
  removeFeishuAccount, saveFeishuAccount, saveVolcAccount, startLarkLogin, testFeishuAccount, testVolcAccount,
} from "../api";
import { useTaskboardI18n } from "../i18n";
import type {
  LocalAccountCheck, LocalAccountLarkLogin, LocalAccountLarkProfile, LocalAccountsState, LocalAccountVolcInput,
} from "../types";

function failureMessage(failure: unknown) {
  if (failure instanceof ApiError) return failure.message || failure.code;
  return failure instanceof Error ? failure.message : String(failure);
}

interface SectionProps {
  state: LocalAccountsState;
  busy: string | null;
  /** Runs one action; the action reports its own result and reloads through `load`. */
  run: (key: string, work: () => Promise<void>) => Promise<void>;
  load: () => Promise<void>;
  setNotice: (value: string | null) => void;
  idPrefix: string;
}

type CheckMessage = (result: LocalAccountCheck, label: string) => string;

export function LocalAccountSettings() {
  const { text } = useTaskboardI18n();
  const baseId = useId();
  const [state, setState] = useState<LocalAccountsState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => () => { mountedRef.current = false; }, []);

  const load = useCallback(async () => {
    try {
      const next = await getLocalAccounts();
      if (mountedRef.current) { setState(next); setError(null); }
    } catch (failure) {
      if (mountedRef.current) {
        setError(`${text("无法读取账号接入状态。", "Could not read the bound accounts.")} ${failureMessage(failure)}`);
      }
    }
  }, [text]);

  useEffect(() => { void load(); }, [load]);

  async function run(key: string, work: () => Promise<void>) {
    if (busy) return;
    setBusy(key); setError(null); setNotice(null);
    try { await work(); }
    catch (failure) { if (mountedRef.current) setError(failureMessage(failure)); }
    finally { if (mountedRef.current) setBusy(null); }
  }

  const checkMessage: CheckMessage = (result, label) => {
    if (result.ok) return text("连接成功，凭据有效。", "Connected; the credential works.");
    const reason: Record<string, string> = {
      FEISHU_CREDENTIALS_REJECTED: text("飞书拒绝了这个应用：App ID 或 Secret 不对，或应用未启用。",
        "Feishu rejected the app: the ID or secret is wrong, or the app is not enabled."),
      FEISHU_CREDENTIALS_UNREACHABLE: text("连不上飞书开放平台，请检查网络。", "Feishu's open platform could not be reached."),
      FEISHU_CREDENTIALS_TIMEOUT: text("连接飞书超时。", "Connecting to Feishu timed out."),
      VOLC_ASR_REJECTED: text("火山引擎拒绝了这个凭据，请核对 App ID、Token 和 Resource ID。",
        "Volcengine rejected the credential; check the App ID, token and Resource ID."),
      VOLC_ASR_UNREACHABLE: text("连不上火山引擎语音接口。", "The Volcengine speech endpoint could not be reached."),
      VOLC_ASR_TIMEOUT: text("连接火山引擎超时。", "Connecting to Volcengine timed out."),
    };
    return `${label}${reason[result.errorCode ?? ""] ?? result.errorCode ?? ""}`;
  };
  const props = { busy, run, load, setNotice, idPrefix: baseId };

  return (
    <section className="local-account-settings" aria-labelledby={`${baseId}-title`}>
      <h3 id={`${baseId}-title`}>{text("账号接入", "Accounts")}</h3>
      <p className="local-account-intro">
        {text("在这台电脑上绑定账号后，飞书任务、剪辑包读写飞书和语音识别都用这里保存的账号。凭据只保存在本机。",
          "Once an account is bound on this computer, Feishu tasks, the edit packages' Feishu access and speech recognition all use it. Credentials stay on this computer.")}
      </p>
      {state && <FeishuAccountSection state={state} {...props} checkMessage={checkMessage} />}
      {state && <LarkAccountSection state={state} {...props} />}
      {state && <VolcAccountSection state={state} {...props} checkMessage={checkMessage} />}
      {notice && <p role="status" className="local-settings-status">{notice}</p>}
      {error && <p role="alert" className="project-dialog-error">{error}</p>}
    </section>
  );
}

function FeishuAccountSection({ state, busy, run, load, setNotice, checkMessage, idPrefix }: SectionProps & {
  checkMessage: CheckMessage;
}) {
  const { text } = useTaskboardI18n();
  const [appId, setAppId] = useState(state.feishu.appId ?? "");
  const [appSecret, setAppSecret] = useState("");
  const [check, setCheck] = useState<LocalAccountCheck | null>(null);
  const feishu = state.feishu;
  // Chrome fills a password field in a dialog even with autocomplete off, and the filled dots look
  // exactly like a saved secret — saving then overwrites the app with whatever the browser chose.
  // Clear a value that appeared without the operator touching the field; a real paste focuses it.
  const secretRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = secretRef.current;
    if (!input) return;
    const clearFilled = () => {
      if (input.value && document.activeElement !== input) {
        input.value = "";
        setAppSecret("");
      }
    };
    const timer = setTimeout(clearFilled, 300);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className="local-account-block">
      <div className="local-account-heading">
        <strong>{text("飞书应用（Bridge）", "Feishu app (Bridge)")}</strong>
        <span className={feishu.saved ? "local-account-ok" : "local-account-muted"}>
          {feishu.saved
            ? text(`已绑定 ${feishu.appId ?? ""}`, `Bound ${feishu.appId ?? ""}`)
            : text("未绑定", "Not bound")}
        </span>
      </div>
      {!feishu.available && <p className="local-account-muted">
        {text("此平台无法加密保存飞书凭据，Bridge 仍读取 .env.local。",
          "This platform cannot encrypt Feishu credentials, so the Bridge keeps reading .env.local.")}
      </p>}
      {feishu.available && <>
        <p className="local-account-hint">
          {text("保存后重启 Bridge 生效。凭据用 Windows DPAPI 加密，只保存在本机数据目录，不写入 .env.local。",
            "Restart the Bridge after saving. The credential is DPAPI-encrypted in the local data directory, never written to .env.local.")}
        </p>
        <label className="local-account-field" htmlFor={`${idPrefix}-feishu-id`}>{text("App ID", "App ID")}
          <input id={`${idPrefix}-feishu-id`} value={appId} maxLength={80} placeholder="cli_…" disabled={busy !== null}
            onChange={(event) => { setAppId(event.target.value); setCheck(null); }} />
        </label>
        <label className="local-account-field" htmlFor={`${idPrefix}-feishu-secret`}>{text("App Secret", "App Secret")}
          <input id={`${idPrefix}-feishu-secret`} ref={secretRef} type="password" autoComplete="new-password"
            data-lpignore="true" value={appSecret} maxLength={512}
            placeholder={feishu.saved ? text("留空表示不修改", "Leave blank to keep the saved secret") : ""}
            disabled={busy !== null}
            onChange={(event) => { setAppSecret(event.target.value); setCheck(null); }} />
        </label>
        <div className="local-account-actions">
          <button type="button" className="button secondary" disabled={busy !== null || !appId.trim()}
            onClick={() => void run("feishu-test", async () => {
              setCheck(await testFeishuAccount({ appId, appSecret }));
            })}>{text("测试连接", "Test")}</button>
          <button type="button" className="button"
            disabled={busy !== null || !appId.trim() || (!appSecret.trim() && !feishu.saved)}
            onClick={() => void run("feishu-save", async () => {
              const result = await saveFeishuAccount({ appId, appSecret });
              setCheck(result);
              if (!result.ok) return;
              setAppSecret("");
              await load();
              setNotice(text("飞书应用已保存，重启 Bridge 后生效。", "Feishu app saved; restart the Bridge to use it."));
            })}>
            {busy === "feishu-save" ? text("正在验证…", "Checking…") : text("验证并保存", "Verify and save")}
          </button>
          {feishu.saved && <button type="button" className="button secondary" disabled={busy !== null}
            onClick={() => {
              if (!window.confirm(text("移除已保存的飞书应用？Bridge 会改回读取 .env.local。",
                "Remove the saved Feishu app? The Bridge will read .env.local again."))) return;
              void run("feishu-remove", async () => {
                await removeFeishuAccount();
                await load();
                setNotice(text("已移除。", "Removed."));
              });
            }}>{text("移除", "Remove")}</button>}
        </div>
        {check && <p role="status" className={check.ok ? "local-account-ok" : "project-dialog-error"}>
          {checkMessage(check, text("连接失败：", "Failed: "))}
        </p>}
        {feishu.saved && !feishu.matchesLark && <p className="local-account-warn">
          {text("lark-cli 用的不是这个应用，剪辑包读写飞书仍会用自己的登录。",
            "lark-cli is bound to a different app; the edit packages still use their own login.")}
        </p>}
      </>}
    </div>
  );
}

function LarkAccountSection({ state, busy, run, load, setNotice, idPrefix }: SectionProps) {
  const { text } = useTaskboardI18n();
  const [login, setLogin] = useState<LocalAccountLarkLogin | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [qrFailed, setQrFailed] = useState(false);
  const [newApp, setNewApp] = useState<{ appId: string; appSecret: string } | null>(null);
  const [profiles, setProfiles] = useState<LocalAccountLarkProfile[]>([]);
  const lark = state.lark;
  const loadProfiles = useCallback(async () => {
    if (!lark.available) { setProfiles([]); return; }
    try { const result = await getLarkProfiles(); setProfiles(result.ok ? result.profiles : []); }
    catch { setProfiles([]); }
  }, [lark.available]);
  useEffect(() => { void loadProfiles(); }, [loadProfiles, lark.appId]);

  async function startLogin() {
    const started = await startLarkLogin({ domain: "all" });
    setLogin(started); setQr(null); setQrFailed(false);
    if (!started.ok) return;
    try {
      const code = await getLarkQrCode(started.verificationUrl);
      if (code.ok) setQr(code.ascii); else setQrFailed(true);
    } catch { setQrFailed(true); }
  }

  return (
    <div className="local-account-block">
      <div className="local-account-heading">
        <strong>{text("lark-cli 登录（剪辑包读写飞书）", "lark-cli login (edit packages)")}</strong>
        <span className={lark.loggedIn ? "local-account-ok" : "local-account-muted"}>
          {lark.loggedIn
            ? text(`已登录 ${lark.userName ?? ""}${lark.appId ? ` · ${lark.appId}` : ""}`,
              `Signed in ${lark.userName ?? ""}${lark.appId ? ` · ${lark.appId}` : ""}`)
            : text("未登录", "Not signed in")}
        </span>
      </div>
      {!lark.available && <p className="local-account-warn">
        {text("这台电脑没有找到 lark-cli，剪辑包无法读写飞书。部署 Auto-Cut 运行时会一并安装它。",
          "lark-cli was not found on this computer, so the edit packages cannot read or write Feishu. Deploying the Auto-Cut runtime installs it.")}
      </p>}
      {lark.available && <>
        <p className="local-account-hint">
          {text("剪辑包用这台电脑的 lark-cli 登录身份读写飞书。授权要在浏览器里完成。",
            "The edit packages use this computer's lark-cli login to read and write Feishu. Authorizing happens in a browser.")}
        </p>
        {!newApp && <div className="local-account-actions">
          {/* Available whether or not a login already exists: switching apps leaves the bot
              identity in place, and only a fresh user login fixes that. */}
          <button type="button" className={lark.loggedIn ? "button secondary" : "button"}
            disabled={busy !== null || Boolean(login?.ok)} onClick={() => void run("lark-login", startLogin)}>
            {busy === "lark-login" ? text("正在获取授权…", "Requesting authorization…")
              : lark.loggedIn ? text("重新授权", "Authorize again") : text("登录飞书", "Sign in to Feishu")}
          </button>
          {lark.loggedIn && <button type="button" className="button secondary" disabled={busy !== null}
            onClick={() => void run("lark-logout", async () => {
              await logoutLark();
              setLogin(null); setQr(null);
              await load();
              setNotice(text("已退出 lark-cli 登录。", "Signed out of lark-cli."));
            })}>{text("退出登录", "Sign out")}</button>}
          {profiles.length > 1 && <label className="local-account-field" htmlFor={`${idPrefix}-lark-profile`}>
            {text("lark-cli 配置", "lark-cli profile")}
            <select id={`${idPrefix}-lark-profile`} value="" disabled={busy !== null}
              onChange={(event) => {
                const name = event.target.value;
                if (!name) return;
                void run("lark-profile", async () => {
                  const result = await bindLarkApp({ existing: "profile", profileName: name });
                  if (!result.ok) throw new Error(text("切换配置失败。", "Switching the profile failed."));
                  await load();
                  setNotice(text(`已切换到 ${name}。`, `Switched to ${name}.`));
                });
              }}>
              <option value="">{text("切换…", "Switch…")}</option>
              {profiles.map((profile) => <option key={profile.name} value={profile.name}>
                {profile.appId}{profile.active ? text("（当前）", " (current)") : ""}
              </option>)}
            </select>
          </label>}
          {state.feishu.saved && !state.feishu.matchesLark && <button type="button" className="button" disabled={busy !== null}
            onClick={() => void run("lark-saved", async () => {
              const result = await bindLarkApp({ existing: "saved" });
              if (!result.ok) throw new Error(text("绑定失败：请先在上面「飞书应用」保存一个应用。",
                "Binding failed; save an app under “Feishu app” first."));
              await load(); await loadProfiles();
              setNotice(text("lark-cli 已改用与 Bridge 相同的飞书应用。", "lark-cli now uses the same Feishu app as the Bridge."));
            })}>{text("改用 Bridge 的飞书应用", "Use the Bridge's Feishu app")}</button>}
          <button type="button" className="button secondary" disabled={busy !== null}
            onClick={() => setNewApp({ appId: "", appSecret: "" })}>{text("新建飞书应用", "Create Feishu app")}</button>
        </div>}
        {newApp && <div className="local-account-form">
          <label className="local-account-field" htmlFor={`${idPrefix}-lark-id`}>{text("App ID", "App ID")}
            <input id={`${idPrefix}-lark-id`} value={newApp.appId} maxLength={80} placeholder="cli_…"
              onChange={(event) => setNewApp({ ...newApp, appId: event.target.value })} />
          </label>
          <label className="local-account-field" htmlFor={`${idPrefix}-lark-secret`}>{text("App Secret", "App Secret")}
            <input id={`${idPrefix}-lark-secret`} type="password" autoComplete="off" value={newApp.appSecret} maxLength={512}
              onChange={(event) => setNewApp({ ...newApp, appSecret: event.target.value })} />
          </label>
          <div className="local-account-actions">
            <button type="button" className="button"
              disabled={busy !== null || !newApp.appId.trim() || !newApp.appSecret.trim()}
              onClick={() => void run("lark-new", async () => {
                const result = await bindLarkApp({ existing: "new", appId: newApp.appId, appSecret: newApp.appSecret });
                if (!result.ok) throw new Error(text("新建应用失败。", "Creating the app failed."));
                setNewApp(null);
                await load();
                await loadProfiles();
                setNotice(text("应用已创建，下一步点「登录飞书」完成授权。",
                  "App created; next, click “Sign in to Feishu” to authorize it."));
              })}>{text("创建并绑定", "Create and bind")}</button>
            <button type="button" className="button secondary" disabled={busy !== null}
              onClick={() => setNewApp(null)}>{text("取消", "Cancel")}</button>
          </div>
        </div>}
        {login?.ok && <div className="local-account-login">
          <p>{text("用飞书扫描下面的二维码，或在浏览器打开链接完成授权：",
            "Scan the code in Feishu, or open the link in a browser:")}</p>
          <a href={login.verificationUrl} target="_blank" rel="noreferrer" className="local-account-link">
            {login.verificationUrl}
          </a>
          {qr && <pre className="local-account-qr" aria-label={text("飞书登录二维码", "Feishu sign-in QR code")}>{qr}</pre>}
          {qrFailed && <p className="local-account-muted">
            {text("二维码生成失败，请直接用上面的链接。", "The QR code could not be generated; use the link above.")}
          </p>}
          <div className="local-account-actions">
            <button type="button" className="button" disabled={busy !== null}
              onClick={() => void run("lark-finish", async () => {
                const result = await finishLarkLogin(login.deviceCode);
                if (!result.ok) throw new Error(text("还没完成授权，请先在浏览器里确认后再点一次。",
                  "Authorization is not complete yet; confirm it in the browser and try again."));
                setLogin(null); setQr(null);
                await load();
                setNotice(text("lark-cli 已登录。", "lark-cli signed in."));
              })}>{busy === "lark-finish" ? text("正在确认…", "Confirming…") : text("我已完成授权", "I have authorized")}</button>
            <button type="button" className="button secondary" disabled={busy !== null}
              onClick={() => { setLogin(null); setQr(null); }}>{text("取消", "Cancel")}</button>
          </div>
        </div>}
        {login && !login.ok && <p role="alert" className="project-dialog-error">
          {text("无法开始登录：", "Could not start the login: ")}{login.errorCode}
        </p>}
      </>}
    </div>
  );
}

function VolcAccountSection({ state, busy, run, load, setNotice, checkMessage, idPrefix }: SectionProps & {
  checkMessage: CheckMessage;
}) {
  const { text } = useTaskboardI18n();
  const [editing, setEditing] = useState<LocalAccountVolcInput | null>(null);
  const [check, setCheck] = useState<LocalAccountCheck | null>(null);
  const volc = state.volc;
  const mode = editing?.mode ?? volc.mode ?? "app_id_token";

  return (
    <div className="local-account-block">
      <div className="local-account-heading">
        <strong>{text("豆包语音（火山引擎 ASR）", "Doubao speech (Volcengine ASR)")}</strong>
        <span className={volc.configured ? "local-account-ok" : "local-account-muted"}>
          {volc.configured
            ? text(`已配置（${volc.mode === "api_key" ? "API Key" : "App ID + Token"}）`,
              `Configured (${volc.mode === "api_key" ? "API key" : "App ID + token"})`)
            : text("未配置", "Not configured")}
        </span>
      </div>
      {!volc.available && <p className="local-account-warn">
        {text("这台电脑没有 Auto-Cut 运行时的配置目录（LOCALAPPDATA\\Auto-Cut\\auto-cut-lite\\config）。先完成剪辑包部署再来绑定。",
          "This computer has no Auto-Cut runtime config directory (LOCALAPPDATA\\Auto-Cut\\auto-cut-lite\\config). Deploy an edit package first.")}
      </p>}
      {volc.available && <>
        <p className="local-account-hint">
          {text("剪辑包的语音识别读这个文件，所以凭据会以明文保存在那里；保存前会先备份原文件。",
            "The edit packages read this file for speech recognition, so the credential is stored there in plain text; the old file is backed up first.")}
          {volc.path && <> · <code>{volc.path}</code></>}
        </p>
        {!editing && <div className="local-account-actions">
          <button type="button" className="button secondary" disabled={busy !== null}
            onClick={() => {
              setCheck(null);
              setEditing({ mode: volc.mode ?? "app_id_token", appId: volc.appId ?? "",
                resourceId: volc.resourceId ?? "volc.seedasr.auc" });
            }}>{volc.configured ? text("修改凭据", "Change credential") : text("绑定凭据", "Bind credential")}</button>
        </div>}
        {editing && <div className="local-account-form">
          <label className="local-account-field" htmlFor={`${idPrefix}-volc-mode`}>{text("认证方式", "Authentication")}
            <select id={`${idPrefix}-volc-mode`} value={mode}
              onChange={(event) => {
                setEditing({ ...editing, mode: event.target.value as LocalAccountVolcInput["mode"] });
                setCheck(null);
              }}>
              <option value="app_id_token">{text("App ID + Access Token", "App ID + access token")}</option>
              <option value="api_key">{text("API Key（新版控制台）", "API key (new console)")}</option>
            </select>
          </label>
          {mode === "app_id_token" ? <>
            <label className="local-account-field" htmlFor={`${idPrefix}-volc-id`}>App ID
              <input id={`${idPrefix}-volc-id`} value={editing.appId ?? ""} maxLength={64}
                onChange={(event) => { setEditing({ ...editing, appId: event.target.value }); setCheck(null); }} />
            </label>
            <label className="local-account-field" htmlFor={`${idPrefix}-volc-token`}>Access Token
              <input id={`${idPrefix}-volc-token`} type="password" autoComplete="off" maxLength={4096}
                value={editing.accessToken ?? ""} placeholder={volc.accessTokenHint ?? ""}
                onChange={(event) => { setEditing({ ...editing, accessToken: event.target.value }); setCheck(null); }} />
            </label>
          </> : <label className="local-account-field" htmlFor={`${idPrefix}-volc-key`}>API Key
            <input id={`${idPrefix}-volc-key`} type="password" autoComplete="off" maxLength={4096}
              value={editing.apiKey ?? ""} placeholder={volc.apiKeyHint ?? ""}
              onChange={(event) => { setEditing({ ...editing, apiKey: event.target.value }); setCheck(null); }} />
          </label>}
          <label className="local-account-field" htmlFor={`${idPrefix}-volc-resource`}>Resource ID
            <input id={`${idPrefix}-volc-resource`} value={editing.resourceId ?? ""} maxLength={128}
              placeholder="volc.seedasr.auc"
              onChange={(event) => { setEditing({ ...editing, resourceId: event.target.value }); setCheck(null); }} />
          </label>
          <div className="local-account-actions">
            <button type="button" className="button secondary" disabled={busy !== null}
              onClick={() => void run("volc-test", async () => { setCheck(await testVolcAccount(editing)); })}>
              {text("测试凭据", "Test")}
            </button>
            <button type="button" className="button" disabled={busy !== null}
              onClick={() => void run("volc-save", async () => {
                const result = await saveVolcAccount(editing);
                setCheck(result);
                if (!result.ok) return;
                setEditing(null);
                await load();
                setNotice(text("豆包语音凭据已保存。", "Doubao speech credential saved."));
              })}>
              {busy === "volc-save" ? text("正在验证…", "Checking…") : text("验证并保存", "Verify and save")}
            </button>
            <button type="button" className="button secondary" disabled={busy !== null}
              onClick={() => { setEditing(null); setCheck(null); }}>{text("取消", "Cancel")}</button>
          </div>
        </div>}
        {check && <p role="status" className={check.ok ? "local-account-ok" : "project-dialog-error"}>
          {checkMessage(check, text("连接失败：", "Failed: "))}
        </p>}
      </>}
    </div>
  );
}
