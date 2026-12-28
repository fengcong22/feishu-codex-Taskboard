import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_PACKAGE_OPTIONS,
  FeishuPackageOptionsEditor,
  nextSourceRootId,
  packageOptionsForSave,
  packageOptionsIncompleteReason,
  packageOptionsSaveError,
  strengthItemsFor,
} from "./FeishuPackageOptionsEditor";
import type { FeishuFieldMetadata, FeishuPackageOptions } from "../types";

const checkSourceRoot = vi.fn();
vi.mock("../api", () => ({ checkSourceRoot: (path: string) => checkSourceRoot(path) }));

afterEach(() => { cleanup(); checkSourceRoot.mockReset(); });

const FIELDS: FeishuFieldMetadata[] = [
  { fieldId: "fld_folder", fieldName: "素材文件夹", type: 1, uiType: "Text", options: [] },
  { fieldId: "fld_name", fieldName: "课程名", type: 1, uiType: "Text", options: [] },
];
const COMPLETE = { selfEdit: true, defaultSfx: false, bgm: false, preset: "general-medium" } as const;
const ON: FeishuPackageOptions = { ...EMPTY_PACKAGE_OPTIONS, screenCamera: true };

function Harness({ initial = EMPTY_PACKAGE_OPTIONS, fields = FIELDS, strengthItemsSupported = false }: {
  initial?: FeishuPackageOptions;
  fields?: FeishuFieldMetadata[];
  strengthItemsSupported?: boolean;
}) {
  const [value, setValue] = useState<FeishuPackageOptions>(initial);
  return <FeishuPackageOptionsEditor value={value} disabled={false} fields={fields}
    strengthItemsSupported={strengthItemsSupported} onChange={setValue} />;
}

describe("录屏 + 实拍模式开关", () => {
  it("关着时不显示字段和素材路径，打开后才显示", () => {
    render(<Harness />);
    expect(screen.queryByLabelText("素材文件夹命名字段")).toBeNull();
    expect(screen.queryByLabelText("添加素材路径")).toBeNull();
    fireEvent.click(screen.getByLabelText("录屏 + 实拍模式：开"));
    expect(screen.getByLabelText("素材文件夹命名字段")).toBeTruthy();
    expect(screen.getByLabelText("添加素材路径")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("录屏 + 实拍模式：关"));
    expect(screen.queryByLabelText("素材文件夹命名字段")).toBeNull();
  });
});

describe("素材文件夹命名字段", () => {
  it("可以选中和清空", () => {
    render(<Harness initial={ON} />);
    const select = screen.getByLabelText("素材文件夹命名字段") as HTMLSelectElement;
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "fld_folder" } });
    expect((screen.getByLabelText("素材文件夹命名字段") as HTMLSelectElement).value).toBe("fld_folder");
    fireEvent.change(select, { target: { value: "" } });
    expect((screen.getByLabelText("素材文件夹命名字段") as HTMLSelectElement).value).toBe("");
  });

  it("已配置但当前表里找不到的字段仍显示为已有配置", () => {
    render(<Harness initial={{ ...ON, sourceFolderField: { fieldId: "gone", fieldName: "旧字段" } }} />);
    const option = screen.getByRole("option", { name: "旧字段（已有配置）" });
    expect((option as HTMLOptionElement).selected).toBe(true);
  });
});

describe("素材路径", () => {
  it("添加、填写和删除", () => {
    render(<Harness initial={ON} />);
    fireEvent.click(screen.getByLabelText("添加素材路径"));
    const input = screen.getByLabelText("素材路径 1") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Z:/学科实录素材的传输" } });
    expect((screen.getByLabelText("素材路径 1") as HTMLInputElement).value).toBe("Z:/学科实录素材的传输");
    fireEvent.click(screen.getByLabelText("删除素材路径 1"));
    expect(screen.queryByLabelText("素材路径 1")).toBeNull();
  });

  it("检测连通性显示结果，改了路径后结果清掉", async () => {
    checkSourceRoot.mockResolvedValueOnce({ ok: true, code: null, message: "可以访问", realPath: "Z:/a", folders: 4 });
    render(<Harness initial={{ ...ON, sourceRoots: [{ id: "nas-1", path: "Z:/a" }] }} />);
    fireEvent.click(screen.getByLabelText("检测素材路径 1"));
    expect(await screen.findByText("可以访问（下面有 4 个文件夹）")).toBeTruthy();
    expect(checkSourceRoot).toHaveBeenCalledWith("Z:/a");
    fireEvent.change(screen.getByLabelText("素材路径 1"), { target: { value: "Z:/b" } });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("访问不到时显示原因", async () => {
    checkSourceRoot.mockResolvedValueOnce({ ok: false, code: "source_root_missing", message: "这台电脑访问不到这个目录", realPath: null, folders: null });
    render(<Harness initial={{ ...ON, sourceRoots: [{ id: "nas-1", path: "Y:/x" }] }} />);
    fireEvent.click(screen.getByLabelText("检测素材路径 1"));
    expect(await screen.findByText("这台电脑访问不到这个目录")).toBeTruthy();
  });

  it("新 id 避开已经用过的", () => {
    expect(nextSourceRootId([])).toBe("nas-1");
    expect(nextSourceRootId([{ id: "nas-1" }, { id: "nas-3" }])).toBe("nas-2");
    expect(nextSourceRootId([{ id: "nas-1" }, { id: "nas-2" }])).toBe("nas-3");
  });
});

describe("剪辑强度", () => {
  it("默认中剪，可以选成精剪", () => {
    render(<Harness />);
    const select = screen.getByLabelText("剪辑强度") as HTMLSelectElement;
    expect(select.value).toBe("中剪");
    expect(Array.from(select.options).map((option) => option.value)).toEqual(["轻剪", "中剪", "精剪"]);
    fireEvent.change(select, { target: { value: "精剪" } });
    expect((screen.getByLabelText("剪辑强度") as HTMLSelectElement).value).toBe("精剪");
  });

  it("保存时带上强度，没有设置按中剪", () => {
    expect(packageOptionsForSave(EMPTY_PACKAGE_OPTIONS).strength).toBe("中剪");
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, strength: "精剪" }).strength).toBe("精剪");
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, strength: "轻剪" }).strength).toBe("轻剪");
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, strength: null }).strength).toBe("中剪");
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, strength: undefined }).strength).toBe("中剪");
  });
});

