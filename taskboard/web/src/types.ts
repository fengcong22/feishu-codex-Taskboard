export const TASK_STATUSES = [
  "backlog",
  "todo",
  "queued",
  "in_progress",
  "in_review",
  "blocked",
  "done",
  "canceled",
] as const;
export const TASK_PRIORITIES = ["none", "urgent", "high", "medium", "low"] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export type BoardStageLabelsByLanguage = Record<TaskStatus, string>;

export interface BoardStageLabels {
  version: number;
  labels: {
    zh: BoardStageLabelsByLanguage;
    en: BoardStageLabelsByLanguage;
  };
}
export type ActorType = "user" | "agent";
export type AssigneeTarget = "current-user" | "codex-agent";
export type IssueRelationType = "parent" | "blocks" | "blocked_by" | "related";
export type IssueRelationOrigin = "manual" | "mention";

export interface ActorIdentity {
  type: ActorType;
  id: string;
  name: string;
  avatarUrl: string | null;
}

export type DevelopmentContext =
  | { type: "branch"; branch: string }
  | { type: "worktree"; path: string; branch: string | null };

export type Recurrence = {
  interval: number;
  unit: "day" | "week" | "month" | "year";
};

export interface DevelopmentScan {
  workspacePath: string | null;
  contexts: DevelopmentContext[];
}

export interface TaskboardMetadata {
  version?: string;
  manageTaskboardSkillPath?: string;
  capabilities?: TaskboardCapabilities;
  mode?: "local" | "cloud";
  realtime?:
    | { transport: "poll"; intervalMs: number }
    | { transport: "websocket"; endpoint: string };
  localCapabilities?: {
    available: boolean;
  };
}

export interface TaskboardCapabilities {
  localAiChat: boolean;
  automaticExecution?: boolean;
  vmPmoInitial?: boolean;
}

export interface AutomaticExecutionSettings {
  enabled: boolean;
  version: number;
}

export type AiChatSandbox = "read-only" | "workspace-write" | "danger-full-access";
export type AiChatThreadStatus = "idle" | "running" | "failed";
export type AiChatRunStatus = "running" | "completed" | "failed" | "interrupted";

export interface AiChatModel {
  slug: string;
  displayName: string;
  description: string;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: string[];
  serviceTiers: Array<{ id: string; name: string }>;
}

export interface AiChatSkill {
  id: string;
  label: string;
  description: string;
  path: string;
  scope: "user" | "repo" | "system" | "admin";
}

export interface AiChatAttachmentInput {
  filename: string;
  contentType: string;
  dataBase64: string;
}

export const COMPOSER_CONTRACT_VERSION = "composer.v1" as const;

export type ComposerTrigger = "@" | "/";
export type ComposerSurface = "ai-chat" | "issue-description" | "comment";

export type ComposerSourceKind =
  | "skills"
  | "slash"
  | "apps"
  | "files"
  | "agents"
  | "plugins"
  | "customPrompts";

export type ComposerSourceReasonCode =
  | "SOURCE_UNAVAILABLE"
  | "NO_STABLE_CATALOG"
  | "ACTION_UNVERIFIED"
  | "INVOCATION_NAME_UNAVAILABLE"
  | "ENCODER_UNSUPPORTED"
  | "EXPERIMENTAL_SOURCE_NOT_ALLOWED";

export interface ComposerSourceState {
  kind: ComposerSourceKind;
  state: "available" | "unavailable" | "unsupported";
  reasonCode: ComposerSourceReasonCode | null;
}

interface ComposerCandidateBase {
  candidateRef: string;
  label: string;
  description: string | null;
  group: string;
  groupOrder: number;
  itemOrder: number;
  selectable: true;
  insertionText?: string;
}

export interface ComposerReferencePersistence {
  format: "taskboard.composer-reference.v1";
  kind: "skill" | "agent";
  referenceKey: string;
  markdown: string;
}

export interface ComposerInsertTextSelection {
  type: "insertText";
  text: string;
}

export interface ComposerSkillCandidate extends ComposerCandidateBase {
  kind: "skill";
  trigger: "@" | "/";
  persistence?: ComposerReferencePersistence;
}

export interface ComposerAgentCandidate extends ComposerCandidateBase {
  kind: "agent";
  trigger: "@";
  persistence?: ComposerReferencePersistence;
}

export interface ComposerSlashActionCandidate extends ComposerCandidateBase {
  kind: "slashAction";
  trigger: "/";
  command: string;
  dispatch: {
    type: "client" | "server";
    handlerId: string;
  };
  selection?: ComposerInsertTextSelection;
}

export type ComposerCandidate =
  | ComposerSkillCandidate
  | ComposerAgentCandidate
  | ComposerSlashActionCandidate;

export interface ComposerCandidatesQuery {
  projectId?: string;
  threadId?: string;
  surface?: ComposerSurface;
  trigger: ComposerTrigger;
  query: string;
  codexProjectId?: string;
  codexProjectKind?: "local" | "remote";
  codexHostId?: string;
  workspacePath?: string;
}

export interface ComposerCandidatesResponse {
  contractVersion: typeof COMPOSER_CONTRACT_VERSION;
  revision: string;
  candidates: ComposerCandidate[];
  sources: ComposerSourceState[];
}

export interface ComposerTextNode {
  type: "text";
  text: string;
}

export interface ComposerSkillNode {
  type: "skill";
  candidateRef: string;
  label: string;
}

export interface ComposerAgentNode {
  type: "agent";
  candidateRef: string;
  label: string;
}

export type ComposerNode = ComposerTextNode | ComposerSkillNode | ComposerAgentNode;

