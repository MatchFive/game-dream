# GameDream 后续开发路线图

> 基线：`master`（2026-11-21，A1 完成后）  
> 范围：CLI、Agent runtime、Studio、引擎适配、资产管线、模板内容与发布验证  
> 状态标记：**Done** / **Next** / **Backlog** / **Blocked**

## 1. 当前基线

以下能力已经实现并有测试或审计证据，不再作为待做项重复规划。

| 领域 | 已完成 |
|---|---|
| Agent runtime | 结构化事件、工具轨迹、审批、候选 A/B/C、`--resume`、持久化 batch、服务重启自动恢复、SSE 推送、token 硬预算停止、批次队列 |
| Studio Agent | 实时会话、流式 chunk、审批卡、Always allow 策略、候选 diff、应用前备份、回滚、最大步数、token 预算、usage 展示、排队/取消排队、按工具审批编辑器 |
| Studio 项目页 | 构建截图、G1–G3 闸门、验证运行历史、素材/证据/会话摘要 |
| Studio 配置/项目 | workspace 模型/生图/引擎设置、密钥不回显、项目列表/创建、独立子 Studio 打开 |
| Asset Canvas | 无限画布、真实素材索引、上传、Inspector、构建选择、真实 ComfyUI 1–4 变体生成、透明 PNG、2–4 帧动画序列、PNG 图集 |
| Playtest | Web `/play/` iframe、Godot 外部窗口启动/停止、能力探测 |
| CI | MCP fixture smoke、真实 Godot 4.4.1 runtime smoke、Windows `test-windows` job（含中文路径冒烟）、typecheck/build/full tests |
| 文件复制 | 统一 `copyPath`，不受 Windows 非 ASCII 路径影响（`fs.cpSync` 会 ENOENT 或段错误） |
| UI | 中文默认、中英切换、桌面/移动布局 |

当前验证基线：

- `pnpm typecheck` / `pnpm build`：exit `0`
- 全量测试：**773 passed / 15 skipped**
- Agent focused tests：**20 passed**
- 真实 Godot runtime：`G1=pass`、`G2=pass`、`G3=pass`、`engine=present`
- 真实 Unity 6000.6.9f1：EditorVerifier、Windows build、runtime smoke、截图、BGM smoke **4/4 pass**
- Agent smoke：`finished=true`、`score=1400`、`AGENT_APPROVAL_FLOW_OK=1`

证据位置：

- `docs/evidence/agent-loop/`
- `docs/evidence/runtime/godot-runtime.log`
- `docs/evidence/windows-paths/`
- `docs/studio.md`
- `docs/ci.md`

## 2. 开发原则

1. **先闭环，再扩展**：优先完成能被执行、验证、回滚的链路。
2. **真实验证优先**：不以静态 mock 或“看起来能跑”代替 engine/runtime gate。
3. **失败可见**：Agent 和验证失败必须显式失败，不伪造 pass。
4. **可回滚**：涉及项目文件写入的自动化必须有备份、diff 或恢复路径。
5. **本地优先**：Studio 默认只绑定 localhost；远端部署前必须补鉴权。
6. **复用优先**：共享 runtime、adapter、模板和测试夹具，避免每个模板重复生成。

## 3. 路线图总览

| 阶段 | 目标 | 主要产出 | 状态 |
|---|---|---|---|
| M0 | 跨平台正确性 | 统一复制实现、Windows CI job、中文路径回归 | Done |
| M1 | Agent 运行生产化 | 硬预算、费用预算、队列、策略编辑/参数规则、崩溃回收、历史、重试 | Done |
| M2 | 验证与试玩闭环 | 真实 playtest、Unity runtime、G6 集成 | Done |
| M3 | 资产管线完整化 | 动画序列、音频 UI、SFX、构建素材落地 | In progress |
| M4 | 游戏内容深度 | survivor/roguelike/模板内容提升 | Backlog |
| M5 | 平台扩展 | Unity/Unreal/3D/协作 | Backlog |

## 4. P0 · Agent 运行生产化

| ID | 事项 | 当前缺口 | 验收标准 | 状态 |
|---|---|---|---|---|
| A1 | Token 硬预算 | 已实现总 token 和 prompt token 停止；provider 不返回 usage 时无法约束 | 达预算前停止、`run/budget` 事件、`budget-exceeded` 状态、CLI/Studio 测试 | Done |
| A1b | 费用/金额预算 | 已支持模型价格表/环境覆盖、`--max-cost`、成本停止与 usage 展示；未知价格显式失败 | 按价格估算成本，达到预算前停止；未知价格显式标记 | Done |
| A2 | Agent 队列与并发 | 已支持 FIFO 批次队列、取消排队、自动接续；批级别并发上限为 1 | 连续提交不阻塞、queued 状态进入 SSE/UI、取消队列、当前批次结束后自动启动下一项 | Done |
| A3 | 审批策略编辑器 | 已支持按工具和默认模式的 allow/ask/deny 编辑、来源展示 | 可按工具编辑、保存到 policy 文件、来源可见、未来 run 生效 | Done |
| A3b | 参数级审批规则 | 已支持工具 + arg + path prefix 匹配；最后匹配规则优先；越界回退到工具/默认；`permission/audit` 事件 | 参数/路径规则、越界 ask/deny、审计记录 | Done |
| A4 | 硬崩溃子进程回收 | 已持久化 PID，重启时校验命令行包含 run id 后再 tree-kill；不匹配的 PID 不杀 | 安全回收 stale child，PID 复用不误杀 | Done |
| A5 | 运行历史 UI | 已显示历史批次、切换查看、清理已结束批次 | 历史列表、切换查看、清理旧 batch | Done |
| A6 | Agent 失败重试 | 已支持 failed/canceled/budget-exceeded 批次重试，新批次带 `retryOf`，旧批次与事件保留 | 失败后重试、保留旧事件、明确新 generation | Done |

### A1 预算语义

- `maxSteps` 限制工具/模型步数，不限制成本。
- `maxTokens` 在累计 `prompt + completion` 达到上限后、下一次工具/模型动作前停止。
- `maxPromptTokens` 在累计 prompt token 达到上限后停止。
- `maxCostUsd` 按 prompt/cached/completion 单价估算美元，达到上限后停止；价格来自模型表或 `GAMEDREAM_PRICE_*_PER_MTOK` 覆盖。
- 未知价格时设置费用预算会显式失败，不用 0 成本假装预算生效。
- 触发时写入 `run/budget`，报告 `budgetExceeded`，Studio 状态为 `budget-exceeded`。
- 不把未返回 usage 的 provider 当作“预算已生效”。

## 5. P0 · 验证与试玩

