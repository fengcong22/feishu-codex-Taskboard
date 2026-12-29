[English](README.md) | [简体中文](README.zh-CN.md)

# Codex Taskboard

A local-first issue board that runs in a browser and can be embedded in Codex through the standalone CDP launcher or its injection script. The same HTTP API powers the React UI and the `taskctl` CLI used by the bundled Codex Skill.

![Codex Taskboard product screenshot](docs/assets/codex-taskboard.png)

## Requirements

- Node.js 22.13 or newer
- macOS App and DMG builds: Xcode Command Line Tools and Rust 1.88 or newer with the `aarch64-apple-darwin` and `x86_64-apple-darwin` targets. `npm install` installs the Tauri CLI used by this project.
- Windows NSIS builds: the Microsoft Store Codex App, Rust 1.88 or newer, and Visual Studio Build Tools with the C++ workload and Windows SDK.

## Run locally

```bash
npm install
npm run build
npm start
```

Open <http://127.0.0.1:47823>. The SQLite database is stored at `.data/taskboard.sqlite`. The running Taskboard version from `taskboard/package.json` (`version`, overridable with `CODEX_TASKBOARD_VERSION`) appears beside the sidebar title and at the top of the **Local settings** dialog, and is returned as `version` by `GET /api/meta`, so it is easy to confirm the restarted service loaded the build you expect.

Feishu Bridge packages using `vm_pmo_review_video` have an independent MP4 workflow. The initial stage uses the normal VM approval/download queue with a task/run idempotency scope: replaying one task reuses its approval, while a different task can submit the same VMID independently. Each run freezes its normalized approval request, so later local download-setting changes cannot retarget it. On Taskboard startup, only a pre-render `VM_TASK_BINDING_CONFLICT` run can recover, and only after the original approval is still ready and its acquisition receipt and source hash verify; recovery reuses the same task, run, and approval. Manual downloads still reuse an exact normalized request, and resource URL digests are reserved within the same approval, so separately approved requests may download the same material. Executable VM packages must explicitly declare contract v2 and the fixed vm_pmo_review_video_v2 driver for both initial and review stages. Historical schema v1 inputs and receipts remain readable for offline validation; they do not authorize new automatic execution. Review reuses only the exact parent MP4 whose Taskboard delivery was confirmed. Taskboard freezes and forwards stage text; Auto-Cut owns opinion interpretation, word alignment, and edit planning. Taskboard validates run bindings, plan structure, receipts, and the final MP4 without re-parsing the opinion. Protocol v2 supports exact ranges, source-hash-bound semantic word edits, and uniquely aligned speech cues; uncertain word timing or ambiguous matches block before rendering. A stage completes after its MP4 is uploaded and read back from the configured PMO attachment field. Writeback retries verify the current stage and latest registered review round before updating status. Final archive is a separate, optional SHA-verified no-overwrite worker. Saving or enabling does not replay existing records. See the [VM integration guide](../docs/vm-pmo-offline-integration.md).

In local mode, the workspace header places a VM status menu beside **Local settings**. It shows Shadow sign-in and queue counts, offers manual refresh and sign-in, and opens the full VM queue directly. Queue status refresh defaults to every 30 seconds; choose off, 15 seconds, 1 minute, or 5 minutes in the menu. Shadow sign-in still requires a person to complete authorization. Settled and `needs_attention` records can be removed individually or in a batch; removal clears the queue view while retaining approval, task binding, and resource-claim evidence. Active and waiting jobs remain protected.

Historical bindings can migrate only when their task/run-specific approval differs solely in `private_endpoints`, the job ID matches the original task/run, every other request field matches, and the ready acquisition receipt and source hash verify. This reuses the existing download without submitting another approval or downloading again.

For development with live frontend reload:

```bash
npm run dev
```

The Vite UI runs at <http://127.0.0.1:5173> and proxies API requests to the local service.

## Use the CLI

Run it from the project:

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

Use `npm link` if you want `taskctl` on your shell path. Set `CODEX_TASKBOARD_URL` to point the CLI at another local or LAN service. Cloud deployments are configured through the **loopback companion** (device-local loopback service for auth and path mapping—not a chat persona) with `taskctl cloud login`.

## Install the Codex Skill

Copy or symlink `skills/manage-taskboard` into the Codex skills directory, then start a new Codex task:

```bash
ln -s /absolute/path/to/codex-taskboard/skills/manage-taskboard \
  ~/.agents/skills/manage-taskboard
```

The desktop app keeps this same directory synchronized with its bundled Skill. The Skill teaches Codex to inspect an issue, move it to `in_progress`, use optimistic versions, verify the work, and then move it to `in_review`; it moves the issue to `done` only after the user explicitly confirms acceptance or asks to mark it complete.

## Embed in Codex

### Manual: use a dedicated CDP port

Keep the existing Codex window open. From the Taskboard repository, start a second Codex instance with a dedicated CDP port:

```bash
open -n -a /Applications/ChatGPT.app --args \
  --remote-debugging-port=9231 \
  --remote-allow-origins=http://127.0.0.1:9231
```

After the new Codex window appears, run the injector in another terminal:

```bash
CODEX_TASKBOARD_HOST=127.0.0.1 \
npm run codex:inject -- --port 9231 --open
```

