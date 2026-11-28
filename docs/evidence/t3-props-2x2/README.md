# T3 · 道具从「1 格瓦片」改成「2×2 的 Sprite2D」

## 问题：不是"小一点"，是"看不出是什么"

素材里的道具是 96×96 的自然尺寸（树 70×95、木箱 72×90）。之前导出成 1 格瓦片，
等比缩进 32×32 之后：

```
树 70×95 → 缩放 0.34 → 24×32（其中树冠只剩十几像素宽）
```

远看就是地面上的一个绿点。`docs/evidence/s5-props/` 那批截图里"像色块图"的观感，
一半来自地面颜色，另一半就来自这个。

## 做法：道具不再是瓦片

```
Props (Node2D, y_sort_enabled)
  prop-0  Sprite2D  texture = AtlasTexture(props.png, region=第 k 格)
  prop-1  ...
```

- `props.png`：每种道具一格，**格子边长 = 2 × tileSize**（`renderPropAtlas`）
- 素材道具：等比 fit 进 2×2、**底边对齐**、水平居中——底边对齐才有"站在地上"的感觉
- 程序图标（没有素材时）：缩到 **1.5 格**再画。铺满 2×2 会把路灯这种细高物件放大成一根黄柱子
  （第一版就是这样，截图里一排黄柱子）
- `y_sort_enabled = true`：树能挡住它后面的房子/道具，而不是被地面压住

地形图集回到两层（地面 / 道路）——道具本来就不该挤在 TileSet 里，那里一格只能放一张瓦片。

## 顺手修的一个真 bug

`load_steps` 一直数的是 `subResources.length`，而我第一版把每个 `AtlasTexture` 拆成三行 push
进数组，等于把"一个资源"数成三个。Godot 打开时直接报 `Unexpected end of file`。
现在一个 sub_resource 就是一个数组元素（多行用 `\n` 拼）。这条有测试守着：
`load_steps === ext + sub + 1`。

## 验收

```
SCENE_GODOT_OK=riverbend      props=82
SCENE_GODOT_OK=stonecross     props=98
SCENE_GODOT_OK=lakeside       props=36
SCENE_GODOT_OK=cliffharbor    props=79
SCENE_GODOT_OK=walledquarter  props=110
SCENE_GODOT_OK=terracevillage props=88
```

道具数与 `layout.props` 逐项相等；nav 仍 39/39 … 77/77（道具不挡路，和之前一致）。

`chinese-with-props.png`：中式场景，树是明确的树冠、灯是小灯盏。
`euro-procedural-props.png`：欧式场景，全是程序图标（缩到 1.5 格），不再是一排黄柱子。
`props-atlas.png`：导出的 `props.png`（448×64 = 7 种 × 64px，放大 3 倍展示）。

## 还没做的

- **道具仍然只有 1 格的占地**：视觉是 2×2，但 `layout.props` 记的还是单格坐标，
  求解器布置时也只按一格避让。两棵树贴在一起时树冠会重叠（好看，但不是有意的）。
- **没有遮挡排序的边界处理**：`y_sort_enabled` 按节点 y 排序，2 格高的树在紧邻房屋时
  遮挡关系偶尔会错一帧。
- **素材道具只接了 tree / crate 两种**：其余五种（well/lamp/sign/dock/flower）还是程序图标。
  这要等全量索引跑完（T2b），从素材库里挑出对应的物件。