| ID | 事项 | 当前缺口 | 验收标准 | 状态 |
|---|---|---|---|---|
| V1 | Unity runtime/playtest | 真实 Unity 6000.6.9f1 已通过 EditorVerifier、build、smoke、截图；Studio 可启动已构建 player | 真实 build/runtime/screenshot，Studio 有构建时才播放 | Done |
| V1b | Unity runtime CI | 已加可选 `unity-runtime` self-hosted job；仓库变量缺失时 skip | 可选 self-hosted job，缺 Unity 时明确 skip | Done |
| V2 | Godot 内嵌试玩 | 已支持 `build/web/index.html` 存在时用 `/play/` iframe 内嵌；无 Web export 时回退独立窗口 | 可行时提供内嵌/自动关闭和运行日志回传 | Done |
| V3 | Web 绝对路径兼容 | 已注入 `/play/` base 并重写 HTML/CSS 根路径；JS 动态路径由 V3b runtime shim 处理 | HTML/CSS 绝对资源正确加载；相对路径构建不受影响；测试覆盖 | Done |
| V3b | JS 动态 URL 兼容 | 已注入 runtime shim：`fetch`/`XMLHttpRequest`/`URL`/图片/媒体/script/link 根路径按 `/play/` base 改写；嵌套 `/play/<dir>/` 也已支持 | 提供受限 runtime shim 或项目 base URL 注入；不破坏第三方脚本 | Done |
| V4 | G6 视觉门集成 | 已加 `/api/playtest/visual` 与 Studio 截图评审按钮：Web 走 browser screenshot，Godot 走 `verify --visual`（有 key 时 openai vision），结果写入同一 run 历史 | Playtest 前后可触发截图/VLM 评审并记录 | Done |
| V5 | 真实 MCP 回归 | 已由 `godot-mcp` CI job 跑真实 server；场景节点校验 + artifact | CI 或专用 runner 跑真实 MCP 场景操作 | Done |

### V1 依赖

- Unity 许可证与 batchmode 环境。
- 如果 GitHub runner 无法稳定获得 Unity，则提供 self-hosted runner 配置和可选 job，不把不可执行 job 伪装成必过。

## 6. P0 · 资产管线

| ID | 事项 | 当前缺口 | 验收标准 | 状态 |
|---|---|---|---|---|
| AS1 | 动画关键帧序列 | 已支持 2–4 帧透明关键帧、动画节点播放/重生成；图集见 AS1b | 生成序列、节点预览、可重生成 | Done |
| AS1b | 动画图集 | 已支持 2–8 个同尺寸 PNG 横向打包、透明通道、frame/FPS/loop 元数据 | 图集文件、元数据、素材索引 | Done |
| AS1c | 引擎动画描述 | 已生成 Web JSON 与 Godot SpriteFrames `.tres`，并写入 `game/build-assets/animations/` | 图集、frame 元数据、引擎描述文件 | Done |
| AS1d | Web 模板动画接入 | Web survivor 自动读取 animations/index.json 并播放首个图集；Godot 未接 | Web 自动发现/播放 | Done |
| AS1e | Godot 模板动画接入 | 已支持扫描 `game/build-assets/animations/*.tres` 并优先加载首个 `SpriteFrames`；真实 Godot e2e 通过，打印 `GAMEDREAM_ANIMATION_OK` | 模板自动发现并播放动画资源 | Done |
| AS2 | Asset Canvas BGM 生成 | 已支持 30 秒 MiniMax BGM、任务轮询、mp3/sidecar、素材索引/试听、重命名；SFX 未做 | UI 内生成、显示进度、试听、重命名、加入构建 | Done |
| AS2b | 音频 SFX | 已支持 Studio 本地程序化 WAV（0.1–3 秒、提示词选类型、自动索引/预览/入构建）；AI 文本 SFX 见 AS3 | 自定义时长、SFX 生成 | Done |
| AS3 | AI SFX | 本机 ComfyUI 只有 MiniMax Music 3（音乐模型），无 Stable Audio checkpoint；`MireloVideoToSFX` 需要视频+云鉴权 | 程序化合成已加固（4ms/20ms 淡入淡出、去直流、−1dBFS 归一化、sidecar 标 `engine: procedural`）；接入路径与绑定写法已写进 `docs/comfyui-audio-animation.md`，等 checkpoint 落地即可接入 | Blocked |
| AS4 | BGM 模板覆盖 | Web/Unity survivor 及其余 Web/Unity 模板均已接入 staged BGM；音量滑杆仅 Web/部分模板 | Web/Unity survivor 统一接入 | Done |
| AS4b | Unity BGM 接入 | 已同步到 StreamingAssets，真实 Unity player smoke 打出 `UNITY_BGM_OK` | StreamingAssets 打包与音量/循环 | Done |
| AS4c | 其他模板 BGM | 5 个 Web 模板接入 staged BGM；Unity 6 个模板通过共享 `BgmPlayer` 接入并真实 smoke 打印 `UNITY_BGM_OK`；暂停/独立音量仍简化 | 按模板接入音量/循环与暂停 | Done |
| AS5 | Build selection 落地 | 已把选择素材复制到 `game/build-assets/` 并写 manifest；compose 保留；AS5b 进一步生成模板绑定 | 选择会物理进入项目、取消会移除托管副本、compose 后仍保留 | Done |
| AS5b | 素材自动绑定模板 | 已生成 `game/build-assets/bindings.json`（bgm/sfx/player/enemy/animations）；Web 模板绘制 player，Godot 优先应用 player/enemy 绑定，Unity 通过共享 `AssetBinding` 替换 player；三者均有真实/单元验证 | 按素材类型生成引用配置或提供可视化绑定 | Done |
| AS6 | 3D 资产 | glTF/LOD/骨骼/贴图管线未实现 | 导入/预览/引用/打包最小闭环 | Backlog |

动画路线参考 `docs/comfyui-audio-animation.md`：优先透明关键帧和 atlas；AnimateDiff 需要额外安装节点和 motion module，不能假定已有。