Keep the injector terminal running while using the embedded panel. The original Codex window remains unchanged, and the new window receives the Taskboard sidebar entry. If port `9231` is occupied, use another port in both commands.

### Recommended: launch an independent Taskboard window with one command

Keep existing Codex windows open and run:

```bash
CODEX_TASKBOARD_HOST=127.0.0.1 npm run codex
```

This starts the local Taskboard service when needed. It reuses an open Codex with a reachable CDP renderer, opens Taskboard in the native browser panel of an ordinary Codex without CDP, or launches the official macOS Codex app with an independent profile and loopback-only port `9231` when no Codex is open. It injects a native-looking Taskboard entry after Plugins when CDP is available and keeps watching both the service and replacement renderers. Keep this command running while using the embedded panel. The launcher does not modify `ChatGPT.app` or its `app.asar`.

The source launcher writes its authenticated endpoint to `.data/launcher-runtime.json`. A `taskctl` command installed with `npm link` reads this file by default, so a normal shell and a Codex task opened from the panel use the same Taskboard service without an extra environment variable.

### macOS App: open and inject without a terminal

For Tauri development, run:

```bash
npm run app:dev
```

To build the local App and DMG, install the two Rust targets once, then run the build:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run app:build
```

Open `src-tauri/target/universal-apple-darwin/release/bundle/macos/Codex Taskboard.app` from Finder. The DMG is in `src-tauri/target/universal-apple-darwin/release/bundle/dmg/`. If you only want the stable App, download the current DMG from [GitHub Releases](https://github.com/chuspeeism/dashi-taskboard/releases/latest).

The App contains its own Node runtime, Taskboard service, built web UI, Skill, CLI wrapper, and injection script. It starts the service, reuses an open Codex with a reachable CDP renderer, opens Taskboard in the native browser panel of an ordinary Codex without CDP, or launches the official Codex app when no Codex is open. It waits for the renderer, injects the sidebar entry when CDP is available, and opens the panel without showing a terminal window. The App can be copied away from this checkout; the target Mac only needs the official Codex app and does not need this repository, a system Node installation, or a separate Codex CLI installation. Taskboard data is stored in `~/Library/Application Support/Codex Taskboard`, and launcher output is written to `~/Library/Logs/Codex Taskboard/codex-taskboard-launcher.log`.

### Linux App: Ubuntu 24.04 x64 packages

The first Linux desktop release supports Ubuntu 24.04 LTS on x64 only. Install the official ChatGPT desktop `.deb` first and confirm that `chatgpt` opens it. Then download either the Codex Taskboard `.deb` or `.AppImage` from [GitHub Releases](https://github.com/chuspeeism/dashi-taskboard/releases/latest). Replace `<file>` below with the downloaded filename.

Install the `.deb` package:

```bash
sudo apt install ./<file>.deb
```

Or run the AppImage:

```bash
chmod +x ./<file>.AppImage
./<file>.AppImage
```

To build both packages on Ubuntu 24.04 x64, run:

```bash
npm ci
npm run app:build:linux:x64
```

This first release does not support ARM64, Fedora, RPM packages, or other Linux distributions.

### Windows code signing

For official Windows releases after the application is approved: **Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).** Current Windows CI artifacts remain unsigned until that approval. See the [Code signing policy](docs/code-signing-policy.md), [Privacy policy](PRIVACY.md), and [Windows uninstall instructions](docs/windows-uninstall.md).

The local build uses ad-hoc code signing for direct verification. A public macOS download still needs Developer ID signing and Apple notarization.

### Windows App: tray launcher and bundled Taskboard

Install the official Codex App from the Microsoft Store. To build the current-user NSIS installer on Windows x64, run:

```powershell
npm ci
npm run app:build:windows
```

The installer is written to `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`. It installs a tray launcher, bundled Node runtime, local service, built web UI, Skill, `taskctl.cmd`, and injection script. Taskboard data is stored in `%APPDATA%\Codex Taskboard`; logs are stored in `%LOCALAPPDATA%\Codex Taskboard\Logs`; the Skill is copied to `%USERPROFILE%\.agents\skills\manage-taskboard`.

Windows CI artifacts are intentionally unsigned and do not auto-update. Review [the code-signing policy](docs/code-signing-policy.md) before distributing a build. See [Windows uninstall](docs/windows-uninstall.md) for retained-data behavior.

Codex 26.715.52143 ships a renderer CSP that blocks arbitrary HTTP iframes. The launcher therefore enables CDP CSP bypass, reloads that renderer once, installs the document-start script, and waits until the Taskboard OOPIF is actually loaded. CDP is unauthenticated to other processes on the same machine, so only run trusted local code while the launcher is active.

To inject into a Codex instance that was already launched with CDP by another method, run:

```bash
npm run codex:inject -- --port 9229 --open
```

This command also stays resident so the injected tab can restart Taskboard after a service exit. Stop it with `Ctrl-C`.

The script adds a Taskboard entry to the Codex sidebar and renders the iframe across Codex's complete main workspace, including the contextual titlebar area so Taskboard's own header does not leave an empty strip. That full rectangular header is placed above Electron's draggable layer and marked `no-drag`; because the native contextual actions are suppressed while Taskboard is active, its own actions use their normal edge padding without an artificial right-side gap. The native sidebar stays mounted, while the previous page selection and contextual header are temporarily suppressed; choosing another Codex page restores them.

“在对话中打开” selects the corresponding native Codex project when one is available and opens an unsent native composer with an `e-taskboard` instruction and the issue's actual identifier. The installed Skill is selected implicitly from that instruction, so the composer does not add a `$manage-taskboard` mention. A conversation is attributed only after it actually processes the issue: `taskctl` reads Codex's `CODEX_THREAD_ID` and records that ID on the issue or comment mutation. Recorded IDs are clickable through Codex's native route bridge. Each issue can bind either one Git branch or one worktree; the options are scanned from the selected Codex project's repository instead of being typed by hand. The integration uses Codex's existing project, composer, and route markers; it does not patch React, replace `fetch`, load private chunks, or edit Codex data files.

To use a different UI origin, set `window.__CODEX_TASKBOARD_URL__` before the user script runs.

The card's linked conversations menu lists local Auto-Cut attempts as **剪辑运行记录** (editing run logs), opens their Taskboard execution logs, and shows the latest run's completed, failed, interrupted, or running status. A Taskboard thread ID in a legacy task binding is matched only within the same project and task; it does not create an extra native Codex conversation. Built-in AI chats retain their own label, and genuine native Codex task and comment conversations remain available. The thread API supplies `latestRun` for historical results while `currentRun` remains limited to an active run.

## Feishu Auto-Cut integration

The Feishu Bridge and Taskboard integration is local-only. The Bridge creates workflow tasks through `POST /api/local/feishu/tasks` with the `x-taskboard-client: feishu-bridge` header and the per-launch `x-feishu-bridge-secret` shared secret. `start-local.ps1` injects the same `CODEX_FEISHU_BRIDGE_SECRET` into both services. That route stores a server-owned Base/table/record provenance row alongside the task. A normal `POST /api/tasks` request that merely copies the Feishu description marker or the `feishu` label is not eligible to start Auto-Cut, upload artifacts, or appear in the Bridge waiting-task query. Server-registered Feishu tasks may be archived and restored, but permanent deletion is rejected so the global event reservation cannot be removed by a cascading task delete.

A server-registered Feishu task may run its locally registered Auto-Cut package from a non-Git workspace. Taskboard supplies Codex's non-Git workspace option only after resolving the server-owned task provenance and trusted package snapshot; ordinary tasks, copied markers, browser input, and Feishu cells cannot request it.

The project Codex panel resolves a Feishu subject's saved fixed `packageRoute.packageAlias` through the enabled local package registry. Its `feishu-...` project ID need not match the package project ID. Catalogs, composer requests, and conversation turns use the same workspace resolver; missing or inactive packages and unavailable directories produce explicit errors without selecting another directory. Draft or paused subjects may still use an enabled package for manual chat. Create a new conversation after changing the bound workspace. Registered task conversations keep their package snapshots; ordinary tasks do not inherit the subject package workspace, automatic execution eligibility, or the task-only non-Git exception.

Package reference counts and deletion use the same backend checks. Archived tasks without active execution no longer block deletion. Unarchived unfinished tasks, pending/running execution reservations, launch claims, running AI instances, and enabled workflow configurations still block it, independently of task archival. A workflow's active configuration remains a reference while a new draft is being edited or refreshed; rebind and enable the replacement configuration, or explicitly disable the subject, to release that reference.

Deleting a package preserves historical tasks, server-owned provenance, immutable snapshots, and event deduplication records. Restoring a server-registered Feishu task requires its original package alias to exist and be enabled. A missing, disabled, or draft package returns a controlled conflict asking the operator to configure and enable the original package. Restore neither refreshes historical snapshots nor schedules execution, and ordinary tasks or copied markers gain no execution privileges. Do not clear task history, the database, or Bridge state to release a package reference.

If Codex exits before returning a native thread ID, moving the trusted task back to `todo` and starting it again detaches the failed local conversation while preserving that conversation in history. A task whose native Codex thread already started is never detached automatically, which prevents an accidental duplicate Auto-Cut run.

The Bridge uses these loopback routes for lifecycle reconciliation:

- `GET /api/local/feishu/tasks` — query trusted tasks by event or Base/table/record/trigger scope.
- `POST /api/local/feishu/tasks/:id/archive` — archive only a trusted task after an optimistic version check.
- `POST /api/local/tasks/:id/execute` — the execution claim path used by manual start and drag-to-`in_progress`. Its request body accepts only `manual` or `move`; `automatic` is reserved for Taskboard's internal trusted-registration scheduler and is rejected at this endpoint. Repeated requests for the same task and trigger reuse the existing reservation; a different trigger remains protected by the start-in-progress conflict.

Each Base/table subject has a deterministic isolated project id: `feishu-` plus the first 16 hexadecimal characters of `sha256(baseToken:tableId)`. The Bridge and Taskboard must use this same rule; existing legacy project ids are not rewritten automatically, and newly delivered tasks use the 16-character form.

Use the workflow panel to paste either a direct Feishu `/base/{base_token}` link or a knowledge-base `/wiki/{wiki_token}` link from an official `https://*.feishu.cn` domain. Taskboard passes the complete link to the loopback Bridge for read-only metadata. For Wiki links, the Bridge first confirms that the node is a bitable and resolves its real Base token while preserving the optional `table` selection; the Wiki token is never treated as a Base identity. Every discovered table remains a draft until it is explicitly shown and enabled, and display visibility remains independent from Bridge enablement. `/base/workspace/{token}` links are still unsupported. Wiki imports require the Feishu application used by the Bridge to have read access to the Wiki node.