export interface ComposerPersistedReferenceNode {
  type: "persistedReference";
  referenceKind: "skill" | "agent";
  referenceKey: string;
  label: string;
}

export interface ComposerUnsupportedReferenceNode {
  type: "unsupportedReference";
  referenceUri: string;
  label: string;
}

export interface ComposerPersistedDocument {
  version: 1;
  nodes: Array<ComposerTextNode | ComposerPersistedReferenceNode | ComposerUnsupportedReferenceNode>;
}

export interface ComposerDocument {
  version: 1;
  nodes: ComposerNode[];
}

export interface ComposerRebindRequest {
  contractVersion: typeof COMPOSER_CONTRACT_VERSION;
  projectId: string;
  threadId?: string;
  document: ComposerPersistedDocument;
}

export interface ComposerRebindBinding {
  nodeIndex: number;
  status: "resolved" | "unavailable";
  referenceKind: "skill" | "agent" | "unsupported";
  label?: string;
  reasonCode?:
    | "SOURCE_UNAVAILABLE"
    | "REFERENCE_NOT_FOUND"
    | "REFERENCE_AMBIGUOUS"
    | "REFERENCE_KIND_UNSUPPORTED"
    | "REFERENCE_FORMAT_UNSUPPORTED";
}

export type ComposerRebindResponse = {
  contractVersion: typeof COMPOSER_CONTRACT_VERSION;
  revision: string;
  bindings: ComposerRebindBinding[];
  sources: ComposerSourceState[];
  diagnostics: unknown[];
} & (
  | { ready: true; document: ComposerDocument }
  | { ready: false; document?: never }
);

export interface ComposerTurnInput {
  contractVersion: typeof COMPOSER_CONTRACT_VERSION;
  revision: string;
  document: ComposerDocument;
  dangerFullAccessConfirmed?: boolean;
  attachments?: AiChatAttachmentInput[];
}

export interface AiChatCatalog {
  models: AiChatModel[];
  skills: AiChatSkill[];
  sandboxes: string[];
}

export interface AiChatOrigin {
  projectId: string;
  projectName: string;
  workspacePath: string;
  codexProjectId?: string;
  codexProjectKind?: "local" | "remote";
  codexHostId?: string;
  issueId?: string;
  issueIdentifier?: string;
}

export interface AiChatRun {
  id: string;
  threadId: string;
  status: AiChatRunStatus;
  exitCode?: number | null;
  error?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
}

export interface AiChatTodoProgress {
  completed: number;
  total: number;
  eventId: string;
  updatedAt: string;
}

export interface AiChatThread {
  id: string;
  title: string;
  status: AiChatThreadStatus;
  origin: AiChatOrigin;
  codexThreadId: string | null;
  model: string;
  reasoningEffort: string;
  sandbox: AiChatSandbox;
  createdAt: string;
  updatedAt: string;
  currentRun?: AiChatRun | null;
  latestRun?: AiChatRun | null;
  latestTodo?: AiChatTodoProgress | null;
}

export interface AiChatEvent {
  id: string;
  threadId?: string;
  runId?: string | null;
  type: string;
  role: "user" | "assistant" | "activity" | "error";
  content: string;
  data?: Record<string, unknown> | null;
  createdAt?: string;
}

export interface AiChatThreadSnapshot {
  thread: AiChatThread;
  events: AiChatEvent[];
  runs: AiChatRun[];
}

export interface WorkflowCapabilityOption {
  id: string;
  label: string;
  scope: "user" | "repo" | "system" | "admin";
}

export interface WorkflowMcpServerOption {
  id: string;
  label: string;
  transport: string;
}

export interface WorkflowCapabilities {
  skills: WorkflowCapabilityOption[];
  mcpServers: WorkflowMcpServerOption[];
}

export interface WorkflowOption {
  id: string;
  name: string;
}

export interface WorkflowWorkspaceRecord<T = unknown> {
  projectId: string;
  workspace: T | null;
  version: number;
  updatedAt: string | null;
}

export interface CodexProjectIdentity {
  codexProjectId: string;
  codexProjectKind: "local" | "remote";
  codexHostId: string;
  workspacePath: string;
}

export interface CodexThreadBinding extends CodexProjectIdentity {
  threadId: string;
}

