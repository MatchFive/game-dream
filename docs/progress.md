# 项目进度表

> 基线：`master`（2026-11-28）· 本表是「现在该做什么」的一页视图
> 完整历史、验收细节与证据在 [`roadmap.md`](roadmap.md)；ID 与 roadmap 共用，不重复定义。

## 0. 硬约束（不可协商）

> 2026-11-28 补记：场景库已搬进项目（`<project>/game/scenes/<id>/`），不再是
> `.gamedream/studio/exports` 下的独立工程——见 `docs/evidence/s16-scenes-in-project/`。
> 证据里的场景一律由项目 agent 产出（trace 重放），外部 agent 不再手写场景 spec。
>
> 同日：CLI 也有 `--project` 出口，Studio 与 CLI 走同一组函数
> （`studio/src/scenes.ts` 的 `buildScene` / `exportScene`）——见 `docs/evidence/s17-cli-project/`。

**所有涉及游戏本身的实现——玩法、关卡、场景、模板脚本、美术、游戏侧测试——只能由项目
内置 agent 执行。** 外部编码 agent（WorkBuddy、Claude Code、Copilot 等）只能走三条通道：

| 通道 | 做法 | 产物 |
| --- | --- | --- |
| 改项目代码 | 直接改 `packages/**`、`scripts/**`、`docs/**` | 工具能力 |
| 发需求 | `dream request new --title ... --prompt ... --accept ...` | `requests/<id>.json` |
| 调项目 agent | `dream request run <id> --out <dir>` / `dream develop ...` | 游戏实现 + 运行记录 |

禁止：直接写 `templates/**`、`modules/**`、`skills/**`、`fixtures/contracts/**`；
往 `.gamedream/**`、`game/build-assets/**` 放美术/音频/场景；手写 `.tscn` / `.unity` /
`.gd` / `.cs` 到仓库。

判定：`pnpm check:boundaries`（CI 必跑）。规则全文见 [`boundaries.md`](boundaries.md)，
给编码 agent 的速查版见 [`../AGENTS.md`](../AGENTS.md)。

> 写**生成器**（导出器里拼 `.tscn` 的代码）合法；写**产物**（手搓一个 `.tscn`）不合法。

## 1. 一页进度

| 主线 | 范围 | 进度 | 状态 |
| --- | --- | --- | --- |
| M0 跨平台正确性 | 统一 `copyPath`、Windows CI、中文路径 | 5/6 | Done（X5 噪声项留 backlog） |
| M1 Agent 运行生产化 | 预算、队列、审批策略、崩溃回收、重试、**执行分析** | 9/9 | Done（AS42 分析体系 + 基线） |
| M2 验证与试玩闭环 | Godot/Unity runtime、G6 视觉门、MCP 回归 | 7/7 | Done |
| M3 资产管线 | 动画/图集/BGM/SFX/绑定 | 16/18 | 差 AS3（缺模型）/ AS6（3D） |
| S 场景构建 | 求解器 → 引擎工程 → 数据管道 | 16/18 | **当前主线**（差 S3 Unity / S6 训练） |
| M4 内容深度 | 7 类游戏模板的短局循环 | 5/5 | Done |
| M5 平台扩展 | Unity/Unreal/3D/协作 | 0/4 | Backlog |

当前硬指标（可复跑）：