describe("剪辑强度分项", () => {
  it("包不支持时只显示三档，不显示分项开关", () => {
    render(<Harness />);
    expect(screen.queryByRole("group", { name: "剪辑强度分项" })).toBeNull();
  });

  it("选一个档次自动填好六个开关，之后可以逐项改", () => {
    render(<Harness initial={{ ...EMPTY_PACKAGE_OPTIONS, strength: "轻剪" }} strengthItemsSupported />);
    expect(screen.getByRole("group", { name: "剪辑强度分项" })).toBeTruthy();
    const checked = (label: RegExp) => (screen.getByLabelText(label) as HTMLInputElement).checked;
    // 轻剪: 犹豫音和建议类只建议
    expect(checked(/^犹豫音/)).toBe(false);
    expect(checked(/^语气词/)).toBe(false);
    expect(checked(/^压缩过长停顿/)).toBe(true);
    expect(checked(/^自动补停顿/)).toBe(true);
    fireEvent.change(screen.getByLabelText("剪辑强度"), { target: { value: "精剪" } });
    expect(checked(/^犹豫音/)).toBe(true);
    expect(checked(/^语气词/)).toBe(true);
    // Adjusting one switch keeps the level and flips only that switch.
    fireEvent.click(screen.getByLabelText(/^自动补停顿/));
    expect((screen.getByLabelText(/^自动补停顿/) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("剪辑强度") as HTMLSelectElement).value).toBe("精剪");
    expect(checked(/^语气词/)).toBe(true);
  });

  it("保存时带上六项，旧配置按档位换算", () => {
    const saved = packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, strength: "轻剪" });
    expect(saved.strengthItems).toEqual(strengthItemsFor("轻剪"));
    const custom = { pauseCompress: true, pauseHold: false, disfluency: true, noise: true, safeFillers: true, suggestions: true };
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, strength: "精剪", strengthItems: custom }).strengthItems).toEqual(custom);
    expect(packageOptionsIncompleteReason({ ...EMPTY_PACKAGE_OPTIONS, selfEdit: true, defaultSfx: true, bgm: true,
      strengthItems: { ...custom, noise: null } as never })).toBe("请选择完整的剪辑强度分项");
  });
});

describe("剪辑预设已停用", () => {
  it("界面不再渲染剪辑预设，只留剪辑强度", () => {
    render(<Harness />);
    expect(screen.queryByLabelText("剪辑预设")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "剪辑预设" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "剪辑强度" })).toBeTruthy();
    expect(screen.getByText(/启用学科前三项都需要选择/u)).toBeTruthy();
  });

  it("不选预设也能通过启用前检查", () => {
    expect(packageOptionsIncompleteReason({ selfEdit: true, defaultSfx: false, bgm: false, preset: null })).toBeNull();
    expect(packageOptionsIncompleteReason({ ...COMPLETE })).toBeNull();
  });

  it("保存时补通用预设，旧配置保留原值", () => {
    expect(packageOptionsForSave(EMPTY_PACKAGE_OPTIONS).preset).toBe("general-medium");
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, preset: "english-dub" }).preset).toBe("english-dub");
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, preset: "politics-fine" }).preset).toBe("politics-fine");
  });
});

describe("保存前的整理与检查", () => {
  it("空行和空值不上送，开关存成布尔值", () => {
    const saved = packageOptionsForSave({
      ...EMPTY_PACKAGE_OPTIONS,
      sourceRoots: [{ id: "nas-1", path: "  Z:/a  " }, { id: "nas-2", path: "   " }],
    });
    expect(saved.sourceRoots).toEqual([{ id: "nas-1", path: "Z:/a" }]);
    expect(saved.sourceFolderField).toBeNull();
    expect(saved.screenCamera).toBe(false);
    expect(packageOptionsForSave(ON).screenCamera).toBe(true);
  });

  it("素材路径要完整路径", () => {
    expect(packageOptionsSaveError(null)).toBeNull();
    expect(packageOptionsSaveError({ ...ON, sourceRoots: [{ id: "nas-1", path: "Z:/素材" }] })).toBeNull();
    expect(packageOptionsSaveError({ ...ON, sourceRoots: [{ id: "nas-1", path: "素材" }] })).toContain("完整路径");
  });

  it("模式打开后启用前要选字段、填路径", () => {
    expect(packageOptionsIncompleteReason({ ...COMPLETE })).toBeNull();
    expect(packageOptionsIncompleteReason({ ...COMPLETE, screenCamera: true })).toContain("命名字段");
    expect(packageOptionsIncompleteReason({ ...COMPLETE, screenCamera: true,
      sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" } })).toContain("素材路径");
    expect(packageOptionsIncompleteReason({ ...COMPLETE, screenCamera: true,
      sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" },
      sourceRoots: [{ id: "nas-1", path: "Z:/a" }] })).toBeNull();
  });
});
