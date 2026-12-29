import type {
  ActorIdentity,
  BridgeDeliveryIssues,
  AiChatCatalog,
  AiChatAttachmentInput,
  AiChatRun,
  AiChatSandbox,
  AiChatThread,
  AiChatThreadSnapshot,
  Attachment,
  ArtifactUpload,
  ArtifactUploadListItem,
  AiProviderInput,
  AiProviderSettings,
  AiProviderTestResult,
  ActiveRelayModels,
  LocalAccountCheck,
  LocalAccountFeishuResult,
  LocalAccountLark,
  LocalAccountLarkBind,
  LocalAccountLarkLogin,
  LocalAccountLarkLoginFinish,
  LocalAccountLarkProfiles,
  LocalAccountQr,
  LocalAccountsState,
  LocalAccountVolcInput,
  LocalAccountVolcSave,
  AutomaticExecutionSettings,
  BoardStageLabels,
  Comment,
  ComposerCandidatesQuery,
  ComposerCandidatesResponse,
  ComposerRebindRequest,
  ComposerRebindResponse,
  ComposerTurnInput,
  CodexProjectIdentity,
  CodexThreadBinding,
  DevelopmentScan,
  HostContext,
  IssueRelationOrigin,
  IssueRelationType,
  JiraConnection,
  Project,
  ProjectReadme,
  ProjectReadmeAttachment,
  ProjectSummary,
  Task,
  TaskArtifact,
  TaskArtifactSummary,
  TaskChangeActivity,
  TaskboardMetadata,
  TaskDraft,
  TaskStatus,
  WorkflowCapabilities,
  WorkflowWorkspaceRecord,
  FeishuBaseCatalog,
  FeishuSubjectConfig,
  FeishuWorkflowShareConfiguration,
  FeishuWorkflowShareResult,
  FeishuSubjectWorkflowShareConfiguration,
  FeishuSubjectWorkflowShareInput,
  FeishuSubjectWorkflowShareResult,
  AutoCutPackageDraft,
  FeishuPackage,
  FeishuPackageSummary,
  FeishuPackageZipOutput,
  FeishuPackageWorkspaceInspection,
  FeishuPackageWorkflowDraft,
  FeishuVmPmoWorkflowConfig,
  FeishuZipWorkflowConfig,
  FeishuAutoCutRun,
  VmPmoRunSummary,
  VmPmoAiSession,
  AutoCutRunConsent,
  CreateUnifiedWorkflowViewInput,
  StageDisplayOverride,
  UnifiedWorkflowStage,
  UnifiedWorkflowViewsState,
  UpdateUnifiedWorkflowViewInput,
} from "./types";

const DEFAULT_USER_ACTOR: ActorIdentity = {
  type: "user",
  id: "local-user",
  name: "本地用户",
  avatarUrl: null,
};

let currentUserActor = DEFAULT_USER_ACTOR;
let apiText = (_chinese: string, english: string) => english;

type LocalEventSubscription = {
  eventNames: Set<string>;
  onEvent: (event: MessageEvent<string>) => void;
  onOpen?: () => void;
  onError?: () => void;
};

let localEventSource: EventSource | null = null;
const localEventSubscriptions = new Set<LocalEventSubscription>();
const localEventDispatchers = new Map<string, EventListener>();

function openLocalEventSource() {
  if (localEventSource) return localEventSource;
  const source = new EventSource(resolveTaskboardUrl("/api/events"));
  localEventSource = source;
  source.addEventListener("open", () => {
    for (const subscription of localEventSubscriptions) subscription.onOpen?.();
  });
  source.addEventListener("error", () => {
    for (const subscription of localEventSubscriptions) subscription.onError?.();
  });
  return source;
}

export function subscribeLocalEvents(
  eventNames: readonly string[],
  callbacks: Omit<LocalEventSubscription, "eventNames">,
): () => void {
  if (eventNames.length === 0) return () => {};
  const source = openLocalEventSource();
  const subscription: LocalEventSubscription = {
    ...callbacks,
    eventNames: new Set(eventNames),
  };
  localEventSubscriptions.add(subscription);
  for (const name of subscription.eventNames) {
    if (localEventDispatchers.has(name)) continue;
    const dispatcher: EventListener = (event) => {
      for (const subscriber of localEventSubscriptions) {
        if (subscriber.eventNames.has(name)) subscriber.onEvent(event as MessageEvent<string>);
      }
    };
    localEventDispatchers.set(name, dispatcher);
    source.addEventListener(name, dispatcher);
  }

  return () => {
    if (!localEventSubscriptions.delete(subscription)) return;
    for (const name of subscription.eventNames) {
      if ([...localEventSubscriptions].some((subscriber) => subscriber.eventNames.has(name))) continue;
      const dispatcher = localEventDispatchers.get(name);
      if (dispatcher) source.removeEventListener(name, dispatcher);
      localEventDispatchers.delete(name);
    }
    if (localEventSubscriptions.size === 0 && localEventSource === source) {
      source.close();
      localEventSource = null;
      localEventDispatchers.clear();
    }
  };
}

export function setCurrentUserActor(actor?: ActorIdentity) {
  currentUserActor = actor?.type === "user" ? actor : DEFAULT_USER_ACTOR;
}

export function setApiText(text: typeof apiText) {
  apiText = text;
}

interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error?.message ?? apiText(`请求失败（${status}）`, `Request failed (${status})`));
    this.name = "ApiError";
    this.status = status;
    this.code = body.error?.code ?? "REQUEST_FAILED";
    this.details = body.error?.details;
  }
}

const PACKAGE_READ_TIMEOUT_MS = 15_000;

function abortError(): Error {
  return typeof DOMException === "function"
    ? new DOMException("The operation was aborted.", "AbortError")
    : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
}

function packageReadTimeoutError(): ApiError {
  return new ApiError(0, {
    error: {
      code: "PACKAGE_REQUEST_TIMEOUT",
      message: apiText(
        "读取 Auto-Cut 包超时，请检查本机服务后重试。",
        "Reading the Auto-Cut package timed out. Check the local service and try again.",
      ),
    },
  });
}

export function resolveTaskboardUrl(path: string): string {
  return new URL(path.replace(/^\//, ""), document.baseURI).href;
}

export function resolveTaskboardWebSocketUrl(path: string): string {
  const url = new URL(resolveTaskboardUrl(path));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    headers.set("X-Taskboard-User-Id", currentUserActor.id);
    headers.set("X-Taskboard-User-Name", encodeURIComponent(currentUserActor.name));
    if (
      currentUserActor.avatarUrl
      && currentUserActor.avatarUrl.length <= 2048
      && (
        currentUserActor.avatarUrl.startsWith("https://")
        || currentUserActor.avatarUrl.startsWith("http://")
      )
    ) {
      headers.set("X-Taskboard-User-Avatar", currentUserActor.avatarUrl);
    }
  }

  const readRequest = method === "GET" || method === "HEAD";
  let response: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(resolveTaskboardUrl(path), { ...init, headers });
      break;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (readRequest && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        continue;
      }
      const failure = error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : error instanceof TypeError
          ? "browser-network"
          : "network";
      throw new ApiError(0, {
        error: {
          code: readRequest ? "READ_FAILED" : "SERVICE_UNAVAILABLE",
          message: readRequest
            ? apiText(
                "暂时无法读取 Taskboard 数据。面板会自动重试，请稍后再试。",
                "Taskboard data is temporarily unavailable. The panel will retry automatically.",
              )
            : apiText(
                "暂时无法连接 Taskboard 服务，请稍后重试。",
                "The Taskboard service is temporarily unavailable. Try again later.",
              ),
          details: { method, failure },
        },
      });
    }
  }
  let body: T & ApiErrorBody;
  try {
    body = (await response.json()) as T & ApiErrorBody;
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    body = {} as T & ApiErrorBody;
  }

  if (!response.ok) throw new ApiError(response.status, body);
  return body;
}

