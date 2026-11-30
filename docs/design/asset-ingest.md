# 素材入库：把画布上生成的图变成库里的素材

**一句话**：画布上选几张图 → 点「入库」→ 它们变成素材库里**被切分、被分类、被打了标签**的精灵，
Studio 素材库和 develop agent 都能用。

现在的问题不是"少一个按钮"，是**两段链路都断着**。

## 1. 现状：两层都断

| 环节 | 现状 | 代码 |
| --- | --- | --- |
| Studio 素材库 | 读 `<素材库>/.gamedream-index.json`，只显示**索引里有的**图集；生成图在 `.gamedream/studio/generated/`，不在索引里 | `library.ts` `loadLibrary()` / `resolveLibraryIndex()` |
| develop agent 的 `list_art` | 只列 `--art-dir` 下的**原始 PNG 文件**，不传这个参数直接返回"本次未启用"；**不读 art-index** | `develop.ts:603` |
| 素材库取图 | `join(index.source, sheet.file)` —— sheet 的 `file` 是**相对 source 的路径** | `library.ts:167` |

所以画布上生成的 13 张图，对素材库不可见、对 agent 不可见，只对人眼可见。

**注意**：单纯"让 `list_art` 读 art-index"不够——索引里根本没有这些图，
读到的还是旧图集。必须先让图**进索引**。

## 2. 目标数据流

```
画布选中 N 个 asset 节点
        │
        ▼
① 复制进素材库      <library>/ingested/<assetId>.png
        │            （按 assetId 命名：重复入库是覆盖，不是堆积）
        ▼
② 切分              sliceSheet(png)          ← scene 包现成
        │            连通域 + 二次投影切分
        ▼
③ 打标签            labelChunk(png, file, sprites, prefabs, describer, hint)
        │            hint = 节点名 + prompt + 操作历史
        ▼
④ 合并索引          mergeIndexes(previous, next) → 写 .gamedream-index.json
        │
        ▼
⑤ 素材库刷新即见；develop agent 通过索引/目录也能看到
```

## 3. 索引约定（照着现有结构来，不发明新格式）

`ArtIndex.sheets[]` 里每一项是"一张图集"，`file` 是相对 `index.source` 的路径。
入库的图就当成"只有一张图集的库成员"：

```json
{
  "file": "ingested/<assetId>.png",
  "width": 1024,
  "height": 1024,
  "model": "openai:MiniMax-M3.1-Flash",
  "sprites": [
    { "id": "ingested/<assetId>.png#1", "kind": "prop", "label": "青瓦屋檐", "tags": ["屋檐", "青瓦"], "prefab": null, "tileable": false }
  ]
}
```

要点：

- **id 稳定**：`${file}#${index}`，assetId 不变 → id 不变 → 下游引用不会断；
- **source 不变**：仍然指向素材库根目录，不要为入库单独建一个 source（素材库只认一个）；
- `buildArtIndex` 的 `files` 支持相对路径（`join(source, file)`），所以传
  `['ingested/xxx.png']` 即可，不需要它去 `readdirSync` 扫到子目录。

## 4. 标签：把画布上的信息喂进去

这是这次入库相对"丢进 CLI 跑一遍"的唯一增量，也是最该做的部分——**生成这张图的人知道它是什么**：

```
节点名：青瓦民居
prompt：青瓦白墙的江南民居，两层，木格窗，屋檐下挂红灯笼
操作：由「青瓦白墙的江南民居」去背景
```

三样东西拼成 `hint`，随图一起给模型：

```
这张图的来源（不是画面内容，是背景信息，用来帮你判断它是什么）：
- 名称：青瓦民居
- 生成描述：青瓦白墙的江南民居，两层，木格窗，屋檐下挂红灯笼
- 处理过程：由「青瓦白墙的江南民居」做过去背景

请按画面实际内容打标签；上面的信息只用来消歧（比如"这是屋檐还是墙"）。
```

**为什么强调"只用来消歧"**：直接把 prompt 当标签会导致标签全是"江南民居"，
而实际切出来的可能是一个屋檐局部。让模型以画面为准，提示只做消歧。

实现上给 `labelChunk` / `buildArtIndex` 加一个可选 `hints?: Record<file, string>`，
拼进 user 提示词。不改的话只能把 hint 塞进文件名（`青瓦民居_去背景.png`），
能用但脏，且文件名进 id 会让 id 不稳定。

## 5. 切分：AI 生成的单件素材不该按连通域硬切

`sliceSheet` 是为"一张图集里几十个精灵"设计的：连通域 + 大块二次投影切分，
还会过滤掉 `边长 < 12`、`前景 < 120` 的碎片。

用在 AI 生成的贴纸上会有两个问题：