Each subject draft selects one Base single-select status field and uses that field's current options to configure the three fixed stages: initial cut, first-review revision, and final-review revision. Every stage has its own enable switch, trigger option, video source, review source, audio source, ZIP destination, and name suffix; at least one stage must remain enabled. Only an edge from another option into that stage's configured option registers a task. A disabled stage does not backfill missed work, and every registered task keeps an immutable copy of its stage and subject configuration.

The **audio source** editor is the same in `initial`, `first_review`, and `final_review`, but each stage saves its own value. Its single dropdown offers `Video original`, `Document section`, and `Base attachment field`. One shared detail control changes with the choice: video original shows a disabled control and a disabled tolerance input; document section shows an editable **Audio section title**; Base attachment field shows an **Audio attachment field** dropdown. The two replacement choices use one shared positive duration tolerance, defaulting to 3 seconds. The attachment dropdown contains only attachment-type fields from the current subject table. If none exist, `Base attachment field (no available fields)` is disabled; if a saved field disappears or changes type, save and enable fail closed instead of silently choosing another field. While editing, unsaved section titles, attachment selections, and the shared tolerance remain isolated to the current subject and stage. On the wire, these three choices remain the two existing modes: `video_original`, or `replace_original` with `docx_section`/`base_attachment`; no third audio mode is introduced.

