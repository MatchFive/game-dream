# Agent 执行分析（agent-metrics）

> 目的：把"这一轮失败了"变成"哪一步在空转、为什么空转、下一版该改哪里"。

## 1. 为什么要它

一轮 400 步 / 669 次工具调用的真实运行，界面上只有一句「步数熔断」。
事后翻日志才发现：41% 的调用是空的，15 次成功写入有 8 次写进了不生效的镜像目录。

**"失败"这个词什么都解释不了。** 所以指标必须分到"病因"这一层：

| 层 | 回答的问题 | 对应指标 |
| --- | --- | --- |
| 执行 | 工具好用吗？ | 成功率、按工具拆分、空转构成 |
| 任务 | 这一轮跑完了吗？为什么没跑完？ | 结局分布、首次改动步数、步/次写入 |
| 产出 | 真的改到游戏了吗？ | 有效写入 vs 镜像写入、改动文件与行数 |
| 验收 | 凭什么说做完了？ | 闸门全过轮数、缺标记数 |
| 成本 | 花了多少？ | 步数、耗时、token |

## 2. 数据从哪来

全部来自 `.gamedream/studio/`，不调用模型、不改工程：

- `agent/<batchId>/batch.json`：这一轮为哪条需求跑、步数上限、结束状态、报告（usage / 闸门 / 缺标记）；
- `sessions/<runId>.jsonl`：逐调用事实（工具名、ok、错误文本、写操作路径与 `+a −b`）。

`entries` 只回最近 200 条给页面，所以**统计不复用 entries**：`activity.ts` 在解析整份文件时
顺手汇总 `changes`，截断只影响流水，不影响统计（`SessionTranscript.changes / truncated`）。

## 3. 空转分类

`WasteKind` 由错误文本判定，顺序即优先级：

| kind | 判定 | 典型来源 |
| --- | --- | --- |
| `readBudget` | `Read budget exhausted` / `consecutive steps without…` | 旧的读预算硬拒 |
| `dupCall` | `已经试过` / `参数完全相同` | 判环守卫 |
| `missingPath` | `not a file` | 模型猜路径 |
| `missingFile` | `ENOENT` / `template.yaml` | kit 镜像缺失 |
| `denied` | `Permission denied` / `approval` | 权限策略 |
| `scriptError` | `check failed` / `Parse Error` | 写坏 GDScript |
| `editMismatch` | `old_string not found` | 锚点没抄对 |
| `escape` | `path escapes project` | 越界 |

## 4. 诊断规则（阈值）

阈值取自实跑分布，不是拍脑袋：

| 条件 | 严重度 | 说明 |
| --- | --- | --- |
| 有效写入外还有镜像写入 | high | 写进 `.gamedream/` 对游戏零影响 |
| 失败率 > 25% | high | 大量无效重试 |
| 收工率 < 50% | high | 跑完了但没交付 |
| `missingPath` > 0 | medium | 模型在猜路径 |
| 平均首次改动 > 12 步 | medium | 迟迟不动手 |
| 同一需求多轮 | medium | 重跑没带交接 |
| 单轮压缩 ≥ 5 次 | low | 上下文反复丢 |

## 5. 怎么用

```bash
# 全量体检（退出码 4 = 有 high 项）
gamedream report --path F:/test

# 只看某条需求 / 最近 N 轮
gamedream report --path F:/test --request request-2
gamedream report --path F:/test --limit 5

# 机器可读（喂给别的脚本、或存成基线对比）
gamedream report --path F:/test --json > tmp/baseline-2026-12-01.json
```

Studio 里同源：`GET /api/agent/metrics?request=&limit=`，界面在舞台的**分析**页签，
可切「全部轮次 / 只看这条需求」，右上角刷新。

## 6. 基线（2026-12-01，`F:/test`，12 轮）

```
轮次 12 · 步数 1597 · 调用 2418 · 成功率 63%
收工 2/12 · 有效写入 83 次（镜像 40） · 改动 16 个文件 (+2471 −1187)
验收：闸门全过 8/12 轮
空转：读预算 378、同参重复 352、路径不存在 66、模板缺失 44
```

三条最有信息量的读数：

1. **闸门全过 8 轮，finish 只调了 3 次** —— 不是做不出来，是不知道什么时候收工。
2. **compose 45 次 0% 成功** —— 镜像缺失 + 工具描述诱导，系统性的坏工具。
3. **40/123 次写入落在镜像** —— 看起来在干活，游戏一点没变。

改完之后用同一命令重跑，看「趋势」那段的前后对比即可判断是否真的变好。

## 7. 已知局限

- 只有 `agent/<id>/batch.json` + `sessions/*.jsonl` 都存在的轮次才算得准；老轮次缺会话文件时只有步数与结局。
- 工具级成功率按"轮次里的事件"统计，不看 token 成本；成本看 `usage`（有则显示）。
- 不评估画面质量：视觉结论走 `verify --visual` 与人工复核，两套口径分开。
