import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PackageWorkflowWorkspace } from "./PackageWorkflowWorkspace";
import * as api from "../api";
import type { PackageBoardResponse, Task } from "../types";
import { TaskboardLanguageProvider } from "../i18n";
import { BulkTaskSelectionProvider } from "./BulkTaskSelection";

vi.mock("../api", () => ({
  listFeishuPackages: vi.fn(),
  getPackageWorkflowBoard: vi.fn(),
  savePackageWorkflowBoard: vi.fn(),
}));
vi.mock("./TaskCard", () => ({
  TaskCard: ({
    task,
    onEdit,
    onComplete,
    actions,
    showWorkflowTimestamp,
  }: {
    task: Task;
    onEdit: (t: Task) => void;
    onComplete?: unknown;
    actions?: import("react").ReactNode;
    showWorkflowTimestamp?: boolean;
  }) => (
    <article className="task-card">
      <button onClick={() => onEdit(task)}>
        {task.title}
        {onComplete ? " manual acceptance" : ""}
      </button>
      {showWorkflowTimestamp && <time>{task.createdAt}</time>}
      {actions}
    </article>
  ),
}));
const subjectKey = "base:table";
const template = { id: "vm_pmo_review_video", version: 1 } as const;
const tasks = [
  {
    id: "vm-task",
    title: "VM video",
    status: "in_review",
    archivedAt: null,
    createdAt: "2026-10-19T00:00:00Z",
    feishuOrigin: {
      source: "feishu-base",
      subjectKey,
      packageAlias: "slicing",
      recordId: "record",
    },
    feishuPackageSnapshot: { workflowTemplate: template },
  },
  {
    id: "zip-task",
    title: "ZIP draft",
    status: "todo",
    archivedAt: null,
    feishuOrigin: { source: "feishu-base", subjectKey, packageAlias: "lite" },
    feishuPackageSnapshot: {
      workflowTemplate: { id: "document_draft_zip", version: 1 },
    },
  },
] as Task[];
function response(alias = "slicing"): PackageBoardResponse {
  return {
    settings: {
      subjectKey,
      packageAlias: alias,
      workflowTemplate:
        alias === "slicing"
          ? template
          : { id: "document_draft_zip", version: 1 },
      revision: 1,
      views: [
        {
          id: "all",
          name: "全部流程",
          isSystem: true,
          stageIds:
            alias === "slicing"
              ? [
                  "awaiting_feishu_review",
                  "nas_upload",
                  "completed",
                  "needs_attention",
                ]
              : ["todo"],
        },
      ],
      activeViewId: "all",
      defaultViewId: "all",
      stageDisplays: [],
    },
    status: {
      subjectKey,
      packageAlias: alias,
      tasks: [
        {
          taskId: "vm-task",
          runId: "run-vm",
          state: "completed",
          approvalStatus: "ready",
          errorCode: null,
          updatedAt: "2026-10-19T00:00:00Z",
          writeback: {
            completed: { state: "succeeded", errorCode: null, attemptCount: 0 },
            processing: null,
          },
        },
      ],
    },
  };
}
type MountActions = {
  onArchiveTask: (task: Task) => void;
  onDeleteTask: (task: Task) => void;
  historicalTasks?: Task[];
  boardTasks?: Task[];
};

function mount(actions: MountActions = { onArchiveTask: vi.fn(), onDeleteTask: vi.fn() }) {
  return render(
    <TaskboardLanguageProvider language="zh">
      <PackageWorkflowWorkspace
        projectId="project"
        subjectKey={subjectKey}
        activePackageAlias="slicing"
        tasks={actions.boardTasks ?? tasks}
        refreshKey={0}
        presentations={{}}
        now={Date.now()}
        availableLabels={[]}
        currentUser={{
          type: "user",
          id: "user",
          name: "User",
          avatarUrl: null,
        }}
        showCover={false}
        showBody={false}
        onOpenTask={vi.fn()}
        {...actions}
        onUpdate={vi.fn()}
        onCreateLabel={vi.fn()}
        onOpenConversation={vi.fn()}
        renderZipBoard={({ tasks: zipTasks }) => (
          <div aria-label="ZIP board">
            {zipTasks.map((t) => (
              <p key={t.id}>{t.title}</p>
            ))}
          </div>
        )}
      />
    </TaskboardLanguageProvider>,
  );
}
beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  vi.mocked(api.listFeishuPackages).mockResolvedValue([
    { alias: "slicing", name: "Slicing", state: "enabled", workflowTemplate: template },
    {
      alias: "lite",
      name: "Lite",
      workflowTemplate: { id: "document_draft_zip", version: 1 },
    },
  ] as Awaited<ReturnType<typeof api.listFeishuPackages>>);
  vi.mocked(api.getPackageWorkflowBoard).mockImplementation(
    async (_key, alias) => response(alias),
  );
});
afterEach(cleanup);