A stage source is either one Base attachment field or a section in the single Feishu document link held by the configured document field. That link may be a direct `/docx/` URL or a `/wiki/` document URL. Document section anchors match trimmed heading text exactly and include nested content until the next heading at the same or higher level. Attachments retain source order and original filenames; multiple videos and replacement audios pair in document order, while a Base attachment source currently requires exactly one matching file. Missing headings, empty ranges, unreadable documents, download failures, count mismatches, or unreasonable duration differences block the run instead of guessing. `video_original` keeps each video's own audio; `replace_original` requires an explicit audio source and delegates muting/alignment to Auto-Cut Lite. The next Auto-Cut Lite candidate is required to add a controlled automatic-numbering fallback: exact heading text is attempted first; only after that fails may one supported leading number be removed from both sides, with no substring or fuzzy matching.

For the complete handoff contract, including the Auto-Cut Lite delivery checklist and acceptance matrix, see [the Auto-Cut Lite interface requirements](docs/auto-cut-lite-interface-requirements.md).

Each subject also stores manual or automatic execution mode, one fixed package alias, concurrency limits, upload policy, one naming field, and stage-specific ZIP destinations. The naming field may be plain text or a computed text result; Taskboard appends the frozen stage suffix and applies Auto-Cut Lite's Windows-safe 180-character name normalization before creating the run paths. Enabled stages in automatic mode require their own absolute local/UNC destination. Enabling performs live metadata and local package validation before replacing the active Bridge snapshot. Exported shared configuration omits credentials, workspace paths, ZIP source paths, upload paths, runtime state, and task history. Import first shows live Bridge plus local binding diagnostics, lists the actual warning/error messages for confirmation, and always writes subjects as drafts. Imported portable metadata and refresh timestamps never become locally verified state: existing subjects retain their Taskboard field snapshots, while new subjects start with a known-empty snapshot. Warned stale attachment bindings therefore remain blocked on Save and Enable until metadata is refreshed or the binding is repaired. The Taskboard-to-Bridge inspection request uses an explicit Bridge DTO and omits Taskboard-only project identities and cached metadata. Live phased validation also requires matching Base/table names, one unambiguous single-select status field, unique field/option IDs, and consistent field type metadata.
The workflow panel places **通用执行设置 (Shared execution settings) → 剪辑模式 (Editing mode)** above the three stage editors. Each subject has one manual/automatic selector shared by all stages, alongside its concurrency group, limit, and resource groups. Newly discovered subjects from Base metadata default to automatic drafts; configure their required fields, package and destinations, then use **Save draft → Enable** to publish. Existing subjects also show the selector and retain their saved modes through metadata refresh and removal/restoration. Historical configuration repair and shared imports with a missing mode keep the manual fallback. Saving preserves the active snapshot until explicit enable; changing the mode does not convert or rerun existing tasks. Upload enqueue mode remains independent.

The top-right header **Local settings → Allow automatic editing on this device** provides a persistent, immediately effective machine switch that remains accessible in narrow windows; subject settings link to the same dialog. `GET/PUT /api/local/settings/automatic-execution` returns `{setting:{enabled,version}}`; PUT requires `{enabled,expectedVersion}`, JSON, an explicit web client header and loopback peer/Host/Origin. Concurrent writes return `VERSION_CONFLICT`. The setting is stored in the local `taskboard_settings` table; `CODEX_TASKBOARD_ALLOW_AUTOMATIC_EXECUTION` supplies only the initial value before a setting is saved. The default remains off. Disabling cancels unstarted automatic reservations and returns queued tasks to `todo`, while running and manual executions continue. Enabling does not scan or launch historical tasks. `automatic-execution.updated` synchronizes open windows, and `/api/meta` reports the current effective value. Invalid stored settings fail closed and cannot be silently overwritten. The subject selector cannot change the machine switch. Automatic starts additionally require trusted Bridge registration, an enabled automatic snapshot and an enabled local package. Simulated tasks remain ineligible.

