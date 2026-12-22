import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";

import { FeishuStageEditor, type FeishuStageValue, type StageMetadataField } from "./FeishuStageEditor";

const metadataFields: StageMetadataField[] = [
  { fieldId: "fld_vmid", fieldName: "VMID", type: 1, uiType: "text" },
  { fieldId: "fld_file", fieldName: "附件", type: 17, uiType: "attachment" },
  { fieldId: "fld_status", fieldName: "状态", type: 3, uiType: "singleselect", options: [{ id: "opt_ready", name: "Ready" }] },
];

function stage(overrides: Partial<FeishuStageValue> = {}): FeishuStageValue {
  return {
    enabled: true,
    trigger: { fieldId: "fld_status", fieldName: "状态", optionId: "opt_ready", value: "Ready" },
    videoSource: { kind: "docx_section", anchorText: "录屏" },
    reviewSource: { kind: "docx_section", anchorText: "意见" },
    audio: { mode: "video_original" },
    artifactTargetPath: null,
    nameSuffix: "_初稿",
    ...overrides,
  };
}

function Harness({ initial }: { initial: FeishuStageValue }) {
  const [value, setValue] = useState(initial);
  return <>
    <FeishuStageEditor
      stageId="initial"
      value={value}
      metadataFields={metadataFields}
      statusOptions={[{ id: "opt_ready", name: "Ready" }]}
      disabled={false}
      audioDraft={{ docxAnchorText: "", baseAttachmentFieldId: "", durationToleranceSeconds: 3 }}
      onChange={setValue}
      onAudioChange={() => {}}
      validationErrors={[]}
    />
    <output data-testid="video-source">{JSON.stringify(value.videoSource)}</output>
  </>;
}

describe("stage video source kinds", () => {
  afterEach(cleanup);

  it("offers a VM video source and asks for its VMID field, department and reason", () => {
    render(<Harness initial={stage()} />);
    const kind = screen.getByLabelText("初稿视频来源类型") as HTMLSelectElement;
    expect([...kind.options].map((option) => option.value)).toContain("vm");
    fireEvent.change(kind, { target: { value: "vm" } });
    expect(JSON.parse(screen.getByTestId("video-source").textContent ?? "{}")).toMatchObject({
      kind: "vm", vmidFieldId: "", department: "", reason: "",
    });
    fireEvent.change(screen.getByLabelText("初稿视频VMID 字段"), { target: { value: "fld_vmid" } });
    fireEvent.change(screen.getByLabelText("初稿视频申请部门"), { target: { value: "动画组" } });
    fireEvent.change(screen.getByLabelText("初稿视频申请用途"), { target: { value: "迭代视频" } });
    expect(JSON.parse(screen.getByTestId("video-source").textContent ?? "{}")).toEqual({
      kind: "vm", vmidFieldId: "fld_vmid", department: "动画组", reason: "迭代视频",
    });
  });

  it("keeps the review source to its two kinds", () => {
    render(<Harness initial={stage()} />);
    const review = screen.getByLabelText("初稿剪辑意见来源类型") as HTMLSelectElement;
    expect([...review.options].map((option) => option.value)).toEqual(["docx_section"]);
  });

  it("lets a revision stage type its own review heading even when write-back headings are supported", () => {
    function RevisionHarness() {
      const [value, setValue] = useState(stage({ nameSuffix: "_初审修改" }));
      return <>
        <FeishuStageEditor
          stageId="first_review"
          value={value}
          metadataFields={metadataFields}
          statusOptions={[{ id: "opt_ready", name: "Ready" }]}
          disabled={false}
          audioDraft={{ docxAnchorText: "", baseAttachmentFieldId: "", durationToleranceSeconds: 3 }}
          onChange={setValue}
          onAudioChange={() => {}}
          validationErrors={[]}
          documentWriteback={{ supported: true }}
        />
        <output data-testid="review-source">{JSON.stringify(value.reviewSource)}</output>
      </>;
    }
    render(<RevisionHarness />);
    const kind = screen.getByLabelText("初审修改剪辑意见来源类型") as HTMLSelectElement;
    expect([...kind.options].map((option) => option.value)).toEqual(["docx_section"]);
    const heading = screen.getByLabelText("初审修改剪辑意见目录标题") as HTMLInputElement;
    expect(heading.readOnly).toBe(false);
    expect(heading.disabled).toBe(false);
    fireEvent.change(heading, { target: { value: "老师初审意见" } });
    expect(JSON.parse(screen.getByTestId("review-source").textContent ?? "{}")).toEqual({
      kind: "docx_section", anchorText: "老师初审意见",
    });
    expect((screen.getByLabelText("初审修改成片回写目录标题") as HTMLInputElement).disabled).toBe(false);
  });
});