```
pnpm typecheck / build              9 包通过
pnpm test                           704 passed / 15 skipped / 0 failed
scene 三示例（河湾村/石十字镇/湖畔小村）  闸门全 PASS，入口可达率 1.0
真实 Godot 4.4.1 导出（六场景）      nav 32/32、65/65、15/15、33/33、60/60、72/72
CI scene-export job                 有引擎跑真机加载；无引擎仍导出六工程做结构核对并写明 skip
  海岸 / 城墙 / 三级台阶            walls=22、cliffs=28 碰撞体与 layout 逐项相等
  地形 / 道路 / 道具三层             道具 84/99/37/97/113/91 格，与 layout.props 相等
  楼层进引擎                         floors 和，与 layout 相等
  附加节点进引擎                     lights/zones/markers 与 kit 声明逐项相等（六场景全绿）
  交互点进引擎                       interactions 4/4/1/4/4/5，kind 集合与 layout 相等
真模型重跑五条"地形"需求            5/5 过闸门，三条 unmet 归零
Studio 导出按钮（产品路径）          26 实例 / 6912 地形格 / nav 26/26
项目内加载场景（真实工程）        0 ERROR；buildings 22 / nav 22/22 / atlas true
CLI `--project` 建进真实工程        0 ERROR；res://game/scenes/harbour-quarter；工程根 project.godot 未改
badcase 看板（演示数据可复现）       29 场景 / 26 过 / 3 未过 / 24 带 unmet；missing-required×3、no-buildings×3
真模型重跑两条"路宽"需求            2/2 过闸门，unmet 归零（宽阔→6、狭窄→2/1/13）
交接检查（2026-11-30）              三个场景全部 10/10：sect-arena-art / sect-twin / riverside-town
  真美术导出（两套 kit）            地形 6 种 + prefab 6 个 + 道具 5 种真图；Godot nav 35/35、18/18、56/56
  骨架 preset                       center（中心台）/ twin（双台对峙），页面与 CLI 都能选，重解不调模型
  素材体检 `scene assets verify`    14~15 项，语义（"灰石板路"不像 water）/ 重复（两栋楼同一张图）都能报
```

## 2. 现在能做什么

已经能用、且经过真实引擎验证的能力（不要当待做项重新规划）：

- `dream scene build --prompt "临河小镇…" --project <root>` → `SceneSpec` → 布局 →
  **项目里的场景**（`game/scenes/<id>/`，游戏侧 `preload("res://game/scenes/<id>/scene.tscn")`）；
  `--out` 仍是独立工程出口（想单独打开看时用）
- 工程内容：`TileMapLayer` ×3（地形/道路/道具）、`prefabs/*.tscn` 实例、碰撞、正门 Marker、
  `NavigationRegion2D`（出生点到每栋建筑的门都能寻路）、四面边界墙
- 闸门 10 类（越界/重叠/压水/门口被堵/不可达/空场景/过密/过疏/缺要素/城墙围死）+ 形态指标
  （`streetWall` / `courtyards` / `standalone` / `attachedShare`）
- 每次尝试写 trace → `dream scene dataset` 出统计、SFT 样本、偏好对
- Studio `/scenes`：列表、布局预览、闸门详情、人工评审、**导出 Godot 工程**
- `dream scene art`：按 kit 逐 prefab 生成 3/4 视角贴图（自动注入透明分支 + 裁边 + manifest），
  项目能力而非一次性脚本；旧的 `scripts/scene-art-ai.mjs` 已删除
- `dream scene batch`：批量跑需求（真模型/桩模型皆可）→ trace → 统计 → SFT/偏好对；
  首批 24 条真实样本已入库（`docs/evidence/scene-batch/`）
- `spec.unmet[]`：模型必须声明"这份 format 做不到"的需求；统计、CLI、Studio 场景页可见。
  重跑同一批：19/25 样本带 unmet，且表述准确（城墙/海岸/崖/等高线/水渠/仓库…）
- **地形与边界**：`water: "coast"`（海沿一边铺开、起伏岸线、岸边一格沙）、
  `walls`（贴建成区成环、路口自动开门、导出 `TownWalls` 碰撞体与 `Gates` 标记）、
  `elevation`（按 `step` 切台阶、崖线错开走等高线、路穿崖处变坡道、导出 `Cliffs` 碰撞体）；
  城墙外留一圈田野。证据 `docs/evidence/s13-terrain/`
- **道具进引擎（2×2 贴花）**：`Props` 节点下每件一个 `Sprite2D`，共用一张
  `props.png`（每格 2×tileSize，底边对齐、向上溢出）；素材道具等比 fit，程序图标缩到 1.5 格
  （铺满 2×2 会把路灯放大成黄柱子）。地形图集回到两层。
  证据 `docs/evidence/t3-props-2x2/`（`s15-props/` 是 1 格瓦片时代的样子）