Refreshing metadata for an already-enabled subject creates a new local draft and leaves the last validated Bridge snapshot active until that draft is explicitly enabled. If a stable field or option ID has only been renamed, the panel shows the current name while preserving unsaved operator-entered source titles, attachment choices, tolerances, and suffixes; the operator must save the repaired draft before enabling it. A missing or duplicate option ID blocks both save and enable instead of being guessed or silently replaced.

Automatic execution requires the explicit machine opt-in described above; server `allowAutomaticExecution` or the environment is only the unsaved default. Startup rechecks the saved setting after asynchronous preparation, so turning off and back on cannot revive an already canceled start. Canonical registrations use each non-empty Feishu `event_id` as a global database-backed idempotency key, and the migrated schema claims the same key for inserts issued by the preceding Taskboard writer shape: an exact replay returns the existing task, while any Base, table, record, field, stage, delivery source, occurrence time, binding, or controlled-context mismatch is rejected as a conflict. An eligible canonical registration is acknowledged only after its durable execution reservation exists; an idempotent replay repairs a task whose creation committed before that reservation, even if the mutable subject or package is later disabled. Delayed wake-up, resource-queue launch, and restart recovery each revalidate the current trusted database origin against the task marker and `feishu` label, then require a production delivery and the current automatic mode. Revoked eligibility cancels the durable reservation and returns a queued task to `todo` instead of starting it. Pump and launch retry counters plus their exponential `readyAt` deadlines are durable, so recovery waits for the persisted backoff window; a wake-up can expedite an already-failed reservation only after current provenance is readable and never resets its retry budget. Archiving a Feishu task immediately cancels any delayed or queued execution. Unknown internal HTTP failures are logged only as a fixed safe error code, without exception messages or stacks. A successful Auto-Cut run remains `in_progress` until its Jianying ZIP is validated and SHA-256 hashed; that verified ZIP moves manual tasks to `in_review` and automatic tasks to `done`. Automatic upload configuration queues automatic tasks after ZIP verification and queues manual tasks after acceptance moves them to `done`; manual upload configuration leaves enqueueing to the completed-task UI. Upload jobs copy the verified artifact to a configured local or UNC/NAS destination with per-subject concurrency, manual retry, and conflict protection.

The workflow panel supports `manual_select` and `driver_report`; `watch_directory` remains reserved and disabled. For `driver_report`, configure an absolute ZIP source root. Eligible automatic phased starts, including delayed reservations recovered after restart, use Taskboard's local Auto-Cut runner. The runner also handles explicit phased retries carrying both consent fields below. Taskboard resolves the registered deployment's fixed Python and workflow entry point, passes only the run-owned manifest, result-receipt and expected ZIP paths, then hashes that exact ZIP and submits the existing run-scoped artifact report internally. This path does not launch a Codex turn or require `taskctl` on PATH. Manual starts and consent-free retries retain the Codex path; its artifact-report instruction uses the server-provided absolute Node and Taskboard CLI entry points.

Configure local runner deadlines in the Taskboard service environment before starting it. `CODEX_TASKBOARD_AUTOCUT_ENVIRONMENT_TIMEOUT_MS` bounds the CLI/directory probe (default `30000`), `CODEX_TASKBOARD_AUTOCUT_PREFLIGHT_TIMEOUT_MS` bounds preflight (default `120000`), and `CODEX_TASKBOARD_AUTOCUT_RUN_TIMEOUT_MS` bounds the full editing process (default `7200000`). Values must be positive integer milliseconds no greater than `2147483647`; an invalid configured value blocks the run with `AUTOCUT_TIMEOUT_INVALID`. Taskboard snapshots these numeric options at service startup and passes them directly to its runner. It strips all `CODEX_TASKBOARD_*` variables and Bridge/application credentials from the child environment. Changing a deadline requires restarting Taskboard after active work has finished; it does not retry an existing blocked or completed task.

Local artifact registration has a five-minute response deadline, including reading the response body. HTTP failures, connection failures, timeouts and malformed success responses block the attempt with safe error codes (`AUTOCUT_ARTIFACT_REPORT_FAILED`, `AUTOCUT_ARTIFACT_REPORT_TIMEOUT`, or `AUTOCUT_ARTIFACT_REPORT_INVALID`) and release its execution claim. A success response must agree with the stored, verified artifact and immutable run binding before completion. Graceful shutdown keeps the loopback listener open while an already-prepared result is registered, so an unresponsive registration can delay shutdown until its deadline. A blocked attempt remains available for diagnosis and explicit retry; it is never treated as a successful edit or silently rerun.

