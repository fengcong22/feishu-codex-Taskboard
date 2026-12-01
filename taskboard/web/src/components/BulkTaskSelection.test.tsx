import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskboardLanguageProvider } from "../i18n";
import type { Task } from "../types";
import {
  BulkActionBar,
  BulkSelectAll,
  BulkSelectionToggle,
  BulkSelectOverlay,
  BulkTaskSelectionProvider,
  type BulkTaskSelection,
} from "./BulkTaskSelection";

afterEach(cleanup);

const task = (id: string, archivedAt: string | null = null, source = "feishu-base") => ({
  id,
  identifier: id.toUpperCase(),
  title: `Task ${id}`,
  archivedAt,
  source,
}) as unknown as Task;

const blocked = [task("a"), task("b"), task("c")];
const archived = [task("x", "2026-11-30T00:00:00Z")];

function Harness({
  onArchive = vi.fn(),
  onRestore = vi.fn(),
  onDelete = vi.fn(),
}: {
  onArchive?: (tasks: Task[]) => void;
  onRestore?: (tasks: Task[]) => void;
  onDelete?: (tasks: Task[]) => void;
}) {
  const [active, setActive] = useState(false);
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const value: BulkTaskSelection = {
    active,
    selectedIds: ids,
    busy: false,
    setActive: (next) => {
      setActive(next);
      if (!next) setIds(new Set());
    },
    toggle: (id) => setIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    }),
    setMany: (list, selected) => setIds((current) => {
      const next = new Set(current);
      for (const id of list) {
        if (selected) next.add(id);
        else next.delete(id);
      }
      return next;
    }),
  };
  const all = [...blocked, ...archived];
  return (
    <TaskboardLanguageProvider language="zh">
      <BulkTaskSelectionProvider value={value}>
        <BulkSelectionToggle />
        <section aria-label="阻塞">
          <BulkSelectAll tasks={blocked} />
          {blocked.map((item) => (
            <article key={item.id} style={{ position: "relative" }}>
              {item.title}
              <BulkSelectOverlay task={item} />
            </article>
          ))}
        </section>
        <section aria-label="已归档">
          {archived.map((item) => <BulkSelectOverlay key={item.id} task={item} />)}
        </section>
        {active && (
          <BulkActionBar
            tasks={all.filter((item) => ids.has(item.id))}
            busy={false}
            progress={null}
            onArchive={onArchive}
            onRestore={onRestore}
            onDelete={onDelete}
            onClear={() => setIds(new Set())}
            onExit={() => value.setActive(false)}
          />
        )}
      </BulkTaskSelectionProvider>
    </TaskboardLanguageProvider>
  );
}

it("hides checkboxes until bulk selection is turned on", () => {
  render(<Harness />);
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "批量选择" }));
  expect(screen.getByRole("checkbox", { name: "全选本列" })).toBeTruthy();
  expect(screen.getByRole("checkbox", { name: "选择 A Task a" })).toBeTruthy();
});

it("selects a whole column and archives exactly those unarchived tasks", () => {
  const onArchive = vi.fn();
  render(<Harness onArchive={onArchive} />);
  fireEvent.click(screen.getByRole("button", { name: "批量选择" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "全选本列" }));
  expect(screen.getByText("已选 3 项")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "归档 (3)" }));
  expect(onArchive).toHaveBeenCalledWith(blocked);
});

it("marks the select-all box indeterminate for a partial column and clears on second click", () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "批量选择" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择 B Task b" }));
  const all = screen.getByRole("checkbox", { name: "全选本列" }) as HTMLInputElement;
  expect(all.indeterminate).toBe(true);
  fireEvent.click(all);
  expect(screen.getByText("已选 3 项")).toBeTruthy();
  fireEvent.click(all);
  expect(screen.getByText("已选 0 项")).toBeTruthy();
});

it("splits mixed selections: archive only active, restore only archived, delete both", () => {
  const onArchive = vi.fn();
  const onRestore = vi.fn();
  const onDelete = vi.fn();
  render(<Harness onArchive={onArchive} onRestore={onRestore} onDelete={onDelete} />);
  fireEvent.click(screen.getByRole("button", { name: "批量选择" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择 A Task a" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择 X Task x" }));
  fireEvent.click(screen.getByRole("button", { name: "归档 (1)" }));
  expect(onArchive).toHaveBeenCalledWith([blocked[0]]);
  fireEvent.click(screen.getByRole("button", { name: "恢复 (1)" }));
  expect(onRestore).toHaveBeenCalledWith([archived[0]]);
  fireEvent.click(screen.getByRole("button", { name: "永久删除 (2)" }));
  expect(onDelete).toHaveBeenCalledWith([blocked[0], archived[0]]);
});

it("leaves selection mode with Escape and drops the selection", () => {
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "批量选择" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择 A Task a" }));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("toolbar")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("never offers bulk actions for Jira-sourced tasks", () => {
  const onDelete = vi.fn();
  function JiraHarness() {
    const jira = task("j", null, "jira");
    return (
      <TaskboardLanguageProvider language="zh">
        <BulkActionBar
          tasks={[jira]}
          busy={false}
          progress={null}
          onArchive={vi.fn()}
          onRestore={vi.fn()}
          onDelete={onDelete}
          onClear={vi.fn()}
          onExit={vi.fn()}
        />
      </TaskboardLanguageProvider>
    );
  }
  render(<JiraHarness />);
  expect((screen.getByRole("button", { name: "归档" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "永久删除" }) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps the selection layer clickable on cards that disable child pointer events", async () => {
  // .task-card > :not(.task-card-open) sets pointer-events: none so clicks reach
  // the card's open button; the overlay must opt back in or clicks open the task.
  const { readFileSync } = await import("node:fs");
  const css = readFileSync("web/src/styles.css", "utf8");
  const rule = css.match(/\.task-card > \.bulk-select-overlay[^{]*\{([^}]*)\}/);
  expect(rule?.[1]).toMatch(/pointer-events:\s*auto/);
});
