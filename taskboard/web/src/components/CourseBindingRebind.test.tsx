import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTaskCourseBinding, rebindTaskCourseBinding } from "../api";
import { CourseBindingRebind } from "./CourseBindingRebind";

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getTaskCourseBinding: vi.fn(),
  rebindTaskCourseBinding: vi.fn(),
}));

const frozen = {
  bindingId: "binding-1",
  courseName: "课程001",
  actualRoot: "E:\\旧总路径",
  coursePath: "E:\\旧总路径\\课程001",
  currentRoot: "Z:\\新总路径",
  rebindable: true,
  blocker: null,
};

describe("course binding rebind", () => {
  afterEach(() => { cleanup(); vi.clearAllMocks(); });

  it("shows both roots and moves the course after confirmation", async () => {
    vi.mocked(getTaskCourseBinding).mockResolvedValue(frozen);
    const requeued = { id: "upload-1", status: "queued" } as never;
    vi.mocked(rebindTaskCourseBinding).mockResolvedValue({
      courseBinding: { ...frozen, actualRoot: "Z:\\新总路径", rebindable: false, blocker: "COURSE_BINDING_ALREADY_CURRENT" },
      uploads: [requeued],
    });
    const onRebound = vi.fn();
    render(<CourseBindingRebind taskId="task-1" taskVersion={7} onRebound={onRebound} />);

    expect(await screen.findByText(/E:\\旧总路径/)).toBeTruthy();
    expect(screen.getByText(/Z:\\新总路径/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Move to the current root and re-upload" }));
    expect(rebindTaskCourseBinding).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Move and re-upload" }));

    await waitFor(() => expect(onRebound).toHaveBeenCalledWith([requeued]));
    expect(rebindTaskCourseBinding).toHaveBeenCalledWith("task-1", 7, "E:\\旧总路径");
    expect(screen.getByText("This course already uses the current delivery root.")).toBeTruthy();
  });

  it("explains why a course with deliveries cannot move", async () => {
    vi.mocked(getTaskCourseBinding).mockResolvedValue({
      ...frozen, rebindable: false, blocker: "COURSE_BINDING_HAS_DELIVERIES",
    });
    render(<CourseBindingRebind taskId="task-1" taskVersion={7} onRebound={vi.fn()} />);

    expect(await screen.findByText("This course already has deliveries or writebacks and cannot move.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
