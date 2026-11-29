#!/usr/bin/env node
/**
 * 截一张本地页面的图，用于看真实渲染（布局、截断、对位）。
 *
 * 为什么不直接 `chrome --headless --screenshot`：
 * 1. 必须给 `--user-data-dir`，否则会撞上你正在用的 Chrome 配置目录，直接失败；
 * 2. `--virtual-time-budget` 在这台机器上会让进程卡住被 SIGTERM 杀掉；
 * 3. 它不等 SPA 渲染完，React 刚挂载就截，图是空的。
 * Playwright 这三件事都处理好了，所以这里用它。
 *
 * 用法：
 *   node scripts/shot.mjs http://127.0.0.1:52434/ tmp/ui.png
 *   node scripts/shot.mjs http://127.0.0.1:52434/ tmp/ui.png --wait ".rail-list"
 *   node scripts/shot.mjs <url> <out> --size 1440x900 --delay 800 --full
 */
import { chromium } from 'playwright';

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('usage: node scripts/shot.mjs <url> <out.png> [--wait selector] [--size WxH] [--delay ms] [--full]');
  process.exit(1);
}

const [url, out] = args;
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const size = String(option('--size', '1440x900')).split('x');
const width = Number(size[0]) || 1440;
const height = Number(size[1]) || 900;
const delay = Number(option('--delay', '600'));
const waitFor = option('--wait', '');
const fullPage = args.includes('--full');

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width, height } });
  await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
  if (waitFor) await page.waitForSelector(waitFor, { timeout: 15_000 }).catch(() => undefined);
  if (delay > 0) await page.waitForTimeout(delay);
  await page.screenshot({ path: out, fullPage });
  console.log(`saved ${out} ${width}x${height}`);
} finally {
  await browser.close();
}