/** Bounds package reads and directory preparation, including a response body that never resolves. */
async function requestPackageBounded<T>(
  path: string,
  init: RequestInit = {},
  timeoutError: () => ApiError = packageReadTimeoutError,
): Promise<T> {
  const externalSignal = init.signal;
  if (externalSignal?.aborted) throw abortError();

  const controller = new AbortController();
  let timedOut = false;
  let rejectOnTimeout!: (reason?: unknown) => void;
  let rejectOnExternalAbort!: (reason?: unknown) => void;
  const timeout = new Promise<never>((_, reject) => { rejectOnTimeout = reject; });
  const externalAbort = new Promise<never>((_, reject) => { rejectOnExternalAbort = reject; });
  const onExternalAbort = () => {
    controller.abort();
    rejectOnExternalAbort(abortError());
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectOnTimeout(timeoutError());
  }, PACKAGE_READ_TIMEOUT_MS);

  try {
    return await Promise.race([
      request<T>(path, { ...init, signal: controller.signal }),
      timeout,
      externalAbort,
    ]);
  } catch (error) {
    if (timedOut) throw timeoutError();
    throw error;
  } finally {
    clearTimeout(timeoutId);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function listProjects(options: { includeArchived?: boolean; signal?: AbortSignal } | AbortSignal = {}): Promise<Project[]> {
  const normalized = options instanceof AbortSignal ? { signal: options } : options;
  const query = normalized.includeArchived === undefined ? "" : `?includeArchived=${normalized.includeArchived ? "true" : "false"}`;
  const data = await request<{ projects: Project[] }>(`/api/projects${query}`, { signal: normalized.signal });
  return data.projects;
}

export function getBridgeDeliveryIssues(signal?: AbortSignal): Promise<BridgeDeliveryIssues> {
  return request<BridgeDeliveryIssues>("/api/local/feishu/bridge/delivery-issues", { signal });
}

export function acknowledgeBridgeDeadLetters(eventIds: string[]): Promise<{ acknowledged: string[]; skipped: string[] }> {
  return request("/api/local/feishu/bridge/dead-letters/acknowledge", {
    method: "POST", headers: { "X-Taskboard-Client": "web" }, body: JSON.stringify({ eventIds }),
  });
}

export function startBridgeListener(): Promise<{ listener: { state: string | null } }> {
  return request("/api/local/feishu/bridge/listener/start", {
    method: "POST", headers: { "X-Taskboard-Client": "web" }, body: "{}",
  });
}

export async function getAutomaticExecutionSettings(signal?: AbortSignal): Promise<AutomaticExecutionSettings> {
  const data = await request<{ setting: AutomaticExecutionSettings }>(
    "/api/local/settings/automatic-execution", { signal },
  );
  return data.setting;
}

/** Local VM requests share actor headers, base-path handling and bounded cancellation. */
export function requestVmDownloads<T>(path: string, init: RequestInit = {}): Promise<T> {
  return requestPackageBounded<T>(`/api/local/vm-downloads${path}`, init, () => new ApiError(0, {
    error: { code: "VM_DOWNLOAD_REQUEST_TIMEOUT" },
  }));
}

export async function updateAutomaticExecutionSettings(input: {
  enabled: boolean;
  expectedVersion: number;
}): Promise<AutomaticExecutionSettings> {
  const data = await request<{ setting: AutomaticExecutionSettings }>(
    "/api/local/settings/automatic-execution",
    { method: "PUT", headers: { "X-Taskboard-Client": "web" }, body: JSON.stringify(input) },
  );
  return data.setting;
}

export interface SourceRootCheck {
  ok: boolean;
  code: string | null;
  message: string;
  realPath: string | null;
  folders: number | null;
}

/** Screen + camera mode: can this computer open a material path? Read-only. */
export async function checkSourceRoot(path: string): Promise<SourceRootCheck> {
  const data = await request<{ result: SourceRootCheck }>("/api/local/settings/source-root-check", {
    method: "POST", headers: { "X-Taskboard-Client": "web" }, body: JSON.stringify({ path }),
  });
  return data.result;
}

/** Course delivery: can this computer open (and write) the delivery root? Writes one probe file. */
export async function checkDeliveryRoot(path: string): Promise<SourceRootCheck> {
  const data = await request<{ result: SourceRootCheck }>("/api/local/settings/delivery-root-check", {
    method: "POST", headers: { "X-Taskboard-Client": "web" }, body: JSON.stringify({ path }),
  });
  return data.result;
}

const AI_PROVIDERS = "/api/local/settings/ai-providers";
const localSettingsWrite = (method: string, body: unknown): RequestInit => (
  { method, headers: { "X-Taskboard-Client": "web" }, body: JSON.stringify(body) });

export function getAiProviders(signal?: AbortSignal): Promise<AiProviderSettings> {
  return request<AiProviderSettings>(AI_PROVIDERS, { signal });
}

export function createAiProvider(input: AiProviderInput & { expectedVersion: number }): Promise<AiProviderSettings> {
  return request<AiProviderSettings>(AI_PROVIDERS, localSettingsWrite("POST", input));
}

export function updateAiProvider(id: string, input: AiProviderInput & { expectedVersion: number }): Promise<AiProviderSettings> {
  return request<AiProviderSettings>(`${AI_PROVIDERS}/${encodeURIComponent(id)}`, localSettingsWrite("PUT", input));
}

export function deleteAiProvider(id: string, expectedVersion: number): Promise<AiProviderSettings> {
  return request<AiProviderSettings>(`${AI_PROVIDERS}/${encodeURIComponent(id)}`, localSettingsWrite("DELETE", { expectedVersion }));
}

export function activateAiProvider(id: string, expectedVersion: number): Promise<AiProviderSettings> {
  return request<AiProviderSettings>(`${AI_PROVIDERS}/${encodeURIComponent(id)}/activate`,
    localSettingsWrite("POST", { expectedVersion }));
}

export function importCurrentAiProvider(expectedVersion: number): Promise<AiProviderSettings> {
  return request<AiProviderSettings>(`${AI_PROVIDERS}/import-current`, localSettingsWrite("POST", { expectedVersion }));
}

export function getActiveRelayModels(providerId?: string | null): Promise<ActiveRelayModels> {
  return request<ActiveRelayModels>(`${AI_PROVIDERS}/active-models${providerId ? `/${encodeURIComponent(providerId)}` : ""}`);
}

export function testAiProvider(input: { id?: string; baseUrl: string; apiKey: string }): Promise<AiProviderTestResult> {
  return request<AiProviderTestResult>(`${AI_PROVIDERS}/test`, localSettingsWrite("POST", input));
}

const LOCAL_ACCOUNTS = "/api/local/settings/accounts";

export function getLocalAccounts(signal?: AbortSignal): Promise<LocalAccountsState> {
  return request<LocalAccountsState>(LOCAL_ACCOUNTS, { signal });
}

export function saveFeishuAccount(input: { appId: string; appSecret: string }): Promise<LocalAccountFeishuResult> {
  return request<LocalAccountFeishuResult>(`${LOCAL_ACCOUNTS}/feishu`, localSettingsWrite("PUT", input));
}

export function removeFeishuAccount(): Promise<LocalAccountsState> {
  return request<LocalAccountsState>(`${LOCAL_ACCOUNTS}/feishu`, localSettingsWrite("DELETE", {}));
}

export function testFeishuAccount(input: { appId: string; appSecret: string }): Promise<LocalAccountCheck> {
  return request<LocalAccountCheck>(`${LOCAL_ACCOUNTS}/feishu/test`, localSettingsWrite("POST", input));
}

export function getLarkProfiles(signal?: AbortSignal): Promise<LocalAccountLarkProfiles> {
  return request<LocalAccountLarkProfiles>(`${LOCAL_ACCOUNTS}/lark/profiles`, { signal });
}

export function bindLarkApp(input: { existing: "profile" | "saved" | "new"; profileName?: string; appId?: string;
  appSecret?: string; brand?: string }): Promise<LocalAccountLarkBind> {
  return request<LocalAccountLarkBind>(`${LOCAL_ACCOUNTS}/lark/bind`, localSettingsWrite("POST", input));
}

export function startLarkLogin(input: { domain?: string } = {}): Promise<LocalAccountLarkLogin> {
  return request<LocalAccountLarkLogin>(`${LOCAL_ACCOUNTS}/lark/login`, localSettingsWrite("POST", input));
}

export function finishLarkLogin(deviceCode: string): Promise<LocalAccountLarkLoginFinish> {
  return request<LocalAccountLarkLoginFinish>(`${LOCAL_ACCOUNTS}/lark/login`, localSettingsWrite("PUT", { deviceCode }));
}

export function logoutLark(): Promise<{ ok: boolean; status: LocalAccountLark }> {
  return request<{ ok: boolean; status: LocalAccountLark }>(`${LOCAL_ACCOUNTS}/lark/logout`, localSettingsWrite("POST", {}));
}

export function getLarkQrCode(verificationUrl: string): Promise<LocalAccountQr> {
  return request<LocalAccountQr>(`${LOCAL_ACCOUNTS}/lark/qrcode`, localSettingsWrite("POST", { verificationUrl }));
}

export function saveVolcAccount(input: LocalAccountVolcInput): Promise<LocalAccountVolcSave> {
  return request<LocalAccountVolcSave>(`${LOCAL_ACCOUNTS}/volc`, localSettingsWrite("PUT", input));
}

export function testVolcAccount(input: LocalAccountVolcInput): Promise<LocalAccountCheck> {
  return request<LocalAccountCheck>(`${LOCAL_ACCOUNTS}/volc/test`, localSettingsWrite("POST", input));
}

export async function getJiraConnection(signal?: AbortSignal): Promise<JiraConnection> {
  try {
    const data = await request<{ connection: JiraConnection }>("/api/local/jira-connection", { signal });
    return data.connection;
  } catch (error) {
    if (
      error instanceof ApiError
      && (
        error.code === "LOCAL_COMPANION_REQUIRED"
        || (error.status === 403 && error.code === "LOCAL_ONLY")
        || error.status === 404
      )
    ) {
      return {
        configured: false,
        baseUrl: null,
        username: null,
        displayName: null,
        projects: [],
        projectId: "jira-my-tasks",
        lastSyncedAt: null,
        insecureHttp: false,
      };
    }
    throw error;
  }
}

export async function configureJiraConnection(input: {
  baseUrl: string;
  username: string;
  password: string;
  projects: string[];
}): Promise<JiraConnection> {
  const data = await request<{ connection: JiraConnection }>("/api/local/jira-connection", {
    method: "PUT",
    body: JSON.stringify(input),
  });
  return data.connection;
}

export async function syncJiraConnection(): Promise<JiraConnection> {
  const data = await request<{ connection: JiraConnection }>("/api/local/jira-connection/sync", {
    method: "POST",
  });
  return data.connection;
}

export async function setProjectArchived(projectId: string, archived: boolean): Promise<Project> {
  const data = await request<{ project: Project }>(`/api/projects/${encodeURIComponent(projectId)}/archive`, {
    method: "POST",
    body: JSON.stringify({ archived }),
  });
  return data.project;
}

export async function getProjectSummary(
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectSummary> {
  return request<ProjectSummary>(
    `/api/local/projects/${encodeURIComponent(projectId)}/summary`,
    { signal },
  );
}

export async function getTaskboardMetadata(signal?: AbortSignal): Promise<TaskboardMetadata> {
  return request<TaskboardMetadata>("/api/meta", { signal });
}

export async function getTaskboardRevision(
  since: number,
  signal?: AbortSignal,
): Promise<{ changed: boolean; revision: number }> {
  const query = new URLSearchParams({ since: String(since) });
  return request<{ changed: boolean; revision: number }>(`/api/revisions?${query}`, { signal });
}

export async function getHostRuntime(signal?: AbortSignal): Promise<HostContext | null> {
  const data = await request<{
    runtime: (Pick<HostContext, "threadId" | "threadRunning" | "threadTodoProgress"> & {
      codexProjectId: string | null;
      codexProjectKind: "local" | "remote" | null;
      codexHostId: string | null;
      workspacePath: string | null;
      updatedAt: number;
    }) | null;
  }>("/api/local/host-runtime", { signal });
  if (!data.runtime) return null;
  const { codexProjectId, codexProjectKind, codexHostId, workspacePath } = data.runtime;
  return {
    threadId: data.runtime.threadId,
    threadRunning: data.runtime.threadRunning,
    threadTodoProgress: data.runtime.threadTodoProgress,
    ...(codexProjectId && codexProjectKind && codexHostId && workspacePath
      ? {
          projectId: codexProjectId,
          workspacePath,
          projects: [{
            id: codexProjectId,
            name: codexProjectId,
            projectKind: codexProjectKind,
            workspacePath,
            hostId: codexHostId,
          }],
        }
      : {}),
  };
}

export async function getCodexThreadProgress(
  threadIds: string[],
  signal?: AbortSignal,
): Promise<Record<string, { completed: number | null; total: number | null; running: boolean } | null>> {
  const query = new URLSearchParams();
  for (const threadId of threadIds) query.append("threadId", threadId);
  const data = await request<{
    progress: Record<string, {
      completed: number | null;
      total: number | null;
      running: boolean;
    } | null>;
  }>(`/api/local/codex-thread-progress?${query}`, { signal });
  return data.progress;
}

export async function publishHostRuntime(context: HostContext): Promise<void> {
  if (!context.threadId || context.threadRunning === undefined) return;
  const project = context.projects?.find((candidate) => candidate.id === context.projectId);
  await request("/api/local/host-runtime", {
    method: "PUT",
    body: JSON.stringify({
      threadId: context.threadId,
      threadRunning: context.threadRunning,
      threadTodoProgress: context.threadTodoProgress ?? null,
      codexProjectId: project?.id ?? null,
      codexProjectKind: project?.projectKind ?? null,
      codexHostId: project?.hostId ?? null,
      workspacePath: project?.workspacePath ?? null,
    }),
  });
}

export async function getAiChatCatalog(
  projectId: string,
  signal?: AbortSignal,
  codexProjectIdentity?: CodexProjectIdentity | null,
): Promise<AiChatCatalog> {
  const query = new URLSearchParams();
  if (codexProjectIdentity) {
    query.set("codexProjectId", codexProjectIdentity.codexProjectId);
    query.set("codexProjectKind", codexProjectIdentity.codexProjectKind);
    query.set("codexHostId", codexProjectIdentity.codexHostId);
    query.set("workspacePath", codexProjectIdentity.workspacePath);
  }
  return request<AiChatCatalog>(
    `/api/local/ai/catalog?projectId=${encodeURIComponent(projectId)}${query.size ? `&${query}` : ""}`,
    { signal },
  );
}

export async function getAiChatComposerCandidates(
  input: ComposerCandidatesQuery,
  signal?: AbortSignal,
): Promise<ComposerCandidatesResponse> {
  const query = new URLSearchParams({
    trigger: input.trigger,
    query: input.query,
  });
  if (input.projectId) query.set("projectId", input.projectId);
  if (input.threadId) query.set("threadId", input.threadId);
  if (input.surface) query.set("surface", input.surface);
  if (input.codexProjectId) query.set("codexProjectId", input.codexProjectId);
  if (input.codexProjectKind) query.set("codexProjectKind", input.codexProjectKind);
  if (input.codexHostId) query.set("codexHostId", input.codexHostId);
  if (input.workspacePath) query.set("workspacePath", input.workspacePath);
  return request<ComposerCandidatesResponse>(`/api/local/ai/composer/candidates?${query}`, { signal });
}

export async function rebindAiChatComposerReferences(
  input: ComposerRebindRequest,
): Promise<ComposerRebindResponse> {
  return request<ComposerRebindResponse>("/api/local/ai/composer/rebind", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function listAiChatThreads(signal?: AbortSignal): Promise<AiChatThread[]> {
  const data = await request<{ threads: AiChatThread[] }>("/api/local/ai/threads", { signal });
  return data.threads;
}

export async function createAiChatThread(input: {
  projectId: string;
  issueId?: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
  sandbox?: AiChatSandbox;
} & Partial<CodexProjectIdentity>): Promise<AiChatThread> {
  const data = await request<{ thread: AiChatThread }>("/api/local/ai/threads", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.thread;
}

export async function getAiChatThread(
  threadId: string,
  signal?: AbortSignal,
): Promise<AiChatThreadSnapshot> {
  return request<AiChatThreadSnapshot>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}`,
    { signal },
  );
}

export async function updateAiChatThread(
  threadId: string,
  input: {
    title?: string;
    model?: string;
    reasoningEffort?: string;
    sandbox?: AiChatSandbox;
  },
): Promise<AiChatThread> {
  const data = await request<{ thread: AiChatThread }>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(input),
    },
  );
  return data.thread;
}

export async function deleteAiChatThread(threadId: string): Promise<void> {
  await request<void>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}`,
    { method: "DELETE" },
  );
}

export async function startAiChatTurn(
  threadId: string,
  input: {
    message: string;
    skillIds?: string[];
    attachments?: AiChatAttachmentInput[];
    dangerFullAccessConfirmed?: boolean;
  },
): Promise<AiChatRun> {
  const data = await request<{ run: AiChatRun }>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}/turns`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  return data.run;
}

export async function startAiChatComposerTurn(
  threadId: string,
  input: ComposerTurnInput,
): Promise<AiChatRun> {
  const data = await request<{ run: AiChatRun }>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}/turns`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
  );
  return data.run;
}

export async function interruptAiChatRun(runId: string): Promise<AiChatRun> {
  const data = await request<{ run: AiChatRun }>(
    `/api/local/ai/runs/${encodeURIComponent(runId)}/interrupt`,
    { method: "POST" },
  );
  return data.run;
}

export async function compactAiChatThread(threadId: string): Promise<AiChatThread> {
  const data = await request<{ thread: AiChatThread }>(
    `/api/local/ai/threads/${encodeURIComponent(threadId)}/compact`,
    { method: "POST" },
  );
  return data.thread;
}

export function subscribeAiChatThread(
  threadId: string,
  onHint: (type: "ai.event" | "ai.run") => void,
  onError?: () => void,
): () => void {
  return subscribeLocalEvents(["ai.thread.updated"], {
    onEvent: (event) => {
      let payload: { threadId?: string; hintType?: string };
      try {
        payload = JSON.parse(event.data) as { threadId?: string; hintType?: string };
      } catch {
        return;
      }
      if (payload.threadId !== threadId) return;
      if (payload.hintType === "ai.event" || payload.hintType === "ai.run") onHint(payload.hintType);
    },
    ...(onError ? { onError } : {}),
  });
}

export async function listDeviceWorkspaces(signal?: AbortSignal): Promise<Record<string, string>> {
  try {
    const data = await request<{ workspaces: Record<string, string> }>("/api/device-workspaces", { signal });
    return data.workspaces;
  } catch (error) {
    if (error instanceof ApiError && error.code === "LOCAL_COMPANION_REQUIRED") return {};
    throw error;
  }
}

export async function listWorkflowCapabilities(
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<WorkflowCapabilities> {
  const query = new URLSearchParams();
  if (workspacePath) query.set("workspacePath", workspacePath);
  const suffix = query.size > 0 ? `?${query}` : "";
  return request<WorkflowCapabilities>(`/api/workflow-capabilities${suffix}`, { signal });
}

export async function getWorkflowWorkspace<T>(
  projectId: string,
  signal?: AbortSignal,
): Promise<WorkflowWorkspaceRecord<T>> {
  const data = await request<{ workflow: WorkflowWorkspaceRecord<T> }>(
    `/api/projects/${encodeURIComponent(projectId)}/workflow-workspace`,
    { signal },
  );
  return data.workflow;
}

export async function saveWorkflowWorkspace<T>(
  projectId: string,
  workspace: T,
  version: number,
): Promise<WorkflowWorkspaceRecord<T>> {
  const data = await request<{ workflow: WorkflowWorkspaceRecord<T> }>(
    `/api/projects/${encodeURIComponent(projectId)}/workflow-workspace`,
    {
      method: "PUT",
      body: JSON.stringify({ version, workspace }),
    },
  );
  return data.workflow;
}

export async function getProjectReadme(
  projectId: string,
  signal?: AbortSignal,
): Promise<ProjectReadme> {
  const data = await request<{ readme: ProjectReadme }>(
    `/api/projects/${encodeURIComponent(projectId)}/readme`,
    { signal },
  );
  return data.readme;
}

export async function saveProjectReadme(
  projectId: string,
  content: string,
  version?: number,
): Promise<ProjectReadme> {
  const data = await request<{ readme: ProjectReadme }>(
    `/api/projects/${encodeURIComponent(projectId)}/readme`,
    {
      method: "PUT",
      body: JSON.stringify({ content, ...(version !== undefined ? { version } : {}) }),
    },
  );
  return data.readme;
}

export async function uploadProjectReadmeAttachment(
  projectId: string,
  file: File,
): Promise<ProjectReadmeAttachment> {
  const data = await request<{ attachment: ProjectReadmeAttachment }>(
    `/api/projects/${encodeURIComponent(projectId)}/readme/attachments`,
    {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-Taskboard-Filename": encodeURIComponent(file.name),
        "X-Taskboard-Attachment-Kind": "inline",
      },
      body: file,
    },
  );
  return data.attachment;
}

export async function createProject(input: {
  id: string;
  name: string;
  workspacePath: string | null;
}): Promise<Project> {
  const data = await request<{ project: Project }>("/api/projects", {
    method: "POST",
    body: JSON.stringify(input),
  });
  return data.project;
}

export async function createProjectLabel(projectId: string, label: string): Promise<Project> {
  const data = await request<{ project: Project }>(
    `/api/projects/${encodeURIComponent(projectId)}/labels`,
    {
      method: "POST",
      body: JSON.stringify({ label }),
    },
  );
  return data.project;
}

export async function deleteProjectLabel(projectId: string, label: string): Promise<Project> {
  const data = await request<{ project: Project }>(
    `/api/projects/${encodeURIComponent(projectId)}/labels`,
    {
      method: "DELETE",
      body: JSON.stringify({ label }),
    },
  );
  return data.project;
}

export async function deleteProject(projectId: string): Promise<void> {
  await request(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: "DELETE",
  });
}

