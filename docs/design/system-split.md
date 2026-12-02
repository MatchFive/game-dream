# 按系统拆分：模板结构与迁移

> 结论先行：**这不是一次性的重构任务，是模板自带的结构。**
> 新建项目天生分成 6 个系统 + 1 个状态容器；已有的大文件按「一次一个系统」迁移。
> 结构本身由 `packages/cli/test/template-structure.test.ts` 钉住，改回单文件会红。

## 1. 为什么要这么做

`survivor.gd` 的两次形态：

| 时间 | 行数 | 状态 |
| --- | --- | --- |
| 模板初始 | 536 | 一个文件装下整个玩法 |
| 跑了 6+ 轮需求之后（`F:/test`） | **3454** | 每轮都往里加，谁也没拦 |

后果是连锁的，而且都不是"代码写得对不对"的问题：

- 读它要分页 15 次（`read_file` 一次最多 800 行）；
- 改它要先定位（`grep` + `outline` 成了必需，不是优化）；
- 一次「把 HUD 拆出去」要跨 1800 行、8 个函数，两轮都没做成（0 写入）；
- 600 行的单文件预算只能提示，因为它早就超标了。

**根因不是模型不会拆，是项目没有"该放哪"的结构。** 没有结构时，新代码只有一个去处：主文件。

## 2. 目标结构

```
modules/system.survivor/src/
├── survivor.gd            # 编排器：装配、输入与移动、_draw 委托、胜负   ~157 行
├── run_state.gd           # 一局的所有可变状态（唯一真相）              ~75 行
└── systems/
    ├── spawn_system.gd    # 出场节奏、敌人类型、精英、Boss 入场          ~97 行
    ├── enemy_system.gd    # 移动、贴身伤害、受伤结算、最近目标、绘制      ~87 行
    ├── weapon_system.gd   # 三种武器的节奏、投射物、脉冲                  ~96 行
    ├── loot_system.gd     # 宝石吸附、拾取、绘制                          ~32 行
    ├── growth_system.gd   # 经验、升级、武器进化、三选一                  ~94 行
    └── hud_system.gd      # 状态栏文字、升级面板                          ~58 行
```

实测：拆分后最大文件 157 行（编排器），10 个验收标记一个不少、`exit=0`、跑满 60 秒打印 `GAMEDREAM_WIN`。

## 3. 三条规矩

1. **状态只有一份**：全部放 `run_state.gd`。系统里不许再声明 `var`——否则会长出一个隐形的 God object。
2. **系统无状态**：全是 `static func tick(state, delta)` / `static func draw(canvas, state)`。不持有引用、不缓存。
3. **依赖单向**：

```
spawn ──┐
weapon ─┼─→ enemy ──→ loot ──→ growth ──→ hud
        │
        └──────────→ run_state（全部读它）
```

出现环就说明职责划错了：比如"武器要调成长系统"——那本该是"敌人死亡 → 掉宝石 → 拾取 → 加经验"这条链。

**编排器不写规则。** `survivor.gd` 只该出现装配与委托；一旦里面出现 `gems.append`、`next_xp =`、`GAMEDREAM_BOSS_PHASE` 这类细节，就是长回去的开始（测试会拦）。

## 4. 新建项目：已经具备

`compose` / `create` 生成的项目照抄这套结构，不需要额外操作。唯一要注意的是
**新资源要 import 一次**（`.svg` / `.png` 不 import 时 `preload` 会报
`has no resource loaders`）：

```bash
godot --headless --path <project> --import
```

这也是为什么 `run_state.gd` 用 `preload` 而不是 `class_name`——新项目还没
import 过，`class_name` 的全局注册表还不存在，类型解析会失败。

## 5. 迁移已有项目：一次一个系统

不要发一条「按系统拆分 survivor.gd」——实测两轮都是 0 写入。按下面四步走。

**第一步：先要一张目标结构表。** 让 agent 只读不改：

```
只做一件事：读 modules/system.survivor/src/survivor.gd，列出所有顶层函数，
按「刷怪 / 敌人 / 武器 / 掉落 / 成长 / HUD」归类，输出一张表：函数名 → 系统。
不要改任何代码。如果某个函数跨两个系统，说明它该在哪个、为什么。
```

**第二步：先搬状态。** 把散落的成员变量集中到 `run_state.gd`，这一步最安全
（不改逻辑，只换访问路径），也最能暴露耦合：哪个字段被三个系统同时改，就是设计问题。

**第三步：一个系统一条需求。** 每条都写明依赖边界：

```
把 <系统名> 从 survivor.gd 搬到 src/systems/<name>_system.gd。
1. 只搬这些函数：<从第一步的表里抄过来>，不要顺手改别的。
2. 依赖边界：<哪些常量/成员可一起搬；哪些留在 run_state.gd 通过 state 读取>。
3. 纯搬运不改设计：所有数值逐字照搬。
4. 搬完 survivor.gd 里对应位置只留一行转发（或按系统 tick 调用），调用点不变。
验收：check_script 无错；run_game 标记不减少；verify 通过。
```

**第四步：每搬完一个就验证。** `run_game` 会直接告诉你标记有没有少
（`vs last run: nothing lost`）。少一个就回退这一条，不要连着往下搬。

`F:/test` 已经迁过的三片（HUD 相关的三个函数）可以作为模板参考：
一次 1 个函数 → 21–37 步 `finished`；一次 8 个函数 → 两轮 0 写入。

## 6. 怎么判断迁够了

| 信号 | 阈值 |
| --- | --- |
| 最大文件行数 | ≤ 200（超出说明还有系统没搬干净） |
| 编排器里有没有规则 | 出现 `gems.append` / `next_xp =` / marker 就超了 |
| 一条需求要读几个文件 | 改一个功能只需读 1 个系统 + `run_state` 的字段 |
| `firstChangeStep` | 结构清楚后应稳定在 10 步以内 |

测法：`gamedream report --path <project>` 看 `首改步数`，`pnpm test` 里的
`template-structure.test.ts` 保证模板本身不会退化。
