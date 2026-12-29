[English](README.md) | [简体中文](README.zh-CN.md)

# Codex Taskboard

一个本地优先的议题面板，可在浏览器中运行，也可通过独立 CDP 启动器或其注入脚本嵌入 Codex。同一套 HTTP API 为 React UI 和随附 Codex Skill 使用的 `taskctl` CLI 提供支持。

![Codex Taskboard 产品截图](docs/assets/codex-taskboard.png)

## 系统要求

- Node.js 22.13 或更高版本
- 构建 macOS App 和 DMG：Xcode Command Line Tools、Rust 1.88 或更高版本，以及 `aarch64-apple-darwin` 和 `x86_64-apple-darwin` target。`npm install` 会安装本项目使用的 Tauri CLI。
- 构建 Windows NSIS：Microsoft Store 版 Codex App、Rust 1.88 或更高版本，以及带 C++ 工作负载和 Windows SDK 的 Visual Studio Build Tools。

## 本地运行

```bash
npm install
npm run build
npm start
```

打开 <http://127.0.0.1:47823>。SQLite 数据库存储在 `.data/taskboard.sqlite`。

“本机设置 → 账号接入”把换电脑时要手工填的账号搬到界面里，部署到新电脑后逐项绑定即可。飞书应用（Bridge）填 App ID 和 App Secret，“验证并保存”会先向飞书换一次 tenant token，通过后只用 Windows DPAPI 加密保存在本机数据目录，Bridge 启动时优先使用它，`.env.local` 只作兜底；“移除”让 Bridge 改回读 `.env.local`。lark-cli 一栏可切换本机已有的配置、新建飞书应用或扫码登录，界面显示当前登录的应用和用户；飞书应用与 lark-cli 用不同应用时会提示。豆包语音（火山引擎 ASR）填 App ID + Access Token 或新版控制台的 API Key，可先测试；通过后写入剪辑包读取的 `LOCALAPPDATA\Auto-Cut\auto-cut-lite\config\.env`，保存前备份，只改 `VOLC_ASR_*` 四个键，其余行原样保留；该文件是剪辑包的配置格式，只能明文。三项都只接受本机请求，接口不返回任何 Secret，只回是否已绑定和末 4 位。

左侧栏标题旁显示当前运行的 Taskboard 版本号（来自 `taskboard/package.json` 的 `version`，由 `GET /api/meta` 的 `version` 返回；`CODEX_TASKBOARD_VERSION` 仅作启动器覆写），“本机设置”对话框顶部也会显示同一版本，便于确认重启后是否已加载新版本。

“本机设置 → AI 接口”可保存多套 Codex 使用的模型服务商，填写地址、API key、日常模型和 AI 剪辑模型，点“测试连接并获取模型”检查 key 和余额并列出模型，点“设为当前”写入 Codex 配置（写前自动备份）。key 加密保存在本机，只显示末 4 位。

本机模式下，顶部栏“本机设置”旁有 VM 状态菜单，可查看 Shadow 登录状态和队列数量、手动刷新、连接/重连账号，并直接打开完整 VM 队列。队列状态默认每 30 秒刷新，也可设为关闭、15 秒、1 分钟或 5 分钟；设置保存在当前浏览器。Shadow 登录首次需本人完成授权；之后在 Windows 上加密保存在本机，重启自动恢复，失效时自动打开登录页面。菜单首屏只显示状态、剩余时间和两个按钮，其余信息收在“详细信息”中。已下载的任务可点“打开所在文件夹”，在运行 Taskboard 的电脑上用资源管理器选中该视频；本机服务只使用队列里记录并校验过的路径，网页不传路径。已结束记录和 `needs_attention` 项都可单条或批量直接删除；等待中或正在处理的任务不能删除。删除仅将记录移出队列，后台仍保留审批、任务绑定和素材占用证据，不会释放素材占用。

取消尚未提交的误建审批可在本机调用 `POST /api/local/vm-downloads/jobs/:id/cancel-unsubmitted`，请求体为 `{}`，并带 `x-taskboard-client: web`。仅 `queued`、提交次数为零、没有申请号或采集证据且无有效租约的项目可取消；状态和取消原因保留在队列中，不会请求 VM，也不能取消已提交的审批。

飞书 Bridge 接入的 `vm_pmo_review_video` 包包含独立的初稿与审核修改流程：初稿通过正常 VM 审批队列获取源视频，审核修改复用 Taskboard 已确认交付的上一轮 MP4。每轮通过 `plan/render` 生成唯一 MP4，上传并读回 PMO 附件后完成阶段。可选的最终归档 worker 会校验 SHA 并以无覆盖方式发布成片。启用要求本机 Python、包白名单、自动剪辑开关及完整学科配置；保存或启用不补跑历史记录。配置与真实测试步骤见 [VM 初稿接入说明](../docs/vm-pmo-offline-integration.md)。各失败状态能否补救、补救次数与看板上的对应按钮见 [剪辑任务出错后的补救规则](../docs/vm-recovery-rules.zh-CN.md)。