export async function listDevelopmentContexts(
  projectId: string,
  codexProjectId?: string,
  codexThreadId?: string,
  signal?: AbortSignal,
  workspacePath?: string,
): Promise<DevelopmentScan> {
  const query = new URLSearchParams();
  if (codexProjectId) query.set("codexProjectId", codexProjectId);
  if (codexThreadId) query.set("codexThreadId", codexThreadId);
  if (workspacePath) query.set("workspacePath", workspacePath);
  const suffix = query.size > 0 ? `?${query}` : "";
  return request<DevelopmentScan>(
    `/api/projects/${encodeURIComponent(projectId)}/development-contexts${suffix}`,
    { signal },
  );
}

async function listTasksByArchive(
  projectId: string | undefined,
  archived: "true" | "false",
  signal?: AbortSignal,
): Promise<Task[]> {
  const params = new URLSearchParams({ archived });
  if (projectId) params.set("projectId", projectId);
  const data = await request<{ tasks: Task[] }>(`/api/tasks?${params}`, { signal });
  return data.tasks;
}

export function listTasks(projectId?: string, signal?: AbortSignal): Promise<Task[]> {
  return listTasksByArchive(projectId, "false", signal);
}

export async function getTask(taskId: string, signal?: AbortSignal): Promise<Task> {
  const data = await request<{ task: Task }>(
    `/api/tasks/${encodeURIComponent(taskId)}`,
    { signal },
  );
  return data.task;
}