| ID | 事项 | 验收标准 | 状态 |
|---|---|---|---|
| AS39 | 空转治理：读预算改为**只警告不拦截**（内容照给）；新增停滞早停（`stalled`＝连续 30 步无**新信息**；`no-write`＝连续 80 步无写入）；`todo_write` 不再重置计数（现场靠它刷了 21 次预算）；`turn/end` / `report` 带 `stopReason`。**12-02 修正**：首版按「30 步无写入」判定，误杀了分页读 3482 行文件的正常探索（实测该轮 30 步 `maxIdle=1`、43 个不同结果） | 连续 12 步读不同文件全部返回内容且第 10 步起带 `[warning]`；连续多步只读不写 → `stalled=true`；读+todo+读 仍累加 | Done |
| AS40 | 路径与镜像：`read_file`/`edit_file` 的 `not a file` 带**最近候选路径**（镜像前缀自动换真身）；写工具**拒绝** `.gamedream/modules`、`.gamedream/templates` 并给出 `modules/<id>/` 真实路径；`scaffold` noop 顺手从 skill kit 补回缺失镜像（compose 不再永久 ENOENT）；`compose` 缺镜像时给可操作报错 | 读镜像路径能拿到真身；镜像写入被拒且文件确实未创建；镜像缺失时 scaffold 后 compose 可用 | Done |
| AS41 | 上下文与重跑：`compact` 从 events 合成**工作日志**（改过哪些文件 +a −b、最近 gate、当前计划）；`retry` 用 `previousRoundHandoff` 把上一轮改动与停止原因写进 prompt，并要求优先改已有文件；收工提醒由"只发一次"改为按间隔重提（实测 8 轮闸门全过却只调 3 次 finish） | 压缩后仍能看到已改文件与计划；重跑 prompt 含上一轮文件清单；长轮次出现 ≥2 次 finish 提醒 | Done |
| AS42 | 执行分析体系：`packages/studio/src/agent-metrics.ts` 汇总工具成功率、空转分类、有效 vs 镜像写入、首改步数、结局、闸门，输出按严重度排序的诊断；入口 `gamedream report`（`--request/--limit/--json`，high 项退出码 4）、`GET /api/agent/metrics`、舞台「分析」页签；同时修 `SessionTranscript.changes`（流水截断导致 8 个文件报成 1 个） | 三处入口同一套口径；报告能复算出基线数字；截断不影响统计并显式标注 | Done |
| AS43 | 交付纪律：抽出 `decideFinish()` 纯函数——闸门全过 + 改过文件即可 `finish`，未勾计划**只提示不拦**（未勾项写进 finish 输出，免得在总结里假装做完）；只剩一条硬闸：一项计划都没有说明还没想清楚，仍拦 | `finish-decision.test.ts` 5 条：全勾/未勾都能收工且回报未勾项、无计划拦、未改文件拦、未验证拦 | Done |
| AS44 | 写坏回滚：`write_file` 写完 `.gd` 立即 `--check-only`，不通过就恢复旧内容（新文件则删除）并回具体报错，让失败只损失这一笔写入 | `write-rollback.test.ts` 3 条：旧内容恢复、新文件删除、通过时保留 | Done |
| AS45 | 工具按项目状态裁剪：`selectTools()` 统一决定递哪些工具——kit 镜像缺失时不递 `compose`（系统提示同步），未连 MCP 时不递 `mcp` | `tool-selection.test.ts` 3 条：镜像缺失无 compose、补回后恢复、mcp 跟随连接状态 | Done |
| AS46 | 项目地图重写：原来按字母序取前 120 个条目，`assets/` 一展开就吃满预算、`modules/` 进不来（首改平均 27 步）。改成结构优先：顶层 → 模块（`system.*` 优先）与入口文件（标 `(start)`）→ `game/` 与已有场景 id → 建议起点，约 10 行（每模块一行） | `project-map.test.ts` 2 条：含入口与场景 id、不含资产、空工程不崩；效果待下一批真实运行复测（目标首改 ≤12 步） | Done |
| AS47 | 上下文组织：补 `grep`、`glob`（正则/字面量、glob、上下文行、跳过构建产物）与 `outline`（类型/信号/函数 + 行号，const/var 折叠）；`read_file` 默认 800 行且自带 36KB 预算保证 footer 存活；单文件 600 行预算在写入与 review_diff 处提示（不设闸门，避免已超长工程永远过不了 verify）；系统提示改为「先 grep/outline 再精读」 | `search-tools.test.ts` 10 条 + `script-budget.test.ts` 5 条 + `read-page.test.ts` 2 条；文档 `docs/design/agent-context.md`（含"为什么暂不上 embedding"的触发条件） | Done |
| AS48 | 首条消息 bug：`session` 自己拼了个精简 prompt（只有需求+目录），而 loop 里带**项目地图/已有标记/续接计划**的 `initialUser` 被 `options.session ?? ...` 短路——模型从头到尾没见过地图，AS46 一直是空转的。改为 session 与 loop 共用同一个字符串；plan 段因创建顺序改为 `appendUser` 补发 | `develop.test.ts` 断言首条 user 消息含 `Project map` 与 `GAMEDREAM_*` 标记 | Done |
| AS49 | 写坏防护补全：`edit_file` 也会校验 `.gd` 并在失败时回滚（此前只有 `write_file`）；研究硬闸（25 步无写入拒读、连拒 5 次、写入后阈值收紧 5 步） | `write-rollback.test.ts` 2 条 + `harness-loop.test.ts` research block | Done |
| AS50 | 研究硬闸判据细化：**定位**（grep/glob/outline/list_files，共 8 次额度）与**阅读**（read_file，仅放行"已开启文件"前 6 次）分开计量；没碰过的文件在闸期直接拒；拒满 5 次**结束本轮**而不是放行 | 实测：硬闸把一次重构逼成编造（5 个 HUD 常量 4 个是编的，`HUD_TOP_BAR_HEIGHT` 112→40）；上一版"拒够就放行"让 grep 先烧光配额、`read_file` 全解封，39 步零写入。测试 `harness-loop.test.ts` research block 3 条 | Done |
| AS51 | 工具摩擦三修：`compose` 裁剪改为检查 `gamedream.yaml` 里 `genre.template` 对应的**模板文件**（原先只判目录存在，模板名不匹配时仍在递、46 次调用 0% 成功）；`inside()` 统一剥 `res://` 前缀（模型按 Godot 惯例写，check_script 因此白失败一步）；`compact` 增加"列过哪些目录"（`list_files` 823 次调用中 212 次同参重复） | `tool-selection.test.ts` 4 条、`write-rollback.test.ts` res:// 1 条、`harness-session.test.ts` listing log 1 条 | Done |
| AS52 | `run_game` 报告标记差集：上一趟标记记在 `.gamedream/last-run-markers.json`，本次输出 `vs last run: nothing lost (47 → 47, unchanged)`；**只在本次帧数 ≥ 上次时比较**（跑 200 帧当然打印得少，那不是标记消失） | 现场一轮改完后跑了 5 次 `run_game`（450/200/5000/1200/300 帧）：manifest 只登记 13 个标记、实际打印 47–50 个，agent 没有基线只能自己数。`run-markers.test.ts` 4 条 | Done |
| AS53 | `run_game` 点名"新标记未登记"：本次新增、但不在 `game/game.manifest.json` 的 `acceptance.markers` 里的标记单独提示一句；**只在本次新增时提示**（该项目历史上有 34 个未登记标记，每次都说等于噪音） | 现场：加完连杀奖励，三个 STREAK 标记都打印、verify 也过，但 manifest 仍是原来 13 个——下一轮读到的清单里没有它们。`run-markers.test.ts` 3 条 | Done |
| AS54 | 任务粒度产品化：Studio 的 composer 识别重构/拆分需求（`lib/refactor-hint.ts` 关键词表），在输入框上方给一行提示，点一下把「边界要求」追加进需求（一次一个单元 / 依赖边界 / 逐字照搬 / 搬不动要说清）；**不阻断发送、不自动改写、只对重构类出现**；顺带让输入框按内容自动长高（原来固定 48px，追加后看不见内容） | 实测依据：8 函数跨 1800 行两轮 0 写入，1 函数三轮 `finished`，首改 22 → 7。`refactor-hint.test.ts` 4 条 + 浏览器实测三条行为 | Done |
| AS55 | **按系统拆分做进模板**：`system.survivor` 拆成 `run_state.gd`（唯一状态）+ `systems/{spawn,enemy,weapon,loot,growth,hud}.gd`（各 `static func`）+ `survivor.gd` 只做装配（157 行）。规矩：状态只有一份、系统无状态、依赖单向（weapon→enemy→loot→growth→hud）、编排器不写规则 | 生成新项目实测 10 个标记全在、`exit=0`、跑满 60 秒；`template-structure.test.ts` 4 条钉住文件清单/**字段归属**/编排器无规则/api.md 说明（**不用行数当判据**：系统会随玩法自然变长，长文件不是病，装着别人的事才是）；`engine-contract.test.ts` 改为扫整个 src（不再绑单文件名） | Done |
| AS56 | 迁移路径成文：`docs/design/system-split.md` —— 为什么拆（536 → 3454 行）、目标结构、三条规矩、新建项目已具备、**已有项目一次一个系统**的四步（先出归类表 → 先搬状态 → 一系统一条需求 → 每步用 `run_game` 差集验证） | 三片实测（1 函数 21–37 步 finished / 8 函数两轮 0 写入）已写进文档；`refactor-hint` 的粒度提示改为「一个函数 / 一个系统」 | Done |
| AS57 | 结构判据从「行数」改为「字段归属」：`template-structure.test.ts` 里一张「文件 → 允许碰的 state 字段」表，越界即失败并点名（实测往 hud_system 塞 `boss_phase` 会被拦）。**删掉 200 行硬上限**——系统会随玩法变长，长文件不是病，装着别人的事才是。配套：`projectMap` 列出 `systems/` 每个文件的一句话职责（取首个 `##` 注释，成为硬约定）；超预算提示在有 `systems/` 时直接指路「放进管这件事的系统」；系统提示加「改功能先找所属系统」 | `project-map.test.ts` +2（含 systems 时列职责 / 无则回落平铺）；`script-budget.test.ts` +2（有 systems 时指路 / 没有时保持通用措辞） | Done |
| AS58 | 收尾与中断两条闭环：①`canFinish()` 一变绿就立刻催收工——旧的判据要等「步数过半」、文案又是建议语气，现场 verify 全过还在逐个读文件，40 步耗光一次 finish 都没调；新文案明确「别再读、别再查闸门已经验过的东西」，并把「做不到的验收项写进 finish，不要加机制硬凑」放在最需要它的时刻。只差一份计划时点名 `todo_write`（这条以前永远触发不到：`canFinish()` 恒为 false，于是「可以收工了」一次都不会出现）②取消后按事件流里的写入账本（`tool/start` 记路径、`tool/end` 确认成功）复查改过的脚本，结论写进 `run.interrupted`，会话结局明说「这一轮被中断，项目可能停在一半」；`checkScript` 抽到 `@gamedream/godot`，agent 的 `check_script`、写入回滚、取消复查共用一份判据。 | 现场两轮：加护盾那轮为凑 `SHIELD_BREAK` 发明 Boss 震地技能，取消后项目 parse 不过而界面只写「已取消」；修完那轮 verify 全过却 40 步 max-steps 无 finish。`harness-loop.test.ts` +3（立刻催 / 点名缺计划 / 自动收工）、`agent.test.ts` +1（取消后报出没写完的那一笔）、`check-script.test.ts` 3 条 | Done |
| AS59 | 实测三补（同一个自相矛盾需求跑了五轮）：①**自动收工闸**——`canFinish()` 为真且连续 6 步没写文件就替模型收工（`stopReason: auto-finished`，界面明示「验收已通过、模型没有主动收工」，不能伪装成正常 finish）；实测第 3 轮 G1–G3 全过、12 个标记全在，它还在做「final confirming run」，80 步一次 finish 都没调。②`run_game` 连续三趟跑不出新标记时，直接说「帧数不是变量」并点名「不要改玩法/autoplay/刷新率/伤害来凑标记」（现场为同一个标记跑了 6 趟，300→3000 帧，标记集合一动不动）。③系统提示补同一句话，覆盖 autoplay 走位这种「不是新机制、但也是在改游戏」的做法 | `harness-loop.test.ts` +2（自动收工 / 有写入时不误判）、`run-markers.test.ts` +3（停滞提示 / 每趟都有新标记时不打扰 / 跑崩不算停滞） | Done |
| AS7 | ComfyUI 工作流目录 | 一个工作流一个 JSON（name/description/kind/graph/bindings），UI 选择，Agent 可保存；旧单文件 fallback | Done |
| AS9 | 素材画布迁 React Flow（v13）：节点=React 组件（图片+prompt 摘要+label），parentId→虚线 Edge；拖拽 `onNodeDragStop` 回写坐标；NodeToolbar 选中浮出 编辑/去背景/删除；就地编辑面板（最小 320px，Ctrl+Enter 提交）；Shift 多选/框选/Delete 删除；按代际整理 || Done |
| AS10 | 画布编辑能力：NodeResizer 拖边缘改宽度（只提交 width，高度由图片比例带出，120–560）；拖动吸附 16px 网格；小地图仅在节点 > 12 时出现（少量节点时视口遮罩会盖满缩略图） || Done |
| AS11 | 画布：节点「变体 ×4」（图生图出 4 个兄弟，保证风格一致）；视口归画布所有（ref 暴露 `fitAll`/`center`/`focusIfOutside`），删掉页面侧遗留的 transform/canvasRef；生成后仅在视野外才挪视野 || Done |
| AS12 | 命名：生成时按内容起名（`deriveTitle` 取第一句、分层剥祈使语/动词/量词，拉丁文按词边界截），`POST /api/generate` 接 `name` 一路带到素材名；派生节点拼 `父名_去背景/_变体/_编辑`；`uniqueTitle` 防重名；双击节点名可改（只改标题不动文件名）；老节点载入时按 prompt 补名 || Done |
| AS13 | 画布三修：编辑面板改绝对定位（不再撑宽节点）；`findFreeSpot()` 生成/手动加入都做碰撞避让（占位高度按请求宽高比估，缺省方图 286）；生成即放占位节点（虚线+呼吸点+「生成中…」），轮询回写状态、出图填图、失败标红，占位不落盘 || Done |
| AS14 | 执行过程可见：`readSessionTranscript()` + `/api/session`，前端 `SessionView` 按序列 用户消息 / 工具调用（参数摘要、点开看输出、失败标红）/ 结束原因，自动滚到底；中栏改「运行记录 / 验证日志」页签。**同时修 turn 收尾**：`DEFAULT_MAX_STEPS` 24→60，`READ_LIMIT` 24→10（原本与预算相等，闸门永不触发），只读提醒改为可重复触发；`turn/end` 记 `finished/max-steps/budget/stopped` || Done |
| AS15 | 任务页重构：中栏「运行记录 / 预览」双页签（默认运行记录）；左栏只做请求列表（去掉重复的计划展开，只留 3/6 进度）；右栏只留计划（全列、内部滚动）+ 验收标记（按第一段分组，91→23 组），删掉与表头重复的「最近执行」；日志行改紧凑单行 || Done |
| AS16 | 循环治理：`LoopGuard`（同参重复回放 / 周期环 / 无进展注入），`DEFAULT_MAX_STEPS` 60→400 改为熔断，`guard/fire` 落盘并在运行记录里显示；单测 9 条 || Done |
| AS18 | 素材入库（阶段 1）：`POST /api/library/ingest` 复制→切分→打标签→合并索引；`labelPrompt` 支持 hint 并强调以像素为准；`pickSprites` 碎片退回整张；已入库默认跳过（`force` 重算）。实测 3 张 13.4s、标签准确且不盲从 prompt || Done |
| AS17 | 任务页：需求列表默认收起（`☰`，localStorage 记忆，收起时栅格改两列）；左栏宽度进设置（`layout.sidebarWidth` 320–720，默认 420） || Done |
| AS19 | 素材入库（阶段 2）：画布多选（Shift/框选 → `onSelectionChange` → `selectedIds`）+ 批量工具条「入库 N」；节点操作条加「入库」；新增 `kind:'ingest'` 节点（缩略图 + 排队/切分打标签/`N 个精灵已入库`/失败可重试，多对一 `sourceIds` 连线）；入库中关页面会在重开时标成「被中断」，`重试` 走跳过分支（0.02s）、`重算` 才 `force`；这些状态改成立即落盘（debounce 会被页面关闭带走） || Done |
| AS32 | 素材查看/删除：缩略图路由允许子目录（原来 `([^/]+)` + pathname 已 decode → `ingested/` 下的图全部 404，"生成的素材看不见"的真正原因）；`libraryThumbnail`/`setSpritePrefab` 一律按**读到的索引**读写（配了素材库就写共享索引）；详情面板加大图遮罩（像素图整数倍放大）、打开原图、删除（生成素材删文件+索引全部块；原始图集只移除索引那一块） || Done |
| AS38 | OOM 真凶：`/api/agent` 一次回 **22.5MB**（每批 600 事件 × 8KB 工具输出，前端每秒拉）→ 轮询快照只带最近 60 条 + `run/start`、正文压 400 字、最多 8 批，响应降到 **139KB**；实测跑到 389 事件时内存 124→131MB || Done |
| AS37 | Studio 跑一轮 27 分钟 OOM：`readRun` 每 300ms 全量 parse 数 MB 的事件日志 → 改增量读（字节游标、只认完整行）+ 入内存前截断 8KB + 事件数组只留最近 600 条；`readSessionFile` 按 size+mtime 缓存；崩溃重启后校验 pid，死进程的批次标 `failed`（否则永远显示进行中） || Done |
| AS36 | 导出了 ≠ 游戏在用：导出交接多一条 `游戏里真的加载了这张图`（扫项目代码，跳过 `game/scenes/` 产物目录，避免 README/index.json 自述造成误判）；场景页「接进游戏」块 + `sceneAttachPrompt` 生成接入需求（入口/尺寸/出生点/缩放/标记/兄弟场景/不许改地编资产），可只建需求或直接交给项目 agent；`POST /api/scenes/:id/attach {start}` || Done |
| AS35 | 游戏内真正换图：`survivor.gd` 实例化 `game/scenes/<id>/scene.tscn`（视口铺满、居中、撤色罩、隐藏程序搭的旧图层、出生点取 anchors、摘掉无头自检脚本）；新增 `spec.terrain` 地形换皮，导出与预览都按换后的瓦片生成；五张图分别是草地/黄沙/暗石路/岩石 || Done |
| AS34 | 「这场景预览是个啥」：场景页签加说明（俯视布局预览 ≠ 游戏画面）与浅底棋盘；演武场实现 `spec.water`（四角找空地挖水塘，尺寸由大到小试，进 `lots(water)` 并过闸门）；水面渲染压调色板水色 + 描岸线；单场景接口返回 `artStale`（素材比导出新），场景页提示"重新导出一次" || Done |
| AS33 | 场景素材按素材库铺图：`renderSceneSvg` 支持地形 pattern 与道具贴图（预览与导出一致）；`scene-art.planKitArtwork` 按索引把 prefab/prop/tile 裁进 kit 目录（宁缺勿错：组合件扣分、露天构件排除），缺的进缺口列表；Scenes 页显示缺口并可「生成缺失素材」——ComfyUI 串行生成、地形不透明、逐张报进度、跑完重画预览；CLI `scene build --out` 的 scene.svg 也带素材 || Done |
| AS31 | 本轮总结：`readSessionFile` 解析 `finish` 参数（summary + acceptance[{item,evidence}]）成 `transcript.finish`；`RoundSummary` 卡片贴在会话末尾——总结正文（去 markdown、6 行折叠）、验收项（点开看证据）、改动文件清单（按文件聚合 `+N −M`）；没跑到 finish 的轮次只列事实不编总结 || Done |
| AS30 | 「又停了」三修：`retry` 继承 `requestId`（重跑那一轮的会话/结果条/需求状态才串得上）；"最近一轮"按 `retryOf` 也算本需求的批次；头部状态以实际结果为准（在跑 / 已完成·待确认 / 上一轮失败）；窄屏任务页保持两栏+定高（原先把 `mission-grid` 塌成单栏且 `height:auto`，长会话把舞台撑到 5000px，预览图被居中到看不见）；失败原因改成 `步数熔断 N/M` / `验收未通过：G2` / `还缺标记：…` || Done |
| AS29 | 步数熔断只有一份：CLI 早已放宽到 400，Studio 的 `AgentManager` 还留着自己的 24 并 `Math.min(64, …)` 二次收紧——同一条任务在 CLI 能跑完、在 Studio 24 步就断。改成 400（与 CLI 一致），上限抬到 2000；`retry` 不再继承老批次里被压出来的 24；新增 `packages/cli/test/agent-budget.test.ts` 钉住两处常量一致；文案改「步数熔断（防死循环）」 || Done |
| AS28 | 一轮结束要说一声：`AgentManager.onBatchEnd` → 服务端把关联需求从 `running` 退回 `open`（成功留给用户接受）；聊天区无活跃批次时显示结果条（失败原因/步数/被拒的工具/重跑这一轮）；`live` 不再只认 `/api/agent.active`，重启后仍能在 `batches` 里找回卡在 awaiting-approval 的那一批（优先本需求的） || Done |
| AS27 | 「它到底在干什么」：live 状态覆盖 `queued/running/awaiting-approval`；对话区实时状态条（待批准=工具+参数+允许/拒绝、运行中=最近活动秒表+当前工具、排队中），90 秒无事件判为可能卡住；有 live 时禁用发送、按钮变停止。另新增 `system/nudge` 事件：框架提醒不再冒充「你」说的话 || Done |
| AS26 | 编辑后重新校验：`scene/revalidate.ts` 从落盘 layout 反推可走栅格（只标水/墙/崖/建筑，不画路；坡道压过崖壁），从出生点做连通域，跑 `validateScene`；`editScene` 改完立刻重跑，**新增的 blocked-entrance / unreachable / interaction-blocked 直接拒绝落盘**（本来就有的问题不怪这次编辑）；界面横幅改「已重新校验：走得到」/「没通过：<codes>」。5 个真实场景重算与原 validation 完全一致 || Done |
| AS25 | 场景人工微调（U1 第一刀）：场景页签里直接拖建筑（pointer 拖拽，松手按格提交）、属性面板改门朝向（北/东/南/西）；`POST /api/scenes/:id/edit` 做几何校验（出界/压房子/压城墙/压水），重算 `entrance` 与交互点、重渲染 SVG、写 `origin=human-edit` 的 trace；场景被打上 `edited`，界面把"通过"标成"校验已过期"。**有意不重跑导航**（`walkable` 是求解期栅格，反推会过于乐观） || Done |
| AS24 | 任务页 v2（阶段 4）：`text-diff.ts` 算行级增删（剥头尾 + 滚动 LCS，>4000 行退回多重集差）；`write_file`/`edit_file` 输出带 `(+18 −4 lines)` / `(new file, +N lines)`；转录解析出 `added/removed`，会话行尾显示 `+N −M`。**整份 diff 有意不进工具输出**（每步几千 token 的固定开销），要看得从工程侧另存 || Done |
| AS23 | 任务页 v2（阶段 2：多轮分段）：`develop --session-out` 指定会话文件；Studio 每轮写 `.gamedream/studio/sessions/<runId>.json` + `.meta.json{requestId,prompt,startedAt}`；`GET /api/session?request&round` 返回轮次列表与单轮记录（无归档时退回老单文件）；对话头部轮次下拉，发送后回最新轮。**有意不用 `--resume` 串联**：历史动辄几百 KB、一轮压缩三次，不如每轮从工程现状重开 || Done |
| AS22 | 任务页 v2（阶段 1+3）：两栏（左对话 `MissionChat` / 右产物 `MissionStage`）；左栏头部=☰需求抽屉+标题+⋯菜单（编辑/接受/退回）+进度条，主体=SessionView，底部输入框（Enter 发送 / Shift+Enter 换行 / 运行中变停止，发一句不新建需求）；右栏三页签「预览 / 场景 / 验证」；删掉需求卡、执行大按钮、在场景页打开、顶栏刷新与 7 处死样式。**`自动执行` 开关有意未做**（没有消息存储，做出来是假开关） || Done |
| AS21 | 素材画风预设：生成栏加一行画风 chips（不限 / 水墨国风 / 工笔重彩 / 像素图块 / 卡通贴纸 / 等距斜视 / 厚涂插画），选中拼成 `描述\n风格：<短语>` 并把 `negative` 一起送给工作流；命名取**不带风格**的描述（否则标题变成"青瓦民居风格中国水墨画风格矿物颜料"）；派生操作（编辑/变体/去背景）沿用原节点画风而不是生成栏当前值；`withStyle` 幂等（剥了再拼），老节点用 `styleIdOfPrompt` 从提示词认回画风 || Done |
| AS20 | agent 看得见素材（阶段 3）：`list_art` 有索引就按"图集 + 精灵(kind/label/tags)"列，没索引才退回列 PNG；`find_art` 返回**绝对路径**+rect+label（下一步 `import_art` 直接可用）；索引解析顺序 `--art-index` > `<素材库>/.gamedream-index.json` > `<out>/.gamedream/art-index.json`；Studio 把 `settings.art.library` 通过 `GAMEDREAM_ART_DIR` → `--art-dir` 传给 develop（此前一个参数都不传，`list_art` 永远 "not configured"） || Done |
| AS8 | 素材批量与 Asset Agent | 多行批量生成、素材 Agent 工具（生成/批量/图集/入构建/保存工作流）、事件与自动上画布 | Done |
| AS9 | 多 MCP / 多 skills | 多 server 命名空间、项目/全局配置发现、Claude Code `.claude/skills`、Studio 设置与 Agent 传递 | Done |
| AS10 | Studio 视觉简化与路径选择 | 暖白/墨黑/单一橄榄色主题；设置页所有路径支持本机文件/文件夹选择器，skills/MCP 为可增删列表 | Done |