初稿可选配置“素材已就绪”和“下载失败”两个进度选项：VM 视频下载成功后回写素材已就绪并接着剪辑；下载失败时回写下载失败，并通过飞书消息和任务详情说明原因。已审批通过的任务可人工把视频命名为 `VMID.mp4` 放进 VM 下载目录下的“人工素材”文件夹，再把进度从“下载失败”改为“素材已就绪”，沿用原任务和原审批继续；未审批通过的只能改回初稿触发状态重新开始。

初稿手动返修已冻结剪辑方案且尚未开始下一次规划时，如果仅飞书保留时间文字与原任务快照不同，`vm-pmo-manual-revision` 可携带同一方案、当前任务版本及本次素材/规划授权恢复原 task/run。恢复会复核原审批与素材 SHA；VMID、标题或状态变化仍阻断，不会修改飞书保留时间文字，也不会重新申请或下载。

已保存的合法 VM 计划若被旧校验器误判为 `PLAN_INVALID`，本机 `POST /api/local/tasks/:id/vm-pmo-plan-validation-retry` 可在提供当前任务 `version` 后人工重新校验并沿原 task/run 继续。接口只接受未开始 render、无结果或 MP4 证据的 `needs_attention/PLAN_INVALID`，并复核原审批、采集回执和源 SHA；不会重做 ASR、规划、审批或下载。其他失败仍按各自规则处理。

原 render 子进程已关闭且运行停在 `needs_attention/VM_PMO_START_EVIDENCE_FAILED` 时，可在本机调用 `POST /api/local/tasks/:id/vm-pmo-render-retry` 并提交当前任务 `version` 人工恢复一次。接口要求没有结果文件、MP4 或交付证据，复核原审批、采集回执、源 SHA 和已保存规划 SHA；保留首次启动时间，沿原 task/run 继续，不重新审批或下载。待启动的恢复仍受当前本机自动剪辑开关约束。已归档的重复任务不再抢占 VM 最新轮次。

规划或渲染步骤超时（`needs_attention/VM_PMO_RUN_TIMEOUT`）、卡住的子进程已被结束且没有留下结果时，可在本机调用 `POST /api/local/tasks/:id/vm-pmo-step-timeout-retry` 并提交当前任务 `version` 重跑超时的那一步：规划超时从同一份冻结输入重新规划，渲染超时沿用已保存的规划只重跑渲染。接口要求没有结果文件、MP4 或交付证据，每个 run 只能重跑一次；已有产出时按钮不出现。该重跑同样受本机自动剪辑开关约束。

如需在前端实时重载模式下开发：

```bash
npm run dev
```

Vite UI 运行在 <http://127.0.0.1:5173>，并将 API 请求代理到本地服务。

## 使用 CLI

在项目中运行：

```bash
npm run taskctl -- project create \
  --id my-project \
  --name "My project" \
  --workspace-path /absolute/path/to/repository

npm run taskctl -- issue create \
  --project my-project \
  --title "Implement the next slice" \
  --status todo \
  --priority high \
  --labels product,mvp
```

请运行 `npm link`，以便在 shell 路径中使用 `taskctl`。设置 `CODEX_TASKBOARD_URL`，可让 CLI 指向另一个本地或局域网服务。云端部署通过**回环 companion**（本机 loopback 配套服务，不是「伴侣」）使用 `taskctl cloud login` 配置。

## 安装 Codex Skill

将 `skills/manage-taskboard` 复制或符号链接到 Codex Skill 目录，然后启动一个新的 Codex 任务：

```bash
ln -s /absolute/path/to/codex-taskboard/skills/manage-taskboard \
  ~/.agents/skills/manage-taskboard
```

桌面 App 会让该目录与内置 Skill 保持同步。该 Skill 会指导 Codex 检查议题，将其移到 `in_progress`，使用乐观版本控制，验证工作，然后将其移到 `in_review`；只有在用户明确确认接受或要求将议题标记为完成后，才会将议题移到 `done`。

## 嵌入 Codex

### 手动：使用专用 CDP 端口

让现有 Codex 窗口保持打开。在 Taskboard 仓库中，使用专用 CDP 端口启动第二个 Codex 实例：

```bash
open -n -a /Applications/ChatGPT.app --args \
  --remote-debugging-port=9231 \
  --remote-allow-origins=http://127.0.0.1:9231
```

新 Codex 窗口出现后，在另一个终端中运行注入器：

```bash
CODEX_TASKBOARD_HOST=127.0.0.1 \
npm run codex:inject -- --port 9231 --open
```

使用嵌入式面板时，让注入器终端保持运行。原 Codex 窗口不会变化，新窗口会显示 Taskboard 侧边栏入口。如果端口 `9231` 已被占用，请在两个命令中使用另一个端口。

### 推荐：用一个命令启动独立 Taskboard 窗口

让现有 Codex 窗口保持打开，然后运行：

```bash
CODEX_TASKBOARD_HOST=127.0.0.1 npm run codex
```

该命令会在需要时启动本地 Taskboard 服务。它会复用已打开且有可用 CDP 渲染器的 Codex；普通 Codex 没有 CDP 时，它会在该实例的原生浏览面板中打开 Taskboard；没有打开 Codex 时，它会使用独立配置文件和仅限回环访问的端口 `9231` 启动官方 macOS Codex App。有可用 CDP 时，它会在 Plugins 后注入一个原生外观的 Taskboard 入口，并持续监视服务和替换后的渲染器。使用嵌入式面板时，请让该命令保持运行。启动器不会修改 `ChatGPT.app` 或其 `app.asar`。

