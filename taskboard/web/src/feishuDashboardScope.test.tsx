import { describe, expect, it } from "vitest";
import { packageDashboardProjectIds } from "./feishuDashboardScope";
import type { FeishuSubjectConfig } from "./types";

function subject(
  projectId: string,
  overrides: Partial<FeishuSubjectConfig> = {},
): FeishuSubjectConfig {
  return {
    subjectKey: `subject-${projectId}`,
    baseToken: "base-a",
    baseName: "剪辑包",
    tableId: "table",
    tableName: "语文",
    projectId,
    displayEnabled: true,
    lifecycle: "enabled",
    configVersion: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  } as FeishuSubjectConfig;
}

describe("packageDashboardProjectIds", () => {
  it("aggregates every subject running the active package across bases", () => {
    const current = subject("project-zh", { activePackageAlias: "pkg-a" });
    const subjects = [
      current,
      subject("project-math", { activePackageAlias: "pkg-a", baseToken: "base-b" }),
      subject("project-other", { activePackageAlias: "pkg-b" }),
    ];

    expect(new Set(packageDashboardProjectIds(subjects, current, "project-zh")))
      .toEqual(new Set(["project-zh", "project-math"]));
  });

  it("matches a draft package route when no active package is saved", () => {
    const current = subject("project-zh", {
      packageRoute: {
        routeMode: "fixed",
        packageAlias: "pkg-a",
        subjectCodeFieldId: null,
        branchMap: null,
      },
    });
    const subjects = [
      current,
      subject("project-math", { activePackageAlias: "pkg-a", baseToken: "base-b" }),
    ];

    expect(packageDashboardProjectIds(subjects, current, "project-zh"))
      .toEqual(expect.arrayContaining(["project-zh", "project-math"]));
  });

  it("falls back to the same Base when the subject has no package", () => {
    const current = subject("project-zh");
    const subjects = [
      current,
      subject("project-math", { baseToken: "base-a" }),
      subject("project-other", { baseToken: "base-b" }),
    ];

    expect(new Set(packageDashboardProjectIds(subjects, current, "project-zh")))
      .toEqual(new Set(["project-zh", "project-math"]));
  });

  it("leaves hidden or disabled subjects out but keeps the selected one", () => {
    const current = subject("project-zh", { activePackageAlias: "pkg-a" });
    const subjects = [
      current,
      subject("project-hidden", {
        activePackageAlias: "pkg-a",
        displayEnabled: false,
      }),
      subject("project-draft", {
        lifecycle: "draft",
        configVersion: 2,
      }),
      subject("project-enabled", { activePackageAlias: "pkg-a" }),
    ];

    expect(new Set(packageDashboardProjectIds(subjects, current, "project-zh")))
      .toEqual(new Set(["project-zh", "project-enabled"]));
  });

  it("includes a subject edited as a draft while its active version still runs the package", () => {
    const current = subject("project-zh", {
      activePackageAlias: "pkg-a",
      lifecycle: "draft",
    });
    const subjects = [
      current,
      subject("project-math", {
        activePackageAlias: "pkg-a",
        lifecycle: "draft",
      }),
    ];

    expect(new Set(packageDashboardProjectIds(subjects, current, "project-zh")))
      .toEqual(new Set(["project-zh", "project-math"]));
  });

  it("deduplicates project ids and keeps the selected project without a subject", () => {
    const current = subject("project-zh", { activePackageAlias: "pkg-a" });
    const subjects = [
      current,
      subject("project-zh", { subjectKey: "another-table", activePackageAlias: "pkg-a" }),
    ];

    expect(packageDashboardProjectIds(subjects, current, "project-zh")).toEqual(["project-zh"]);
    expect(packageDashboardProjectIds(subjects, null, "project-zh")).toEqual(["project-zh"]);
  });
});
