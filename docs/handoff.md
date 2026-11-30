# 交接：把场景交到地编手里

这份文档只讲一件事：**怎么产出一个"地编打开就能接着刷"的场景工程**，以及怎么判断
它真的能接手。

定位先说清楚——这里做的不是成品，是**初稿**：

| 归工具 | 归人 |
| --- | --- |
| 布局骨架（路网、地块、建筑落位） | 细节布置、节奏、氛围 |
| 能走通（入口连通、导航可达） | 关卡意图（这段该紧张还是该松） |
| 瓦片规整（对齐、边缘、可用性） | 美术替换、风格统一 |
| prefab 实例化、可替换 | 具体换哪一版 prefab |
| 交付目录、README、验收命令 | 之后所有决定 |

工具越界的部分是"审美判断"：布局好不好看、这段路该不该有拐角，不在这里判。

## 1. 三段命令

### 1.1 搭场景（布局 + 导出）

```bash
# 进项目：落在 <project>/game/scenes/<id>/，游戏可以直接 preload
dream scene build --prompt "宗门后山的演武场：中间石台，四条甬道，四面石墙…" \
  --project F:/your-game --id sect-yard --replace --kit sect-arena --seed 7

# 从已有 spec 重建（不调模型，秒级，改材质/改格子尺寸时用这个）
dream scene build --spec spec.json --project F:/your-game --id sect-yard --replace
```

- `--kit` 可以给内置 id（`village-euro` / `village-cn` / `sect-arena`），也可以给 JSON 路径；
  不给就按描述挑关键词，挑不到用默认。
- `kind` 决定走哪条求解路径：`village|town|city|camp` 走聚落求解器，`arena` 走空地求解器。
  **换 kit 只换画风，换不掉布局语法**——想让"演武场"不是一条街，必须是 `kind=arena`。
- `preset` 只对 arena 生效，决定骨架形状：
  `center`（默认）中心一块台 + 四条甬道 + 四门；
  `twin` 南北两座台对峙 + 一条中央甬道 + 东西两侧排建筑；
  `ring` 中心台外再套一圈环形甬道（跑圈/风筝打法），放射甬道横穿环、内外相通。
  换 seed 只是换同一个骨架的抖动，`preset` 换的是骨架本身——地编要的是后者。

### 1.2 接真美术

素材库是"打包图集"（一张 768×768 里几十个精灵），所以流程是：
**让视觉模型按语义挑 → 剪下来 → 写进 kit 的 art 目录**。

```bash
# 地形：从规则网格图集里挑铺地
dream scene assets terrain --source "…/01_通用图块" \
  --out <project>/.gamedream/studio/art --kit sect-arena \
  --key ground road plaza green sand rock --cell-size 96 --tile-size 48 \
  --workspace .   # 读这个项目的模型配置

# 建筑：先给图集建索引（哪个精灵是什么），再把精灵配到 prefab
dream scene assets index --source "…/02_独立图块" \
  --only Ancient_Chinese_Martial_Arts_School_01.png \
  --out art-index.json --kit sect-arena --batch 8 --workspace .
# 跑大批量时可以随时中断再接着跑：--out 已存在的索引会作为起点，
# 已索引的图集直接跳过（打印 `Resumed: +N new, M already indexed`）
dream scene assets apply --index art-index.json --source "…/02_独立图块" \
  --out <project>/.gamedream/studio/art --kit sect-arena

# 道具（树/灯/箱/牌…）：同索引，配到 7 种道具类型
dream scene assets props --index art-index.json --source "…/02_独立图块" \
  --out <project>/.gamedream/studio/art --kit sect-arena

# 给已经导入的瓦片打标签（不重新挑图，只问"这个文件看起来是什么"）
dream scene assets describe --out <project>/.gamedream/studio/art \
  --kit sect-arena --workspace .
```

`describe` 写的 `<art>/<kit>/tiles.json` 是**审计的依据**：picks 记录"从哪张图哪一格切的"
（可复现），tiles.json 记录"这个文件现在看起来是什么"（可审计）。两件事分开存，
一边丢数据不会让另一边失效——第一次出现"picks 被另一个 kit 覆盖、verify 静默全绿"
就是因为把它们当成了一份数据。

关键约束：

- `--tile-size` 必须和场景的 `tileSize` 一致。96px 的素材切成 16px 再铺满地图，
  是一团噪点——不报错，只是难看。（`tiles-native` 会拦）
- 只挑了一部分 key 是正常操作：**不会**删掉其它 key 的产物（见 §4 坑 1）。
- 模型挑错了怎么办？看 §2 的 `verify`，再到 `terrain-picks/<kit>.json` 里改，然后
  `dream scene tiles import --picks …` 重建，不花模型钱。
- 选取表按 kit 分文件（`terrain-picks/<kit>.json`、`prefab-picks/<kit>.json`）。
  以前两套 kit 共写一份，后跑的整份覆盖前一个——`sect-arena` 的六条记录就是这么没的。

### 1.3 体检 + 验收

```bash
# 素材体检：现在用的是哪张图、模型怎么说的、有没有语义/重复问题
dream scene assets verify --out <project>/.gamedream/studio/art --kit sect-arena

# 交接检查：10 条，导出时自动跑，末尾打印 Handoff: N/10 ready
# Godot 无头验收（必须先 --import，否则贴图没进 .godot/imported）
godot --headless --path <project> --import
godot --headless --path <project> res://game/scenes/<id>/scene.tscn
```

