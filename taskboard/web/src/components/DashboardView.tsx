import { useState } from "react";

import "./DashboardView.css";
import processingAnimation from "../assets/figma-taskboard/loading-16.svg";
import { useTaskboardI18n } from "../i18n";
import type {
  TaskCardPresentation,
  TaskConversationItem,
} from "../taskConversations";
import type { Task } from "../types";
import { TaskConversationMenu } from "./TaskConversationMenu";

interface DashboardViewProps {
  tasks: Task[];
  presentations: Record<string, TaskCardPresentation>;
  /** Subject key to display name, so aggregated cards show which subject they come from. */
  subjectLabels?: Record<string, string>;
  onOpenTask: (task: Task) => void;
  onOpenConversation: (conversation: TaskConversationItem) => void;
}

const METRIC_TONES = ["progress", "review", "blocked", "done"] as const;
type AttentionFilter = "all" | "blocked" | "unread";

export function DashboardView({
  tasks,
  presentations,
  subjectLabels,
  onOpenTask,
  onOpenConversation,
}: DashboardViewProps) {
  const { text, statusLabel } = useTaskboardI18n();
  const [attentionFilter, setAttentionFilter] = useState<AttentionFilter>("all");
  const scopedTasks = tasks.filter((task) => task.status !== "canceled");
  const total = scopedTasks.length;
  const countOf = (status: Task["status"]) => (
    scopedTasks.filter((task) => task.status === status).length
  );
  const metrics = [
    { label: statusLabel("in_progress"), value: countOf("in_progress") },
    { label: statusLabel("in_review"), value: countOf("in_review") },
    { label: statusLabel("blocked"), value: countOf("blocked") },
    { label: statusLabel("done"), value: countOf("done") },
  ].map((metric, index) => ({ ...metric, tone: METRIC_TONES[index] }));

  // Every blocked card belongs here, whatever subject it comes from; unread
  // cards join it after them so blockers stay at the top of the list.
  const allAttentionItems = scopedTasks
    .filter((task) => task.status === "blocked" || presentations[task.id]?.unread)
    .sort((left, right) => (
      Number(right.status === "blocked") - Number(left.status === "blocked")
      || Number(Boolean(presentations[right.id]?.unread))
        - Number(Boolean(presentations[left.id]?.unread))
      || right.activityUpdatedAt.localeCompare(left.activityUpdatedAt)
    ));
  const attentionItems = allAttentionItems.filter((task) => (
    attentionFilter === "blocked"
      ? task.status === "blocked"
      : attentionFilter === "unread"
        ? Boolean(presentations[task.id]?.unread)
        : true
  ));
  const runningTasks = scopedTasks.filter((task) => presentations[task.id]?.processing.running);
  const nothingToWatch = allAttentionItems.length === 0 && runningTasks.length === 0;
  const blockedFilterActive = attentionFilter === "blocked";

  const subjectName = (task: Task) => {
    const subjectKey = task.feishuOrigin?.subjectKey;
    if (!subjectKey) return null;
    return subjectLabels?.[subjectKey]?.trim() || null;
  };

  const filterOptions: Array<{ value: AttentionFilter; label: string }> = [
    { value: "all", label: text("全部", "All") },
    { value: "blocked", label: text("受阻", "Blocked") },
    { value: "unread", label: text("未读", "Unread") },
  ];

  return (
    <div className="dashboard-view">
      <div className="dashboard-content">
        <div className="dashboard-metrics">
          {metrics.map((metric) => {
            const percent = total ? Math.round((metric.value / total) * 100) : 0;
            const content = (
              <>
                <span className="dashboard-metric-label">{metric.label}</span>
                <div className="dashboard-metric-value">
                  <strong>{metric.value}</strong>
                  <b>{percent}%</b>
                </div>
                <span className="dashboard-metric-meter" aria-hidden="true">
                  <i style={{ width: `${percent}%` }} />
                </span>
              </>
            );
            return metric.tone === "blocked" ? (
              <button
                type="button"
                className={`dashboard-metric tone-blocked is-filterable${blockedFilterActive ? " is-active" : ""}`}
                aria-pressed={blockedFilterActive}
                onClick={() => setAttentionFilter((current) => (
                  current === "blocked" ? "all" : "blocked"
                ))}
                key={metric.label}
              >
                {content}
              </button>
            ) : (
              <article className={`dashboard-metric tone-${metric.tone}`} key={metric.label}>
                {content}
              </article>
            );
          })}
        </div>

        {nothingToWatch ? (
          <div className="dashboard-idle">
            <strong>{text("当前没有需要处理的任务", "Nothing needs attention right now")}</strong>
            <span>{text(
              "受阻和运行中的剪辑会显示在这里。",
              "Blocked and running edits will show up here.",
            )}</span>
          </div>
        ) : (
          <div className="dashboard-grid">
            <section className="dashboard-panel dashboard-attention-panel">
              <header>
                <span>{text("需要关注", "Needs attention")}</span>
                <div className="dashboard-attention-tools">
                  <div className="dashboard-attention-filters" role="group" aria-label={text("筛选需要关注", "Filter needs attention")}>
                    {filterOptions.map((option) => (
                      <button
                        type="button"
                        className={attentionFilter === option.value ? "is-active" : undefined}
                        aria-pressed={attentionFilter === option.value}
                        onClick={() => setAttentionFilter(option.value)}
                        key={option.value}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                  <b>{attentionItems.length}</b>
                </div>
              </header>
              <div className="dashboard-task-list">
                {attentionItems.length ? attentionItems.map((task) => {
                  const subject = subjectName(task);
                  const unread = Boolean(presentations[task.id]?.unread);
                  return (
                    <button
                      type="button"
                      className="dashboard-attention-row"
                      onClick={() => onOpenTask(task)}
                      key={task.id}
                    >
                      <span className="dashboard-attention-mark" aria-hidden="true">
                        {unread && <i />}
                      </span>
                      <span className="dashboard-attention-copy">
                        <strong>{task.title}</strong>
                        <small>
                          {subject ? `${subject} · ` : ""}ID: {task.externalKey ?? task.identifier}
                        </small>
                      </span>
                      <span className={`dashboard-attention-status tone-${task.status === "blocked" ? "blocked" : "unread"}`}>
                        {task.status === "blocked" ? statusLabel("blocked") : text("未读", "Unread")}
                      </span>
                    </button>
                  );
                }) : (
                  <div className="dashboard-empty">{text(
                    "没有符合当前筛选的议题",
                    "No issues match this filter",
                  )}</div>
                )}
              </div>
            </section>

            <section className="dashboard-panel dashboard-running-panel">
              <header>
                <span>{text("运行中对话", "Active conversations")}</span>
                <b>{runningTasks.length}</b>
              </header>
              <div className="dashboard-task-list">
                {runningTasks.length ? runningTasks.map((task) => {
                  const subject = subjectName(task);
                  return (
                    <article
                      className="dashboard-running-card"
                      key={task.id}
                      onClick={() => onOpenTask(task)}
                    >
                      <button
                        type="button"
                        className="dashboard-running-open"
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpenTask(task);
                        }}
                      >
                        <small>
                          {subject ? `${subject} · ` : ""}ID: {task.externalKey ?? task.identifier}
                        </small>
                        <strong>{task.title}</strong>
                      </button>
                      <div className="dashboard-running-footer">
                        <span className="task-processing is-running">
                          <img className="task-processing-glyph" src={processingAnimation} alt="" aria-hidden="true" />
                          <span className="task-processing-label">{text("正在处理…", "Processing…")}</span>
                        </span>
                        <TaskConversationMenu
                          conversations={presentations[task.id].conversations}
                          onOpenConversation={onOpenConversation}
                        />
                      </div>
                    </article>
                  );
                }) : (
                  <div className="dashboard-empty">{text("当前没有运行中的对话", "No active conversations")}</div>
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
