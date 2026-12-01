import { createContext, useContext, useEffect, type ReactNode } from "react";
import type { Task } from "../types";
import { useTaskboardI18n } from "../i18n";
import { ArchiveIcon, DeleteIcon, RefreshIcon } from "./SemanticIcons";

/**
 * Board-wide multi-select used for bulk archive / restore / delete. The
 * selection only lives in the browser; every bulk action is executed as the
 * same per-task request the single-card buttons use, so server-side guards
 * (active execution, active upload, version checks) still apply one by one.
 */
export interface BulkTaskSelection {
  active: boolean;
  selectedIds: ReadonlySet<string>;
  busy: boolean;
  setActive: (active: boolean) => void;
  toggle: (taskId: string) => void;
  setMany: (taskIds: readonly string[], selected: boolean) => void;
}

const BulkTaskSelectionContext = createContext<BulkTaskSelection | null>(null);

export const BulkTaskSelectionProvider = BulkTaskSelectionContext.Provider;

export function useBulkTaskSelection() {
  return useContext(BulkTaskSelectionContext);
}

/** Toolbar switch that enters or leaves bulk selection mode. */
export function BulkSelectionToggle({ className = "" }: { className?: string }) {
  const selection = useBulkTaskSelection();
  const { text } = useTaskboardI18n();
  if (!selection) return null;
  return (
    <button
      type="button"
      className={`bulk-selection-toggle${selection.active ? " is-active" : ""}${className ? ` ${className}` : ""}`}
      aria-pressed={selection.active}
      disabled={selection.busy}
      onClick={() => selection.setActive(!selection.active)}
    >
      {selection.active ? text("退出批量", "Exit bulk") : text("批量选择", "Select")}
    </button>
  );
}

/**
 * Transparent layer over a card while selection mode is on: a click anywhere on
 * the card toggles it instead of opening the task.
 */
export function BulkSelectOverlay({ task, label }: { task: Task; label?: string }) {
  const selection = useBulkTaskSelection();
  const { text } = useTaskboardI18n();
  if (!selection?.active) return null;
  const checked = selection.selectedIds.has(task.id);
  const name = label ?? `${task.externalKey ?? task.identifier} ${task.title}`;
  return (
    <label className={`bulk-select-overlay${checked ? " is-checked" : ""}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={selection.busy}
        aria-label={text(`选择 ${name}`, `Select ${name}`)}
        onChange={() => selection.toggle(task.id)}
      />
    </label>
  );
}

/** "Select all" checkbox for one column or list. */
export function BulkSelectAll({ tasks }: { tasks: readonly Task[] }) {
  const selection = useBulkTaskSelection();
  const { text } = useTaskboardI18n();
  if (!selection?.active) return null;
  const ids = tasks.map((task) => task.id);
  const selectedCount = ids.filter((id) => selection.selectedIds.has(id)).length;
  const all = ids.length > 0 && selectedCount === ids.length;
  return (
    <label className="bulk-select-all" title={text("全选本列", "Select all in this column")}>
      <input
        type="checkbox"
        checked={all}
        disabled={ids.length === 0 || selection.busy}
        ref={(element) => {
          if (element) element.indeterminate = selectedCount > 0 && !all;
        }}
        aria-label={text("全选本列", "Select all in this column")}
        onChange={() => selection.setMany(ids, !all)}
      />
      <span>{text("全选", "All")}</span>
    </label>
  );
}

export function BulkActionBar({
  tasks,
  busy,
  progress,
  onArchive,
  onRestore,
  onDelete,
  onClear,
  onExit,
}: {
  tasks: readonly Task[];
  busy: boolean;
  progress: { done: number; total: number } | null;
  onArchive: (tasks: Task[]) => void;
  onRestore: (tasks: Task[]) => void;
  onDelete: (tasks: Task[]) => void;
  onClear: () => void;
  onExit: () => void;
}) {
  const { text } = useTaskboardI18n();
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !busy) onExit();
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [busy, onExit]);
  const active = tasks.filter((task) => task.archivedAt === null && task.source !== "jira");
  const archived = tasks.filter((task) => task.archivedAt !== null && task.source !== "jira");
  const deletable = [...active, ...archived];
  return (
    <div className="bulk-action-bar" role="toolbar" aria-label={text("批量操作", "Bulk actions")}>
      <span className="bulk-action-count" aria-live="polite">
        {progress
          ? text(`处理中 ${progress.done}/${progress.total}`, `Working ${progress.done}/${progress.total}`)
          : text(`已选 ${tasks.length} 项`, `${tasks.length} selected`)}
      </span>
      <button
        type="button"
        disabled={busy || active.length === 0}
        onClick={() => onArchive(active)}
      >
        <ArchiveIcon />
        {text(`归档${active.length ? ` (${active.length})` : ""}`, `Archive${active.length ? ` (${active.length})` : ""}`)}
      </button>
      {archived.length > 0 && (
        <button type="button" disabled={busy} onClick={() => onRestore(archived)}>
          <RefreshIcon color="currentColor" />
          {text(`恢复 (${archived.length})`, `Restore (${archived.length})`)}
        </button>
      )}
      <button
        type="button"
        className="is-danger"
        disabled={busy || deletable.length === 0}
        onClick={() => onDelete(deletable)}
      >
        <DeleteIcon color="currentColor" />
        {text(`永久删除${deletable.length ? ` (${deletable.length})` : ""}`, `Delete${deletable.length ? ` (${deletable.length})` : ""}`)}
      </button>
      <button type="button" disabled={busy || tasks.length === 0} onClick={onClear}>
        {text("清空选择", "Clear")}
      </button>
      <button type="button" disabled={busy} onClick={onExit}>
        {text("完成", "Done")}
      </button>
    </div>
  );
}

export function BulkSelectionScope({ value, children }: { value: BulkTaskSelection | null; children: ReactNode }) {
  return <BulkTaskSelectionProvider value={value}>{children}</BulkTaskSelectionProvider>;
}