Before editing, a bounded subprocess checks the installed deployment report's absolute CLI path, existing strict user identity via `whoami`, readiness file access and temporary-file creation in the readiness/job/drafts/ZIP parent directories. On Windows, the supported deployment layout is an npm shim (`.cmd`, `.ps1`, or `.bat`) alongside `lark-cli.cmd` and `node_modules/@larksuite/cli/scripts/run.js`. If an adjacent `node.exe` exists, it must resolve to Taskboard's Node executable. Other Windows layouts fail closed because the installed Python adapter's PATH discovery could select a different CLI. The service account must retain access to its own CLI authentication directories and credential store; credentials are not copied or printed. Set `AUTOCUT_LITE_READINESS_PATH` to an absolute readiness file path when overriding the `%LOCALAPPDATA%/Auto-Cut/auto-cut-lite/runtime-readiness.json` default. The probe preserves existing readiness content. Failures return `AUTOCUT_LARK_CLI_UNAVAILABLE`, `AUTOCUT_LARK_IDENTITY_UNAVAILABLE`, `AUTOCUT_READINESS_UNAVAILABLE`, or `AUTOCUT_OUTPUT_UNAVAILABLE`; stalled probes/preflight/runs return the corresponding `AUTOCUT_*_TIMEOUT`. Preflight completion is read from Auto-cut-lite's stderr JSON progress stream.

Task details expose only **按当前配置重新执行**. Clicking submits single-run consent for video-audio speech recognition and configured local output writes. The original task card moves from blocked to running (or queued when the editing slot is occupied), keeping its ID, identifier, earlier attempts, logs, artifacts and configuration history. Viewing details never supplies consent or starts a run.

Blocked attempts show Chinese diagnostics with the recorded failure phase, a code-based explanation, checks, and retry guidance. The latest blocked attempt expands by default; earlier attempts remain available. **查看本次日志** opens that attempt's own Taskboard conversation, and **复制排查信息** copies only identifiers and fixed diagnostic text. Unknown errors are explicitly inconclusive; raw runtime error messages are not reproduced in the diagnostic card. The runs API adds `threadId`, `executionKind`, `failedPhase`, and `lastPhase`, derived from that run's closed-vocabulary progress events. The first phase still failed after subsequent progress is preferred over downstream failure notifications; recovered phases are excluded. A last recorded phase alone is not reported as a confirmed failure location. Diagnostics refresh when the task version changes, including failures without attachments.

API callers can send `POST /api/local/tasks/:id/autocut-retry` with the current optimistic version (replace the example `16`) and the closed consent object:

```json
{
  "version": 16,
  "runConsent": {
    "allowVideoAudioAsr": true,
    "allowConfiguredLocalOutput": true
  }
}
```

`runConsent` is optional for this legacy endpoint; omitting it preserves its existing Codex retry behavior. When present, both fields must be literal `true` booleans and no other fields are accepted. A retry carrying both fields for a server-registered, blocked, phased Feishu Auto-Cut task uses the local runner without starting another Codex turn. Automatic phased starts use that runner only after the independent machine switch, trusted production registration, active automatic snapshot and enabled local package checks; this does not imply consent for a later manual retry. Ordinary tasks, copied description markers, and legacy or unregistered tasks cannot obtain local execution capability. The explicit retry approval is held only in memory from retry scheduling through creation of that one run. The raw request/object is not persisted, inherited, copied into package prompts or ordinary user messages, or placed in environment variables; authorization is never taken from comments, Feishu cells, paths, or free text. The local runtime receives only the server-owned run paths and binding, may send video audio only to `openspeech.bytedance.com` for word-level timing and acceptance, and may write the Jianying draft/ZIP only to the configured `CODEX_AUTOCUT_DRAFTS_ROOT` and `CODEX_AUTOCUT_PACKAGE_ZIP_PATH` locations. Taskboard still uses the exact run-bound `driver_report` ZIP, never scans a directory or guesses the newest file; configured Feishu writebacks retain their existing validation and completion gates. If the service restarts before an explicitly consented retry creates its run, that in-memory approval is lost and a new consented retry must be authorized again.

Taskboard accepts a driver report only from the active run of a server-registered trusted Feishu task. A phased run must write its terminal result to the exact server-owned result path and its package receipt to the exact adjacent `<ZIP>.receipt.json` path. Taskboard cross-checks both receipts against the immutable task/run/subject/config/stage/event binding, source-manifest digest, frozen draft name and ZIP path, archive SHA-256, CRC/tree validation flags, its own ZIP hash, and the parsed Jianying draft root before storing the artifact and marking the run reported in one transaction. It never scans the source directory, chooses a newest ZIP, or infers task ownership from a filename. Reporting leaves the task `in_progress` until that same run succeeds; automatic execution then moves to `done` and, when `enqueueMode=automatic`, enqueues that exact artifact to the frozen stage destination. Manual execution moves to `in_review` and retains its existing acceptance flow. Blocked phased runs remain visible as immutable attempts and can be retried explicitly; a retry creates a new attempt instead of rewriting the prior run.

Phased subjects use one configured Base single-select status field and three fixed stage IDs: `initial`, `first_review`, and `final_review`. Each stage has its own enabled switch, actual option ID, video source, review anchor, audio source, name suffix, and local/NAS artifact destination; at least one stage must remain enabled. A task is created only for a real transition from another option into that enabled stage's configured option. Disabled stages are not backfilled, and later subject edits do not change the immutable configuration snapshot already attached to a task and run.

