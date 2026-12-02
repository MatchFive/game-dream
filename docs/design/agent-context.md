# Agent 上下文组织（agent-context）

> 状态：已实装（2026-12-02，commit `b2e1c90` 起）
> 相关：`docs/design/agent-metrics.md`（怎么衡量）、`docs/design/loop-guard.md`（怎么止损）
> 代码：`packages/cli/src/commands/develop.ts`（read_file / outline / grep / projectMap）

## 0. 一句话

**模型的问题不是"读得不够多"，是"不知道读哪里"。** 工具要负责把"找"和"读"分开。

起因是一轮 30 步、0 次写入的运行：它在读一个 3482 行的 `survivor.gd`（当日快照），
从第 1 行翻到第 3100 行，中间还因为结果被截断而反复猜 offset。
而它要找的东西，`grep` 一次就能定位（1136 字符 vs 110KB）。

## 1. 现状（2026-12-02 之前）

| 能力 | 有没有 | 后果 |
| --- | --- | --- |
| 列文件 | 有（`list_files`） | 只有路径，没有内容线索 |
| 整文件/分页读 | 有（`read_file`） | 大文件只能一页页翻 |
| 按名字找 | **没有** | 找函数只能翻 |
| 看结构 | **没有** | 不知道文件里有什么，只能从头读 |
| 语义检索 | 没有 | — |

实测代价：`survivor.gd` 3482 行（2026-12-02 上午；修复轮之后为 **3493 行**）/ 150 个函数，模型为定位一个函数花了 15 次 read、
其中 9 次是在猜 offset。

## 2. 现在的工具分工

| 工具 | 回答的问题 | 典型成本 |
| --- | --- | --- |
| `grep` | 这个符号/标记在**哪** | 1.1KB（5 处命中带上下文） |
| `outline` | 这个文件里**有什么** | 7.9KB（150 个函数 + 行号） |
| `read_file` | 这几行**写了什么** | ≤36KB/次，带 header 与续读 footer |
| `glob` | 符合某形状的路径**有哪些**（`**/*.gd`），最近改的在前 | 小（2–9ms） |
| `list_files` | 目录里**有哪些文件**（全量、无筛选） | 小 |
| 项目地图（初始 prompt） | 我该从**哪个文件**下手 | ~10 行 |

推荐顺序：**地图 → grep/outline → read_file 精确行**。system prompt 里已经写成硬要求：

```
Locate before you read: grep for the symbol/marker you need, outline a large file,
then read only those lines.
Never page through a 3000-line script from the top.
```

### 2.1 `grep`

```
grep {"pattern":"GAMEDREAM_ARENA","glob":"*.gd","context":1,"limit":40}
→ modules/system.survivor/src/arena.gd:60: print("GAMEDREAM_ARENA_SCENE %s" % id)
  --- 14 match(es) in 4 file(s), showing first 8 · scanned 29 files
```

- 正则或字面量（正则写坏了按字面量处理，不报错——模型经常忘转义括号）
- 跳过 `.godot/.git/node_modules/.gamedream/dist/build`；只扫文本类型；单文件 >2MB 跳过
- 无命中时给下一步建议，而不是干巴巴一句 "no match"

### 2.2 `outline`

```
outline {"path":"modules/system.survivor/src/survivor.gd"}
→ modules/system.survivor/src/survivor.gd — 3483 lines, 150 top-level declaration(s),
  259 const/var not listed (pass vars:true to include)
     1| extends Node2D
   673| func _ready() -> void:
  1021| func _apply_scene_theme(instant: bool = false) -> void:
  next: read_file {"path":"...","offset":<line>,"limit":<n>}
```

默认只列"能跳过去的地方"（类型/信号/函数）。259 个 const/var 对定位没帮助，
全列出来就是 200 行噪声；要时传 `vars:true`。

**副作用也是价值**：`150 top-level declaration(s)` 这句话本身就是"这个文件该拆了"的证据。

### 2.3 `read_file`

- 单次结果 ≤36KB（`READ_RESULT_BUDGET`），**在工具内部**按行累加控制
- header 报真实返回行数，footer 永远在：`call read_file again with offset=<真实下一行>`
- 默认 800 行（一次要 2000 行只会被预算砍半，白跑一趟）
- 36KB 必须小于 loop 的 `MAX_TOOL_OUTPUT`（40KB）：那里的截断是"切掉尾巴"，
  而这里的尾巴是路标。切掉路标比切掉正文更贵。

### 2.4 `run_game`

验收的最终依据，它得把"标记有没有少"直接算出来：

```
exit=0 frames=900
markers (47): GAMEDREAM_ARENA_ART_OK ...
vs last run: nothing lost (47 → 47, unchanged)
```

上一趟的标记记在 `.gamedream/last-run-markers.json`。**只在本次帧数 ≥ 上次时才比较**——
跑 200 帧当然打印得少，那不是"标记消失"，是跑得短。

为什么需要这行：`game.manifest.json` 里只登记了 13 个验收标记，实际运行会打印 47–50 个。
agent 手上没有"原有标记清单"，就只能反复重跑对照（现场一轮跑了 5 次：450/200/5000/1200/300 帧）。
差集放在工具里算一次，比让模型自己数五次便宜得多。

