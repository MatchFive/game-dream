/**
 * 画风预设。
 *
 * 为什么需要：同一个提示词"青瓦民居"，不加风格限定会得到写实照片感，
 * 而素材库里的东西是古风工笔/图集——放进场景里像贴了一张照片。
 * 这里给几套**和现有素材对得上**的短语，选一下拼在描述后面就行。
 *
 * 两条约束：
 * 1. 只描述"怎么画"，不描述"画什么"（内容仍然由用户的描述决定）；
 * 2. `withStyle` 必须幂等——派生节点（编辑/变体/去背景）会把上一版带风格的
 *    提示词原样传回来，重复拼接会得到两层"风格：…"。
 */

export interface StylePreset {
  id: string;
  label: string;
  /** 一句话说明适合什么，鼠标悬停时显示 */
  tip: string;
  /** 拼到用户描述后面的风格短语 */
  prompt: string;
  /** 反向提示：这套风格最怕跑偏成什么 */
  negative?: string;
}

/** 风格的标记行：既是拼接点，也是幂等替换的锚点 */
export const STYLE_MARK = '\n风格：';

export const STYLE_PRESETS: StylePreset[] = [
  {
    id: 'ink',
    label: '水墨国风',
    tip: '宣纸质感 + 矿物颜料，做背景、气氛图',
    prompt: '中国水墨画风格，矿物颜料配色，宣纸质感，边缘柔和，大量留白',
    negative: '照片，3D渲染，霓虹灯，玻璃高光',
  },
  {
    id: 'gongbi',
    label: '工笔重彩',
    tip: '线条精细、石青石绿，做建筑与器物',
    prompt: '工笔重彩，线条精细均匀，石青石绿为主色，局部金线勾边，平涂上色',
    negative: '模糊，涂抹感，写实照片',
  },
  {
    id: 'pixel',
    label: '像素图块',
    tip: '32×32 网格、硬边缘，做图集与地形',
    prompt: '像素画，32×32 网格对齐，硬边缘无抗锯齿，有限色板，俯视角',
    negative: '渐变，模糊，写实纹理',
  },
  {
    id: 'sticker',
    label: '卡通贴纸',
    tip: '粗描边 + 纯透明背景，做单件素材/角色',
    prompt: '扁平矢量贴纸，粗描边，柔和赛璐璐上色，主体居中，背景完全透明',
    negative: '写实，噪点纹理，投影背景',
  },
  {
    id: 'iso',
    label: '等距斜视',
    tip: '2:1 斜投影，做建筑与道具立绘',
    prompt: '等距视角游戏素材，2:1 斜投影，柔和环境光遮蔽，轮廓清晰',
    negative: '透视畸变，鱼眼',
  },
  {
    id: 'paint',
    label: '厚涂插画',
    tip: '可见笔触，做概念图与关键帧',
    prompt: '厚涂半写实插画，可见笔触，自然光，边缘概括不勾线',
    negative: '矢量线稿，平涂',
  },
];

export function styleById(id?: string): StylePreset | undefined {
  if (!id) return undefined;
  return STYLE_PRESETS.find((preset) => preset.id === id);
}

/** 去掉已有的风格行，拿回用户自己写的那部分 */
export function stripStyle(text: string): string {
  const at = text.indexOf(STYLE_MARK);
  return (at >= 0 ? text.slice(0, at) : text).trim();
}

/** 拼风格；重复调用不会叠加（先剥再拼） */
export function withStyle(text: string, style?: StylePreset): string {
  const base = stripStyle(text);
  if (!style) return base;
  return `${base}${STYLE_MARK}${style.prompt}`;
}

/** 从提示词里认出用的是哪套预设（老节点没有 params.style 时的兜底） */
export function styleIdOfPrompt(text?: string): string | undefined {
  if (!text) return undefined;
  const at = text.indexOf(STYLE_MARK);
  if (at < 0) return undefined;
  const fragment = text.slice(at + STYLE_MARK.length).trim();
  return STYLE_PRESETS.find((preset) => preset.prompt === fragment)?.id;
}
