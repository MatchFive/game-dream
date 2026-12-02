# Agent 执行分析（agent-metrics）

> 状态：已实装（2026-12-01，commit `ef00283`）
> 入口：`gamedream report` · `GET /api/agent/metrics` · Studio 舞台「分析」页签
> 相关：[`loop-guard.md`](loop-guard.md)（循环治理）、[`agent-context.md`](agent-context.md)（上下文怎么组织）、
> roadmap `AS39`–`AS46`、代码 `packages/studio/src/agent-metrics.ts`

## 0. 结论先行

对 `F:/test` 12 轮真实运行的体检（`gamedream report --path F:/test`）：

```
轮次 12 · 步数 1597 · 调用 2418 · 成功率 63%
收工 2/12 · 有效写入 84 次（镜像 39） · 改动 16 个文件 (+2471 −1187)
验收：闸门全过 8/12 轮
空转：读预算 378、同参重复 352、路径不存在 66、模板缺失 44（共 890 次失败）
```

三条最有信息量的读数，也是这套体系存在的理由：

1. **闸门全过 8 轮，`finish` 只调了 3 次** —— 不是做不出来，是不知道什么时候收工。
2. **`compose` 45 次调用、0% 成功** —— 一个系统性的坏工具，占了"模板缺失"失败的全部。
3. **39/123 次写入落在 `.gamedream/` 镜像** —— 看起来在干活，游戏一点没变。

## 1. 为什么需要它

一轮 400 步 / 669 次工具调用的运行，界面上只有一句「步数熔断」。事后翻日志才发现：
41% 的调用是空的，15 次成功写入有 8 次写进了不生效的目录。

**"失败"这个词什么都解释不了。** 所以指标必须分到"病因"这一层，否则下次还是靠人肉翻 669 条调用。

它服务的三个具体场景：

| 场景 | 没有它会怎样 |
| --- | --- |
| 改提示词 / 改工具之后判断"到底好没好" | 只能看单轮感觉，改坏了也看不出来 |
| 解释"为什么又停了" | 一句「步数熔断」，人和模型都不知道该改什么 |
| 决定下一个优化做哪个 | 凭印象挑，容易修错地方 |

## 2. 边界（它不做什么）

- **不调用模型**：全部来自已落盘的事实，跑一次不到 1 秒。
- **不改工程**：只读，不会碰 `packages/**`、`modules/**`、`game/**`。
- **不评价画面**：视觉结论走 `verify --visual` 与人工复核。两套口径分开，不互相冒充。
- **不替代 `verify`**：闸门是"能不能跑"，这里是"跑得费不费劲"。两个都要看。

## 3. 数据来源与不可篡改约定

| 文件 | 提供什么 |
| --- | --- |
| `.gamedream/studio/agent/<batchId>/batch.json` | 为哪条需求跑、步数上限、状态、报告（`usage` / `gates` / `missingMarkers`） |
| `.gamedream/studio/sessions/<runId>.jsonl` | 逐调用事实：工具名、`ok`、错误文本、写操作路径与 `+a −b` |

三条约定：

1. **指标必须能指回某条事件**。报告里每个数字都能用同一份 jsonl 复算；算不出来的就不写。
2. **统计不复用喂给页面的 `entries`**。`entries` 只回最近 200 条（一轮 2381 条事件时，
   按它统计会把 8 个文件报成 1 个），所以 `activity.ts` 在解析整份文件时顺带汇总
   `SessionTranscript.changes`，截断只影响流水，不影响统计。
3. **口径只有一份**：`packages/agent/src/harness/tool-kinds.ts` 定义 `WRITE_TOOLS` 与
   `isMirrorPath()`，循环的空转计数、压缩工作日志、执行分析、CLI 写工具四处引用同一个常量。
   它们分头定义时不会报错，只会让"报告说没改、循环说改了"这类矛盾悄悄发生。

## 4. 指标口径

### 4.1 单轮（`RoundMetrics`）

