import { describe, expect, it } from 'vitest';
import { deriveTitle, derivedTitle, uniqueTitle } from '../web/src/lib/naming.js';

/**
 * 名字在**生成时**定下来，不是事后猜。
 *
 * 起因：服务端的 `generatedName` 把非 ASCII 全换成空格，中文 prompt 一律得到
 * "Generated asset"，整个素材库靠编号区分；派生出来的图更是完全看不出从哪来。
 */
describe('node naming', () => {
  it('takes the first clause of a Chinese prompt and drops the filler', () => {
    expect(deriveTitle('青瓦白墙的江南民居，两层，木格窗，屋檐下挂红灯笼')).toBe('青瓦白墙的江南民居');
    // "请帮我生成一只…" 里的祈使语和量词都不该进名字
    expect(deriveTitle('请帮我生成一只可爱的卡通小龙贴纸，橙色，正面')).toBe('可爱的卡通小龙贴纸');
    expect(deriveTitle('一只橘猫')).toBe('橘猫');
  });

  it('keeps English prompts usable, cutting at a word boundary', () => {
    // 不在半个单词上截断：'a pixel art tile' 是 'tilemap' 的一半
    expect(deriveTitle('a pixel art tilemap of a marsh, 4x4, seamless')).toBe('a pixel art');
    expect(deriveTitle('dragon sticker')).toBe('dragon sticker');
  });

  it('caps the length and never returns empty', () => {
    expect([...deriveTitle('很长很长很长很长很长很长很长很长的描述文字')].length).toBe(16);
    expect(deriveTitle('   ')).toBe('素材');
    // 只有标点等于没有内容，退回兜底
    expect(deriveTitle('，。，')).toBe('素材');
  });

  it('marks derived nodes by the operation, not by a new name', () => {
    // 用户的原话：应该长成 `****素材_去背景`
    expect(derivedTitle('青瓦白墙的江南民居', '去背景')).toBe('青瓦白墙的江南民居_去背景');
    expect(derivedTitle(undefined, '变体')).toBe('变体');
  });

  it('never lets two nodes share a name', () => {
    expect(uniqueTitle('橘猫', [])).toBe('橘猫');
    expect(uniqueTitle('橘猫', ['橘猫'])).toBe('橘猫 2');
    expect(uniqueTitle('橘猫', ['橘猫', '橘猫 2'])).toBe('橘猫 3');
  });
});