源码启动器会把带身份信息的服务地址写入 `.data/launcher-runtime.json`。通过 `npm link` 安装的 `taskctl` 默认读取此文件。因此，普通 shell 和从面板打开的 Codex 任务无需设置额外环境变量，即可使用同一个 Taskboard 服务。

### macOS App：无需终端即可打开和注入

如需进行 Tauri 开发，请运行：

```bash
npm run app:dev
```

如需构建本地 App 和 DMG，请先安装两个 Rust target，然后运行构建：

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run app:build
```

从 Finder 打开 `src-tauri/target/universal-apple-darwin/release/bundle/macos/Codex Taskboard.app`。DMG 位于 `src-tauri/target/universal-apple-darwin/release/bundle/dmg/`。如果只需安装稳定版，请从 [GitHub Releases](https://github.com/chuspeeism/dashi-taskboard/releases/latest) 下载当前 DMG。

该 App 包含自己的 Node 运行时、Taskboard 服务、构建后的 Web UI、Skill、CLI 包装器和注入脚本。它会启动服务，复用已打开且有可用 CDP 渲染器的 Codex；普通 Codex 没有 CDP 时，它会在该实例的原生浏览面板中打开 Taskboard；没有打开 Codex 时，它会启动官方 Codex App。有可用 CDP 时，它会等待渲染器并注入侧边栏入口，然后在不显示终端窗口的情况下打开面板。该 App 可以复制到本检出目录之外；目标 Mac 只需安装官方 Codex App，不需要此仓库、系统 Node 安装或单独的 Codex CLI 安装。Taskboard 数据存储在 `~/Library/Application Support/Codex Taskboard`，启动器输出写入 `~/Library/Logs/Codex Taskboard/codex-taskboard-launcher.log`。

本地构建使用 ad-hoc 代码签名进行直接验证。公开的 macOS 下载仍需要 Developer ID 签名和 Apple 公证。

### Linux App：Ubuntu 24.04 x64 软件包

Linux 桌面版第一版仅支持 Ubuntu 24.04 LTS x64。请先安装官方 ChatGPT 桌面版 `.deb`，并确认运行 `chatgpt` 可以打开它。然后从 [GitHub Releases](https://github.com/chuspeeism/dashi-taskboard/releases/latest) 下载 Codex Taskboard `.deb` 或 `.AppImage`。请将以下命令中的 `<file>` 替换为下载的文件名。

安装 `.deb` 软件包：

```bash
sudo apt install ./<file>.deb
```

或者运行 AppImage：

```bash
chmod +x ./<file>.AppImage
./<file>.AppImage
```

如需在 Ubuntu 24.04 x64 上构建这两种软件包，请运行：

```bash
npm ci
npm run app:build:linux:x64
```

第一版不支持 ARM64、Fedora、RPM 软件包或其他 Linux 发行版。

### Windows App：托盘启动器与内置 Taskboard

先从 Microsoft Store 安装官方 Codex App。在 Windows x64 上运行以下命令构建当前用户级 NSIS 安装包：

```powershell
npm ci
npm run app:build:windows
```

安装包位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。它包含托盘启动器、内置 Node、本地服务、构建后的 Web UI、Skill、`taskctl.cmd` 和注入脚本。Taskboard 数据存储在 `%APPDATA%\Codex Taskboard`，日志存储在 `%LOCALAPPDATA%\Codex Taskboard\Logs`，Skill 会复制到 `%USERPROFILE%\.agents\skills\manage-taskboard`。

Windows CI 产物目前有意保持未签名，也不支持自动更新。分发前请阅读[代码签名策略](docs/code-signing-policy.md)。保留数据的行为见 [Windows 卸载说明](docs/windows-uninstall.md)。

Codex 26.715.52143 的渲染器 CSP 会阻止任意 HTTP iframe。因此，启动器会启用 CDP CSP 绕过，重新加载该渲染器一次，安装文档启动脚本，并等待 Taskboard OOPIF 实际加载。同一台机器上的其他进程访问 CDP 时不需要身份验证，因此启动器运行时只能运行受信任的本地代码。

要注入一个已经通过其他方式使用 CDP 启动的 Codex 实例，请运行：

```bash
npm run codex:inject -- --port 9229 --open
```

该命令也会保持驻留，因此服务退出后，注入的标签页可以重新启动 Taskboard。使用 `Ctrl-C` 停止该命令。

该脚本会在 Codex 侧边栏添加 Taskboard 入口，并在 Codex 的整个主工作区渲染 iframe，包括上下文标题栏区域，因此 Taskboard 自己的页眉不会留下空白条。这个完整的矩形页眉位于 Electron 可拖动层之上，并标记为 `no-drag`；由于 Taskboard 活动时会隐藏原生上下文操作，它自己的操作可以使用正常的边缘内边距，不会产生人为的右侧空隙。原生侧边栏保持挂载，此前页面的选中状态和上下文页眉会暂时隐藏；选择另一个 Codex 页面会恢复它们。

“在对话中打开”会在可用时选择对应的原生 Codex 项目，并打开一个未发送的原生 composer，其中包含 `e-taskboard` 指令和议题的真实标识符。已安装的 Skill 会根据该指令隐式选中，因此 composer 不会添加 `$manage-taskboard` 提及。只有在会话实际处理该议题后，才会记录该会话的归属关系：`taskctl` 读取 Codex 的 `CODEX_THREAD_ID`，并在议题或评论变更上记录该 ID。记录的 ID 可通过 Codex 的原生路由桥接点击。每个议题可以绑定一个 Git 分支或一个 worktree；选项从所选 Codex 项目的仓库扫描，而不是手动输入。该集成使用 Codex 现有的项目、composer 和路由标记；它不会修改 React、替换 `fetch`、加载私有 chunk 或编辑 Codex 数据文件。

卡片的“关联对话”菜单将本地 Auto-Cut 运行显示为“剪辑运行记录”，点击打开该次运行的 Taskboard 日志，并显示最新运行的已完成、已失败、已中断或正在处理状态。历史任务绑定中的 Taskboard 记录 ID 只与同一项目、同一任务的本地记录匹配，不再额外生成原生 Codex“任务对话”入口。真正的内置 AI 对话保留原标识，原生 Codex 任务和评论对话仍可正常打开。线程接口通过 `latestRun` 提供历史运行结果，`currentRun` 仍只表示正在执行的运行。

要使用不同的 UI 来源，请在用户脚本运行前设置 `window.__CODEX_TASKBOARD_URL__`。

## 飞书 Auto-Cut 集成

飞书 Bridge 与 Taskboard 的集成只在本机运行。Bridge 必须通过带有 `x-taskboard-client: feishu-bridge` 和本机共享密钥 `x-feishu-bridge-secret` 的 `POST /api/local/feishu/tasks` 创建工作流任务；启动脚本会把同一个 `CODEX_FEISHU_BRIDGE_SECRET` 注入两个服务。Taskboard 会把 Base/子表/记录的来源信息作为服务端数据单独登记。普通的 `POST /api/tasks` 即使复制了飞书描述标记或 `feishu` 标签，也不能启动 Auto-Cut、上传产物或出现在 Bridge 的待处理查询中。

可信飞书学科任务首次进入“遇到阻碍”，或 VM/PMO 运行首次进入“遇到阻碍 / 需要处理”时，Taskboard 可通过“飞书异常提醒”发送一条消息。消息发往当前已验证的 Shadow 账号企业邮箱，包含所属学科、任务及飞书记录、流程阶段、问题发生时间（中国标准时间）和安全原因说明；不显示上线时间，也不发送原始堆栈、本机路径或凭据。同一状态边沿只通知一次；发送失败会保存在通知队列中退避重试，重启后继续。需开启“飞书异常提醒”、Taskboard 服务保持运行，并配置可用的飞书应用凭据、机器人发送权限和已验证的 Shadow 账号。关闭开关或没有可用收件账号时不排队，之后开启也不会补发先前的问题通知。

边沿处理记录独立于账号持久保存，任务标题修改、账号切换及重启均不会补发旧边沿。关闭本机自动剪辑导致待执行运行进入问题状态时，也使用此通知流程，发送失败不影响取消操作。

通过本机专用接口登记的可信飞书任务，可以在未初始化 Git 的目录中运行其本机已登记 Auto-Cut 包。Taskboard 只有在服务端来源和可信包快照都匹配后，才会向 Codex 添加非 Git 工作区参数；普通任务、复制的标记、浏览器输入和飞书单元格都不能申请该权限。

飞书项目的 Codex 面板使用当前已保存学科配置的固定 `packageRoute.packageAlias` 解析本机已启用包的工作目录，不要求 `feishu-...` 项目 ID 与包的项目 ID 相同。模型列表、输入框和对话发送统一校验该绑定；包缺失、未启用或目录不存在时明确阻断，不回退到其他目录。草稿/暂停学科仍可手动使用已启用包；重新绑定目录后须新建对话。受控任务仍按其登记的包快照解析，普通任务不会继承该包目录或自动执行资格，项目级对话也不获得任务专用的非 Git 例外。

包列表的“引用”数量和删除检查共用后端规则。已归档且没有活动执行的任务不再阻止删除；未归档的未完成任务、待执行或执行中的预约、启动认领、运行中的 AI 实例，以及已启用工作流的活动配置仍会阻止删除，活动执行不会因任务归档而被忽略。编辑或刷新出新草稿时，原活动配置仍算引用；需改绑其他包并启用新配置，或显式停用该学科，才能解除配置占用。

删除包会保留历史任务、服务端来源登记、不可变配置快照及事件去重记录。恢复服务端登记的飞书任务时，原包别名必须仍存在且已启用；原包已删除、禁用或为草稿时，接口返回受控冲突并提示先配置、启用原包。恢复不会刷新历史快照或安排执行，普通任务或复制的描述标记也不会因此获得执行权限。不要通过清空历史任务、数据库或 Bridge 状态来解除包占用。

如果 Codex 在返回原生任务 ID 前就退出，把可信任务移回“待处理”并再次启动时，Taskboard 会解除失败本地会话与卡片的绑定，同时保留该会话历史，并为重试创建新会话。已经真正创建过原生 Codex 任务的会话绝不会自动解绑，避免重复执行 Auto-Cut。

Bridge 用下面的回环接口做生命周期同步：

- `GET /api/local/feishu/tasks`：按事件，或按 Base/子表/记录/触发字段范围查询可信任务；
- `POST /api/local/feishu/tasks/:id/archive`：经过乐观版本校验后，只归档可信任务；
- `POST /api/local/tasks/:id/execute`：手动点击和拖拽到“处理中”共用的唯一执行认领入口。同一任务、同一触发类型的重复请求会复用已有预约；不同触发类型仍保留“执行已在进行中”的并发保护。

每个 Base/子表会固定对应一个隔离项目，项目 ID 是 `feishu-` 加上 `sha256(baseToken:tableId)` 的前 16 个十六进制字符；Bridge 和 Taskboard 必须使用同一规则。旧项目 ID 不会自动改写，新的任务统一使用该 16 位规则。

在工作流面板可以粘贴飞书直接 `/base/{base_token}` 链接，也可以粘贴知识库中的 `/wiki/{wiki_token}` 链接，链接需来自标准 `https://*.feishu.cn` 域名。Taskboard 会把完整链接交给本机 Bridge 只读获取元数据；Wiki 链接会先确认节点确实是多维表格，再解析出真实 Base token，并保留链接中的 `table` 子表选择，绝不会把 Wiki token 直接当作 Base 身份。发现的子表都先保持草稿，只有分别选择“显示”和“启用”后才进入对应界面和 Bridge 活动白名单，“显示”与“启用”互相独立。`/base/workspace/{token}` 仍不支持；导入 Wiki 链接需要 Bridge 使用的飞书应用具有该 Wiki 节点的只读访问权限。

