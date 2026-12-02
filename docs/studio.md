# Studio

`dream studio` starts a local-only web studio for project verification, asset
browsing, and game art generation. It is the first UI surface for the asset and
verification pipelines, not a cloud service.

```bash
# from the repository root
start.cmd                         # Windows
./start.sh                        # macOS/Linux
corepack pnpm start               # cross-platform

# or explicitly
node packages/cli/dist/index.js studio --path . --open
```

The command prints a URL such as `http://127.0.0.1:4173`. Stop it with
`Ctrl+C`. On Windows, `start.cmd` keeps the console open and pauses on failure;
run it from a terminal if a double-click closes immediately.

The launcher refreshes workspace dependencies when package manifests or
lockfiles are newer than the last install, or when a `workspace:*` link is
missing. It rebuilds when any workspace source is newer than the last successful
build and writes `packages/cli/dist/.gamedream-build`. Use `start.cmd --build`
to force a rebuild. If a newly added endpoint returns `unknown API route`, stop
the old Studio process and start it again; static files update immediately, but
the API server does not hot-reload.

- `/` is the project studio: preview, verification gates, run history, session
  summary, assets, and evidence.
- `/assets` is the infinite Asset Canvas.

## Frontend architecture

The Studio UI is a React 19 single-page app built with Vite, served as static
files from `packages/studio/public/app/`.

```text
packages/studio/web/          Vite + React + TypeScript
  src/pages/MissionPage.tsx   左 Agent / 中 产物验证 / 右 项目上下文
  src/pages/AssetsPage.tsx    素材库 / 画布 / 检查器 + 生成 dock
  src/pages/SettingsPage.tsx  模型、生图、引擎、Agent 扩展、项目
  src/components/Topbar.tsx   三页共用的品牌 + 导航 + 语言切换
  src/components/AgentPanel.tsx  会话流、审批、候选、策略编辑
  src/api/                    类型化 API client 与 TanStack Query hooks
  src/i18n/                   与旧页面同源的 zh/en 字典（已内置）
  src/styles/app.css          布局层；颜色与组件样式仍来自 theme.css
```

- Server data goes through TanStack Query (`refetchInterval` replaces the
  hand-written polling loops); the Agent panel subscribes to
  `/api/agent/events` over SSE and falls back to 3s polling when EventSource is
  missing.
- Interactive primitives (tabs, dialogs, tooltips) come from Radix; the visual
  system is unchanged — `theme.css`, `styles.css`, `studio.css` are still served
  from `packages/studio/public/` and styled by the same tokens as before.
- The server maps `/`, `/assets`, `/settings`, and `/studio` to
  `app/index.html`; React Router decides which page renders. `/legacy*` now
  302-redirects to the matching route, so old bookmarks keep working.
- The previous multi-page implementation (7 files, ~6100 lines of vanilla JS)
  has been deleted; `packages/studio/public/` holds only the three shared CSS
  files and the built SPA.

Development loop (backend must be running for `/api` and the shared CSS):

```bash
node packages/cli/dist/index.js studio --path . --port 6399
cd packages/studio/web && corepack pnpm dev   # http://127.0.0.1:5173
```

`corepack pnpm build` at the repository root builds the SPA too; its output is
`packages/studio/public/app/`. `scripts/start.mjs` treats `packages/studio/web`
as a build input, so editing the frontend triggers a rebuild on the next launch.

The three shared stylesheets were pruned once the legacy pages were gone:
`theme.css`, `styles.css`, and `studio.css` went from 76,769 B to 38,754 B
(−49.5%) by dropping rules whose classes appear neither in `src/**` nor in the
rendered DOM. `scripts/prune-css.mjs` re-runs that analysis (dry-run by
default); it protects runtime-composed names such as `canvas-node-*` and the
status words. After pruning, all three pages rendered pixel-identically, and
every class present in the DOM still resolves to a rule in `app.css` or the
shared files.

Front-end tests live next to the code (`src/**/*.test.ts[x]`) and run in the
same `pnpm test` as the rest of the repo. Pure helpers are tested directly
(`lib/gates.ts`, `lib/agent-log.ts`); components and hooks use jsdom — the agent
feed test drives a fake `EventSource` to cover both the SSE path and the 3s
polling fallback, and the approval test asserts that "always allow" writes a
policy rule instead of just approving once.

## Visual system

The three Studio pages share `theme.css`: warm off-white surfaces, ink-black
primary actions, one low-saturation olive accent, sans-serif UI text, and mono
only for paths/code/logs. Neon gradients, glows, and multi-colour status panels
are intentionally absent. Status colour is used on dots, text, and small marks
only.

The top bar is identical on all three pages: brand, breadcrumb, the
`studio-nav` segmented switcher (任务 / 素材 / 设置, English MISSION / ASSETS /
SETTINGS), then page actions. The switcher markup lives in each page but is
asserted identical by `packages/studio/test/nav.test.ts`; only `aria-current`
differs. Its style is defined once in `theme.css` — `studio.css` must not
redefine `.studio-nav`. Labels come from `studio.mission`, `studio.assets`, and
`studio.settings` in `i18n.js`, and every page carries the `data-locale-toggle`
language button.

