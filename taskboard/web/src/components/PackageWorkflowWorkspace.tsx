import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  getPackageWorkflowBoard,
  listFeishuPackages,
  savePackageWorkflowBoard,
} from "../api";
import { useTaskboardI18n } from "../i18n";
import type {
  ActorIdentity,
  FeishuPackageSummary,
  PackageBoardEvidence,
  PackageBoardResponse,
  PackageBoardSettings,
  PackageBoardStage,
  Task,
  TaskDraft,
} from "../types";
import type {
  TaskCardPresentation,
  TaskConversationItem,
} from "../taskConversations";
import { TaskCard } from "./TaskCard";
import { PackageWorkflowControls } from "./PackageWorkflowControls";
import { PackageWorkflowCardActions } from "./PackageWorkflowCardActions";
import { DeleteIcon } from "./SemanticIcons";
import { LinearIcon, type LinearIconName } from "./LinearIcon";
import { BulkSelectAll } from "./BulkTaskSelection";
import {
  EMPTY_TASK_FILTERS,
  matchesTaskFilters as matchFilters,
  matchesTaskSearch,
  taskFilterCount,
  type TaskFilters,
} from "../taskFilters";
// @ts-expect-error Pure projection is covered by node:test.
import { packageBoardChoices, projectVmPackageBoard, scopedPackageTasks, VM_PACKAGE_COLUMN_META, VM_PACKAGE_COLUMNS } from "../packageWorkflowBoard.mjs";
// @ts-expect-error Pure layout helpers are covered by node:test.
import { columnWidthPx, normalizeUnifiedWorkflowLayout, readUnifiedWorkflowLayout, resetUnifiedWorkflowLayout, writeUnifiedWorkflowLayout } from "../unifiedWorkflowLayout.mjs";

type Choice = {
  alias: string;
  name: string;
  historical: boolean;
  workflowTemplate: { id: string; version: number } | null;
};
type Item = {
  task: Task;
  evidence: PackageBoardEvidence | null;
  stage: PackageBoardStage;
  roundCount: number;
};
export type PackageBoardScope = {
  subjectKey: string;
  packageAlias: string;
  stageIds: PackageBoardStage[];
};
type Props = {
  enabled?: boolean;
  projectId: string;
  subjectKey: string;
  activePackageAlias?: string | null;
  tasks: Task[];
  historicalTasks?: Task[];
  refreshKey: number;
  search?: string;
  filters?: TaskFilters;
  presentations: Record<string, TaskCardPresentation>;
  now: number;
  availableLabels: string[];
  currentUser: ActorIdentity;
  showCover: boolean;
  showBody: boolean;
  onOpenTask: (task: Task) => void;
  onUpdate: (task: Task, changes: Partial<TaskDraft>) => Promise<Task>;
  onCreateLabel: (label: string) => Promise<void>;
  onOpenConversation: (conversation: TaskConversationItem) => void;
  onArchiveTask: (task: Task) => void;
  onDeleteTask: (task: Task) => void;
  onScopeChange?: (scope: PackageBoardScope | null) => void;
  renderZipBoard: (scope: {
    tasks: Task[];
    settings: PackageBoardSettings | null;
    packageAlias: string | null;
  }) => ReactNode;
};
const ZIP_COLUMNS = [
  ["todo", "待处理", "Ready"],
  ["queued", "排队中", "Queued"],
  ["in_progress", "处理中", "Processing"],
  ["blocked", "需要处理", "Needs attention"],
  ["in_review", "待验收", "Review"],
  ["completed_editing", "已完成剪辑", "Editing complete"],
  ["upload_queue", "上传队列", "Upload queue"],
  ["uploading", "上传中", "Uploading"],
  ["uploaded", "已上传", "Uploaded"],
].map(([id, zh, en]) => ({ id: id as PackageBoardStage, zh, en }));
const EMPTY_PRESENTATION: TaskCardPresentation = {
  conversations: [],
  unread: false,
  processing: { running: false, completed: null, total: null, startedAt: null },
};
const selectionKey = (subjectKey: string) =>
  `taskboard.package-board-selection.v1.${encodeURIComponent(subjectKey)}`;