每个学科草稿独立保存唯一触发字段/值、手动或自动执行模式、Auto-Cut 包别名、并发限制和上传策略。点击启用前会实时校验飞书元数据和本机包配置，验证成功后才替换 Bridge 活动快照。导出的共享配置不会携带凭据、工作区路径、ZIP 获取路径、上传路径、运行状态或历史任务；导入会先合并 Bridge 实时诊断和 Taskboard 本机绑定诊断，在确认框列出实际警告/错误消息，并始终以草稿落库。导入文件携带的便携元数据和刷新时间不会成为本机已验证状态：已有学科保留 Taskboard 本机字段快照，新学科以明确的空字段快照开始；被警告的过期附件绑定在刷新元数据或修复字段前，仍会阻止保存和启用。Taskboard 请求 Bridge 检查时使用明确的 Bridge DTO，不发送 Taskboard 专用项目 ID 或缓存 metadata；三阶段实时校验还要求 Base/子表名称一致、状态字段是唯一且无歧义的单选字段、字段和选项 ID 不重复，并拒绝互相冲突的字段类型信息。

选中学科后，在三阶段配置上方的 **通用执行设置 → 剪辑模式** 切换“自动 / 手动”；初稿、初审修改、终审修改共用这一项，并发组、并发数和资源组也集中在这里。首次从 Base 元数据发现的新学科默认是自动草稿，补齐必要配置并点击“保存草稿 → 启用”后才生效。现有学科同样有开关，保留已保存的模式，刷新或移除后恢复不会改为自动；历史配置修复和共享配置缺少模式时仍回退手动。修改只影响启用后新触发的任务，保存草稿期间原活动配置继续有效；已有任务不会被改模式或自动重跑。“上传入队”继续独立设置。

