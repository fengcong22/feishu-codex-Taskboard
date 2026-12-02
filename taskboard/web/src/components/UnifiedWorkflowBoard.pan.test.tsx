import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { UnifiedWorkflowBoard } from "./UnifiedWorkflowBoard";
import { TaskboardLanguageProvider } from "../i18n";

function pointer(target: Element, type: string, clientX: number, clientY: number, pointerId = 1) {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY, button: 0 });
  Object.defineProperties(event, { pointerId: { value: pointerId }, isPrimary: { value: true } });
  fireEvent(target, event);
}

function renderBoard() {
  return render(
    <TaskboardLanguageProvider language="zh">
      <UnifiedWorkflowBoard
        projectId="project"
        subjectKey="base:table"
        viewId="all"
        tasks={[]}
        uploadItems={[]}
        artifactSummaries={[]}
        presentations={{}}
        now={Date.now()}
        loading={false}
        uploadLoading={false}
        uploadError={null}
        hasActiveFilters={false}
        availableLabels={[]}
        currentUser={{ type: "user", id: "user", name: "User", avatarUrl: null }}
        showCover={false}
        showBody={false}
        onCreateLabel={async () => {}}
        draggedTaskId={null}
        draggedTaskHeight={0}
        movingTaskId={null}
        settlingTaskId={null}
        contextMenuTaskId={null}
        dropTarget={null}
        onOpenTask={() => {}}
        onUpdate={async (task) => task}
        onComplete={async () => {}}
        onArchiveTask={() => {}}
        onDeleteTask={() => {}}
        onContextMenu={() => {}}
        onDragStart={() => {}}
        onDragEnd={() => {}}
        onDragEnter={() => {}}
        onDrop={() => {}}
        onOpenConversation={() => {}}
      />
    </TaskboardLanguageProvider>,
  );
}

afterEach(cleanup);

function elements() {
  const board = document.querySelector(".unified-workflow-board-scroll");
  const column = document.querySelector(".unified-workflow-column");
  const list = column?.querySelector(".unified-workflow-column-list");
  if (!(board instanceof HTMLElement) || !(column instanceof HTMLElement) || !(list instanceof HTMLElement)) {
    throw new Error("Expected the board, column and column list");
  }
  Object.assign(column, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: () => true,
    releasePointerCapture: vi.fn(),
  });
  return { board, column, list };
}

it("pans both the board and the column from blank space inside a column", () => {
  renderBoard();
  const { board, list } = elements();
  board.scrollLeft = 200;
  list.scrollTop = 120;

  pointer(list, "pointerdown", 300, 300);
  pointer(list, "pointermove", 250, 260);

  expect(board.scrollLeft).toBe(250);
  expect(list.scrollTop).toBe(160);

  pointer(list, "pointerup", 250, 260);
  expect(screen.getByRole("region", { name: "统一流程看板" })).toBeTruthy();
});

it("ignores drags that start on an interactive control inside a column", () => {
  renderBoard();
  const { board, column, list } = elements();
  board.scrollLeft = 200;
  list.scrollTop = 120;
  const control = document.createElement("button");
  control.type = "button";
  column.appendChild(control);

  pointer(control, "pointerdown", 300, 300);
  pointer(control, "pointermove", 250, 260);

  expect(board.scrollLeft).toBe(200);
  expect(list.scrollTop).toBe(120);
});