| 字段 | 定义 | 注意 |
| --- | --- | --- |
| `steps` | `step/start` 的计数 | 一步可并发多个调用，不能用调用数代替 |
| `calls` / `ok` / `failed` | 成功/失败的 `tool/result` 条数 | 以工具返回的 `ok` 为准，不以"报没报错"为准 |
| `okRate` | `ok / calls` | `calls = 0` 时不显示百分比（显示 `—`），不能当 0% |
| `firstChangeStep` | 第一次**有效**写入发生在第几步 | 只算写进真实源码的，写镜像不算 |
| `stepsPerChange` | `steps / effectiveWrites` | 衡量"改一次要探索多久" |
| `writes` | 全部成功写入次数 | 含镜像 |
| `effectiveWrites` | 写进 `modules/`、`game/` 等真实源码的次数 | |
| `mirrorWrites` | 写进工具链镜像（`.gamedream/modules`、`.gamedream/templates`）的次数 | **>0 即为高危**，见 §6。注意 `.gamedream/art-index.json`、`plan.json`、`*.md` 是合法可写状态，**不算**镜像 |
| `files` / `added` / `removed` | 按文件聚合的改动 | 来自写操作结果里的 `(+a −b)` |
| `compacts` | 上下文压缩次数 | ≥5 次说明单轮塞太多文件 |
| `guards` | 被守卫拦下的分类计数 | `dup-call` / `cycle` / `no-progress` |
| `waste` | 失败按病因拆分 | 见 §5 |
| `gates` / `missingMarkers` | 结束时的验收闸门与缺标记 | 来自 `report.verify` |
| `durationMs` | `finishedAt - startedAt` | 老批次可能缺 `finishedAt` |

### 4.2 汇总（`AgentMetrics`）

- `totals`：跨轮相加；`okRate` 用总成功/总调用，**不是各轮成功率的平均**（长轮权重应更大）。
- `outcomes`：`finished` / `stalled`（原地打转）/ `no-write`（只看不改）/ `max-steps` / `budget` / `unknown` 的轮数分布。
- `byTool`：按工具合并的调用数、成功率、失败病因；按调用数降序。
- `byRequest`：同一条需求跑了几轮、总共烧多少步——**返工率的直接读数**。
- 趋势：轮数 ≥4 时，前一半 vs 后一半比成功率、空转率、收工率、首改步数、步/次写入。

### 4.3 什么不算（防误读）

- **`unknown` 不等于失败**：老轮次的会话里没有 `turn/end`，只能记未知，别当成"没做完"。
- **闸门全过 ≠ 交付**：闸门只证明工程能跑，`finish` 才代表 agent 认为需求做完了。
- **镜像写入 ≠ 白干**：对游戏零影响，但可能对 kit 有意义；所以单独计数而不是并入失败。

## 5. 空转分类（`WasteKind`）

按错误文本判定，**顺序即优先级**（先匹配先算）：

| kind | 判定关键字 | 典型来源 | 处置方向 |
| --- | --- | --- | --- |
| `readBudget` | `Read budget exhausted` / `consecutive steps without…` | 旧的读预算硬拒 | 已改为只警告（AS39） |
| `dupCall` | `已经试过` / `参数完全相同` | 判环守卫回放/拒绝 | 提示"换参数、换工具" |
| `missingPath` | `not a file` / `No similar path exists` | 模型猜路径 | 错误里给候选路径（AS40） |
| `missingFile` | `ENOENT` / `template.yaml` / `skill kit not found` | 镜像/依赖缺失 | 自愈或直接说明不可用（AS40/AS45） |
| `denied` | `Permission denied` / `approval` | 权限策略 | 检查策略是否过严 |
| `scriptError` | `check failed` / `Parse Error` / `SCRIPT ERROR` | 写坏 GDScript | 回滚 + 报具体行（AS44） |
| `editMismatch` | `old_string not found` / `old_string appears` | 锚点没抄对 | 提示重新读取目标片段 |
| `escape` | `path escapes project` | 路径越界 | 路径规范化 |
| `other` | 兜底 | — | 先看样本再决定 |

新增分类的前提：**能给出不同的处置**。只换个名字的分类没有价值。

## 6. 诊断规则与阈值

阈值取自实跑分布（成功率 63%、空转 37% 是"明显坏了"的样本），不是拍脑袋：