**新标记要点名登记**。本次新增、但不在 `acceptance.markers` 里的标记会被单独指出：

```
vs last run: nothing lost (47 → 50, added GAMEDREAM_STREAK_3 …)
new marker(s) not declared in game/game.manifest.json acceptance.markers: GAMEDREAM_STREAK_3 … — add them there so later runs treat them as acceptance points.
```

只在"本次新增"时提示：这个项目历史上还有 34 个未登记的标记，每次都说等于噪音。
新功能加完就该登记，否则下一轮读到的清单里没有它，没人知道那是验收点。

## 3. 单文件长度预算

**600 行**（`GAMEDREAM_MAX_SCRIPT_LINES` 可覆盖）。`survivor.gd` 3493 行，5.8 倍（2026-12-02 实测）。

| 位置 | 行为 |
| --- | --- |
| `write_file` / `edit_file` | 写完后若超预算，结果末尾加 `[size]`：1–2 倍提示"考虑拆"，>2 倍提示"新代码不要加在这里" |
| `review_diff` | 列出所有超预算的改动文件（放在 120 行截断**之后**，保证看得见） |
| system prompt | "一个脚本 ~600 行、一个职责；超了就另起脚本并 preload" |

**为什么是提示而不是闸门**：已经超长的工程一旦被闸门卡住，就再也过不了 verify，
模型会去删代码凑数——规范变成了死锁。长度是设计气味，不是正确性。

**为什么是 600**：一个职责的量级，人能一次读完、review 得动；也接近"一次 read_file
刚好装下"（600 行 × 平均 45 字节 ≈ 27KB < 36KB）。真正该拆的信号是
`outline` 里声明数超过 ~60、或单文件超过 2 倍预算。

## 4. 上下文预算的整体分工

| 机制 | 在哪 | 作用 |
| --- | --- | --- |
| 项目地图 | 初始 prompt，~10 行 | 从哪个文件下手 |
| 单次工具输出 | `MAX_TOOL_OUTPUT` 40KB | 防单个结果吃掉上下文 |
| 读结果预算 | `read_file` 36KB | 保证 footer 存活 |
| 压缩 | `AgentSession.compact` | 保留工作日志（改了哪些文件、计划、最近 gate） |
| 停滞判定 | `loop.ts` | 没新信息就停，别把步数烧在重复读上 |

## 5. 检索后端：为什么现在用纯 JS，什么时候换 ripgrep

### 5.1 实测（`F:/test`，2026-12-02）

| 操作 | 规模 | 耗时 |
| --- | --- | --- |
| `grep "_apply_scene_theme"` | 423 文件 / 34MB / 29 个 `.gd` | 84ms（含首次读盘） |
| `grep "func " --limit 200` | 同上 | 23ms |
| `glob "**/*.gd"` | 同上 | 9ms |
| `glob "game/scenes/*/scene.tscn"` | 同上 | 2ms |

结论：**这个量级换 ripgrep 没有可感收益**。rg 的进程启动本身就要 10ms 上下，
而一次工具调用是"一步"里的一环——省 50ms 对 400 步的回合没有意义。

### 5.2 那 rg 的优势在哪

| 维度 | 纯 JS（当前） | ripgrep |
| --- | --- | --- |
| 大仓库吞吐 | 线性，几千文件仍可接受；几万文件开始难说 | 多线程，几十万文件也是百毫秒级 |
| 忽略规则 | 硬编码 skip 列表（`.godot/.git/node_modules/.gamedream/dist/build`） | 尊重 `.gitignore`，语义更准 |
| 二进制安全 | 按扩展名白名单过滤 | 自动检测并跳过 |
| 多行 / PCRE | 逐行匹配 | 支持多行与 PCRE |
| 分发成本 | 零 | 多带一个 `rg.exe`（~4MB），绿色 exe 体积上涨 |
| 依赖风险 | 无 | `@vscode/ripgrep` 安装时按平台下载二进制，离线打包会失败 |

### 5.3 什么时候换（触发条件）

满足任一条再把后端换掉，并且**做成可回退**（有 rg 用 rg，没有走 JS）：

1. 单次 `grep` 稳定超过 1 秒（约等于 1 万文件 / 50 万行以上）；
2. 模型因为"命中太多"而反复收窄 pattern（说明需要更好的忽略规则，`.gitignore` 能帮上）；
3. 需要多行匹配（例如跨行的函数签名、`## 注释块`）。

接入方式（届时）：读 `GAMEDREAM_RG` 或 PATH 里的 `rg`，用 `--vimgrep --no-heading` 输出，
解析成同样的 `path:line: text`；解析失败就退回现在的 JS 实现。**工具的输出格式不变**，
所以换后端不影响提示词、不影响测试断言。

### 5.4 为什么不走 embedding 检索

Claude Code 的主路径是 ripgrep + glob + 让模型自己决定读什么（agentic search），
不是 embedding。用 embedding 索引仓库的是 Cursor / Copilot 那条路线，
前提是有常驻进程和预建索引。