The shared document field must resolve to one Feishu Docx link, and the naming field must provide one non-empty, unique text or computed-text result. A stage may read video from an exact-trimmed Docx anchor range or one Base attachment. Review instructions come only from that stage's configured Docx anchor. `video_original` keeps the source sound; `replace_original` requires an independent Docx or Base audio source and uses a positive duration tolerance of 3 seconds by default. Multiple Docx videos and replacement audios are paired only by their top-to-bottom document order; missing or ambiguous anchors, empty ranges, count mismatches, non-unique Base attachments, download failures, or unreasonable durations block the run instead of invoking filename or duration guesses. The saved and manifest wire model remains `video_original` or `replace_original` with `docx_section`/`base_attachment`; the UI's temporary per-stage values are never shared or persisted.

For a phased run, Taskboard writes one canonical source manifest and one naming input under a task/run-private directory. It injects their paths, the manifest SHA-256, the complete task/run/stage/config/event binding, the exact result-receipt path, and the exact expected ZIP path into Auto-Cut. Auto-Cut reads Feishu material with its locally authorized user identity and returns a terminal receipt for that run. Taskboard requires the receipt, report, ZIP bytes, hash, expected draft name, frozen package snapshot, and immutable binding to agree before accepting the artifact. Editing stays serialized at one run per Auto-Cut package while upload copying keeps its separate configured concurrency.

Source or validation failures leave the task `blocked` with the retained run ID and stable reason. After correcting the source or enabling a repaired configuration, choose **按当前配置重新执行**. A new attempt uses the current enabled configuration and fresh controlled document/naming values on the same card. Earlier run manifests and configuration snapshots stay immutable. Taskboard and Bridge remain bound to `127.0.0.1`; configured delivery writebacks retain their existing validation and completion gates. Base cells never supply local paths, commands, prompts, credentials or upload destinations.

Save and enable configuration repairs before rerunning. The operation keeps the subject, record, stage, package alias and original real event identity, and requires no Feishu status toggle. Each attempt displays its configuration version; another failure can be rerun on the same card even without changing the configuration version.

`POST /api/local/tasks/:id/autocut-rerun-current` accepts only `{version,runConsent:{allowVideoAudioAsr:true,allowConfiguredLocalOutput:true}}`. The loopback-only action checks the task version, trusted production phased ZIP registration, blocked latest attempt, absence of active execution, enabled current stage and unchanged package identity. It rejects simulated, ordinary, copied-marker, legacy and VM tasks. Task/configuration changes during preparation abort the operation. One database transaction stores immutable configuration history and updates the original card's current execution snapshot and version. Duplicate stale clicks return a conflict without creating cards or extra runs. The original registration envelope remains available for event replay and deletion fingerprints. A queued rerun loses its in-memory consent on restart, cancels its reservation and returns to blocked for another explicit click. Replayed automatic events cannot cancel a user-authorized rerun reservation. Viewing details, saving configuration or restarting never schedules a rerun. Historical artifacts use the upload destination frozen by their own run; a new run uses its current configuration. The legacy `autocut-retry` API remains only for existing callers; the interface no longer exposes that action.

Permanent deletion retains the original real event identity fingerprint, so replaying that deleted registration remains rejected without replacing its deduplication identity.

The board toolbar's **Select** button turns on bulk selection on the workflow board, package boards (including the Needs attention / Blocked column), the Other issues panel and the archived list. Tick cards or use a column's "All" box, then archive, restore or permanently delete them together. Each bulk action calls the same per-task endpoint as the single-card buttons, one task at a time, so version checks and active execution/upload guards still apply individually; failed tasks stay selected with their reasons summarized. Bulk deletion asks for confirmation and archives unarchived tasks first; bulk archive can be undone. Jira tasks are excluded; switching project or view, or pressing Esc, leaves bulk selection.

### Unified Feishu subject workflow board

For a Feishu subject, the Base and subject selected in the sidebar are the only scope of the workflow board. Tasks, saved views, stage names, and descriptions from another Base or subject never enter the current page. On first entry, Taskboard creates only the protected `All stages` system view, which lists the available stages in their stable order. It cannot be edited or deleted, and Taskboard does not pre-create business views such as an editing or upload view.

To make a board for a particular workflow, choose `New view`, enter a name, select the required stages, arrange their order, and choose `Save`. You can then select that view from the workflow board and use `Manage views` to copy, edit, make default, or delete a custom view. Views and filters change only the current subject's display; they do not change a task's actual status or affect another subject. In that subject's stage-display settings, stage names and descriptions can be changed to explain when cards appear. Those labels are descriptive only: they do not change Auto-Cut, review, or upload execution rules.

Hidden stages do not lose work. The board keeps counts for tasks, verified ZIPs, and failed uploads in hidden stages. To find a hidden task, set `Search scope` to `All stages`; a result can temporarily reveal its stage without changing the saved view. Cards show the task itself without extra execution metadata or ZIP summaries underneath. Feishu task cards hide the assignee control, the redundant `feishu` badge, and priority by default; these properties remain available in task details. Custom labels, task IDs, conversations, and execution progress remain visible. Open a task to inspect its Auto-Cut runs, ZIP files, upload status, or upload retry actions. Column headers still show task and ZIP counts, and search still matches package and ZIP metadata. Upload columns are read-only, so dragging cannot change upload state; enqueue, the upload worker, and retry actions continue to drive those states. The ZIP board and the MP4 package (`vm_pmo_review_video`) board share the same column-header style (icon, label, count, description), empty-column hint, and column-width / card-density / reset-layout controls, with layout preferences and scroll positions saved separately for each board. Both boards pan by dragging: dragging a column header or blank space inside a column scrolls that column vertically and the board horizontally, dragging the gaps between columns scrolls the board horizontally, and cards or buttons never start a pan. Only the ZIP board supports dragging cards to change status: MP4 board columns are projected from run evidence and cannot be changed by dragging a task, so those cards do not show a drag cursor. Archived tasks are listed, restored, or permanently deleted in the shared `Other tasks` panel's `Archived` tab for the current subject and package; neither board adds a separate archived section at the bottom. Ordinary tasks remain under the `Other tasks` tab instead of being mixed into the subject workflow.