通用执行设置还显示只读的本机自动执行总开关状态，来自 `GET /api/meta` 的 `capabilities.automaticExecution`。旧服务未提供该字段时显示“状态未知”。总开关关闭时，学科选自动也不会自动启动；仍需显式开启本机部署策略，并满足可信 Bridge 来源、已启用配置及本机包白名单等条件。页面不能更改本机总开关，模拟任务不能自动执行。
“音频来源”编辑器在 `initial`（初稿）、`first_review`（初审修改）和 `final_review`（终审修改）三个阶段使用相同界面，但每个阶段独立保存。下拉菜单固定提供“视频原音”“文档目录”“Base 字段附件”三个选项。下方只保留一个公用详情入口：选择视频原音时详情和时长误差输入框可见但置灰；选择文档目录时显示可手动输入的“音频目录标题”；选择 Base 字段附件时显示“音频附件字段”下拉。两种替换来源共用一个正数时长误差，默认 3 秒。附件字段下拉只显示当前学科表中类型为附件的字段；没有附件时显示置灰的“Base 字段附件（无可用字段）”。已保存字段在元数据刷新后失效或类型改变时，保存和启用都会 fail-closed，不会静默换字段。未保存编辑期间，各阶段各学科的目录标题、附件字段和共用误差值会保留，但只持久化当前选中的来源。界面三种选择在接口上仍只对应两个既有模式：`video_original`，或带 `docx_section`/`base_attachment` 的 `replace_original`，不新增第三种音频模式。下一版 Auto-Cut Lite 候选版本必须新增受控的自动编号兼容：先精确匹配文档目录，精确失败后才允许从双方开头各去掉一个受控编号再完整匹配，不允许子串或模糊匹配。

