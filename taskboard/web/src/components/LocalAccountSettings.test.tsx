import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../api";
import { TaskboardLanguageProvider } from "../i18n";
import type { LocalAccountsState } from "../types";
import { LocalAccountSettings } from "./LocalAccountSettings";

vi.mock("../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api")>(),
  getLocalAccounts: vi.fn(), saveFeishuAccount: vi.fn(), removeFeishuAccount: vi.fn(), testFeishuAccount: vi.fn(),
  bindLarkApp: vi.fn(), startLarkLogin: vi.fn(), finishLarkLogin: vi.fn(), logoutLark: vi.fn(),
  getLarkProfiles: vi.fn(),
  getLarkQrCode: vi.fn(), saveVolcAccount: vi.fn(), testVolcAccount: vi.fn(),
}));

const unbound: LocalAccountsState = {
  feishu: { available: true, saved: false, appId: null, updatedAt: null, matchesLark: false },
  lark: { available: true, loggedIn: false },
  volc: { available: true, configured: false },
};

const bound: LocalAccountsState = {
  feishu: { available: true, saved: true, appId: "cli_abcdef123456", updatedAt: "2026-11-29T00:00:00.000Z",
    matchesLark: true },
  lark: { available: true, loggedIn: true, appId: "cli_abcdef123456", userName: "张三" },
  volc: { available: true, configured: true, mode: "app_id_token", appId: "7654321",
    accessTokenHint: "…9876", resourceId: "volc.bigasr.auc", path: "C:\\cfg\\.env" },
};

function renderPanel() {
  return render(<TaskboardLanguageProvider language="zh"><LocalAccountSettings /></TaskboardLanguageProvider>);
}

