import { validateDeliveryConfig } from "../../shared/feishu-delivery-config.mjs";
import type { FeishuDeliveryConfig, FeishuFieldMetadata } from "./types";

const STAGE_LABELS: Record<string, string> = {
  initial: "初稿",
  first_review: "初审修改",
  final_review: "终审修改",
};

const MOMENT_LABELS: Record<string, string> = {
  onProcessing: "处理中",
  onUploaded: "ZIP 上传成功",
};

/** Where an operator fixes the setting named by a delivery validation path. */
function issueLocation(path: string): { tab: string; item: string; selects: "field" | "option" | "value" } | null {
  switch (path) {
    case "delivery.rootPath":
      return { tab: "存储与目录", item: "课程交付总路径", selects: "value" };
    case "delivery.courseNaming.fieldId":
      return { tab: "存储与目录", item: "课程名称字段", selects: "field" };
    case "namingField.fieldId":
      return { tab: "素材与阶段", item: "命名字段", selects: "field" };
    case "upload.enabled":
    case "delivery.coursePathWriteback.enabled":
      return { tab: "飞书回写", item: "首个 ZIP 成功后回写课程目录", selects: "value" };
    case "delivery.coursePathWriteback.fieldId":
      return { tab: "飞书回写", item: "课程目录文本字段", selects: "field" };
    case "delivery.finalDirectoryTrigger.fieldId":
      return { tab: "存储与目录", item: "创建 00成片的触发字段", selects: "field" };
    case "delivery.finalDirectoryTrigger.optionId":
      return { tab: "存储与目录", item: "创建 00成片的触发选项", selects: "option" };
    default:
      break;
  }
  const match = /^delivery\.writeback\.(\w+)\.(onProcessing|onUploaded)(?:\[(\d+)\]\.(fieldId|optionId))?$/u.exec(path);
  if (!match) return null;
  const [, stageId, moment, index, key] = match;
  const stage = STAGE_LABELS[stageId];
  if (!stage) return null;
  const base = `${stage}「${MOMENT_LABELS[moment]}」`;
  if (index === undefined) return { tab: "飞书回写", item: `${base}回写`, selects: "value" };
  return {
    tab: "飞书回写",
    item: `${base}第 ${Number(index) + 1} 条回写的${key === "fieldId" ? "字段" : "选项"}`,
    selects: key === "fieldId" ? "field" : "option",
  };
}

function issueProblem(code: string, selects: "field" | "option" | "value"): string | null {
  if (code === "DELIVERY_ROOT_PATH_REQUIRED") return "未填写（需要绝对路径）";
  if (code === "UPLOAD_REQUIRED") return "需要先开启 ZIP 上传";
  if (code === "WRITEBACK_FIELD_CONFLICT") return "与同一时机的另一条回写用了同一个字段";
  if (code === "FINAL_DIRECTORY_TRIGGER_CONFLICT") return "不能与已启用阶段的触发选项相同";
  if (code.endsWith("_REQUIRED")) return selects === "option" ? "未选择选项" : "未选择";
  if (code.endsWith("_NOT_FOUND")) return "在当前表格里找不到，请刷新字段后重新选择";
  if (code.endsWith("_TYPE_INVALID") || code === "COURSE_NAMING_FIELD_INVALID") {
    if (selects === "field" && code === "COURSE_NAMING_FIELD_INVALID") return "需要文本或公式字段";
    return "字段类型不符，请重新选择";
  }
  return null;
}

/** Operator-facing Chinese description of one delivery issue, or null when the path is unknown. */
export function describeDeliveryIssue(code: string, path: unknown): string | null {
  if (typeof path !== "string") return null;
  const location = issueLocation(path);
  if (!location) return null;
  const problem = issueProblem(code, location.selects);
  if (!problem) return null;
  return `「${location.tab}」${location.item}${problem}`;
}

/**
 * Run the same activation checks the server runs, so the enable button can say
 * which delivery setting is incomplete before the request is rejected.
 */
export function firstDeliveryActivationIssue(
  delivery: FeishuDeliveryConfig | null | undefined,
  {
    fields,
    stages,
    uploadEnabled,
    namingField,
  }: {
    fields: FeishuFieldMetadata[];
    stages: unknown;
    uploadEnabled: boolean;
    namingField: FeishuFieldMetadata | undefined;
  },
): string | null {
  if (!delivery) return null;
  let issues;
  try {
    issues = validateDeliveryConfig(delivery, {
      mode: "activation",
      fields,
      stages,
      uploadEnabled,
      namingField: namingField ?? null,
    }).issues;
  } catch {
    // Structural problems are reported by the draft save itself.
    return null;
  }
  for (const issue of issues) {
    const described = describeDeliveryIssue(issue.code, issue.path);
    if (described) return described;
  }
  return issues.length > 0 ? `交付配置未完成（${issues[0].code}）` : null;
}