function readSelection(subjectKey: string) {
  try {
    return localStorage.getItem(selectionKey(subjectKey));
  } catch {
    return null;
  }
}
function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type VmLayout = {
  columnWidthPreset: "narrow" | "standard" | "wide";
  cardDensity: "compact" | "comfortable";
  boardScrollLeft: number;
  columnScrollTop: Record<string, number>;
  zipExpansion: Record<string, boolean>;
};
const EMPTY_VM_LAYOUT: VmLayout = {
  columnWidthPreset: "standard",
  cardDensity: "comfortable",
  boardScrollLeft: 0,
  columnScrollTop: {},
  zipExpansion: {},
};

// Dragging the board background pans it horizontally; dragging inside a
// column (header or blank space, never a card or control) pans the column
// vertically and the board horizontally, matching the ZIP unified board.
const PAN_THRESHOLD_PX = 6;
const LAYOUT_WRITE_DELAY_MS = 120;

type PanState = {
  pointerId: number;
  startX: number;
  startY: number;
  startScrollLeft: number;
  startScrollTop: number;
  startBoardScrollLeft?: number;
  captured: boolean;
};

function isInteractivePanTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    Boolean(
      target.closest("button,a,input,select,textarea,[draggable='true']"),
    )
  );
}

function canPanBoardBlankArea(target: EventTarget | null) {
  if (!(target instanceof Element) || isInteractivePanTarget(target)) return false;
  // Columns own their own vertical scroll surface; the board gesture is only
  // for the grid background and gaps between columns.
  return !target.closest(".unified-workflow-column");
}

