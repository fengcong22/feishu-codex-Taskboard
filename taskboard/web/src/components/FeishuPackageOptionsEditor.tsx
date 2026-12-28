import { useState } from "react";
import { checkSourceRoot, type SourceRootCheck } from "../api";
import type {
  FeishuFieldMetadata, FeishuPackageOptions, FeishuPackageStrength, FeishuPackageStrengthItemKey,
  FeishuPackageStrengthItems,
} from "../types";

/** Switches handed to auto-cut-autoedit (document_edit_zip) through the source manifest. */
const SWITCHES: Array<{ key: "selfEdit" | "defaultSfx" | "bgm"; label: string; on: string; off: string }> = [
  {
    key: "selfEdit",
    label: "初稿自动剪辑",
    on: "按常规剪辑规则自行处理（停顿、气口、讲错、重复、打嗝），同时处理讲师意见",
    off: "只处理讲师意见",
  },
  {
    key: "defaultSfx",
    label: "音效需求",
    on: "按规则给画面事件自动加音效",
    off: "不自动加；讲师意见附了音效文件就照放，没附就写进反馈表",
  },
  {
    key: "bgm",
    label: "BGM",
    on: "需要加 BGM（目前在反馈表提示人工添加，并留一条空 BGM 轨）",
    off: "不加",
  },
];

/** How hard the package cuts; sent as `package_options.strength`. */
export const PACKAGE_STRENGTHS: Array<{ id: FeishuPackageStrength; label: string; hint: string }> = [
  { id: "轻剪", label: "轻剪", hint: "只剪停顿、口吃、重录、杂音" },
  { id: "中剪", label: "中剪（默认）", hint: "再加上“呃/嗯”和卡顿的“这个”" },
  { id: "精剪", label: "精剪", hint: "建议里的语气词、空话、复述也剪" },
];

/** The six switchable parts of edit intensity; sent as `package_options.strength_items`. */
export const PACKAGE_STRENGTH_ITEMS: Array<{ key: FeishuPackageStrengthItemKey; label: string; on: string; off: string }> = [
  { key: "pauseCompress", label: "压缩过长停顿", on: "超过规范上限的停顿压到目标时长，提问后保留思考时间", off: "不压缩，原样保留" },
  { key: "pauseHold", label: "自动补停顿", on: "在答问、思考、知识点、翻页处自动留出 2～3 秒", off: "不自动补充停顿" },
  { key: "disfluency", label: "口吃与重录", on: "剪口吃、重说、多字重复、念课题", off: "不剪，只列进反馈表" },
  { key: "noise", label: "杂音（咳嗽、清嗓）", on: "系统识别到就直接剪", off: "不剪，只列进反馈表" },
  { key: "safeFillers", label: "犹豫音（呃、嗯、卡顿的“这个”）", on: "直接剪", off: "只建议，回复“都删”才执行" },
  { key: "suggestions", label: "语气词、空话、复述、整段多余", on: "直接剪", off: "只建议，回复“都删”才执行" },
];

/** What each level stands for: picking a level fills the six switches in. */
export const PACKAGE_STRENGTH_ITEM_DEFAULTS: Record<FeishuPackageStrength, FeishuPackageStrengthItems> = {
  "轻剪": { pauseCompress: true, pauseHold: true, disfluency: true, noise: true, safeFillers: false, suggestions: false },
  "中剪": { pauseCompress: true, pauseHold: true, disfluency: true, noise: true, safeFillers: true, suggestions: false },
  "精剪": { pauseCompress: true, pauseHold: true, disfluency: true, noise: true, safeFillers: true, suggestions: true },
};

/** The six switches a level stands for. */
export function strengthItemsFor(level: FeishuPackageStrength | null | undefined): FeishuPackageStrengthItems {
  return { ...PACKAGE_STRENGTH_ITEM_DEFAULTS[level ?? "中剪"] };
}

/** The level whose defaults equal these switches, or null when adjusted by hand. */
export function strengthLevelOf(items: FeishuPackageStrengthItems | null | undefined): FeishuPackageStrength | null {
  if (!items) return null;
  return (Object.keys(PACKAGE_STRENGTH_ITEM_DEFAULTS) as FeishuPackageStrength[])
    .find((level) => PACKAGE_STRENGTH_ITEMS.every((item) => items[item.key] === PACKAGE_STRENGTH_ITEM_DEFAULTS[level][item.key])) ?? null;
}

export const EMPTY_PACKAGE_OPTIONS: FeishuPackageOptions = {
  selfEdit: null, defaultSfx: null, bgm: null, preset: null, strength: "中剪",
};

const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/u;

/** With the screen + camera mode on, a folder-name field and at least one full material path. */
export function packageOptionsSaveError(options: FeishuPackageOptions | null): string | null {
  const value = options ?? EMPTY_PACKAGE_OPTIONS;
  const roots = value.sourceRoots ?? [];
  if (roots.some((root) => root.path.trim() !== "" && !ABSOLUTE_PATH.test(root.path.trim()))) {
    return "素材路径要填完整路径，例如 Z:\\学科实录素材的传输";
  }
  return null;
}

