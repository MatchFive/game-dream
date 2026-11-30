/**
 * 素材 / 节点的命名。
 *
 * 为什么要在**生成时**起名：服务器原来用 `generatedName(prompt)` 把非 ASCII
 * 全替换成空格，于是中文 prompt 一律叫 "Generated asset"，整个素材库靠编号区分。
 * 名字应该是"生成它的那个人"取的——调用方知道自己在要什么。
 *
 * 派生节点（去背景 / 变体 / 编辑）不重新起名，而是在父节点名字后面加后缀：
 * `青瓦小屋_去背景` 一眼能看出它是从哪来的、做了什么。
 */

/**
 * 开头要剥掉的几层：祈使语 → 动词 → 量词。
 *
 * 分开写而不是塞成一个大正则：合成一个时因为每段都可选，`请帮我生成一只…`
 * 只会匹配到最前面的"请"就停下（剩下"帮我生成一只"全进了名字）。
 * 现在每层各剥一次、循环到不再变化为止。
 */
const FILLER_LAYERS = [
  /^(?:请|帮我|帮忙|麻烦|我要|想要|需要)/,
  /^(?:生成|画|做|出|来)/,
  /^(?:一|两|三|几)?[个只套张幅把条匹头名份]/,
];

/**
 * 从 prompt 提一个短名。取第一句——逗号后面基本都是修饰（颜色、姿态、材质），
 * 进名字只会让它变长而不变准。
 */
export function deriveTitle(prompt: string, fallback = '素材'): string {
  const text = prompt.replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  // 取第一个**非空**的句子：prompt 以逗号开头时，第一个片段是空串
  const segments = text.split(/[，,。.；;、\n]/).map((part) => part.trim()).filter(Boolean);
  let head = segments[0] ?? text;
  for (let round = 0; round < 3; round += 1) {
    const before = head;
    for (const layer of FILLER_LAYERS) head = head.replace(layer, '').trim();
    if (head === before) break;
  }
  const base = (head || text).trim();
  // 只剩标点等于没有内容（",。," 这种），退回兜底
  if (!base || !/[\p{L}\p{N}]/u.test(base)) return fallback;
  // 按字符切而不是按 UTF-16 单元，免得把 emoji 切成半个
  const chars = [...base];
  if (chars.length <= 16) return base;
  const cut = chars.slice(0, 16).join('');
  // 拉丁文按词边界截断——"a pixel art tile" 是 "tilemap" 的半截，不如 "a pixel art"
  if (/^[\x20-\x7e]+$/.test(cut)) {
    const trimmed = cut.replace(/\s+\S*$/, '').trim();
    if (trimmed) return trimmed;
  }
  return cut.trim() || fallback;
}

/** 重名就往后加序号，避免画布上出现两个"青瓦小屋" */
export function uniqueTitle(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let index = 2; index < 200; index += 1) {
    const candidate = `${base} ${index}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base} ${Date.now().toString(36)}`;
}

/** 派生节点的名字：父名 + 操作后缀 */
export function derivedTitle(parent: string | undefined, action: string): string {
  const base = parent?.trim();
  return base ? `${base}_${action}` : action;
}