export function listArchivedTasks(projectId?: string, signal?: AbortSignal): Promise<Task[]> {
  return listTasksByArchive(projectId, "true", signal);
}

export async function createTask(projectId: string, draft: TaskDraft, threadId?: string): Promise<Task> {
  const data = await request<{ task: Task }>("/api/tasks", {
    method: "POST",
    body: JSON.stringify({ projectId, ...draft, ...(threadId ? { threadId } : {}) }),
  });
  return data.task;
}

export async function updateTask(task: Task, draft: TaskDraft, threadId?: string): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/tasks/${encodeURIComponent(task.id)}`, {
    method: "PATCH",
    body: JSON.stringify({ version: task.version, ...draft, ...(threadId ? { threadId } : {}) }),
  });
  return data.task;
}

export async function getBoardStageLabels(signal?: AbortSignal): Promise<BoardStageLabels> {
  return request<BoardStageLabels>("/api/local/board-stage-labels", { signal });
}

export async function saveBoardStageLabels(
  expectedVersion: number,
  labels: BoardStageLabels["labels"],
): Promise<BoardStageLabels> {
  return request<BoardStageLabels>("/api/local/board-stage-labels", {
    method: "PATCH",
    body: JSON.stringify({ expectedVersion, labels }),
  });
}

export async function listFeishuWorkflowCatalog(signal?: AbortSignal): Promise<FeishuBaseCatalog[]> {
  const data = await request<{ catalog: FeishuBaseCatalog[] }>("/api/local/feishu/workflow/catalog", { signal });
  return data.catalog;
}

export async function getFeishuBaseSubscription(baseToken: string): Promise<{ subscribed: boolean }> {
  const data = await request<{ subscription: { subscribed: boolean } }>(
    `/api/local/feishu/workflow/bases/${encodeURIComponent(baseToken)}/subscription`,
  );
  return data.subscription;
}

export async function subscribeFeishuBase(baseToken: string): Promise<{ subscribed: boolean }> {
  const data = await request<{ subscription: { subscribed: boolean } }>(
    `/api/local/feishu/workflow/bases/${encodeURIComponent(baseToken)}/subscription`,
    { method: "POST", body: JSON.stringify({}) },
  );
  return data.subscription;
}

export async function unsubscribeFeishuBase(baseToken: string): Promise<{ subscribed: boolean }> {
  const data = await request<{ subscription: { subscribed: boolean } }>(
    `/api/local/feishu/workflow/bases/${encodeURIComponent(baseToken)}/subscription`,
    { method: "DELETE", body: JSON.stringify({}) },
  );
  return data.subscription;
}

export async function listFeishuPackages(signal?: AbortSignal): Promise<FeishuPackageSummary[]> {
  const data = await requestPackageBounded<{ packages: FeishuPackageSummary[] }>("/api/local/autocut/packages", { signal });
  return data.packages;
}

export async function listFeishuWorkflowPackageAliases(signal?: AbortSignal): Promise<string[]> {
  const data = await request<{ aliases: string[] }>("/api/local/feishu/workflow/package-aliases", { signal });
  return data.aliases;
}

export async function getFeishuPackage(alias: string): Promise<FeishuPackage> {
  const data = await request<{ package: FeishuPackage }>(`/api/local/autocut/packages/${encodeURIComponent(alias)}`);
  return data.package;
}

export function getFeishuPackageWorkflowDraft<Config = FeishuVmPmoWorkflowConfig>(subjectKey: string, alias: string, signal?: AbortSignal): Promise<FeishuPackageWorkflowDraft<Config>> {
  return request<FeishuPackageWorkflowDraft<Config>>(`/api/local/feishu/subjects/${encodeURIComponent(subjectKey)}/package-workflow-drafts/${encodeURIComponent(alias)}`, { signal });
}

export function saveFeishuPackageWorkflowDraft<Config extends FeishuVmPmoWorkflowConfig | FeishuZipWorkflowConfig>(subjectKey: string, alias: string, expectedRevision: number, config: Config): Promise<FeishuPackageWorkflowDraft<Config>> {
  return request<FeishuPackageWorkflowDraft<Config>>(`/api/local/feishu/subjects/${encodeURIComponent(subjectKey)}/package-workflow-drafts/${encodeURIComponent(alias)}`, {
    method: "PUT", body: JSON.stringify({ expectedRevision, config }),
  });
}

export async function enableFeishuPackageWorkflowDraft(subjectKey: string, alias: string, expectedRevision: number, expectedVersion: number): Promise<FeishuSubjectConfig> {
  const result = await request<{ subject: FeishuSubjectConfig }>(`/api/local/feishu/subjects/${encodeURIComponent(subjectKey)}/package-workflow-drafts/${encodeURIComponent(alias)}/enable`, {
    method: "POST", body: JSON.stringify({ expectedRevision, expectedVersion }),
  });
  return result.subject;
}

export async function saveFeishuPackageDraft(
  alias: string | null,
  patch: AutoCutPackageDraft & { expectedRevision?: number },
): Promise<FeishuPackage> {
  const data = await request<{ package: FeishuPackage }>(alias
    ? `/api/local/autocut/packages/${encodeURIComponent(alias)}`
    : "/api/local/autocut/packages", {
    method: alias ? "PATCH" : "POST", body: JSON.stringify(patch),
  });
  return data.package;
}

export async function enableFeishuPackage(alias: string, revision: number): Promise<FeishuPackage> {
  const data = await request<{ package: FeishuPackage }>(`/api/local/autocut/packages/${encodeURIComponent(alias)}/enable`, { method: "POST", body: JSON.stringify({ revision }) });
  return data.package;
}

export async function disableFeishuPackage(alias: string, revision: number): Promise<FeishuPackage> {
  const data = await request<{ package: FeishuPackage }>(`/api/local/autocut/packages/${encodeURIComponent(alias)}/disable`, { method: "POST", body: JSON.stringify({ revision }) });
  return data.package;
}

export async function removeFeishuPackage(alias: string, revision: number): Promise<FeishuPackage> {
  const data = await request<{ package: FeishuPackage }>(`/api/local/autocut/packages/${encodeURIComponent(alias)}`, { method: "DELETE", body: JSON.stringify({ revision }) });
  return data.package;
}

export async function discoverFeishuPackageModels(workspacePath: string): Promise<AiChatCatalog> {
  return request(`/api/local/autocut/packages/catalog`, { method: "POST", body: JSON.stringify({ workspacePath }) });
}

export async function inspectFeishuPackageWorkspace(
  workspacePath: string,
  signal?: AbortSignal,
): Promise<FeishuPackageWorkspaceInspection> {
  const data = await requestPackageBounded<{ inspection: FeishuPackageWorkspaceInspection }>("/api/local/autocut/packages/inspect-workspace", {
    method: "POST",
    body: JSON.stringify({ workspacePath }),
    signal,
  });
  return data.inspection;
}

export async function prepareFeishuPackageOutputDirectory(
  workspacePath: string,
): Promise<FeishuPackageZipOutput> {
  const data = await requestPackageBounded<{ zipOutput: FeishuPackageZipOutput }>(
    "/api/local/autocut/packages/prepare-output-directory",
    { method: "POST", body: JSON.stringify({ workspacePath }) },
    () => new ApiError(0, { error: {
      code: "PACKAGE_OUTPUT_PREPARATION_TIMEOUT",
      message: apiText(
        "准备 ZIP 生成目录超时，请检查本机服务和目录访问权限后重试。",
        "Preparing the ZIP output directory timed out. Check the local service and directory permissions, then try again.",
      ),
    } }),
  );
  return data.zipOutput;
}

export async function validateFeishuPackageOutputDirectory(directory: string): Promise<string> {
  const data = await requestPackageBounded<{ directory: string }>(
    "/api/local/autocut/packages/validate-output-directory",
    { method: "POST", body: JSON.stringify({ directory }) },
    () => new ApiError(0, { error: {
      code: "PACKAGE_OUTPUT_VALIDATION_TIMEOUT",
      message: apiText("校验 ZIP 生成目录超时，请检查目录访问权限后重试。", "ZIP directory validation timed out. Check directory permissions and try again."),
    } }),
  );
  return data.directory;
}

export async function upsertFeishuBasePreview(preview: unknown): Promise<FeishuBaseCatalog> {
  const data = await request<{ catalog: FeishuBaseCatalog[] }>("/api/local/feishu/workflow/catalog", {
    method: "POST", body: JSON.stringify(preview),
  });
  return data.catalog[0];
}

export async function saveFeishuSubjectDraft(subjectKey: string, patch: unknown): Promise<FeishuSubjectConfig> {
  const data = await request<{ subject: FeishuSubjectConfig }>(`/api/local/feishu/workflow/subjects/${encodeURIComponent(subjectKey)}`, {
    method: "PATCH", body: JSON.stringify(patch),
  });
  return data.subject;
}

export async function enableFeishuSubject(subjectKey: string, expectedVersion: number): Promise<FeishuSubjectConfig> {
  const data = await request<{ subject: FeishuSubjectConfig }>(`/api/local/feishu/workflow/subjects/${encodeURIComponent(subjectKey)}/enable`, {
    method: "POST", body: JSON.stringify({ expectedVersion }),
  });
  return data.subject;
}

export async function disableFeishuSubject(subjectKey: string, expectedVersion: number): Promise<FeishuSubjectConfig> {
  const data = await request<{ subject: FeishuSubjectConfig }>(`/api/local/feishu/workflow/subjects/${encodeURIComponent(subjectKey)}/disable`, {
    method: "POST", body: JSON.stringify({ expectedVersion }),
  });
  return data.subject;
}

export async function setFeishuSubjectDisplayEnabled(subjectKey: string, displayEnabled: boolean): Promise<FeishuSubjectConfig> {
  const data = await request<{ subject: FeishuSubjectConfig }>(`/api/local/feishu/workflow/subjects/${encodeURIComponent(subjectKey)}/display`, {
    method: "PATCH", body: JSON.stringify({ displayEnabled }),
  });
  return data.subject;
}

export async function refreshFeishuTaskPackage(task: Task): Promise<Task> {
  const data = await request<{ task: Task }>(`/api/local/tasks/${encodeURIComponent(task.id)}/package-refresh`, {
    method: "POST",
    body: JSON.stringify({ version: task.version }),
  });
  return data.task;
}

export async function removeFeishuBase(baseToken: string): Promise<FeishuBaseCatalog[]> {
  const data = await request<{ catalog: FeishuBaseCatalog[] }>(`/api/local/feishu/workflow/bases/${encodeURIComponent(baseToken)}`, {
    method: "DELETE",
    body: JSON.stringify({}),
  });
  return data.catalog;
}

export async function refreshFeishuBaseFields(baseToken: string): Promise<FeishuBaseCatalog> {
  const data = await request<{ base: FeishuBaseCatalog }>(
    `/api/local/feishu/workflow/bases/${encodeURIComponent(baseToken)}/refresh-metadata`,
    { method: "POST", body: JSON.stringify({}) },
  );
  return data.base;
}

export async function removeFeishuSubject(subjectKey: string): Promise<FeishuBaseCatalog[]> {
  const data = await request<{ catalog: FeishuBaseCatalog[] }>(`/api/local/feishu/workflow/subjects/${encodeURIComponent(subjectKey)}`, {
    method: "DELETE",
    body: JSON.stringify({}),
  });
  return data.catalog;
}

export async function exportFeishuWorkflowShare(): Promise<FeishuWorkflowShareConfiguration> {
  const data = await request<{ configuration: FeishuWorkflowShareConfiguration }>(
    "/api/local/feishu/workflow/share/export",
  );
  return data.configuration;
}

export async function importFeishuWorkflowShare(
  configuration: FeishuWorkflowShareConfiguration,
  dryRun = false,
): Promise<FeishuWorkflowShareResult> {
  return request<FeishuWorkflowShareResult>("/api/local/feishu/workflow/share/import", {
    method: "POST",
    body: JSON.stringify({ configuration, dryRun }),
  });
}

export async function exportFeishuSubjectWorkflowShare(subjectKey: string, packageAlias: string): Promise<FeishuSubjectWorkflowShareConfiguration> {
  const query = new URLSearchParams({ subjectKey, packageAlias });
  const data = await request<{ configuration: FeishuSubjectWorkflowShareConfiguration }>(
    `/api/local/feishu/workflow/subject-share/export?${query}`,
  );
  return data.configuration;
}

export function importFeishuSubjectWorkflowShare(input: FeishuSubjectWorkflowShareInput): Promise<FeishuSubjectWorkflowShareResult> {
  return request<FeishuSubjectWorkflowShareResult>("/api/local/feishu/workflow/subject-share/import", {
    method: "POST", body: JSON.stringify(input),
  });
}

export async function getUnifiedWorkflowViews(
  subjectKey: string,
  signal?: AbortSignal,
): Promise<UnifiedWorkflowViewsState> {
  const data = await request<{ state: UnifiedWorkflowViewsState }>(
    `/api/local/feishu/workflow/views?subjectKey=${encodeURIComponent(subjectKey)}`,
    { signal },
  );
  return data.state;
}

export async function getUnifiedWorkflowStageDisplays(
  subjectKey: string,
  signal?: AbortSignal,
): Promise<StageDisplayOverride[]> {
  const data = await request<{ overrides: StageDisplayOverride[] }>(
    `/api/local/feishu/workflow/stage-displays?subjectKey=${encodeURIComponent(subjectKey)}`,
    { signal },
  );
  return data.overrides;
}

export async function saveUnifiedWorkflowStageDisplay(
  subjectKey: string,
  stageId: UnifiedWorkflowStage,
  input: {
    revision: number;
    zhName?: string | null;
    enName?: string | null;
    zhDescription?: string | null;
    enDescription?: string | null;
  },
): Promise<StageDisplayOverride[]> {
  const data = await request<{ overrides: StageDisplayOverride[] }>(
    `/api/local/feishu/workflow/stage-displays/${encodeURIComponent(stageId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ subjectKey, ...input }),
    },
  );
  return data.overrides;
}

