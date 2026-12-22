# 审核文档回写位置（设计草案）

状态：已实现（2026-12-03）：剪辑包 fengcong22/auto-cut-autoedit#27，Taskboard 见对应 PR。
2026-12-08 修订：找不到回写标题时改为新建，并可配置新建位置（剪辑包 fengcong22/auto-cut-autoedit#66），见第 8 节；下文第 2、4、6、7 节中原先“找不到就阻断”的描述以第 8 节为准。
2026-12-21 修订：初审修改、终审修改的剪辑意见来源恢复为与初稿一样手动填写（`reviewSource` 的目录标题），不再由上一阶段的回写标题推导；下文第 2、3、5、6、7 节中“由 Taskboard 推导”“只读显示上一阶段回写标题”的描述以本修订为准。

涉及 Taskboard 与 auto-cut-autoedit（`document_edit_zip`）两个仓库。Lite（`document_draft_zip`）不写审核文档，不受影响。

## 1. 现状与问题

autoedit 每轮剪完后，会在课程的飞书审核文档里插入一个“版本组”（版本标题 + 成片 + 讲师意见表 + 自动识别表）。老师在成片下方写意见，下一轮从那里读取。

| 动作 | 位置由谁决定 | 实现 |
|---|---|---|
| 初稿读取讲师意见、下载录屏 | **Taskboard 配置**（各阶段 `reviewSource` / `videoSource` 的 `anchorText`） | 素材清单 `sources.*.anchor_text` → `feishu.anchor_section`，精确匹配，失败时去掉编号后再匹配一次，没有或不唯一就阻断 |
| 写回版本组 | **剪辑包写死** | `feishu.SECTION_FOR`：初稿 → “初审/视频初审”，初审修改稿 → “终审/视频终审”，终审修改稿 → “出片/终版视频”；用 `find_section` 前缀匹配，例如“视频初审（…）”也算 |
| 文档里没有阶段标题时 | **剪辑包猜位置** | `ensure_sections`：按“录屏”标题或“一、二、”编号模板，自动新建“视频初审/视频终审/终版视频” |
| 初审、终审轮读取讲师意见 | **剪辑包写死** | `feishu.read_comments` 用 `COMMENTS_FOR`，即上一轮写回的那个标题，再按 `feishu-blocks.json` 记录的块 ID 只读最新版本组下方的意见 |

风险：

1. 学科文档的标题叫法与剪辑包写死的名称不一致时，要么阻断，要么命中名字相近的标题，前缀匹配也可能命中别的章节，导致写错地方。
2. 文档没有阶段标题时，剪辑包按模板猜测插入位置，遇到没见过的文档结构就可能插错。
3. Taskboard 页面上能配置“从哪读”，却不能配置“写到哪”。初审、终审阶段页面上的“审核意见目录标题”实际不起作用，剪辑包固定从上一轮写回的位置读意见，配置和实际行为不一致。

## 2. 设计原则

- **每个阶段配置一个“成片回写目录标题”，也各自填写“剪辑意见目录标题”。** 回写标题决定本阶段写到哪里；读意见的位置由每个阶段自己的 `reviewSource` 手动指定，三个阶段的规则一致，不再从上一阶段的回写标题推导（2026-12-21 修订；此前曾由 Taskboard 推导，2026-12-03 起）。
  - 理由：剪辑包靠自己写入的版本组区分轮次，只读最新版本组下方的意见；只要学科把意见目录标题指向本阶段的版本组章节，读写在同一章节，不会把往轮意见重复读入，也不需要老师另起小标题。
- 写回位置冻结进学科版本、写进素材清单、计入清单哈希。
- 剪辑包只按配置的标题精确定位，不做前缀匹配；不唯一就阻断。找不到时按第 8 节的规则新建（2026-12-08 起；原为阻断）。
- 旧剪辑包、旧学科版本、在途任务的行为完全不变。

## 3. Taskboard 侧

### 3.1 学科配置

每个阶段新增字段 `documentWriteback`：

```json
"stages": {
  "initial":      { "documentWriteback": { "anchorText": "视频初审" } },
  "first_review": { "documentWriteback": { "anchorText": "视频终审" } },
  "final_review": { "documentWriteback": { "anchorText": "终版视频" } }
}
```

- 只有 `document_edit_zip` 学科可以带这个字段；其他模板保存、导入、启用时一律拒绝（`DOCUMENT_WRITEBACK_UNSUPPORTED`），与 `packageOptions` 的规则相同。
- `anchorText` 去掉首尾空格后非空、最长 512 字符，与 `docx_section.anchor_text` 一致。它是标题文字，不是路径；共享导出、导入时原样带上。
- 各阶段的意见来源：
  - **初稿、初审修改、终审修改**：“审核意见目录标题”（`reviewSource`）都由人手动填写。初稿指老师随录屏写的原始意见；初审修改、终审修改由学科自行指定从哪个目录读意见（通常是上一阶段写回的那个标题，但不会自动带入）。
  - 保存和启用时原样保留手填的 `reviewSource`，回写标题不参与推导（2026-12-21 修订）。
