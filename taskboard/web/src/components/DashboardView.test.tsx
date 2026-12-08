import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskboardLanguageProvider } from "../i18n";
import type { TaskCardPresentation } from "../taskConversations";
import type { Task } from "../types";
import { DashboardView } from "./DashboardView";

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    identifier: `ISS-${id}`,
    projectId: "project-a",
    title: `任务 ${id}`,
    description: "",
    status: "todo",
    priority: "medium",
    labels: [],
    sortOrder: 0,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    activityUpdatedAt: "2026-11-01T00:00:00.000Z",
    startDate: null,
    dueDate: null,
    recurrence: null,
    archivedAt: null,
    assignee: { type: "user", id: "user-1", name: "剪辑师", avatarUrl: null },
    creator: { type: "user", id: "user-1", name: "剪辑师", avatarUrl: null },
    version: 1,
    ...overrides,
  } as Task;
}

function presentation(overrides: Partial<TaskCardPresentation> = {}): TaskCardPresentation {
  return {
    conversations: [],
    unread: false,
    processing: { running: false, completed: null, total: null, startedAt: null },
    ...overrides,
  };
}

function renderDashboard(
  tasks: Task[],
  presentations: Record<string, TaskCardPresentation>,
  subjectLabels?: Record<string, string>,
) {
  const onOpenTask = vi.fn();
  const onOpenConversation = vi.fn();
  const view = render(
    <TaskboardLanguageProvider language="zh">
      <DashboardView
        tasks={tasks}
        presentations={presentations}
        subjectLabels={subjectLabels}
        onOpenTask={onOpenTask}
        onOpenConversation={onOpenConversation}
      />
    </TaskboardLanguageProvider>,
  );
  return { ...view, onOpenTask, onOpenConversation };
}

afterEach(cleanup);

