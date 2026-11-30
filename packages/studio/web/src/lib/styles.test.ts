import { describe, expect, it } from 'vitest';
import { STYLE_MARK, STYLE_PRESETS, styleById, styleIdOfPrompt, stripStyle, withStyle } from './styles';

describe('style presets', () => {
  it('appends the style fragment after the user description', () => {
    const ink = styleById('ink');
    expect(withStyle('青瓦民居', ink)).toBe(`青瓦民居${STYLE_MARK}${ink?.prompt}`);
  });

  it('returns the bare description when no style is selected', () => {
    expect(withStyle('青瓦民居', undefined)).toBe('青瓦民居');
  });

  /**
   * 派生节点会把上一版带风格的提示词原样传回来（编辑/变体/去背景）。
   * 不幂等的话，改三次就得到三层"风格：…"，提示词越改越长。
   */
  it('is idempotent when the same style is applied twice', () => {
    const pixel = styleById('pixel');
    const once = withStyle('地块贴图', pixel);
    expect(withStyle(once, pixel)).toBe(once);
  });

  it('swaps the style instead of stacking a second one', () => {
    const swapped = withStyle(withStyle('民居', styleById('ink')), styleById('pixel'));
    expect(swapped.split(STYLE_MARK)).toHaveLength(2);
    expect(swapped.endsWith(styleById('pixel')?.prompt ?? '')).toBe(true);
  });

  it('strips a style line left over from a derived prompt', () => {
    const composed = withStyle('民居', styleById('ink'));
    expect(stripStyle(composed)).toBe('民居');
    expect(stripStyle('没有风格的描述')).toBe('没有风格的描述');
  });

  it('recovers the preset from an old prompt without params.style', () => {
    const iso = styleById('iso');
    expect(styleIdOfPrompt(withStyle('塔楼', iso))).toBe('iso');
    expect(styleIdOfPrompt('塔楼')).toBeUndefined();
    expect(styleIdOfPrompt(`塔楼${STYLE_MARK}某个已删掉的风格`)).toBeUndefined();
  });

  it('keeps every preset id unique and every fragment distinguishable', () => {
    expect(new Set(STYLE_PRESETS.map((preset) => preset.id)).size).toBe(STYLE_PRESETS.length);
    expect(new Set(STYLE_PRESETS.map((preset) => preset.prompt)).size).toBe(STYLE_PRESETS.length);
  });
});