Ordinary local projects keep their `node mode`; Feishu subjects use the unified workflow board and do not show the node-mode entry. From the project menu, archiving moves a local project to `Archived / history`, where it can be restored. Only an empty manually-created project can be deleted permanently, and that deletion cannot be undone. Removing a Base or subject from Taskboard archives its local history and workflow views only; it does not delete the remote Feishu Base, table, or records. Re-adding the same subject restores its local history.

Base cells provide only controlled values and package aliases. They never provide a workspace path, shell command, prompt, credential, or upload destination; those bindings stay in the local Taskboard/Bridge configuration.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_TASKBOARD_HOST` | `127.0.0.1` | HTTP bind address; only loopback is allowed |
| `CODEX_TASKBOARD_PORT` | `47823` | Local HTTP port |
| `CODEX_TASKBOARD_TRUSTED_ORIGINS` | unset | Comma-separated exact HTTPS origins allowed through a loopback reverse tunnel |
| `CODEX_TASKBOARD_DATA_DIR` | `.data` | SQLite data directory |
| `CODEX_TASKBOARD_URL` | `http://127.0.0.1:47823` | CLI API origin |
| `CODEX_TASKBOARD_ALLOW_AUTOMATIC_EXECUTION` | unset (off) | Initial opt-in (`1`, `true`, `yes`, `on`) only before a local setting is saved; the UI choice then takes precedence |

`npm start` exposes the taskboard only on the local machine. Task, comment, and attachment changes are broadcast to every open local client through server-sent events; reconnecting clients perform a full refresh so changes made while disconnected are not missed.

For a reverse tunnel that connects to the local listener, set `CODEX_TASKBOARD_TRUSTED_ORIGINS` to the tunnel's public HTTPS origin, for example `https://board.example.test`. Multiple origins are comma-separated. The variable cannot be empty, and duplicate origins (including normalized forms such as a trailing slash or default HTTPS port) are rejected at startup. Entries must otherwise be exact HTTPS origins; paths, queries, fragments, credentials, and wildcards are rejected. A reverse proxy or tunnel can preserve that public `Host`: Taskboard derives its canonical HTTPS origin and requires an exact configured match. If the browser supplies an `Origin`, that header is validated independently; the proxy must preserve it rather than fabricate one. Forwarded headers are not used for either decision. Configured public hosts and trusted origins can use ordinary Taskboard HTTP and realtime endpoints, but device-local capability routes remain unavailable even though the tunnel socket is loopback. Requests using only direct local or private-LAN hosts and origins keep their existing behavior.

## Share through Cloudflare

For two trusted collaborators, the taskboard can run on Cloudflare with Worker Static Assets and API routes, D1 as the authoritative business database, and a private R2 bucket for attachments. The deployment uses HTTPS Basic Authentication with a shared password and refreshes open boards after a global revision changes.

Each device keeps its own project checkout mapping and continues to use a local companion for Codex, Git/worktree, Skill, and MCP capabilities. Cloud mode never falls back to or double-writes the local SQLite database.

See [Cloud collaboration](docs/cloud-collaboration.md) for owner deployment, existing GitHub installation setup, password rotation, local path mapping, and the one-time local-data migration flow.

## License and source

This standalone distribution is published at [fengcong22/feishu-autocut-taskboard](https://github.com/fengcong22/feishu-autocut-taskboard). It is based on the upstream [chuspeeism/dashi-taskboard](https://github.com/chuspeeism/dashi-taskboard) project; the current Feishu Auto-Cut feature version is maintained in this independent repository.

Unless a file or a third-party notice says otherwise, project contributions in this repository are licensed under the [Apache License 2.0](LICENSE). See [NOTICE.md](NOTICE.md) for the source history, third-party materials, and the scope of the repository-level license. Third-party product names and logos remain subject to their respective owners' terms.

## Verify

```bash
npm run check
```

This runs TypeScript checking, a production frontend build, the component tests, and the server/CLI/injection test suite.

## Task Markdown

Task descriptions and comments support GFM, including tables and task lists. Fenced `mermaid` blocks are rendered as read-only diagrams after the viewer loads; the diagram source remains available when rendering fails. Markdown HTML comments, such as `<!-- trace-analysis:v1 ... -->`, are hidden from the rendered document. Raw HTML is not enabled.

Feishu stage cards use the controlled naming-field snapshot in `subject · course name · stage` titles, with record ID as the blank-name fallback. Generated titles are shortened to the shared 240-character task API limit while the complete naming snapshot is retained. Historical generated titles are projected from their captured subject version and naming snapshot without rewriting provenance, task versions or custom titles. Missing historical names are not fetched from Feishu.
