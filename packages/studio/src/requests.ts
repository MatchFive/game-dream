import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 需求（request）：一条"我要什么"的记录，把散在四个地方的产物串起来。
 *
 * 在做这层之前，prompt 在 agent 批次里、场景在 game/scenes、闸门在 runs、
 * 导出结果只有一个目录名——四者之间没有同一个 id，所以页面只能按"产物类型"切。
 * 这个文件定义那个 id，并且只做三件事：存、查、挂链接。
 *
 * 和 packages/core/src/request.ts 的 GameRequest 是同一件事的两个位置：
 * 那边是仓库级的需求文件（提交进 git、给 develop 用），这边是项目级的运行记录
 * （跟着场景走、Studio 读写）。字段名对齐，将来合并时不用改语义。
 */

export const REQUEST_STATUSES = ['open', 'running', 'done', 'rejected'] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export interface RequestSceneRef {
  sceneId: string;
  at: string;
  pass?: boolean;
  buildings?: number;
}

export interface RequestBatchRef {
  batchId: string;
  at: string;
}

export interface RequestExportRef {
  at: string;
  dir: string;
  files?: number;
}

export interface RequestRecord {
  schema: 1;
  id: string;
  title: string;
  prompt: string;
  engine?: string;
  createdAt: string;
  updatedAt: string;
  status: RequestStatus;
  scenes: RequestSceneRef[];
  batches: RequestBatchRef[];
  exports: RequestExportRef[];
  /** 验收标准：每条都要可观察（标记、截图、闸门）。对齐 core 的 GameRequest。 */
  acceptance: string[];
  /** 硬约束：不许改什么、必须用什么 */
  constraints: string[];
  notes?: string;
}

export function requestsDir(root: string): string {
  return join(root, 'game', 'requests');
}

function requestFile(root: string, id: string): string {
  return join(requestsDir(root), `${id}.json`);
}

/** 短横线 slug；中文标题留不下字时退回 `request`，靠序号区分。 */
export function requestSlug(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii || 'request';
}

export function listRequests(root: string): RequestRecord[] {
  const directory = requestsDir(root);
  if (!existsSync(directory)) return [];
  const records: RequestRecord[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(directory, entry.name), 'utf8')) as RequestRecord;
      if (parsed?.schema === 1 && typeof parsed.id === 'string') records.push(normalize(parsed));
    } catch {
      // 坏文件跳过，别让一条脏记录挡住整张列表
    }
  }
  return records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export function loadRequest(root: string, id: string): RequestRecord | undefined {
  const file = requestFile(root, id);
  if (!existsSync(file)) return undefined;
  try {
    return normalize(JSON.parse(readFileSync(file, 'utf8')) as RequestRecord);
  } catch {
    return undefined;
  }
}

/** 早期记录没有 acceptance/constraints，读的时候补齐，别让页面因为缺字段崩。 */
function normalize(record: RequestRecord): RequestRecord {
  return {
    ...record,
    scenes: record.scenes ?? [],
    batches: record.batches ?? [],
    exports: record.exports ?? [],
    acceptance: record.acceptance ?? [],
    constraints: record.constraints ?? [],
  };
}

