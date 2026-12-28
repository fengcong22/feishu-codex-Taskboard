import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import * as api from "./api";
import type { FeishuWorkflowPanelProps } from "./components/FeishuWorkflowPanel";
import { LocalSettingsDialog } from "./components/LocalSettingsDialog";
import { TaskboardLanguageProvider } from "./i18n";
import { startAutomaticExecutionTestServer } from "../test/automatic-execution-server.mjs";
import type { FeishuBaseCatalog, FeishuSubjectConfig, Project, Task } from "./types";

const realFetch = globalThis.fetch;
type RecoverableWorkflowPanelProps = FeishuWorkflowPanelProps & {
  onError?: (message: string, context?: string) => void;
  onErrorClear?: (message?: string, context?: string) => void;
};
let workflowPanelCallbacks: RecoverableWorkflowPanelProps;
let packageManagerCallbacks: { onError?: (message: string) => void; vmDownloadsRequest?: number };
let vmStatusMenuCallbacks: { onOpenQueue: () => void };

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  listProjects: vi.fn(),
  getTaskboardMetadata: vi.fn(),
  getAutomaticExecutionSettings: vi.fn(),
  updateAutomaticExecutionSettings: vi.fn(),
  getAiProviders: vi.fn(),
  getLocalAccounts: vi.fn(),
  getLarkProfiles: vi.fn(),
  listDeviceWorkspaces: vi.fn(),
  getBoardStageLabels: vi.fn(),
  getJiraConnection: vi.fn(),
  listTasks: vi.fn(),
  listArchivedTasks: vi.fn(),
  archiveTask: vi.fn(),
  deleteArchivedTask: vi.fn(),
  listFeishuPackages: vi.fn(),
  getPackageWorkflowBoard: vi.fn(),
  listArtifactUploads: vi.fn(),
  listTaskArtifactSummaries: vi.fn(),
  getWorkflowWorkspace: vi.fn(),
  listFeishuWorkflowCatalog: vi.fn(),
  getFeishuBaseSubscription: vi.fn(),
  subscribeFeishuBase: vi.fn(),
  unsubscribeFeishuBase: vi.fn(),
  getUnifiedWorkflowViews: vi.fn(),
  getUnifiedWorkflowStageDisplays: vi.fn(),
  listDevelopmentContexts: vi.fn(),
  getVmOverview: vi.fn(),
  getProjectSummary: vi.fn(),
  listAiChatThreads: vi.fn(),
}));

// Keep browser preferences isolated from the server-backed storage adapter.
vi.mock("./storage", () => ({
  PROJECT_BOARD_DISPLAY_SETTINGS_KEY_PREFIX: "taskboard.project-board-display-settings.v3.",
  projectBoardDisplaySettingsStorageEntries: () => [],
  refreshProjectBoardDisplaySettingsStorage: async () => {},
  taskboardStorage: {
    getItem: (key: string) => window.localStorage.getItem(key),
    setItem: (key: string, value: string) => window.localStorage.setItem(key, value),
    removeItem: (key: string) => window.localStorage.removeItem(key),
  },
}));

// The destination page is unrelated to project selection; navigation, App state,
// UnifiedWorkflowBoard and TaskCard remain real throughout these regressions.
vi.mock("./components/FeishuPackageManager", () => ({
  FeishuPackageManager: (props: { onError?: (message: string) => void; vmDownloadsRequest?: number }) => {
    packageManagerCallbacks = props;
    return <div role="region" aria-label="Package manager" />;
  },
}));

vi.mock("./components/VmStatusMenu", () => ({
  VmStatusMenu: (props: { onOpenQueue: () => void }) => {
    vmStatusMenuCallbacks = props;
    return <button type="button" aria-label="Open full VM queue" onClick={props.onOpenQueue}>VM status</button>;
  },
}));

vi.mock("./components/FeishuWorkflowPanel", () => ({
  FeishuWorkflowPanel: (props: RecoverableWorkflowPanelProps) => {
    workflowPanelCallbacks = props;
    const { selectedSubjectKey, onSelectSubject, onOpenLocalSettings, allowAutomaticExecution, onDirtyChange } = props;
    return (
    <div role="region" aria-label="Subject configuration">
      <button type="button" onClick={() => onSelectSubject(selectedSubjectKey!, true)}>
        Return to subject board
      </button>
      <button type="button" onClick={onOpenLocalSettings}>Open local settings</button>
      <button type="button" onClick={() => onDirtyChange?.(true)}>Edit configuration draft</button>
      <button type="button" onClick={() => onSelectSubject("second", false)}>Configure second subject</button>
      <span>Editing subject: {selectedSubjectKey}</span>
      <span>Machine automatic editing: {String(allowAutomaticExecution)}</span>
    </div>
    );
  },
}));

vi.mock("./components/UnifiedWorkflowStageSettings", () => ({
  UnifiedWorkflowStageSettings: () => <div role="region" aria-label="Stage display settings" />,
}));

// Detail content is passive here; App still owns opening, Escape and URL state.
vi.mock("./components/TaskDetail", () => ({
  TaskDetail: ({ task }: { task: Task }) => <section aria-label={`${task.identifier} issue details`} />,
}));

const NOW = "2026-09-15T03:00:00.000Z";
let eventSources: EventTarget[] = [];