auto-cut-autoedit（`document_edit_zip`）剪辑包声明 `document_writeback_anchor` 时，「素材与阶段」每个阶段多一个“成片回写目录标题”：本阶段的成片和反馈表写在审核文档的这个标题下。三个阶段的“剪辑意见目录标题”都由学科手动填写，回写标题不会改写它。启用时已启用阶段及其上一阶段必须填写，各阶段不能相同；文档里没有该标题时，剪辑包按原文字新建（不自动编号），插在参照标题那一节的末尾、与参照标题同级。参照标题依次取：本阶段填的“新建时插在哪个目录下方”；没填时初审修改、终审修改用上一阶段的回写标题，初稿用原片所在章节（原片来源为文档目录时）；初稿原片不在文档里时插在顶级标题的最后、“节点 / 上线”之前。回写标题或参照标题有多个同名时阻断（`feishu_write_anchor_ambiguous`），参照标题找不到时阻断（`feishu_write_anchor_missing`）。剪辑包另声明 `document_writeback_insert_after` 时，每个阶段多一个可选的“新建时插在哪个目录下方”，填文档里已有的标题，只能和本阶段回写标题一起填、不能与它相同、最长 512 字；包没声明时这一栏置灰。剪辑包没有声明 `document_writeback_anchor` 时回写标题一栏置灰，仍按固定的“初审/终审/出片”标题回写。详见 `docs/auto-cut-autoedit-interface.md` 第 6 节。

剪辑包另声明 `draft_review_none` 时，初稿的“剪辑意见来源类型”可以选“无”：审核文档里没有剪辑意见目录的学科，初稿只按通用粗剪自动剪辑，素材清单写 `sources.review: {"kind":"none"}`；选“无”后剪辑意见目录标题置灰、不必填。初审修改、终审修改不能选“无”，Lite 不支持；包没声明时该选项置灰，保存、导入和启用遇到即 `REVIEW_SOURCE_NONE_UNSUPPORTED`。详见 `docs/auto-cut-autoedit-interface.md` 第 7 节。

完整的 Auto-Cut Lite 接口、交付清单和验收矩阵见[统一接口需求文档](docs/auto-cut-lite-interface-requirements.md)。

已启用子表刷新元数据后会生成新的本地草稿，保留上一次已验证的 Bridge 活动快照，直到显式重新启用该草稿。

自动执行由显式的服务策略（`allowAutomaticExecution`）控制，除非本机部署通过 `CODEX_TASKBOARD_ALLOW_AUTOMATIC_EXECUTION` 主动开启，否则默认关闭。Auto-Cut 成功后任务仍保持“处理中”，直到剪映草稿 ZIP 通过结构校验并计算 SHA-256；验证成功后，手动模式进入“待验收”，自动模式进入“已完成剪辑”。上传配置为自动时，自动任务会在 ZIP 校验后入队，手动任务会在验收进入“已完成剪辑”后入队；上传配置为手动时，则由已完成任务界面手动入队。上传任务会把已验证产物复制到配置好的本地或 UNC/NAS 路径，按学科限制上传并发，并提供手动重试和冲突保护。

三阶段工作流只在各阶段设置 **ZIP 目标目录**，自动上传启用时检查每个已启用阶段的目录，关闭阶段可以留空。“ZIP 与上传”不再显示公共上传路径和上传目标别名；保留 ZIP 获取方式、ZIP 来源根目录、上传入队和上传并发数。来源根目录决定从哪里获取生成的 ZIP，阶段目标目录决定上传到哪里。旧版工作流仍可设置公共上传路径；已有配置中的公共路径和可选别名、历史上传记录继续兼容，已有三阶段任务始终使用创建时保存的阶段目录。

工作流面板支持“手动选择”（`manual_select`）和“Auto-Cut 上报”（`driver_report`）；“监控目录”（`watch_directory`）仍为预留值并保持禁用。使用 `driver_report` 时需要绝对的 ZIP 来源根目录：所选剪辑包已声明 ZIP 输出目录（`zipSourceDirectory`）时，学科表单直接显示该目录且只读，保存与启用时都以包目录冻结进学科版本，导入共享学科也自动采用该目录、不再提示缺失；要改目录请在“剪辑包”管理中修改。只有包未声明目录时才需在学科中手动填写。Auto-Cut 验收本次运行生成的准确 ZIP 后，执行 `taskctl artifact report --file <验收通过 ZIP 的绝对路径>`。该命令只读取并计算这个指定文件的 SHA-256，再通过 Taskboard 为本次运行注入的专属能力上报准确路径和哈希。

任务详情仅保留“按当前配置重新执行”入口，旁边显示本次视频原音语音识别及配置本机输出目录的授权范围。点击后在同一任务内创建新一轮运行：任务 ID 和编号不变，原卡片离开受阻栏，有空闲剪辑槽时进入处理中，否则进入排队；不创建另一张卡片。历史 attempt、配置快照、日志和制品保留。打开页面不会发送授权或启动任务，授权只绑定本次运行。

