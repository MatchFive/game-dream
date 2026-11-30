import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSessionFile, type SessionTranscript } from './activity.js';

/**
 * 每一轮执行一个会话文件。
 *
 * 原来所有轮次共写 `<root>/.gamedream/session.json`：下一次执行直接覆盖，
 * 前几轮说过什么、agent 做过什么，全都没了。于是"接着改一句话"在存储层
 * 就等于"从头开始"，页面上那个对话流也只是最后一次运行的残影。
 *
 * 现在每次执行写 `sessions/<runId>.json`（+ `.jsonl`），旁边一份 `.meta.json`
 * 记"这一轮是为哪条需求、什么要求、什么时候跑的"。列轮次只读 meta（快），
 * 点开某一轮才读整份记录（可能几百 KB）。
 *
 * 有意不做 `--resume` 串联：那些 session 动辄几百 KB、一轮压缩三次，
 * 上下文早就不完整；每轮从工程现状重新开始，比拖着一份被压缩过的历史更可靠。
 */

export interface SessionRound {
  /** 运行 id（也是文件名） */
  id: string;
  requestId?: string;
  /** 这一轮人提的要求 */
  prompt: string;
  startedAt: string;
  /** 生成目录，方便知道这轮动的是哪个工程 */
  outDir?: string;
}

const roundDir = (root: string): string => join(root, '.gamedream', 'studio', 'sessions');

/** 会话文件路径（确定性：resume 时要能找回来） */
export function sessionFileFor(root: string, roundId: string): string {
  return join(roundDir(root), `${roundId}.json`);
}

function metaFileFor(root: string, roundId: string): string {
  return join(roundDir(root), `${roundId}.meta.json`);
}

export function writeRoundMeta(root: string, round: SessionRound): void {
  mkdirSync(roundDir(root), { recursive: true });
  writeFileSync(metaFileFor(root, round.id), `${JSON.stringify(round, null, 2)}\n`, 'utf8');
}

/** 列轮次：新的在前；给了 requestId 就只看这条需求的 */
export function listRounds(root: string, requestId?: string, limit = 60): SessionRound[] {
  const dir = roundDir(root);
  if (!existsSync(dir)) return [];
  const rounds: SessionRound[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.meta.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<SessionRound>;
      if (typeof parsed.id !== 'string' || typeof parsed.startedAt !== 'string') continue;
      if (requestId && parsed.requestId !== requestId) continue;
      rounds.push({
        id: parsed.id,
        ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
        prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
        startedAt: parsed.startedAt,
        ...(parsed.outDir ? { outDir: parsed.outDir } : {}),
      });
    } catch {
      // 写到一半的 meta 跳过，不影响其它轮次
    }
  }
  return rounds.sort((left, right) => right.startedAt.localeCompare(left.startedAt)).slice(0, limit);
}

export function readRound(root: string, roundId: string, limit = 200): SessionTranscript {
  return readSessionFile(`${sessionFileFor(root, roundId).replace(/\.json$/, '')}.jsonl`, limit);
}
