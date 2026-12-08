import type { ChangeEvent } from "react";

export type FeishuStageId = "initial" | "first_review" | "final_review";
/** "none" is only offered for a document_edit_zip initial draft's review comments. */
export type StageSourceKind = "docx_section" | "base_attachment" | "vm" | "none";
export type StageAudioMode = "video_original" | "replace_original";
export type StageAudioSelection = "video_original" | StageSourceKind;

export interface StageFieldOption {
  id: string;
  name: string;
}

export interface StageMetadataField {
  fieldId: string;
  fieldName: string;
  type?: number | string | null;
  uiType?: string | null;
  options?: StageFieldOption[];
}

export interface StageSourceValue {
  kind: StageSourceKind;
  anchorText?: string;
  fieldId?: string;
  /** VM only: the record's text field that holds the VMID, and the approval queue's ask. */
  vmidFieldId?: string;
  department?: string;
  reason?: string;
}

export interface FeishuStageValue {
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
  videoSource: StageSourceValue;
  reviewSource: StageSourceValue;
  audio: {
    mode: StageAudioMode;
    source?: StageSourceValue | null;
    durationToleranceSeconds?: number;
  };
  artifactTargetPath?: string | null;
  nameSuffix: string;
  documentWriteback?: { anchorText: string; insertAfterText?: string } | null;
}

/**
 * document_edit_zip only. `supported`: the package writes under a named heading (otherwise the
 * field is shown disabled). `previousAnchor`: for a revision stage of a supporting package, the
 * heading the stage before was written to, where its comments are read (null: not set yet).
 */
export interface FeishuStageWritebackProps {
  supported: boolean;
  /** The package can create a missing heading after one the subject names (insertAfterText). */
  insertAfterSupported?: boolean;
  /** The package can cut an initial draft without review comments (reviewSource kind "none"). */
  reviewNoneSupported?: boolean;
  previousAnchor?: string | null;
}

export const DOCUMENT_WRITEBACK_INPUT = "document_writeback_anchor";
export const DOCUMENT_WRITEBACK_INSERT_AFTER_INPUT = "document_writeback_insert_after";
export const DRAFT_REVIEW_NONE_INPUT = "draft_review_none";

/** Both texts as typed; null once both are empty, and no insertAfterText key while it is empty. */
function writebackValue(anchorText: string, insertAfterText: string): FeishuStageValue["documentWriteback"] {
  if (!anchorText && !insertAfterText) return null;
  return { anchorText, ...(insertAfterText ? { insertAfterText } : {}) };
}
const WRITEBACK_STAGE_ORDER: FeishuStageId[] = ["initial", "first_review", "final_review"];

/** A revision stage reads its comments under the previous stage's write-back heading. */
export function deriveRevisionReviewSources<T extends Pick<FeishuStageValue, "reviewSource" | "documentWriteback">>(
  stages: Record<FeishuStageId, T>,
): Record<FeishuStageId, T> {
  const next = { ...stages };
  for (let index = 1; index < WRITEBACK_STAGE_ORDER.length; index += 1) {
    const previous = next[WRITEBACK_STAGE_ORDER[index - 1]]?.documentWriteback?.anchorText?.trim();
    const stageId = WRITEBACK_STAGE_ORDER[index];
    if (previous && next[stageId]) next[stageId] = { ...next[stageId], reviewSource: { kind: "docx_section", anchorText: previous } };
  }
  return next;
}

export interface FeishuStageAudioDraft {
  docxAnchorText: string;
  baseAttachmentFieldId: string;
  durationToleranceSeconds: number;
}

export interface FeishuStageEditorProps {
  stageId: FeishuStageId;
  value: FeishuStageValue;
  metadataFields: StageMetadataField[];
  statusOptions: StageFieldOption[];
  disabled: boolean;
  audioDraft: FeishuStageAudioDraft;
  onChange: (value: FeishuStageValue) => void;
  onAudioChange: (audio: FeishuStageValue["audio"], draft: FeishuStageAudioDraft) => void;
  validationErrors: string[];
  showArtifactTargetPath?: boolean;
  documentWriteback?: FeishuStageWritebackProps;
  /** Enable the second initial-stage trigger (修改初稿). Only valid for document_edit_zip initial stages. */
  enableReviseTrigger?: boolean;
}

const STAGE_WRITEBACK_PLACEHOLDERS: Record<FeishuStageId, string> = {
  initial: "例如：视频初审",
  first_review: "例如：视频终审",
  final_review: "例如：终版视频",
};

