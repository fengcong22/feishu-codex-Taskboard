export const VM_PACKAGE_COLUMNS = Object.freeze(
  [
    ["todo", "待处理", "Ready"],
    ["materials", "素材准备", "Materials"],
    ["queued", "排队中", "Queued"],
    ["editing", "剪辑中", "Editing"],
    ["feishu_delivery", "回写飞书", "Feishu delivery"],
    ["awaiting_feishu_review", "等待飞书审核", "Awaiting Feishu review"],
    ["nas_upload", "上传 NAS", "NAS upload"],
    ["completed", "已完成", "Completed"],
    ["needs_attention", "需要处理", "Needs attention"],
  ].map(([id, zh, en]) => Object.freeze({ id, zh, en })),
);

/**
 * Presentation metadata for the VM board columns. Icons/tone mirror the ZIP
 * unified board so both package boards share one header language; the tone
 * maps to an existing `status-icon-*` colour class.
 */
export const VM_PACKAGE_COLUMN_META = Object.freeze({
  todo: Object.freeze({
    icon: "statusTodo",
    tone: "todo",
    zhDescription: "任务已登记，等待本机自动流程接手。",
    enDescription: "The task is registered and waiting for the local automatic workflow.",
  }),
  materials: Object.freeze({
    icon: "attachment",
    tone: "queued",
    zhDescription: "正在申请、审批或下载源视频。",
    enDescription: "Requesting, approving, or downloading the source video.",
  }),
  queued: Object.freeze({
    icon: "statusStarted",
    tone: "queued",
    zhDescription: "等待可用的渲染名额。",
    enDescription: "Waiting for an available render slot.",
  }),
  editing: Object.freeze({
    icon: "play",
    tone: "progress",
    zhDescription: "AI 正在规划、剪辑并渲染成片。",
    enDescription: "AI is planning, editing, and rendering the video.",
  }),
  feishu_delivery: Object.freeze({
    icon: "send",
    tone: "progress",
    zhDescription: "成片已就绪，正在回写飞书进度或附件说明。",
    enDescription: "The video is ready; progress or notes are being written back to Feishu.",
  }),
  awaiting_feishu_review: Object.freeze({
    icon: "conversation",
    tone: "review",
    zhDescription: "成片已交付，等待飞书审核。",
    enDescription: "Delivered and waiting for Feishu review.",
  }),
  nas_upload: Object.freeze({
    icon: "folder",
    tone: "progress",
    zhDescription: "审核通过后，成片正在归档到 NAS。",
    enDescription: "Archiving the approved video to NAS.",
  }),
  completed: Object.freeze({
    icon: "statusDone",
    tone: "done",
    zhDescription: "NAS 归档已确认，业务流程完成。",
    enDescription: "NAS archive confirmed; the workflow is complete.",
  }),
  needs_attention: Object.freeze({
    icon: "alert",
    tone: "blocked",
    zhDescription: "运行出错或需要人工处理后才能继续。",
    enDescription: "The run needs attention before it can continue.",
  }),
});

export function scopedPackageTasks(tasks, { subjectKey, packageAlias }) {
  return (Array.isArray(tasks) ? tasks : []).filter(
    (task) =>
      task.archivedAt == null &&
      task.feishuOrigin?.source === "feishu-base" &&
      task.feishuOrigin.subjectKey === subjectKey &&
      task.feishuOrigin.packageAlias === packageAlias,
  );
}

export function packageBoardChoices(packages, tasks, activeAlias) {
  const choices = new Map();
  for (const item of packages ?? [])
    choices.set(item.alias, {
      ...item,
      name: item.identity?.displayName || item.name,
      historical: false,
      workflowTemplate: item.workflowTemplate ?? {
        id: "document_draft_zip",
        version: 1,
      },
    });
  for (const task of tasks ?? []) {
    const alias =
      task.feishuOrigin?.source === "feishu-base"
        ? task.feishuOrigin.packageAlias
        : null;
    const template = task.feishuPackageSnapshot?.workflowTemplate;
    if (alias && template && !choices.has(alias))
      choices.set(alias, {
        alias,
        name: alias,
        workflowTemplate: template,
        historical: true,
      });
  }
  if (activeAlias && !choices.has(activeAlias))
    choices.set(activeAlias, {
      alias: activeAlias,
      name: activeAlias,
      historical: true,
      workflowTemplate: null,
    });
  return [...choices.values()];
}

function stageFor(task, evidence) {
  if (!evidence)
    return task.status === "todo"
      ? "todo"
      : task.status === "queued"
        ? "queued"
        : "needs_attention";
  if (["blocked", "needs_attention"].includes(evidence.state))
    return "needs_attention";
  const archive = evidence.archive;
  if (archive && archive.sourceRunId === evidence.runId) {
    if (archive.state === "published") return "completed";
    if (["conflict", "dead_letter"].includes(archive.state))
      return "needs_attention";
    return "nas_upload";
  }
  if (evidence.state === "waiting_materials")
    return ["auth_required", "needs_attention", "dead_letter", "rejected", "canceled"].includes(evidence.approvalStatus)
      ? "needs_attention" : "materials";
  if (evidence.state === "completed") {
    const writeback = evidence.writeback?.completed;
    if (writeback?.state === "dead_letter") return "needs_attention";
    return writeback && !["succeeded", "skipped"].includes(writeback.state)
      ? "feishu_delivery"
      : "awaiting_feishu_review";
  }
  if (
    ["rendered", "delivery_pending", "delivery_confirmed"].includes(
      evidence.state,
    )
  )
    return "feishu_delivery";
  if (evidence.waitingForSlot || task.status === "queued") return "queued";
  return [
    "ready",
    "preparing",
    "prepared",
    "planning",
    "planned",
    "rendering",
  ].includes(evidence.state)
    ? "editing"
    : "todo";
}

/** Project authoritative evidence without changing generic task statuses or advancing a workflow. */
export function projectVmPackageBoard(tasks, status, scope) {
  const groups = Object.fromEntries(
    VM_PACKAGE_COLUMNS.map((column) => [column.id, []]),
  );
  if (
    !status ||
    status.subjectKey !== scope.subjectKey ||
    status.packageAlias !== scope.packageAlias
  )
    return { groups, history: [] };
  const evidenceByTask = new Map(
    (status.tasks ?? []).map((item) => [item.taskId, item]),
  );
  const records = new Map();
  for (const task of scopedPackageTasks(tasks, scope)) {
    if (["backlog", "canceled"].includes(task.status)) continue;
    if (
      task.feishuPackageSnapshot?.workflowTemplate?.id !== "vm_pmo_review_video"
    )
      continue;
    const recordId = task.feishuOrigin.recordId;
    const entries = records.get(recordId) ?? [];
    const evidence = evidenceByTask.get(task.id) ?? null;
    entries.push({ task, evidence, stage: stageFor(task, evidence) });
    records.set(recordId, entries);
  }
  const history = [];
  for (const entries of records.values()) {
    const parents = new Set(
      entries.map((item) => item.evidence?.parentTaskId).filter(Boolean),
    );
    entries.sort(
      (a, b) =>
        Number(parents.has(a.task.id)) - Number(parents.has(b.task.id)) ||
        (Date.parse(b.task.createdAt) || 0) -
          (Date.parse(a.task.createdAt) || 0) ||
        b.task.id.localeCompare(a.task.id),
    );
    const [latest, ...previous] = entries;
    groups[latest.stage].push({ ...latest, roundCount: entries.length });
    history.push(...previous);
  }
  return { groups, history };
}