无头那步看三个标记：`GAMEDREAM_SCENE_OK=1`、
`GAMEDREAM_NAV_REACHED == GAMEDREAM_NAV_TOTAL`（每扇门都走得到）、
`GAMEDREAM_TILES_GROUND / GAMEDREAM_TILES_ROADS` 与实际格数一致。

## 2. 10 条交接检查

导出时打印，Studio 导出后右栏也列。**每条都对应一种"不报错但产物是坏的"**：

| id | 防的是什么 |
| --- | --- |
| `tiles-complete` | 地面漏格——引擎里是纯色空洞 |
| `tileset-unique` | TileSet 里重复坐标——调色板出现叠在一起的空瓦片 |
| `tiles-native` | 素材尺寸 ≠ 格子尺寸——重采样成一团糊 |
| `tiles-usable` | 素材太暗/太亮/透明——铺满地图是一条黑杠 |
| `entrances-free` | 门开在墙里或别的房子里——这栋永远进不去 |
| `names-readable` | 节点名 `building-0`——没法按名字批量选 |
| `prefabs-present` | 引用了没写出来的 prefab——一开就是坏引用 |
| `script-guarded` | 验收脚本在编辑器里 `quit()`——按 F5 把场景关了 |
| `instances-match` | tscn 里的实例和布局对不上——整体偏移或少一栋 |
| `walls-gated` | 有墙没门——把人关在里面 |

不过就是 `N/10`，失败项会把原因写出来（`wall 太暗（亮度 4） — 已退回色块`）。
**能自动修的都自动修了**（坏素材退回色块），剩下的需要换素材或改布局。

## 3. 交付物长什么样

`<project>/game/scenes/<id>/`，自包含：

| 文件 | 用途 |
| --- | --- |
| `scene.tscn` | 主场景：两层 TileMapLayer + 建筑实例 + 道具 + 导航 + 墙 |
| `tiles.png` / `tiles.tres` | 地形图集与 TileSet（16 种边缘掩码 × 每掩码 1~4 张） |
| `tilemap.json` | 逐格地形，和 `TileMapLayer.tile_map_data` 同一份（场景页也读它） |
| `layout.json` | 求解结果：建筑矩形、入口、道具、锚点、门洞 |
| `prefabs/*.tscn` | 建筑本体；改一次全图同类生效 |
| `art/*.png` | prefab 立绘；没有就用色块 |
| `props.png` | 道具图集（2×2 格一张） |
| `scene_check.gd` | 无头自检（只在 `--headless` 或 `GAMEDREAM_SCENE_CHECK=1` 时跑） |
| `README.md` | **给地编看的**：尺寸、哪里能改、改完怎么验、已知取舍 |
| `scene.json` / `scene.svg` | 求解器记录与预览 |

## 4. 踩过的坑（都是"没有报错"的那种）

1. **部分更新写成了整体覆盖**：`importTiles` 一开始 `rmSync` 整个 tiles 目录，
   `--key plaza` 把 ground/road/wall 一起删了，产物静默退回调色板。
   现在只清这次要重写的键；`terrain-picks.json` 也从覆盖写改成合并。
2. **96px 素材切成 16px**：图集打开是七个色点，铺满地图是噪点。→ `tiles-native`。
3. **阴影当成石墙**：模型挑中一块亮度 4 的图（conf 0.97）。→ `tiles-usable` + 导入时验成品。
4. **市集摊位当成演武台**：`pickPrefabArt` 只信模型的 `prefab` 标注。→ 名字亲和度 +
   候选不足时按名字补捞。
5. **每栋房子同一张脸**：每个 prefab 独立挑图，不看别人用过什么。→ 取图去重。
6. **一次慢响应毁掉整次导入**：某批超时抛穿 `Promise.all`，前面挑好的全不落盘。
   → 每批重试 + 跳过计数 + `GAMEDREAM_VISION_TIMEOUT_MS`。
7. **叠加层的边缘要用自己的连通性**：路面掩码拿地面地形算，整条路成了四面边界（深色梯子）。
8. **立绘不能套地形的"必须铺满"规则**：屋檐下天然透明，会全员误报。

共同点：**它们都不抛异常，只是产物变丑或变少**。所以每条都变成了一条检查，
而不是留在截图里。

## 5. 已知限制

- 求解器只有两种语法：聚落（village/town/city/camp）与空地（arena）。
  别的题材（地牢、室内、地形关卡）没有对应路径。
- 模型选的瓦片/立绘可能"合规但意思错"（灰石头当水面）。`verify` 会把标签摆出来，
  但最终仍要人看一眼。
- 内置 kit 三套，素材来自外部库，**库里没有的东西做不出来**（比如擂台、石桥）。
- 预设只做了 arena 三副骨架（`center` / `twin` / `ring`）；**聚落仍是"换 seed 换排法"**，
  没有骨架可选（台账 `S14`）。
- `ring` 把建筑压进"环与墙之间"的窄带，立绘向上溢出后相邻两栋会互压（台账 `S13`）。
  这是设计取舍（紧凑像围场 / 宽松像广场），修之前要先定要哪种。