- 启用时的校验（所选包声明了支持，见 3.3）：
  - 每个已启用阶段都必须填写回写标题，否则报 `DOCUMENT_WRITEBACK_REQUIRED`，不允许退回猜位置。
  - 初审修改或终审修改已启用时，它的上一阶段也必须填写回写标题，即使上一阶段在本机没有启用（往轮可能是人工处理的），否则同样报 `DOCUMENT_WRITEBACK_REQUIRED`。
  - 各阶段的回写标题两两不同（`DOCUMENT_WRITEBACK_DUPLICATE`），避免不同阶段的版本组混在同一章节。
- 草稿可以先留空。
- Bridge 的 `src/workflow-config.mjs` 要允许并校验 `documentWriteback`，否则同步学科快照时会被拒绝。

### 3.2 页面

“素材与阶段”里：

- 每个阶段增加“成片回写目录标题”输入框，占位提示剪辑包原来的默认名称（视频初审、视频终审、终版视频），方便沿用。
- 初稿阶段的“审核意见目录标题”保持可编辑。
- 初审修改、终审修改阶段的“审核意见目录标题”与初稿一样可编辑，由学科手动填写；不随上一阶段的回写标题变化（2026-12-21 修订）。
- 所选包不支持时，回写标题输入框禁用，提示“当前剪辑包版本按固定标题回写”；审核意见标题保持现有的可编辑行为。
- 未填或重复时，启用按钮的提示与校验错误码对应。

### 3.3 能力声明与素材清单

- 剪辑包在 `PACKAGE-MANIFEST.json` 的 `interface.inputs` 中声明 `"document_writeback_anchor"`，写法与 VM 包的 `interface.inputs` 相同。
- 包识别（`feishu-package-identity.mjs`）读出这个声明：包卡片的 `identity.inputs` 列出它供页面判断，启用学科时再从包工作区的 manifest 读一次。
- 支持与否在启用时决定：包没有声明而学科填了回写标题，启用报 `DOCUMENT_WRITEBACK_UNSUPPORTED`。因此冻结的学科版本只在包支持时才带回写标题，不另外冻结进包快照（实现时简化，2026-12-03）。
- 学科版本填写了本阶段的回写标题时，素材清单的 `document` 才多一个字段：

```json
"document": {
  "field_id": "fld_doc",
  "url": "https://example.feishu.cn/docx/...",
  "writeback_anchor_text": "视频初审"
}
```

- `writeback_anchor_text` 是本轮阶段的回写标题；`sources.review.anchor_text` 是各阶段自己手填的意见目录标题（不再由上一阶段的回写标题推导）。两者都计入 `CODEX_AUTOCUT_SOURCE_MANIFEST_SHA256`。
- `feishu-source-manifest.mjs` 只在 `document_edit_zip` 下接受 `writeback_anchor_text`，其他模板报 `SOURCE_MANIFEST_FIELD_UNSUPPORTED`。
- 没有声明支持的包，素材清单与现在完全相同。

## 4. 剪辑包侧（auto-cut-autoedit）

1. `PACKAGE-MANIFEST.json` 的 `interface` 增加 `"inputs": ["document_writeback_anchor"]`。
2. `taskboard.load_manifest`：`document` 改为 `_exact(..., {"field_id", "url"}, optional={"writeback_anchor_text"})`，并校验为非空、不超过 512 字符的字符串。
3. 素材清单带了 `writeback_anchor_text` 时：
   - **写回**：`write_group`、`_locate_group`（中断后接续写入）都按 `anchor_section` 的规则定位这个标题：精确匹配，失败时去掉编号再匹配一次；不唯一就报 `feishu_write_anchor_ambiguous`，不写入任何块；没有时按第 8 节新建（参照标题缺失时报 `feishu_write_anchor_missing`）。报错信息写明是哪个标题。
   - **不走 `ensure_sections` 猜位置**：找不到标题时按第 8 节的参照标题规则新建（2026-12-08 起；原为不新建）。
   - **初审、终审轮读意见**：用 `sources.review.anchor_text` 定位章节，代替 `COMMENTS_FOR`。章节内的取法沿用现有逻辑：有本课程已写入的版本组时，只读最新版本组下方、到下一个更旧版本组或章节结尾之间的内容；还没有版本组时（例如上一轮是人工处理的），读整个章节。
   - **接续写入的保护**：`feishu-blocks.json` 中每个版本组额外记录写入时的 `anchor_text`。接续写入时如果锚点和记录的不一致，就阻断，不在新位置重复写。
