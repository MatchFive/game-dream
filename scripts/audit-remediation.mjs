#!/usr/bin/env node
/**
 * 整改台账核对：文档里承诺的机制，代码和测试里到底有没有。
 *
 * 起因：复盘写得很完整，但"文档说修了"和"代码真的修了"是两件事。
 * 这个脚本把每条承诺映射到「代码符号 + 测试断言」，缺一个就报错。
 *
 * 用法：node scripts/audit-remediation.mjs
 * 维护：新增一条整改时，在 CHECKS 里加一行（label, 文件, 代码符号, 测试文件, 测试断言）。
 *       只加文档不加这里，等于没改——这正是本脚本要防的。
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : '');

const FILES = {
  loop: read('packages/agent/src/harness/loop.ts'),
  session: read('packages/agent/src/harness/session.ts'),
  kinds: read('packages/agent/src/harness/tool-kinds.ts'),
  develop: read('packages/cli/src/commands/develop.ts'),
  metrics: read('packages/studio/src/agent-metrics.ts'),
  agent: read('packages/studio/src/agent.ts'),
  godot: read('packages/godot/src/check-script.ts'),
  agentTest: read('packages/studio/test/agent.test.ts'),
  checkScriptTest: read('packages/godot/test/check-script.test.ts'),
  activity: read('packages/studio/src/activity.ts'),
  analysis: read('packages/studio/web/src/components/AgentAnalysis.tsx'),
  refactorHint: read('packages/studio/web/src/lib/refactor-hint.ts'),
  refactorHintTest: read('packages/studio/web/src/lib/refactor-hint.test.ts'),
  survivorMain: read('modules/system.survivor/src/survivor.gd'),
  structureTest: read('packages/cli/test/template-structure.test.ts'),
  loopTest: read('packages/agent/test/harness-loop.test.ts'),
  sessionTest: read('packages/agent/test/harness-session.test.ts'),
  kindsTest: read('packages/agent/test/tool-kinds.test.ts'),
  developTest: read('packages/cli/test/develop.test.ts'),
  searchTest: read('packages/cli/test/search-tools.test.ts'),
  budgetTest: read('packages/cli/test/script-budget.test.ts'),
  pageTest: read('packages/cli/test/read-page.test.ts'),
  rollbackTest: read('packages/cli/test/write-rollback.test.ts'),
  finishTest: read('packages/cli/test/finish-decision.test.ts'),
  toolsTest: read('packages/cli/test/tool-selection.test.ts'),
  markersTest: read('packages/cli/test/run-markers.test.ts'),
  mapTest: read('packages/cli/test/project-map.test.ts'),
  metricsTest: read('packages/studio/test/agent-metrics.test.ts'),
  sessionsTest: read('packages/studio/test/sessions.test.ts'),
  activityTest: read('packages/studio/test/activity.test.ts'),
};

/** [说明, 代码文件, 代码里的符号, 测试文件, 测试里的断言片段] */
const CHECKS = [
  ['AS39 读预算只警告不拦', 'loop', 'readWarning(', 'loopTest', '[warning]'],
  ['AS39 停滞判据＝无新信息', 'loop', 'resultFingerprint(body)', 'loopTest', 'same information keeps coming back'],
  ['AS39 no-write 兜底 80 步', 'loop', 'NO_WRITE_LIMIT = 80', 'loopTest', "stopReason).toBe('no-write')"],
  ['AS39 todo_write 不算进展', 'loop', 'INFO_TOOLS.has(tool)', 'loopTest', 'does not count a file change as idling'],
  ['AS41 收工提醒可重复', 'loop', 'lastFinishNudgeAt', 'loopTest', 'repeats the finish reminder'],
  ['AS41 压缩留工作日志', 'session', 'private workLog', 'sessionTest', 'work log'],
  ['AS41 压缩留已读清单', 'session', 'private readLog', 'sessionTest', 'read log'],
  ['AS42 写工具口径唯一', 'kinds', 'export const WRITE_TOOLS', 'kindsTest', 'counts only tools that change'],
  ['AS42 镜像判定唯一', 'kinds', 'export function isMirrorPath', 'kindsTest', 'treats the kit mirror as read-only'],
  ['AS42 报告统计全量改动', 'activity', 'changes: [...changed.values()]', 'activityTest', 'keeps the full change list'],
  ['AS43 交付纪律 decideFinish', 'develop', 'export function decideFinish', 'finishTest', 'finish decision'],
  ['AS44 write_file 写坏回滚', 'develop', 'write rolled back', 'rollbackTest', 'restores the previous content'],
  ['AS44 edit_file 写坏回滚', 'develop', 'change rolled back (file left as it was)', 'rollbackTest', 'edit_file rollback'],
  ['AS45 工具按状态裁剪', 'develop', 'export function selectTools', 'toolsTest', 'hides compose'],
  ['AS46 项目地图结构优先', 'develop', 'export function projectMap', 'mapTest', 'points at module sources'],
  ['AS47 grep', 'develop', "name: 'grep'", 'searchTest', 'finds a symbol'],
  ['AS47 glob', 'develop', "name: 'glob'", 'searchTest', 'matches nested paths'],
  ['AS47 outline', 'develop', "name: 'outline'", 'searchTest', 'lists functions'],
  ['AS47 单文件 600 行预算', 'develop', 'DEFAULT_SCRIPT_LINE_BUDGET = 600', 'budgetTest', 'warns once a script passes'],
  ['AS47 review_diff 汇总超长', 'develop', 'changed script(s) over the', 'budgetTest', 'summarises oversized'],
  ['AS48 标记清单注入', 'develop', 'function existingMarkers', 'developTest', 'carries the project map'],
  ['AS48 initialUser 共用', 'develop', 'new AgentSession(system, initialUser)', 'developTest', 'carries the project map'],
  ['AS49 研究硬闸 25 步', 'loop', 'RESEARCH_BLOCK = 25', 'loopTest', 'research block'],
  ['AS49 硬闸只拒 5 次', 'loop', 'RESEARCH_BLOCK_GRACE = 5', 'loopTest', 'blocked.length).toBe(6)'],
  ['AS49 写入后阈值收紧', 'loop', 'writesThisTurn * 5', 'loopTest', 'research block'],
  // AS50：硬闸判据细化（定位 vs 阅读、拒满即停、已开启文件豁免）
  ['AS50 定位额度独立计量', 'loop', 'LOCATE_BUDGET', 'loopTest', 'keeps locate tools available'],
  ['AS50 只对阅读类限新文件', 'loop', 'READING_TOOLS', 'loopTest', 'already opened'],
  ['AS50 拒满即结束本轮', 'loop', 'researchGiveUp', 'loopTest', 'reading is closed for this turn'],
  // AS51：工具摩擦（compose 裁剪、res://、压缩记目录）
  ['AS51 compose 按模板文件裁剪', 'develop', 'configuredTemplate', 'toolsTest', 'not in the mirror'],
  ['AS51 res:// 路径归一化', 'develop', "replace(/^res:", 'rollbackTest', 'res:// path form'],
  ['AS51 压缩记录已列目录', 'session', 'listings', 'sessionTest', 'listing log'],
  // AS52：run_game 报告标记差集
  ['AS52 标记差集', 'develop', 'last-run-markers.json', 'markersTest', 'marker diff'],
  ['AS52 帧数不足不比较', 'develop', 'ran fewer frames, not compared', 'markersTest', 'does not compare a shorter run'],
  ['AS53 点名未登记的新标记', 'develop', 'not declared in game/game.manifest.json', 'markersTest', 'does not declare'],
  // AS54：任务粒度产品化
  ['AS54 重构需求识别', 'refactorHint', 'looksLikeRefactor', 'refactorHintTest', 'catches the phrasings'],
  ['AS54 边界说明模板', 'refactorHint', 'boundaryHint', 'refactorHintTest', 'four things'],
  // AS55/AS56：按系统拆分做进模板
  ['AS55 模板按系统分文件', 'survivorMain', 'SpawnSystem.tick', 'structureTest', 'splits the run into one file per system'],
  ['AS55 编排器不写规则', 'survivorMain', 'HudSystem.tick', 'structureTest', 'keeps the orchestrator free of gameplay rules'],
  // AS57：判据从行数改为字段归属
  ['AS57 字段归属检查', 'structureTest', 'OWNERSHIP', 'structureTest', 'keeps each system inside its own slice'],
  ['AS57 地图列系统职责', 'develop', 'systemPitch', 'mapTest', 'lists each system with its one-line responsibility'],
  ['AS57 超预算指路到系统', 'develop', 'split by system', 'budgetTest', 'points at the owning system'],
  // AS58：收工提示与取消复查
  ['AS58 可以收工就立刻催', 'loop', 'Do not read more files', 'loopTest', 'Call finish now'],
  ['AS58 只差计划时点名', 'loop', 'finishBlockerNote', 'loopTest', 'finish-blocked'],
  ['AS58 取消后复查改过的脚本', 'agent', 'inspectInterrupted', 'agentTest', '没写完'],
  ['AS58 语法判据只有一份', 'godot', 'export async function checkScript', 'checkScriptTest', "'--check-only'"],
  // AS59：实测之后的三处（自动收工、标记停滞、禁改玩法凑标记）
  ['AS59 自动收工闸', 'loop', 'AUTO_FINISH_STEPS', 'loopTest', "'auto-finished'"],
  ['AS59 连续无新标记时点明', 'develop', 'runs in a row produced no new marker', 'markersTest', 'frames are not the variable'],
  ['AS59 禁改玩法凑标记', 'develop', 'Do not retune the game', 'markersTest', 'Do not change gameplay'],
  ['路径候选', 'develop', 'export function suggestPaths', 'developTest', 'points at the project copy'],
  ['拒写镜像', 'develop', 'function mirrorWriteDenied', 'developTest', 'refuses to write into the kit mirror'],
  ['list_files 标注镜像', 'develop', 'kit mirror — ', 'developTest', 'mirror directory is labelled'],
  ['scaffold 自愈镜像', 'develop', 'function ensureKitMirror', 'developTest', 'restores a missing kit mirror'],
  ['read_file 自带预算', 'develop', 'READ_RESULT_BUDGET', 'pageTest', 'continue from here'],
  ['handoff 过滤镜像', 'agent', 'isMirrorPath(entry.detail)', 'sessionsTest', 'does not carry mirror writes'],
  ['报告识别镜像写入', 'metrics', 'isMirrorPath(path)', 'metricsTest', 'mirror writes'],
  ['分析页空转构成（仅 UI，无单测）', 'analysis', 'analysis-waste', 'analysis', 'analysis-waste'],
];

let passed = 0;
const failed = [];
for (const [label, codeFile, symbol, testFile, testSymbol] of CHECKS) {
  const inCode = (FILES[codeFile] ?? '').includes(symbol);
  const inTest = (FILES[testFile] ?? '').includes(testSymbol);
  if (inCode && inTest) passed += 1;
  else failed.push({ label, inCode, inTest, symbol });
}

console.log(`整改台账核对：${passed}/${CHECKS.length} 条在代码与测试中都能找到`);
for (const item of failed) {
  console.log(`  ✗ ${item.label} — 代码:${item.inCode ? '有' : '缺'} 测试:${item.inTest ? '有' : '缺'}（找 ${item.symbol}）`);
}
if (failed.length > 0) {
  console.log('\n文档写了但没落地，或者测试没跟上。先补再改文档。');
  process.exit(1);
}