export function PackageWorkflowWorkspace({ enabled = true, ...props }: Props) {
  const { text, language } = useTaskboardI18n();
  const [packages, setPackages] = useState<FeishuPackageSummary[]>([]);
  const [selected, setSelected] = useState<{
    subjectKey: string;
    alias: string | null;
  }>(() => ({
    subjectKey: props.subjectKey,
    alias: readSelection(props.subjectKey) ?? props.activePackageAlias ?? null,
  }));
  const [board, setBoard] = useState<PackageBoardResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const choices = useMemo(
    () =>
      packageBoardChoices(
        packages,
        [...props.tasks, ...(props.historicalTasks ?? [])],
        props.activePackageAlias,
      ) as Choice[],
    [packages, props.tasks, props.historicalTasks, props.activePackageAlias],
  );
  const selectedAlias =
    selected.subjectKey === props.subjectKey &&
    choices.some((choice) => choice.alias === selected.alias)
      ? selected.alias
      : (choices.find(
          (choice) =>
            choice.alias ===
            (readSelection(props.subjectKey) ?? props.activePackageAlias),
        )?.alias ??
        choices[0]?.alias ??
        null);
  const choice = choices.find((item) => item.alias === selectedAlias);
  const scopeKey = JSON.stringify([props.subjectKey, selectedAlias]);
  const currentScope = useRef(scopeKey);
  currentScope.current = scopeKey;
  const currentBoard =
    board?.settings.subjectKey === props.subjectKey &&
    board.settings.packageAlias === selectedAlias
      ? board
      : null;
  const activeView = currentBoard?.settings.views.find(
    (view) => view.id === currentBoard.settings.activeViewId,
  );
  const stageIds = activeView?.stageIds ?? [];
  const isVm = choice?.workflowTemplate?.id === "vm_pmo_review_video";
  const columns = isVm
    ? (VM_PACKAGE_COLUMNS as typeof ZIP_COLUMNS)
    : ZIP_COLUMNS;
  // The VM board shares the unified board's layout state (column width, card
  // density, scroll positions), but stores it under its own view scope so
  // toggling one board never moves the other.
  const vmViewId = `vm:${selectedAlias ?? ""}:${currentBoard?.settings.activeViewId ?? "all"}`;
  const vmLayoutKey = stageIds.join(",");
  const vmLayoutStageIds = useMemo(
    () => (vmLayoutKey ? vmLayoutKey.split(",") : []),
    [vmLayoutKey],
  );
  const [vmLayout, setVmLayout] = useState<VmLayout>(() => EMPTY_VM_LAYOUT);
  const vmLayoutRef = useRef<VmLayout>(vmLayout);
  vmLayoutRef.current = vmLayout;
  const vmBoardElementRef = useRef<HTMLDivElement | null>(null);
  const vmColumnElementRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const vmLayoutWriteTimerRef = useRef<number | null>(null);
  const vmBoardPanRef = useRef<PanState | null>(null);
  const vmColumnPanRef = useRef<{
    stage: PackageBoardStage;
    target: HTMLElement | null;
    state: PanState;
  } | null>(null);
  const [vmPanSurface, setVmPanSurface] = useState<"board" | "column" | null>(
    null,
  );

  const clearVmPanStates = useCallback(() => {
    const boardPan = vmBoardPanRef.current;
    if (
      boardPan &&
      vmBoardElementRef.current?.hasPointerCapture?.(boardPan.pointerId)
    ) {
      vmBoardElementRef.current.releasePointerCapture(boardPan.pointerId);
    }
    const columnPan = vmColumnPanRef.current;
    if (columnPan?.target?.hasPointerCapture?.(columnPan.state.pointerId)) {
      columnPan.target.releasePointerCapture(columnPan.state.pointerId);
    }
    vmBoardPanRef.current = null;
    vmColumnPanRef.current = null;
    setVmPanSurface(null);
  }, []);

  const restoreVmScrollPositions = useCallback(() => {
    const board = vmBoardElementRef.current;
    if (board) board.scrollLeft = vmLayoutRef.current.boardScrollLeft;
    for (const stageId of vmLayoutStageIds) {
      const column = vmColumnElementRefs.current[stageId];
      if (column) {
        column.scrollTop = vmLayoutRef.current.columnScrollTop[stageId] ?? 0;
      }
    }
  }, [vmLayoutStageIds]);

  const queueVmLayoutWrite = useCallback(() => {
    if (typeof window === "undefined" || vmLayoutWriteTimerRef.current !== null) {
      return;
    }
    vmLayoutWriteTimerRef.current = window.setTimeout(() => {
      vmLayoutWriteTimerRef.current = null;
      writeUnifiedWorkflowLayout(
        props.projectId,
        vmViewId,
        vmLayoutRef.current,
        vmLayoutStageIds,
      );
    }, LAYOUT_WRITE_DELAY_MS);
  }, [props.projectId, vmViewId, vmLayoutStageIds]);

  const updateVmLayout = useCallback(
    (patch: Partial<VmLayout>, reset = false) => {
      if (reset) {
        const defaults = resetUnifiedWorkflowLayout(
          props.projectId,
          vmViewId,
          vmLayoutStageIds,
        ) as VmLayout;
        vmLayoutRef.current = defaults;
        setVmLayout(defaults);
        clearVmPanStates();
        restoreVmScrollPositions();
        return;
      }
      const current = vmLayoutRef.current;
      const next = normalizeUnifiedWorkflowLayout(
        {
          ...current,
          ...patch,
          columnScrollTop: {
            ...current.columnScrollTop,
            ...(patch.columnScrollTop ?? {}),
          },
          zipExpansion: {
            ...current.zipExpansion,
            ...(patch.zipExpansion ?? {}),
          },
        },
        vmLayoutStageIds,
      ) as VmLayout;
      vmLayoutRef.current = next;
      setVmLayout(next);
      queueVmLayoutWrite();
    },
    [
      clearVmPanStates,
      props.projectId,
      queueVmLayoutWrite,
      restoreVmScrollPositions,
      vmLayoutStageIds,
      vmViewId,
    ],
  );

  useLayoutEffect(() => {
    if (!isVm) return;
    clearVmPanStates();
    if (
      vmLayoutWriteTimerRef.current !== null &&
      typeof window !== "undefined"
    ) {
      window.clearTimeout(vmLayoutWriteTimerRef.current);
      vmLayoutWriteTimerRef.current = null;
    }
    const loaded = readUnifiedWorkflowLayout(
      props.projectId,
      vmViewId,
      vmLayoutStageIds,
    ) as VmLayout;
    vmLayoutRef.current = loaded;
    setVmLayout(loaded);
    restoreVmScrollPositions();
  }, [
    clearVmPanStates,
    isVm,
    props.projectId,
    restoreVmScrollPositions,
    vmViewId,
    vmLayoutStageIds,
  ]);

  const vmBoardReady = isVm && Boolean(currentBoard) && !loading;
  useLayoutEffect(() => {
    if (!vmBoardReady) return;
    restoreVmScrollPositions();
  }, [restoreVmScrollPositions, vmBoardReady]);

  useEffect(
    () => () => {
      clearVmPanStates();
      if (
        vmLayoutWriteTimerRef.current !== null &&
        typeof window !== "undefined"
      ) {
        window.clearTimeout(vmLayoutWriteTimerRef.current);
        vmLayoutWriteTimerRef.current = null;
      }
    },
    [clearVmPanStates],
  );

  useEffect(() => {
    const onPointerEnd = (event: PointerEvent) => {
      const boardPan = vmBoardPanRef.current;
      const columnPan = vmColumnPanRef.current;
      if (
        boardPan?.pointerId === event.pointerId ||
        columnPan?.state.pointerId === event.pointerId
      ) {
        clearVmPanStates();
      }
    };
    window.addEventListener("pointerup", onPointerEnd, true);
    window.addEventListener("pointercancel", onPointerEnd, true);
    return () => {
      window.removeEventListener("pointerup", onPointerEnd, true);
      window.removeEventListener("pointercancel", onPointerEnd, true);
    };
  }, [clearVmPanStates]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") clearVmPanStates();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [clearVmPanStates]);

  const handleVmBoardScroll = useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      updateVmLayout({ boardScrollLeft: event.currentTarget.scrollLeft });
    },
    [updateVmLayout],
  );

  const handleVmColumnScroll = useCallback(
    (stage: PackageBoardStage, scrollTop: number) => {
      updateVmLayout({ columnScrollTop: { [stage]: scrollTop } });
    },
    [updateVmLayout],
  );

  const handleVmBoardPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !canPanBoardBlankArea(event.target)) return;
      clearVmPanStates();
      vmBoardPanRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startScrollLeft: event.currentTarget.scrollLeft,
        startScrollTop: event.currentTarget.scrollTop,
        captured: false,
      };
    },
    [clearVmPanStates],
  );

  const handleVmBoardPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const pan = vmBoardPanRef.current;
      const board = event.currentTarget;
      if (!pan || pan.pointerId !== event.pointerId) return;
      const deltaX = event.clientX - pan.startX;
      if (!pan.captured && Math.abs(deltaX) < PAN_THRESHOLD_PX) return;
      if (!pan.captured) {
        try {
          board.setPointerCapture(event.pointerId);
        } catch {
          /* pointer already ended */
        }
        pan.captured = true;
        setVmPanSurface("board");
      }
      event.preventDefault();
      board.scrollLeft = Math.max(0, pan.startScrollLeft - deltaX);
    },
    [],
  );

  const handleVmColumnPointerDown = useCallback(
    (stage: PackageBoardStage, event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || isInteractivePanTarget(event.target)) return;
      if (
        event.target instanceof Element &&
        event.target.closest(".unified-workflow-item")
      ) {
        return;
      }
      clearVmPanStates();
      const column = vmColumnElementRefs.current[stage];
      vmColumnPanRef.current = {
        stage,
        target: event.currentTarget,
        state: {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startScrollLeft: column?.scrollLeft ?? 0,
          startScrollTop: column?.scrollTop ?? 0,
          startBoardScrollLeft: vmBoardElementRef.current?.scrollLeft ?? 0,
          captured: false,
        },
      };
    },
    [clearVmPanStates],
  );

  const handleVmColumnPointerMove = useCallback(
    (stage: PackageBoardStage, event: ReactPointerEvent<HTMLElement>) => {
      const pan = vmColumnPanRef.current;
      const column = vmColumnElementRefs.current[stage];
      if (
        !pan ||
        pan.stage !== stage ||
        pan.state.pointerId !== event.pointerId ||
        !column
      ) {
        return;
      }
      const deltaX = event.clientX - pan.state.startX;
      const deltaY = event.clientY - pan.state.startY;
      if (
        !pan.state.captured &&
        Math.max(Math.abs(deltaX), Math.abs(deltaY)) < PAN_THRESHOLD_PX
      ) {
        return;
      }
      if (!pan.state.captured) {
        const captureTarget = pan.target ?? event.currentTarget;
        pan.target = captureTarget;
        try {
          captureTarget.setPointerCapture?.(event.pointerId);
        } catch {
          /* pointer already ended */
        }
        pan.state.captured = true;
        setVmPanSurface("column");
      }
      event.preventDefault();
      column.scrollTop = Math.max(0, pan.state.startScrollTop - deltaY);
      const board = vmBoardElementRef.current;
      if (board && typeof pan.state.startBoardScrollLeft === "number") {
        board.scrollLeft = Math.max(0, pan.state.startBoardScrollLeft - deltaX);
      }
    },
    [],
  );

  const handleVmBoardPointerUp = useCallback(
    () => clearVmPanStates(),
    [clearVmPanStates],
  );
  const handleVmBoardPointerCancel = useCallback(
    () => clearVmPanStates(),
    [clearVmPanStates],
  );
  const handleVmColumnPointerUp = useCallback(
    () => clearVmPanStates(),
    [clearVmPanStates],
  );
  const handleVmColumnPointerCancel = useCallback(
    () => clearVmPanStates(),
    [clearVmPanStates],
  );

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void listFeishuPackages(controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setPackages(value);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setError(errorText(error));
      });
    return () => controller.abort();
  }, [enabled, props.refreshKey]);
  useEffect(() => {
    props.onScopeChange?.(
      enabled && selectedAlias
        ? {
            subjectKey: props.subjectKey,
            packageAlias: selectedAlias,
            stageIds,
          }
        : null,
    );
    // Scope is derived from immutable identifiers, not the poll response identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    props.subjectKey,
    selectedAlias,
    stageIds.join(","),
    props.onScopeChange,
  ]);
  useEffect(() => {
    setShowHistory(false);
    setError(null);
    setLoading(Boolean(enabled && selectedAlias));
    if (!enabled || !selectedAlias) return;
    let disposed = false;
    let controller: AbortController | null = null;
    let timeout: ReturnType<typeof setTimeout>;
    let entering = true;
    const captured = scopeKey;
    async function refresh() {
      controller = new AbortController();
      try {
        const value = await getPackageWorkflowBoard(
          props.subjectKey,
          selectedAlias!,
          controller.signal,
        );
        if (disposed || currentScope.current !== captured) return;
        const useDefault = entering;
        entering = false;
        setBoard((previous) => {
          const sameScope =
            previous?.settings.subjectKey === value.settings.subjectKey &&
            previous.settings.packageAlias === value.settings.packageAlias;
          if (sameScope && previous.settings.revision > value.settings.revision)
            return { ...value, settings: previous.settings };
          const activeViewId = useDefault
            ? value.settings.defaultViewId
            : sameScope &&
                previous.settings.revision === value.settings.revision
              ? previous.settings.activeViewId
              : value.settings.activeViewId;
          return { ...value, settings: { ...value.settings, activeViewId } };
        });
        setError(null);
      } catch (error) {
        if (!disposed && currentScope.current === captured)
          setError(errorText(error));
      } finally {
        if (!disposed && currentScope.current === captured) {
          setLoading(false);
          timeout = setTimeout(() => void refresh(), 5000);
        }
      }
    }
    void refresh();
    return () => {
      disposed = true;
      controller?.abort();
      clearTimeout(timeout);
    };
  }, [enabled, scopeKey, reload]);
  async function save(settings: PackageBoardSettings) {
    const captured = scopeKey;
    const result = await savePackageWorkflowBoard(settings);
    if (currentScope.current !== captured) return;
    setBoard((previous) =>
      previous ? { ...previous, settings: result.settings } : previous,
    );
  }
  if (!enabled)
    return props.renderZipBoard({
      tasks: props.tasks,
      settings: null,
      packageAlias: null,
    });
  const scopedTasks = selectedAlias
    ? (scopedPackageTasks(props.tasks, {
        subjectKey: props.subjectKey,
        packageAlias: selectedAlias,
      }) as Task[])
    : [];
  const projection = projectVmPackageBoard(props.tasks, currentBoard?.status, {
    subjectKey: props.subjectKey,
    packageAlias: selectedAlias,
  }) as { groups: Record<string, Item[]>; history: Item[] };
  const matches = (item: Item) =>
    (!props.filters || matchFilters(item.task, props.filters)) &&
    matchesTaskSearch(item.task, props.search ?? "", language);
  for (const stage of Object.keys(projection.groups))
    projection.groups[stage] = projection.groups[stage].filter(matches);
  projection.history = projection.history.filter(matches);
  function columnName(id: PackageBoardStage) {
    const defaults = columns.find((column) => column.id === id);
    const override = currentBoard?.settings.stageDisplays.find(
      (display) => display.stageId === id,
    );
    return text(
      override?.zhName ?? defaults?.zh ?? id,
      override?.enName ?? defaults?.en ?? id,
    );
  }
  function columnDescription(id: PackageBoardStage) {
    const meta = (
      VM_PACKAGE_COLUMN_META as Record<
        string,
        { zhDescription: string; enDescription: string }
      >
    )[id];
    if (!meta) return null;
    const override = currentBoard?.settings.stageDisplays.find(
      (display) => display.stageId === id,
    );
    return text(
      override?.zhDescription?.trim() || meta.zhDescription,
      override?.enDescription?.trim() || meta.enDescription,
    );
  }
  const hasActiveFilters =
    taskFilterCount(props.filters ?? EMPTY_TASK_FILTERS) > 0 ||
    Boolean(props.search?.trim());
  return (
    <section
      className="package-workflow-workspace"
      aria-label={text("剪辑包独立流程", "Package workflow")}
    >
      <div className="package-workflow-toolbar">
        <label>
          {text("剪辑包流程", "Package workflow")}
          <select
            aria-label={text("剪辑包流程", "Package workflow")}
            value={selectedAlias ?? ""}
            onChange={(event) => {
              const alias = event.target.value;
              setSelected({ subjectKey: props.subjectKey, alias });
              try {
                localStorage.setItem(selectionKey(props.subjectKey), alias);
              } catch {
                /* browser storage optional */
              }
            }}
          >
            {choices.map((item) => (
              <option key={item.alias} value={item.alias}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <span className="package-workflow-automatic-note">
          {text("当前生效包：", "Active package: ")}
          {choices.find((item) => item.alias === props.activePackageAlias)?.name ?? props.activePackageAlias ?? text("未启用", "None")}
          {choice?.historical ? text(" · 正在查看历史包", " · Viewing historical package") : ""}
        </span>
        {currentBoard && (
          <PackageWorkflowControls
            key={scopeKey}
            settings={currentBoard.settings}
            columns={columns}
            onSave={save}
          />
        )}
        {isVm && (
          <span className="package-workflow-automatic-note">
            {text(
              "飞书字段自动驱动 · NAS 交付后完成",
              "Driven by Feishu · complete after NAS delivery",
            )}
          </span>
        )}
      </div>
      {error && (
        <div role="alert" className="package-workflow-error">
          {error}
          <button type="button" onClick={() => setReload((value) => value + 1)}>
            {text("重新加载", "Reload")}
          </button>
        </div>
      )}
      {loading && !currentBoard ? (
        <p aria-busy="true">
          {text("正在加载本包流程…", "Loading package workflow…")}
        </p>
      ) : !currentBoard ? null : !isVm ? (
        props.renderZipBoard({
          tasks: scopedTasks,
          settings: currentBoard.settings,
          packageAlias: selectedAlias,
        })
      ) : (
        <section
          className={`unified-workflow-board unified-workflow-board--vm${vmPanSurface ? " is-panning" : ""}`}
          data-layout-density={vmLayout.cardDensity}
          aria-label={text("MP4 自动流程看板", "MP4 automatic workflow board")}
        >
          <div
            className="unified-workflow-layout-controls"
            aria-label={text("看板布局", "Board layout")}
          >
            <label>
              <span>{text("列宽", "Column width")}</span>
              <select
                value={vmLayout.columnWidthPreset}
                onChange={(event) =>
                  updateVmLayout({
                    columnWidthPreset: event.target
                      .value as typeof vmLayout.columnWidthPreset,
                  })
                }
              >
                <option value="narrow">{text("窄", "Narrow")}</option>
                <option value="standard">{text("标准", "Standard")}</option>
                <option value="wide">{text("宽", "Wide")}</option>
              </select>
            </label>
            <label>
              <span>{text("卡片密度", "Card density")}</span>
              <select
                value={vmLayout.cardDensity}
                onChange={(event) =>
                  updateVmLayout({
                    cardDensity: event.target
                      .value as typeof vmLayout.cardDensity,
                  })
                }
              >
                <option value="compact">{text("紧凑", "Compact")}</option>
                <option value="comfortable">{text("舒适", "Comfortable")}</option>
              </select>
            </label>
            <button
              type="button"
              className="unified-workflow-layout-reset"
              title={text("恢复默认布局", "Reset board layout")}
              aria-label={text("恢复默认布局", "Reset board layout")}
              onClick={() => updateVmLayout({}, true)}
            >
              <LinearIcon name="recurrence" />
            </button>
          </div>
          {Object.entries(projection.groups).some(
            ([stage, items]) =>
              !stageIds.includes(stage as PackageBoardStage) &&
              items.length > 0,
          ) && (
            <p className="package-workflow-hidden-summary">
              {text(
                "其他流程列还有任务，可切换“全部流程”查看。",
                "More tasks are in hidden stages. Select All stages to view them.",
              )}
            </p>
          )}
          <div
            className="unified-workflow-board-scroll"
            ref={vmBoardElementRef}
            onScroll={handleVmBoardScroll}
            onPointerDown={handleVmBoardPointerDown}
            onPointerMove={handleVmBoardPointerMove}
            onPointerUp={handleVmBoardPointerUp}
            onPointerCancel={handleVmBoardPointerCancel}
          >
            <div
              className="unified-workflow-board-grid"
              style={
                {
                  "--unified-stage-count": String(Math.max(1, stageIds.length)),
                  "--unified-column-width": `${columnWidthPx(vmLayout.columnWidthPreset)}px`,
                } as CSSProperties
              }
            >
              {stageIds.map((stage) => {
                const items = projection.groups[stage] ?? [];
                const meta = (
                  VM_PACKAGE_COLUMN_META as Record<
                    string,
                    { icon: LinearIconName; tone: string }
                  >
                )[stage];
                return (
                <section
                  key={stage}
                  role="region"
                  aria-label={columnName(stage)}
                  className={`unified-workflow-column unified-workflow-column--vm unified-workflow-column-${stage}`}
                  onPointerDown={(event) =>
                    handleVmColumnPointerDown(stage, event)
                  }
                  onPointerMove={(event) =>
                    handleVmColumnPointerMove(stage, event)
                  }
                  onPointerUp={handleVmColumnPointerUp}
                  onPointerCancel={handleVmColumnPointerCancel}
                >
                  <header className="unified-workflow-column-header">
                    <div className="unified-workflow-column-header-copy">
                      <div className="unified-workflow-column-heading">
                        {meta && (
                          <span
                            className={`unified-workflow-column-icon status-icon-${meta.tone}`}
                          >
                            <LinearIcon name={meta.icon} />
                          </span>
                        )}
                        <h2 id={`vm-workflow-column-${stage}`}>
                          {columnName(stage)}
                        </h2>
                        <div
                          className="unified-workflow-column-counts"
                          aria-label={text("任务数量", "Task count")}
                        >
                          <span className="unified-workflow-column-task-count">
                            {text(
                              `${items.length} 个任务`,
                              `${items.length} task${items.length === 1 ? "" : "s"}`,
                            )}
                          </span>
                        </div>
                      </div>
                      {columnDescription(stage) && (
                        <p
                          className="unified-workflow-column-description"
                          title={columnDescription(stage) ?? undefined}
                        >
                          {columnDescription(stage)}
                        </p>
                      )}
                    </div>
                    <BulkSelectAll
                      tasks={items.map((item) => item.task)}
                    />
                  </header>
                  <div
                    className="unified-workflow-column-list"
                    ref={(element) => {
                      vmColumnElementRefs.current[stage] = element;
                    }}
                    onScroll={(event) =>
                      handleVmColumnScroll(
                        stage,
                        event.currentTarget.scrollTop,
                      )
                    }
                  >
                    {items.length === 0 ? (
                      <div className="unified-workflow-column-empty">
                        {hasActiveFilters
                          ? text(
                              "当前筛选下无匹配任务",
                              "No tasks match the current filters",
                            )
                          : text("暂无任务", "No tasks")}
                      </div>
                    ) : items.map((item) => {
                      const presentation =
                        props.presentations[item.task.id] ?? EMPTY_PRESENTATION;
                      return (
                        <div
                          className="unified-workflow-item"
                          key={item.task.id}
                        >
                          <TaskCard
                            task={item.task}
                            presentation={presentation}
                            now={props.now}
                            isDragging={false}
                            dragShift={0}
                            isMoving={false}
                            isSettling={false}
                            isContextMenuOpen={false}
                            dragEnabled={false}
                            availableLabels={props.availableLabels}
                            currentUser={props.currentUser}
                            showCover={props.showCover}
                            showBody={props.showBody}
                            onCreateLabel={props.onCreateLabel}
                            onEdit={props.onOpenTask}
                            onUpdate={props.onUpdate}
                            onContextMenu={() => {}}
                            onDragStart={() => {}}
                            onDragEnd={() => {}}
                            onOpenConversation={props.onOpenConversation}
                            showWorkflowTimestamp
                            actions={(
                              // Offered in every column: limiting this to
                              // "completed" stranded cards that stopped earlier,
                              // since deletion needs an archived task.
                              <PackageWorkflowCardActions
                                task={item.task}
                                onArchiveTask={props.onArchiveTask}
                                onDeleteTask={props.onDeleteTask}
                              />
                            )}
                          />
                          <div className="package-workflow-card-evidence">
                            {item.evidence?.approvalStatus &&
                            ["materials", "needs_attention"].includes(stage) ? (
                              <span>
                                {text("审批／下载状态", "Approval / download")}:{" "}
                                {approvalName(
                                  item.evidence.approvalStatus,
                                  text,
                                )}
                              </span>
                            ) : null}
                            {item.roundCount > 1 && (
                              <span>
                                {text(
                                  `累计 ${item.roundCount} 轮交付任务`,
                                  `${item.roundCount} delivery rounds`,
                                )}
                              </span>
                            )}
                            {(item.evidence?.archive?.errorCode ??
                              item.evidence?.errorCode ??
                              item.evidence?.writeback?.completed
                                ?.errorCode) && (
                              <code>
                                {item.evidence?.archive?.errorCode ??
                                  item.evidence?.errorCode ??
                                  item.evidence?.writeback?.completed
                                    ?.errorCode}
                              </code>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
                );
              })}
            </div>
          </div>
          {projection.history.length > 0 && (
            <div className="package-workflow-history">
              <button
                type="button"
                aria-expanded={showHistory}
                onClick={() => setShowHistory((value) => !value)}
              >
                {text(
                  `历史轮次 (${projection.history.length})`,
                  `Previous rounds (${projection.history.length})`,
                )}
              </button>
              {showHistory &&
                projection.history.map((item) => (
                  <div className="package-workflow-history-row" key={item.task.id}>
                    <button
                      type="button"
                      className="package-workflow-history-open"
                      onClick={() => props.onOpenTask(item.task)}
                    >
                      {item.task.identifier} · {item.task.title}
                    </button>
                    <button
                      type="button"
                      className="package-workflow-history-delete"
                      aria-label={text(
                        `永久删除 ${item.task.identifier}`,
                        `Delete ${item.task.identifier} permanently`,
                      )}
                      title={text("永久删除任务", "Delete task permanently")}
                      onClick={() => props.onDeleteTask(item.task)}
                    >
                      <DeleteIcon color="currentColor" size={14} />
                    </button>
                  </div>
                ))}
            </div>
          )}
        </section>
      )}
    </section>
  );
}

function approvalName(value: string, text: (zh: string, en: string) => string) {
  const names: Record<string, [string, string]> = {
    reserved: ["准备申请", "Preparing request"],
    submitting: ["正在申请", "Submitting request"],
    reconciling: ["核对申请状态", "Checking request"],
    waiting_approval: ["等待审批", "Awaiting approval"],
    waiting_media: ["等待下载资源", "Awaiting download resource"],
    acquiring: ["正在下载", "Downloading"],
    auth_required: ["需要重新连接账号", "Reconnect account"],
    needs_attention: ["需要处理", "Needs attention"],
    dead_letter: ["申请重试已用尽", "Request retries exhausted"],
    retry_wait: ["等待重试", "Waiting to retry"],
    pending: ["等待申请", "Pending request"],
    queued: ["等待申请", "Pending request"],
    submitted: ["等待审批", "Awaiting approval"],
    pending_approval: ["等待审批", "Awaiting approval"],
    approved: ["已批准，准备下载", "Approved, preparing download"],
    downloading: ["正在下载", "Downloading"],
    ready: ["素材已就绪", "Materials ready"],
    rejected: ["审批拒绝", "Rejected"],
    canceled: ["审批已撤回", "Canceled"],
  };
  return names[value] ? text(...names[value]) : value;
}