function subject(key: string, tableName: string): FeishuSubjectConfig {
  return {
    subjectKey: key,
    baseToken: "base-navigation-test",
    baseName: "Navigation test Base",
    tableId: `table-${key}`,
    tableName,
    projectId: `project-${key}`,
    displayEnabled: true,
    lifecycle: "enabled",
    configVersion: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

const FIRST_SUBJECT = subject("first", "First subject");
const SECOND_SUBJECT = subject("second", "Second subject");
const SUBJECTS = [FIRST_SUBJECT, SECOND_SUBJECT];
const CATALOG: FeishuBaseCatalog[] = [{
  baseToken: FIRST_SUBJECT.baseToken,
  baseName: FIRST_SUBJECT.baseName,
  sourceUrlLabel: null,
  metadataRefreshedAt: null,
  subjects: SUBJECTS,
  createdAt: NOW,
  updatedAt: NOW,
}];
const PROJECTS: Project[] = SUBJECTS.map((entry) => ({
  id: entry.projectId,
  name: entry.tableName,
  workspacePath: null,
  source: "feishu",
  subjectKey: entry.subjectKey,
  labels: [],
  issueCount: 1,
  archivedIssueCount: 0,
  archivedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
}));

function task(entry: FeishuSubjectConfig): Task {
  return {
    id: `task-${entry.subjectKey}`,
    identifier: `NAV-${entry.subjectKey}`,
    projectId: entry.projectId,
    title: `${entry.tableName} task card`,
    description: "",
    status: "todo",
    priority: "none",
    labels: [],
    sortOrder: 0,
    threadId: null,
    threadBinding: null,
    legacyLocalThreadId: null,
    conversationRefs: [],
    participants: [],
    previewImage: null,
    activityKey: `activity-${entry.subjectKey}`,
    activityUpdatedAt: NOW,
    creatorType: "user",
    creatorId: "test-user",
    creatorName: "Test user",
    creatorAvatarUrl: null,
    assignee: { type: "user", id: "test-user", name: "Test user", avatarUrl: null },
    workflowId: null,
    developmentContext: null,
    startDate: null,
    dueDate: null,
    recurrence: null,
    source: "local",
    externalUrl: null,
    archivedAt: null,
    relations: { parent: null, subIssues: [], blockedBy: [], blocks: [], related: [] },
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    feishuOrigin: {
      version: 1,
      source: "feishu-base",
      eventId: `event-${entry.subjectKey}`,
      baseToken: entry.baseToken,
      tableId: entry.tableId,
      recordId: `record-${entry.subjectKey}`,
      subjectKey: entry.subjectKey,
      stageId: "initial",
      executionMode: "manual",
    },
  };
}

const FIRST_TASK = task(FIRST_SUBJECT);
const SECOND_TASK = task(SECOND_SUBJECT);

function completedVmTask() {
  const template = { id: "vm_pmo_review_video", version: 1 } as const;
  const completed = {
    ...FIRST_TASK,
    status: "in_review",
    feishuOrigin: { ...FIRST_TASK.feishuOrigin!, packageAlias: "slicing" },
    feishuPackageSnapshot: { workflowTemplate: template },
  } as Task;
  vi.mocked(api.listTasks).mockResolvedValue([completed]);
  vi.mocked(api.listFeishuPackages).mockResolvedValue([
    { alias: "slicing", name: "Auto-cut-slicing", workflowTemplate: template },
  ] as Awaited<ReturnType<typeof api.listFeishuPackages>>);
  vi.mocked(api.getPackageWorkflowBoard).mockResolvedValue({
    settings: {
      subjectKey: FIRST_SUBJECT.subjectKey, packageAlias: "slicing", workflowTemplate: template,
      revision: 1, activeViewId: "all", defaultViewId: "all", stageDisplays: [],
      views: [{ id: "all", name: "All stages", isSystem: true, stageIds: ["completed"] }],
    },
    status: {
      subjectKey: FIRST_SUBJECT.subjectKey, packageAlias: "slicing",
      tasks: [{
        taskId: completed.id, runId: "vm-run", state: "completed", approvalStatus: "ready",
        errorCode: null, updatedAt: NOW, writeback: { processing: null, completed: null },
        archive: { state: "published", sourceRunId: "vm-run", errorCode: null },
      }],
    },
  });
  return completed;
}

function mockSlicingBoard(subjectKey = FIRST_SUBJECT.subjectKey) {
  const template = { id: "vm_pmo_review_video", version: 1 } as const;
  const empty = {
    settings: {
      subjectKey, packageAlias: "slicing", workflowTemplate: template, revision: 1,
      activeViewId: "all", defaultViewId: "all", stageDisplays: [],
      views: [{ id: "all", name: "All stages", isSystem: true, stageIds: ["needs_attention"] }],
    },
    status: { subjectKey, packageAlias: "slicing", tasks: [] },
  };
  vi.mocked(api.listFeishuPackages).mockResolvedValue([
    { alias: "slicing", name: "Auto-cut-slicing", state: "enabled", workflowTemplate: template },
  ] as Awaited<ReturnType<typeof api.listFeishuPackages>>);
  const board = empty as unknown as Awaited<ReturnType<typeof api.getPackageWorkflowBoard>>;
  vi.mocked(api.getPackageWorkflowBoard).mockResolvedValue(board);
}

function vmOverview(): Awaited<ReturnType<typeof api.getVmOverview>> {
  return {
    projectId: FIRST_SUBJECT.projectId, generatedAt: NOW,
    slot: { activeCount: 0, pendingCount: 0, maxConcurrent: 2, groupName: "editing" },
    kpis: {
      editing: 0, waitingApproval: 0, oldestApprovalWaitMs: null, needsAttention: 0,
      deliveredLast7Days: 0, publishedLast7Days: 0, firstPassRate: null, activeRuns: 0,
    },
    attention: [], funnel: [], failures: [], rounds: { one: 0, two: 0, threeOrMore: 0 },
    durations: {
      plan: { median: null, p90: null, samples: 0 },
      render: { median: null, p90: null, samples: 0 },
      delivery: { median: null, p90: null, samples: 0 },
    },
    writebackDeadLetters: 0, archiveFailures: 0,
    linkHealth: {
      bridge: {
        state: "up", checkedAt: NOW, ageMs: 1_000, stale: false, detail: null,
        listener: { state: "sdk_managed", lastEventAt: null, lastError: null },
        queue: { pending: 0, processing: 0, retryWait: 0, deadLetter: 0 },
      },
      vmSession: null,
      automaticExecution: { enabled: true, version: 1 },
      intervalMs: 30_000,
    },
  } as Awaited<ReturnType<typeof api.getVmOverview>>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function subjectButton(entry: FeishuSubjectConfig) {
  return screen.getByTitle(`${entry.tableName} · Enabled`);
}

function openFirstSubjectConfiguration() {
  fireEvent.click(screen.getByRole("button", { name: "Manage First subject" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Configure" }));
  expect(screen.getByRole("region", { name: "Subject configuration" })).toBeTruthy();
}

async function renderFirstSubject() {
  render(<App />);
  await waitFor(() => expect(subjectButton(FIRST_SUBJECT).getAttribute("aria-current")).toBe("page"));
  // Let catalog initialization settle before exercising an already-selected scope.
  await act(async () => {});
}

function sidebarPointer(target: Element | Window, type: string, clientX: number, pointerId = 1) {
  const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 });
  Object.defineProperties(event, { pointerId: { value: pointerId }, isPrimary: { value: true } });
  fireEvent(target, event);
}

describe("App project navigation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, "", `/?project=${FIRST_SUBJECT.projectId}&lang=en`);
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    eventSources = [];
    vi.stubGlobal("EventSource", class extends EventTarget {
      constructor() { super(); eventSources.push(this); }
      close() {}
    });
    // No test is allowed to reach the running Bridge or Taskboard services.
    vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected backend request"); }));

    vi.mocked(api.listProjects).mockResolvedValue(PROJECTS);
    vi.mocked(api.getTaskboardMetadata).mockResolvedValue({ capabilities: { localAiChat: false, automaticExecution: false } });
    vi.mocked(api.getAutomaticExecutionSettings).mockResolvedValue({ enabled: false, version: 1 });
    vi.mocked(api.updateAutomaticExecutionSettings).mockResolvedValue({ enabled: true, version: 2 });
    vi.mocked(api.getAiProviders).mockResolvedValue({ available: true, version: 0, activeId: null, profiles: [],
      codex: { providerId: null, name: null, baseUrl: null, wireApi: null, model: null, managedByTaskboard: false } });
    // The settings dialog also lists bound accounts; tests never bind one or add profiles.
    vi.mocked(api.getLarkProfiles).mockResolvedValue({ ok: true, profiles: [], active: null });
    vi.mocked(api.getLocalAccounts).mockResolvedValue({
      feishu: { available: true, saved: false, appId: null, updatedAt: null, matchesLark: false },
      lark: { available: true, loggedIn: false },
      volc: { available: true, configured: false },
    });
    vi.mocked(api.listDeviceWorkspaces).mockResolvedValue({});
    const labels = {
      backlog: "Backlog", todo: "Ready", queued: "Queued", in_progress: "Processing",
      in_review: "Review", blocked: "Blocked", done: "Done", canceled: "Canceled",
    };
    vi.mocked(api.getBoardStageLabels).mockResolvedValue({ version: 1, labels: { zh: labels, en: labels } });
    vi.mocked(api.getJiraConnection).mockResolvedValue({
      configured: false, baseUrl: null, username: null, displayName: null,
      projects: [], projectId: "jira", lastSyncedAt: null, insecureHttp: false,
    });
    vi.mocked(api.listTasks).mockImplementation(async (projectId) => (
      [FIRST_TASK, SECOND_TASK].filter((entry) => entry.projectId === projectId)
    ));
    vi.mocked(api.listArchivedTasks).mockResolvedValue([]);
    vi.mocked(api.listFeishuPackages).mockResolvedValue([]);
    vi.mocked(api.listArtifactUploads).mockResolvedValue([]);
    vi.mocked(api.listTaskArtifactSummaries).mockResolvedValue([]);
    vi.mocked(api.getWorkflowWorkspace).mockImplementation(async (projectId) => ({
      projectId, workspace: null, version: 1, updatedAt: NOW,
    }));
    vi.mocked(api.listFeishuWorkflowCatalog).mockResolvedValue(CATALOG);
    vi.mocked(api.getFeishuBaseSubscription).mockResolvedValue({ subscribed: false });
    vi.mocked(api.subscribeFeishuBase).mockResolvedValue({ subscribed: true });
    vi.mocked(api.unsubscribeFeishuBase).mockResolvedValue({ subscribed: false });
    vi.mocked(api.getUnifiedWorkflowViews).mockImplementation(async (subjectKey) => ({
      schemaVersion: 1, subjectKey, revision: 1, defaultViewId: "all", activeViewId: "all",
      views: [{
        id: "all", subjectKey, name: "All stages", stageIds: ["todo", "in_progress"],
        isSystem: true, revision: 1, createdAt: NOW, updatedAt: NOW,
      }],
      readOnly: false,
    }));
    vi.mocked(api.getUnifiedWorkflowStageDisplays).mockResolvedValue([]);
    vi.mocked(api.listDevelopmentContexts).mockResolvedValue({ workspacePath: null, contexts: [] });
    vi.mocked(api.getVmOverview).mockResolvedValue(vmOverview());
    vi.mocked(api.getProjectSummary).mockRejectedValue(new Error("No summary in tests"));
  });

  afterEach(() => {
    cleanup();
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("resizes the navigation sidebar by dragging its edge and restores the width after reload", async () => {
    vi.stubGlobal("innerWidth", 1280);
    const first = render(<App />);
    await waitFor(() => expect(subjectButton(FIRST_SUBJECT)).toBeTruthy());
    const handle = screen.getByRole("separator", { name: "Resize navigation sidebar" });
    expect(handle.getAttribute("aria-valuenow")).toBe("220");
    Object.assign(handle, {
      setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn(),
    });
    sidebarPointer(handle, "pointerdown", 220);
    sidebarPointer(window, "pointermove", 340);
    expect(handle.getAttribute("aria-valuenow")).toBe("340");
    expect((document.querySelector(".app-shell") as HTMLElement).style.getPropertyValue("--taskboard-sidebar-width")).toBe("340px");
    expect(window.localStorage.getItem("taskboard.sidebar-layout.v1")).toBeNull();
    sidebarPointer(window, "pointerup", 340);
    first.unmount();
    render(<App />);
    await waitFor(() => expect(subjectButton(FIRST_SUBJECT)).toBeTruthy());
    expect(screen.getByRole("separator", { name: "Resize navigation sidebar" }).getAttribute("aria-valuenow")).toBe("340");
  });

  it("cancels an unfinished sidebar drag without saving a different width", async () => {
    vi.stubGlobal("innerWidth", 1280);
    await renderFirstSubject();
    fireEvent.click(await screen.findByRole("button", { name: `Open ${FIRST_TASK.identifier}: ${FIRST_TASK.title}` }));
    expect(screen.getByRole("region", { name: `${FIRST_TASK.identifier} issue details` })).toBeTruthy();
    const handle = screen.getByRole("separator", { name: "Resize navigation sidebar" });
    Object.assign(handle, {
      setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn(),
    });
    sidebarPointer(handle, "pointerdown", 220);
    sidebarPointer(window, "pointermove", 400);
    fireEvent.keyDown(handle, { key: "Escape" });
    expect(handle.getAttribute("aria-valuenow")).toBe("220");
    expect(screen.getByRole("region", { name: `${FIRST_TASK.identifier} issue details` })).toBeTruthy();
    expect(window.localStorage.getItem("taskboard.sidebar-layout.v1")).toBeNull();
    sidebarPointer(window, "pointerup", 400);
    expect(handle.getAttribute("aria-valuenow")).toBe("220");
  });

  it("bounds sidebar keyboard resizing and restores the preference after a narrow viewport", async () => {
    vi.stubGlobal("innerWidth", 1280);
    await renderFirstSubject();
    const handle = screen.getByRole("separator", { name: "Resize navigation sidebar" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(handle.getAttribute("aria-valuenow")).toBe("236");
    fireEvent.keyDown(handle, { key: "End" });
    expect(handle.getAttribute("aria-valuenow")).toBe("480");
    vi.stubGlobal("innerWidth", 900);
    fireEvent(window, new Event("resize"));
    expect(handle.getAttribute("aria-valuenow")).toBe("460");
    vi.stubGlobal("innerWidth", 720);
    fireEvent(window, new Event("resize"));
    expect(screen.queryByRole("separator", { name: "Resize navigation sidebar" })).toBeNull();
    vi.stubGlobal("innerWidth", 1280);
    fireEvent(window, new Event("resize"));
    const restored = screen.getByRole("separator", { name: "Resize navigation sidebar" });
    expect(restored.getAttribute("aria-valuenow")).toBe("480");
    fireEvent.keyDown(restored, { key: "Home" });
    expect(restored.getAttribute("aria-valuenow")).toBe("200");
  });

  it("keeps task cards when returning from Auto-Cut packages to the same sidebar subject", async () => {
    await renderFirstSubject();
    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Auto-Cut packages" }));
    expect(screen.getByRole("region", { name: "Package manager" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Board stage labels" })).toBeNull();
    expect(screen.queryByText(FIRST_TASK.title)).toBeNull();

    fireEvent.click(subjectButton(FIRST_SUBJECT));
    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Package manager" })).toBeNull();
  });

  it("saves the machine switch only after the server confirms and refreshes it when reopened", async () => {
    const saved = deferred<{ enabled: boolean; version: number }>();
    vi.mocked(api.updateAutomaticExecutionSettings).mockReturnValueOnce(saved.promise);
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    const dialog = screen.getByRole("dialog", { name: "Local settings" });
    const toggle = await within(dialog).findByRole("switch", { name: "Automatic execution" });
    await waitFor(() => expect((toggle as HTMLInputElement).disabled).toBe(false));
    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect(within(dialog).queryByText(/all subjects on this device/)).toBeNull();
    expect(within(dialog).queryByText(/Running tasks will continue/)).toBeNull();
    expect(within(dialog).queryByText(/historical tasks/)).toBeNull();
    fireEvent.click(toggle);
    expect(api.updateAutomaticExecutionSettings).toHaveBeenCalledWith({ enabled: true, expectedVersion: 1 });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    expect((toggle as HTMLInputElement).disabled).toBe(true);
    await act(async () => saved.resolve({ enabled: true, version: 2 }));
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    openFirstSubjectConfiguration();
    expect(screen.getByText("Machine automatic editing: true")).toBeTruthy();
    vi.mocked(api.getAutomaticExecutionSettings).mockResolvedValue({ enabled: false, version: 3 });
    fireEvent.click(screen.getByRole("button", { name: "Open local settings" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(false);
  });

  it("opens machine settings from the workspace header with real local server metadata", async () => {
    const server = await startAutomaticExecutionTestServer();
    try {
      const metadata = await realFetch(new URL("api/meta", server.baseUrl)).then(response => response.json());
      // Use the actual HTTP metadata contract; keep unrelated AI network work disabled.
      vi.mocked(api.getTaskboardMetadata).mockResolvedValue({ ...metadata, capabilities: { ...metadata.capabilities, localAiChat: false } });
    } finally {
      await server.close();
    }
    await renderFirstSubject();
    const header = document.querySelector(".workspace-header") as HTMLElement;
    fireEvent.click(within(header).getByRole("button", { name: "Local settings" }));
    expect(await screen.findByRole("dialog", { name: "Local settings" })).toBeTruthy();
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    openFirstSubjectConfiguration();
    fireEvent.click(screen.getByRole("button", { name: "Open local settings" }));
    expect(await screen.findByRole("dialog", { name: "Local settings" })).toBeTruthy();
    await act(async () => {});
  });

  it("opens the full VM queue directly from the workspace header", async () => {
    await renderFirstSubject();
    const header = document.querySelector(".workspace-header") as HTMLElement;
    fireEvent.click(within(header).getByRole("button", { name: "Open full VM queue" }));

    await waitFor(() => expect(packageManagerCallbacks).toBeTruthy());
    expect(screen.getByRole("region", { name: "Package manager" })).toBeTruthy();
    expect(vmStatusMenuCallbacks.onOpenQueue).toBeTypeOf("function");
    expect(packageManagerCallbacks.vmDownloadsRequest).toBe(1);
  });

  it("refreshes after a conflicting update without reporting the attempted change as saved", async () => {
    vi.mocked(api.getAutomaticExecutionSettings)
      .mockResolvedValueOnce({ enabled: false, version: 1 })
      .mockResolvedValue({ enabled: false, version: 3 });
    vi.mocked(api.updateAutomaticExecutionSettings).mockRejectedValueOnce(new api.ApiError(409, {
      error: { code: "VERSION_CONFLICT", message: "Conflict" },
    }));
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("switch"));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "This setting changed elsewhere. The current value has been loaded; review it before trying again.");
    expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("switch"));
    expect(api.updateAutomaticExecutionSettings).toHaveBeenLastCalledWith({ enabled: true, expectedVersion: 3 });
    await act(async () => {});
  });

  it("shows a failed save and keeps the confirmed value", async () => {
    vi.mocked(api.updateAutomaticExecutionSettings).mockRejectedValueOnce(new Error("Service unavailable"));
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("switch"));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Could not save the setting. Service unavailable");
    expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false);
  });

  it("turns the machine switch off and preserves subject navigation", async () => {
    vi.mocked(api.getAutomaticExecutionSettings).mockResolvedValue({ enabled: true, version: 6 });
    vi.mocked(api.updateAutomaticExecutionSettings).mockResolvedValue({ enabled: false, version: 7 });
    await renderFirstSubject();
    screen.getByRole("button", { name: "Local settings" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(false));
    expect(api.updateAutomaticExecutionSettings).toHaveBeenCalledWith({ enabled: false, expectedVersion: 6 });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(subjectButton(FIRST_SUBJECT).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "Local settings" })).toBe(document.activeElement);
  });

  it("keeps the switch disabled after a read error until retry succeeds", async () => {
    vi.mocked(api.getAutomaticExecutionSettings).mockRejectedValueOnce(new Error("Offline"));
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Could not read the setting. Offline");
    expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    expect(api.updateAutomaticExecutionSettings).not.toHaveBeenCalled();
  });

  it("refreshes an open settings dialog after another tab changes the switch", async () => {
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    vi.mocked(api.getAutomaticExecutionSettings).mockResolvedValue({ enabled: true, version: 2 });
    await act(async () => {
      eventSources.at(-1)!.dispatchEvent(new MessageEvent("automatic-execution.updated", { data: "{}" }));
    });
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true));
    expect(api.updateAutomaticExecutionSettings).not.toHaveBeenCalled();
  });

  it("keeps a conflict explanation when a simultaneous server event triggers a refresh", async () => {
    let rejectSave!: (error: Error) => void;
    vi.mocked(api.updateAutomaticExecutionSettings).mockReturnValueOnce(new Promise((_, reject) => { rejectSave = reject; }));
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("switch"));
    await act(async () => {
      eventSources.at(-1)!.dispatchEvent(new MessageEvent("automatic-execution.updated", { data: "{}" }));
    });
    await act(async () => rejectSave(new api.ApiError(409, { error: { code: "VERSION_CONFLICT" } })));
    expect(screen.getByRole("alert").textContent).toContain("changed elsewhere");
    expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(false);
  });

  it("shows the running Taskboard version in the sidebar and local settings", async () => {
    vi.mocked(api.getTaskboardMetadata).mockResolvedValue({
      version: "1.2.3",
      capabilities: { localAiChat: false, automaticExecution: false },
    });
    await renderFirstSubject();
    expect(screen.getByText("v1.2.3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Local settings" }));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    expect(screen.getByRole("dialog").textContent).toContain("1.2.3");
  });

  it("does not expose machine settings in cloud mode", async () => {
    vi.mocked(api.getTaskboardMetadata).mockResolvedValue({ mode: "cloud", capabilities: { localAiChat: false } });
    await renderFirstSubject();
    expect(screen.queryByRole("button", { name: "Local settings" })).toBeNull();
  });

  it("finishes saving when the host changes the interface language", async () => {
    const pending = deferred<{ enabled: boolean; version: number }>();
    vi.mocked(api.updateAutomaticExecutionSettings).mockReturnValueOnce(pending.promise);
    const onSettingsChange = vi.fn();
    const view = (language: "zh" | "en") => <TaskboardLanguageProvider language={language}>
      <LocalSettingsDialog revision={0} onSettingsChange={onSettingsChange} onClose={vi.fn()} />
    </TaskboardLanguageProvider>;
    const { rerender } = render(view("en"));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("switch"));
    rerender(view("zh"));
    vi.mocked(api.getAutomaticExecutionSettings).mockResolvedValue({ enabled: true, version: 2 });
    await act(async () => pending.resolve({ enabled: true, version: 2 }));
    expect((screen.getByRole("switch", { name: "自动执行" }) as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true);
  });

  it("shows the general dashboard and link health for a ZIP package subject", async () => {
    const editing = {
      ...FIRST_TASK,
      status: "in_progress",
      feishuPackageSnapshot: { workflowTemplate: { id: "document_edit_zip", version: 1 } },
    } as Task;
    vi.mocked(api.listTasks).mockResolvedValue([editing]);
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));

    expect(await screen.findByText("Nothing needs attention right now")).toBeTruthy();
    expect(await screen.findByText("Link health")).toBeTruthy();
    expect(screen.queryByText("Pipeline funnel")).toBeNull();
  });

  it("lists a running local package edit on the all-projects dashboard", async () => {
    window.history.replaceState(null, "", "/?project=__all_projects__&lang=en");
    vi.mocked(api.getTaskboardMetadata).mockResolvedValue({ capabilities: { localAiChat: true, automaticExecution: false } });
    const editing = {
      ...FIRST_TASK,
      status: "in_progress",
      threadId: "thread-zip",
      feishuPackageSnapshot: { workflowTemplate: { id: "document_edit_zip", version: 1 } },
    } as Task;
    vi.mocked(api.listTasks).mockResolvedValue([editing]);
    vi.mocked(api.listAiChatThreads).mockResolvedValue([{
      id: "thread-zip", title: editing.title, status: "idle", codexThreadId: null,
      origin: { projectId: editing.projectId, issueId: editing.id, issueIdentifier: editing.identifier },
      model: "local", reasoningEffort: "medium", sandbox: "workspace-write", createdAt: NOW, updatedAt: NOW,
      currentRun: { id: "run-zip", threadId: "thread-zip", status: "running", startedAt: NOW },
    }] as Awaited<ReturnType<typeof api.listAiChatThreads>>);
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Dashboard" }));

    const panel = (await screen.findByText("Active conversations")).closest("section")!;
    expect(await within(panel as HTMLElement).findByText(editing.title)).toBeTruthy();
    expect(api.listAiChatThreads).toHaveBeenCalled();
  });

  it("keeps the VM overview as the dashboard for a VM subject", async () => {
    completedVmTask();
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));

    expect(await screen.findByText("Pipeline funnel")).toBeTruthy();
    expect(screen.queryByText("Active conversations")).toBeNull();
  });

  it("aggregates every subject of the slicing package on one VM dashboard and opens their cards", async () => {
    const template = { id: "vm_pmo_review_video", version: 1 } as const;
    const first = {
      ...FIRST_TASK,
      feishuOrigin: { ...FIRST_TASK.feishuOrigin!, packageAlias: "slicing" },
      feishuPackageSnapshot: { workflowTemplate: template },
    } as Task;
    const second = {
      ...SECOND_TASK,
      feishuOrigin: { ...SECOND_TASK.feishuOrigin!, packageAlias: "slicing" },
      feishuPackageSnapshot: { workflowTemplate: template },
    } as Task;
    vi.mocked(api.listTasks).mockImplementation(async (projectId) => (
      [first, second].filter((entry) => entry.projectId === projectId)
    ));
    vi.mocked(api.getVmOverview).mockResolvedValue({
      ...vmOverview(),
      projectId: null,
      projectIds: [FIRST_SUBJECT.projectId, SECOND_SUBJECT.projectId],
      attention: [{
        taskId: second.id, projectId: second.projectId, title: second.title, subjectKey: SECOND_SUBJECT.subjectKey,
        packageAlias: "slicing", baseToken: SECOND_SUBJECT.baseToken, tableId: SECOND_SUBJECT.tableId,
        recordId: "record-second", stage: "initial", reviewRound: 0, taskStatus: "todo", archived: false,
        createdAt: NOW, runId: "run-second", state: "blocked", column: "needs_attention",
        errorCode: "WORD_ALIGNMENT_UNRESOLVED", reasonCode: "WORD_ALIGNMENT_UNRESOLVED",
        approvalStatus: "ready", waitingForSlot: false, planAttempt: 1, retried: false,
        plannedAt: null, runnerStartedAt: null, completedAt: null, updatedAt: NOW, delivered: false,
        deliveredAt: null, writeback: { processing: null, completed: null }, archive: null,
        materialSource: null, stuckMs: 3_600_000,
      }],
    });
    mockSlicingBoard();
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));

    expect(await screen.findByText("Pipeline funnel")).toBeTruthy();
    await waitFor(() => expect(api.getVmOverview).toHaveBeenCalledWith(
      [FIRST_SUBJECT.projectId, SECOND_SUBJECT.projectId],
      expect.anything(),
    ));
    // The row names its subject, and another subject's card can be opened from here.
    const row = await screen.findByText("Second subject · Word alignment unresolved");
    fireEvent.click(row);
    expect(await screen.findByRole("region", { name: `${second.identifier} issue details` })).toBeTruthy();

    // The detail belongs to the other subject, so Escape returns to the shared dashboard.
    const details = screen.getByRole("region", { name: `${second.identifier} issue details` });
    fireEvent.keyDown(details, { key: "Escape" });
    expect(await screen.findByText("Pipeline funnel")).toBeTruthy();
  });

  it("deletes a stuck VM row from the aggregated dashboard after confirmation", async () => {
    const template = { id: "vm_pmo_review_video", version: 1 } as const;
    const second = {
      ...SECOND_TASK,
      feishuOrigin: { ...SECOND_TASK.feishuOrigin!, packageAlias: "slicing" },
      feishuPackageSnapshot: { workflowTemplate: template },
    } as Task;
    vi.mocked(api.listTasks).mockImplementation(async (projectId) => (
      projectId === second.projectId ? [second] : []
    ));
    vi.mocked(api.getVmOverview).mockResolvedValue({
      ...vmOverview(),
      projectId: null,
      projectIds: [FIRST_SUBJECT.projectId, SECOND_SUBJECT.projectId],
      attention: [{
        taskId: second.id, projectId: second.projectId, title: second.title, subjectKey: SECOND_SUBJECT.subjectKey,
        packageAlias: "slicing", baseToken: SECOND_SUBJECT.baseToken, tableId: SECOND_SUBJECT.tableId,
        recordId: "record-second", stage: "initial", reviewRound: 0, taskStatus: "todo", archived: false,
        createdAt: NOW, runId: "run-second", state: "blocked", column: "needs_attention",
        errorCode: "WORD_ALIGNMENT_UNRESOLVED", reasonCode: "WORD_ALIGNMENT_UNRESOLVED",
        approvalStatus: "ready", waitingForSlot: false, planAttempt: 1, retried: false,
        plannedAt: null, runnerStartedAt: null, completedAt: null, updatedAt: NOW, delivered: false,
        deliveredAt: null, writeback: { processing: null, completed: null }, archive: null,
        materialSource: null, stuckMs: 3_600_000,
      }],
    });
    const archived = { ...second, archivedAt: NOW, version: 2 };
    vi.mocked(api.archiveTask).mockResolvedValue(archived);
    vi.mocked(api.deleteArchivedTask).mockResolvedValue(undefined);
    mockSlicingBoard();
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));

    fireEvent.click(await screen.findByRole("button", { name: `Delete ${second.title} permanently` }));
    const dialog = screen.getByRole("alertdialog");
    expect(api.archiveTask).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.archiveTask).toHaveBeenCalledExactlyOnceWith(second);
    expect(api.deleteArchivedTask).toHaveBeenCalledExactlyOnceWith(archived);
  });

  it("keeps task cards when the current sidebar subject is clicked repeatedly", async () => {
    await renderFirstSubject();
    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();

    fireEvent.click(subjectButton(FIRST_SUBJECT));
    fireEvent.click(subjectButton(FIRST_SUBJECT));

    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();
  });

  it("loads the correct cards when switching to another project and back", async () => {
    await renderFirstSubject();
    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();

    fireEvent.click(subjectButton(SECOND_SUBJECT));
    expect(await screen.findByText(SECOND_TASK.title)).toBeTruthy();
    expect(screen.queryByText(FIRST_TASK.title)).toBeNull();

    fireEvent.click(subjectButton(FIRST_SUBJECT));
    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();
    expect(screen.queryByText(SECOND_TASK.title)).toBeNull();
  });

  it("keeps task cards when returning from the same subject configuration", async () => {
    await renderFirstSubject();
    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();

    openFirstSubjectConfiguration();
    fireEvent.click(screen.getByRole("button", { name: "Return to subject board" }));

    expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Subject configuration" })).toBeNull();
  });

  it("clears a recovered workflow error from the global banner", async () => {
    await renderFirstSubject();
    openFirstSubjectConfiguration();
    act(() => workflowPanelCallbacks.onError?.("Workflow draft needs repair", "profile-a"));
    expect(screen.getByRole("alert").textContent).toContain("Workflow draft needs repair");
    act(() => workflowPanelCallbacks.onErrorClear?.("Workflow draft needs repair", "profile-a"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears the closed configuration error when switching to another board view", async () => {
    await renderFirstSubject();
    openFirstSubjectConfiguration();
    const previousCallbacks = workflowPanelCallbacks;
    act(() => previousCallbacks.onError?.("Closed configuration error", "profile-a"));
    expect(screen.getByRole("alert").textContent).toContain("Closed configuration error");

    fireEvent.click(screen.getByRole("button", { name: "List" }));
    expect(screen.queryByRole("region", { name: "Subject configuration" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => previousCallbacks.onError?.("Late configuration error", "profile-a"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("preserves an unrelated error when closing the same subject configuration", async () => {
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Auto-Cut packages" }));
    const reportUnrelatedError = packageManagerCallbacks.onError;
    fireEvent.click(subjectButton(FIRST_SUBJECT));
    openFirstSubjectConfiguration();
    act(() => workflowPanelCallbacks.onError?.("Configuration error", "profile-a"));
    act(() => reportUnrelatedError?.("Unrelated package error"));

    fireEvent.click(screen.getByRole("button", { name: "Return to subject board" }));
    expect(screen.queryByRole("region", { name: "Subject configuration" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Unrelated package error");
  });

  it("keeps a newer profile error when an earlier profile recovers", async () => {
    await renderFirstSubject();
    openFirstSubjectConfiguration();
    act(() => workflowPanelCallbacks.onError?.("Workflow draft needs repair", "profile-a"));
    act(() => workflowPanelCallbacks.onError?.("Workflow draft needs repair", "profile-b"));
    act(() => workflowPanelCallbacks.onErrorClear?.("Workflow draft needs repair", "profile-a"));
    expect(screen.getByRole("alert").textContent).toContain("Workflow draft needs repair");
  });

  it("ignores recovery and error callbacks from a previously selected subject", async () => {
    await renderFirstSubject();
    openFirstSubjectConfiguration();
    const previousCallbacks = workflowPanelCallbacks;
    fireEvent.click(screen.getByRole("button", { name: "Configure second subject" }));
    expect(screen.getByText("Editing subject: second")).toBeTruthy();
    act(() => workflowPanelCallbacks.onError?.("Current workflow error", "profile-current"));
    act(() => previousCallbacks.onError?.("Stale workflow error", "profile-old"));
    act(() => previousCallbacks.onErrorClear?.("Current workflow error", "profile-current"));
    expect(screen.getByRole("alert").textContent).toContain("Current workflow error");
    expect(screen.queryByText("Stale workflow error")).toBeNull();
  });

  it("ignores callbacks from a closed configuration after reopening the same subject", async () => {
    await renderFirstSubject();
    openFirstSubjectConfiguration();
    const previousCallbacks = workflowPanelCallbacks;
    fireEvent.click(screen.getByRole("button", { name: "Return to subject board" }));
    openFirstSubjectConfiguration();
    act(() => workflowPanelCallbacks.onError?.("Workflow draft needs repair", "profile-a"));
    act(() => previousCallbacks.onErrorClear?.("Workflow draft needs repair", "profile-a"));
    expect(screen.getByRole("alert").textContent).toContain("Workflow draft needs repair");
    act(() => previousCallbacks.onError?.("Stale workflow error", "profile-a"));
    expect(screen.getByRole("alert").textContent).toContain("Workflow draft needs repair");
    expect(screen.queryByText("Stale workflow error")).toBeNull();
  });

  it("preserves an unrelated action error with identical text when the workflow recovers", async () => {
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Auto-Cut packages" }));
    const reportUnrelatedError = packageManagerCallbacks.onError;
    fireEvent.click(subjectButton(FIRST_SUBJECT));
    openFirstSubjectConfiguration();
    act(() => workflowPanelCallbacks.onError?.("Shared error text", "profile-a"));
    act(() => reportUnrelatedError?.("Shared error text"));
    act(() => workflowPanelCallbacks.onErrorClear?.("Shared error text", "profile-a"));
    expect(screen.getByRole("alert").textContent).toContain("Shared error text");
  });

  it("does not mount stage name and description editing in subject configuration", async () => {
    await renderFirstSubject();

    openFirstSubjectConfiguration();

    await waitFor(() => expect(api.getUnifiedWorkflowStageDisplays).toHaveBeenCalled());
    await act(async () => {});
    await waitFor(() => expect(screen.queryByRole("region", { name: "Stage display settings" })).toBeNull());
  });

  it("retains configuration navigation and confirms before leaving unsaved drafts", async () => {
    await renderFirstSubject();
    openFirstSubjectConfiguration();
    fireEvent.click(screen.getByRole("button", { name: "Edit configuration draft" }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(screen.getByRole("button", { name: "Configure second subject" }));
    expect(screen.getByText("Editing subject: second")).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Return to subject board" }));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Subject configuration" })).toBeTruthy();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Return to subject board" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Subject configuration" })).toBeNull());
    confirm.mockRestore();
  });
  it("keeps the editing subject when cancelling a sidebar navigation", async () => {
    await renderFirstSubject(); openFirstSubjectConfiguration();
    fireEvent.click(screen.getByRole("button", { name: "Edit configuration draft" }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    fireEvent.click(subjectButton(SECOND_SUBJECT));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByText("Editing subject: first")).toBeTruthy();
    confirm.mockRestore();
  });
  it("warns before browser history navigation discards configuration drafts", async () => {
    await renderFirstSubject(); openFirstSubjectConfiguration();
    fireEvent.click(screen.getByRole("button", { name: "Edit configuration draft" }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    window.history.pushState(null, "", `/?project=${SECOND_SUBJECT.projectId}`);
    fireEvent(window, new PopStateEvent("popstate"));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByText("Editing subject: first")).toBeTruthy();
    expect(new URL(window.location.href).searchParams.get("project")).toBe(FIRST_SUBJECT.projectId);
    confirm.mockRestore();
  });

  it.each(["packages", "configuration", "current subject"])(
    "accepts the pending task response after same-scope navigation through %s",
    async (destination) => {
      const pending = deferred<Task[]>();
      vi.mocked(api.listTasks).mockImplementation((projectId) => (
        projectId === FIRST_SUBJECT.projectId ? pending.promise : Promise.resolve([])
      ));
      await renderFirstSubject();

      if (destination === "configuration") {
        openFirstSubjectConfiguration();
        fireEvent.click(screen.getByRole("button", { name: "Return to subject board" }));
      } else {
        if (destination === "packages") {
          fireEvent.click(screen.getByRole("button", { name: "Auto-Cut packages" }));
        }
        fireEvent.click(subjectButton(FIRST_SUBJECT));
      }
      await act(async () => { pending.resolve([FIRST_TASK]); });

      expect(await screen.findByText(FIRST_TASK.title)).toBeTruthy();
    },
  );

  it("ignores an old project response after another subject has loaded", async () => {
    const pending = deferred<Task[]>();
    vi.mocked(api.listTasks).mockImplementation((projectId) => (
      projectId === FIRST_SUBJECT.projectId
        ? pending.promise
        : Promise.resolve(projectId === SECOND_SUBJECT.projectId ? [SECOND_TASK] : [])
    ));
    await renderFirstSubject();
    fireEvent.click(subjectButton(SECOND_SUBJECT));
    expect(await screen.findByText(SECOND_TASK.title)).toBeTruthy();

    await act(async () => { pending.resolve([FIRST_TASK]); });

    expect(screen.getByText(SECOND_TASK.title)).toBeTruthy();
    expect(screen.queryByText(FIRST_TASK.title)).toBeNull();
  });

  it.each([
    ["TASK_EXECUTION_ACTIVE", "This issue still has a pending or running execution. Wait for it to finish or stop it before deleting."],
    ["ARTIFACT_UPLOAD_ACTIVE", "This issue has a queued or running ZIP upload. Wait for the upload to finish before deleting."],
    ["FEISHU_DELETE_ORIGIN_INVALID", "The stored Feishu source identity is invalid. Ask a maintainer to repair it before deleting."],
  ])("explains %s in the archived task deletion dialog", async (code, message) => {
    const archived = { ...FIRST_TASK, archivedAt: NOW };
    vi.mocked(api.listTasks).mockResolvedValue([]);
    vi.mocked(api.listArchivedTasks).mockResolvedValue([archived]);
    vi.mocked(api.deleteArchivedTask).mockRejectedValue(new api.ApiError(409, {
      error: { code, message: "Internal technical rejection" },
    }));
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Open other issues" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Archived/ }));
    fireEvent.click(await screen.findByRole("button", { name: `Permanently delete ${archived.identifier}` }));
    const dialog = screen.getByRole("alertdialog");
    expect(api.deleteArchivedTask).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete permanently" }));

    expect(await within(dialog).findByText(message)).toBeTruthy();
    expect(screen.getByText(archived.title)).toBeTruthy();
    expect(api.deleteArchivedTask).toHaveBeenCalledWith(archived);
  });

  it("archives a completed VM card and restores it with undo", async () => {
    const completed = completedVmTask();
    const archived = { ...completed, archivedAt: NOW, version: 2 };
    vi.mocked(api.archiveTask).mockResolvedValue(archived);
    const restore = vi.spyOn(api, "restoreTask").mockResolvedValue({ ...completed, version: 3 });
    await renderFirstSubject();
    fireEvent.click(await screen.findByRole("button", { name: "Archive task" }));
    await waitFor(() => expect(screen.queryByText(completed.title)).toBeNull());
    expect(api.archiveTask).toHaveBeenCalledExactlyOnceWith(completed);
    fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
    expect(await screen.findByText(completed.title)).toBeTruthy();
    expect(restore).toHaveBeenCalledWith(archived);
    restore.mockRestore();
  });

  it("confirms completed VM deletion before archiving and deletes with the returned version", async () => {
    const completed = completedVmTask();
    const archived = { ...completed, archivedAt: NOW, version: 2 };
    vi.mocked(api.archiveTask).mockResolvedValue(archived);
    vi.mocked(api.deleteArchivedTask).mockResolvedValue(undefined);
    await renderFirstSubject();
    fireEvent.click(await screen.findByRole("button", { name: "Delete task" }));
    expect(api.archiveTask).not.toHaveBeenCalled();
    expect(api.deleteArchivedTask).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText(completed.title)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete task" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.archiveTask).toHaveBeenCalledExactlyOnceWith(completed);
    expect(api.deleteArchivedTask).toHaveBeenCalledExactlyOnceWith(archived);
    expect(screen.queryByText(completed.title)).toBeNull();
  });

  it("keeps the archived version after a completed-card delete fails so retry skips archiving", async () => {
    const completed = completedVmTask();
    const archived = { ...completed, archivedAt: NOW, version: 2 };
    vi.mocked(api.archiveTask).mockResolvedValue(archived);
    vi.mocked(api.deleteArchivedTask).mockRejectedValueOnce(new api.ApiError(409, {
      error: { code: "TASK_EXECUTION_ACTIVE", message: "Execution active" },
    })).mockResolvedValueOnce(undefined);
    vi.mocked(api.listTasks).mockImplementation(async () =>
      vi.mocked(api.archiveTask).mock.calls.length ? [] : [completed]);
    vi.mocked(api.listArchivedTasks).mockImplementation(async () =>
      vi.mocked(api.archiveTask).mock.calls.length ? [archived] : []);
    await renderFirstSubject();
    fireEvent.click(await screen.findByRole("button", { name: "Delete task" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));
    await within(screen.getByRole("alertdialog")).findByText(/pending or running execution/);
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.archiveTask).toHaveBeenCalledOnce();
    expect(api.deleteArchivedTask).toHaveBeenNthCalledWith(1, archived);
    expect(api.deleteArchivedTask).toHaveBeenNthCalledWith(2, archived);
  });

  it("deletes an archived Feishu card only after confirmation", async () => {
    const archived = { ...FIRST_TASK, archivedAt: NOW };
    vi.mocked(api.listTasks).mockResolvedValue([]);
    vi.mocked(api.listArchivedTasks).mockResolvedValue([archived]);
    vi.mocked(api.deleteArchivedTask).mockResolvedValue(undefined);
    await renderFirstSubject();
    fireEvent.click(screen.getByRole("button", { name: "Open other issues" }));
    fireEvent.click(await screen.findByRole("tab", { name: /Archived/ }));
    fireEvent.click(await screen.findByRole("button", { name: `Permanently delete ${archived.identifier}` }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(/Workspace source files and files already uploaded will be kept/)).toBeTruthy();
    expect(api.deleteArchivedTask).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete permanently" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByText(archived.title)).toBeNull();
    expect(api.deleteArchivedTask).toHaveBeenCalledOnce();
  });
});

describe("Automatic execution settings API", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the setting and writes a versioned update with the local web client header", async () => {
    const actualApi = await vi.importActual<typeof import("./api")>("./api");
    const setting = { enabled: true, version: 8 };
    const fetchRequest = vi.fn(async () => new Response(JSON.stringify({ setting }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchRequest);
    expect(await actualApi.getAutomaticExecutionSettings()).toEqual(setting);
    expect(await actualApi.updateAutomaticExecutionSettings({ enabled: true, expectedVersion: 7 })).toEqual(setting);
    const calls = fetchRequest.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(new URL(calls[0][0]).pathname).toBe("/api/local/settings/automatic-execution");
    expect(new URL(calls[1][0]).pathname).toBe("/api/local/settings/automatic-execution");
    expect(calls[1][1].method).toBe("PUT");
    expect(new Headers(calls[1][1].headers).get("X-Taskboard-Client")).toBe("web");
    expect(JSON.parse(String(calls[1][1].body))).toEqual({ enabled: true, expectedVersion: 7 });
  });

  it("round trips the web API through an isolated Taskboard server", async () => {
    const actualApi = await vi.importActual<typeof import("./api")>("./api");
    const server = await startAutomaticExecutionTestServer();
    const base = document.createElement("base");
    try {
      base.href = server.baseUrl;
      document.head.prepend(base);
      expect(await actualApi.getAutomaticExecutionSettings()).toEqual({ enabled: false, version: 1 });
      expect(await actualApi.updateAutomaticExecutionSettings({ enabled: true, expectedVersion: 1 })).toEqual({ enabled: true, version: 2 });
      expect((await actualApi.getTaskboardMetadata()).capabilities?.automaticExecution).toBe(true);
      await expect(actualApi.updateAutomaticExecutionSettings({ enabled: false, expectedVersion: 1 })).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
      expect(await actualApi.getAutomaticExecutionSettings()).toEqual({ enabled: true, version: 2 });
      expect(await actualApi.updateAutomaticExecutionSettings({ enabled: false, expectedVersion: 2 })).toEqual({ enabled: false, version: 3 });
    } finally {
      base.remove();
      await server.close();
    }
  });

});