- **场景属于项目**：场景库在 `<project>/game/scenes/<id>/`（`scene.json` + 预览 + 引擎文件），
  `index.json` 给游戏侧发现；导出走 `res://game/scenes/<id>/scene.tscn`，真实 `dream create`
  工程里 0 条 ERROR 加载、nav 22/22。证据 `docs/evidence/s16-scenes-in-project/`
- **色调协调二次排序**：候选按 `置信度 × 0.65 + 协调度 × 0.35` 排，协调度用候选平均色
  与"这套 kit 最大一张建筑立绘"比色相/饱和度/明度（软扣分，不硬拉到同色）。
  同一批素材重挑：road 从暖棕木纹变青石（harmony 0.79）、wall 卵石墙 0.99。
  证据 `docs/evidence/t5-harmony/`
- **素材挑选也是 agent 能力**：`dream scene assets terrain` 让视觉模型从 A 层图块里按语义挑地形
  （16 格一批、图集并发 3、`kit.style` 写进提示词），自己生成 `terrain-picks.json` 并导入；
  仓库里不再有任何写死的图集坐标。三条硬规则兜住模型的两类错：A2 单元只取下半、
  黑块/透明窗口直接丢弃、风格不符的材质排除。证据 `docs/evidence/t3-agent-picks/`
- **素材库页面**（Studio `/library`）：缩略图网格 + 类型/语义/图集过滤 + 详情；
  选中写进 URL；**prefab 建议可人工改**并写回索引（模型会把十几块都建议成同一个，
  必须能纠）。缩略图现场裁、素材库路径失效会显式提示。证据 `docs/evidence/t2c-library/`
- **素材理解与索引**：`dream scene assets index` 切片 + 视觉模型逐块分类（kind/label/tags/prefab），
  产出可查询的 `art-index.json`；`find` 按语义检索，`apply` 直接落成某个 kit 的立绘。
  一张图集 88 个精灵：building 31 / prop 22 / gate 8 / terrain 8…，模型自己认出
  "铁匠铺""两层灯笼酒肆"。证据 `docs/evidence/t2-art-index/`
- **真 tileset 接入**：外部素材库（96×96 单元）→ `dream scene tiles import` 按选取表切成
  32px 瓦片 → 导出器 `TileMapLayer` 直接用真美术，没有素材的地形继续程序生成。
  新增中式套件 `village-cn`（几何同欧式，换画风配色）。证据 `docs/evidence/t1-art-tiles/`
- **CLI 与 Studio 同一个出口**：`dream scene build --project <root>` 直接落进项目（目录名取
  `spec.id`，`--id` 指定、`--replace` 复用并清旧 prefab）；两条产品路径调的是同一组函数，
  不会各写一套。证据 `docs/evidence/s17-cli-project/`
- **场景交互点**：`kit.prefabs[].interactions[]`（rest/shop/trade/worship/craft/fish）→
  `layout.interactions[]`（落在正门那一格）→ 导出 `Area2D` + `metadata/kind`；
  新闸门 `interaction-blocked`，指标 `interactions`/`interactionKinds`。证据 `docs/evidence/s11-interactions/`
- **prefab 附加节点**：`kit.prefabs[].nodes[]`（light/area/marker），位置按 footprint 比例，
  `anchor: "entrance"` 的节点跟着门走；导出成 `PointLight2D`/`Area2D`/`Marker2D`，
  引擎自检点数与 kit 声明对账。证据 `docs/evidence/s9-prefab-nodes/`
- **路网参数**：`roads: { mainWidth, streetWidth, spacing }`（默认 4/2/18，间距下限 13），
  窄街老城与宽阔大道是同一套代码的两种参数；顺带修掉路面偏一格、每排尾巴空 4 格。
  证据 `docs/evidence/s14-roads/`
- **badcase 看板**：`/scenes/insights` 按闸门与 unmet 聚类（括号注释剥掉再聚、
  原话保留），点开看布局与评审，一簇样本可导出 JSONL；选中写进 URL 可分享。
  证据 `docs/evidence/d2-insights/`
- **天际线**：楼层 = 聚落规模 × 临街性质（城 3–4 / 次级街 2–3 / 背巷 1–2 / 营地全 2 层），
  判断依据写进 `building.band` 可追溯；预览按楼层投长影，导出写 `metadata/floors`。
  证据 `docs/evidence/s7-skyline/`