export interface Project {
  id: string;
  name: string;
  workspacePath: string | null;
  source: "global" | "local" | "feishu" | "jira";
  labels: string[];
  issueCount: number;
  archivedIssueCount: number;
  archivedAt: string | null;
  subjectKey?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type FeishuPackageState = "draft" | "enabled" | "disabled";

export interface FeishuPackageWorkflowTemplate {
  id: "document_draft_zip" | "document_edit_zip" | "vm_pmo_review_video";
  version: 1;
}

export interface FeishuVmPmoWritebackTarget {
  fieldId: string | null;
  optionId: string | null;
}

export type FeishuVmPmoStageId = "initial" | "review";

export interface FeishuVmPmoStageConfig {
  enabled: boolean;
  statusFieldId: string | null;
  triggerOptionId: string | null;
  /** Null means no instruction binding for this stage. */
  instructionFieldId: string | null;
  writeback?: {
    processing: FeishuVmPmoWritebackTarget;
    completed: FeishuVmPmoWritebackTarget;
    /** Initial stage only: optional options on the initial status field for the VM source result. */
    materialsReady?: FeishuVmPmoWritebackTarget;
    downloadFailed?: FeishuVmPmoWritebackTarget;
  };
}

export interface FeishuVmPmoFinalArchiveConfig {
  enabled: boolean;
  statusFieldId: string | null;
  triggerOptionId: string | null;
  pathSource: "manual" | "pmo_field";
  directoryPath: string | null;
  pathFieldId: string | null;
}

export interface FeishuVmPmoWorkflowConfig {
  fields: {
    vmidFieldId: string | null;
    outputAttachmentFieldId: string | null;
    /** Common video name for all outputs; absent in older draft responses. */
    namingFieldId?: string | null;
    /** Optional text field that receives the AI's notes for each round. */
    aiNotesFieldId?: string | null;
  };
  approval: { department: string; reason: string };
  stages: {
    initial: FeishuVmPmoStageConfig;
    review: FeishuVmPmoStageConfig & { instructionAttachmentsFieldId: string | null };
  };
  /** Missing in older drafts; displayed as a disabled archive until edited. */
  finalArchive?: FeishuVmPmoFinalArchiveConfig;
}

export type FeishuZipWorkflowConfig = Pick<FeishuSubjectConfig,
  "trigger" | "title" | "execution" | "packageRoute" | "upload" | "statusField"
  | "reviewStatusField" | "documentField" | "namingField" | "stages" | "delivery" | "packageOptions">;

/** Preset names shared with auto-cut-autoedit; do not rename. */
export type FeishuPackagePreset = "politics-fine" | "civics-medium" | "english-dub" | "general-medium";

/** Edit intensity shared with auto-cut-autoedit (`package_options.strength`); do not rename. */
export type FeishuPackageStrength = "轻剪" | "中剪" | "精剪";

/** The six switchable parts of edit intensity (`package_options.strength_items`). */
export type FeishuPackageStrengthItemKey =
  | "pauseCompress" | "pauseHold" | "disfluency" | "noise" | "safeFillers" | "suggestions";
export type FeishuPackageStrengthItems = Record<FeishuPackageStrengthItemKey, boolean | null>;

/** document_edit_zip options. Null while drafting; all four must be set to enable. */
export interface FeishuPackageOptions {
  selfEdit: boolean | null;
  defaultSfx: boolean | null;
  bgm: boolean | null;
  preset: FeishuPackagePreset | null;
  /** 剪辑强度；未设置时按中剪。 */
  strength?: FeishuPackageStrength | null;
  /** 剪辑强度分项；仅在包声明 edit_strength_items 时使用。 */
  strengthItems?: FeishuPackageStrengthItems | null;
  /** Optional: the screen + camera mode; the two settings below only apply while it is on. */
  screenCamera?: boolean | null;
  /** The record field whose value names a lesson's material folder. */
  sourceFolderField?: { fieldId: string; fieldName: string } | null;
  /** The material paths (typed in by hand) the lesson's folder is looked up under by name. */
  sourceRoots?: Array<{ id: string; path: string }> | null;
}

export interface FeishuPackageWorkflowDraft<Config = FeishuVmPmoWorkflowConfig> {
  subjectKey: string;
  packageAlias: string;
  workflowTemplate: FeishuPackageWorkflowTemplate;
  revision: number;
  config: Config;
  /** Present only when a saved VM draft was read in its legacy three-stage shape. */
  legacyReviewStage?: "first_review" | "final_review";
  /** Legacy independent name fields disagreed; select a common name and save. */
  legacyNamingConflict?: boolean;
  /** The legacy archive hierarchy needs an explicit directory choice before saving. */
  legacyArchivePathNeedsReview?: boolean;
  updatedAt: string | null;
}

export interface FeishuPackageZipOutput {
  relativeDirectory: string;
  directory: string;
}

export interface FeishuPackageWorkspaceInspection {
  displayName: string;
  pluginVersion: string;
  runtimeVersion: string | null;
  defaultPrompt: string | null;
  alias: string;
  projectId: string;
  zipOutput?: FeishuPackageZipOutput | null;
  workflowTemplate?: FeishuPackageWorkflowTemplate;
  /** Optional inputs the package manifest declares (e.g. document_writeback_anchor). */
  inputs?: string[];
}

export interface AutoCutPackageDraft {
  alias: string;
  name: string;
  projectId: string;
  workspacePath: string | null;
  model: string | null;
  reasoningEffort: string | null;
  prompt: string | null;
  zipSourceDirectory: string | null;
  zipOutputMode?: "package_default" | "custom";
  maxConcurrent: number;
  resourceGroups: string[];
  workflowTemplate?: FeishuPackageWorkflowTemplate;
  /** Edit packages: the saved AI interface (本机设置 → AI 接口) their runs use; null = the one in use. */
  aiProviderId?: string | null;
}

export interface FeishuPackage extends AutoCutPackageDraft {
  projectName?: string;
  state: FeishuPackageState;
  revision: number;
  updatedAt: string;
}

export type AutoCutPackageReference =
  | {
    type: "subject";
    subjectKey: string;
    baseToken: string;
    baseName: string;
    tableId: string;
    tableName: string;
    lifecycle: "enabled";
  }
  | {
    type: "task";
    taskId: string;
    identifier: string;
    title: string;
    status: TaskStatus;
    subjectKey?: string;
  };

export interface FeishuPackageSummary extends FeishuPackage {
  /** Read-only manifest metadata. It never changes the saved routing identity. */
  identity?: FeishuPackageWorkspaceInspection | null;
  referenceCount: number;
  references: AutoCutPackageReference[];
}

export interface FeishuFieldOption {
  id: string;
  name: string;
  color?: number;
}

export interface FeishuFieldMetadata {
  fieldId: string;
  fieldName: string;
  type: number | string | null;
  uiType: string | null;
  options: FeishuFieldOption[];
}

export type FeishuStageId = "initial" | "first_review" | "final_review";
/** "none": a document_edit_zip initial draft that reads no review comments (draft_review_none). */
export type FeishuStageSourceKind = "docx_section" | "base_attachment" | "vm" | "none";
export type FeishuStageAudioMode = "video_original" | "replace_original";

export interface FeishuStageSource {
  kind: FeishuStageSourceKind;
  anchorText?: string;
  fieldId?: string;
  /** VM only: the record's text field that holds the VMID, and the approval queue's ask. */
  vmidFieldId?: string;
  department?: string;
  reason?: string;
}

export interface FeishuStageConfig {
  enabled: boolean;
  trigger: {
    fieldId: string | null;
    fieldName?: string | null;
    optionId: string | null;
    value: string;
  };
  /** Only valid on the initial stage of a document_edit_zip subject. */
  reviseTrigger?: {
    fieldId: string | null;
    fieldName?: string | null;
    optionId: string | null;
    value: string;
  } | null;
  videoSource: FeishuStageSource;
  reviewSource: FeishuStageSource;
  audio: {
    mode: FeishuStageAudioMode;
    source?: FeishuStageSource | null;
    durationToleranceSeconds?: number;
  };
  artifactTargetPath?: string | null;
  nameSuffix: string;
  /** document_edit_zip: the review document heading this stage's result is written under. */
  documentWriteback?: { anchorText: string; insertAfterText?: string } | null;
}

export type FeishuStageConfigMap = Record<FeishuStageId, FeishuStageConfig>;

export interface FeishuDeliveryAssignment {
  fieldId: string | null;
  optionId: string | null;
}

export interface FeishuDeliveryConfig {
  version: 1;
  rootPath: string | null;
  courseNaming: { mode: "reuse_artifact_naming" | "field"; fieldId: string | null };
  coursePathWriteback: { enabled: boolean; fieldId: string | null };
  writeback: Record<FeishuStageId, {
    onProcessing: FeishuDeliveryAssignment[];
    onUploaded: FeishuDeliveryAssignment[];
  }>;
  finalDirectoryTrigger: { enabled: boolean; fieldId: string | null; optionId: string | null };
}

export interface AutoCutRunConsent {
  allowVideoAudioAsr: true;
  allowConfiguredLocalOutput: true;
}

export interface FeishuAutoCutRun {
  runId: string;
  threadId?: string | null;
  executionKind?: "local" | "codex" | null;
  failedPhase?: string | null;
  lastPhase?: string | null;
  taskId: string;
  attempt: number;
  subjectKey: string;
  configVersion: number;
  stageId: FeishuStageId;
  eventId: string;
  manifestSha256: string | null;
  state: "preparing" | "prepared" | "running" | "blocked" | "reported" | "completed";
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VmPmoRunSummary {
  runId: string;
  taskId: string;
  state: "waiting_materials" | "ready" | "preparing" | "prepared" | "planning" | "planned"
    | "rendering" | "rendered" | "delivery_pending" | "delivery_confirmed"
    | "completed" | "blocked" | "needs_attention";
  errorCode: string | null;
  approvalStatus: string;
  planAttempt: number;
  retryLimit: number;
  retryHistory: Array<{ planAttempt: number; errorCode: string; failedAt: string }>;
  canRetryPlan: boolean;
  /** A download reported as unknown finished later; the file on disk may resume this run. */
  canResumeSource?: boolean;
  canRetryAiIntent?: boolean;
  /** The AI picture review of QA's exported frames blocked; a new AI session may read them again. */
  canRetryQaReview?: boolean;
  qaReviewRetryLimit?: number;
  qaReviewRetryHistory?: Array<{ errorCode: string; failedAt: string }>;
  aiRetryLimit?: number;
  aiRetryHistory?: Array<{ errorCode: string; failedAt: string }>;
  /** QA on the rendered MP4 can be rerun once (an older reader or package misjudged it). */
  canRetryQa?: boolean;
  qaRetryHistory?: Array<{ errorCode: string; failedAt: string }>;
  review?: VmPmoRunReview | null;
  canRetryValidatedPlan?: boolean;
  canRetryFailedRender?: boolean;
  /** The stage hit its step timeout and produced no result; rerun it once. */
  canRetryStepTimeout?: boolean;
  stepTimeoutRetryHistory?: Array<{ errorCode: string; failedAt: string; stage: string }>;
  canRetryManualRevision?: boolean;
  canRetryApproval?: boolean;
  sourceSha256?: string | null;
  sourceDurationMs?: number | null;
  canRetryWriteback?: boolean;
  /** "vm" for a VM API download, "manual" for an operator-supplied VMID.mp4. */
  materialSource?: "vm" | "manual" | null;
  downloadFailure?: {
    reason: string;
    approved: boolean;
    manualSourceState: "pending" | "accepted" | "failed" | null;
    message: string | null;
    /** Relative to the VM download folder; null when only a restart can continue. */
    manualSourceFile: string | null;
  };
  writeback?: {
    processing: { state: string; errorCode: string | null; attemptCount: number } | null;
    completed: { state: string; errorCode: string | null; attemptCount: number } | null;
  };
  updatedAt: string;
}

export interface VmPmoQaItem {
  checkId: string | null;
  kind: string | null;
  status: string | null;
  method: string | null;
  detail: string | null;
  targetStartUs: number | null;
  targetEndUs: number | null;
  evidenceIds: string[];
}

export interface VmPmoQaVisualItem extends VmPmoQaItem {
  /** Frames the AI looked at; their hashes bind the answer to those bytes. */
  frames: string[];
}

/** One answer of the AI picture review (qa-review.json), shown beside the QA items. */
export interface VmPmoQaVerdict {
  checkId: string | null;
  questionId: string | null;
  verdict: "clean" | "defect" | "unclear";
  observation: string | null;
  frames: string[];
}

/** One step of a VM/PMO AI planning session, read from its events.jsonl; display only. */
export type VmPmoAiStep =
  | { kind: "message" | "reasoning" | "error"; text: string | null }
  | { kind: "command"; command: string | null; exitCode: number | null; output: string | null }
  | { kind: "file_change"; files: string[] };

export interface VmPmoAiSession {
  name: string;
  attempt: string;
  session: number;
  outcome: string | null;
  model: string | null;
  resumed: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  report: string | null;
  eventsMissing: boolean;
  steps: VmPmoAiStep[];
  truncated: boolean;
}

/** v3 approval details read from plan-result.json and qa.json; display only. */
export interface VmPmoRunReview {
  planningMode: string | null;
  planStatus: string | null;
  coverage: Array<{ instructionId: string | null; quote: string | null; disposition: string | null;
    reason: string | null; intentIds: string[] }>;
  blockers: Array<{ code: string | null; rule: string | null; message: string | null; path: string | null;
    quotes: string[]; missingEvidence: string[]; candidateCount: number }>;
  qa: {
    overall: string | null;
    counts: Record<string, number>;
    reverseAsr: boolean;
    /** Which model reviewed the picture items and what it saw, once the package merged the review. */
    visualReview?: { agent: string | null; model: string | null; items: VmPmoQaVerdict[] } | null;
    /** Picture items the AI re-read clean from the exported frames. */
    aiReviewed?: VmPmoQaVisualItem[];
    needsHuman: VmPmoQaItem[];
    failed: VmPmoQaItem[];
    limitations: string[];
  } | null;
  qaError?: { code: string | null; message: string | null } | null;
  /** The package refused or could not merge the AI picture review (qa-review-result.json). */
  qaReviewError?: { code: string | null; message: string | null } | null;
}

export type PackageBoardStage = UnifiedWorkflowStage | "materials" | "editing" | "feishu_delivery"
  | "awaiting_feishu_review" | "nas_upload" | "completed" | "needs_attention";

export interface PackageBoardView {
  id: string;
  name: string;
  stageIds: PackageBoardStage[];
  isSystem: boolean;
}

export interface PackageBoardDisplay {
  stageId: PackageBoardStage;
  zhName: string | null;
  enName: string | null;
  zhDescription: string | null;
  enDescription: string | null;
}

export interface PackageBoardSettings {
  subjectKey: string;
  packageAlias: string;
  workflowTemplate: FeishuPackageWorkflowTemplate;
  revision: number;
  views: PackageBoardView[];
  activeViewId: string;
  defaultViewId: string;
  stageDisplays: PackageBoardDisplay[];
}

export interface PackageBoardEvidence extends Pick<VmPmoRunSummary,"taskId" | "errorCode" | "writeback" | "updatedAt"> {
  runId: string | null;
  state: VmPmoRunSummary["state"] | "todo";
  approvalStatus: string | null;
  parentTaskId?: string | null;
  waitingForSlot?: boolean;
  parentRunId?: string | null;
  latestDelivered?: boolean;
  runnerStartedAt?: string | null;
  completedAt?: string | null;
  archive?: {id?: string; state: string; errorCode: string | null; sourceRunId: string; sourceTaskId?: string; updatedAt?: string} | null;
}

export interface PackageBoardResponse {
  settings: PackageBoardSettings;
  status: {subjectKey: string; packageAlias: string; tasks: PackageBoardEvidence[]};
}

export interface FeishuSubjectConfig {
  workflowTemplate?: FeishuPackageWorkflowTemplate;
  vmWorkflow?: FeishuVmPmoWorkflowConfig;
  subjectKey: string;
  baseToken: string;
  baseName: string;
  tableId: string;
  tableName: string;
  projectId: string;
  displayEnabled: boolean;
  lifecycle: "draft" | "enabled" | "disabled";
  configVersion: number;
  /** Server-owned active version; a newer draft may coexist with it. */
  readonly activeConfigVersion?: number | null;
  readonly activePackageAlias?: string | null;
  /** Last saved package draft to reopen; independent of the active route. */
  readonly preferredPackageAlias?: string | null;
  statusField?: { fieldId: string; fieldName: string; type?: string; options?: FeishuFieldOption[] };
  reviewStatusField?: { fieldId: string; fieldName: string; type?: string; options?: FeishuFieldOption[] };
  documentField?: { fieldId: string; fieldName: string; kind?: string };
  namingField?: { fieldId: string; fieldName: string; kind?: string };
  stages?: FeishuStageConfigMap;
  delivery?: FeishuDeliveryConfig | null;
  /** Only for document_edit_zip packages (auto-cut-autoedit). */
  packageOptions?: FeishuPackageOptions | null;
  trigger?: { fieldId: string; fieldName: string; startValue: string; optionId: string | null };
  title?: { fieldId: string | null; fieldName: string | null };
  execution?: { mode: "manual" | "automatic"; concurrencyGroup: string; maxConcurrent: number; resourceGroups: string[] };
  packageRoute?: { routeMode: "fixed"; packageAlias: string | null; subjectCodeFieldId: string | null; branchMap: Record<string, string> | null };
  upload?: { enqueueMode: "manual" | "automatic"; artifactSourceMode: string; artifactSourcePath: string | null; targetId: string | null; targetPath: string | null; uploadConcurrency: number };
  metadata?: { fields?: FeishuFieldMetadata[] };
  createdAt: string;
  updatedAt: string;
}

export interface FeishuBaseCatalog {
  baseToken: string;
  baseName: string;
  sourceUrlLabel: string | null;
  metadataRefreshedAt: number | null;
  subjects: FeishuSubjectConfig[];
  createdAt: string;
  updatedAt: string;
}

export interface FeishuWorkflowShareConfiguration {
  schemaVersion: number;
  configVersion?: number;
  createdAt?: string | number | null;
  updatedAt?: string | number | null;
  bases: FeishuBaseCatalog[];
}

export interface FeishuWorkflowShareDiagnostic {
  code: string;
  severity: "info" | "warning" | "error";
  path?: string;
  alias?: string;
  message: string;
}

export interface FeishuWorkflowShareResult {
  configuration: FeishuWorkflowShareConfiguration;
  catalog?: FeishuBaseCatalog[];
  diagnostics: FeishuWorkflowShareDiagnostic[];
  diagnosticsOk?: boolean;
  dryRun: boolean;
}

export interface FeishuSubjectWorkflowShareConfiguration {
  kind: "feishu-subject-workflow";
  schemaVersion: 1;
  source: { subjectKey: string; baseName: string; tableName: string; metadata?: FeishuSubjectConfig["metadata"] };
  packageAlias: string;
  workflowTemplate: FeishuPackageWorkflowTemplate;
  config: FeishuZipWorkflowConfig | FeishuVmPmoWorkflowConfig;
}

export interface FeishuSubjectWorkflowShareInput {
  configuration: FeishuSubjectWorkflowShareConfiguration | FeishuWorkflowShareConfiguration;
  sourceSubjectKey?: string;
  targetSubjectKey: string;
  expectedVersion: number;
  expectedRevision?: number;
  dryRun: boolean;
}

export interface FeishuSubjectWorkflowShareResult {
  configuration: FeishuSubjectWorkflowShareConfiguration;
  source: { subjectKey: string; baseName: string; tableName: string };
  target: { subjectKey: string; baseName: string; tableName: string };
  packageAlias: string;
  workflowTemplate: FeishuPackageWorkflowTemplate;
  expectedVersion: number;
  expectedRevision: number;
  diagnostics: FeishuWorkflowShareDiagnostic[];
  diagnosticsOk?: boolean;
  dryRun: boolean;
  catalog?: FeishuBaseCatalog[];
}

export type UnifiedWorkflowStage =
  | "todo"
  | "queued"
  | "in_progress"
  | "blocked"
  | "in_review"
  | "completed_editing"
  | "upload_queue"
  | "uploading"
  | "uploaded";

export interface StageDisplayOverride {
  subjectKey: string;
  stageId: UnifiedWorkflowStage;
  zhName: string | null;
  enName: string | null;
  zhDescription: string | null;
  enDescription: string | null;
  revision: number;
  updatedAt: string;
}

export interface UnifiedWorkflowView {
  id: string;
  subjectKey: string;
  name: string;
  stageIds: UnifiedWorkflowStage[];
  isSystem: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedWorkflowViewsState {
  schemaVersion: 1;
  subjectKey: string;
  revision: number;
  defaultViewId: string;
  activeViewId: string;
  views: UnifiedWorkflowView[];
  readOnly: boolean;
}

export interface CreateUnifiedWorkflowViewInput {
  subjectKey: string;
  name: string;
  stageIds: UnifiedWorkflowStage[];
  stateRevision: number;
}

export interface UpdateUnifiedWorkflowViewInput {
  subjectKey: string;
  stateRevision: number;
  viewRevision?: number;
  name?: string;
  stageIds?: UnifiedWorkflowStage[];
  defaultViewId?: string;
  activeViewId?: string;
}

export interface ProjectSummary {
  projectId: string;
  summary: string | null;
  updatedAt: string | null;
  refreshing: boolean;
  error: string | null;
}

export interface ProjectReadme {
  projectId: string;
  content: string;
  version: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ProjectReadmeAttachment {
  id: string;
  projectId: string;
  kind: "inline";
  filename: string;
  contentType: string;
  size: number;
  createdAt: string;
}

export interface TaskRelationSummary {
  id: string;
  identifier: string;
  externalKey?: string | null;
  projectId: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee: ActorIdentity;
  archivedAt: string | null;
}

export interface TaskRelations {
  parent: TaskRelationSummary | null;
  subIssues: TaskRelationSummary[];
  blockedBy: TaskRelationSummary[];
  blocks: TaskRelationSummary[];
  related: TaskRelationSummary[];
}

interface TaskConversationRefBase {
  source: "task" | "comment";
  sourceId: string;
  title: string;
  updatedAt: string;
}

export type TaskConversationRef = TaskConversationRefBase & (
  | (CodexThreadBinding & { legacyLocal?: false })
  | { threadId: string; legacyLocal: true }
);

export interface Task {
  id: string;
  identifier: string;
  projectId: string;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  labels: string[];
  sortOrder: number;
  threadId: string | null;
  threadBinding: CodexThreadBinding | null;
  legacyLocalThreadId: string | null;
  conversationRefs: TaskConversationRef[];
  participants: ActorIdentity[];
  previewImage: Attachment | null;
  activityKey: string;
  activityUpdatedAt: string;
  creatorType: ActorType;
  creatorId: string;
  creatorName: string;
  creatorAvatarUrl: string | null;
  assignee: ActorIdentity;
  workflowId: string | null;
  developmentContext: DevelopmentContext | null;
  startDate: string | null;
  dueDate: string | null;
  recurrence: Recurrence | null;
  source: "local" | "jira";
  externalOrigin?: string | null;
  externalKey?: string | null;
  externalUrl: string | null;
  archivedAt: string | null;
  relations: TaskRelations;
  version: number;
  createdAt: string;
  updatedAt: string;
  feishuOrigin?: FeishuTaskOrigin;
  feishuPackageSnapshot?: FeishuTaskPackageSnapshot;
}

export interface JiraConnection {
  configured: boolean;
  baseUrl: string | null;
  username: string | null;
  displayName: string | null;
  projects: string[];
  projectId: string;
  lastSyncedAt: string | null;
  insecureHttp: boolean;
}

export interface Comment {
  id: string;
  taskId: string;
  body: string;
  authorType: ActorType;
  authorId: string;
  authorName: string;
  authorAvatarUrl: string | null;
  threadId: string | null;
  threadBinding: CodexThreadBinding | null;
  legacyLocalThreadId: string | null;
  attachments: Attachment[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskActivityChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface TaskChangeActivity {
  id: string;
  taskId: string;
  actorType: ActorType;
  actorId: string;
  actorName: string;
  actorAvatarUrl: string | null;
  changes: TaskActivityChange[];
  createdAt: string;
}

export interface Attachment {
  id: string;
  taskId: string;
  commentId: string | null;
  kind: "inline" | "attachment";
  filename: string;
  contentType: string;
  size: number;
  createdAt: string;
}

export interface TaskArtifact {
  id: string;
  taskId: string;
  runId: string | null;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
  sourceMode: string;
  validationStatus: string;
  entryCount: number;
  draftRoot: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskArtifactSummary {
  id: string;
  taskId: string;
  filename: string;
  validationStatus: "verified";
  createdAt: string;
  updatedAt: string;
}

export interface FeishuTaskOrigin {
  rerunOfTaskId?: string;
  deliverySource?: "simulation";
  taskId?: string;
  version: number;
  source: "feishu-base";
  eventId: string;
  baseToken: string;
  tableId: string;
  recordId: string;
  triggerField?: string;
  triggerFieldId?: string;
  triggerValue?: string;
  subjectKey?: string;
  configVersion?: number;
  stageId?: FeishuStageId;
  stageLabel?: string;
  eventOccurredAt?: number | null;
  mode?: "manual" | "automatic";
  executionMode?: "manual" | "automatic";
  uploadMode?: "manual" | "automatic";
  packageAlias?: string;
  packageSource?: string;
  concurrencyGroup?: string;
  maxConcurrent?: number;
  resourceGroups?: string[];
}

export interface FeishuTaskPackageSnapshot {
  zipSourceDirectory: string | null;
  zipOutputMode?: "package_default" | "custom";
  workflowTemplate?: FeishuPackageWorkflowTemplate;
}

export interface ArtifactUpload {
  id: string;
  taskId: string;
  artifactId: string;
  subjectKey: string;
  targetId: string | null;
  filename: string;
  sha256: string;
  status: "queued" | "uploading" | "uploaded" | "failed";
  attemptCount: number;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface ArtifactUploadListItem {
  upload: ArtifactUpload;
  task: Task;
}

export interface HostContext {
  user?: ActorIdentity;
  language?: string;
  workspacePath?: string;
  threadId?: string;
  theme?: "light" | "dark";
  projectId?: string;
  projects?: Array<{
    id: string;
    name: string;
    projectKind?: "local" | "remote";
    workspacePath?: string;
    hostId?: string;
  }>;
  titlebarLeftInset?: number;
  sidebarCollapsed?: boolean;
  threadRunning?: boolean;
  threadTodoProgress?: {
    completed: number;
    total: number;
  };
}

export interface TaskDraft {
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  labels: string[];
  assigneeTarget?: AssigneeTarget;
  developmentContext: DevelopmentContext | null;
  startDate: string | null;
  dueDate: string | null;
  recurrence: Recurrence | null;
}

export interface TaskEvent {
  type: string;
  projectId?: string;
  taskId?: string;
  task?: Task;
  comment?: Comment;
  attachment?: Attachment;
  project?: Project;
  at: string;
}

/** One saved AI provider for Codex. The API key is never sent back; keyHint shows its last characters. */
export interface AiProviderProfile {
  id: string;
  name: string;
  baseUrl: string;
  wireApi: "responses" | "chat";
  model: string;
  /** Model for VM AI editing; null means the daily model is used. */
  vmModel: string | null;
  keyHint: string;
  updatedAt: string;
}

export interface AiProviderSettings {
  available: boolean;
  version: number;
  activeId: string | null;
  profiles: AiProviderProfile[];
  /** What Codex's config.toml points at right now (no key). */
  codex: { providerId: string | null; name: string | null; baseUrl: string | null; wireApi: string | null;
    model: string | null; managedByTaskboard: boolean };
}

export interface AiProviderInput {
  name: string;
  baseUrl: string;
  wireApi: "responses" | "chat";
  /** Blank on update keeps the saved key. */
  apiKey: string;
  model: string;
  vmModel: string | null;
}

export type AiProviderTestResult = { ok: true; models: string[] }
  | { ok: false; errorCode: string; status?: number; detail?: string };

/** Models of the relay in use (本机设置 → AI 接口), with that relay's name. */
export type ActiveRelayModels = AiProviderTestResult & { provider?: string };

/** Accounts bound from 本机设置 → 账号接入. Secrets are never sent back. */
export interface LocalAccountFeishu {
  available: boolean;
  saved: boolean;
  appId: string | null;
  updatedAt: string | null;
  /** The app the Bridge will use is also the one lark-cli is logged in with. */
  matchesLark: boolean;
}

export interface LocalAccountLark {
  available: boolean;
  loggedIn: boolean;
  errorCode?: string;
  appId?: string | null;
  brand?: string | null;
  identity?: string | null;
  userName?: string | null;
  openId?: string | null;
}

export interface LocalAccountVolc {
  available: boolean;
  configured: boolean;
  appId?: string | null;
  resourceId?: string | null;
  mode?: "api_key" | "app_id_token" | null;
  accessTokenHint?: string | null;
  apiKeyHint?: string | null;
  /** The runtime .env this page writes. */
  path?: string;
}

export interface LocalAccountsState {
  feishu: LocalAccountFeishu;
  lark: LocalAccountLark;
  volc: LocalAccountVolc;
}

export interface LocalAccountCheck {
  ok: boolean;
  errorCode?: string;
  status?: number;
}

export type LocalAccountFeishuResult = LocalAccountCheck & { state?: LocalAccountsState; savedAt?: string };
export type LocalAccountLarkStatus = LocalAccountLark;
export type LocalAccountLarkLogin = { ok: true; deviceCode: string; verificationUrl: string; expiresInSeconds: number }
  | { ok: false; errorCode: string };
export type LocalAccountLarkLoginFinish = { ok: boolean; errorCode?: string; status: LocalAccountLark };
export type LocalAccountLarkBind = { ok: boolean; errorCode?: string; status?: LocalAccountLark };
/** App profiles lark-cli already has on this computer. */
export interface LocalAccountLarkProfile {
  name: string;
  appId: string;
  brand: string | null;
  active: boolean;
  userName: string | null;
}
export type LocalAccountLarkProfiles = { ok: true; profiles: LocalAccountLarkProfile[]; active: string | null }
  | { ok: false; errorCode: string };
export type LocalAccountQr = { ok: true; ascii: string } | { ok: false; errorCode: string };
export type LocalAccountVolcSave = LocalAccountCheck & { state?: LocalAccountVolc };
export interface LocalAccountVolcInput {
  mode: "app_id_token" | "api_key";
  appId?: string;
  accessToken?: string;
  apiKey?: string;
  resourceId?: string;
}

/** One VM/PMO task as the dashboard needs it: pipeline position plus why it stopped. */
export interface VmOverviewTask {
  taskId: string;
  projectId: string;
  title: string;
  subjectKey: string;
  packageAlias: string | null;
  baseToken: string;
  tableId: string;
  recordId: string;
  stage: "initial" | "review";
  reviewRound: number;
  taskStatus: TaskStatus;
  archived: boolean;
  createdAt: string | null;
  runId: string | null;
  state: VmPmoRunSummary["state"] | null;
  /** Board column, projected the same way the package board projects it. */
  column: "todo" | "materials" | "queued" | "editing" | "feishu_delivery"
    | "awaiting_feishu_review" | "nas_upload" | "completed" | "needs_attention";
  errorCode: string | null;
  /** The single reason a human must act, derived like the board's column. */
  reasonCode: string | null;
  approvalStatus: string | null;
  waitingForSlot: boolean;
  planAttempt: number;
  retried: boolean;
  plannedAt: string | null;
  runnerStartedAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
  delivered: boolean;
  deliveredAt: string | null;
  writeback: Record<"processing" | "completed",
    { state: string; errorCode: string | null; attemptCount: number } | null>;
  archive: { state: string; errorCode: string | null; updatedAt: string | null } | null;
  materialSource: "vm" | "manual" | null;
  /** Milliseconds the pipeline has been unable to move this item. */
  stuckMs?: number | null;
}

export interface VmOverviewDurations {
  median: number | null;
  p90: number | null;
  samples: number;
}

export interface VmOverview {
  projectId: string | null;
  /** The explicit project scope when the dashboard aggregates several subjects. */
  projectIds?: string[] | null;
  generatedAt: string;
  slot: {
    activeCount: number | null;
    pendingCount: number | null;
    maxConcurrent: number | null;
    groupName: string | null;
  } | null;
  kpis: {
    editing: number;
    waitingApproval: number;
    oldestApprovalWaitMs: number | null;
    needsAttention: number;
    deliveredLast7Days: number;
    publishedLast7Days: number;
    firstPassRate: number | null;
    activeRuns: number;
  };
  attention: VmOverviewTask[];
  funnel: Array<{ id: VmOverviewTask["column"]; count: number }>;
  failures: Array<{ errorCode: string; count: number; taskIds: string[] }>;
  rounds: { one: number; two: number; threeOrMore: number };
  durations: { plan: VmOverviewDurations; render: VmOverviewDurations; delivery: VmOverviewDurations };
  writebackDeadLetters: number;
  archiveFailures: number;
  /** Present on the HTTP response; absent from older cached payloads. */
  linkHealth?: LinkHealth;
}

/** Sampled in the background by the server; a board read never touches the network. */
export interface LinkHealth {
  bridge: {
    state: "unknown" | "unconfigured" | "up" | "down" | "error";
    checkedAt: string | null;
    ageMs: number | null;
    stale: boolean;
    detail: string | null;
    listener: { state: string | null; lastEventAt: string | null; lastError: string | null } | null;
    queue: { pending: number | null; processing: number | null; retryWait: number | null; deadLetter: number | null; deadLetterAcknowledged?: number | null } | null;
  };
  vmSession: {
    status: string | null;
    accountName: string | null;
    expiresAt: number | null;
    errorCode: string | null;
  } | null;
  automaticExecution: { enabled: boolean; version: number | null } | null;
  intervalMs: number;
}

/** One Bridge event that has not succeeded: waiting for a retry or a dead letter. */
export interface BridgeDeliveryIssue {
  eventId: string;
  deliveryState: "retry_wait" | "dead_letter";
  source: "feishu" | "simulation";
  tableId: string | null;
  recordId: string | null;
  recordTitle: string | null;
  errorCode: string | null;
  attempts: number;
  nextAttemptAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  acknowledgedAt: string | null;
}

export interface BridgeDeliveryIssues {
  total: number;
  items: BridgeDeliveryIssue[];
}
