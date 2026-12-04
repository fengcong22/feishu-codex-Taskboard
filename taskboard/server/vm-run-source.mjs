/**
 * A run's VM video source, resolved against the approval queue.
 *
 * A finished, verified download is reused; a download already queued or waiting is reported as
 * pending, never applied for twice; otherwise exactly one application is enqueued, bound to this
 * task and run, with the subject's department and reason and the operator's output root.
 */

const VMID = /^[a-f0-9]{24}$/u;
const ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+|\/)/u;

function fail(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function requestVmRunSource({ downloads, vmid, department, reason, taskId, runId }) {
  if (!downloads || typeof downloads.lookupVmid !== "function"
    || typeof downloads.statusForVmid !== "function" || typeof downloads.enqueueForTask !== "function"
    || typeof downloads.snapshot !== "function") {
    throw fail("VM_DOWNLOAD_UNAVAILABLE", "The VM download service is unavailable");
  }
  if (typeof vmid !== "string" || !VMID.test(vmid)) {
    throw fail("VM_DOWNLOAD_INPUT_INVALID", "The VMID is not 24 lowercase hex characters");
  }
  const ready = downloads.lookupVmid(vmid);
  if (ready) return { status: "ready", acquisition: ready };
  const existing = downloads.statusForVmid(vmid);
  if (existing) return { status: "pending", job: existing };
  const outputRoot = downloads.snapshot()?.settings?.outputRoot;
  if (typeof outputRoot !== "string" || !ABSOLUTE_PATH.test(outputRoot)) {
    throw fail("VM_DOWNLOAD_UNAVAILABLE", "No VM download output root is configured for this computer");
  }
  downloads.enqueueForTask({ vmids: [vmid], department, reason, outputRoot }, { taskId, runId });
  return { status: "requested" };
}