## 3. 当前焦点

1. **S3 Unity 导出** —— 产品定位是"Unity/Godot 双引擎"，现在只有 Godot 一半。
   地形/墙/台阶已经在引擎无关层（`SceneLayout`）里表达完整，第二个出口可以直接吃同一份 layout。
   **阻塞**：本机没有 Unity 安装（`/c/Program Files` 下无 `Unity`，settings 里 `unityBin` 为空），
   只能写代码不能真机验收——按"不为看起来完成补 mock"的约定，先不硬做。
2. **场景还没被游戏引用** —— `index.json` 只是接口，把场景接进 `main.tscn`（进关卡、切场景、
   传交互点）属于游戏实现，必须走 `dream request`，不能由我改 `templates/**` / `modules/**`。
3. **跑全量素材索引** —— 机制和浏览页都通了（现 3 张图集 / 260 精灵），但剩下 213 张没跑
   （~1300 次模型调用，且没有断点续跑）。页面里也只能看，不能触发建索引。

## 4. 待做需求

规模：**S** ≤ 1 天 / **M** 2–3 天 / **L** 1 周以上。价值一列写"不做会怎样"。

### P0 · 不做就不能用

| ID | 需求 | 价值（不做会怎样） | 验收标准 | 依赖 | 规模 |
| --- | --- | --- | --- | --- | --- |
| S3 | Unity 导出：`.unity` + prefab 实例 + NavMesh | 一半用户进不来；同一份 layout 只能出 Godot。**注意 `@gamedream/unity` 是游戏模板的 Unity 构建（compose/build/smoke），不导出场景**——`packages/scene/src/export/` 只有 `godot.ts`，场景出口目前单一 | Unity EditorVerifier 打开导出工程；建筑数/Marker 数与 layout 一致；NavMesh 采样到每个门 < 0.5m | 地形/墙/台阶已在 layout 层就绪 | L |

### P1 · 明显提升价值

| ID | 需求 | 价值（不做会怎样） | 验收标准 | 依赖 | 规模 |
| --- | --- | --- | --- | --- | --- |
| T2b | 跑全量素材索引（216 张） | 断点续跑已做（`--out` 已有索引即当起点，跳过已索引并合并），现在 **5 张 / 465 精灵**；剩下 211 张约 1.5–2 小时模型调用，随时可中断 | 跑完 216 张，且中途中断不丢已索引结果 | 模型额度 | S |
| S10 | 场景片段/模块复用 | 逐栋生成不可控；真实关卡是"广场围合、码头区、市场街"这类模块拼的 | `segments/` 定义 + 拼装规则；trace 记录用了哪些片段 | S7 | L |
| S8 | 世界地图与区域连接 | 只能造单点聚落；RPG 需要"多场景 + 连接" | `WorldSpec`（聚落 + 道路 + 地形带）→ 世界布局；每个聚落可单独展开；导出含区域跳转标记 | S3 或 S2 | L |
| U1 | Studio 场景编辑（拖拽/微调） | agent 出的布局总要人修两笔；不能改就只能重生成 | 拖动建筑、改朝向、**编辑后重新校验**都已做（AS25/AS26）；剩数值微调（键盘改坐标）与跨场景复制 | — | L |
| R5 | 导出工程版本迁移 | Godot 小版本升级后 `.tscn`/TileSet 格式可能漂移 | 固定 `format=3` 校验 + 目标版本声明；升级时有回归用例 | — | S |
| AS43 | 交付纪律：闸门全过即可收工 | 12 轮里 8 轮闸门全过，`finish` 只调了 3 次——不是做不出来，是收不了工 | 这些轮次能跑到 `finish`；总结列出未勾计划项；同需求收工率 ≥60% | — | S |
| AS44 | 写坏回滚：先校验再落盘 | 15 次写出无法解析的 GDScript，坏文件留在原地，项目直接不可运行 | 写坏不再让项目停在不可运行状态；回滚事件进会话与审计 | — | S |
| AS45 | 工具按项目状态裁剪 | kit 镜像缺失时 `compose` 必然失败：全项目 45 次调用、0% 成功 | 同一项目里 `compose` 调用数为 0；镜像修好后自动恢复 | AS40 | S |
| AS46 | 任务开始注入项目地图 | 平场首次改动在第 27 步，时间花在猜目录上 | 平均 `firstChangeStep` ≤ 12（基线 27） | — | M |
| D1 | 真模型跑量 | `boundaries.md` 引用了 D1（真实样本），但 §4 表里没有这一行——训练与提示词优化都没有靶子 | ≥100 条真实 prompt 的 trace 进 dataset；通过率/失败分布可统计 | 模型额度 | M |

