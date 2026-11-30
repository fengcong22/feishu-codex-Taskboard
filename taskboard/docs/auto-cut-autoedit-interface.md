# auto-cut-autoedit 接入（`document_edit_zip` 模板）

auto-cut-autoedit 按剪辑清单真实剪辑课程视频（成片会变短），交付成片、PR 工程和执行反馈表。
它沿用 Lite 的“文档 → 阶段 → 精确 ZIP”整条外壳，只有下面几处按模板分开。
Lite 的完整协议见 [auto-cut-lite-interface-requirements.md](auto-cut-lite-interface-requirements.md)，
本文只写不同的地方；没有写到的（素材清单除第 4 节的 `package_options` 外、execution_input、环境变量、结果文件、
上报、NAS 上传、状态回写、重试）与 Lite 完全相同。

## 1. 包声明

`PACKAGE-MANIFEST.json`：

```json
{
  "interface": {
    "workflowTemplate": { "id": "document_edit_zip", "version": 1 },
    "artifactKind": "edit_zip",
    "zipOutput": { "relativeDirectory": "output" }
  }
}
```

- 不带 `contract`、`driverId`；`artifactKind` 可省略，写了就必须是 `edit_zip`。
- 已保存为 Lite 模板的包不能变成本模板（`PACKAGE_WORKFLOW_MISMATCH`），反之亦然。
- 学科配置（阶段、触发、来源、交付）与 Lite 共用同一份草稿结构。

## 2. 运行

只走本机 runtime 路径（自动触发或带授权的重试）。不开放 Codex 路径：手动“开始 AI”返回
`PACKAGE_LOCAL_RUN_REQUIRED`，任务保持原状态。

| | Lite（`document_draft_zip`） | autoedit（`document_edit_zip`） |
|---|---|---|
| 部署报告 | `%LOCALAPPDATA%\Auto-Cut\auto-cut-lite\deployment-report.json` | `%LOCALAPPDATA%\Auto-Cut\auto-cut-autoedit\deployment-report.json` |
| 命令 | `<python> <runtime>\scripts\jy_wrapper.py review-document-run …` | `<python> -m auto_cut_autoedit taskboard-run …`（工作目录为 runtime 根目录，需有 `auto_cut_autoedit\__main__.py`） |
| readiness 变量 | `AUTOCUT_LITE_READINESS_PATH` | `AUTOEDIT_READINESS_PATH` |

`…` 部分参数完全相同：`--source-manifest --execution-input --job-root --drafts-root --package-zip --result-path --json`。

autoedit 另外收到包卡片上的模型和推理强度：`CODEX_AUTOCUT_MODEL`、`CODEX_AUTOCUT_REASONING_EFFORT`（卡片上没填就不传）。
剪辑包的所有 AI 调用（初稿判断、意见定位、成片复核等）都用这个模型，中转站和 key 用“本机设置 → AI 接口”。
取的是当前卡片上的值而不是任务快照里的，改了卡片，下一次运行就生效。Lite 的运行环境不变。

autoedit 卡片的“模型”是输入框：“获取中转站模型”列出当前中转站（本机设置 → AI 接口）的模型（`GET /api/local/settings/ai-providers/active-models`，
不返回 key），也可以手动输入，不限于 Codex 模型目录；推理强度可选 low、medium、high、xhigh、max、ultra。启用时按当前中转站的模型列表核对
（中转站不提供列表时不拦），剪辑包每次运行前再核对一次。Lite 和切片包的卡片和启用校验不变。

autoedit 卡片还有“中转站”：从“本机设置 → AI 接口”已保存的接口里选（包记录 `aiProviderId`），默认“跟随本机设置”。
选了的话，运行时把这套接口的地址、接口类型和 key 作为 `CODEX_AUTOCUT_RELAY_NAME`、`CODEX_AUTOCUT_RELAY_BASE_URL`、
`CODEX_AUTOCUT_RELAY_WIRE_API`、`CODEX_AUTOCUT_RELAY_API_KEY` 只传给这次运行，不改 Codex 的全局配置；接口已删除或没有 key
时报 `AUTOCUT_AI_PROVIDER_UNAVAILABLE`。模型列表（`GET …/ai-providers/active-models/<id>`）和启用核对都按所选接口。
找不到自己的部署报告时报 `AUTOCUT_RUNTIME_UNAVAILABLE`，不会退回去运行 Lite。

进度阶段在 Lite 的基础上多认两个：`edit`（剪辑并出片）、`feishu_write`（写入审核文档）。