/** What is saved and sent to the server: blank root rows are dropped, an unset field is null. */
export function packageOptionsForSave(options: FeishuPackageOptions): FeishuPackageOptions {
  const roots = (options.sourceRoots ?? [])
    .map((root) => ({ id: root.id, path: root.path.trim() }))
    .filter((root) => root.path !== "");
  return {
    ...options,
    screenCamera: options.screenCamera === true,
    sourceFolderField: options.sourceFolderField ?? null,
    sourceRoots: roots.length ? roots : null,
    preset: options.preset ?? "general-medium",
    strength: options.strength ?? "中剪",
    // An older subject that only names a level is converted to the six switches that level stands for.
    strengthItems: options.strengthItems ?? strengthItemsFor(options.strength ?? "中剪"),
  };
}

/** A new root's id: `nas-1`, `nas-2` … the first the subject does not use yet. */
export function nextSourceRootId(roots: Array<{ id: string }>): string {
  const used = new Set(roots.map((root) => root.id));
  let n = 1;
  while (used.has(`nas-${n}`)) n += 1;
  return `nas-${n}`;
}

/** The first missing option, phrased for the enable button; null when every option is set. */
export function packageOptionsIncompleteReason(options: FeishuPackageOptions | null): string | null {
  const value = options ?? EMPTY_PACKAGE_OPTIONS;
  const missing = SWITCHES.find((item) => value[item.key] === null);
  if (missing) return `请在剪辑包选项中选择「${missing.label}」开或关`;
  if (value.strengthItems && PACKAGE_STRENGTH_ITEMS.some((item) => value.strengthItems![item.key] === null)) {
    return "请选择完整的剪辑强度分项";
  }
  if (value.screenCamera) {
    if (!value.sourceFolderField) return "录屏 + 实拍模式已打开，请选择素材文件夹命名字段";
    if (!(value.sourceRoots ?? []).some((root) => root.path.trim() !== "")) return "录屏 + 实拍模式已打开，请填写素材路径";
  }
  return null;
}