it("offers archive and delete for NAS-completed cards and forwards the exact task", async () => {
  const board = response();
  board.status.tasks[0].archive = { state: "published", sourceRunId: "run-vm", errorCode: null };
  vi.mocked(api.getPackageWorkflowBoard).mockResolvedValue(board);
  const actions = { onArchiveTask: vi.fn(), onDeleteTask: vi.fn() };
  mount(actions);
  const completed = await screen.findByRole("region", { name: "已完成" });
  const archiveButton = within(completed).getByRole("button", { name: "归档任务" });
  expect(archiveButton.closest(".task-card")).toBeTruthy();
  fireEvent.click(archiveButton);
  expect(actions.onArchiveTask).toHaveBeenCalledExactlyOnceWith(tasks[0]);
  expect(actions.onDeleteTask).not.toHaveBeenCalled();
  fireEvent.click(within(completed).getByRole("button", { name: "删除任务" }));
  expect(actions.onDeleteTask).toHaveBeenCalledExactlyOnceWith(tasks[0]);
});

it("marks VM package cards with their workflow arrival timestamp", async () => {
  mount();
  await screen.findByText("VM video");
  expect(screen.getByText(tasks[0].createdAt)).toBeTruthy();
});

it("offers cleanup on a card whose run stopped before the completed column", async () => {
  // A card that stops at "awaiting Feishu review" is not in the completed
  // column, and permanent deletion requires an archived task. Without a
  // cleanup entry here it could be neither archived nor deleted.
  // Default fixture: completed run, writeback succeeded, no archive job yet —
  // which is exactly the "awaiting Feishu review" column.
  vi.mocked(api.getPackageWorkflowBoard).mockResolvedValue(response());
  const actions = { onArchiveTask: vi.fn(), onDeleteTask: vi.fn() };
  mount(actions);
  const review = await screen.findByRole("region", { name: "等待飞书审核" });
  expect(within(review).getByText("VM video")).toBeTruthy();

  const archiveButton = within(review).getByRole("button", { name: "归档任务" });
  fireEvent.click(archiveButton);
  expect(actions.onArchiveTask).toHaveBeenCalledExactlyOnceWith(tasks[0]);

  fireEvent.click(within(review).getByRole("button", { name: "删除任务" }));
  expect(actions.onDeleteTask).toHaveBeenCalledExactlyOnceWith(tasks[0]);
});

it("offers cleanup on a card stopped in the needs-attention column", async () => {
  const board = response();
  board.status.tasks[0].state = "needs_attention";
  board.status.tasks[0].errorCode = "VM_PMO_RUN_TIMEOUT";
  vi.mocked(api.getPackageWorkflowBoard).mockResolvedValue(board);
  mount({ onArchiveTask: vi.fn(), onDeleteTask: vi.fn() });
  const attention = await screen.findByRole("region", { name: "需要处理" });
  expect(within(attention).getByRole("button", { name: "归档任务" })).toBeTruthy();
  expect(within(attention).getByRole("button", { name: "删除任务" })).toBeTruthy();
});

it("shows awaiting Feishu review without a manual acceptance action and isolates package switching", async () => {
  mount();
  const review = await screen.findByRole("region", { name: "等待飞书审核" });
  expect(within(review).getByText("VM video")).toBeTruthy();
  expect(screen.queryByText(/manual acceptance/)).toBeNull();
  expect(screen.queryByText("ZIP draft")).toBeNull();
  fireEvent.change(screen.getByLabelText("剪辑包流程"), {
    target: { value: "lite" },
  });
  expect(await screen.findByText("ZIP draft")).toBeTruthy();
  expect(screen.queryByText("VM video")).toBeNull();
});

it("ignores an old package response arriving after selection changes", async () => {
  let resolveOld!: (value: PackageBoardResponse) => void;
  vi.mocked(api.getPackageWorkflowBoard).mockImplementation((_key, alias) =>
    alias === "slicing"
      ? new Promise((resolve) => {
          resolveOld = resolve;
        })
      : Promise.resolve(response(alias)),
  );
  mount();
  await screen.findByRole("option", { name: "Slicing" });
  await waitFor(() => expect(resolveOld).toBeTruthy());
  fireEvent.change(screen.getByLabelText("剪辑包流程"), {
    target: { value: "lite" },
  });
  await screen.findByText("ZIP draft");
  resolveOld(response());
  await waitFor(() =>
    expect(screen.getByLabelText("剪辑包流程")).toHaveProperty("value", "lite"),
  );
  expect(screen.queryByText("VM video")).toBeNull();
});

