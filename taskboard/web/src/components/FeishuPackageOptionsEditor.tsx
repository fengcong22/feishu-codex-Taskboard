import type { FeishuFieldMetadata, FeishuPackageOptions, FeishuPackagePreset } from "../types";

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

export const PACKAGE_PRESETS: Array<{ id: FeishuPackagePreset; label: string }> = [
  { id: "politics-fine", label: "政治精剪" },
  { id: "civics-medium", label: "道法中剪" },
  { id: "english-dub", label: "英语配音" },
  { id: "general-medium", label: "通用" },
];

export const EMPTY_PACKAGE_OPTIONS: FeishuPackageOptions = { selfEdit: null, defaultSfx: null, bgm: null, preset: null };

const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/u;

/** A material folder a record names must be a full path inside one of the subject's roots. */
export function packageOptionsSaveError(options: FeishuPackageOptions | null): string | null {
  const value = options ?? EMPTY_PACKAGE_OPTIONS;
  const roots = value.sourceRoots ?? [];
  if (roots.some((root) => root.path.trim() !== "" && !ABSOLUTE_PATH.test(root.path.trim()))) {
    return "素材根目录要填完整路径，例如 Z:\\学科实录素材的传输";
  }
  if (value.sourceFolderField && roots.every((root) => root.path.trim() === "")) {
    return "选了素材文件夹字段，还要填至少一个素材根目录";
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
    sourceFolderField: options.sourceFolderField ?? null,
    sourceRoots: roots.length ? roots : null,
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
  if (value.preset === null) return "请在剪辑包选项中选择剪辑预设";
  return null;
}

export function FeishuPackageOptionsEditor({ value, disabled, onChange, fields = [] }: {
  value: FeishuPackageOptions | null;
  disabled: boolean;
  onChange: (value: FeishuPackageOptions) => void;
  /** The table's fields: one may hold a lesson's material folder. */
  fields?: FeishuFieldMetadata[];
}) {
  const options = value ?? EMPTY_PACKAGE_OPTIONS;
  const roots = options.sourceRoots ?? [];
  const configuredField = options.sourceFolderField ?? null;
  const setRoots = (next: Array<{ id: string; path: string }>) =>
    onChange({ ...options, sourceRoots: next.length ? next : null });
  return <fieldset className="feishu-config-card feishu-package-options" disabled={disabled}>
    <legend>剪辑包选项</legend>
    <p className="feishu-execution-help">这些选项随每次运行交给剪辑包；启用学科前四项都需要选择。</p>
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
      <span className="feishu-package-option-label">剪辑预设</span>
      <select aria-label="剪辑预设" value={options.preset ?? ""}
        onChange={(event) => onChange({ ...options, preset: (event.target.value || null) as FeishuPackagePreset | null })}>
        <option value="">请选择剪辑预设</option>
        {PACKAGE_PRESETS.map((preset) => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
      </select>
    </label>
    <div className="feishu-package-option">
      <label>
        <span className="feishu-package-option-label">素材文件夹字段</span>
        <select
          aria-label="素材文件夹字段"
          value={configuredField?.fieldId ?? ""}
          onChange={(event) => {
            const field = fields.find((item) => item.fieldId === event.target.value);
            onChange({
              ...options,
              sourceFolderField: field ? { fieldId: field.fieldId, fieldName: field.fieldName } : null,
            });
          }}
        >
          <option value="">不按记录里的素材文件夹取（用素材文档里的视频）</option>
          {configuredField && !fields.some((field) => field.fieldId === configuredField.fieldId)
            && <option value={configuredField.fieldId}>{configuredField.fieldName}（已有配置）</option>}
          {fields.map((field) => <option key={field.fieldId} value={field.fieldId}>{field.fieldName}</option>)}
        </select>
      </label>
      <p className="feishu-execution-help">录屏 + 讲师实拍的课，从这里取这一节课的素材文件夹；留空则按素材文档里的视频剪。</p>
      <div role="group" aria-label="素材根目录">
        <span className="feishu-package-option-label">素材根目录</span>
        <p className="feishu-execution-help">记录里的文件夹必须落在下面某一个根目录里面，否则运行会被拦下。</p>
        {roots.map((root, index) => <label key={root.id} className="feishu-package-option-choice">
          <input
            aria-label={`素材根目录 ${index + 1}`}
            value={root.path}
            placeholder="Z:\\学科实录素材的传输"
            onChange={(event) => setRoots(roots.map((item, k) =>
              k === index ? { ...item, path: event.target.value } : item))}
          />
          <button type="button" aria-label={`删除素材根目录 ${index + 1}`}
            onClick={() => setRoots(roots.filter((_, k) => k !== index))}>删除</button>
        </label>)}
        <button type="button" aria-label="添加素材根目录"
          onClick={() => setRoots([...roots, { id: nextSourceRootId(roots), path: "" }])}>添加根目录</button>
      </div>
    </div>
  </fieldset>;
}
