import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  cropSprite,
  decodePngImage,
  encodePngImage,
  findSprites,
  indexStats,
  readIndex,
  type ArtIndex,
  type ArtQuery,
  type IndexedSprite,
} from '@gamedream/scene';

/**
 * 素材库索引在项目里的位置。
 *
 * 与场景库同理：它是项目资产的一部分（`.gamedream` 是本地缓存，可重建），
 * 不塞进 game/ 是因为它指向的图集还在项目外的素材库里。
 */
export function libraryIndexPath(root: string): string {
  return join(root, '.gamedream', 'studio', 'art-index.json');
}

/** 素材库里的共享索引文件名（一次索引，所有项目共用）。 */
export const SHARED_INDEX_FILE = '.gamedream-index.json';

/**
 * 这次到底读哪份索引。
 *
 * 顺序：**素材库共享索引** → 项目本地索引。
 *
 * 索引描述的是素材库（一套 216 张图的语义），跟项目无关；放在项目里意味着
 * 3 个工程要把同一套图索引 3 遍（一次十几小时）。所以共享的那份优先；
 * 项目里那份保留是为了向后兼容（配素材库目录之前建的索引继续能用）。
 */
export function resolveLibraryIndex(root: string, libraryDir?: string): string {
  const dir = (libraryDir ?? '').trim();
  if (dir) {
    const shared = join(dir, SHARED_INDEX_FILE);
    if (existsSync(shared)) return shared;
  }
  return libraryIndexPath(root);
}

export interface LibrarySummary {
  model: string;
  createdAt: string;
  source: string;
  sheets: number;
  sprites: number;
  kinds: Record<string, number>;
  prefabs: Record<string, number>;
  tileable: number;
}

export interface LibraryState {
  ready: boolean;
  indexPath: string;
  /** 索引指向的素材库是否还在（换机器/移盘会失效） */
  sourceExists: boolean;
  summary?: LibrarySummary;
}

export function loadLibrary(root: string, libraryDir?: string): ArtIndex | null {
  const file = resolveLibraryIndex(root, libraryDir);
  if (!existsSync(file)) return null;
  return readIndex(file);
}

export function libraryState(root: string, libraryDir?: string): LibraryState {
  const file = resolveLibraryIndex(root, libraryDir);
  const index = loadLibrary(root, libraryDir);
  if (!index) return { ready: false, indexPath: file, sourceExists: false };
  const stats = indexStats(index);
  return {
    ready: true,
    indexPath: file,
    sourceExists: existsSync(index.source),
    summary: {
      model: index.model,
      createdAt: index.createdAt,
      source: index.source,
      sheets: stats.sheets,
      sprites: stats.sprites,
      kinds: stats.byKind,
      prefabs: stats.prefabs,
      tileable: index.sheets.reduce(
        (sum, sheet) => sum + sheet.sprites.filter((sprite) => sprite.tileable).length,
        0,
      ),
    },
  };
}

/** 给前端用的精灵视图：不带像素数据，只带能被浏览器取的缩略图地址。 */
export interface LibrarySpriteView {
  id: string;
  sheet: string;
  index: number;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: string;
  label: string;
  tags: string[];
  prefab: string | null;
  tileable: boolean;
  thumb: string;
  /** 图集文件名（相对素材库）。删除/查源文件时用它，不用再拼一次 */
  file: string;
  /** 这张图是"生成入库"的（`<素材库>/ingested/<id>.png`），可以连文件一起删 */
  generated: boolean;
  /** 同一张图集里切出多少块：>1 时删掉一块不等于删掉这张图 */
  sheetSprites: number;
}

export interface LibraryQuery extends ArtQuery {
  /** 只列这些 prefab（逗号分隔） */
  prefabs?: string;
}

export function librarySprites(
  root: string,
  query: LibraryQuery = {},
  libraryDir?: string,
): LibrarySpriteView[] {
  const index = loadLibrary(root, libraryDir);
  if (!index) return [];
  const sprites = findSprites(index, {
    kind: query.kind,
    text: query.text,
    prefab: query.prefab,
    sheet: query.sheet,
    tileable: query.tileable,
    limit: query.limit,
  });
  const counts = new Map(index.sheets.map((sheet) => [sheet.file, sheet.sprites.length]));
  return sprites.map((sprite) => toView(sprite, counts.get(sprite.sheet) ?? 1));
}

function toView(sprite: IndexedSprite, sheetSprites = 1): LibrarySpriteView {
  return {
    id: sprite.id,
    sheet: sprite.sheet,
    index: sprite.index,
    x: sprite.x,
    y: sprite.y,
    w: sprite.w,
    h: sprite.h,
    kind: sprite.kind,
    label: sprite.label,
    tags: sprite.tags,
    prefab: sprite.prefab,
    tileable: sprite.tileable,
    thumb: `/api/library/thumb/${encodeURIComponent(sprite.sheet)}/${sprite.index}.png`,
    file: sprite.sheet,
    generated: sprite.sheet.split('/')[0] === 'ingested',
    sheetSprites,
  };
}