it("saves labels and custom views only in the selected package settings", async () => {
  vi.mocked(api.savePackageWorkflowBoard).mockImplementation(
    async (settings) => ({ settings: { ...settings, revision: 2 } }),
  );
  mount();
  await screen.findByText("VM video");
  fireEvent.click(screen.getByRole("button", { name: "配置流程视图" }));
  fireEvent.change(screen.getByLabelText("等待飞书审核列名"), {
    target: { value: "待飞书反馈" },
  });
  fireEvent.click(screen.getByRole("button", { name: "保存视图配置" }));
  await waitFor(() =>
    expect(api.savePackageWorkflowBoard).toHaveBeenCalledWith(
      expect.objectContaining({
        subjectKey,
        packageAlias: "slicing",
        stageDisplays: expect.arrayContaining([
          expect.objectContaining({
            stageId: "awaiting_feishu_review",
            zhName: "待飞书反馈",
          }),
        ]),
      }),
    ),
  );
  expect(
    await screen.findByRole("region", { name: "待飞书反馈" }),
  ).toBeTruthy();
});

it("lets a person delete an earlier round of the same record from the history list", async () => {
  const current = {
    ...tasks[0],
    id: "vm-current",
    identifier: "VM-9",
    createdAt: "2026-10-20T00:00:00Z",
    feishuOrigin: { ...tasks[0].feishuOrigin, recordId: "record-9" },
  } as Task;
  const earlier = {
    ...tasks[0],
    id: "vm-earlier",
    identifier: "VM-8",
    title: "上一轮成片",
    createdAt: "2026-10-19T00:00:00Z",
    feishuOrigin: { ...tasks[0].feishuOrigin, recordId: "record-9" },
  } as Task;
  const onDeleteTask = vi.fn();
  mount({
    onArchiveTask: vi.fn(),
    onDeleteTask,
    boardTasks: [current, earlier],
  });
  const toggle = await screen.findByRole("button", { name: /历史轮次/ });
  fireEvent.click(toggle);
  fireEvent.click(await screen.findByRole("button", { name: "永久删除 VM-8" }));
  expect(onDeleteTask).toHaveBeenCalledExactlyOnceWith(earlier);
});

it("lets bulk mode select every card in the needs-attention column at once", async () => {
  const board = response();
  board.status.tasks[0].state = "needs_attention";
  board.status.tasks[0].errorCode = "VM_PMO_RUN_TIMEOUT";
  vi.mocked(api.getPackageWorkflowBoard).mockResolvedValue(board);
  const setMany = vi.fn();
  render(
    <BulkTaskSelectionProvider
      value={{
        active: true,
        selectedIds: new Set(),
        busy: false,
        setActive: vi.fn(),
        toggle: vi.fn(),
        setMany,
      }}
    >
      <TaskboardLanguageProvider language="zh">
        <PackageWorkflowWorkspace
          projectId="project"
          subjectKey={subjectKey}
          activePackageAlias="slicing"
          tasks={tasks}
          refreshKey={0}
          presentations={{}}
          now={Date.now()}
          availableLabels={[]}
          currentUser={{ type: "user", id: "user", name: "User", avatarUrl: null }}
          showCover={false}
          showBody={false}
          onOpenTask={vi.fn()}
          onArchiveTask={vi.fn()}
          onDeleteTask={vi.fn()}
          onUpdate={vi.fn()}
          onCreateLabel={vi.fn()}
          onOpenConversation={vi.fn()}
          renderZipBoard={() => null}
        />
      </TaskboardLanguageProvider>
    </BulkTaskSelectionProvider>,
  );
  const attention = await screen.findByRole("region", { name: "需要处理" });
  fireEvent.click(within(attention).getByRole("checkbox", { name: "全选本列" }));
  expect(setMany).toHaveBeenCalledExactlyOnceWith(["vm-task"], true);
});

it("gives the VM board the same column headers, empty state, and layout controls as the ZIP board", async () => {
  mount();
  const review = await screen.findByRole("region", { name: "等待飞书审核" });
  expect(within(review).getByText("成片已交付，等待飞书审核。")).toBeTruthy();
  expect(within(review).getByText("1 个任务")).toBeTruthy();
  expect(review.querySelector(".unified-workflow-column-icon")).toBeTruthy();

  const completed = screen.getByRole("region", { name: "已完成" });
  expect(within(completed).getByText("暂无任务")).toBeTruthy();

  const layout = screen.getByLabelText("看板布局");
  const columnWidth = within(layout).getByLabelText("列宽") as HTMLSelectElement;
  expect(columnWidth.value).toBe("standard");
  fireEvent.change(columnWidth, { target: { value: "narrow" } });
  expect(columnWidth.value).toBe("narrow");

  await waitFor(() => {
    const key = Object.keys(localStorage).find(
      (item) => item.startsWith("taskboard.unified-board.layout.v1:") && item.includes("vm%3Aslicing"),
    );
    expect(key).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key!) ?? "{}").columnWidthPreset).toBe("narrow");
  });
  const grid = document.querySelector(".unified-workflow-board--vm .unified-workflow-board-grid") as HTMLElement;
  expect(grid.style.getPropertyValue("--unified-column-width")).toBe("280px");

  fireEvent.click(within(layout).getByRole("button", { name: "恢复默认布局" }));
  expect(columnWidth.value).toBe("standard");
  expect(grid.style.getPropertyValue("--unified-column-width")).toBe("340px");
});