### P2 · 长期 / 外部依赖

| ID | 需求 | 状态 | 阻塞原因 |
| --- | --- | --- | --- |
| T8 | `wall` 地形缺可用素材 | Blocked | `01_通用图块` 里的 `Auto-tile-A4-Walls-*` 是 RPG Maker 的**立面墙**图集（每格是一整段墙：檐口 + 墙身 + 墙脚砖），切碎当俯视墙带只会得到带框的黑条。需要「俯视石墙/砖墙的平铺纹理」——现有素材库里没有 |
| S13 | `ring` 外圈比例（建筑带 vs 空场） | Backlog | 台-环间距与环宽已调（0.125×短边 / 主甬道宽-2）；剩下"环外 22 格建筑带该排几排、还是留空当跑动区"是审美选择，得有人看过再定 |
| S6 | 布局模型训练 / 监督微调 | Backlog | 需先有量：≥500 通过样本、≥200 偏好对，且必须留 held-out 评估 |
| AS3 | AI 文本音效 | Blocked | 本机无 Stable Audio checkpoint；接入路径已写在 `docs/comfyui-audio-animation.md` |
| AS6 | 3D 资产（glTF/LOD/骨骼） | Backlog | 与场景主线无共用管线，需独立设计 |
| S12 | Unreal 场景导出（引擎适配器） | Backlog | 依赖 Unity 侧先跑通同一套 layout 抽象 |
| X5 | 重复 scaffold 告警 | Backlog | 噪声问题，不阻塞主流程 |
| U2 | Studio 远端化（鉴权/多用户） | Backlog | 目前只绑 localhost；公网暴露前必须有认证与沙箱 |

## 5. 数据飞轮现状

| 环节 | 状态 | 数字 |
| --- | --- | --- |
| 采集 | ✅ 可用 | 每次构建/重试/评审都写一行 trace（`origin` 区分 agent/manual） |
| 统计 | ✅ 可用 | `dream scene dataset`：通过率、失败分布、确定性、评审分布 |
| 导出 | ✅ 可用 | SFT（只收过闸门样本）+ 偏好对（闸门 pass/fail、人工 good/bad） |
| **样本量** | ⚠️ 起步 | 真实模型 30 条（首批 24 + 地形回归 6），通过 26；离 500 还差一个数量级 |
| 训练 | ⛔ 未开始 | 门槛见下 |

起步门槛（经验值，需用 held-out 集验证，不是拍脑袋的承诺）：

- 布局 spec 生成（SFT）：**≥ 500 条通过闸门的样本**，覆盖 village/town/city/camp 四类
- 偏好对：**≥ 200 对**，且 good/bad 来自同一 prompt 的不同尝试
- 评估：固定 20 条 held-out prompt，比较"闸门通过率 + 人工评审通过率"，不看 loss

## 6. 阻塞与外部依赖

| 项 | 影响 | 现状 | 解法 |
| --- | --- | --- | --- |
| Stable Audio checkpoint | AS3 无法落地 | 节点在、模型缺 | 下载 1–4GB checkpoint（可能需 HF 授权） |
| 美术资源 | 全量索引（4/216 张已跑，212 未跑） | 索引机制已通，只是没跑完；且缺断点续跑 | 分批跑 + 已索引跳过（T2b） |
| Unity 许可 | S3 只能本机验证 | 本机可 batchmode | 若要 CI 化需 self-hosted runner |
| 真实模型额度 | D1 的样本量 | MiniMax 已配 | 按 100 条 prompt 估一下 token 成本再跑 |

## 7. 明确不做（当前阶段）

