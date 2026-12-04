import { vmApprovalJobIdForTaskRun } from "./vm-approval-workflow.mjs";

/**
 * The blocked runs whose VM download is exactly this finished job. A run's approval job id is
 * derived from its task and run, so a job can be matched back without an extra table.
 */
export function selectRunsForReadyJob(runs, jobId) {
  if (!Array.isArray(runs) || typeof jobId !== "string" || jobId === "") return [];
  return runs.filter((run) => run && typeof run.taskId === "string" && typeof run.runId === "string"
    && vmApprovalJobIdForTaskRun(run.taskId, run.runId) === jobId);
}