对本项目：

| 维度 | grep/outline/glob | embedding |
| --- | --- | --- |
| 命中方式 | 代码标识符是精确字符串（`_apply_scene_theme`、`GAMEDREAM_ARENA_SCENE`），字面匹配就够 | 只在"不知道叫什么"时有优势 |
| 体积 | 零依赖 | onnxruntime + 20–100MB 模型 |
| 索引维护 | 无 | 每次写文件都要失效/增量重建 |
| Windows 分发 | 无风险 | native 模块，单文件分发容易踩坑 |
| 可解释性 | 命中就是命中，pattern 可调 | top-k 召回不可解释 |

**升级到 embedding 的触发条件**：出现 ≥10 条"按语义找得到、按关键字找不到"的实测样本
（例如"哪里处理精英怪刷新"，代码里叫 `_spawn_elite` 且注释没有"刷新"）。

## 6. 验收

| 场景 | 期望 | 测试 |
| --- | --- | --- |
| grep 命中符号 | 返回 `path:line: text`，远小于读全文 | `search-tools.test.ts` |
| grep 无命中 | 给下一步建议 | `search-tools.test.ts` |
| grep 正则写坏 | 当字面量，不失败 | `search-tools.test.ts` |
| grep 不扫镜像/构建产物 | 结果不含 `.gamedream` | `search-tools.test.ts` |
| glob `**` 匹配嵌套 | 命中深层路径并报总数 | `search-tools.test.ts` |
| glob `*` 只一层 | `*.gd` 不会命中原深层文件 | `search-tools.test.ts` |
| glob 排序 | 最近写的文件排第一 | `search-tools.test.ts` |
| outline | 有行号、无正文、默认不含 const/var | `search-tools.test.ts` |
| 超预算写入 | `[size]` 提示，>2 倍升级措辞 | `script-budget.test.ts` |
| review_diff | 末尾汇总超预算文件 | `script-budget.test.ts` |
| 大文件分页 | footer 存活、按 footer 续读接得上 | `read-page.test.ts` |

指标上看 `agent-metrics.md` 的 `firstChangeStep`（目标 ≤12）与
`read_file` 的调用占比——检索生效后，读文件次数应该显著下降。

## 7. 任务粒度：比机制更能决定成败

同一个项目、同一个模型，2026-12-02 连跑 5 轮：

| 写法 | 步数 | 首改 | 结果 |
| --- | --- | --- | --- |
| 「把 HUD 从 survivor.gd 拆出去」（8 函数 + 5 常量，跨 1800 行） | 43 | 27 | 0 写入，手动停 |
| 同上，重跑 | 39 | — | 0 写入，手动停 |
| 「只搬 `_refresh_hud_scene_label` 一个函数」 | 37 | 22 | `finished` |
| 「只搬 `_build_hud_panels` + 3 个常量，ART_VIEW_SIZE 传参」 | 42 | 7 | `finished` |
| 「只搬 `_dash_hud_text`」（5 行） | 21 | 11 | `finished` |

两条结论：

1. **步数不随代码量线性变化**。5 行和 43 行都落在 21–42 步之间——成本主要花在
   「每轮从零认识项目」（读文件、定位、确认类注册），不是花在打字上。所以
   「一次只搬一个小东西」几乎不额外花钱，但「一次搬太多」会让整轮直接失败。
2. **写清依赖边界能把首改从 22 步压到 7 步**。第三片最省（21 步），因为前两片的
   产物（`hud.gd`、转发模式）还在——项目里已有的模式会被复用。

### 7.1 产品化：Studio 的粒度提示

需求看起来是重构/拆分时（关键词见 `packages/studio/web/src/lib/refactor-hint.ts`），
输入框上方出现一行提示，点「补上边界说明」把这段追加进需求：

```
边界要求（重构类任务，实测能省约一半步数）：
1. 这次只动 <一个函数 / 一处逻辑>，不要顺手改别的。
2. 依赖边界：<哪些常量或成员可以一起搬；哪些必须留在原地、当参数传进去>。
3. 纯搬运不改设计：所有数值（颜色 / 尺寸 / 坐标 / 文案，包括字符串里的空格）逐字照搬。
4. 如果耦合太深搬不动，就在 finish 里说清卡在哪，不要交一个半成品。
```

设计上有三条克制：

- **不阻断发送**：识别宁可多报（"迁出去"这种也要认出来），漏报等于没做这个功能。
- **不自动改写需求**：只提供一键追加，尖括号留给作者填——每个重构的依赖边界都不一样，写死会误导。
- **只对重构类出现**：「加一个连杀奖励」这种功能需求不弹提示，否则等于噪音。

### 7.2 这条边界由谁定

机制只能**止损**（停在空转、拦住编造），不能替人决定"一轮做多少"。
`survivor.gd` 还剩 3400+ 行，真正该切的是战斗/灵脉/法宝这些系统，而不是继续抠 HUD——
那属于项目规划，工具链不该替它做决定。工具链能做的是：在需求写得太粗时提醒一句，
在需求写清之后别挡路。