## Settings and projects

`/settings` configures the current workspace:

- Model provider/model/base URL/API key. The key is never returned by the API;
  leaving the field blank keeps the stored key.
- ComfyUI URL, a legacy single workflow file, and an optional workflow
  directory. Workflows are reloaded for new jobs after save.
- Agent extension paths: extra skills roots and MCP config files. Project-level
  `.claude/skills` / `.commandcode/skills` / `.mcp.json` are discovered
  automatically.
- Godot and Unity executable/editor paths.
- Every file/folder field has a **浏览…** button that opens the host OS picker
  through `POST /api/dialog`; the text remains editable for remote sessions.
  Skills and MCP paths are lists with add/remove controls instead of textareas.

Settings are stored under the workspace at
`.gamedream/studio/settings.json`. The workspace defaults to
`GAMEDREAM_WORKSPACE`, then the parent directory of the Studio project; pass
`dream studio --workspace <dir>` to choose it explicitly.

### 项目：新建与导入

这些在 **`/projects`**（顶部导航「项目」），不在设置页——新建/导入是每天开工的第一个动作，
不该埋在参数表里。设置页只留模型、ComfyUI、引擎路径、技能与 MCP。

列表 = 工作区下一层的项目 + 当前项目 + `projects.json` 里记着的导入项目，
判据只有一个：`detectEngine()` 认得出引擎。

**新建项目**接受四样东西：目录名、引擎（godot / unity / web）、目录（可选）、
游戏想法（可选）。

| 输入 | 行为 |
| --- | --- |
| Godot + 有想法 | 跑 `dream create`（真脚手架，走模型与模板） |
| Godot + 没想法 | 只写一个能打开的最小 `project.godot` + `.gamedream/engine.json` |
| Web | 写最小 `index.html` + 引擎声明，不假装有玩法 |
| Unity | **拒绝**：Unity 工程必须由 Unity Hub 生成，手写 `ProjectSettings` 只会得到一个打不开的假工程 |

目录留空 = `<项目根>/<目录名>`；填相对路径必须在工作区内；填绝对路径可以落在
任何位置（导入别人的工程时用得上）。

**项目根**（`settings.projects.root`，默认空 = 工作区）让工程和 Studio 的仓库不在一个地方：
配置跟着仓库走，工程堆在 `F:/test` 这种地方。设了之后新建项目默认落在那儿，
`GET /api/projects` 会同时扫工作区和项目根（返回里带 `projectsRoot` 说明扫的是哪），
导入过的路径仍然记在 `projects.json` 里。

**导入已有项目**走 `POST /api/projects/open { path, engine? }`：

- 目录里有 `project.godot` / `ProjectSettings/ProjectVersion.txt` / `index.html`
  就按它识别引擎，`engine` 字段可省略；
- 认不出来时返回 **409 + `needsEngine: true`**，前端提示"选个引擎再打开"；
  用户在界面指定引擎后，这个目录会被 `writeEngineMarker()` 写成
  `.gamedream/engine.json`，从此算该引擎的项目（空文件夹就是这么变成"可用工作位置"的）。

导入过的项目写进 `<workspace>/.gamedream/studio/projects.json`（最多 20 条），
所以工作区外的项目下次还在列表里。打开仍然是在同一个进程里起子实例（ephemeral 端口），
当前项目不受影响。

## 需求（request）

在 Studio 里，**一条需求是把产物串起来的那个 id**。之前 prompt 在 agent 批次里、
场景在 `game/scenes`、闸门在 runs、导出只剩一个目录名，四者互不相识，
所以页面只能按"产物类型"切。

记录存在 `<project>/game/requests/<id>.json`（`packages/studio/src/requests.ts`）：

```json
{
  "schema": 1,
  "id": "harbor-town",
  "title": "带城墙的港口镇",
  "prompt": "……",
  "status": "open | running | done | rejected",
  "scenes":  [{ "sceneId": "harbor-town", "at": "…", "pass": true, "buildings": 44 }],
  "batches": [{ "batchId": "…", "at": "…" }],
  "exports": [{ "dir": "game/scenes/harbor-town", "files": 12, "at": "…" }],
  "acceptance": ["闸门 3/3 通过", "截图不空白"],
  "constraints": ["不许改 CLI"]
}
```

链接是**追加**语义，重跑不覆盖历史；有批次之后 `open` 自动变 `running`，
但 `done` 只能人来标——闸门通过不等于需求验收通过。

挂接点（都在服务端，前端不用记）：

| 动作 | 挂到哪 |
| --- | --- |
| `POST /api/agent/start` 带 `requestId` | `batches` |
| `POST /api/scenes` 带 `requestId` | `scenes`（含 pass / 建筑数） |
| `POST /api/scenes/:id/export` | 反查所属需求，写 `exports` |