/**
 * 现场裁一张缩略图。
 *
 * 不预生成缩略图：索引本来就知道每块的坐标，裁一次不到 1ms；预生成几千张小图
 * 反而要处理失效与清理。缓存交给浏览器（ETag 用 id + 尺寸）。
 */
export function libraryThumbnail(root: string, sheet: string, index: number, libraryDir?: string): Buffer | null {
  const art = loadLibrary(root, libraryDir);
  if (!art) return null;
  const entry = art.sheets.find((item) => item.file === sheet);
  if (!entry) return null;
  const sprite = entry.sprites.find((item) => item.index === index);
  if (!sprite) return null;
  const full = join(art.source, sheet);
  if (!existsSync(full)) return null;
  const png = decodePngImage(readFileSync(full));
  return encodePngImage(cropSprite(png, sprite));
}

/**
 * 人工修正模型给的 prefab 建议。
 *
 * 模型会把 15 块都建议成 `market-hall`（它就认识那一个词），策划看一眼就知道哪块该是客栈。
 * 这一步必须能改，否则索引只能读、不能纠。
 */
export function setSpritePrefab(
  root: string,
  input: { sheet: string; index: number; prefab: string | null },
  libraryDir?: string,
): { ok: boolean; sprite?: LibrarySpriteView } {
  /**
   * 写回**读到的那一份**，不是项目里那份。
   *
   * 配了素材库之后读的是共享索引（`<库>/.gamedream-index.json`），而这里原来固定写
   * `.gamedream/studio/art-index.json`：改完刷新就"没生效"——因为下次读的还是共享那份。
   */
  const file = resolveLibraryIndex(root, libraryDir);
  const index = loadLibrary(root, libraryDir);
  if (!index) return { ok: false };
  const sheet = index.sheets.find((item) => item.file === input.sheet);
  const sprite = sheet?.sprites.find((item) => item.index === input.index);
  if (!sprite) return { ok: false };
  sprite.prefab = input.prefab;
  writeIndexFile(file, index);
  return { ok: true, sprite: toView(sprite, sheet?.sprites.length ?? 1) };
}

function writeIndexFile(file: string, index: ArtIndex): void {
  writeFileSync(file, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
}

/** 删掉索引里的一块（文件还在，只是不当素材用了） */
export function deleteLibrarySprite(
  root: string,
  input: { sheet: string; index: number },
  libraryDir?: string,
): { ok: boolean; error?: string; remaining?: number } {
  const file = resolveLibraryIndex(root, libraryDir);
  const index = loadLibrary(root, libraryDir);
  if (!index) return { ok: false, error: '素材库还没有索引' };
  const sheet = index.sheets.find((item) => item.file === input.sheet);
  if (!sheet) return { ok: false, error: '索引里没有这张图' };
  const at = sheet.sprites.findIndex((item) => item.index === input.index);
  if (at < 0) return { ok: false, error: '这块不在索引里' };
  sheet.sprites.splice(at, 1);
  if (sheet.sprites.length === 0) index.sheets = index.sheets.filter((item) => item !== sheet);
  writeIndexFile(file, index);
  return { ok: true, remaining: sheet.sprites.length };
}

/**
 * 删掉一张**生成入库**的图：文件 + 索引里它切出来的所有块。
 *
 * 只允许动 `<素材库>/ingested/`——那是我们在库里自己的落点。素材库其它目录是用户的
 * 原始图集，删一张就等于毁掉几百块的来源，不能由页面上的一个按钮决定。
 */
export function deleteLibraryAsset(
  root: string,
  input: { sheet: string },
  libraryDir?: string,
): { ok: boolean; error?: string; file?: string; sprites?: number } {
  const file = resolveLibraryIndex(root, libraryDir);
  const index = loadLibrary(root, libraryDir);
  if (!index) return { ok: false, error: '素材库还没有索引' };
  const sheet = index.sheets.find((item) => item.file === input.sheet);
  if (!sheet) return { ok: false, error: '索引里没有这张图' };
  const abs = resolve(index.source, sheet.file);
  const ingestDir = resolve(index.source, 'ingested');
  if (abs !== ingestDir && !abs.startsWith(`${ingestDir}${sep}`)) {
    return { ok: false, error: '只删除生成入库的素材（素材库/ingested/）；原始图集请在素材库里自己处理' };
  }
  if (existsSync(abs)) unlinkSync(abs);
  // 索引里同一张图的块全清掉，否则列表里会留下一堆点开就 404 的空格子
  const sprites = sheet.sprites.length;
  index.sheets = index.sheets.filter((item) => item.file !== input.sheet);
  writeIndexFile(file, index);
  return { ok: true, file: abs, sprites };
}