describe("LocalAccountSettings", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected backend request"); }));
    vi.mocked(api.getLarkProfiles).mockResolvedValue({ ok: true, profiles: [], active: null });
  });
  afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

  it("shows every account as unbound and offers its bind action", async () => {
    vi.mocked(api.getLocalAccounts).mockResolvedValue(unbound);
    renderPanel();
    expect(await screen.findByRole("button", { name: "验证并保存" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "登录飞书" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "绑定凭据" })).toBeTruthy();
    // A secret-less save stays disabled until an ID is typed.
    expect((screen.getByRole("button", { name: "验证并保存" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("verifies the app before saving and confirms the result", async () => {
    // Mount reads the unbound state; the reload after saving reads the bound one.
    vi.mocked(api.getLocalAccounts).mockResolvedValueOnce(unbound).mockResolvedValue(bound);
    vi.mocked(api.saveFeishuAccount).mockResolvedValue({ ok: true, state: bound });
    renderPanel();
    fireEvent.change(await screen.findByLabelText("App ID"), { target: { value: "cli_abcdef123456" } });
    fireEvent.change(screen.getByLabelText("App Secret"), { target: { value: "secret-value-123" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并保存" }));
    await waitFor(() => expect(api.saveFeishuAccount)
      .toHaveBeenCalledWith({ appId: "cli_abcdef123456", appSecret: "secret-value-123" }));
    expect(await screen.findByText(/连接成功，凭据有效/u)).toBeTruthy();
    await waitFor(() => expect(screen.getByLabelText("App Secret").getAttribute("placeholder"))
      .toBe("留空表示不修改"));
  });

  it("reports a rejected app instead of claiming it was saved", async () => {
    vi.mocked(api.getLocalAccounts).mockResolvedValue(unbound);
    vi.mocked(api.saveFeishuAccount).mockResolvedValue({ ok: false, errorCode: "FEISHU_CREDENTIALS_REJECTED" });
    renderPanel();
    fireEvent.change(await screen.findByLabelText("App ID"), { target: { value: "cli_abcdef123456" } });
    fireEvent.change(screen.getByLabelText("App Secret"), { target: { value: "wrong-secret-1" } });
    fireEvent.click(screen.getByRole("button", { name: "验证并保存" }));
    expect(await screen.findByText(/飞书拒绝了这个应用/u)).toBeTruthy();
  });

  it("walks the device-code login and completes it on request", async () => {
    vi.mocked(api.getLocalAccounts).mockResolvedValue(unbound);
    vi.mocked(api.startLarkLogin).mockResolvedValue({ ok: true, deviceCode: "dev-code-123456",
      verificationUrl: "https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=x", expiresInSeconds: 600 });
    vi.mocked(api.getLarkQrCode).mockResolvedValue({ ok: true, ascii: "█▀█\n█▄█\n" });
    vi.mocked(api.finishLarkLogin).mockResolvedValue({ ok: true, status: bound.lark });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "登录飞书" }));
    expect(await screen.findByRole("link")).toBeTruthy();
    expect(screen.getByLabelText("飞书登录二维码").textContent).toContain("█▀█");
    vi.mocked(api.getLocalAccounts).mockResolvedValue(bound);
    fireEvent.click(screen.getByRole("button", { name: "我已完成授权" }));
    await waitFor(() => expect(api.finishLarkLogin).toHaveBeenCalledWith("dev-code-123456"));
    expect(await screen.findByText(/已登录 张三/u)).toBeTruthy();
  });

  it("keeps a pending device login open when authorization is not finished", async () => {
    vi.mocked(api.getLocalAccounts).mockResolvedValue(unbound);
    vi.mocked(api.startLarkLogin).mockResolvedValue({ ok: true, deviceCode: "dev-code-123456",
      verificationUrl: "https://accounts.feishu.cn/oauth/v1/device/verify?flow_id=x", expiresInSeconds: 600 });
    vi.mocked(api.getLarkQrCode).mockResolvedValue({ ok: false, errorCode: "LARK_QR_UNAVAILABLE" });
    vi.mocked(api.finishLarkLogin).mockResolvedValue({ ok: false, errorCode: "LARK_LOGIN_PENDING", status: unbound.lark });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "登录飞书" }));
    fireEvent.click(await screen.findByRole("button", { name: "我已完成授权" }));
    expect(await screen.findByText(/还没完成授权/u)).toBeTruthy();
    expect(screen.getByRole("button", { name: "我已完成授权" })).toBeTruthy();
  });

  it("switches the Volcengine credential mode and saves the API key", async () => {
    vi.mocked(api.getLocalAccounts).mockResolvedValue({ ...unbound,
      volc: { available: true, configured: false, path: "C:\\cfg\\.env" } });
    vi.mocked(api.saveVolcAccount).mockResolvedValue({ ok: true, state: bound.volc });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "绑定凭据" }));
    fireEvent.change(screen.getByLabelText("认证方式"), { target: { value: "api_key" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "volc-api-key-1234" } });
    // The Feishu block has a same-named button; this is the one inside the speech block.
    const speechButtons = screen.getAllByRole("button", { name: "验证并保存" });
    fireEvent.click(speechButtons.at(-1)!);
    await waitFor(() => expect(api.saveVolcAccount).toHaveBeenCalledWith({ mode: "api_key", appId: "",
      apiKey: "volc-api-key-1234", resourceId: "volc.seedasr.auc" }));
  });

  it("switches to another lark-cli app profile the user picks", async () => {
    vi.mocked(api.getLocalAccounts).mockResolvedValueOnce(bound).mockResolvedValue(bound);
    vi.mocked(api.getLarkProfiles).mockResolvedValue({ ok: true, active: "cli_abcdef123456", profiles: [
      { name: "cli_abcdef123456", appId: "cli_abcdef123456", brand: "feishu", active: true, userName: "张三" },
      { name: "cli_other00000000", appId: "cli_other00000000", brand: "feishu", active: false, userName: "李四" },
    ] });
    vi.mocked(api.bindLarkApp).mockResolvedValue({ ok: true, status: bound.lark });
    renderPanel();
    const select = await screen.findByLabelText("lark-cli 配置");
    fireEvent.change(select, { target: { value: "cli_other00000000" } });
    await waitFor(() => expect(api.bindLarkApp)
      .toHaveBeenCalledWith({ existing: "profile", profileName: "cli_other00000000" }));
  });

  it("explains why an account can not be bound on this computer", async () => {
    vi.mocked(api.getLocalAccounts).mockResolvedValue({ feishu: { ...unbound.feishu, available: false },
      lark: { available: false, loggedIn: false, errorCode: "LARK_CLI_UNAVAILABLE" },
      volc: { available: false, configured: false } });
    renderPanel();
    expect(await screen.findByText(/无法加密保存飞书凭据/u)).toBeTruthy();
    expect(screen.getByText(/没有找到 lark-cli/u)).toBeTruthy();
    expect(screen.getByText(/没有 Auto-Cut 运行时的配置目录/u)).toBeTruthy();
  });
});
