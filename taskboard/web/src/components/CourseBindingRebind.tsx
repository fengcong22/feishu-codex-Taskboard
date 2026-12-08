import { useEffect, useState } from "react";
import {
  ApiError,
  getTaskCourseBinding,
  rebindTaskCourseBinding,
  type TaskCourseBinding,
} from "../api";
import { useTaskboardI18n } from "../i18n";
import type { ArtifactUpload } from "../types";

const BLOCKER_TEXT: Record<string, [string, string]> = {
  DELIVERY_ROOT_NOT_CONFIGURED: ["学科当前没有配置课程交付总路径。", "The subject has no course delivery root configured."],
  COURSE_BINDING_ALREADY_CURRENT: ["这门课已经在使用当前的课程交付总路径。", "This course already uses the current delivery root."],
  COURSE_BINDING_HAS_DELIVERIES: ["这门课已有成功交付或回写记录，不能改绑。", "This course already has deliveries or writebacks and cannot move."],
  COURSE_BINDING_HAS_DIRECTORY_OPERATIONS: ["这门课已创建过成片目录，不能改绑。", "This course already has a final directory and cannot move."],
  COURSE_BINDING_UPLOAD_ACTIVE: ["这门课还有排队或上传中的 ZIP，等它结束后再改绑。", "This course has a queued or running upload; wait for it to finish."],
};

/**
 * Shown under a failed upload whose frozen delivery root is gone: tells the
 * operator which root the course was frozen with and lets them move it to the
 * subject's current root, which requeues the course's failed uploads there.
 */
export function CourseBindingRebind({
  taskId,
  taskVersion,
  onRebound,
}: {
  taskId: string;
  taskVersion: number;
  onRebound: (uploads: ArtifactUpload[]) => void;
}) {
  const { text } = useTaskboardI18n();
  const [binding, setBinding] = useState<TaskCourseBinding | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setBinding(null);
    setError(null);
    getTaskCourseBinding(taskId, controller.signal).then(setBinding, (reason: unknown) => {
      if (controller.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : text("读取课程绑定失败", "Could not load the course binding"));
    });
    return () => controller.abort();
  }, [taskId, text]);

  async function rebind() {
    if (!binding || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await rebindTaskCourseBinding(taskId, taskVersion, binding.actualRoot);
      setBinding(result.courseBinding);
      setConfirming(false);
      onRebound(result.uploads);
    } catch (reason) {
      setError(reason instanceof ApiError || reason instanceof Error
        ? reason.message
        : text("改绑未完成，请重试。", "The course could not be moved. Try again."));
    } finally {
      setBusy(false);
    }
  }

  if (!binding) {
    return error ? <div className="course-binding-rebind" role="alert">{error}</div> : null;
  }
  const blockerText = binding.blocker ? BLOCKER_TEXT[binding.blocker] : null;
  return (
    <div className="course-binding-rebind">
      <span>{text("这门课冻结的交付总路径：", "Frozen delivery root: ")}{binding.actualRoot}</span>
      {binding.currentRoot && (
        <span>{text("学科当前的交付总路径：", "Subject's current delivery root: ")}{binding.currentRoot}</span>
      )}
      {binding.rebindable ? (
        confirming ? (
          <span>
            {text(
              "确认把这门课改到当前总路径？这门课所有失败的上传会改到新目录并重新上传。",
              "Move this course to the current root? Its failed uploads are requeued in the new directory.",
            )}
            <button type="button" disabled={busy} onClick={() => void rebind()}>
              {busy ? text("正在改绑…", "Moving…") : text("确认改绑并重新上传", "Move and re-upload")}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirming(false)}>{text("取消", "Cancel")}</button>
          </span>
        ) : (
          <button type="button" onClick={() => setConfirming(true)}>
            {text("改绑到当前总路径并重新上传", "Move to the current root and re-upload")}
          </button>
        )
      ) : blockerText ? (
        <span>{text(blockerText[0], blockerText[1])}</span>
      ) : null}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
