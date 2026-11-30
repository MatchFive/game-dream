/**
 * 行级增删计数。
 *
 * 为什么要有它：会话里一行 "Wrote 3200 bytes to index.json" 说明不了改了多少——
 * 是新建了一个空文件，还是把 400 行的表重写成 600 行。前端要显示 `+18 −4`，
 * 数据就得在这儿算出来（工具结果只进模型上下文，不能塞整份 diff）。
 *
 * 算法：先剥掉相同的头尾（常态编辑只动中间几行，这步就把规模压下去了），
 * 中间部分用滚动数组做 LCS；超过上限就退回"行多重集差"——那时已经是大改，
 * 精确到行的数字没有意义，能给出量级就够。
 */

export interface LineStats {
  added: number;
  removed: number;
  /** 没有可比对的旧内容（新建）时为 true */
  created?: boolean;
  /** 内容一字未变 */
  unchanged?: boolean;
  /** 行数太多，用的是近似值 */
  approximate?: boolean;
}

const LCS_LIMIT = 4000;

const splitLines = (text: string): string[] => (text === '' ? [] : text.split('\n'));

function commonPrefix(a: string[], b: string[]): number {
  const max = Math.min(a.length, b.length);
  let index = 0;
  while (index < max && a[index] === b[index]) index += 1;
  return index;
}

function commonSuffix(a: string[], b: string[], prefix: number): number {
  const max = Math.min(a.length, b.length) - prefix;
  let count = 0;
  while (count < max && a[a.length - 1 - count] === b[b.length - 1 - count]) count += 1;
  return count;
}

/** LCS 长度（滚动数组，内存 O(min(n,m))） */
function lcsLength(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let previous = new Uint32Array(short.length + 1);
  let current = new Uint32Array(short.length + 1);
  for (let i = 1; i <= long.length; i += 1) {
    for (let j = 1; j <= short.length; j += 1) {
      current[j] = long[i - 1] === short[j - 1]
        ? previous[j - 1] + 1
        : Math.max(previous[j], current[j - 1]);
    }
    [previous, current] = [current, previous];
  }
  return previous[short.length];
}

/** 行多重集差：移动一行会被算成"删一行 + 加一行"，大改时够用 */
function multisetStats(before: string[], after: string[]): LineStats {
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of after) {
    const left = counts.get(line) ?? 0;
    if (left > 0) counts.set(line, left - 1);
    else added += 1;
  }
  let removed = 0;
  for (const left of counts.values()) removed += left;
  return { added, removed, approximate: true };
}

export function lineStats(before: string | undefined, after: string): LineStats {
  if (before === undefined) {
    return { added: splitLines(after).length, removed: 0, created: true };
  }
  if (before === after) return { added: 0, removed: 0, unchanged: true };

  const a = splitLines(before);
  const b = splitLines(after);
  const prefix = commonPrefix(a, b);
  const suffix = commonSuffix(a, b, prefix);
  const middleA = a.slice(prefix, a.length - suffix);
  const middleB = b.slice(prefix, b.length - suffix);

  if (middleA.length === 0 || middleB.length === 0) {
    // 纯插入或纯删除：不需要跑 LCS
    return {
      added: middleB.length,
      removed: middleA.length,
    };
  }
  if (middleA.length > LCS_LIMIT || middleB.length > LCS_LIMIT) {
    return multisetStats(middleA, middleB);
  }
  const common = lcsLength(middleA, middleB);
  return { added: middleB.length - common, removed: middleA.length - common };
}

/** 一行给模型看的说明：`(+18 −4)` / `(new file, +120 lines)` */
export function formatLineStats(stats: LineStats): string {
  if (stats.unchanged) return ' (unchanged)';
  if (stats.created) return ` (new file, +${stats.added} lines)`;
  const approx = stats.approximate ? '~' : '';
  return ` (${approx}+${stats.added} ${approx}−${stats.removed} lines)`;
}