describe("DashboardView", () => {
  it("keeps only the four pipeline counts and drops the analysis panels", () => {
    const tasks = [
      makeTask("progress-1", { status: "in_progress" }),
      makeTask("progress-2", { status: "in_progress" }),
      makeTask("review-1", { status: "in_review" }),
      makeTask("blocked-1", { status: "blocked" }),
      makeTask("blocked-2", { status: "blocked" }),
      makeTask("done-1", { status: "done" }),
      makeTask("backlog-1", { status: "backlog" }),
      makeTask("overdue-1", { status: "todo", dueDate: "2020-01-01" }),
    ];
    const presentations = Object.fromEntries(
      tasks.map((task) => [task.id, presentation()]),
    );
    const { container } = renderDashboard(tasks, presentations);

    const metrics = [...container.querySelectorAll(".dashboard-metric")];
    expect(metrics.map((metric) => metric.textContent)).toEqual([
      expect.stringContaining("处理中"),
      expect.stringContaining("待验收"),
      expect.stringContaining("遇到阻碍"),
      expect.stringContaining("已完成"),
    ]);
    expect(metrics[0].textContent).toContain("2");
    expect(metrics[1].textContent).toContain("1");
    expect(metrics[2].textContent).toContain("2");
    expect(metrics[3].textContent).toContain("1");

    expect(screen.queryByText("已逾期")).toBeNull();
    expect(screen.queryByText("待立项")).toBeNull();
    expect(screen.queryByText("项目完成度")).toBeNull();
    expect(screen.queryByText("项目分析")).toBeNull();
    expect(screen.queryByText("角色贡献")).toBeNull();
    expect(screen.queryByText("贡献图")).toBeNull();
    expect(screen.queryByText("优先级")).toBeNull();
    expect(screen.queryByText("标签分布")).toBeNull();
    expect(screen.queryByText("Codex 项目总结")).toBeNull();
  });

  it("lists every blocked card across subjects instead of the first five", () => {
    const tasks = Array.from({ length: 7 }, (_, index) => makeTask(`blocked-${index}`, {
      status: "blocked",
      title: `受阻任务 ${index}`,
      feishuOrigin: {
        subjectKey: index % 2 === 0 ? "subject-a" : "subject-b",
      } as Task["feishuOrigin"],
    }));
    const presentations = Object.fromEntries(
      tasks.map((task) => [task.id, presentation()]),
    );
    const { onOpenTask } = renderDashboard(tasks, presentations, {
      "subject-a": "语文",
      "subject-b": "数学",
    });

    for (let index = 0; index < 7; index += 1) {
      expect(screen.getByText(`受阻任务 ${index}`)).toBeTruthy();
    }
    expect(screen.getAllByText(/语文 · ID:/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/数学 · ID:/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByText("受阻任务 0"));
    expect(onOpenTask).toHaveBeenCalledWith(tasks[0]);
  });

  it("lists every running conversation across subjects", () => {
    const tasks = [
      makeTask("run-a", {
        status: "in_progress",
        title: "语文剪辑",
        feishuOrigin: { subjectKey: "subject-a" } as Task["feishuOrigin"],
      }),
      makeTask("run-b", {
        status: "in_progress",
        title: "数学剪辑",
        feishuOrigin: { subjectKey: "subject-b" } as Task["feishuOrigin"],
      }),
      makeTask("idle", { status: "in_progress", title: "未运行的剪辑" }),
    ];
    const presentations = {
      "run-a": presentation({ processing: { running: true, completed: 1, total: 3, startedAt: null } }),
      "run-b": presentation({ processing: { running: true, completed: 0, total: 2, startedAt: null } }),
      idle: presentation(),
    };
    const { onOpenConversation } = renderDashboard(tasks, presentations, {
      "subject-a": "语文",
      "subject-b": "数学",
    });

    expect(screen.getByText("语文剪辑")).toBeTruthy();
    expect(screen.getByText("数学剪辑")).toBeTruthy();
    expect(screen.queryByText("未运行的剪辑")).toBeNull();
    expect(screen.getByText(/语文 · ID:/)).toBeTruthy();
    expect(screen.getByText(/数学 · ID:/)).toBeTruthy();

    const runningPanel = screen.getByText("运行中对话").closest("section");
    expect(runningPanel?.querySelector("header b")?.textContent).toBe("2");
    expect(onOpenConversation).not.toHaveBeenCalled();
  });

  it("shows unread cards after blocked ones and keeps all of them", () => {
    const blocked = makeTask("blocked", { status: "blocked", title: "受阻任务" });
    const unread = makeTask("unread", { status: "in_review", title: "未读任务" });
    const presentations = {
      blocked: presentation(),
      unread: presentation({ unread: true }),
    };
    const { container } = renderDashboard([unread, blocked], presentations);

    const rows = [...container.querySelectorAll(".dashboard-attention-row")];
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("受阻任务"),
      expect.stringContaining("未读任务"),
    ]);
    expect(rows[0].textContent).toContain("遇到阻碍");
    expect(rows[1].textContent).toContain("未读");
  });

  it("filters the attention list from the blocked count card", () => {
    const blocked = makeTask("blocked", { status: "blocked", title: "受阻任务" });
    const unread = makeTask("unread", { status: "in_review", title: "未读任务" });
    const { container } = renderDashboard([blocked, unread], {
      blocked: presentation(),
      unread: presentation({ unread: true }),
    });
    const blockedMetric = container.querySelector<HTMLButtonElement>(
      "button.dashboard-metric.tone-blocked",
    );
    expect(blockedMetric).toBeTruthy();

    fireEvent.click(blockedMetric!);
    expect(screen.getByText("受阻任务")).toBeTruthy();
    expect(screen.queryByText("未读任务")).toBeNull();
    expect(screen.getByText("需要关注").closest("section")
      ?.querySelector("header b")?.textContent).toBe("1");

    fireEvent.click(blockedMetric!);
    expect(screen.getByText("未读任务")).toBeTruthy();
  });

  it("switches the attention list to unread cards only", () => {
    const blocked = makeTask("blocked", { status: "blocked", title: "受阻任务" });
    const unread = makeTask("unread", { status: "in_review", title: "未读任务" });
    renderDashboard([blocked, unread], {
      blocked: presentation(),
      unread: presentation({ unread: true }),
    });

    fireEvent.click(screen.getByRole("button", { name: "未读" }));
    expect(screen.queryByText("受阻任务")).toBeNull();
    expect(screen.getByText("未读任务")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    expect(screen.getByText("受阻任务")).toBeTruthy();
    expect(screen.getByText("未读任务")).toBeTruthy();
  });

  it("merges two empty panels into one idle message", () => {
    renderDashboard([], {});

    expect(screen.getByText("当前没有需要处理的任务")).toBeTruthy();
    expect(screen.queryByText("需要关注")).toBeNull();
    expect(screen.queryByText("运行中对话")).toBeNull();
  });
});