## 7. P1 · 游戏内容深度

| ID | 事项 | 现状 | 验收标准 | 状态 |
|---|---|---|---|---|
| C1 | Survivor 深度 | Web/Godot/Unity survivor 均已加精英变体、bolt→storm 进化、局外金币/伤害/HP 升级和持久存档；Web 有购买 UI，Unity 读取 meta 文件 | 武器进化、局外成长、持久货币、精英变体、存档；核心循环仍可 headless 验证 | Done |
| C2 | Roguelike 房间池 | Web/Godot/Unity roguelike 均已接 3 房池、cache/ambush、商店/遗物和难度递增；Web 用固定 seed 回归，Godot/Unity 各有真实 headless/EditorVerifier 标记 | 房间模板、事件、商店、遗物、难度曲线；固定 seed 可回归 | Done |
| C3 | 模板内容量 | 各短局循环已具备：survivor 60 秒/进化、roguelike 3 房、platformer 3 关（Web/Godot）、shooter/tower-defense 5 波、puzzle 多关、action-rpg 多关；仍非完整商业内容 | 把可玩切片提升为完整短局；每模板有关卡/敌人/结算验收 | Done |
| C4 | 多引擎内容一致性 | 已建立 `fixtures/contracts/engine-gameplay.json` 与契约测试；Web/Godot/Unity survivor/roguelike 共享房间/事件/遗物名称和 `SURVIVOR_*`/`ROGUELIKE_*` 标记 | Web/Unity/Godot 的同类模板共享内容模型和验收标记 | Done |
| C5 | Benchmark 扩展 | benchmark 已有 10 个 case、每 case 可玩性/意图评分和 `--visual` G6 分量；新增 action-rpg-boss/platformer-speedrun/survivor-evolution | 增加 prompt/case、可玩性、视觉可用性、意图一致性评分 | Done |