- 不做"一句话直接出成品游戏"：当前定位是**场景与资产的可编辑工程**，不是成品发行。
- 不做云端多租户：Studio 只绑 localhost，远端化前不接外部流量。
- 不在 Unity 出口跑通前启动 UE/3D：先让第二个出口真的可用，再摊第三条链路。
- 不为"看起来完成"补 mock：宁可在表里标 Blocked。

## 8. 场景交付（2026-11-30）

这一轮把"能生成场景"推进到"**能交给地编接手**"，操作文档见 [`handoff.md`](handoff.md)。

| 能力 | 位置 | 状态 |
| --- | --- | --- |
| 两种布局语法 | `kind`：聚落（village/town/city/camp）/ 空地（arena） | Done |
| 演武场三种骨架 | `preset`：center / twin / ring | Done（页面可选） |
| 三套 kit | village-euro / village-cn / sect-arena | Done |
| 真美术接入 | `scene assets terrain / index / apply / props` | Done（4 张图集 / 361 精灵，212 张未跑；见 T2b） |
| 素材体检 | `scene assets verify` | Done |
| 交接检查 | 导出时 10 条，CLI 与 Studio 都打 | Done |
| 场景页预览 | 真瓦片 + 真立绘 + 道具 + 门洞 + 锚点 | Done |
| 空地表现 | 大块绿地切成 5 格田垄、块间留 1 格缝（露出地面色） | Done |
| 道具占地 | `layout.props.footprint`；按 2 宽 × 3 高（含向上溢出一格）避让 | Done |
| 两种聚落骨架 | `preset`：`grid`（十字主路 + 街网）/ `highstreet`（一条主街 + 农田） | Done（页面按 kind 分组） |

交接检查十条，每条都对应一种"不报错但产物是坏的"：

```
tiles-complete  漏格（引擎里是纯色空洞）      entrances-free  门开在墙里/房子里
tileset-unique  重复坐标（调色板出现空瓦片）   names-readable  节点名认不出是什么
tiles-native    素材尺寸≠格子尺寸（重采样糊）  prefabs-present 引用了没写出来的 prefab
tiles-usable    素材太暗/太亮/透明（一条黑杠） script-guarded 验收脚本在编辑器里 quit()
instances-match 实例和布局对不上（偏移/少栋）  walls-gated     有墙没门（把人关在里面）
```

三个场景的验收（可复跑）：

```
sect-arena-art  70×60  35 栋  Handoff 10/10  Godot SCENE_OK=1  nav 35/35
sect-twin       70×60  18 栋  Handoff 10/10  Godot SCENE_OK=1  nav 18/18
sect-ring       76×64  39 栋  Handoff 10/10  Godot SCENE_OK=1  nav 39/39
riverside-town 108×76  56 栋  Handoff 10/10  Godot SCENE_OK=1  nav 56/56
```

**已知未做**（全部进 §4 台账，这里只留索引，避免两处各写一份）：

- `S3` Unity 场景导出（`@gamedream/unity` 只做游戏模板，不导场景）
- `T8` `wall` 地形缺可用素材（Blocked：A4-Walls 是立面墙图集，切碎当俯视墙带是黑框）
- `S13` `ring` 外圈比例（建筑带几排 / 空场多大）——台-环间距与环宽已调

## 9. 维护约定

1. 新需求先在本表加一行（ID / 价值 / 验收 / 依赖 / 规模），再动手。
2. 完成后从"待做"删掉，把证据写进 `roadmap.md` 对应行 + `docs/evidence/`。
3. **待做项只认 §4 表**。正文、handoff 的限制清单里提到待做，必须给 ID 并回链到表，
   不另起一份清单——2026-11-30 就因为"§4 一张表 + §8 一句话 + handoff 一段"三处各写一份，
   导致按记忆重复规划了一遍（把已做的 T4 又当待做、把已有的 U1/T2b 重新提了一遍）。
4. 文档里的数字（测试数、场景数、索引张数）写的时候必须当场跑一遍；抄旧数字等于造假。
3. 每轮开发结束更新第 1 节的硬指标数字（测试数、nav、tiles）。
4. 与 roadmap 冲突时，以 roadmap 的验收标准为准；本表只决定顺序。