| 条件 | 严重度 | 说明 | 处置 |
| --- | --- | --- | --- |
| `mirrorWrites > 0` | high | 写进 `.gamedream/` 对游戏零影响 | 检查是否有工具绕过 `mirrorWriteDenied` |
| 失败率 > 25% | high | 大量无效重试 | 先修"错误信息不可操作"那一类 |
| 收工率 < 50% | high | 跑完了但没交付 | 看闸门与计划：口径不清会一直试探 |
| `missingPath > 0` | medium | 模型在猜路径 | 错误带候选；提示先 `list_files` |
| 平均 `firstChangeStep` > 12 | medium | 迟迟不动手 | 需求里点名要改的文件（AS46） |
| 同需求多轮 | medium | 重跑没带交接 | 已实装交接（AS41） |
| 单轮 `compacts ≥ 5` | low | 上下文反复丢 | 压缩已保留工作日志；考虑拆需求 |

诊断输出必须带三样：**标题（症状）+ 证据（数字）+ 处置（动作）**。只给症状等于没给。

## 7. 入口与用法

三处入口共用同一套计算函数，**不允许各算各的**：

```bash
# 全量体检；有 high 项时退出码 4，可用于 CI 卡口
gamedream report --path F:/test

# 只看某条需求 / 最近 N 轮
gamedream report --path F:/test --request request-2
gamedream report --path F:/test --limit 5

# 机器可读：存基线、喂给其它脚本
gamedream report --path F:/test --json > tmp/baseline.json
```

- HTTP：`GET /api/agent/metrics?request=<id>&limit=<n>` → `{ metrics, findings }`
- 界面：舞台页签 **分析**，可切「全部轮次 / 只看这条需求」，右上角刷新

报告结构（文本模式）：总览 → 趋势 → 工具成功率 → 空转构成 → 逐轮 → 按需求 → 诊断。

## 8. 基线（2026-12-01，`F:/test`）

采集命令与原文：[`docs/evidence/as42-agent-metrics/`](../evidence/as42-agent-metrics/README.md)。
**改完任何东西都用同一条命令重跑，只看「趋势」那两行是否真的变好。**

| 指标 | 值 |
| --- | --- |
| 轮次 / 步数 / 调用 | 12 / 1597 / 2418 |
| 工具成功率 | 63% |
| 收工 | 2/12 |
| 有效写入 / 镜像写入 | 84 / 39 |
| 改动 | 16 个文件 (+2471 −1187) |
| 闸门全过 | 8/12 轮 |
| 空转 | 890 次（37%） |

工具维度（只列有问题的）：

| 工具 | 调用 | 成功率 | 主要病因 |
| --- | --- | --- | --- |
| `read_file` | 1238 | 63% | 读预算 256、同参重复 141 |
| `list_files` | 769 | 57% | 同参重复 206、读预算 117 |
| `compose` | 45 | **0%** | 模板缺失 39 |
| `write_file` | 43 | 60% | 脚本报错 15 |
| `check_script` | 19 | 37% | 镜像缺失 5、同参重复 4 |
| `mcp` | 7 | 14% | 权限拒绝 5 |

趋势（前 6 轮 70 次调用 → 后 6 轮 2348 次调用）：成功率 91% → 62%，空转 9% → 38%，
首改步数 17 → 30，步/次写入 11.0 → 20.6。恶化与"后 6 轮是大需求 + 三个结构性病因"同时发生。

## 9. 复盘：五个病因与整改映射

一次 400 步的运行（`agent-mx4p5l9q-98d9c0`）：669 次调用里 275 次失败（41%），
15 次成功写入有 8 次落在镜像；改动实际是 **8 个文件 +1723 −359**，但界面写成"1 个文件"。