function pointer(target: Element, type: string, clientX: number, clientY: number, pointerId = 1) {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY, button: 0 });
  Object.defineProperties(event, { pointerId: { value: pointerId }, isPrimary: { value: true } });
  fireEvent(target, event);
}

function vmBoardElements() {
  const board = document.querySelector(".unified-workflow-board--vm .unified-workflow-board-scroll");
  const column = document.querySelector(".unified-workflow-board--vm .unified-workflow-column");
  const list = column?.querySelector(".unified-workflow-column-list");
  if (!(board instanceof HTMLElement) || !(column instanceof HTMLElement) || !(list instanceof HTMLElement)) {
    throw new Error("Expected the VM board, a column, and its list");
  }
  Object.assign(column, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: () => true,
    releasePointerCapture: vi.fn(),
  });
  return { board, column, list };
}

it("keeps archived tasks out of a duplicate VM footer; the shared Other tasks panel lists them", async () => {
  mount({
    onArchiveTask: vi.fn(),
    onDeleteTask: vi.fn(),
    historicalTasks: [
      {
        id: "archived-task",
        identifier: "VM-7",
        title: "误归档的第七轮",
        status: "todo",
        archivedAt: "2026-11-18T02:00:00Z",
        feishuOrigin: { source: "feishu-base", subjectKey, packageAlias: "slicing", recordId: "record-7" },
        feishuPackageSnapshot: { workflowTemplate: template },
      } as Task,
    ],
  });
  await screen.findByText("VM video");
  expect(screen.queryByRole("button", { name: /已归档/ })).toBeNull();
});

it("pans the VM board and its columns by dragging blank space, like the ZIP board", async () => {
  mount();
  const review = await screen.findByRole("region", { name: "等待飞书审核" });
  const { board, column, list } = vmBoardElements();
  const header = column.querySelector(".unified-workflow-column-header") as HTMLElement;
  expect(header).toBeTruthy();
  board.scrollLeft = 200;
  list.scrollTop = 120;
  const boardSection = document.querySelector(".unified-workflow-board--vm") as HTMLElement;

  // Dragging inside a column header moves the column vertically and the board horizontally.
  pointer(header, "pointerdown", 300, 300);
  pointer(header, "pointermove", 250, 260);
  expect(boardSection.classList.contains("is-panning")).toBe(true);
  expect(board.scrollLeft).toBe(250);
  expect(list.scrollTop).toBe(160);
  pointer(header, "pointerup", 250, 260);
  expect(boardSection.classList.contains("is-panning")).toBe(false);

  // Dragging the grid background pans the board horizontally.
  pointer(board, "pointerdown", 400, 400);
  pointer(board, "pointermove", 360, 400);
  expect(board.scrollLeft).toBe(290);
  pointer(board, "pointerup", 360, 400);

  // Cards and interactive controls never start a pan.
  const card = within(review).getByText("VM video");
  pointer(card, "pointerdown", 300, 300);
  pointer(card, "pointermove", 200, 200);
  expect(board.scrollLeft).toBe(290);
  expect(list.scrollTop).toBe(160);
});

it("remembers the VM board pan position per package view", async () => {
  mount();
  await screen.findByRole("region", { name: "等待飞书审核" });
  const { board, column } = vmBoardElements();
  const header = column.querySelector(".unified-workflow-column-header") as HTMLElement;
  board.scrollLeft = 100;
  pointer(header, "pointerdown", 300, 300);
  pointer(header, "pointermove", 220, 300);
  pointer(header, "pointerup", 220, 300);
  // A real browser fires scroll when the pan changes scrollLeft.
  fireEvent.scroll(board);

  await waitFor(() => {
    const key = Object.keys(localStorage).find(
      (item) => item.startsWith("taskboard.unified-board.layout.v1:") && item.includes("vm%3Aslicing"),
    );
    expect(key).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(key!) ?? "{}").boardScrollLeft).toBe(180);
  });
});