## 8. P1 · 发布与引擎

| ID | 事项 | 现状 | 验收标准 | 状态 |
|---|---|---|---|---|
| R1 | Godot export templates CI | CI job 已下载 4.4.1 模板并执行 `smoke:godot-export --require`；本机模板曾缺失 | 本机安装 4.4.1 模板并真实导出 97MB `game.exe`；`dream godot templates` 缺模板时输出下载地址+目标目录、退出码 1，齐全时退出 0 | Done |
| R2 | Unity release runtime | 已通过真实 Unity build/player smoke/screenshot；本地 artifact 落盘，CI self-hosted job 上传 player | 真实 batchmode build、运行 marker、截图、artifact | Done |
| R3 | 真实 MCP CI | 已加 `godot-mcp` CI job，真实 `@coding-solo/godot-mcp` 创建/添加/保存场景并校验节点；本地证据 `godot-mcp-real.log` | 真实 Godot MCP 场景保存回归，不再只靠 fixture | Done |
| R4 | 发布回滚/签名 | Web/Godot package 写 SHA-256 清单并原子替换，失败保留旧包；Unity release 上传 player/log/screenshot；未做代码签名 | release artifact 可追溯、hash、失败保留旧包 | Done |

## 9. P0 · 跨平台正确性

| ID | 事项 | 现状 | 验收标准 | 状态 |
|---|---|---|---|---|
| X1 | 非 ASCII 路径复制 | `fs.cpSync` 在 Windows 上对中文源/目标分别抛 `ENOENT` 和原生段错误（exit 139）；已统一改为 `copyPath`，覆盖 core/cli/studio/web/unity 共 12 处调用 | 中文目录 `create`/`verify` 通过、Studio 候选 apply/rollback 通过、源码禁止再出现 `cpSync(` | Done |
| X2 | Windows CI | CI 只有 ubuntu-esque job，Windows 专属失败无法被发现；已新增 `test-windows`（`windows-latest`）跑 typecheck/test/build + 中文路径冒烟 | Windows job 必过，中文路径 `G1: pass` | Done |
| X3 | Godot G2 崩溃分类 | G2 间歇崩溃（exit 3221225477/3221226356）被当作硬失败，可修复的引擎抖动被报成项目不可玩 | 崩溃单独分类、有界重试（≤2 次 + 退避），不出现在"项目失败"统计 | Done |
| X4 | 缺引擎时的 run 启动拦截 | 无 `GODOT_BIN` 时 verify 返回 skip 作为普通工具结果，Agent 不收敛并空转 scaffold | run 启动前抛环境错误，不消耗模型步数 | Done |
| X5 | 重复 scaffold 告警 | 模型反复 scaffold 时重新复制 kit + recompose，日志噪声且掩盖真实步骤 | 重复调用返回警告并要求显式 reset | Backlog |
| X6 | Studio 前端框架化 | 6101 行 vanilla JS、350+ 处 querySelector、42 处 innerHTML、三套手写轮询，无类型无测试；任务页左栏堆 6 个同级区块、运行历史左右各一份 | React 19 + Vite + TS + Radix + TanStack Query 重写三页；视觉仍走 theme.css；旧页面 8 文件 / 4589 行已删除，`/legacy*` 302 回落到新路由；`nav.test.ts` 锁定共享导航并禁止旧页面回流 | Done |

