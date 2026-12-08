import type { FeishuSubjectConfig } from "./types";

/**
 * The package dashboard shows every subject that runs the selected package, so
 * blockers and running runs from other subjects are visible on the same page.
 * Subjects without an active package fall back to their Base, and the selected
 * subject's project is always included so its own work never disappears.
 */
export function packageDashboardProjectIds(
  subjects: FeishuSubjectConfig[],
  current: FeishuSubjectConfig | null,
  selectedProjectId: string,
): string[] {
  if (!current) return [selectedProjectId];
  const alias = current.activePackageAlias ?? current.packageRoute?.packageAlias ?? null;
  const enabled = subjects.filter((subject) => (
    subject.displayEnabled && subject.lifecycle === "enabled"
  ));
  const matches = alias
    ? enabled.filter((subject) => (
        (subject.activePackageAlias ?? subject.packageRoute?.packageAlias) === alias
      ))
    : enabled.filter((subject) => subject.baseToken === current.baseToken);
  const projectIds = new Set(matches.map((subject) => subject.projectId).filter(Boolean));
  projectIds.add(selectedProjectId);
  return [...projectIds];
}
