import { describe, expect, it } from "vitest";
import { autoCutDiagnostic } from "./autocutDiagnostics";

// 2026-12-03: the panel used to say “未记录可识别错误码” for every failure the package itself
// reported (missing record scope, voice/recording length, manifest fields), so an editor could
// only read “具体原因尚未记录”.
describe("autoCutDiagnostic for the package's own error codes", () => {
  it("passes the package's code through instead of calling it unrecognised", () => {
    for (const code of ["source_download_failed", "source_manifest_invalid", "audio_duration_mismatch",
      "package_options_missing", "course_busy", "no_editor_notes", "internal_error"]) {
      const got = autoCutDiagnostic({ errorCode: code, failedPhase: "preflight", executionKind: "local" });
      expect(got.code, code).toBe(code);
      expect(got.summary, code).not.toContain("具体原因尚未记录");
    }
  });

  it("matches codes case-insensitively but keeps the panel's own copy", () => {
    const got = autoCutDiagnostic({ errorCode: "SOURCE_DOWNLOAD_FAILED", failedPhase: "asset_download" });
    expect(got.code).toBe("SOURCE_DOWNLOAD_FAILED");
    expect(got.checks.join("")).toContain("base:record:read");
  });

  it("still says a code is unrecognised when it really is", () => {
    const got = autoCutDiagnostic({ errorCode: "some_new_code", failedPhase: "preflight" });
    expect(got.code).toBe("未记录可识别错误码");
    expect(got.summary).toContain("具体原因尚未记录");
  });

  it("offers the manifest checks for a manifest failure", () => {
    const got = autoCutDiagnostic({ errorCode: "source_manifest_invalid", failedPhase: "preflight" });
    expect(got.checks.join("")).toMatch(/录屏来源|文档字段/);
  });
});