export async function createUnifiedWorkflowView(
  input: CreateUnifiedWorkflowViewInput,
): Promise<UnifiedWorkflowViewsState> {
  const data = await request<{ state: UnifiedWorkflowViewsState }>(
    "/api/local/feishu/workflow/views",
    { method: "POST", body: JSON.stringify(input) },
  );
  return data.state;
}

export async function updateUnifiedWorkflowView(
  viewId: string,
  input: UpdateUnifiedWorkflowViewInput,
): Promise<UnifiedWorkflowViewsState> {
  const data = await request<{ state: UnifiedWorkflowViewsState }>(
    `/api/local/feishu/workflow/views/${encodeURIComponent(viewId)}`,
    { method: "PATCH", body: JSON.stringify(input) },
  );
  return data.state;
}

export async function deleteUnifiedWorkflowView(
  viewId: string,
  subjectKey: string,
  stateRevision: number,
): Promise<UnifiedWorkflowViewsState> {
  const data = await request<{ state: UnifiedWorkflowViewsState }>(
    `/api/local/feishu/workflow/views/${encodeURIComponent(viewId)}`,
    { method: "DELETE", body: JSON.stringify({ subjectKey, stateRevision }) },
  );
  return data.state;
}

export async function startTaskWithCodex(task: Task): Promise<{
  task: Task;
  thread: AiChatThread;
  run: AiChatRun;
}> {
  return request<{
    task: Task;
    thread: AiChatThread;
    run: AiChatRun;
  }>(`/api/tasks/${encodeURIComponent(task.id)}/start-ai`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export async function executeTaskWithCodex(
  task: Task,
  trigger: "manual" | "move" | "automatic" = "manual",
): Promise<{
  task: Task;
  thread: AiChatThread;
  run: AiChatRun;
  execution?: {
    executionId: string;
    leaseId: string;
    state: string;
    trigger: string;
    mode: string;
    concurrencyGroup: string;
    resourceGroups: string[];
  };
}> {
  return request<{
    task: Task;
    thread: AiChatThread;
    run: AiChatRun;
    execution?: {
      executionId: string;
      leaseId: string;
      state: string;
      trigger: string;
      mode: string;
      concurrencyGroup: string;
      resourceGroups: string[];
    };
  }>(`/api/local/tasks/${encodeURIComponent(task.id)}/execute`, {
    method: "POST",
    body: JSON.stringify({ trigger }),
  });
}

export async function moveTask(
  task: Task,
  status: TaskStatus,
  sortOrder?: number,
  threadBinding?: CodexThreadBinding | null,
  threadId?: string,
): Promise<Task> {
  const data = await request<{ task: Task }>(
    `/api/tasks/${encodeURIComponent(task.id)}/move`,
    {
      method: "POST",
      body: JSON.stringify({
        version: task.version,
        status,
        ...(sortOrder === undefined ? {} : { sortOrder }),
        ...(threadBinding === undefined ? {} : { threadBinding }),
        ...(threadId ? { threadId } : {}),
      }),
    },
  );
  return data.task;
}

export async function archiveTask(task: Task, threadId?: string): Promise<Task> {
  const data = await request<{ task: Task }>(
    `/api/tasks/${encodeURIComponent(task.id)}/archive`,
    {
      method: "POST",
      body: JSON.stringify({ version: task.version, ...(threadId ? { threadId } : {}) }),
    },
  );
  return data.task;
}

export async function restoreTask(task: Task, threadId?: string): Promise<Task> {
  const data = await request<{ task: Task }>(
    `/api/tasks/${encodeURIComponent(task.id)}/restore`,
    {
      method: "POST",
      body: JSON.stringify({ version: task.version, ...(threadId ? { threadId } : {}) }),
    },
  );
  return data.task;
}

export async function deleteArchivedTask(task: Task): Promise<void> {
  await request(`/api/tasks/${encodeURIComponent(task.id)}`, {
    method: "DELETE",
    body: JSON.stringify({ version: task.version }),
  });
}

export async function addTaskRelation(
  task: Task,
  type: IssueRelationType,
  relatedTaskId: string,
  threadId?: string,
  origin?: IssueRelationOrigin,
): Promise<{ task: Task; relatedTask: Task }> {
  return request<{ task: Task; relatedTask: Task }>(
    `/api/tasks/${encodeURIComponent(task.id)}/relations/${type}/${encodeURIComponent(relatedTaskId)}`,
    {
      method: "POST",
      body: JSON.stringify({
        version: task.version,
        ...(origin ? { origin } : {}),
        ...(threadId ? { threadId } : {}),
      }),
    },
  );
}

export async function removeTaskRelation(
  task: Task,
  type: IssueRelationType,
  relatedTaskId: string,
  threadId?: string,
  origin?: IssueRelationOrigin,
): Promise<{ task: Task; relatedTask: Task }> {
  return request<{ task: Task; relatedTask: Task }>(
    `/api/tasks/${encodeURIComponent(task.id)}/relations/${type}/${encodeURIComponent(relatedTaskId)}`,
    {
      method: "DELETE",
      body: JSON.stringify({
        version: task.version,
        ...(origin ? { origin } : {}),
        ...(threadId ? { threadId } : {}),
      }),
    },
  );
}

export async function listComments(taskId: string, signal?: AbortSignal): Promise<Comment[]> {
  const data = await request<{ comments: Comment[] }>(
    `/api/tasks/${encodeURIComponent(taskId)}/comments`,
    { signal },
  );
  return data.comments;
}

export async function listTaskActivities(
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskChangeActivity[]> {
  const data = await request<{ activities: TaskChangeActivity[] }>(
    `/api/tasks/${encodeURIComponent(taskId)}/activities`,
    { signal },
  );
  return data.activities;
}

export async function createComment(
  taskId: string,
  body: string,
  threadId?: string,
  threadBinding?: CodexThreadBinding | null,
): Promise<Comment> {
  const data = await request<{ comment: Comment }>(
    `/api/tasks/${encodeURIComponent(taskId)}/comments`,
    {
      method: "POST",
      body: JSON.stringify({
        body,
        ...(threadId ? { threadId } : {}),
        ...(threadBinding === undefined ? {} : { threadBinding }),
      }),
    },
  );
  return data.comment;
}

export async function updateComment(comment: Comment, body: string, threadId?: string): Promise<Comment> {
  const data = await request<{ comment: Comment }>(
    `/api/comments/${encodeURIComponent(comment.id)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ version: comment.version, body, ...(threadId ? { threadId } : {}) }),
    },
  );
  return data.comment;
}

export async function deleteComment(comment: Comment, threadId?: string): Promise<void> {
  await request(`/api/comments/${encodeURIComponent(comment.id)}`, {
    method: "DELETE",
    body: JSON.stringify({ version: comment.version, ...(threadId ? { threadId } : {}) }),
  });
}

export async function listAttachments(taskId: string, signal?: AbortSignal): Promise<Attachment[]> {
  const data = await request<{ attachments: Attachment[] }>(
    `/api/tasks/${encodeURIComponent(taskId)}/attachments`,
    { signal },
  );
  return data.attachments;
}

export async function listTaskArtifacts(taskId: string, signal?: AbortSignal): Promise<TaskArtifact[]> {
  const data = await request<{ artifacts: TaskArtifact[] }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/artifacts`,
    { signal },
  );
  return data.artifacts;
}

export async function uploadTaskArtifact(
  taskId: string,
  file: File,
): Promise<{
  artifact: TaskArtifact;
  task: Task;
  upload?: ArtifactUpload;
  uploadEnqueueError?: { code: string; message: string };
}> {
  return request<{
    artifact: TaskArtifact;
    task: Task;
    upload?: ArtifactUpload;
    uploadEnqueueError?: { code: string; message: string };
  }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/artifacts`,
    {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/zip",
        "X-Taskboard-Filename": encodeURIComponent(file.name),
      },
      body: file,
    },
  );
}

export async function deleteTaskArtifact(artifactId: string): Promise<void> {
  await request(`/api/local/artifacts/${encodeURIComponent(artifactId)}`, {
    method: "DELETE",
  });
}

export function artifactDownloadUrl(artifactId: string): string {
  return `api/local/artifacts/${encodeURIComponent(artifactId)}/download`;
}

export async function listTaskArtifactUploads(
  taskId: string,
  signal?: AbortSignal,
): Promise<ArtifactUpload[]> {
  const data = await request<{ uploads: ArtifactUpload[] }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/upload`,
    { signal },
  );
  return data.uploads;
}

export async function listArtifactUploads(
  projectId: string,
  signal?: AbortSignal,
): Promise<ArtifactUploadListItem[]> {
  const params = new URLSearchParams({ projectId });
  const data = await request<{ items: ArtifactUploadListItem[] }>(
    `/api/local/artifact-uploads?${params}`,
    { signal },
  );
  return data.items;
}

export async function listTaskArtifactSummaries(
  projectId: string,
  signal?: AbortSignal,
): Promise<TaskArtifactSummary[]> {
  const params = new URLSearchParams({ projectId });
  const data = await request<{ summaries: TaskArtifactSummary[] }>(
    `/api/local/task-artifact-summaries?${params}`,
    { signal },
  );
  return data.summaries;
}

export async function enqueueTaskArtifactUpload(
  taskId: string,
  artifactId: string,
): Promise<ArtifactUpload> {
  const data = await request<{ upload: ArtifactUpload }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/upload-queue`,
    { method: "POST", body: JSON.stringify({ artifactId }) },
  );
  return data.upload;
}

export async function retryTaskArtifactUpload(
  taskId: string,
  uploadId: string,
): Promise<ArtifactUpload> {
  const data = await request<{ upload: ArtifactUpload }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/upload/retry`,
    { method: "POST", body: JSON.stringify({ uploadId }) },
  );
  return data.upload;
}

export async function getTaskAutoCutRuns(
  taskId: string,
  signal?: AbortSignal,
): Promise<FeishuAutoCutRun[]> {
  const data = await request<{ runs: FeishuAutoCutRun[] }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/autocut-runs`,
    { signal },
  );
  return data.runs;
}

export function getPackageWorkflowBoard(subjectKey: string, packageAlias: string, signal?: AbortSignal): Promise<import("./types").PackageBoardResponse> {
  return request(`/api/local/feishu/package-board?${new URLSearchParams({subjectKey,packageAlias})}`, {signal});
}

export function getVmOverview(projectId: string | null | string[], signal?: AbortSignal): Promise<import("./types").VmOverview> {
  const query = projectId === null
    ? ""
    : Array.isArray(projectId)
      ? `?${new URLSearchParams({ projectIds: projectId.join(",") })}`
      : `?${new URLSearchParams({ projectId })}`;
  return request(`/api/local/feishu/vm-overview${query}`, { signal });
}

export function savePackageWorkflowBoard(settings: import("./types").PackageBoardSettings): Promise<{settings: import("./types").PackageBoardSettings}> {
  const {subjectKey,packageAlias,revision,views,activeViewId,defaultViewId,stageDisplays}=settings;
  return request("/api/local/feishu/package-board", {method:"PATCH",body:JSON.stringify({subjectKey,packageAlias,revision,views,activeViewId,defaultViewId,stageDisplays})});
}

export async function getTaskVmPmoRun(
  taskId: string,
  signal?: AbortSignal,
): Promise<VmPmoRunSummary | null> {
  const data = await request<{ run: VmPmoRunSummary | null }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-run`,
    { signal },
  );
  return data.run;
}