接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/requests` | 列表（带 stats） |
| POST | `/api/requests` | 建一条（`{title?, prompt, engine?}`） |
| GET | `/api/requests/:id` | 详情 + 场景摘要 |
| POST | `/api/requests/:id` | 改人写的那几栏（title/prompt/acceptance/constraints/notes） |
| POST | `/api/requests/:id/status` | 只改状态 |

空白行会被丢掉（`acceptance: ["闸门通过", "  "]` → 一条），因为验收标准是要人一条条看的。

**工作台**顶部那条「需求条」就是它的列表：选中一条，舞台只显示它产出的场景，
检查器显示状态 / 场景数 / 通过数 / 导出数，并提供「让 agent 执行」「用这句建场景」
「导出当前场景」「在场景页打开」「标记完成 / 拒绝」，以及「编辑」。

**场景页**接受 `?request=<id>`：只看这条需求产出的场景，页头显示筛选来源并可一键清除；
在筛选状态下建场景会自动挂回这条需求，不会丢上下文。

字段名与 `packages/core/src/request.ts` 的 `GameRequest` 对齐：那边是仓库级、
提交进 git、给 `dream develop` 用；这边是项目级、跟随场景、Studio 读写。
将来合并时不用改语义。

## Build bindings

Staging an asset writes `game/build-assets/bindings.json` alongside the
manifest. The first non-SFX audio becomes `bgm`, `sfx-*` assets stay in the
`sfx` list, and sprite names containing `player`/`hero` or `enemy`/`boss` map to
`player`/`enemy`. `animations` points at the generated index when present.

Web templates read the player binding and draw the image instead of the vector
fallback. Godot `SpriteService` applies the bound player/enemy texture before
content configs and prints `GAMEDREAM_SPRITE_BINDING_OK`. Unity templates copy
the same bindings into StreamingAssets and the shared `AssetBinding` replaces
the player square with the staged sprite.

Web projects use `dream web verify --visual` and write
`game/screenshots/screenshot.png`; Godot projects use `dream verify --visual`
and add the OpenAI vision review when the workspace has an API key. The visual
button records the result in the same run history as normal verification, so
the G6 status and screenshot are visible in Studio.

### Playtest

Web projects use `/play/` in an iframe. Godot projects with
`build/web/index.html` also use the iframe and embedded Web export; without a
Web export, Studio falls back to launching a native Godot window. Unity uses a
built player only.

### SFX

The Asset Canvas `SFX` chip generates a local procedural WAV without ComfyUI.
The prompt selects the type (`hit`, `pickup`, `ui`, `jump`, `laser`,
`explosion`, `footstep`) and the duration input accepts 0.1–3 seconds. Files are
indexed as generated audio assets like BGM, can be previewed, renamed, and
staged into the build. AI text-to-SFX remains a later backend option.

The studio scans the project for:

- `assets/`
- `game/assets/`
- `screenshots/`
- `modules/*/assets/`
- `docs/evidence/` images
- `.gamedream/studio/generated/`

Images (PNG, JPG, WebP, GIF, SVG) and audio (MP3, WAV, OGG, M4A) are indexed.
Canvas layout and build selections are stored in
`.gamedream/studio/canvas.json`. Display-name overrides are stored in
`.gamedream/studio/asset-names.json`; renaming an asset does not move its file
or change its id.

## Build selection

Selecting **Use in build** copies the asset to
`game/build-assets/studio/<name>-<id>.<ext>` and writes
`game/build-assets/manifest.json` with the original id, name, source, kind, MIME
type, and staged path. Unselecting removes only files listed by the previous
manifest. The composer preserves `game/build-assets/` on recompose, so staged
assets travel with the project; templates still need to reference them from
their content or sprite configuration.

## Generation

Generation uses a local ComfyUI server. Workflows come from a registry:

- project: `<project>/.gamedream/studio/workflows/*.json`
- workspace: `<workspace>/.gamedream/studio/workflows/*.json`
- legacy single file from `COMFYUI_WORKFLOW` / settings (`legacy-qwen`)
- built-in `builtin-bgm`

Each workflow file describes its name, description, kind (`image` or `audio`),
the ComfyUI graph, and bindings:

```json
{
  "name": "Qwen Image 2.1",
  "description": "Transparent sprites, props, and concept art",
  "kind": "image",
  "workflow": { "459:471": { "class_type": "...", "inputs": {} } },
  "bindings": {
    "prompt": [{ "node": "459:471", "input": "prompt" }],
    "seed": { "node": "459:458", "input": "seed" },
    "output": { "node": "461", "output": "images", "extension": ".png" },
    "transparent": {
      "promptSuffix": ", transparent background, alpha channel",
      "nodes": {},
      "output": { "node": "461", "output": "images" }
    }
  }
}
```

The Asset Canvas workflow selector lists valid descriptors. Project
descriptors override workspace descriptors with the same id. The legacy
single-file Qwen workflow remains a fallback and keeps its transparent
background-removal graph. Generated images and prompt/seed sidecars are written
to `.gamedream/studio/generated/` and appear in the asset library.

The **Batch** chip treats each non-empty prompt line as a separate image asset
and submits one job per line. Existing 1–4 variant counts remain available when
Batch is off.

Generation is asynchronous: the API returns one or more job ids and the UI polls
their progress. Up to four variants can be requested in one batch; each variant
gets its own seed, image, and metadata name. Jobs are in memory, so restarting
the server cancels the UI's view of an in-flight job.

The **Animate** chip generates 2–4 transparent keyframes with independent seeds
and creates an animation canvas node that plays the frames and can regenerate
the sequence from its prompt. Each frame is an ordinary PNG asset. **Pack
atlas** combines equal-sized frames into a horizontal transparent PNG with
`frameWidth`, `frameHeight`, `frameCount`, `fps`, and `loop` metadata; the atlas
is indexed as a normal asset and also written to
`game/build-assets/animations/` with a Web JSON descriptor, a Godot
`SpriteFrames` `.tres` resource, and an `index.json`. The Web survivor template
loads the first indexed atlas and animates the player; Godot discovers the first
generated `SpriteFrames` resource.

The **BGM** chip generates a 30-second MiniMax Music 3 track through ComfyUI.
The job is written to `.gamedream/studio/generated/<job-id>.mp3` with a JSON
sidecar, then indexed as an audio asset that can be previewed and added to the
build. The Web survivor template reads a selected audio asset from
`game/build-assets/manifest.json`, loops it, and binds the Music slider. The
Unity survivor loads the same manifest from `Assets/StreamingAssets` after
Studio mirrors the build assets, loops the first audio track, and logs
`UNITY_BGM_OK`. Local procedural SFX is available; AI text-to-SFX remains a
later backend option.

## Asset Agent

The Asset Canvas **素材 Agent** panel runs a dedicated tool-using loop over the
same model/provider settings. It can:

- `list_workflows`, `list_assets`
- `generate_asset` / `generate_batch` (image or audio)
- `pack_atlas`, `stage_asset`
- `save_workflow` into the project workflow directory
- `finish`

Runs are stored under `.gamedream/studio/asset-agent/<id>/` with
`run.json` and `events.jsonl`; the browser polls `/api/asset-agent/:id`. When a
run finishes, generated assets are indexed and automatically placed on the
canvas. The agent requires a configured model API key (the `fake` provider is
available for tests).

## Agent

The Studio Agent panel starts the same `dream develop` loop used by the CLI as a
child process. The child writes append-only JSONL events, and the browser
subscribes to `/api/agent/events` with Server-Sent Events. Each snapshot contains
the active/latest batch, candidates, transcript events, and approvals; polling
remains as a fallback when `EventSource` is unavailable. Snapshots carry an SSE
`id` and `retry: 1500`, so the browser reconnects with the last event id and the
server immediately sends a fresh full snapshot.

The CLI flags used by the Studio are:

- `--events-file <file>` writes `run/start`, session events, `permission/audit`,
  `tool/start`, `tool/end`, `approval/request`, `approval/decision`,
  `run/budget`, `run/reaped`, `run/end`, and `run/error`.
- `--approval-dir <dir>` exchanges approval request and decision JSON files.
  The studio writes a decision when the user clicks Allow or Deny.
- `--run-id <id>` attaches the batch/run id to every event.
- `--event-seq-start <n>` continues event sequencing when a persisted run is
  resumed.
- `--max-steps <n>` caps tool steps.
- `--max-tokens <n>` stops before another model call once total
  prompt + completion usage reaches the limit.
- `--max-prompt-tokens <n>` stops when cumulative prompt usage reaches the
  limit.
- `--max-cost <usd>` stops before the next model/tool action once the estimated
  prompt + cached + completion cost reaches the USD limit.

Each Agent batch is persisted under `.gamedream/studio/agent/<batch-id>/`.
Candidates run in separate `<candidate-N>/project` directories; applying a
candidate copies its generated top-level project files into the Studio root
while excluding `.gamedream`, `.env`, and build caches.

Starting a new batch while another is running queues it instead of rejecting the
request. The batch-level concurrency cap is one, so queued batches start FIFO
when the active batch finishes or is canceled. `/api/agent` returns `active`,
`queued`, and the persisted `batches` history; queued batches can be canceled
before they start. Candidate fan-out inside one batch still runs in parallel.

Canceling is not undoing. The child process is killed mid-flight, so the file it
was writing can be left half-way through a function. The manager therefore tracks
every `write_file` / `edit_file` / `patch` call from the run's event stream
(`tool/start` records the path, `tool/end` confirms it) and, right after a cancel,
re-checks the scripts that were written — using the same `checkScript` call as the
agent's `check_script` tool. The result lands on the run as `interrupted`
(`pass` / `fail` / `none` / `unknown`, plus `pendingWrites` for a write that never
finished) and on the event stream as `run/interrupted`. The chat outcome banner
prints it verbatim: "this round was stopped midway — the project may be left
half-finished" alone is not enough, the banner also says whether the scripts it
touched still parse and names the file that does not.

Approval policy is persisted at `.gamedream/studio/agent-policy.json`.
The Agent header's **Policy** button opens an editor listing the available Agent
tools with `allow` / `ask` / `deny` selectors and a default mode. It also manages
argument rules: a tool plus argument name and path prefix with a mode. The last
matching rule wins; paths outside the prefix fall back to the tool/default mode.
Changes are saved through `POST /api/agent/policy` and
`POST /api/agent/policy/rules`, and apply to future runs; a child process that
is already running keeps the policy it loaded. Every permission decision emits
`permission/audit` with tool, mode, source, rule, and allow/deny result.
`GET /api/agent/policy` also returns `availableTools` and `source`.

The approval card's **Always allow** action writes
`{ "tools": { "<tool>": "allow" } }` there and applies the current decision.
Future runs pass the file through `dream develop --permissions`; the server does
not inject the default `--ask-tool scaffold,mcp` once the policy file exists.

### Execution analysis

Every round is scored from the persisted facts alone (no model call, no project
writes): tool success rate, wasted-call breakdown (read budget, duplicate calls,
guessed paths, missing templates, script errors, ...), real vs toolchain-mirror
writes, first-change step, outcome distribution, and verification gates.

The stage's **Analysis** tab renders `GET /api/agent/metrics`; it can switch
between all rounds and the current request only. The same numbers are available
from the CLI, and the exit code is `4` when any high-severity finding exists:

```bash
gamedream report --path <project> [--request <id>] [--limit <n>] [--json]
```

Definitions, thresholds, the 2026-12-01 baseline, and the maintenance rules live
in `docs/design/agent-metrics.md`. When a metric changes, change it in
`packages/studio/src/agent-metrics.ts` first — the CLI, the HTTP route, and the
tab all read that one implementation.

### MCP and skills

`dream develop` and the Studio Agent support multiple MCP servers and multiple
skill roots:

- MCP configs: `--mcp-config` (comma-separated), project `.mcp.json` /
  `mcp.json` / `.commandcode/mcp.json` / `.claude/mcp.json`, workspace config,
  `~/.commandcode/mcp.json`, `~/.claude.json`, and `~/.claude/mcp.json`.
  Tools are named `server/tool`; the `mcp` tool accepts
  `{ server, name, arguments }` or a `server/tool` name.
- Skills: `--skills` (comma-separated), project `.claude/skills`,
  `.commandcode/skills`, and `skills/`, plus additional roots from Settings or
  `GAMEDREAM_SKILLS_DIRS`. `SKILL.md` layouts are compatible with Claude Code
  skills.
- Settings exposes both path lists; the Agent child receives them through
  environment variables/CLI args.

#### 本机当前接线（2026-11-29）

`.gamedream/studio/settings.json` 是本地文件（`.gamedream/` 已 gitignore），
设了两处：

| 字段 | 值 | 作用 |
| --- | --- | --- |
| `agent.skillsDirs` | `F:/game-dream/skills`、`C:/Users/32113/.workbuddy/skills` | 前者是本仓库的 5 个技能（gdscript / godot-gdscript-patterns / godot-ui / game-feel / survivor-demo），后者是用户级 7 个（superpowers-skill、game-designer、design-ui-ux-game、game-ui-ux-to-engine、comfyui-local-qwen、ui-ux-pro-max、luoke-daily-assistant）。合计 12 个，`dream develop --skills` 会把它们列进提示词，模型按需 `read_skill`。 |
| `agent.mcpConfigs` | `F:/game-dream/.mcp.json` | MiniMax MCP，暴露 `MiniMax/web_search` 与 `MiniMax/understand_image`。 |

**设置是按工作区存的**，工作区默认是"项目目录的父目录"。所以从 `dist/cn-auto` 打开 Studio，它读的是 `dist/.gamedream/studio/settings.json`，仓库根那份根本不参与——表现就是"技能和 MCP 又是空的"。
把仓库放在盘符根下（`F:\game-dream`）时父目录是 `F:\`，更糟：设置会写进 `F:\.gamedream`，
设置页看起来永远是空的。现在父目录是盘符根（或 `/`）时退回项目目录自己，
设置页也直接显示当前生效的 `settingsFile` 路径。

**一个工作区只跑一个实例**。启动时把 `{pid, port, url, projectDir, workspaceDir}` 写进
`<workspace>/.gamedream/studio/server.json`；`dream studio` 启动前从项目目录往上找这把锁，
命中就把地址打出来直接退出。要并行开第二个必须显式 `--new`。打开项目走的是同进程的
子实例（`port: 0`，不写锁），所以点几次项目都不会多出进程。

多开会出什么事：同一个项目被两个进程同时改、设置写进两份文件、agent 的预览刷新到另一个端口。
这些都是调试期才会犯的错，所以用锁挡住，而不是靠自觉。

**MiniMax MCP 怎么来的**：`uvx minimax-coding-plan-mcp` 走 stdio，配置形状与 Claude Code 一致：

```json
{
  "mcpServers": {
    "MiniMax": {
      "command": "uvx",
      "args": ["minimax-coding-plan-mcp"],
      "env": { "MINIMAX_API_KEY": "<key>", "MINIMAX_API_HOST": "https://api.minimax.cn" }
    }
  }
}
```

- `.mcp.json` **含密钥，已 gitignore**；仓库里只有 `.mcp.json.example`。
- 工作区的 `.mcp.json` 会被 `dream develop` 自动发现，所以不写 Settings 也能用；
  写进 Settings 只是让设置页如实显示。
- 每次 `develop` 起来会 spawn 一次 `uvx`（首次会拉包），冷启动多几秒。
- MCP 调用默认要审批（`--ask-tool mcp`）；在工作区授权面板点 **Always allow** 之后
  会写 `permissions.json`，后续不再问。

验证（不花模型 token，只打 MCP）：

```bash
node -e "
const { McpRegistry } = require('./packages/cli/dist/commands/mcp.js');
McpRegistry.connect(['F:/game-dream/.mcp.json'], ['MiniMax']).then(async (r) => {
  console.log(r.tools.map((t) => t.qualifiedName));
  const out = await r.call({ server: 'MiniMax', name: 'web_search', args: { query: 'Godot 4.4 TileMapLayer terrain' } });
  console.log('chars', out.length);
  r.close();
});
"
```

The Studio Agent panel accepts a maximum step count, optional token budget, and
optional USD budget before starting a run. When provider-reported usage reaches
a limit, the CLI emits `run/budget`, stops before the next tool/model action,
and the run is marked **budget-exceeded** rather than finished. Cost pricing
comes from the built-in model table or `GAMEDREAM_PRICE_PROMPT_PER_MTOK`,
`GAMEDREAM_PRICE_COMPLETION_PER_MTOK`, and `GAMEDREAM_PRICE_CACHED_PER_MTOK`;
unknown pricing fails explicitly when a cost budget is requested. Finished runs
show model calls, total tokens, cache-hit percentage, and estimated cost.

If the Studio server restarts while a run is active, it loads the persisted
batch, expires any old pending approvals, and starts the interrupted run again
with `dream develop --resume`. Before resuming, persisted child PIDs are checked;
if the process still exists and its command line contains the run id, its process
tree is killed. A reused PID whose command line does not match is never killed.
The event sequence continues rather than restarting at one.

The Agent panel shows a batch history strip with status and prompt. Selecting an
entry switches the transcript/candidates to that batch; **Clear finished** deletes
only terminal batches and their directories. Failed, canceled, and
budget-exceeded batches expose **Retry**, which starts a new batch with the same
options and a `retryOf` link while preserving the old batch/events.

## Playtest

The Studio preview has a **Play** action:

- For a generated Web project (`index.html` present), the build is served from
  `/play/` in the center pane iframe. HTML gets an injected `<base href="/play/">`;
  root-absolute `src`/`href` attributes and CSS `url()`/`@import` paths are
  rewritten under `/play/` so single-page builds do not fall back to the Studio
  routes.
- For a Godot project, the server launches the configured `GODOT_BIN` (or
  `godot`/`godot4`) in a separate window and tracks the process for Stop.
- For a Unity project, the server looks for a built player under
  `Builds/Windows/*.exe` (or `Builds`/`Build`) and launches it in a separate
  window. If no player is built, the API returns 503 instead of pretending it
  can play the project.
- If no playable Web/Godot build is detected, the API returns 400 rather than
  opening an empty frame.

The playtest endpoint is local-only and inherits the Studio server's local
binding.

## HTTP API

| Route | Purpose |
|---|---|
| `GET /api/state` | Project, assets, canvas, ComfyUI status, workflows |
| `GET /api/settings` | Workspace settings with the API key redacted |
| `POST /api/settings` | Persist model/image/engine/agent-extension settings and apply them |
| `POST /api/dialog` | Open a local native file/folder picker and return `{ path }` |
| `GET /api/projects` | List detected projects under the workspace |
| `POST /api/projects` | Create a project via `dream create` |
| `POST /api/projects/open` | Start/open a project Studio on a new local port |
| `GET /api/project` | Build metadata, screenshot, verification runs, session |
| `GET /api/project/screenshot?file=...` | Serve the latest build screenshot |
| `POST /api/verify` | Spawn `dream verify` and record a durable run |
| `POST /api/upload` | Import a base64 image/audio file into `assets/uploads/` |
| `GET /api/assets/:id/raw` | Serve an indexed asset |
| `POST /api/assets/:id/use` | Mark/unmark an asset for the build (`{ "value": true }`) |
| `POST /api/assets/:id/rename` | Set a display name without changing the asset id or file |
| `PUT /api/canvas` | Persist canvas nodes and build selection |
| `POST /api/animation/atlas` | Pack PNG frames into an atlas + Web/Godot descriptors |
| `POST /api/generate` | Start image/animation/BGM jobs; accepts `workflowId` |
| `GET /api/jobs/:id` | Poll a generation job |
| `GET /api/workflows` | List workflow descriptors and default image/audio ids |
| `GET /api/asset-agent` | List asset-agent runs |
| `GET /api/asset-agent/:id` | Read one run with events |
| `POST /api/asset-agent/start` | Start the asset agent with `{ prompt }` |
| `POST /api/asset-agent/:id/cancel` | Cancel a running asset agent |
| `GET /api/agent` | Active, queued, and historical Agent batches |
| `GET /api/agent/policy` | Read the Studio approval policy, available tools, and source path |
| `POST /api/agent/policy` | Persist a tool mode (`allow`, `ask`, or `deny`) or the default mode |
| `POST /api/agent/policy/rules` | Append an argument/path-prefix approval rule |
| `DELETE /api/agent/policy/rules/:index` | Delete an approval rule |
| `GET /api/agent/metrics?request=&limit=` | Agent execution metrics (tool success rate, wasted calls, outcomes, gates) + findings |
| `GET /api/agent/events` | Server-Sent Events snapshots of Agent state |
| `POST /api/agent/start` | Start `dream develop` with 1–3 candidates and approval events |
| `POST /api/agent/batches/:id/cancel` | Stop the running Agent children |
| `POST /api/agent/batches/:id/retry` | Retry failed/canceled/budget-exceeded as a linked new batch |
| `DELETE /api/agent/batches/:id` | Delete a terminal batch and its files |
| `DELETE /api/agent/batches/clear` | Delete all terminal batches |
| `POST /api/agent/batches/:id/runs/:runId/approval` | Allow or deny a pending tool approval |
| `GET /api/agent/batches/:id/candidates/:runId/diff` | Compare a candidate with the Studio project |
| `POST /api/agent/batches/:id/apply` | Back up touched files and copy a finished candidate into the Studio project |
| `POST /api/agent/batches/:id/rollback` | Restore the files replaced by the last candidate apply |
| `GET /api/playtest/capabilities` | Detect Web/Godot/Unity playtest availability |
| `POST /api/playtest/start` | Serve a Web iframe, an embedded Godot Web export, or launch a native Godot/Unity window |
| `POST /api/playtest/stop` | Stop the launched playtest process |
| `POST /api/playtest/visual` | Capture the playtest/build screen, run the engine-appropriate G6 check, and append a run |
| `GET /play/` | Serve the generated Web build for the Studio playtest frame; nested `/play/<dir>/` serves its `index.html` |
| `GET /api/health` | ComfyUI and workflow health |

Verification uses the same CLI entry that launched `dream studio` (or
`GAMEDREAM_CLI`). Set `GODOT_BIN` to a console executable for G2/G3.

The server binds to `127.0.0.1` by default and has no authentication. Do not
expose it on a public interface.

## Current limits

- One image per generation job; request up to four jobs per batch for variants.
- Studio settings are workspace-local and the API key is stored in plaintext in
  `.gamedream/studio/settings.json`; the server remains localhost-only.
- Project create uses the CLI `create` flow (automatic template/engine choice),
  not an arbitrary engine upload; opening a project starts another local Studio
  process inside the same server process.
- Build selection stages assets under `game/build-assets/` and writes
  `bindings.json`; it does not rewrite user-edited content sprite configs.
- Generated jobs are not resumed after a server restart. Asset-agent runs are
  marked failed on restart; they are not resumed.
- Workflow descriptors are validated on read; invalid files appear in
  `/api/workflows` with `valid: false` and are not selectable.
- Batch mode creates one image asset per prompt line; it does not batch audio,
  animation, or SFX.
- Multiple MCP servers are discovered and namespaced, but a failing server is
  skipped with an entry in the registry errors; it does not block healthy
  servers. MCP transport is stdio (`command`/`args`); HTTP/SSE-only configs are
  skipped.
- Native file/folder pickers only work when the browser and Studio server are
  on the same machine; remote/LAN sessions receive a 403 and keep the manual
  path field. Linux needs `zenity` or `kdialog`.
- Agent children are resumed with `--resume` after a Studio restart. Persisted
  PIDs are verified against the run id before a stale process tree is reaped; a
  reused PID with a non-matching command line is left alone.
- Agent UI uses SSE snapshots with HTTP polling as a fallback.
- Agent batches are capped at one active batch; additional submissions queue in
  memory and as persisted `batch.json` records. Candidate fan-out inside one
  batch is not capped separately.
- Token/cost budgets are enforced only when the provider reports usage and
  pricing is known. Unknown pricing with a cost cap fails explicitly instead of
  pretending the budget was enforced. Pricing is table/env based, not a live
  billing feed.
- “Always allow” and the Policy editor write policy for future runs; neither
  retroactively changes the permission gate already loaded by the current child
  process.
- Policy rules are tool + argument + path-prefix scoped; there is no glob or
  arbitrary expression language.
- Candidate apply backs up only the top-level files it will touch; rollback
  removes/replaces those entries, not unrelated project files.
- Web playtest rewrites HTML/CSS asset paths and injects a base path plus a
  runtime shim for `fetch`, `XMLHttpRequest`, `URL`, image/media/script/link
  `src`/`href`, and nested `/play/<dir>/` pages. Root-absolute paths built in
  JavaScript resolve under the playtest prefix.
- Studio write APIs reject cross-site requests (`Sec-Fetch-Site: cross-site` or
  a mismatched `Origin`) and require JSON bodies. `/play/` refuses dotfiles,
  `..`, and `node_modules`; the screenshot route only serves image files.
  Generated Web games still share the Studio origin, so playtest code can reach
  Studio APIs; moving `/play/` to a separate origin is a follow-up.
- Godot playtest requires a local display and a 4.x `GODOT_BIN`. Unity playtest
  requires a built player; it does not build Unity from the Studio server.
- Animation generation produces a 2–4 frame keyframe sequence with playback,
  regeneration, horizontal PNG atlas packing, and Web/Godot descriptors plus
  automatic template discovery. There is no AnimateDiff node or per-frame
  scaling.
- BGM generation is a fixed 30-second UI mode. SFX generation is a local
  procedural 0.1–3 second WAV mode; AI text-to-SFX is not implemented yet.

## 计划（todo_write）：先拆步骤再动手

`dream develop` / `dream request run` 跑的是 plan-execute，而不是"一次回复写完整个功能"。

- **工具 `todo_write`**（`packages/agent/src/harness/plan.ts`）：模型先把需求拆成 3–8 步，
  每步一个子系统，写进清单；每完成一步回来勾掉。同时只有一个 `active`。
- **落盘**：`<project>/.gamedream/plan.json`，按需求文本的 hash 区分。同一条需求重跑会
  读出剩下的步骤接着做，换一条需求就重新拆（不会拿旧清单把人卡死）。
- **闸门（四道，都是硬拦）**：
  1. `canFinish()` 要求「闸门通过 + 这一轮改过文件 + 计划项全部 done」；
  2. **没有计划不许写**：`scaffold/compose/write_file/edit_file/patch` 在 `todo_write` 为空时一律拒绝；
  3. **同一工具连续失败两次不许原样重试**：必须先 `todo_write` 改计划（拆小/换做法），
     计划签名变了才解闸；
  4. **finish 要逐条给验收证据**：需求里的每条验收标准都要在
     `finish {acceptance:[{item,evidence}]}` 里对上，缺项或证据为空直接拒绝。

  5. **finish 前必须看过自己的 diff**：每次写文件前留快照，`review_diff` 给出
     逐文件的 `+加 -删` 与改动样例；最后一次改动之后没有 `review_diff` 就拒绝收工。

运行时的验收只认 `run_game`：它 `--headless --quit-after N` 跑一次，返回 exit code、
去重排序后的 `GAMEDREAM_*` 标记和 stdout 尾部。以前的 agent 拿不到运行时输出，
只能反复读日志猜"标记到底打没打出来"。
- **提醒**：第 3 步还没有计划，就插一句要求先拆步骤；连续读 24 步不动手，读工具直接拒绝。

这么做是因为实测：一口气实现「计时器 + Boss + 境界 + HUD」时，模型会在一次回复里想完整套，
输出预算烧在思考上、正文与工具调用都吐不出来；拆成清单后每步都小到能落笔。

## 截一张真实渲染（看布局用）

```bash
pnpm shot http://127.0.0.1:52434/ tmp/ui.png --wait ".rail-list" --delay 800
```

`scripts/shot.mjs` 用 Playwright 的 Chromium，`--wait` 等某个选择器出现再截，`--size WxH`、`--full` 可选。

三个坑已经踩过，不要再回去用 `chrome --headless --screenshot`：
1. 必须给 `--user-data-dir`，否则会撞到正在运行的 Chrome 配置目录，直接失败；
2. `--virtual-time-budget` 在这台机器上会让进程卡住被 SIGTERM；
3. 它不等 SPA 渲染，React 刚挂载就截，图是空的。

首次安装浏览器要带代理（下载走 CDN）：

```bash
HTTP_PROXY=http://127.0.0.1:7897 HTTPS_PROXY=http://127.0.0.1:7897 npx playwright install chromium
```

## 美术素材进工程

游戏工程要贴图，就得能把素材库里的文件带进来。两个工具（`--art-dir <库根>` 开启）：

| 工具 | 作用 |
| --- | --- |
| `list_art` | 列出库里的图片（绝对路径 + 字节数），可限定子目录 |
| `import_art` | 把库里一个文件复制进工程：`{"from":"<库内绝对路径>","to":"assets/xxx.png"}` |

两个都只允许在 `--art-dir` 之内活动，避免 agent 拿这个口子读全盘。
`import_art` 算写操作：受"先有计划再改文件"的闸约束，也会出现在 `review_diff` 的批量步骤里。

裁切不做工具：引擎里用 `AtlasTexture` 的 `region` 引用图集里的格子即可，
这也符合"切片坐标由索引给、不由人写死"的约定——`dream scene assets index` 产出的
index JSON 里有每张图的 sprite 矩形和标签，agent 直接读它。