证据：`docs/evidence/windows-paths/`。

## 10. P2 · 长期方向

- Unreal 适配器与 Unreal MCP。
- 3D 游戏生成、场景编辑和资产管线。
- 云端协作、托管运行、团队素材库。
- Studio 远端访问的鉴权、用户隔离、任务沙箱。
- 多用户并发和远程 GPU 队列。

## 10.5 场景构建主线（S1–S6）

产品首要目标从"生成可玩切片"扩展到"在 Unity/Godot 里搭可复用、可追溯的场景"，
设计见 `docs/scene-agent.md`。

| 编号 | 事项 | 状态 |
| --- | --- | --- |
| S1 | 引擎无关 spec/kit/layout + 确定性求解器（路网带切街区 / 街墙连排 / 后巷 / 院落 / 广场围合）+ 质量闸门 + trace 数据集 + 俯视渲染 | Done |
| S2 | Godot 导出：`TileMapLayer` × 2（地形/道路）+ `prefabs/*.tscn` 实例 + 碰撞/入口/锚点，真实引擎加载并核对节点与瓦片数 | Done |
| S2.1 | 导航：从可行走栅格生成 `NavigationPolygon`（顶点去重保证连通），引擎内验证出生点到每个入口都可寻路 | Done |
| S2.2 | 美术素材层：kit 目录约定、SVG 预览内嵌贴图、Godot 导出 Sprite2D、占位素材生成 | Done |
| S2.3 | AI 生成建筑贴图：统一风格锚 + 3/4 视角 + billboard 导出 + manifest 追溯 | Done |
| S2.4 | 场景导出接进产品入口：CLI `--art/--art-style`、Studio「导出 Godot 工程」按钮 + `/api/scenes/:id/export` | Done |
| S2.5 | 美术生产命令化：`dream scene art`（prompt → ComfyUI → 透明分支 → 裁边 → manifest），删除一次性脚本，按 `boundaries.md` 归入项目能力 | Done |
| S2.6 | 批量跑量命令化：`dream scene batch`（读需求 → agent → trace → 统计 → SFT/偏好对），复用 Studio 模型凭据；首批 24 条真实样本 `docs/evidence/scene-batch/` | Done |
| S2.7 | 需求覆盖：`spec.unmet[]` + 提示词禁止静默替换 + 统计聚类 + Studio/CLI 展示；重跑同批 19/25 声明了做不到的需求 | Done |
| S13 | 地形与边界表达力：`water: coast`（起伏岸线 + 沙岸）、`walls`（贴建成区成环、路口自动开门、`TownWalls` 碰撞体）、`elevation`（按 `step` 切台阶、错开 ±1 格走等高线、路穿崖处变坡道、`Cliffs` 碰撞体）；瓦片新增 `sand/rock/wall`；新闸门 `sealed-walls`。真引擎六场景 nav 全通（墙/崖碰撞体数与 layout 一致）；五条相关需求真模型重跑 5/5 过闸门，其中三条 unmet 归零 | Done |
| Q1 | 场景导出进 CI：新增 `scene-export` job，`scripts/scene-godot-smoke.mjs` 支持"无引擎"分支（仍导出六工程 + 结构核对 + 显式 skip 与 job summary），确定有引擎时用 `--require` 跑真机加载 | Done |
| T3 | 道具改 2×2 贴花：`renderPropAtlas`（每格 2×tileSize，素材等比 fit 底边对齐、程序图标缩到 1.5 格）+ `Props` Node2D 下逐件 `Sprite2D`（`AtlasTexture` 取格、`y_sort_enabled`）；地形图集回到两层；顺手修 `load_steps` 把一个 AtlasTexture 数成三个的 bug | Done |
| T5 | 挑图的色调协调：`colorProfile`/`harmonyScore`（候选平均色 vs 参考图平均色，色相/饱和度/明度三项软扣分），排序改 `conf*0.65 + harmony*0.35`；只在置信度接近时翻排名，不把地表拉成同色 | Done |
| T6 | 素材挑选交给 agent：`dream scene assets terrain`（视觉模型按地形语义挑 A 层图块，`cellWindow` 处理 A2 单元结构、`windowUsable` 丢弃黑块/透明、`kit.style` 排除违和材质；16 格一批 + 图集并发 3 绕开 reasoning 模型把 token 烧光）；删掉仓库里手写的 `kits/village-cn.tiles.json`；边界文档新增 §3.4 | Done |
| T2c | Studio 素材库页（`/library`）：类型/语义/图集过滤 + 缩略图网格 + 详情，选中与筛选进 URL；`GET /api/library`、`/api/library/thumb/<sheet>/<n>.png`（现场裁图）、`POST /api/library/prefab` 人工改写建议并落盘；素材库路径失效显式提示 | Done |
| T2 | 素材理解与索引：`dream scene assets index/find/apply`——连通域切片 + 带编号拼版 + 视觉模型逐块分类（kind/label/tags/prefab/tileable），产出 `art-index.json`；`apply` 按形态匹配给 prefab 配立绘（名字亲和度 + 候选不足时按名字补捞 + 不重复取图），挑不到留空。顺手修掉 `spec.kitId` 被静默忽略（按欧式建中式场景） | Done（**现 3 张图集 / 260 精灵**；全量 216 张见 T2b） |
| T4 | 地形边缘可读：每地形按 **16 种四邻接掩码**（N=1/E=2/S=4/W=8）× 每掩码变体排版，导出时按邻居在对应侧压暗内侧（band 12%、强度 0.3、向内渐隐）；路面掩码看"邻居是不是路"而非底下地形（否则整条路变 16 面边界、成深色梯子）；单张素材镜像出 4 个变体降重复感 | Done（近似：压暗代替真 autotile；47 张过渡素材未做） |
| T2b | 素材索引断点续跑：`buildArtIndex` 收 `skip`（已索引图集不问模型）；`mergeIndexes()` 旧在前、同名覆盖；`SheetIndex.model` 记每张图集是谁标的（合并多轮后可追溯）；`--out` 指向另一个素材库时直接报错不合并 | Done（跑量本身未做完） |
| S14 | 聚落布局骨架：`preset: grid`（十字主路 + 次级街网，原行为）/ `highstreet`（只留一条贯穿主街，横向降为两格窄巷，不补次级街）；`presetFitsKind()` 按 kind 分组校验（arena 认 center/twin/ring，聚落认 grid/highstreet）；场景页下拉用 optgroup 分「演武场骨架 / 聚落骨架」；`fieldCells` 田块尺寸改随机（3–6 格）避免复制感 | Done |
| T7 | 道具按视觉占地避让：`layout.props.footprint` 记 `[2,2]`，求解器按 **2 宽 × 3 高**占位（贴图底边贴 `y+1` 格底、向上溢出到 `y-1`，所以 `at=y` 和 `y+1` 两件一定叠）；聚落与 arena 两处 addProp 都改；田垄化后每块田按面积出 1–2 棵树 | Done |
| T9 | 选取表按 kit 分文件（`terrain-picks/<kit>.json` / `prefab-picks/<kit>.json`）：修掉两套 kit 共写一份、后跑的整份覆盖前一个（`sect-arena` 六条地形记录因此丢失，而 `art/*.png` 还在）；新增 `scene assets describe` 对已有 png 打标签写 `<art>/<kit>/tiles.json`（标签与产物同源，不依赖 picks）；`verify` 增加 `unlabeled`，没标签的项显示 `?` 未审计而不是静默 ✓ | Done |
| T1 | 真 tileset 接入：导出器支持外部瓦片（`tiles/<terrain>.png`、`props/<kind>.png`），`dream scene tiles import` 按选取表从素材库切瓦片（A2 单元内部找可平铺窗口、面积平均降采样），内置 `village-cn` 套件；外部素材库 216 张图集、96px 单元 | Done（部分：只接了 1 个主题） |
| S17 | CLI 也有「建进项目」出口：`dream scene build --project <root>`（目录名取 `spec.id`，`--id` 指定，`--replace` 复用并清掉上一版生成的 prefabs/art/tiles），与 Studio 调同一组 `buildScene`/`exportScene`；修掉 `exportGodotScene` 在 flat 模式往场景目录写 `project.godot` 的 bug（改由 `ensureGodotProject` 补工程根）；冒烟第七用例改走产品路径 | Done |
| S16 | 场景属于项目（架构修正）：场景库从 `.gamedream/studio/scenes` 搬到 `<project>/game/scenes/<id>/`（`scene.json` + `scene.svg` + `layout.json` + 引擎文件），导出器新增 `resRoot`/`flat`/`writeProject`，前缀按"场景/prefab"分别算，`game/scenes/index.json` 作为发现入口；真实 `dream create` 工程内加载 0 ERROR、nav 22/22 | Done |
| S11 | 场景交互点：`kit.prefabs[].interactions[] { kind, radius }` → `layout.interactions[]`（落在正门格）→ 导出 `Interactions/Area2D` + `metadata/kind`/`metadata/building`；新闸门 `interaction-blocked`；自检比较数量与 kind 集合 | Done |
| S9 | prefab 附加节点：`kit.prefabs[].nodes[]`（light/area/marker，位置按 footprint 比例，`anchor:"entrance"` 跟门走），导出为 PointLight2D（共用生成的 `scene/light.png`）/ Area2D + RectangleShape2D / Marker2D，实例用 index 覆盖位置；`scene_check.gd` 点数与 kit 对账；顺带修正 prefab `load_steps` 数行数不数资源 | Done |
| S14 | 路网参数：`roads { mainWidth 2–7, streetWidth 1–4, spacing 13–40 }`（默认 4/2/18）；次级路网出现条件改成"能放下 4/6 个街区"（城镇/村子分档）；修路面偏一格（折线中心格统一成 `start+floor((w−1)/2)`，SVG 只挪宽度轴）与每排尾巴固定空 4 格。真模型两条路宽需求 unmet 归零 | Done |
| D2 | badcase 看板：`/scenes/insights` 三栏（聚类 → 样本 → 布局），按 `issue.code` 与 `spec.unmet` 聚类（括号注释剥掉、原话保留在 variants），bad 计数排序，选中写进 URL，一簇导出 JSONL（含 floors/band 标签）；顺带修掉 `/scenes` 页 unmet 列表的两端对齐 | Done |
| S7 | 高度与天际线：楼层 = 聚落规模 × 临街性质（camp/village/town/city 各自一套区间表），`plan.mainRoad` 判定临街面是否主路，`building.band` 记录依据；预览按 `elevation×2 + (floors−1)×1.6` 投长影，导出写 `metadata/floors` 并引擎自检累加。石十字镇：主街 3.46 / 次级街 2.53 / 背巷 1.35 | Done |
| S15 | 道具进引擎：7 类道具做成透明底瓦片（32×32 逻辑画布按 tileSize 放大），导出 `Props` TileMapLayer 并排在地形/道路之后；一格只放一个道具；海岸码头改贴最大水面陆侧 | Done |
| S3 | Unity 导出：`.unity` + prefab 实例 + NavMesh | Next |
| S4a | Agent 循环 + CLI `dream scene build`：模型出 spec、闸门失败回喂重试、每次尝试落 trace | Done |
| S4b | Studio `/scenes` 页：列表 / 布局预览 / 闸门详情 / 人工评审写回 trace | Done |
| S5 | 数据管道：`dream scene dataset` 统计（失败分布/确定性/评审）+ SFT 与偏好对导出 | Done |
| S6 | 足量后训练布局模型或做监督微调 | Backlog |