## 3. 回执和 ZIP

- 相邻回执 `<ZIP>.receipt.json` schema v2，`workflow_mode: "autoedit"`，`delivery_mode: "edit_zip"`；
  其余绑定和校验字段与 Lite 相同。按任务冻结的包快照判断模板，Lite 回执不能通过本模板，反之亦然。
- ZIP 内容（`INVALID_EDIT_ZIP`）：只有一个根目录，名称等于 `artifact_name`，其中必须有
  `<根目录>/<根目录>.mp4`、`<根目录>/工程/*.xml`、`<根目录>/执行反馈表.csv`、`<根目录>/剪辑清单.json`；
  ZIP 根目录下不能有散落的文件。其余 ZIP 结构检查（无 ZIP64、路径安全、CRC、大小上限）与 Lite 相同。

## 4. 剪辑包选项（`packageOptions` → `package_options`）

本模板的学科配置多一组剪辑包选项，每次运行原样写进素材清单交给剪辑包。剪辑包从素材清单读取这些开关，
不再用本机的 `autoedit.subjects.json`。

学科配置字段 `packageOptions`：

```json
{ "selfEdit": true, "defaultSfx": true, "bgm": false, "preset": "civics-medium" }
```

素材清单 `source-manifest.json` 顶层字段 `package_options`：

```json
{ "self_edit": true, "default_sfx": true, "bgm": false, "preset": "civics-medium" }
```

| 字段 | 页面名称 | 开（`true`） | 关（`false`） |
|---|---|---|---|
| `selfEdit` / `self_edit` | 初稿自动剪辑 | 按常规剪辑规则自行处理（停顿、气口、讲错、重复、打嗝），同时处理讲师意见 | 只处理讲师意见 |
| `defaultSfx` / `default_sfx` | 音效需求 | 按规则给画面事件自动加音效 | 不自动加；讲师意见附了音效文件就照放，没附就写进反馈表 |
| `bgm` | BGM | 需要加 BGM（目前在反馈表提示人工添加，并留一条空 BGM 轨） | 不加 |

`preset`（剪辑预设）只能是 `politics-fine`（政治精剪）、`civics-medium`（道法中剪）、`english-dub`（英语配音）、
`general-medium`（通用）之一。

规则：

- 只有包模板是 `document_edit_zip` 的学科配置能带 `packageOptions`。保存草稿、保存包配置、启用、
  学科共享导入和整体配置导入遇到其他模板的 `packageOptions` 一律拒绝（`PACKAGE_OPTIONS_UNSUPPORTED`）。
  旧版整体 PATCH 把学科从本模板切到其他包时，继承来的选项不跟过去。
- 草稿可以先留空（值为 `null`）；启用时四项都必须明确填写，三个开关必须是 `true` 或 `false`，
  否则报 `PACKAGE_OPTIONS_REQUIRED`，学科不变、也不会同步给 Bridge。值不合法报 `INVALID_FIELD`。
- `packageOptions` 和其他配置一样：保存会产生新的包配置修订，启用会产生新的学科配置版本并冻结在该版本快照里；
  学科共享导出/导入、整体配置导出/导入都会带上它（它不是本机路径，不会被清空）。
- 运行时取任务冻结的学科版本：模板是 `document_edit_zip` 才写 `package_options`，四项不全时在准备输入阶段
  阻断为 `AUTOCUT_PACKAGE_OPTIONS_MISSING`，不建运行目录。Lite（`document_draft_zip`）的素材清单永远不带这个字段；
  素材清单校验只在本模板下接受它，其他模板遇到即 `SOURCE_MANIFEST_FIELD_UNSUPPORTED`。
- `package_options` 计入素材清单哈希（`CODEX_AUTOCUT_SOURCE_MANIFEST_SHA256`），改了选项的新运行哈希随之变化。
- 页面：所选剪辑包是 `document_edit_zip` 时，「基础与执行」里显示这三个开关和剪辑预设下拉框；选其他包时不显示。

## 5. 多选触发字段（对所有 ZIP 模板生效）

阶段触发字段可以是单选，也可以是多选（`statusField.type: "multi_select"`）：

- 新勾上某阶段的触发选项 → 进入该阶段（登记新运行）；取消勾选 → 离开（`archive_waiting`）。
- 勾选其他非触发选项不触发；一次同时勾上两个阶段的触发选项报 `AMBIGUOUS_STATUS_EDGE`，不登记。
- 单选字段的规则不变。
