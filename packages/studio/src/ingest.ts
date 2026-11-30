import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildArtIndex,
  mergeIndexes,
  readIndex,
  writeIndex,
  type ImageDescriber,
} from '@gamedream/scene';
import { loadCanvas, scanAssets } from './assets.js';
import { SHARED_INDEX_FILE } from './library.js';

/**
 * 把画布上生成的图收进素材库。
 *
 * 之前这条链是断的：生成的图在 `.gamedream/studio/generated/`，素材库只认
 * `.gamedream-index.json` 里的图集，agent 的 `list_art` 又只列原始目录。
 * 于是画布上十几张图，除了肉眼谁都看不见。
 *
 * 这里做三件事：复制进库 → 切分 + 打标签 → 合并索引。
 * 名字/prompt/操作历史作为**消歧提示**喂给模型，不直接当标签——
 * 一句"江南民居"切出来可能只是一个屋檐。
 */

export interface IngestOptions {
  /** 项目根（素材和画布都在这） */
  root: string;
  /** 素材库根目录（settings.art.library） */
  libraryDir: string;
  assetIds: string[];
  describer: ImageDescriber;
  /** 已入库的重新打一次标签（默认跳过：模型每次结果略有出入，且重算要花钱） */
  force?: boolean;
}

export interface IngestedAsset {
  assetId: string;
  file: string;
  sprites: number;
  title?: string;
}

export interface IngestResult {
  ingested: IngestedAsset[];
  indexFile: string;
  /** 库里现在一共有多少张图集 */
  sheets: number;
  /** 因为已经在库里而跳过的数量 */
  skipped?: number;
}

/** 画布节点的名字/prompt/操作，拼成给模型的消歧说明 */
function buildHint(node: { title?: string; prompt?: string; parentId?: string } | undefined): string | undefined {
  if (!node) return undefined;
  const lines: string[] = [];
  if (node.title) lines.push(`- 名称：${node.title}`);
  if (node.prompt) lines.push(`- 生成描述：${node.prompt}`);
  if (node.parentId) lines.push('- 处理过程：由画布上的另一张图派生（编辑/去背景/变体）');
  if (lines.length === 0) return undefined;
  return [
    '这张图的来源（不是画面内容，是背景信息，用来帮你判断它是什么）：',
    ...lines,
    '请按画面实际内容打标签；上面的信息只用来消歧。',
  ].join('\n');
}

export async function ingestAssets(options: IngestOptions): Promise<IngestResult> {
  const { root, libraryDir, assetIds, describer, force = false } = options;
  if (!libraryDir) throw new Error('素材库目录未配置：设置 → 素材库目录');
  if (assetIds.length === 0) throw new Error('没有选中任何素材');

  const assets = scanAssets(root, []);
  const canvas = loadCanvas(root);
  const nodeByAsset = new Map(canvas.nodes.filter((node) => node.assetId).map((node) => [node.assetId as string, node]));

  const ingestDir = join(libraryDir, 'ingested');
  mkdirSync(ingestDir, { recursive: true });

  const hints: Record<string, string> = {};
  const planned: Array<{ assetId: string; file: string; title?: string }> = [];

  for (const assetId of assetIds) {
    const asset = assets.find((item) => item.id === assetId);
    if (!asset) throw new Error(`素材不存在：${assetId}`);
    // 只有 PNG 能切分打标签；音频之类直接拒绝，别静默跳过
    if (!asset.file.toLowerCase().endsWith('.png')) {
      throw new Error(`只支持 PNG 入库：${asset.name}`);
    }
    const source = join(root, asset.file);
    if (!existsSync(source)) throw new Error(`素材文件丢失：${asset.file}`);

    // 文件名用 assetId：同一张图重复入库是覆盖，不会在库里堆副本
    const relative = `ingested/${assetId}.png`;
    copyFileSync(source, join(libraryDir, relative));
    const node = nodeByAsset.get(assetId);
    const hint = buildHint(node);
    if (hint) hints[relative] = hint;
    planned.push({ assetId, file: relative, title: node?.title ?? asset.name });
  }

  const indexFile = join(libraryDir, SHARED_INDEX_FILE);
  const previous = existsSync(indexFile) ? readIndex(indexFile) : undefined;

  /**
   * 已经入过库的默认跳过。
   *
   * 不是省事：实测同一张图跑两次，标签会从"白色蓬松小狗"变成"白色卷毛小狗"——
   * 视觉模型不是确定性的。重算一次既花钱，又让下游看到的标签无故变化。
   */
  const known = new Set(previous?.sheets.map((sheet) => sheet.file) ?? []);
  const todo = planned.filter((item) => force || !known.has(item.file));
  if (todo.length === 0) {
    return {
      ingested: planned.map((item) => ({ ...item, sprites: 0 })),
      indexFile,
      sheets: previous?.sheets.length ?? 0,
      skipped: planned.length,
    } as IngestResult;
  }

  const next = await buildArtIndex({
    source: libraryDir,
    files: todo.map((item) => item.file),
    describer,
    hints,
    // 生成的素材多是单件贴纸：切出碎片时退回整张
    sliceMode: 'auto',
  });

  const merged = mergeIndexes(previous, next);
  writeIndex(indexFile, merged);

  const ingested = planned.map((item) => ({
    ...item,
    sprites: next.sheets.find((sheet) => sheet.file === item.file)?.sprites.length ?? 0,
  }));

  return { ingested, indexFile, sheets: merged.sheets.length };
}

/** 入库前先看一眼素材库是否可用，别等跑完模型才发现目录没配 */
export function assertLibraryUsable(libraryDir: string): void {
  if (!libraryDir) throw new Error('素材库目录未配置：设置 → 素材库目录');
  if (!existsSync(libraryDir) || !statSync(libraryDir).isDirectory()) {
    throw new Error(`素材库目录不存在：${libraryDir}`);
  }
}