4. 素材清单没带这个字段时，保持现有的 `SECTION_FOR` / `COMMENTS_FOR` / `ensure_sections` 行为不变。
5. 更新 `docs/requirements.md` 的“飞书文档回写”，以及 `docs/taskboard-integration.md`。

## 5. 上线顺序与兼容

| 剪辑包 | Taskboard | 结果 |
|---|---|---|
| 旧 | 旧 / 新 | 不声明能力，Taskboard 不发字段，审核意见标题照旧可编辑，行为同现在 |
| 新 | 旧 | 不发字段，剪辑包走默认逻辑 |
| 新 | 新，学科未填写 | 草稿可保存，启用时要求填写 |
| 新 | 新，已启用 | 按配置的标题写回，下一轮按自己配置的意见目录标题读意见 |

建议先发布剪辑包，再发布 Taskboard。在途任务用的是已冻结的学科版本和包快照，不会因为升级而改变写回位置。已启用的学科升级后需要补填回写标题并重新启用，才会切到新行为。

## 6. 测试

**Taskboard**

- 字段校验，包括其他模板拒绝。
- 初审修改、终审修改的 `reviewSource` 保持学科手填的值，保存和启用时原样冻结，不随上一阶段回写标题变化。
- 启用时的拦截：已启用阶段未填、上一阶段未填、标题重复。
- 只对声明了能力的包快照写入 `writeback_anchor_text`，并计入哈希；不支持的包，素材清单不变，审核意见标题仍可编辑。
- Lite 素材清单遇到该字段时拒绝。
- 共享导出、导入原样保留。
- Bridge 同步时接受该字段。
- 页面：回写标题输入、三个阶段都能编辑各自的审核意见标题、包不支持时禁用、错误提示。

**剪辑包**

- 锚点命中时写入正确章节。
- 锚点歧义、参照标题缺失或歧义时阻断，且文档不变。
- 带锚点且找不到时按第 8 节新建；参照标题缺失或不唯一时阻断。
- 初审轮按 `sources.review.anchor_text` 读意见：有版本组时只读最新版本组下方，没有时读整个章节。
- 接续写入时锚点变化会阻断。
- 不带字段时回归到现有行为。

## 7. 已确认（2026-12-03）

1. 每个阶段配置一个成片回写目录标题；三个阶段的意见目录标题都由学科手动填写（2026-12-21 修订，此前初审修改、终审修改的意见由上一阶段回写标题推导）。
2. 剪辑包支持时强制填写回写标题。
3. ~~文档里找不到目标标题时直接阻断，不自动新建。~~ 2026-12-08 改为新建，见第 8 节。

## 8. 找不到回写标题时新建（2026-12-08）

剪辑包 fengcong22/auto-cut-autoedit#66。

- 文档里没有本阶段的回写标题时，剪辑包新建这个标题：文字与配置完全一样，不自动编号；插在参照标题那一节的末尾，与参照标题同级。
- 参照标题按顺序取：
  1. 本阶段配置的“新建时插在哪个目录下方”（`documentWriteback.insertAfterText` → 素材清单 `document.writeback_insert_after_text`）；
  2. 没配置时：初审修改、终审修改用上一阶段的回写标题；初稿用原片所在章节（原片来源为 `docx_section` 时）；
  3. 初稿原片不在文档里时：插在顶级标题的最后，“节点 / 上线”之前。
- 仍然阻断：回写标题有多个同名（`feishu_write_anchor_ambiguous`）；参照标题找不到（`feishu_write_anchor_missing`）；参照标题有多个（`feishu_write_anchor_ambiguous`）。
- 能力声明：剪辑包 `interface.inputs` 为 `["document_writeback_anchor", "document_writeback_insert_after"]`。只声明前者的包仍可新建标题（按第 2、3 条取参照标题），但学科不能填写新建位置：页面置灰，启用报 `DOCUMENT_WRITEBACK_INSERT_AFTER_UNSUPPORTED`。
- 学科配置：`documentWriteback: { "anchorText": "视频初审", "insertAfterText": "二、录屏" }`。`insertAfterText` 可选，只能与 `anchorText` 一起出现；去首尾空格后非空、最长 512 字；不能与本阶段的 `anchorText` 相同。Taskboard 与 Bridge 的 `src/workflow-config.mjs` 都校验。
- 素材清单：本阶段填了才写入 `document.writeback_insert_after_text` 并计入清单哈希；没填时不带该字段，不传空字符串。剪辑包遇到该字段没有与 `writeback_anchor_text` 一起出现、为空或超过 512 字时报 `source_manifest_invalid`。
- `writeback_anchor_text` 与 `sources.review.anchor_text` 的语义和校验不变；包没声明 `document_writeback_anchor` 时行为不变。