export function saveRequest(root: string, record: RequestRecord): RequestRecord {
  mkdirSync(requestsDir(root), { recursive: true });
  const next: RequestRecord = { ...record, updatedAt: new Date().toISOString() };
  writeFileSync(requestFile(root, record.id), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

let counter = 0;

function uniqueId(root: string, slug: string): string {
  let candidate = slug;
  while (existsSync(requestFile(root, candidate))) {
    counter += 1;
    candidate = `${slug}-${counter}`;
  }
  return candidate;
}

export interface CreateRequestInput {
  title?: string;
  prompt: string;
  engine?: string;
}

export function createRequest(root: string, input: CreateRequestInput): RequestRecord {
  const prompt = input.prompt.trim();
  if (prompt.length < 4) throw new Error('需求至少写一句话');
  const title = (input.title ?? '').trim() || prompt.slice(0, 24);
  const now = new Date().toISOString();
  const record: RequestRecord = {
    schema: 1,
    id: uniqueId(root, requestSlug(title)),
    title,
    prompt,
    engine: input.engine,
    createdAt: now,
    updatedAt: now,
    status: 'open',
    scenes: [],
    batches: [],
    exports: [],
    acceptance: [],
    constraints: [],
  };
  return saveRequest(root, record);
}

/** 链接是"追加"语义：产物可能来自多次重跑，历史要留着。 */
export function linkScene(
  root: string,
  requestId: string,
  scene: { id: string; pass?: boolean; buildings?: number },
): void {
  const record = loadRequest(root, requestId);
  if (!record) return;
  if (record.scenes.some((item) => item.sceneId === scene.id)) return;
  saveRequest(root, {
    ...record,
    scenes: [{ sceneId: scene.id, at: new Date().toISOString(), pass: scene.pass, buildings: scene.buildings }, ...record.scenes],
  });
}

export function linkBatch(root: string, requestId: string, batchId: string): void {
  const record = loadRequest(root, requestId);
  if (!record) return;
  if (record.batches.some((item) => item.batchId === batchId)) return;
  saveRequest(root, {
    ...record,
    status: record.status === 'done' ? record.status : 'running',
    batches: [{ batchId, at: new Date().toISOString() }, ...record.batches],
  });
}

export function linkExport(root: string, requestId: string, exported: { dir: string; files?: number }): void {
  const record = loadRequest(root, requestId);
  if (!record) return;
  saveRequest(root, {
    ...record,
    exports: [{ dir: exported.dir, files: exported.files, at: new Date().toISOString() }, ...record.exports],
  });
}

export function setRequestStatus(root: string, requestId: string, status: RequestStatus): RequestRecord {
  const record = loadRequest(root, requestId);
  if (!record) throw new Error(`unknown request: ${requestId}`);
  return saveRequest(root, { ...record, status });
}

/** 从场景反查需求：场景页点一个场景时，得知道它是哪条需求产出的。 */
export function findRequestForScene(root: string, sceneId: string): RequestRecord | undefined {
  return listRequests(root).find((record) =>
    record.scenes.some((scene) => scene.sceneId === sceneId),
  );
}

/** 列表里要显示的几个数：场景数 / 过闸门数 / 跑过几次 / 导出过几次。 */
export function requestStats(record: RequestRecord): {
  scenes: number;
  passed: number;
  batches: number;
  exports: number;
} {
  return {
    scenes: record.scenes.length,
    passed: record.scenes.filter((scene) => scene.pass).length,
    batches: record.batches.length,
    exports: record.exports.length,
  };
}

export interface UpdateRequestInput {
  title?: string;
  prompt?: string;
  acceptance?: string[];
  constraints?: string[];
  notes?: string;
}

/** 只改"人写的那几栏"。状态有独立入口（setRequestStatus），链接由产物挂。 */
export function updateRequest(
  root: string,
  id: string,
  patch: UpdateRequestInput,
): RequestRecord {
  const record = loadRequest(root, id);
  if (!record) throw new Error(`unknown request: ${id}`);
  const prompt = patch.prompt?.trim();
  if (prompt !== undefined && prompt.length < 4) throw new Error('需求至少写一句话');
  const clean = (values: string[] | undefined): string[] | undefined =>
    values?.map((value) => value.trim()).filter(Boolean);
  return saveRequest(root, {
    ...record,
    title: patch.title?.trim() || record.title,
    prompt: prompt ?? record.prompt,
    acceptance: clean(patch.acceptance) ?? record.acceptance,
    constraints: clean(patch.constraints) ?? record.constraints,
    notes: patch.notes ?? record.notes,
  });
}