修复文档或配置后，先保存并启用所需配置，再在失败任务中点击“按当前配置重新执行”。新一轮使用点击时已启用配置和实时文档、命名字段，无需切换飞书状态。每次运行显示自身配置版本，旧运行的清单与配置不改写。同一配置下再次失败也可在原卡片继续明确点击重新执行。

入口为 `POST /api/local/tasks/:id/autocut-rerun-current`，仅接受 `{version,runConsent:{allowVideoAudioAsr:true,allowConfiguredLocalOutput:true}}`。它要求 loopback、任务版本一致、可信生产来源的 phased ZIP 任务、最新运行受阻且无执行预约，并重新核对当前阶段已启用、学科/记录/阶段和包别名一致、包可执行；普通任务、模拟来源、复制标记、legacy 与 VM 任务不得使用。读取记录或准备运行期间任务或活动配置变化会阻断。数据库事务保存配置历史并更新原卡片的当前执行快照及版本；重复或并发旧版本点击返回冲突，不会重复执行。原始真实事件登记仍独立保留，用于事件重放去重及删除后的身份校验。排队且未创建 run 时若重启，本次内存授权失效，预约取消并返回受阻，需在原卡片再次明确点击。重放原事件不会取消已授权的重执行预约。查看页面、保存配置、重启均不会自行补跑。历史制品按各自运行冻结的上传目标入队，新一轮制品使用当前配置。旧 `autocut-retry` API 仅保留兼容已有调用方，界面不再提供该操作。

永久删除会保留原始真实事件的身份指纹；再次投递已删除任务的同一登记仍会被拒绝，不会覆盖原事件去重身份。

看板工具栏的 **批量选择** 可在流程看板、剪辑包看板（含“需要处理/阻塞”列）、其他任务面板及已归档列表中勾选多张卡片，或用列头的“全选”一次选中整列，然后批量归档、恢复或永久删除。批量操作只是在浏览器中对每个任务依次调用与单卡按钮相同的接口，版本校验、执行中/上传中拦截等服务端规则逐个生效；失败的任务保持选中并汇总原因，其余照常完成。批量永久删除需二次确认，未归档的任务会先归档再删除；批量归档支持撤销。Jira 任务不参与批量操作；切换项目、视图或按 Esc 会退出批量选择。

受阻后，在任务详情的 **Auto-Cut 运行 → 受阻诊断与检查建议** 查看中文原因、记录的失败阶段、检查位置和重试建议。最新一轮默认展开，历史轮次可单独展开；**查看本次日志** 打开对应轮次的面板对话，**复制排查信息** 仅复制任务/运行标识与固定诊断文案，不复制运行时原始错误文本。错误记录不足时明确显示原因未确定，不把检查建议当成已确认根因。阶段来自同一 run 的安全进度事件：优先最早仍未恢复的失败阶段，避免下游跳过或收尾失败掩盖起点；只有最后记录阶段时不宣称其就是失败位置。任务版本更新会刷新诊断，无附件产生的失败同样可见。

Taskboard 向本机 runtime 传入该 run 独占的素材 manifest、manifest 哈希、结果回执路径和预期 ZIP 路径。runtime 结束后，Taskboard 只对这个预期 ZIP 计算 SHA-256，并通过同一个 task/run 限定的 `artifact-report` 接口登记；接收端继续核对任务来源、不可变配置、run、回执、ZIP 与哈希，不扫描目录、不选择“最新 ZIP”、不根据文件名猜归属。

Taskboard 只接受服务端登记的可信飞书任务当前活动运行所发出的上报。登记产物前，它会验证不可变的飞书来源和学科策略、task/thread/run/token 归属链、文件位于配置根目录内，并独立复算哈希和执行现有剪映 ZIP 结构校验；不会扫描来源目录、选择“最新 ZIP”，也不会根据文件名推断任务归属。上报后任务继续保持“处理中”，直到同一个运行成功结束；自动执行随后进入“已完成剪辑”，且在 `enqueueMode=automatic` 时将该运行的准确产物加入上传队列。手动执行则进入“待验收”，保留现有验收流程。

### 飞书学科统一流程看板

对于飞书学科，侧边栏当前选中的 Base 和学科子表就是流程看板的唯一范围；其他 Base 或学科的任务、视图、流程名称和说明都不会混入当前页面。首次进入一个学科时，系统只会建立一个“全部流程”系统视图，其中按固定顺序列出该学科可用的流程。它不能编辑或删除，系统也不会预先创建“剪辑流程”“上传流程”等业务视图。

要按自己的工作方式查看流程，点击“新建视图”，输入名称，勾选需要的流程并调整顺序，再点击“保存”。之后可以在流程看板选择该视图，并通过“管理视图”复制、编辑、设为默认或删除自建视图。视图和筛选只影响当前学科的显示，不会改变任务的实际状态，也不会影响其他学科。可在该学科的流程显示设置中修改每一列的名称和说明；这些文字只帮助理解卡片何时出现，不会改变 Auto-Cut、验收或上传的执行规则。