export async function getTaskVmPmoAiTranscript(
  taskId: string,
  signal?: AbortSignal,
): Promise<VmPmoAiSession[]> {
  const data = await request<{ runId: string | null; sessions: VmPmoAiSession[] }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-ai-transcript`,
    { signal },
  );
  return data.sessions;
}

export async function retryTaskVmPmoPlan(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-run`,
    { method: "POST", body: JSON.stringify({ version,
      runConsent: { allowVideoAudioAsr: true, allowConfiguredLocalOutput: true } }) },
  );
  return data.run;
}

export async function retryTaskVmPmoAiIntent(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-ai-intent-retry`,
    { method: "POST", body: JSON.stringify({ version,
      runConsent: { allowAiSession: true, allowLocalPlanning: true } }) },
  );
  return data.run;
}

export async function retryTaskVmPmoQa(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-qa-retry`,
    { method: "POST", body: JSON.stringify({ version,
      runConsent: { allowVideoAudioAsr: true, allowLocalQaOutput: true } }) },
  );
  return data.run;
}

/** Step 6 rerun: the same plan and MP4, a fresh AI reading of the exported frames. */
export async function retryTaskVmPmoQaReview(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-qa-review-retry`,
    { method: "POST", body: JSON.stringify({ version,
      runConsent: { allowAiSession: true } }) },
  );
  return data.run;
}

export async function retryTaskVmPmoWriteback(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-writeback-retry`,
    { method: "POST", body: JSON.stringify({ version }) },
  );
  return data.run;
}