1. **一张贴纸就是一个连通域** → 切出 1 个 sprite，等于没切，白跑一趟；
2. **描边/高光可能断成几块** → 得到主体 + 几个碎片。

所以入库要走**另一条模式**：

| 模式 | 什么时候用 | 行为 |
| --- | --- | --- |
| `slice`（默认） | 图里明显有多个物件（图集、拼图） | 现有连通域切分 |
| `whole` | 单件贴纸/立绘/图标 | 整张作为 1 个 sprite，只做 trim（裁掉透明边） |

判断方式：切完如果 `sprites.length <= 1` 且原图前景占比 > 30%，退回 `whole`——
不需要用户选，默认自洽。

## 6. 接口

```http
POST /api/library/ingest
{ "assetIds": ["abc123", "def456"], "mode": "auto" }

200 {
  "ingested": [
    { "assetId": "abc123", "file": "ingested/abc123.png", "sprites": 3, "sheets": 1 }
  ],
  "index": "F:/美术资产/整理输出/02_独立图块/.gamedream-index.json"
}
```

- **同步执行，带进度**：单张 10–40 秒（切分 + 一次模型调用），批量按张数线性。
  超过 5 张改成后台任务 + `GET /api/library/ingest/<jobId>`；
- **前置检查**：素材库目录没配 → 400 并说明去哪配（设置 → 素材库目录）；
  视觉模型没配 → 400 并说明要设 `GAMEDREAM_VISION_MODEL` / `OPENAI_API_KEY`
  （和 CLI 用同一套解析，别搞第二套配置）；
- **失败不写半份索引**：整批成功才 `mergeIndexes` 写盘，中途失败保留原索引。

## 7. 画布上的「入库」节点

新增一种节点 `kind: 'ingest'`：

```
┌─ 入库 ──────────────── 3 张 ─┐
│ [缩略图][缩略图][缩略图]        │
│ ● 切分中… 1/3                 │
│ 结果：7 个精灵 → 素材库        │
└──────────────────────────────┘
```

| 状态 | 显示 |
| --- | --- |
| `queued` | 虚线框 + 数量 |
| `running` | 进度（第几张 / 阶段：切分 / 打标签） |
| `done` | `7 个精灵已入库` + 「在素材库打开」 |
| `error` | 红框 + 原因 + 「重试」 |

**入口**：多选节点后工具条出现「入库」（选 1 张也给，单张也能入库）。
连线：`ingest` 节点以被选节点为 `parentId`，画布上能看到"这些图被收了"。

## 8. 幂等与去重

- 文件名按 `assetId` → 同一张图重复入库是**覆盖**，不会产生两份；
- `mergeIndexes` 按 `file` 覆盖同名 sheet → 索引也不会重复；
- 同一张图被入库两次但 prompt 改过（用户改名/改描述）→ 覆盖，标签按新的 hint 重算。
  这是对的：**hint 变了，标签本来就该变**。

## 9. 让 develop agent 也能读到

入库之后索引里有图了，但 `list_art` 还在列原始目录。两处要改：

1. `list_art`：优先读 `<project>/.gamedream/art-index.json`（或设置里的素材库索引），
   返回 `label / kind / tags / file`，而不是 `ls` 出的一串 PNG；
2. 新增 `find_art`：按 `kind` / 标签 / 名称查，返回若干候选 + 缩略图路径。
   agent 需要的是"有没有一座桥"，不是"目录里有什么"。

这两条是**入库之后才有意义**的，所以放在入库之后做。

## 10. 验收

| 场景 | 期望 |
| --- | --- |
| 单张贴纸入库 | 得到 1 个 sprite（`whole` 模式），标签与画面相符，不是"江南民居" |
| 一张含 3 个物件的图 | 切成 3 个 sprite，每个都有独立标签 |
| 同一张图入库两次 | 索引里仍只有 1 个 sheet、sprite 数不变 |
| 素材库目录未配置 | 400 + 明确提示，不写盘 |
| 视觉模型未配置 | 400 + 明确提示，不写盘 |
| 入库后打开素材库页 | 新精灵出现在列表里，缩略图能显示 |
| 入库后 agent 跑一次 | `list_art` 能看到它（阶段 2 完成后） |

## 11. 分期

| 阶段 | 内容 | 依赖 |
| --- | --- | --- |
| 1 | 后端 `POST /api/library/ingest`（复制 → 切分 → 打标签 → 写索引），先用 curl 验 | `hints` / `whole` 两个小改动 |
| 2 | 画布 `ingest` 节点 + 多选工具条入口 | 阶段 1 |
| 3 | `list_art` 改读索引 + `find_art` 按标签查 | 阶段 1 |

阶段 1 就能验证"标签准不准"这个最不确定的部分——**先确认标签质量，再投入画布交互**，
否则做完了发现标签不能用，白做。