const STAGE_LABELS: Record<FeishuStageId, string> = {
  initial: "初稿",
  first_review: "初审修改",
  final_review: "终审修改",
};
const ATTACHMENT_UI_TYPES = new Set(["attachment", "attachments"]);
const SINGLE_SELECT_UI_TYPES = new Set(["singleselect", "select"]);

function normalizedMetadataType(value: StageMetadataField["type"]): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/u.test(value.trim())) return Number(value.trim());
  return null;
}

function normalizedMetadataUiType(value: StageMetadataField["uiType"]): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return value.trim().toLowerCase().replace(/[\s_-]/gu, "");
}

function hasStrictMetadataType(
  field: StageMetadataField,
  numericType: number,
  uiTypes: ReadonlySet<string>,
): boolean {
  const hasType = field.type !== null && field.type !== undefined && field.type !== "";
  const hasUiType = field.uiType !== null && field.uiType !== undefined && field.uiType !== "";
  if (!hasType && !hasUiType) return false;
  if (hasType && normalizedMetadataType(field.type) !== numericType) return false;
  if (hasUiType && !uiTypes.has(normalizedMetadataUiType(field.uiType) ?? "")) return false;
  return true;
}

export function isAttachmentField(field: StageMetadataField): boolean {
  return hasStrictMetadataType(field, 17, ATTACHMENT_UI_TYPES);
}

const TEXT_UI_TYPES = new Set(["text"]);

/** The record's VMID lives in a plain text field. */
export function isTextField(field: StageMetadataField): boolean {
  return hasStrictMetadataType(field, 1, TEXT_UI_TYPES);
}

export function isSingleSelectField(field: StageMetadataField): boolean {
  return hasStrictMetadataType(field, 3, SINGLE_SELECT_UI_TYPES);
}

const MULTI_SELECT_UI_TYPES = new Set(["multiselect", "multipleselect"]);

/** Stage trigger fields may be single-select or multi-select (ticking a stage's option). */
export function isStageTriggerField(field: StageMetadataField): boolean {
  return isSingleSelectField(field) || hasStrictMetadataType(field, 4, MULTI_SELECT_UI_TYPES);
}

export function audioDraftFromStage(audio: FeishuStageValue["audio"]): FeishuStageAudioDraft {
  const source = audio.mode === "replace_original" ? audio.source : null;
  return {
    docxAnchorText: source?.kind === "docx_section" ? source.anchorText ?? "" : "",
    baseAttachmentFieldId: source?.kind === "base_attachment" ? source.fieldId ?? "" : "",
    durationToleranceSeconds: audio.durationToleranceSeconds ?? 3,
  };
}

function cloneStage(value: FeishuStageValue): FeishuStageValue {
  return {
    ...value,
    trigger: { ...value.trigger },
    ...(value.reviseTrigger != null
      ? { reviseTrigger: { ...value.reviseTrigger } }
      : value.reviseTrigger === null ? { reviseTrigger: null } : {}),
    videoSource: { ...value.videoSource },
    reviewSource: { ...value.reviewSource },
    audio: { ...value.audio, source: value.audio.source ? { ...value.audio.source } : value.audio.source },
    ...(value.documentWriteback ? { documentWriteback: { ...value.documentWriteback } } : {}),
  };
}

function sourceLabel(source: StageSourceValue): string {
  if (source.kind === "none") return "无";
  return source.kind === "docx_section" ? "文档目录" : "Base 附件字段";
}