// 重新校验已保存的规划，不重新规划、不重新识别。
export async function retryTaskVmPmoResumeSource(taskId: string, version: number): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(`/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-resume-source`,
    { method: "POST", headers: { "X-Taskboard-Client": "web" }, body: JSON.stringify({ version }) });
  return data.run;
}

export async function retryTaskVmPmoPlanValidation(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-plan-validation-retry`,
    { method: "POST", body: JSON.stringify({ version }) },
  );
  return data.run;
}

// 渲染启动失败后，用原规划重新渲染一次。是否真正开始受本机自动剪辑开关约束，由服务端判定。
export async function retryTaskVmPmoRender(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-render-retry`,
    { method: "POST", body: JSON.stringify({ version }) },
  );
  return data.run;
}

/** Rerun the stage that hit its step timeout, from the same frozen input/plan. */
export async function retryTaskVmPmoStepTimeout(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-step-timeout-retry`,
    { method: "POST", body: JSON.stringify({ version }) },
  );
  return data.run;
}

// 申请人变更后重新排队审批，不领取旧申请的素材。
export async function retryTaskVmPmoApproval(
  taskId: string,
  version: number,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-approval-retry`,
    { method: "POST", body: JSON.stringify({ version }) },
  );
  return data.run;
}

export interface VmPmoManualRevisionInput {
  sourceSha256: string;
  note: string;
  clips: Array<{ startMs: number; endMs: number }>;
}