S1 的验收：三个示例场景（河湾村 / 石十字镇 / 湖畔小村）全部通过闸门，
入口可达率 1.0，同种子布局哈希稳定。

## 11. 建议的下一步顺序

**日常排期看 [`progress.md`](progress.md)**：那里是「现在该做什么」的一页视图，按 P0/P1/P2
列出待做需求（价值、验收标准、依赖、规模），并记录当前硬指标与数据飞轮门槛。
本节只保留方向性结论。

当前 P0：

1. **D1 真模型跑量**：管道与数据集齐了，但没有真实 trace，训练与提示词优化都缺靶子。
2. **S3 Unity 导出**：产品定位是双引擎，现在只有 Godot 一半。
3. ~~Q1 场景导出进 CI~~：已落地（`scene-export` job）。

长期：AS3（需 checkpoint，Blocked）、AS6 3D、Unreal、远端鉴权。

已完成：X3（`status: 'error'` + 3 次尝试/退避 + exit code 4）、X4（`develop` 预检 + verify 工具显式环境错误）。

## 12. Definition of Done

一个事项只有同时满足以下条件才标记 Done：

- 有明确的用户入口或 API，不是只在测试里存在。
- 有失败态、空态和恢复/回滚路径。
- 有自动化测试；涉及真实引擎的还要有可复现 runtime 证据。
- `pnpm typecheck`、`pnpm test`、`pnpm build` 通过。
- 文档和 `docs/evidence/` 更新。
- 不把临时 mock、fixture 或手工验证描述成生产通过。

## 13. 风险与阻塞

| 风险 | 影响 | 处理 |
|---|---|---|
| Unity 许可证/runner 不可用 | V1、R2 阻塞 | 先做本地可复现脚本和可选 self-hosted job，不伪造 CI 通过 |
| ComfyUI 节点缺失 | 动画、AI SFX 受限 | 先做可用的关键帧/atlas/程序化降级，节点安装独立记录 |
| 长路径和 Windows 限制 | 候选/资产路径失败 | 使用短路径、路径校验和明确错误 |
| Windows 专属 fs 行为 | 已发生一次（`cpSync` 段错误） | 复制统一走 `copyPath`；`test-windows` job 兜底 |
| Studio 无鉴权 | 不能公网暴露 | 保持 localhost；远端化前加认证和沙箱 |
| Provider usage 缺失 | 预算/成本不准 | 显示未知，禁止用 0 伪造；支持 provider 能力声明 |

## 14. 维护约定

- 新事项先加 ID、验收标准和状态，再实现。
- 完成后把证据路径写回对应行。
- 优先删除已完成项，不保留“看起来完成”的模糊条目。
- 本文件是开发计划，具体 API 和行为以 `docs/studio.md`、`docs/ci.md`、`docs/architecture.md` 为准。