export function FeishuStageEditor({
  stageId,
  value,
  metadataFields,
  statusOptions,
  disabled,
  audioDraft,
  onChange,
  onAudioChange,
  validationErrors,
  showArtifactTargetPath = true,
  documentWriteback,
  enableReviseTrigger = false,
}: FeishuStageEditorProps) {
  const label = STAGE_LABELS[stageId];
  const attachmentFields = metadataFields.filter(isAttachmentField);
  const textFields = metadataFields.filter(isTextField);
  const update = (patch: Partial<FeishuStageValue>) => onChange({ ...cloneStage(value), ...patch });
  const updateSource = (key: "videoSource" | "reviewSource", source: StageSourceValue) => update({ [key]: source } as Partial<FeishuStageValue>);
  const audioSelection: StageAudioSelection = value.audio.mode === "video_original"
    ? "video_original"
    : value.audio.source?.kind ?? "docx_section";

  function emitAudio(selection: StageAudioSelection, draft: FeishuStageAudioDraft) {
    if (selection === "video_original") {
      onAudioChange({ mode: "video_original" }, draft);
      return;
    }
    onAudioChange({
      mode: "replace_original",
      source: selection === "docx_section"
        ? { kind: "docx_section", anchorText: draft.docxAnchorText }
        : { kind: "base_attachment", fieldId: draft.baseAttachmentFieldId },
      durationToleranceSeconds: draft.durationToleranceSeconds,
    }, draft);
  }

  function selectTrigger(event: ChangeEvent<HTMLSelectElement>) {
    const option = statusOptions.find((candidate) => candidate.id === event.target.value);
    update({
      trigger: {
        ...value.trigger,
        optionId: option?.id ?? null,
        value: option?.name ?? "",
      },
    });
  }

  function selectSourceKind(key: "videoSource" | "reviewSource", kind: StageSourceKind) {
    const current = value[key];
    if (kind === "none") {
      updateSource(key, { kind });
      return;
    }
    if (kind === "vm") {
      updateSource(key, { kind, vmidFieldId: current.vmidFieldId ?? "",
        department: current.department ?? "", reason: current.reason ?? "" });
      return;
    }
    updateSource(key, kind === "docx_section"
      ? { kind, anchorText: current.anchorText ?? "" }
      : { kind, fieldId: current.fieldId ?? attachmentFields[0]?.fieldId ?? "" });
  }

  function sourceControl(key: "videoSource" | "reviewSource", title: string) {
    const source = value[key];
    const docx = source.kind === "docx_section";
    const none = source.kind === "none";
    // Only a document_edit_zip initial draft may read no review comments; greyed out until the
    // package declares draft_review_none.
    const offerNone = key === "reviewSource" && stageId === "initial" && documentWriteback !== undefined;
    return <div className="feishu-stage-source-group">
      <label>
        <span>{title}来源类型</span>
        <select
          aria-label={`${label}${title}来源类型`}
          value={source.kind}
          disabled={disabled}
          onChange={(event) => selectSourceKind(key, event.target.value as StageSourceKind)}
        >
          <option value="docx_section">文档目录</option>
          {key === "videoSource" && <option value="base_attachment">Base 附件字段</option>}
          {key === "videoSource" && <option value="vm">VM 成片</option>}
          {(offerNone || none) && <option value="none" disabled={!documentWriteback?.reviewNoneSupported}>无</option>}
        </select>
      </label>
      {none ? (
        <>
          <label>
            <span>{title}目录标题</span>
            <input
              aria-label={`${label}${title}目录标题`}
              value=""
              disabled
              placeholder="不读剪辑意见"
            />
          </label>
          <small>初稿只按通用粗剪自动剪辑</small>
        </>
      ) : docx ? (
        <label>
          <span>{title}目录标题</span>
          <input
            aria-label={`${label}${title}目录标题`}
            value={source.anchorText ?? ""}
            disabled={disabled}
            maxLength={512}
            onChange={(event) => updateSource(key, { kind: "docx_section", anchorText: event.target.value })}
            placeholder={title === "视频" ? "例如：录屏" : "例如：修改意见"}
          />
        </label>
      ) : source.kind === "vm" ? (
        <>
          <label>
            <span>{title}VMID 字段</span>
            <select
              aria-label={`${label}${title}VMID 字段`}
              value={source.vmidFieldId ?? ""}
              disabled={disabled}
              onChange={(event) => updateSource(key, { kind: "vm", vmidFieldId: event.target.value,
                department: source.department ?? "", reason: source.reason ?? "" })}
            >
              <option value="">选择文本字段</option>
              {textFields.map((field, index) => <option key={`${field.fieldId}:${index}`} value={field.fieldId}>{field.fieldName}</option>)}
            </select>
          </label>
          <label>
            <span>{title}申请部门</span>
            <input
              aria-label={`${label}${title}申请部门`}
              value={source.department ?? ""}
              disabled={disabled}
              maxLength={100}
              onChange={(event) => updateSource(key, { kind: "vm", vmidFieldId: source.vmidFieldId ?? "",
                department: event.target.value, reason: source.reason ?? "" })}
            />
          </label>
          <label>
            <span>{title}申请用途</span>
            <input
              aria-label={`${label}${title}申请用途`}
              value={source.reason ?? ""}
              disabled={disabled}
              maxLength={500}
              onChange={(event) => updateSource(key, { kind: "vm", vmidFieldId: source.vmidFieldId ?? "",
                department: source.department ?? "", reason: event.target.value })}
            />
          </label>
        </>
      ) : (
        <label>
          <span>{title}附件字段</span>
          <select
            aria-label={`${label}${title}附件字段`}
            value={source.fieldId ?? ""}
            disabled={disabled}
            onChange={(event) => updateSource(key, { kind: "base_attachment", fieldId: event.target.value })}
          >
            <option value="">选择附件字段</option>
            {attachmentFields.map((field, index) => <option key={`${field.fieldId}:${index}`} value={field.fieldId}>{field.fieldName}</option>)}
          </select>
        </label>
      )}
    </div>;
  }

  return <details className="feishu-stage-editor" open>
    <summary>
      <span className="feishu-stage-summary-main">
        <input
          type="checkbox"
          aria-label={`启用${label}`}
          checked={value.enabled}
          disabled={disabled}
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => update({ enabled: event.target.checked })}
        />
        <strong>{label}</strong>
      </span>
      <span className={`feishu-stage-state${value.enabled ? " is-enabled" : ""}`}>{value.enabled ? "已启用" : "已关闭"}</span>
    </summary>
    <div className="feishu-stage-editor-body">
      <div className="feishu-stage-trigger">
        <label>
          <span>{label}触发选项{stageId === "initial" && enableReviseTrigger ? "（重剪）" : ""}</span>
          <select
            aria-label={`${label}触发选项`}
            value={value.trigger.optionId ?? ""}
            disabled={disabled || statusOptions.length === 0}
            onChange={selectTrigger}
          >
            <option value="">选择状态选项</option>
            {statusOptions.map((option, index) => <option key={`${option.id}:${index}`} value={option.id}>{option.name}</option>)}
          </select>
        </label>
        {stageId === "initial" && enableReviseTrigger && (
          <label>
            <span>修改初稿触发选项（可选）</span>
            <select
              aria-label="修改初稿触发选项"
              value={value.reviseTrigger?.optionId ?? ""}
              disabled={disabled || statusOptions.length === 0}
              onChange={(event) => {
                const option = statusOptions.find((candidate) => candidate.id === event.target.value);
                update({
                  reviseTrigger: option
                    ? { fieldId: value.trigger.fieldId, fieldName: value.trigger.fieldName, optionId: option.id, value: option.name }
                    : null,
                });
              }}
            >
              <option value="">不设置第二个触发选项</option>
              {statusOptions
                .filter((option) => option.id !== value.trigger.optionId)
                .map((option, index) => <option key={`${option.id}:${index}`} value={option.id}>{option.name}</option>)}
            </select>
            <small>
              {value.reviseTrigger
                ? "选这个选项时按最新一版初稿的剪辑备注修改；主触发选项从原片重剪"
                : "未设置：主触发选项每次都从原片重剪，系统不会按剪辑备注修改初稿"}
            </small>
          </label>
        )}
      </div>
      <div className="feishu-stage-source-grid">
        {sourceControl("videoSource", "视频")}
        {documentWriteback?.supported && documentWriteback.previousAnchor !== undefined
          ? <div className="feishu-stage-source-group">
            <label>
              <span>剪辑意见目录标题</span>
              <input
                aria-label={`${label}剪辑意见目录标题`}
                value={documentWriteback.previousAnchor ?? ""}
                readOnly
                disabled
                placeholder="请先填写上一阶段的成片回写目录标题"
              />
            </label>
            <small>读取上一阶段回写位置下的意见</small>
          </div>
          : sourceControl("reviewSource", "剪辑意见")}
        {documentWriteback && <div className="feishu-stage-source-group">
          <label>
            <span>成片回写目录标题</span>
            <input
              aria-label={`${label}成片回写目录标题`}
              value={value.documentWriteback?.anchorText ?? ""}
              disabled={disabled || !documentWriteback.supported}
              maxLength={512}
              placeholder={documentWriteback.supported ? STAGE_WRITEBACK_PLACEHOLDERS[stageId] : "当前剪辑包版本按固定标题回写"}
              onChange={(event) => update({
                documentWriteback: writebackValue(event.target.value, value.documentWriteback?.insertAfterText ?? ""),
              })}
            />
          </label>
          {documentWriteback.supported
            ? <small>文档里没有这个标题时，剪辑包会按原文字新建，不自动编号</small>
            : <small>当前剪辑包版本按固定标题回写</small>}
          <label>
            <span>新建时插在哪个目录下方</span>
            <input
              aria-label={`${label}新建时插在哪个目录下方`}
              value={value.documentWriteback?.insertAfterText ?? ""}
              disabled={disabled || !documentWriteback.supported || !documentWriteback.insertAfterSupported}
              maxLength={512}
              placeholder={documentWriteback.supported && documentWriteback.insertAfterSupported
                ? "可选，填文档里已有的标题"
                : "当前剪辑包版本不支持"}
              onChange={(event) => update({
                documentWriteback: writebackValue(value.documentWriteback?.anchorText ?? "", event.target.value),
              })}
            />
          </label>
          {documentWriteback.supported && documentWriteback.insertAfterSupported && <small>
            {stageId === "initial"
              ? "不填时插在原片所在章节末尾；原片不在文档里时插在“节点 / 上线”之前"
              : "不填时插在上一阶段回写标题那一节的末尾"}
          </small>}
        </div>}
      </div>

      <fieldset className="feishu-stage-audio" disabled={disabled}>
        <legend>音频来源</legend>
        <label>
          <span>音频来源</span>
          <select
            aria-label={`${label}音频来源`}
            value={audioSelection}
            onChange={(event) => emitAudio(event.target.value as StageAudioSelection, audioDraft)}
          >
            <option value="video_original">视频原音</option>
            <option value="docx_section">文档目录</option>
            <option value="base_attachment" disabled={attachmentFields.length === 0}>
              {attachmentFields.length === 0 ? "Base 字段附件（无可用字段）" : "Base 字段附件"}
            </option>
          </select>
        </label>
        <div className="feishu-stage-audio-fields">
          {audioSelection === "video_original" ? <label>
            <span>音频来源详情</span>
            <input
              aria-label={`${label}音频来源详情`}
              value=""
              disabled
              placeholder="视频原音无需设置"
              readOnly
            />
          </label> : audioSelection === "docx_section" ? <label>
            <span>音频目录标题</span>
            <input
              aria-label={`${label}音频目录标题`}
              value={audioDraft.docxAnchorText}
              maxLength={512}
              onChange={(event) => emitAudio(audioSelection, {
                ...audioDraft,
                docxAnchorText: event.target.value,
              })}
              placeholder="例如：配音"
            />
          </label> : <label>
            <span>音频附件字段</span>
            <select
              aria-label={`${label}音频附件字段`}
              value={audioDraft.baseAttachmentFieldId}
              onChange={(event) => emitAudio(audioSelection, {
                ...audioDraft,
                baseAttachmentFieldId: event.target.value,
              })}
            >
              <option value="">选择音频附件字段</option>
              {attachmentFields.map((field, index) => <option key={`${field.fieldId}:${index}`} value={field.fieldId}>{field.fieldName}</option>)}
            </select>
          </label>}
          <label>
            <span>时长误差（秒）</span>
            <input
              aria-label={`${label}时长误差（秒）`}
              type="number"
              min="0.1"
              step="0.1"
              disabled={audioSelection === "video_original"}
              value={audioDraft.durationToleranceSeconds}
              onChange={(event) => emitAudio(audioSelection, {
                ...audioDraft,
                durationToleranceSeconds: Number(event.target.value),
              })}
            />
          </label>
        </div>
      </fieldset>

      <div className="feishu-stage-grid feishu-stage-output-grid">
        {showArtifactTargetPath && <label>
          <span>ZIP 目标目录</span>
          <input
            aria-label={`${label} ZIP 目标目录`}
            value={value.artifactTargetPath ?? ""}
            disabled={disabled}
            onChange={(event) => update({ artifactTargetPath: event.target.value })}
            placeholder="本机或 NAS 目录"
          />
        </label>}
        <label>
          <span>命名后缀</span>
          <input
            aria-label={`${label}命名后缀`}
            value={value.nameSuffix}
            disabled={disabled}
            onChange={(event) => update({ nameSuffix: event.target.value })}
            placeholder={`例如：_${label}`}
          />
        </label>
      </div>

      {validationErrors.length > 0 && <ul className="feishu-stage-errors" role="alert">
        {validationErrors.map((error) => <li key={error}>{error}</li>)}
      </ul>}
      <span className="feishu-stage-source-note">视频：{sourceLabel(value.videoSource)} · 意见：{sourceLabel(value.reviewSource)}</span>
    </div>
  </details>;
}

export const FEISHU_STAGE_LABELS = STAGE_LABELS;