// 人工修改方案：方案绑定原视频校验值，对不上由服务端拒绝。
export async function retryTaskVmPmoManualRevision(
  taskId: string,
  version: number,
  manualRevision: VmPmoManualRevisionInput,
): Promise<VmPmoRunSummary> {
  const data = await request<{ run: VmPmoRunSummary }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/vm-pmo-manual-revision`,
    { method: "POST", body: JSON.stringify({ version,
      runConsent: { allowSourceVideo: true, allowLocalPlanning: true }, manualRevision }) },
  );
  return data.run;
}

export async function rerunTaskAutoCutCurrent(
  taskId: string,
  version: number,
  runConsent: AutoCutRunConsent,
): Promise<{ task: Task }> {
  return request<{ task: Task }>(`/api/local/tasks/${encodeURIComponent(taskId)}/autocut-rerun-current`, {
    method: "POST", body: JSON.stringify({ version, runConsent }),
  });
}

export async function uploadAttachment(
  taskId: string,
  file: File,
  kind: Attachment["kind"],
): Promise<Attachment> {
  const data = await request<{ attachment: Attachment }>(
    `/api/tasks/${encodeURIComponent(taskId)}/attachments`,
    {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-Taskboard-Filename": encodeURIComponent(file.name),
        "X-Taskboard-Attachment-Kind": kind,
      },
      body: file,
    },
  );
  return data.attachment;
}

export async function uploadCommentAttachment(
  commentId: string,
  file: File,
  kind: Attachment["kind"],
): Promise<Attachment> {
  const data = await request<{ attachment: Attachment }>(
    `/api/comments/${encodeURIComponent(commentId)}/attachments`,
    {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-Taskboard-Filename": encodeURIComponent(file.name),
        "X-Taskboard-Attachment-Kind": kind,
      },
      body: file,
    },
  );
  return data.attachment;
}

export async function deleteAttachment(attachment: Attachment): Promise<void> {
  await request(`/api/attachments/${encodeURIComponent(attachment.id)}`, {
    method: "DELETE",
  });
}

export function attachmentContentUrl(attachment: { id: string }): string {
  return `api/attachments/${encodeURIComponent(attachment.id)}/content`;
}

export function attachmentDownloadUrl(attachment: Attachment): string {
  return `api/attachments/${encodeURIComponent(attachment.id)}/download`;
}

export function resolvePersistedAttachmentUrl(value: string): string {
  if (/^\/?api\/attachments\/[^/?#]+\/content$/.test(value)) {
    return resolveTaskboardUrl(value);
  }
  try {
    const url = new URL(value);
    const match = url.pathname.match(/\/api\/attachments\/([^/]+)\/content$/);
    if (url.protocol === "http:" && url.hostname === "127.0.0.1" && match) {
      return resolveTaskboardUrl(`/api/attachments/${match[1]}/content`);
    }
  } catch {
    return value;
  }
  return value;
}

export interface TaskCourseBinding {
  bindingId: string;
  courseName: string;
  actualRoot: string;
  coursePath: string;
  currentRoot: string | null;
  rebindable: boolean;
  blocker: string | null;
}

export async function getTaskCourseBinding(taskId: string, signal?: AbortSignal): Promise<TaskCourseBinding> {
  const data = await request<{ courseBinding: TaskCourseBinding }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/course-binding`,
    { signal, headers: { "X-Taskboard-Client": "web" } },
  );
  return data.courseBinding;
}

export async function rebindTaskCourseBinding(
  taskId: string,
  version: number,
  expectedActualRoot: string,
): Promise<{ courseBinding: TaskCourseBinding; uploads: ArtifactUpload[] }> {
  return request<{ courseBinding: TaskCourseBinding; uploads: ArtifactUpload[] }>(
    `/api/local/tasks/${encodeURIComponent(taskId)}/course-binding/rebind`,
    {
      method: "POST",
      headers: { "X-Taskboard-Client": "web" },
      body: JSON.stringify({ version, expectedActualRoot }),
    },
  );
}
