import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  EMPTY_PACKAGE_OPTIONS,
  FeishuPackageOptionsEditor,
  nextSourceRootId,
  packageOptionsForSave,
  packageOptionsSaveError,
} from "./FeishuPackageOptionsEditor";
import type { FeishuFieldMetadata, FeishuPackageOptions } from "../types";

afterEach(cleanup);

const FIELDS: FeishuFieldMetadata[] = [
  { fieldId: "fld_folder", fieldName: "素材文件夹", type: 1, uiType: "Text", options: [] },
  { fieldId: "fld_name", fieldName: "课程名", type: 1, uiType: "Text", options: [] },
];

function Harness({ initial = EMPTY_PACKAGE_OPTIONS, fields = FIELDS }: {
  initial?: FeishuPackageOptions;
  fields?: FeishuFieldMetadata[];
}) {
  const [value, setValue] = useState<FeishuPackageOptions>(initial);
  return <FeishuPackageOptionsEditor value={value} disabled={false} fields={fields} onChange={setValue} />;
}

describe("素材文件夹字段", () => {
  it("记录字段被选中时连同名称一起保存，清空后回到按素材文档取", () => {
    render(<Harness />);
    const select = screen.getByLabelText("素材文件夹字段") as HTMLSelectElement;
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "fld_folder" } });
    expect((screen.getByLabelText("素材文件夹字段") as HTMLSelectElement).value).toBe("fld_folder");
    fireEvent.change(select, { target: { value: "" } });
    expect((screen.getByLabelText("素材文件夹字段") as HTMLSelectElement).value).toBe("");
  });

  it("已配置但当前表里找不到的字段仍显示为已有配置", () => {
    render(<Harness initial={{ ...EMPTY_PACKAGE_OPTIONS, sourceFolderField: { fieldId: "gone", fieldName: "旧字段" } }} />);
    const option = screen.getByRole("option", { name: "旧字段（已有配置）" });
    expect((option as HTMLOptionElement).selected).toBe(true);
  });
});

describe("素材根目录", () => {
  it("添加、填写和删除根目录", () => {
    render(<Harness />);
    fireEvent.click(screen.getByLabelText("添加素材根目录"));
    const input = screen.getByLabelText("素材根目录 1") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Z:\\学科实录素材的传输" } });
    expect((screen.getByLabelText("素材根目录 1") as HTMLInputElement).value).toBe("Z:\\学科实录素材的传输");
    fireEvent.click(screen.getByLabelText("删除素材根目录 1"));
    expect(screen.queryByLabelText("素材根目录 1")).toBeNull();
  });

  it("新 id 避开已经用过的", () => {
    expect(nextSourceRootId([])).toBe("nas-1");
    expect(nextSourceRootId([{ id: "nas-1" }, { id: "nas-3" }])).toBe("nas-2");
    expect(nextSourceRootId([{ id: "nas-1" }, { id: "nas-2" }])).toBe("nas-3");
  });
});

describe("保存前的整理与检查", () => {
  it("空行和空值不上送", () => {
    const saved = packageOptionsForSave({
      ...EMPTY_PACKAGE_OPTIONS,
      sourceFolderField: null,
      sourceRoots: [{ id: "nas-1", path: "  Z:\\a  " }, { id: "nas-2", path: "   " }],
    });
    expect(saved.sourceRoots).toEqual([{ id: "nas-1", path: "Z:\\a" }]);
    expect(saved.sourceFolderField).toBeNull();
    expect(packageOptionsForSave({ ...EMPTY_PACKAGE_OPTIONS, sourceRoots: [{ id: "nas-1", path: "" }] }).sourceRoots)
      .toBeNull();
  });

  it("根目录要完整路径；选了字段就要有根目录", () => {
    expect(packageOptionsSaveError(null)).toBeNull();
    expect(packageOptionsSaveError({ ...EMPTY_PACKAGE_OPTIONS,
      sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" },
      sourceRoots: [{ id: "nas-1", path: "Z:\\素材" }] })).toBeNull();
    expect(packageOptionsSaveError({ ...EMPTY_PACKAGE_OPTIONS, sourceRoots: [{ id: "nas-1", path: "素材" }] }))
      .toContain("完整路径");
    expect(packageOptionsSaveError({ ...EMPTY_PACKAGE_OPTIONS,
      sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" }, sourceRoots: [] }))
      .toContain("素材根目录");
    expect(packageOptionsSaveError({ ...EMPTY_PACKAGE_OPTIONS,
      sourceFolderField: { fieldId: "fld_folder", fieldName: "素材文件夹" }, sourceRoots: [{ id: "nas-1", path: " " }] }))
      .toContain("素材根目录");
  });
});