隐藏流程不会丢失任务。看板会保留隐藏流程的任务、已验证 ZIP 和上传失败计数；需要查找被隐藏的任务时，把“搜索范围”切换为“全部流程”，结果可以临时显示对应流程而不改写已保存的视图。看板卡片下方不再额外显示执行信息和 ZIP 摘要；飞书任务卡片默认隐藏负责人入口、重复的 `feishu` 标签和优先级，这些属性仍可在任务详情中查看和修改。自定义标签、任务编号、会话入口与执行进度继续显示。打开任务详情可查看 Auto-Cut 运行记录、ZIP 文件、上传状态及失败重试入口。列头仍显示任务和 ZIP 数量，搜索仍可匹配包名和 ZIP 信息。上传列只读，不能靠拖拽改变上传状态；上传仍通过入队、上传工作器和失败重试操作推进。ZIP 看板与 MP4 剪辑包（`vm_pmo_review_video`）看板使用同一套列头样式（图标、列名、数量、说明）、空列提示以及“列宽 / 卡片密度 / 恢复默认布局”控件；两套看板的布局偏好与滚动位置分别保存。两套看板都可以拖动画布平移：从列标题或列内空白处拖动会同时上下滚动该列、左右滚动看板，从列间空白处拖动只左右滚动看板；卡片和按钮不会触发平移。只有 ZIP 看板支持拖拽卡片改状态：MP4 看板的列由运行证据投影得出，不能通过拖拽任务状态改变，卡片也不显示拖拽手势。已归档任务统一在右侧“其他任务”面板的“已归档”标签中按当前学科与项目包列出、恢复或永久删除，两块看板都不在看板底部另设归档区。普通任务保留在“普通任务”标签中，不会混入学科流程。

普通本地项目仍可使用“节点模式”；飞书学科只使用统一流程看板，不显示节点模式入口。项目菜单中的“归档”可把本地项目移入“已归档 / 历史项目”，之后可选择“恢复”。只有空的手动创建项目允许永久删除，删除后无法恢复。移除 Taskboard 中的 Base 或子表只会归档本地历史和流程视图，不会删除飞书中的远程 Base、子表或记录；重新加入同一学科会恢复其本地历史。

多维表格单元格只能提供受控值和项目包别名，不能提供工作区路径、shell 命令、提示词、凭据或上传目标；这些绑定保存在本机 Taskboard/Bridge 配置中。

## 配置

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `CODEX_TASKBOARD_HOST` | `127.0.0.1` | HTTP 绑定地址；只允许本机回环地址 |
| `CODEX_TASKBOARD_PORT` | `47823` | 本地 HTTP 端口 |
| `CODEX_TASKBOARD_DATA_DIR` | `.data` | SQLite 数据目录 |
| `CODEX_TASKBOARD_URL` | `http://127.0.0.1:47823` | CLI API 源地址 |
| `CODEX_TASKBOARD_ALLOW_AUTOMATIC_EXECUTION` | 未设置（关闭） | 仅在明确批准的本机部署中设置为 `1`、`true`、`yes` 或 `on` |

`npm start` 只在本机回环地址提供 Taskboard。任务、评论和附件变化通过服务器发送事件广播到所有打开的本机客户端；客户端重连后会执行完整刷新，因此不会遗漏断开连接期间发生的变化。

## 通过 Cloudflare 共享

对于两名受信任的协作者，Taskboard 可以在 Cloudflare 上运行，使用 Worker Static Assets 和 API 路由，以 D1 作为权威业务数据库，并使用私有 R2 bucket 存储附件。该部署使用带共享密码的 HTTPS Basic 身份验证，并在全局修订号变化后刷新已打开的面板。

每台设备保留自己的项目检出映射，并继续使用**本地 companion**（本机配套服务 / 环回代理）提供 Codex、Git/worktree、Skill 和 MCP 能力。请勿将 companion 译为「伴侣」，也不要把普通 Taskboard HTTP 接口称为「伴侣 API」。云端模式绝不会回退到本地 SQLite 数据库，也不会同时写入本地数据库。

请参阅[云端协作](docs/cloud-collaboration.md)，了解所有者部署、现有 GitHub 安装设置、密码轮换、本地路径映射和一次性本地数据迁移流程。

## 许可证与来源

当前独立发布地址是 [fengcong22/feishu-autocut-taskboard](https://github.com/fengcong22/feishu-autocut-taskboard)。本项目基于上游 [chuspeeism/dashi-taskboard](https://github.com/chuspeeism/dashi-taskboard)，当前飞书 Auto-Cut 功能版本在这个独立仓库中维护。

除文件自身或第三方说明另有规定外，本仓库中的项目贡献均按 [Apache 2.0 许可证](LICENSE) 发布。来源历史、第三方材料和仓库级许可证的适用范围见 [NOTICE.md](NOTICE.md)。飞书、Codex、剪映、LobeHub、X 等产品名称和标志仍受其各自所有者的条款约束。

## 验证

```bash
npm run check
```

该命令会运行 TypeScript 检查、生产前端构建、组件测试，以及服务器/CLI/注入测试套件。

## 议题 Markdown

议题描述和评论支持 GFM，包括表格和任务列表。`mermaid` 围栏代码块会在查看器加载后渲染成只读图；渲染失败时仍可阅读原始图表源码。Markdown HTML 注释（例如 `<!-- trace-analysis:v1 ... -->`）不会出现在渲染后的正文中，且不会启用原始 HTML。
