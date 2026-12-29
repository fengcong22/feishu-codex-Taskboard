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
{ "selfEdit": true, "defaultSfx": true, "bgm": false, "preset": "civics-medium", "strength": "中剪",
  "strengthItems": { "pauseCompress": true, "pauseHold": true, "disfluency": true, "noise": true, "safeFillers": true, "suggestions": false } }
```

素材清单 `source-manifest.json` 顶层字段 `package_options`：

```json
{ "self_edit": true, "default_sfx": true, "bgm": false, "preset": "civics-medium", "strength": "中剪",
  "strength_items": { "pauseCompress": true, "pauseHold": true, "disfluency": true, "noise": true, "safeFillers": true, "suggestions": false } }
```

| 字段 | 页面名称 | 开（`true`） | 关（`false`） |
|---|---|---|---|
| `selfEdit` / `self_edit` | 初稿自动剪辑 | 按常规剪辑规则自行处理（停顿、气口、讲错、重复、打嗝），同时处理讲师意见 | 只处理讲师意见 |
| `defaultSfx` / `default_sfx` | 音效需求 | 按规则给画面事件自动加音效 | 不自动加；讲师意见附了音效文件就照放，没附就写进反馈表 |
| `bgm` | BGM | 需要加 BGM（目前在反馈表提示人工添加，并留一条空 BGM 轨） | 不加 |

`preset`（剪辑预设）只能是 `politics-fine`（政治精剪）、`civics-medium`（道法中剪）、`english-dub`（英语配音）、
`general-medium`（通用）之一。**该字段已停用**：剪辑包按通用预设（`general-medium`）处理并忽略它，
界面也不再展示；保存时未设置会补 `general-medium`，旧配置保留原值，manifest 仍照常发送以便兼容。

`strength`（剪辑强度）可以留空，不设时按 `中剪`；非空时只能是 `轻剪`、`中剪`、`精剪` 之一：

| 取值 | 页面名称 | 剪什么 |
|---|---|---|
| `轻剪` | 轻剪 | 只剪停顿、口吃、重录、杂音 |
| `中剪` | 中剪（默认） | 再加上“呃/嗯”和卡顿的“这个” |
| `精剪` | 精剪 | 建议里的语气词、空话、复述也剪 |

规则：

- 只有包模板是 `document_edit_zip` 的学科配置能带 `packageOptions`。保存草稿、保存包配置、启用、
  学科共享导入和整体配置导入遇到其他模板的 `packageOptions` 一律拒绝（`PACKAGE_OPTIONS_UNSUPPORTED`）。
  旧版整体 PATCH 把学科从本模板切到其他包时，继承来的选项不跟过去。
- 草稿可以先留空（值为 `null`）；启用时四项都必须明确填写，三个开关必须是 `true` 或 `false`，
  否则报 `PACKAGE_OPTIONS_REQUIRED`，学科不变、也不会同步给 Bridge。值不合法报 `INVALID_FIELD`。
- `strength` 不属于必须填写的那四项：学科没设时素材清单写 `中剪`，而学科快照里不写这个键，
  旧配置保存后保持原样；设了就必须是三个取值之一，否则 `INVALID_FIELD`。
- `strengthItems`（剪辑强度分项，素材清单 `package_options.strength_items`，2026-12-28 起）是六个开关，
  键固定为 `pauseCompress`（压缩过长停顿）、`pauseHold`（自动补停顿）、`disfluency`（口吃与重录）、
  `noise`（杂音）、`safeFillers`（犹豫音：呃/嗯/卡顿的“这个”）、`suggestions`（语气词、空话、复述、整段多余），
  值都必须是布尔值，否则 `INVALID_FIELD`（缺键或多键同报）。三档强度就是它们的默认值：
  轻剪 = 只不直接剪 `safeFillers`、`suggestions`；中剪 = `safeFillers` 剪、`suggestions` 只建议；精剪 = 六项全剪。
  页面选一个档次会自动填好六个开关，之后可逐项改；`strength` 仍照常保存和发送，只用于展示档位和不带分项的旧配置。
  只有包在 `interface.inputs` 声明 `"edit_strength_items"` 时才会出现六个开关并写入素材清单并计入哈希；
  未声明时保存、导入、启用遇到与档位默认值不同的分项报 `STRENGTH_ITEMS_UNSUPPORTED`（仅由档位换算来的
  默认分项会被丢弃、只留 `strength`）。旧配置只存了 `strength` 的：保存/启用时（包声明支持）按上表直接换算成
  六个开关；运行时收到没有 `strength_items` 的旧快照，剪辑包按 `strength` 取同样的默认值。
- `packageOptions` 和其他配置一样：保存会产生新的包配置修订，启用会产生新的学科配置版本并冻结在该版本快照里；
  学科共享导出/导入、整体配置导出/导入都会带上它（它不是本机路径，不会被清空）。
- 运行时取任务冻结的学科版本：模板是 `document_edit_zip` 才写 `package_options`，四项不全时在准备输入阶段
  阻断为 `AUTOCUT_PACKAGE_OPTIONS_MISSING`，不建运行目录。Lite（`document_draft_zip`）的素材清单永远不带这个字段；
  素材清单校验只在本模板下接受它，其他模板遇到即 `SOURCE_MANIFEST_FIELD_UNSUPPORTED`。
- `package_options` 计入素材清单哈希（`CODEX_AUTOCUT_SOURCE_MANIFEST_SHA256`），改了选项的新运行哈希随之变化。
- 页面：所选剪辑包是 `document_edit_zip` 时，「基础与执行」里显示这三个开关和剪辑强度下拉框
  （剪辑强度默认中剪，启用学科前三个开关必须选择）；选其他包时不显示。

## 5. 多选触发字段（对所有 ZIP 模板生效）

阶段触发字段可以是单选，也可以是多选（`statusField.type: "multi_select"`）：

- 新勾上某阶段的触发选项 → 进入该阶段（登记新运行）；取消勾选 → 离开（`archive_waiting`）。
- 勾选其他非触发选项不触发；一次同时勾上两个阶段的触发选项报 `AMBIGUOUS_STATUS_EDGE`，不登记。
- 单选字段的规则不变。

## 6. 审核文档回写位置（`documentWriteback` → `document.writeback_anchor_text`）

设计见 [document-writeback-anchor-design.md](document-writeback-anchor-design.md)。

- 剪辑包在 `PACKAGE-MANIFEST.json` 的 `interface.inputs` 声明 `"document_writeback_anchor"` 才启用这套逻辑；
  Taskboard 每次需要时直接读包工作区的 manifest 判断（包卡片的 `identity.inputs` 也会列出）。
- 学科配置每个阶段可带 `documentWriteback: { "anchorText": "视频初审" }`（去首尾空格后非空、最长 512 字，是标题文字不是路径）。
  只有 `document_edit_zip` 学科能带，其他模板保存、导入、启用时报 `DOCUMENT_WRITEBACK_UNSUPPORTED`。
- 三个阶段（初稿、初审修改、终审修改）的 `reviewSource` 都由学科手动填写；Taskboard 原样保存和冻结，
  不根据 `documentWriteback` 推导或覆盖它（2026-12-21 起；此前初审修改、终审修改由 Taskboard 设为上一阶段的回写标题）。
- 启用时，包声明了支持：每个已启用阶段都要有回写标题；初审修改或终审修改启用时，上一阶段也要有（即使它没启用）；
  否则 `DOCUMENT_WRITEBACK_REQUIRED`。各阶段标题不能相同（`DOCUMENT_WRITEBACK_DUPLICATE`）。
  包没有声明支持而学科填了回写标题，启用报 `DOCUMENT_WRITEBACK_UNSUPPORTED`，因此冻结的学科版本只在包支持时才带这个字段。
- 运行时，学科版本的本阶段带了回写标题，素材清单 `document` 才多一个 `writeback_anchor_text`，计入清单哈希；
  素材清单校验只在本模板下接受它，Lite 遇到即 `SOURCE_MANIFEST_FIELD_UNSUPPORTED`。
- 剪辑包带着它时按这个标题写回（精确匹配，再去编号匹配一次）。文档里没有这个标题时**新建**：标题文字与配置完全一样，
  不自动编号，插在参照标题那一节的末尾、与参照标题同级。参照标题按顺序取：
  1. 本阶段的 `writeback_insert_after_text`（见下）；
  2. 没有时：初审修改、终审修改用上一阶段的回写标题；初稿用原片所在章节（原片来源为 `docx_section` 时）；
  3. 初稿原片不在文档里时：插在顶级标题的最后，“节点 / 上线”之前。

  仍然阻断（`blocked/…`，不写入任何块）：回写标题有多个同名（`feishu_write_anchor_ambiguous`）；参照标题找不到
  （`feishu_write_anchor_missing`）；参照标题有多个（`feishu_write_anchor_ambiguous`）。初审、终审轮从
  `sources.review.anchor_text` 读意见，节内只读最新版本组下方的内容。不带时按固定的“初审/终审/出片”章节名处理。
- 新建位置（`documentWriteback.insertAfterText` → `document.writeback_insert_after_text`）：剪辑包在 `interface.inputs`
  另声明 `"document_writeback_insert_after"` 时，每个阶段可选填 `documentWriteback: { "anchorText": "视频初审",
  "insertAfterText": "二、录屏" }`，填文档里已有的标题，主要给初稿用。保存时校验：只能与本阶段的 `anchorText` 一起出现，
  去首尾空格后非空、最长 512 字，不能与本阶段 `anchorText` 相同。包没声明而学科填了，启用报
  `DOCUMENT_WRITEBACK_INSERT_AFTER_UNSUPPORTED`。运行时本阶段填了才写入素材清单 `document.writeback_insert_after_text`
  并计入清单哈希；没填时不带这个字段，不传空字符串。剪辑包遇到它没有与 `writeback_anchor_text` 一起出现、为空或超过
  512 字时报 `source_manifest_invalid`，Taskboard 的素材清单校验同样拒绝。
- 页面：所选包是本模板时，「素材与阶段」每个阶段有“成片回写目录标题”；包支持时回写标题输入框可填，
  包不支持时置灰，提示“当前剪辑包版本按固定标题回写”。三个阶段的“剪辑意见目录标题”都由学科手动填写。
  回写标题下方是可选的“新建时插在哪个目录下方”，包没声明 `document_writeback_insert_after` 时置灰。
- 已启用的学科升级后要补填回写标题并重新启用，才会改用新行为；在途任务使用已冻结的学科版本，不受影响。

## 7. 初稿不读剪辑意见（`reviewSource: { "kind": "none" }` → `sources.review`）

有些学科的审核文档里没有剪辑意见目录，初稿只按通用粗剪自动剪辑。

- 能力声明：剪辑包 `PACKAGE-MANIFEST.json` 的 `interface.inputs` 含 `"draft_review_none"`。
- 学科配置：只有本模板的**初稿**可以把 `stages.initial.reviewSource` 设为 `{ "kind": "none" }`，不带 `anchorText`
  或其他字段（带了即 400）。初审修改、终审修改不接受 `none`（它们的剪辑意见来源与初稿一样手填文档目录）。
  Lite（`document_draft_zip`）或其他模板遇到即 `REVIEW_SOURCE_NONE_UNSUPPORTED`；本模板但包没声明
  `draft_review_none` 时，保存草稿、导入共享配置和启用都以 `REVIEW_SOURCE_NONE_UNSUPPORTED` 拒绝。Bridge 的配置校验
  同样只在 `initial` 阶段接受它。
- 运行时：素材清单写 `sources.review: { "kind": "none" }`，不带其他字段，计入清单哈希。Taskboard 的素材清单校验只在本模板、
  `binding.stage_id` 为 `initial` 时接受；其他阶段或 Lite 一律拒绝。剪辑包对初稿只做自动剪辑、不读意见（仍读“视频命名”表），
  在其他阶段收到它时报 `source_manifest_invalid`。
- 与“修改初稿”（`initial_trigger: "revise"`）可以同时使用：修改初稿读的是最新版本表格的剪辑备注栏，不读剪辑意见目录；
  “无”只影响初稿首剪和重剪（`redo`）不读意见。
- 页面：「素材与阶段」初稿的“剪辑意见来源类型”多一个“无”；包没声明 `draft_review_none` 时该选项置灰。选“无”后
  “剪辑意见目录标题”置灰、不必填写。

## 8. 初稿的重剪 / 按备注修改（`reviseTrigger` → `initial_trigger`）

- 初稿阶段的主触发选项（各学科都是“待剪辑”）是**重剪**：从原片按通用粗剪和初稿意见剪下一版，不读已回写的版本。
  可选的第二个触发选项 `stages.initial.reviseTrigger`（如“修改初稿”）是**按剪辑备注修改**最新一版初稿。
- 运行时：本模板的每个初稿 run 都在素材清单顶层写 `initial_trigger`，计入清单哈希——由 `reviseTrigger` 选项触发写
  `"revise"`，其他触发选项一律写 `"redo"`。**没有配 `reviseTrigger` 的学科也写 `"redo"`**（2026-12-08：此前不写，
  剪辑包对已有初稿的课默认按剪辑备注修改，备注栏为空就报 `no_editor_notes`）。任务没记下触发选项（更早登记的任务）时不写，
  剪辑包按原规则判断。Lite、初审/终审修改不写。
- 没配 `reviseTrigger` 的学科只能重剪，不能让系统按剪辑备注改初稿；需要时在状态字段新增一个选项，并在「素材与阶段」初稿的
  “修改初稿触发选项”里选上。