| # | 病因 | 证据 | 整改 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | 读预算硬拒造成死锁：要改得先读，读被拒 → 换路径再读 | 116 次被拒 | 只警告不拦；由空转早停止损 | AS39 已完成 |
| 2 | 没有停滞判定：被拒也要磨到 400 步 | 400/400 | 两条闸：30 步无新信息 → `stalled`；80 步无写入 → `no-write`（首版只判"无写入"，误杀过一轮分页读大文件） | AS39 已完成（12-02 修正口径） |
| 3 | 镜像目录被当成源码：compose 坏了 → 直接改镜像 | 8 次写入落镜像 | 拒写镜像 + 给真实路径 + scaffold 自愈 | AS40 已完成 |
| 4 | `not a file` 不给候选：换前缀试 11 次 | 18 次 | 错误里带最近路径 | AS40 已完成 |
| 5 | 压缩丢工作日志：压 31 次，忘记写过什么 | 31 次 | 压缩时合成工作日志 | AS41 已完成 |
| 6 | 重跑不带交接：同需求 6 轮，留下 6 个半成品 loader | 6 个文件并存 | retry 注入上一轮改动与停止原因 | AS41 已完成 |
| 7 | 总结只统计尾部：8 个文件报成 1 个 | 1 vs 8 | `changes` 全量统计 + 截断标注 | AS42 已完成 |
| 8 | 收工提醒只发一次 | 闸门过 8 轮、`finish` 3 次 | 按间隔重提 | AS41 已完成 |

## 10. 整改清单（已实装 2026-12-01）

| ID | 事项 | 为什么 | 验收标准 | 状态 |
| --- | --- | --- | --- | --- |
| AS43 | 交付纪律：闸门全过且改动过文件时允许 `finish`；未勾计划**只提示不拦**，并把未勾项写进 finish 输出 | 8 轮闸门全过却收不了工 | 未勾计划时能 finish；输出含未勾项；不勾计划仍拦 | Done（5 条单测 `finish-decision.test.ts`） |
| AS44 | 写坏回滚：`write_file` 写完 `.gd` 立刻 `--check-only`，失败则恢复旧内容（新文件则删除） | 15 次写出无法解析的 GDScript，坏文件留在原地 | 回滚后可恢复；新文件被删除；通过时内容保留 | Done（3 条单测 `write-rollback.test.ts`） |
| AS45 | 工具按项目状态裁剪：kit 镜像缺失时 `compose` 不进工具列表（提示词同步） | `compose` 45 次 0%，还诱导模型去改镜像 | 镜像缺失时无 `compose`；补回后自动恢复 | Done（3 条单测 `tool-selection.test.ts`） |
| AS46 | 项目地图重写：结构优先（顶层 → 模块入口 → 游戏目录/已有场景 → 建议起点），约 10 行（每模块一行） | 原实现按字母序取前 120 条，`assets/` 吃满预算，`modules/` 进不来；首改平均 27 步 | 地图含模块入口与场景 id、不含资产；空工程不崩 | Done（2 条单测 `project-map.test.ts`） |

> AS43–AS46 的**机制**已实装并有单测；**效果**（收工率 ≥60%、首改 ≤12 步）需要在下一批真实运行后用
> §8 的同一条命令复测。`compose` 调用数归零可以直接从报告里看到。

## 11. 维护约定

1. **新增指标**：先改 `agent-metrics.ts` 的类型与 `collectAgentMetrics`，再让 CLI/HTTP/UI 三处自动拿到；
   不许在界面里另写一份计算。
2. **改"什么算写"**：只改 `packages/agent/src/harness/tool-kinds.ts`，其余四处是引用。
   `tool-kinds.test.ts` 钉住集合内容与镜像判定（含 `.gamedream/art-index.json` 这类不该算的路径）。
3. **改阈值**：先在真实项目上跑一次报告，把结果贴进 commit；阈值改动要说明依据。
4. **每次发版**：`gamedream report --json` 存一份到 `tmp/`，与本文件 §8 对比，退化就查。
5. **文档里的数字必须当场跑一遍**（这条沿用 `progress.md` §9）：抄旧数字等于造假。
6. **"文档说修了"要能被机器核对**：`pnpm audit:remediation` 把每条整改映射到
   「代码符号 + 测试断言」，缺一条就退出码 1。新增整改时同步加一行——只写文档等于没改。

## 12. 已知局限

- 只有 `batch.json` 与 `sessions/*.jsonl` 都存在时才算得准；老轮次缺会话文件时只统计步数与结局。
- 工具级只统计调用与结果，不含 token；成本看 `usage`（有则显示，缺失时显示未知，不用 0 冒充）。
- 不判断"改动是否符合需求"：那是验收与人工复核的事。
- 镜像写入的判定是"`.gamedream/` + `modules|templates` 子目录"（`isMirrorPath`）。若将来新增
  其他不可写镜像目录，改 `tool-kinds.ts` 里的 `MIRROR_DIRS` 一处即可。