export function FeishuPackageOptionsEditor({ value, disabled, onChange, fields = [], strengthItemsSupported = false }: {
  value: FeishuPackageOptions | null;
  disabled: boolean;
  onChange: (value: FeishuPackageOptions) => void;
  /** The table's fields: one may hold a lesson's material folder. */
  fields?: FeishuFieldMetadata[];
  /** The selected package declares the edit_strength_items input: show the six switches. */
  strengthItemsSupported?: boolean;
}) {
  const options = value ?? EMPTY_PACKAGE_OPTIONS;
  const strength = options.strength ?? "中剪";
  // An older subject that only names a level is shown as the six switches that level stands for.
  const strengthItems = options.strengthItems ?? strengthItemsFor(strength);
  const setStrengthItem = (key: FeishuPackageStrengthItemKey, enabled: boolean) =>
    onChange({ ...options, strengthItems: { ...strengthItems, [key]: enabled }, strength: options.strength ?? "中剪" });
  const roots = options.sourceRoots ?? [];
  const configuredField = options.sourceFolderField ?? null;
  const setRoots = (next: Array<{ id: string; path: string }>) =>
    onChange({ ...options, sourceRoots: next.length ? next : null });
  return <fieldset className="feishu-config-card feishu-package-options" disabled={disabled}>
    <legend>剪辑包选项</legend>
    <p className="feishu-execution-help">这些选项随每次运行交给剪辑包；启用学科前三项都需要选择。</p>
    {SWITCHES.map((item) => <div className="feishu-package-option" key={item.key} role="radiogroup" aria-label={item.label}>
      <span className="feishu-package-option-label">{item.label}</span>
      {([true, false] as const).map((enabled) => <label key={String(enabled)} className="feishu-package-option-choice">
        <input
          type="radio"
          name={`package-option-${item.key}`}
          aria-label={`${item.label}：${enabled ? "开" : "关"}`}
          checked={options[item.key] === enabled}
          onChange={() => onChange({ ...options, [item.key]: enabled })}
        />
        <span><strong>{enabled ? "开" : "关"}</strong>：{enabled ? item.on : item.off}</span>
      </label>)}
    </div>)}
    <label className="feishu-package-option">
      <span className="feishu-package-option-label">剪辑强度</span>
      <select
        aria-label="剪辑强度"
        value={options.strength ?? "中剪"}
        onChange={(event) => onChange({
          ...options,
          strength: event.target.value as FeishuPackageOptions["strength"],
          // Picking a level fills the six switches in; they can still be adjusted below.
          ...(strengthItemsSupported
            ? { strengthItems: strengthItemsFor(event.target.value as FeishuPackageOptions["strength"]) }
            : {}),
        })}
      >
        {PACKAGE_STRENGTHS.map((item) =>
          <option key={item.id} value={item.id}>{item.label}：{item.hint}</option>)}
      </select>
    </label>
    {strengthItemsSupported && <div className="feishu-package-option" role="group" aria-label="剪辑强度分项">
      <span className="feishu-package-option-label">剪辑强度分项</span>
      <p className="feishu-execution-help">选一个档次会自动勾好下面几项，之后可以逐项改。{strengthLevelOf(options.strengthItems) === null
        ? "当前是自定义组合。" : ""}</p>
      {PACKAGE_STRENGTH_ITEMS.map((item) => <label key={item.key} className="feishu-package-option-choice">
        <input
          type="checkbox"
          aria-label={`${item.label}：${item.on}`}
          checked={strengthItems[item.key] === true}
          onChange={(event) => setStrengthItem(item.key, event.target.checked)}
        />
        <span><strong>{item.label}</strong>：{strengthItems[item.key] === true ? item.on : item.off}</span>
      </label>)}
    </div>}
    <div className="feishu-package-option" role="radiogroup" aria-label="录屏 + 实拍模式">
      <span className="feishu-package-option-label">录屏 + 实拍模式</span>
      {([true, false] as const).map((enabled) => <label key={String(enabled)} className="feishu-package-option-choice">
        <input
          type="radio"
          name="package-option-screenCamera"
          aria-label={`录屏 + 实拍模式：${enabled ? "开" : "关"}`}
          checked={(options.screenCamera === true) === enabled}
          onChange={() => onChange({ ...options, screenCamera: enabled })}
        />
        <span><strong>{enabled ? "开" : "关"}</strong>：{enabled
          ? "一节课是录屏 + 讲师实拍两路素材，从素材路径下按文件夹名找这节课的素材"
          : "按素材文档里的视频剪"}</span>
      </label>)}
    </div>
    {options.screenCamera === true && <div className="feishu-package-option feishu-package-source">
      <label className="feishu-package-source-field">
        <span className="feishu-package-option-label">素材文件夹命名字段</span>
        <select
          aria-label="素材文件夹命名字段"
          value={configuredField?.fieldId ?? ""}
          onChange={(event) => {
            const field = fields.find((item) => item.fieldId === event.target.value);
            onChange({
              ...options,
              sourceFolderField: field ? { fieldId: field.fieldId, fieldName: field.fieldName } : null,
            });
          }}
        >
          <option value="">请选择字段</option>
          {configuredField && !fields.some((field) => field.fieldId === configuredField.fieldId)
            && <option value={configuredField.fieldId}>{configuredField.fieldName}（已有配置）</option>}
          {fields.map((field) => <option key={field.fieldId} value={field.fieldId}>{field.fieldName}</option>)}
        </select>
      </label>
      <p className="feishu-execution-help">这个字段的值是这节课素材文件夹的名字（只写名字，不写路径）。</p>
      <div role="group" aria-label="素材路径" className="feishu-package-source-roots">
        <span className="feishu-package-option-label">素材路径</span>
        <p className="feishu-execution-help">填 NAS 上的素材总目录。运行时在这些目录下 3 层以内按文件夹名找这节课的素材，必须正好找到一个。</p>
        {roots.map((root, index) => <SourceRootRow
          key={root.id}
          index={index}
          path={root.path}
          onPathChange={(next) => setRoots(roots.map((item, k) => k === index ? { ...item, path: next } : item))}
          onRemove={() => setRoots(roots.filter((_, k) => k !== index))}
        />)}
        <button type="button" aria-label="添加素材路径"
          onClick={() => setRoots([...roots, { id: nextSourceRootId(roots), path: "" }])}>添加素材路径</button>
      </div>
    </div>}
  </fieldset>;
}

/** One material path: typed in by hand, with a button that checks this computer can open it. */
function SourceRootRow({ index, path, onPathChange, onRemove }: {
  index: number;
  path: string;
  onPathChange: (path: string) => void;
  onRemove: () => void;
}) {
  const [check, setCheck] = useState<{ path: string; state: "checking" | SourceRootCheck | Error } | null>(null);
  const current = check && check.path === path ? check.state : null;
  const runCheck = async () => {
    const target = path;
    setCheck({ path: target, state: "checking" });
    try {
      const result = await checkSourceRoot(target.trim());
      setCheck({ path: target, state: result });
    } catch (error) {
      setCheck({ path: target, state: error instanceof Error ? error : new Error(String(error)) });
    }
  };
  let status: string | null = null;
  let ok = false;
  if (current === "checking") status = "正在检测…";
  else if (current instanceof Error) status = `检测失败：${current.message}`;
  else if (current) {
    ok = current.ok;
    status = current.ok ? `可以访问（下面有 ${current.folders ?? 0} 个文件夹）` : current.message;
  }
  return <div className="feishu-package-source-root">
    <input
      aria-label={`素材路径 ${index + 1}`}
      value={path}
      placeholder="E:\--剪辑工程--\01【小学数学】1-2年级同步课"
      onChange={(event) => onPathChange(event.target.value)}
    />
    <button type="button" aria-label={`检测素材路径 ${index + 1}`}
      disabled={path.trim() === "" || current === "checking"}
      onClick={() => { void runCheck(); }}>检测连通性</button>
    <button type="button" aria-label={`删除素材路径 ${index + 1}`} onClick={onRemove}>删除</button>
    {status && <span role="status" className={ok ? "feishu-execution-help" : "feishu-execution-help feishu-package-inspection-feedback is-error"}>{status}</span>}
  </div>;
}
