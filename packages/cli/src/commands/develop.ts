import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { modelEnv } from '../model-settings.js';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  AgentLoop,
  AgentPluginTree,
  AgentSession,
  FakeProvider,
  createPlanPlugin,
  createProvider,
  readBudgetPlugin,
  isMirrorPath,
  type HarnessPlugin,
  type HarnessTool,
  type PlanItem,
  type HarnessToolResult,
  type ModelProvider,
  type ProviderKind,
} from '@gamedream/agent';
import { composeProject, copyPath } from '@gamedream/core';
import { checkScript, detectGodot, runCommand, type CommandRunner } from '@gamedream/godot';
import { verifyCommand, type VerifyReport } from './verify.js';
import {
  McpRegistry,
  defaultMcpConfigs,
  type McpRegistryTool,
} from './mcp.js';
import { listSkills, resolveSkillDirectory } from './skill-directory.js';
import {
  ToolPermissionGate,
  loadPermissionPolicy,
  mergePermissionLists,
} from './permissions.js';
import { resolveTokenPricing, tokenCostRates, type TokenPricing } from '../pricing.js';
import { formatLineStats, lineStats } from './text-diff.js';

export interface DevelopmentCase {
  id: string;
  prompt: string;
  skill: string;
  expected_markers?: string[];
  expected_playable?: boolean;
}

/** 与 Studio 侧对齐：24 步（读 → 改 → 验 → 修） */
/**
 * **熔断**，不是业务上限。
 *
 * 步数不再限制"能干多久"：判环交给 `LoopGuard`（同参重复/周期环/无进展）。
 * 这个值只是防止代码 bug 造成真死循环把额度烧光；正常任务不该跑到这里。
 * 触发时 `turn/end` 记 `reason: 'max-steps'`，前端按异常显示。
 */
export const DEFAULT_MAX_STEPS = 400;

export interface DevelopOptions {
  prompt: string;
  outDir: string;
  skillsDir: string;
  skillsDirs?: string[];
  skill: string;
  providerKind: ProviderKind;
  provider?: ModelProvider;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  runner?: CommandRunner;
  maxSteps?: number;
  maxTokens?: number;
  maxPromptTokens?: number;
  maxCostUsd?: number;
  pricing?: TokenPricing;
  visual?: boolean;
  expectedMarkers?: string[];
  mcpConfig?: string;
  mcpConfigs?: string[];
  mcpServer?: string;
  mcpServers?: string[];
  resume?: boolean;
  fork?: string;
  readOnly?: boolean;
  candidates?: number;
  cacheBreakpoints?: boolean;
  permissions?: string;
  denyTools?: string[];
  askTools?: string[];
  yes?: boolean;
  eventsFile?: string;
  approvalDir?: string;
  runId?: string;
  eventSeqStart?: number;
  onChunk?: (chunk: string) => void;
  /** 跳过引擎预检：只有明确知道要在无引擎环境下跑工具流程时才打开 */
  allowMissingEngine?: boolean;
  /** 读模型配置的目录（默认与 outDir 相同） */
  workspaceDir?: string;
  /** 这条需求的验收标准；finish 必须逐条给出证据 */
  acceptance?: string[];
  /** 美术素材库根目录；list_art/import_art 只在这个目录里活动 */
  artDir?: string;
  /** 素材索引 JSON（默认 <outDir>/.gamedream/art-index.json） */
  artIndex?: string;
  /**
   * 会话文件写哪儿（默认 `<outDir>/.gamedream/session.json`）。
   *
   * Studio 按"需求 + 轮次"各存一份：同一份 session.json 被下一次执行覆盖，
   * 之前几轮说过什么就没了——多轮对话在存储层根本存不住。
   */
  sessionOut?: string;
}

const ENGINE_MISSING_ERROR =
  'Godot 4.4+ not found. Set GODOT_BIN to the console executable (Godot_v4.*_console.exe) or add godot to PATH. '
  + 'Verify would skip G2/G3, so the run would spend model steps without producing a playable build.';

export interface CandidateReport {
  index: number;
  outDir: string;
  score: number;
  report: DevelopReport;
}

export interface CandidatesReport {
  selected: CandidateReport;
  candidates: CandidateReport[];
}

export interface UsageTotals {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd?: number;
}

export interface ManageBudgetExceeded {
  kind: 'total-tokens' | 'prompt-tokens' | 'cost';
  limit: number;
  used: number;
}

export interface DevelopReport {
  provider: string;
  skill: string;
  outDir: string;
  steps: number;
  actions: string[];
  finished: boolean;
  /**
   * 这一轮为什么结束：finished / stalled / max-steps / budget / stopped。
   *
   * 只有 finished 是"做完了"。`stalled` 是"连续多步没有改动文件"被提前结束——
   * 以前这种情况要磨到步数上限才停，界面上只会看到一句"步数熔断"，看不出是空转。
   */
  reason?: string;
  missingMarkers: string[];
  mcpTools: string[];
  sessionPath: string;
  resumed: boolean;
  forked?: string;
  generation: number;
  usage: UsageTotals;
  pricing?: { model: string; source: string; known: boolean };
  budgetExceeded?: ManageBudgetExceeded;
  /** 这一轮的计划清单（模型自己拆的步骤与其状态） */
  plan: PlanItem[];
  verify: VerifyReport;
}

interface DevelopContext extends DevelopOptions {
  projectDir: string;
  mcp?: McpRegistry;
}

interface Tool {
  name: string;
  description: string;
  run(args: Record<string, unknown>, context: DevelopContext): Promise<HarnessToolResult>;
}

interface MirrorState {
  ok: boolean;
  restored: string[];
  error?: string;
}

/**
 * `.gamedream/modules` 与 `.gamedream/templates` 是 skill kit 的镜像，compose 只认这里。
 *
 * 镜像缺了（老项目、或者被 rm 过）时 compose 会永远 ENOENT——现场这一轮因此连
 * 12 次失败，而模型把"compose 失败"读成了"我应该直接改镜像里的源码"，
 * 于是 8 次写全落在镜像上，游戏一点没变。scaffold 的 noop 分支顺手补回：
 * 这是唯一一次"本来什么都不做、却能顺手把项目救活"的机会。
 */
function ensureKitMirror(context: DevelopContext): MirrorState {
  const modulesDir = join(context.outDir, '.gamedream', 'modules');
  const templatesDir = join(context.outDir, '.gamedream', 'templates');
  if (existsSync(modulesDir) && existsSync(templatesDir)) return { ok: true, restored: [] };
  try {
    const kit = join(resolveSkillDirectory(skillRoots(context), String(context.skill)), 'kit');
    const restored: string[] = [];
    const pairs: Array<[string, string, string]> = [
      [join(kit, 'modules'), modulesDir, '.gamedream/modules'],
      [join(kit, 'templates'), templatesDir, '.gamedream/templates'],
    ];
    for (const [source, target, label] of pairs) {
      if (existsSync(target) || !existsSync(source)) continue;
      mkdirSync(dirname(target), { recursive: true });
      copyPath(source, target);
      restored.push(label);
    }
    return { ok: true, restored };
  } catch (error) {
    return { ok: false, restored: [], error: (error as Error).message };
  }
}

/**
 * 假 provider 的固定剧本。它也要先写计划再干活——否则 canFinish 里的计划闸门会把它拦在门外，
 * 而且测试应该覆盖真实流程的形状（plan → 做 → verify → 勾掉 → finish）。
 */
const SCRIPTED_ACTIONS = [
  JSON.stringify({
    tool: 'todo_write',
    args: {
      items: [
        { title: 'scaffold the demo project', status: 'active' },
        { title: 'verify the gates', status: 'pending' },
      ],
    },
  }),
  JSON.stringify({ tool: 'scaffold', args: {} }),
  JSON.stringify({ tool: 'verify', args: {} }),
  JSON.stringify({
    tool: 'todo_write',
    args: {
      items: [
        { title: 'scaffold the demo project', status: 'done' },
        { title: 'verify the gates', status: 'done' },
      ],
    },
  }),
  JSON.stringify({ tool: 'review_diff', args: {} }),
  JSON.stringify({ tool: 'finish', args: { summary: 'demo generated and verified' } }),
];

export function loadDevelopmentCase(path: string): DevelopmentCase {
  const data = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (typeof data !== 'object' || data === null) throw new Error('invalid development case');
  const entry = data as Record<string, unknown>;
  const id = String(entry.id ?? '');
  const prompt = String(entry.prompt ?? '');
  const skill = String(entry.skill ?? '');
  if (!id || !prompt || !skill) throw new Error('development case requires id, prompt, and skill');
  return {
    id,
    prompt,
    skill,
    expected_markers: Array.isArray(entry.expected_markers)
      ? entry.expected_markers.map(String)
      : undefined,
    expected_playable: typeof entry.expected_playable === 'boolean' ? entry.expected_playable : true,
  };
}

function splitPaths(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[;,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function skillRoots(options: DevelopOptions): string[] {
  const roots = [
    ...(options.skillsDirs ?? []),
    ...(options.skillsDir ? [options.skillsDir] : []),
    ...splitPaths(options.env?.GAMEDREAM_SKILLS_DIRS),
    join(options.outDir, '.claude', 'skills'),
    join(options.outDir, '.commandcode', 'skills'),
    join(options.outDir, 'skills'),
  ].filter(Boolean);
  return [...new Set(roots)];
}

function mcpConfigPaths(options: DevelopOptions): string[] {
  const explicit = [
    ...(options.mcpConfigs ?? []),
    ...splitPaths(options.mcpConfig),
    ...splitPaths(options.env?.GAMEDREAM_MCP_CONFIGS),
  ];
  const automatic = options.providerKind === 'fake'
    ? []
    : defaultMcpConfigs(options.outDir);
  return [...new Set([...explicit, ...automatic])];
}

function mcpServerNames(options: DevelopOptions): string[] | undefined {
  const names = [
    ...(options.mcpServers ?? []),
    ...splitPaths(options.mcpServer),
    ...splitPaths(options.env?.GAMEDREAM_MCP_SERVERS),
  ];
  return names.length > 0 ? [...new Set(names)] : undefined;
}

function inside(root: string, relative: string): string {
  // Godot 的 `res://` 就是项目根，模型会自然这么写（现场 check_script 因此失败一次）。
  // 在唯一边界处归一化，所有路径工具一起受益；越界检查照旧在解析后做。
  const normalized = relative.replace(/^res:\/\//, '').replace(/^\.\//, '');
  const target = resolve(root, normalized);
  const normalizedRoot = resolve(root) + sep;
  if (target !== resolve(root) && !target.startsWith(normalizedRoot)) {
    throw new Error(`path escapes project: ${relative}`);
  }
  return target;
}

interface EditSnapshot {
  path: string;
  before: string;
  after: string;
}

/**
 * 自评用的 diff：按行做多重集合差，给出"加了哪几行、删了哪几行"的预览。
 *
 * 不做真正的 LCS：一个 1900 行的脚本做 O(n*m) 会把 runner 卡住，而自评要的是
 * "你是不是真的看过自己改了什么"，不是可提交的 patch。
 */
export function renderSelfReview(
  entries: EditSnapshot[],
  bulk: Array<{ tool: string; count: number }>,
  lineBudget = DEFAULT_SCRIPT_LINE_BUDGET,
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const beforeLines = entry.before ? entry.before.split('\n') : [];
    const afterLines = entry.after ? entry.after.split('\n') : [];
    const beforeCount = new Map<string, number>();
    for (const line of beforeLines) beforeCount.set(line, (beforeCount.get(line) ?? 0) + 1);
    const afterCount = new Map<string, number>();
    for (const line of afterLines) afterCount.set(line, (afterCount.get(line) ?? 0) + 1);
    const added: string[] = [];
    for (const line of afterLines) {
      const left = beforeCount.get(line) ?? 0;
      if (left > 0) beforeCount.set(line, left - 1);
      else added.push(line);
    }
    const removed: string[] = [];
    for (const line of beforeLines) {
      const left = afterCount.get(line) ?? 0;
      if (left > 0) afterCount.set(line, left - 1);
      else removed.push(line);
    }
    lines.push(`${entry.path}  +${added.length} -${removed.length}`);
    for (const line of removed.slice(0, 4)) lines.push(`  - ${line.trim().slice(0, 120)}`);
    for (const line of added.slice(0, 10)) lines.push(`  + ${line.trim().slice(0, 120)}`);
    if (added.length > 10 || removed.length > 4) lines.push('  … (truncated)');
  }
  for (const item of bulk) lines.push(`${item.tool}  ${item.count} 次（批量生成，未逐行比对）`);
  // 超长脚本清单放在截断之后：这是"该不该继续往这个文件里加"的判据，不能被 120 行截掉
  const oversized = entries
    .filter((entry) => entry.path.endsWith('.gd'))
    .map((entry) => ({ path: entry.path, lines: entry.after ? entry.after.split('\n').length : 0 }))
    .filter((entry) => entry.lines > lineBudget)
    .sort((left, right) => right.lines - left.lines);
  const body = lines.slice(0, 120).join('\n');
  if (oversized.length === 0) return body;
  return [
    body,
    `[size] ${oversized.length} changed script(s) over the ${lineBudget}-line budget:`,
    ...oversized.slice(0, 8).map((entry) => `  ${entry.path}  ${entry.lines} lines`),
    'New behaviour belongs in a new script; split one cohesive group of functions instead of growing these.',
  ].join('\n');
}

async function checkGdScript(
  context: DevelopContext,
  relative: string,
): Promise<{ ok: boolean; output: string }> {
  const godot = await detectGodot({ env: context.env, runner: context.runner });
  if (!godot) return { ok: false, output: 'Godot 4.4+ not found' };
  // 参数与判据在 @gamedream/godot 里只有一份：Studio 取消后查"项目有没有被改坏"
  // 走的也是它，两处不一致就会出现"agent 说没问题、界面说坏了"。
  const checked = await checkScript(context.outDir, relative, godot, context.runner);
  return { ok: checked.ok, output: checked.output };
}

/**
 * 项目"已经打印过"的验收标记。
 *
 * 现场：需求里写着"原有标记一个不少"，模型不知道有哪些，于是 grep GAMEDREAM_ 满仓库找，
 * 还去翻 `.gamedream/plan.json`（那不是标记清单）——光这一件事花了十几步。
 * 标记清单就在 `game/game.manifest.json`，直接给它。
 */
function existingMarkers(projectDir: string, limit = 24): string[] {
  try {
    const manifest = JSON.parse(
      readFileSync(join(projectDir, 'game/game.manifest.json'), 'utf8'),
    ) as { acceptance?: { markers?: unknown } };
    const markers = Array.isArray(manifest.acceptance?.markers)
      ? manifest.acceptance.markers.map(String).filter(Boolean)
      : [];
    return markers.slice(0, limit);
  } catch {
    return [];
  }
}

function missingExpectedMarkers(projectDir: string, expected: string[] | undefined): string[] {
  if (!expected || expected.length === 0) return [];
  try {
    const manifest = JSON.parse(
      readFileSync(join(projectDir, 'game/game.manifest.json'), 'utf8'),
    ) as { acceptance?: { markers?: unknown } };
    const markers = Array.isArray(manifest.acceptance?.markers)
      ? manifest.acceptance.markers.map(String)
      : [];
    return expected.filter((marker) => !markers.includes(marker));
  } catch {
    return [...expected];
  }
}

/**
 * 没有计划就不许改文件。
 *
 * 实测：天劫那条需求要跨 4 个子系统，模型从第 1 步一路写到第 60 步都没拆过步骤，
 * 步数用完时只有 2/8 项被勾掉。事后补的"第 3 步催拆计划"是提醒，管不住；
 * 这里做成硬闸——先写清单，再动文件。写一条只改一行的需求也只多一次工具调用。
 */
const MUTATING_TOOLS = new Set(['scaffold', 'compose', 'write_file', 'edit_file', 'patch', 'import_art']);

/**
 * 预算快用完时的收尾指令。
 *
 * 实测两条需求都是同一个死法：功能已经做完、verify 也过了，但它继续打磨/探索，
 * 40 步耗尽时一次 finish 都没调用。所以到 65% 预算、只剩最后一项没勾，
 * 就直接告诉它"停止新增改动，去 verify → 勾掉 → review_diff → finish"。
 */
const CLOSING_NUDGE =
  'Step budget is nearly used. Stop polishing and stop exploring: run verify (or run_game to prove the markers), '
  + 'tick the remaining todo_write item, call review_diff, then finish. Do not start new edits.';


/** 去掉空白与中英文标点，只留字符本身，用来做"是不是同一条验收项"的粗略比对。 */
function normalizeAcceptance(value: string): string {
  return value.replace(/[\s，。；、,.;:：·（）()「」“”"']/g, '').toLowerCase();
}

function acceptanceMatches(required: string, provided: string): boolean {
  const left = normalizeAcceptance(required);
  const right = normalizeAcceptance(provided);
  if (!left || !right) return false;
  if (right.includes(left) || left.includes(right)) return true;
  // 验收项一般以功能名开头，前 6 个字相同就认为是同一条（模型常会加前后缀）
  return left.slice(0, 6) === right.slice(0, 6);
}

/**
 * finish 前逐条对验收项。
 *
 * 闸门只证明"工程能跑"，计划全勾只证明"它自己认为做完了"。真正要回答的是
 * "需求里写的每一条，拿什么证明"。所以 finish 必须带上 acceptance: [{item, evidence}]，
 * 缺项或证据为空都拒绝收工。
 */
/**
 * 收工判定：闸门过了、文件改过了，就该让它交付。
 *
 * 以前计划没勾完会拦住 finish。结果是 12 轮里 8 轮闸门全过、却只有 3 次 finish 调用——
 * 模型不是做不出来，是被"计划没勾完"卡着，一路磨到步数上限。计划是**排序工具**，
 * 不是交付门槛：没勾完要提示（写进总结），但不该阻止交付。
 *
 * 唯一保留的硬闸是"一项计划都没有"——那说明它还没把需求拆开，不是做完了没勾。
 */
export function decideFinish(input: {
  verified: boolean;
  mutated: boolean;
  planItems: number;
  openItems: string[];
}): { ok: boolean; reason?: string; openPlan?: { count: number; titles: string[] } } {
  if (!input.verified) return { ok: false, reason: 'verification has not passed or required case markers are missing' };
  if (!input.mutated) {
    return {
      ok: false,
      reason: 'no file has been changed yet: read the project, implement the request, then verify again',
    };
  }
  if (input.planItems === 0) {
    return {
      ok: false,
      reason: 'call todo_write first to split the request into 3-8 steps, then implement them',
    };
  }
  if (input.openItems.length === 0) return { ok: true };
  return {
    ok: true,
    openPlan: { count: input.openItems.length, titles: input.openItems.slice(0, 5) },
  };
}

function checkFinishAcceptance(
  args: Record<string, unknown>,
  required: string[] | undefined,
): string | null {
  if (!required || required.length === 0) return null;
  const raw = args.acceptance;
  const provided = (Array.isArray(raw) ? raw : [])
    .map((entry) => {
      const value = (entry ?? {}) as { item?: unknown; evidence?: unknown };
      return { item: String(value.item ?? '').trim(), evidence: String(value.evidence ?? '').trim() };
    })
    .filter((entry) => entry.item.length > 0);

  if (provided.length === 0) {
    return [
      'finish rejected: this request has acceptance items, so pass evidence for each:',
      ...required.map((item, index) => `  ${index + 1}. ${item}`),
      'Shape: {"summary":"...","acceptance":[{"item":"<验收项>","evidence":"<文件 + 标记 / verify 闸门 / 截图>"}]}',
    ].join('\n');
  }
  const missing = required.filter(
    (item) => !provided.some((entry) => acceptanceMatches(item, entry.item)),
  );
  if (missing.length > 0) {
    return [
      'finish rejected: these acceptance items have no evidence:',
      ...missing.map((item) => `  - ${item}`),
      'Add one entry per item with concrete evidence (which file, which marker, which gate).',
    ].join('\n');
  }
  const empty = provided.filter((entry) => entry.evidence.length === 0);
  if (empty.length > 0) {
    return `finish rejected: evidence is empty for ${empty.map((entry) => entry.item).join(' / ')}`;
  }
  return null;
}

function readOnlyDenied(context: DevelopContext, tool: string): HarnessToolResult | null {
  return context.readOnly
    ? {
        ok: false,
        output: `Permission denied: ${tool} is mutating; run without --read-only to allow it.`,
      }
    : null;
}

function slug(input: string): string {
  const value = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return value || 'gamedream-demo';
}

function listFiles(root: string, prefix = ''): string[] {
  if (!existsSync(root)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(join(root, entry.name), relative));
    else files.push(relative);
  }
  return files.sort();
}

/** 建议路径时不必走进去的目录：素材/构建产物几千个文件，扫一遍只为了找 .gd 没意义。 */
const SUGGEST_SKIP = [
  'node_modules', '.git', '.godot', '.import', 'build', 'dist', 'export',
  '.gamedream/studio', '.gamedream/generated', 'assets/art', 'tmp',
];

function walkForSuggestions(root: string, prefix = '', depth = 0, out: string[] = []): string[] {
  if (depth > 8 || out.length > 4000 || !existsSync(root)) return out;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (SUGGEST_SKIP.some((skip) => relative === skip || relative.startsWith(`${skip}/`))) continue;
    if (entry.isDirectory()) walkForSuggestions(join(root, entry.name), relative, depth + 1, out);
    else out.push(relative);
  }
  return out;
}

/**
 * "not a file" 之后给候选路径。
 *
 * 现场：`.gamedream/modules/system.survivor/src/survivor.gd` 被读了 11 次、`module.yaml` 4 次，
 * 每次只回一句 "not a file"，模型只能换着拼路径继续猜。真实文件一直在
 * `modules/system.survivor/src/`，一句话就能说清的事，白烧了 18 次调用。
 */
export function suggestPaths(root: string, badPath: string, limit = 4): string[] {
  const wanted = badPath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!wanted) return [];
  const found: string[] = [];
  const push = (candidate: string) => {
    if (candidate && !found.includes(candidate) && found.length < limit) found.push(candidate);
  };
  // 镜像前缀直接换成真身：`.gamedream/modules/x` → `modules/x`
  const stripped = wanted.replace(/^\.gamedream\/(modules|templates)\//, '$1/');
  if (stripped !== wanted && existsSync(join(root, stripped))) push(stripped);

  const lowerWanted = wanted.toLowerCase();
  const wantedBase = lowerWanted.split('/').pop() ?? '';
  const wantedStem = wantedBase.replace(/\.[^.]+$/, '');
  const dirHints = lowerWanted.split('/').slice(0, -1).filter((part) => part.length > 3);
  const scored = walkForSuggestions(root)
    .map((file) => {
      const lower = file.toLowerCase();
      const base = lower.split('/').pop() ?? '';
      let score = 0;
      if (lower === lowerWanted) score = 120;
      else if (lower.endsWith(`/${lowerWanted}`)) score = 100;
      else if (base === wantedBase) score = 60;
      else if (wantedStem.length > 3 && base.replace(/\.[^.]+$/, '') === wantedStem) score = 50;
      else if (wantedStem.length > 4 && base.startsWith(wantedStem)) score = 30;
      if (score === 0) return { file, score };
      for (const hint of dirHints) if (lower.includes(hint)) score += 4;
      return { file, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.file.length - right.file.length);
  for (const entry of scored) push(entry.file);
  return found;
}


/**
 * 写工具的统一拒绝：镜像目录不是游戏源码。
 *
 * 现场最贵的一次事故：8 次成功的 write_file/edit_file 全落在
 * `.gamedream/modules/system.survivor/src/`，compose 又是坏的，于是整轮 400 步
 * 对游戏零影响——人看到的就是"400 步只动了一个文件"。
 */
function mirrorWriteDenied(relative: string): HarnessToolResult | null {
  const normalized = relative.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!isMirrorPath(normalized)) return null;
  const target = normalized.replace(/^\.gamedream\//, '');
  return {
    ok: false,
    output: [
      `Refusing to write ${normalized}.`,
      '.gamedream/modules and .gamedream/templates are the toolchain kit mirror: files there never reach the game',
      'unless compose regenerates them, and compose overwrites them anyway.',
      `Write the project copy instead: ${target}`,
      'Game source lives in modules/<module-id>/ and game/.',
    ].join(' '),
  };
}

/** 读不到路径时的统一回复：说清哪条错，并给最近的真实路径。 */
function missingPathResult(root: string, relative: string): HarnessToolResult {
  const normalized = relative.replaceAll('\\', '/');
  const hints = suggestPaths(root, normalized);
  const lines = [`not a file: ${relative}`];
  if (hints.length > 0) {
    lines.push('Closest existing paths:');
    for (const hint of hints) lines.push(`  ${hint}`);
  } else {
    lines.push('No similar path exists in the project. Use list_files to see what is really there.');
  }
  if (isMirrorPath(normalized)) {
    lines.push('(.gamedream/ is the toolchain mirror — the game source is modules/<module-id>/ and game/.)');
  }
  return { ok: false, output: lines.join('\n') };
}

interface ArtIndexSheet {
  file?: string;
  width?: number;
  height?: number;
  sprites?: Array<Record<string, unknown>>;
}

interface ArtIndexFile {
  source?: string;
  sheets?: ArtIndexSheet[];
}

/**
 * 素材索引在哪：显式 `--art-index` > 素材库共享索引 > 项目里那份。
 *
 * 共享索引（`<素材库>/.gamedream-index.json`）是 Studio 的「入库」写的那份，
 * 画布上生成的图只在那儿——只认项目里那份，agent 永远看不到它们。
 */
function resolveArtIndexFile(context: { outDir: string; artDir?: string; artIndex?: string }): string {
  if (context.artIndex) return context.artIndex;
  if (context.artDir) {
    const shared = join(context.artDir, '.gamedream-index.json');
    if (existsSync(shared)) return shared;
  }
  return join(context.outDir, '.gamedream', 'art-index.json');
}

/** 读索引；文件不在或不是合法 JSON 都返回 undefined，由调用方决定退路 */
function readArtIndexFile(file: string): ArtIndexFile | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ArtIndexFile;
  } catch {
    return undefined;
  }
}

/**
 * 单次 read_file 结果的字符预算。
 *
 * 必须略小于 loop 的 `MAX_TOOL_OUTPUT`（40k）：那里的截断是"切掉尾巴"，
 * 而 read_file 的尾巴恰好是"下一段从第几行开始"的指引。切掉它，模型就只能猜 offset。
 */
const READ_RESULT_BUDGET = 36_000;

/**
 * 单个脚本的行数预算。
 *
 * 现场：`survivor.gd` 3482 行、150 个函数——6 轮 agent 每轮往里加，谁也没拆。
 * 后果是连锁的：模型读它要分页 15 次、改它要先定位、人也没法 review。
 * 600 行大约是"一个职责、能一次读完"的量级；`GAMEDREAM_MAX_SCRIPT_LINES` 可覆盖。
 *
 * 只提示、不做闸门：已经超长的工程一旦被闸门卡住，就再也过不了 verify，
 * 反而逼模型去删代码。规范要能落地，不能变成死锁。
 */
const DEFAULT_SCRIPT_LINE_BUDGET = 600;

function scriptLineBudget(env: NodeJS.ProcessEnv | undefined): number {
  const raw = Number(env?.GAMEDREAM_MAX_SCRIPT_LINES);
  if (Number.isFinite(raw) && raw >= 100) return Math.trunc(raw);
  return DEFAULT_SCRIPT_LINE_BUDGET;
}

/** 写完之后提醒一次："这个文件已经超预算了，新代码该另起脚本" */
function oversizedScriptNote(
  relative: string,
  lines: number,
  budget: number,
  outDir?: string,
): string {
  if (lines <= budget) return '';
  const ratio = (lines / budget).toFixed(1);
  // 有 systems/ 的项目，指路比讲道理有用：直接说「去哪个文件」
  const systemHint = outDir && existsSync(join(outDir, dirname(relative), 'systems'))
    ? ' This module is split by system: put the new behaviour in the systems/ file that owns it '
      + '(the project map says which one), and keep the orchestrator as assembly only.'
    : '';
  if (lines > budget * 2) {
    return `\n[size] ${relative} is now ${lines} lines (${ratio}x the ${budget}-line budget). `
      + 'Do not add more code here: put the new behaviour in its own script and preload it from this one.'
      + systemHint;
  }
  return `\n[size] ${relative} is ${lines} lines, over the ${budget}-line budget. `
    + 'Prefer moving one cohesive group of functions into its own script before adding more.'
    + systemHint;
}

/** 搜索时跳过的目录：构建产物、依赖、工具链状态都不该出现在结果里 */
const SEARCH_SKIP = new Set([
  '.godot', '.git', 'node_modules', '.gamedream', 'dist', 'build', 'export', 'screenshots',
]);

/** 搜索只认这些文本类型：图片/音频/二进制扫了也没意义 */
const SEARCH_EXT = /\.(gd|tscn|tres|godot|cfg|json|ya?ml|md|cs|ts|tsx|js|html|css|txt)$/i;

function walkSearchable(
  root: string,
  prefix = '',
  depth = 0,
  out: string[] = [],
  limit = 4000,
): string[] {
  if (depth > 8 || out.length >= limit) return out;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (SEARCH_SKIP.has(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkSearchable(join(root, entry.name), relative, depth + 1, out, limit);
      continue;
    }
    if (SEARCH_EXT.test(entry.name)) out.push(relative);
  }
  return out;
}

/** `*.gd` / `arena_*.gd` 这类简单通配，够用且不引入依赖 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/** 路径级 glob：支持 `**`（任意层）、`*`（单层内）、`?`。只用于 glob 工具列文件。 */
function pathGlobToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  let source = '';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === '*' && normalized[index + 1] === '*') {
      // `**/` 吃掉零层或多层目录
      if (normalized[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
        continue;
      }
      source += '.*';
      index += 1;
      continue;
    }
    if (char === '*') {
      source += '[^/]*';
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'i');
}

/** 列文件不按扩展名过滤（glob 就是用来找任意类型的），但同样跳过构建产物 */
function walkAllFiles(
  root: string,
  prefix = '',
  depth = 0,
  out: string[] = [],
  limit = 20_000,
): string[] {
  if (depth > 10 || out.length >= limit) return out;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= limit) break;
    if (SEARCH_SKIP.has(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkAllFiles(join(root, entry.name), relative, depth + 1, out, limit);
      continue;
    }
    out.push(relative);
  }
  return out;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}


export const TOOLS: Tool[] = [
  {
    name: 'scaffold',
    description:
      'Create the initial Godot project from the selected development skill kit. Use this before verify.',
    async run(args, context) {
      const denied = readOnlyDenied(context, 'scaffold');
      if (denied) return denied;
      if (
        existsSync(join(context.outDir, 'gamedream.yaml')) &&
        existsSync(join(context.outDir, '.gamedream')) &&
        args.force !== true
      ) {
        // 这不是失败，是"已经做过了"。以前返回 ok:false，模型会把它当成
        // "我操作错了"，于是反复重试 scaffold 或退回读文件——0/7 步、16 步全在读，
        // 有一半是这么来的。noop 必须用 ok:true 表达，措辞里写明"继续下一步"。
        // 顺带修一件只有这里能修的事：kit 镜像缺了（compose 会永远 ENOENT）。
        const mirror = ensureKitMirror(context);
        const mirrorNote = mirror.restored.length > 0
          ? ` Kit mirror was missing and has been restored (${mirror.restored.join(', ')}); compose works again.`
          : (mirror.ok ? '' : ` Kit mirror is missing and could not be restored (${mirror.error}); do not call compose.`);
        return {
          ok: true,
          output:
            'Already scaffolded (noop, not an error). gamedream.yaml and .gamedream/ exist.'
            + mirrorNote
            + ' Continue with the next step — edit the project copies under modules/ and game/ directly.'
            + ' Pass force:true only to wipe and rebuild the project.',
          data: { status: 'noop', ...(mirror.restored.length ? { restored: mirror.restored } : {}) },
        };
      }
      const skillName = String(args.skill ?? context.skill);
      let skillDir: string;
      try {
        skillDir = resolveSkillDirectory(skillRoots(context), skillName);
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
      const kitDir = join(skillDir, 'kit');
      if (!existsSync(kitDir)) {
        return { ok: false, output: `skill kit not found: ${kitDir}` };
      }
      const kitModules = join(kitDir, 'modules');
      const kitTemplates = join(kitDir, 'templates');
      const kitSpec = join(kitDir, 'spec.yaml');
      if (!existsSync(kitModules) || !existsSync(kitTemplates) || !existsSync(kitSpec)) {
        return { ok: false, output: `skill kit is incomplete: ${kitDir}` };
      }
      const modulesDir = join(context.outDir, '.gamedream', 'modules');
      const templatesDir = join(context.outDir, '.gamedream', 'templates');
      rmSync(modulesDir, { recursive: true, force: true });
      rmSync(templatesDir, { recursive: true, force: true });
      mkdirSync(modulesDir, { recursive: true });
      mkdirSync(templatesDir, { recursive: true });
      copyPath(kitModules, modulesDir);
      copyPath(kitTemplates, templatesDir);

      const templateIds = readdirSync(templatesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
      if (templateIds.length !== 1) {
        return { ok: false, output: 'skill kit must contain exactly one template' };
      }
      const specText = readFileSync(kitSpec, 'utf8')
        .replace(/^  name: .*$/m, `  name: ${slug(basename(context.outDir))}`)
        .replace(/^  template: .*$/m, `  template: ${templateIds[0]}`);
      const specPath = join(context.outDir, 'gamedream.yaml');
      writeFileSync(specPath, specText, 'utf8');
      const composed = await composeProject({
        specPath,
        outDir: context.outDir,
        modulesDir,
        templatesDir,
      });
      return {
        ok: true,
        output: `Scaffolded ${templateIds[0]} with ${composed.order.length} modules into ${context.outDir}`,
        data: { template: templateIds[0], modules: composed.order, files: composed.files },
      };
    },
  },
  {
    name: 'compose',
    description:
      'Regenerate composer output from gamedream.yaml and the skill kit under .gamedream/modules and .gamedream/templates. Use after editing kit source.',
    async run(_args, context) {
      const denied = readOnlyDenied(context, 'compose');
      if (denied) return denied;
      const specPath = join(context.outDir, 'gamedream.yaml');
      const modulesDir = join(context.outDir, '.gamedream', 'modules');
      const templatesDir = join(context.outDir, '.gamedream', 'templates');
      if (!existsSync(specPath)) {
        return { ok: false, output: 'gamedream.yaml not found; run scaffold first' };
      }
      const mirror = ensureKitMirror(context);
      if (!mirror.ok || !existsSync(modulesDir) || !existsSync(templatesDir)) {
        return {
          ok: false,
          output:
            'compose needs the kit mirror at .gamedream/modules and .gamedream/templates, and it is missing'
            + (mirror.error ? ` (${mirror.error})` : '')
            + '. Either call scaffold with force:true, or edit modules/<id>/ and game/ directly — '
            + 'changing game code does not require compose.',
        };
      }
      try {
        const composed = await composeProject({
          specPath,
          outDir: context.outDir,
          modulesDir,
          templatesDir,
        });
        return {
          ok: true,
          output: `Composed ${composed.order.length} modules and regenerated project files`,
          data: { modules: composed.order, files: composed.files },
        };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'read_skill',
    description:
      'Read a skill file, defaulting to SKILL.md. Use this for skill references such as references/details.md.',
    async run(args, context) {
      try {
        const skillName = String(args.skill ?? context.skill);
        const relative = String(args.path ?? 'SKILL.md').replaceAll('\\', '/');
        const root = resolveSkillDirectory(skillRoots(context), skillName);
        const target = inside(root, relative);
        if (!existsSync(target) || statSync(target).isDirectory()) {
          // 只说"没找到"模型会再猜一个路径；把实际有什么列出来，它才能一次改对
          const available = existsSync(root)
            ? readdirSync(root).slice(0, 20).join(', ')
            : '(skill directory is missing)';
          return {
            ok: false,
            output: `skill file not found: ${skillName}/${relative}\nfiles available: ${available}`,
          };
        }
        const realRoot = realpathSync(root);
        const realTarget = realpathSync(target);
        if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
          return { ok: false, output: `skill file not found: ${skillName}/${relative}` };
        }
        return { ok: true, output: readFileSync(target, 'utf8').slice(0, 120_000) };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'list_art',
    description:
      'List what is in the art library. With an art index present it lists sheets and their sprites '
      + '(kind + label + tags) — that is what you should pick from. Without an index it falls back to files on disk. '
      + 'Use find_art to search by meaning instead of reading the whole index JSON.',
    async run(args, context) {
      const indexFile = resolveArtIndexFile(context);
      const index = readArtIndexFile(indexFile);

      /**
       * 有索引就读索引。
       *
       * 以前这里只 `readdir` 列 PNG：agent 看到的是 "a.png 240KB"，既不知道里面
       * 是什么，也不知道能不能切成精灵——于是它干脆不去挑素材，全都画占位方块。
       * 索引里有 label/kind/rect，才是"能不能用、用哪个"的依据。
       */
      if (index) {
        const dir = args.dir ? String(args.dir).toLowerCase() : '';
        const limit = Math.min(200, Math.max(1, Number(args.limit ?? 60) || 60));
        const rows: string[] = [];
        let sheets = 0;
        let sprites = 0;
        for (const sheet of index.sheets ?? []) {
          const file = String(sheet.file ?? '');
          if (dir && !file.toLowerCase().includes(dir)) continue;
          const list = sheet.sprites ?? [];
          sheets += 1;
          sprites += list.length;
          if (rows.length >= limit) continue;
          const labels = list.slice(0, 6).map((sprite) => {
            const kind = String(sprite.kind ?? '?');
            const label = String(sprite.label ?? '');
            const tags = Array.isArray(sprite.tags) ? sprite.tags.slice(0, 3).join(',') : '';
            return `${kind}:${label}${tags ? `[${tags}]` : ''}`;
          });
          rows.push(`${file}  ${list.length} sprites | ${labels.join(' · ') || '(unlabeled)'}`);
        }
        if (sheets === 0) {
          return {
            ok: true,
            output: `no sheets in ${indexFile}${dir ? ` matching "${dir}"` : ''}`,
          };
        }
        return {
          ok: true,
          output:
            `art index: ${indexFile}\n`
            + `source: ${index.source ?? '(unknown)'}\n`
            + `${sheets} sheets, ${sprites} sprites${rows.length < sheets ? ` (first ${rows.length} shown)` : ''}\n`
            + `${rows.join('\n')}\n\n`
            + 'Pick by meaning with find_art {"kind":"prop","text":"屋檐"} — it returns the sprite rect '
            + 'inside its sheet, which is what an AtlasTexture region needs.',
        };
      }

      if (!context.artDir) {
        // 同上：这个能力这次没开，不代表模型做错了。返回 ok:false 会让它反复试。
        return {
          ok: true,
          output:
            'Art library is not configured for this run (noop, not an error). '
            + 'Skip art work and continue with code; the user can restart the run with --art-dir to enable it.',
          data: { status: 'unavailable' },
        };
      }
      const base = String(args.dir ?? context.artDir);
      const rootResolved = resolve(context.artDir);
      const target = resolve(base);
      if (!target.startsWith(rootResolved)) {
        return { ok: false, output: `path escapes the art library: ${base}` };
      }
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        return { ok: false, output: `not a directory: ${base}` };
      }
      const limit = Math.min(400, Math.max(1, Number(args.limit ?? 120) || 120));
      const names = readdirSync(target)
        .filter((name) => /\.(png|jpg|jpeg|webp)$/i.test(name))
        .sort()
        .slice(0, limit);
      const rows = names.map((name) => {
        const full = join(target, name);
        let size = 0;
        try {
          size = statSync(full).size;
        } catch {
          size = 0;
        }
        return `${name}\t${size}`;
      });
      return {
        ok: true,
        output: `${target}  (${names.length} images)\n${rows.join('\n') || '(none)'}`,
      };
    },
  },
  {
    name: 'find_art',
    description:
      'Search the art index by meaning: {"kind":"terrain|tree|prop|building-part|decoration","text":"草地","limit":10}. '
      + 'Returns sheet name + sprite rect + label for each match. Use this instead of reading the whole index JSON '
      + '(it is hundreds of KB and read_file truncates it).',
    async run(args, context) {
      const indexFile = resolveArtIndexFile(context);
      if (!existsSync(indexFile)) {
        return {
          ok: false,
          output: `no art index at ${indexFile}; run: dream scene assets index --source <library> --out ${indexFile}`,
        };
      }
      let parsed: ArtIndexFile;
      try {
        parsed = JSON.parse(readFileSync(indexFile, 'utf8')) as ArtIndexFile;
      } catch (error) {
        return { ok: false, output: `index is not valid JSON: ${(error as Error).message}` };
      }
      const source = String(parsed.source ?? context.artDir ?? '');
      const kind = String(args.kind ?? '').toLowerCase();
      const text = String(args.text ?? '').toLowerCase();
      const limit = Math.min(60, Math.max(1, Number(args.limit ?? 12) || 12));
      const hits: string[] = [];
      for (const sheet of parsed.sheets ?? []) {
        for (const sprite of sheet.sprites ?? []) {
          const label = String(sprite.label ?? '');
          const tags = Array.isArray(sprite.tags) ? sprite.tags.map(String) : [];
          const entryKind = String(sprite.kind ?? '').toLowerCase();
          if (kind && entryKind !== kind) continue;
          if (text) {
            const haystack = `${label} ${tags.join(' ')} ${entryKind}`.toLowerCase();
            if (!haystack.includes(text)) continue;
          }
          // 给绝对路径：下一步多半是 import_art 把这张图复制进工程，
          // 只给相对文件名它会自己拼错目录再重试一轮。
          const sheetName = String(sheet.file ?? '');
          const absolute = source ? join(source, sheetName) : sheetName;
          hits.push(
            `${absolute} rect=${sprite.x},${sprite.y},${sprite.w},${sprite.h} | ${entryKind} | ${label}`
            + (tags.length ? ` [${tags.slice(0, 4).join(',')}]` : ''),
          );
          if (hits.length >= limit) break;
        }
        if (hits.length >= limit) break;
      }
      if (hits.length === 0) {
        return { ok: true, output: `no match for kind=${kind || '*'} text=${text || '*'}` };
      }
      return { ok: true, output: hits.join('\n') };
    },
  },
  {
    name: 'import_art',
    description:
      'Copy one file from the art library into the project: {"from":"<absolute path in the library>","to":"assets/xxx.png"}. '
      + 'Use it to bring a sheet or a background into res://assets; then reference a sprite with AtlasTexture region.',
    async run(args, context) {
      if (!context.artDir) {
        return { ok: false, output: 'no art library configured: pass --art-dir <dir> when starting the run' };
      }
      const from = String(args.from ?? '');
      const to = String(args.to ?? '');
      if (!from || !to) return { ok: false, output: 'from and to are required' };
      const rootResolved = resolve(context.artDir);
      const source = resolve(from);
      if (!source.startsWith(rootResolved)) {
        return { ok: false, output: `source must live inside the art library: ${from}` };
      }
      if (!existsSync(source) || !statSync(source).isFile()) {
        return { ok: false, output: `not a file: ${from}` };
      }
      const destination = inside(context.outDir, to);
      if (!/\.(png|jpg|jpeg|webp)$/i.test(destination)) {
        return { ok: false, output: 'destination must be an image path' };
      }
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
      return {
        ok: true,
        output: `copied ${from} -> ${to} (${statSync(destination).size} bytes)`,
      };
    },
  },
  {
    name: 'glob',
    description:
      'List files by path pattern: {"pattern":"**/*.gd","path":".","limit":80}. Supports ** (any depth), * and ?. '
      + 'Newest files first, so the ones an earlier round just wrote are at the top. '
      + 'Use it instead of list_files when you know the shape of the path you are looking for.',
    async run(args, context) {
      const raw = String(args.pattern ?? '').trim();
      if (!raw) return { ok: false, output: 'pattern is required, e.g. "**/*.gd" or "modules/**/src/*.gd"' };
      try {
        const root = inside(context.outDir, String(args.path ?? '.'));
        const prefix = String(args.path ?? '.') === '.' ? '' : String(args.path).replace(/^\.\//, '');
        const matcher = pathGlobToRegExp(raw);
        const limit = clampInt(args.limit, 80, 1, 500);
        const hits: Array<{ path: string; size: number; at: number }> = [];
        for (const relative of walkAllFiles(root, prefix)) {
          if (!matcher.test(relative)) continue;
          try {
            const info = statSync(join(context.outDir, relative));
            hits.push({ path: relative, size: info.size, at: info.mtimeMs });
          } catch {
            hits.push({ path: relative, size: 0, at: 0 });
          }
        }
        if (hits.length === 0) {
          return {
            ok: true,
            output: `no file matches ${raw} under ${prefix || '.'}. `
              + 'Try a broader pattern (e.g. "**/*.gd") or list_files the directory to see what is there.',
          };
        }
        // 最近改的排在前面：上一轮刚写过的文件往往就是这一轮要接着改的
        hits.sort((left, right) => right.at - left.at || left.path.localeCompare(right.path));
        const shown = hits.slice(0, limit);
        const rows = shown.map((hit) => {
          const size = hit.size >= 1024 ? `${(hit.size / 1024).toFixed(1)}KB` : `${hit.size}B`;
          return `${hit.path}  (${size})`;
        });
        return {
          ok: true,
          output: `${rows.join('\n')}\n--- ${hits.length} file(s)`
            + `${hits.length > shown.length ? `, showing newest ${shown.length}` : ''}`,
        };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'grep',
    description:
      'Search project files for a regex or literal text: {"pattern":"...","path":"modules","glob":"*.gd","context":1,"limit":40}. '
      + 'Returns "path:line: text", far cheaper than listing and reading whole files. '
      + 'Use it to locate where a marker/function/field lives before editing — on a 3000-line script this beats paging through it.',
    async run(args, context) {
      const raw = String(args.pattern ?? '').trim();
      if (!raw) return { ok: false, output: 'pattern is required (regex or literal text)' };
      let pattern: RegExp;
      try {
        pattern = new RegExp(raw, args.caseSensitive === true ? 'g' : 'gi');
      } catch {
        // 写坏的正则当字面量处理：模型经常忘了转义括号
        pattern = new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      }
      try {
        const root = inside(context.outDir, String(args.path ?? '.'));
        const prefix = String(args.path ?? '.') === '.' ? '' : String(args.path).replace(/^\.\//, '');
        const glob = typeof args.glob === 'string' && args.glob ? globToRegExp(String(args.glob)) : undefined;
        const before = clampInt(args.context, 1, 0, 5);
        const limit = clampInt(args.limit, 40, 1, 200);
        const lines: string[] = [];
        let size = 0;
        let matches = 0;
        let files = 0;
        let scanned = 0;
        for (const relative of walkSearchable(root, prefix)) {
          if (glob && !glob.test(relative.split('/').pop() ?? '')) continue;
          scanned += 1;
          let text: string;
          try {
            text = readFileSync(join(context.outDir, relative), 'utf8');
          } catch {
            continue;
          }
          if (text.length > 2_000_000) continue;
          const body = text.split('\n');
          let hitInFile = false;
          for (let index = 0; index < body.length; index += 1) {
            pattern.lastIndex = 0;
            if (!pattern.test(body[index])) continue;
            hitInFile = true;
            matches += 1;
            if (lines.length >= limit || size > 30_000) continue;
            for (let back = Math.max(0, index - before); back < index; back += 1) {
              const row = `${relative}:${back + 1}- ${body[back].trim().slice(0, 160)}`;
              lines.push(row);
              size += row.length + 1;
            }
            const row = `${relative}:${index + 1}: ${body[index].trim().slice(0, 200)}`;
            lines.push(row);
            size += row.length + 1;
          }
          if (hitInFile) files += 1;
        }
        if (matches === 0) {
          return {
            ok: true,
            output: `no match for /${raw}/ in ${scanned} files`
              + (glob ? ` (glob ${String(args.glob)})` : '')
              + '. Try a shorter pattern, drop the glob, or list_files the directory first.',
          };
        }
        const shown = Math.min(matches, limit);
        return {
          ok: true,
          output: `${lines.join('\n')}\n--- ${matches} match(es) in ${files} file(s)`
            + `${shown < matches ? `, showing first ${shown}` : ''} · scanned ${scanned} files`,
        };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'outline',
    description:
      'List one file\'s structure without its body: class_name/extends/signal/const/var/func with line numbers, plus the total line count. '
      + 'Call it before read_file on any file over ~400 lines, then read only the functions you need.',
    async run(args, context) {
      const relative = String(args.path ?? '');
      try {
        const path = inside(context.outDir, relative);
        if (!existsSync(path) || statSync(path).isDirectory()) {
          return missingPathResult(context.outDir, relative);
        }
        const text = readFileSync(path, 'utf8');
        const body = text.split('\n');
        const isScript = /\.(gd|cs|ts|js)$/i.test(relative);
        // 默认只列"能跳过去的地方"（类型/信号/函数）；常量和变量对定位没帮助，折叠成计数，
        // 需要时传 vars:true —— 一个 3400 行的脚本全列出来是 200 行噪声。
        const declaration = isScript
          ? /^(?:class_name|extends|signal|func|static func|class )/
          : /^(?:class |def |function |export |interface |type |pub fn |fn )/;
        const stateDeclaration = isScript
          ? /^(?:@export|@onready|@tool|const|var )/
          : /^(?:const |let |var )/;
        const wantVars = args.vars === true;
        const rows: string[] = [];
        let stateCount = 0;
        for (let index = 0; index < body.length; index += 1) {
          const line = body[index];
          if (stateDeclaration.test(line)) stateCount += 1;
          if (!declaration.test(line) && !(wantVars && stateDeclaration.test(line))) continue;
          if (rows.length >= 200) break;
          rows.push(`${String(index + 1).padStart(5, ' ')}| ${line.trim().slice(0, 150)}`);
        }
        if (rows.length === 0) {
          return {
            ok: true,
            output: `${relative}: ${body.length} lines, no top-level declarations found. Read it with read_file.`,
          };
        }
        return {
          ok: true,
          output: [
            `${relative} — ${body.length} lines, ${rows.length} top-level declaration(s)`
              + (wantVars ? '' : `, ${stateCount} const/var not listed (pass vars:true to include)`),
            ...rows,
            ...(rows.length >= 200 ? ['… truncated at 200; use grep to find a specific name'] : []),
            `next: read_file {"path":"${relative}","offset":<line>,"limit":<n>}`,
          ].join('\n'),
        };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'read_file',
    description:
      'Read a UTF-8 file relative to the generated project. Returns at most ~36KB, so very long files are paged: '
      + 'the reply starts with "lines A-B of N" and ends with "call read_file again with offset=B+1". '
      + 'For files over ~400 lines call outline first, then read only the functions you need with offset/limit.',
    async run(args, context) {
      try {
        const path = inside(context.outDir, String(args.path ?? ''));
        if (!existsSync(path) || statSync(path).isDirectory()) {
          return missingPathResult(context.outDir, String(args.path ?? ''));
        }
        const text = readFileSync(path, 'utf8');
        const lines = text.split('\n');
        // 大文件必须能翻页：不给分页时模型会编造 offset/start_line 之类的参数反复试，
        // 把整个 step 预算耗在"读不到后半段"上（survivor.gd 536 行就是这么卡住的）。
        const rawOffset = Number(args.offset ?? args.start_line ?? 1);
        // 默认 800 行：一次拉 2000 行只会被 36KB 预算砍到一半，模型还得再读一次
        const rawLimit = Number(args.limit ?? args.lines ?? 800);
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 1;
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(2000, Math.floor(rawLimit)) : 2000;
        const from = offset - 1;
        // 结果必须在**这里**就控制住大小。
        //
        // 以前是把行数交给上层 `MAX_TOOL_OUTPUT` 截断：一次要求 2000 行、结果被切在
        // 40k 字符（实际只到第 1022 行），而写着 "call again with offset=2001" 的
        // footer 恰好被切掉——模型于是不知道读到哪，只能猜 offset（1020/1350/1550…），
        // 一个 3482 行的文件读了 15 次。现在按字符累加，读到哪写到哪，footer 永远在。
        const rows: string[] = [];
        let chars = 0;
        for (let index = from; index < lines.length && rows.length < limit; index += 1) {
          const row = `${String(index + 1).padStart(4, ' ')}| ${lines[index]}`;
          if (chars + row.length + 1 > READ_RESULT_BUDGET) break;
          rows.push(row);
          chars += row.length + 1;
        }
        // 单行就超预算（压缩过的一行几千字符）：给这一行本身截断，别回空
        if (rows.length === 0 && from < lines.length) {
          rows.push(`${String(from + 1).padStart(4, ' ')}| ${lines[from].slice(0, 2000)}`);
          chars = rows[0].length;
        }
        const end = from + rows.length;
        const header = `lines ${from + 1}-${end} of ${lines.length}`;
        const footer = end < lines.length
          ? `\n… ${lines.length - end} more lines; call read_file again with offset=${end + 1}`
          : '';
        return { ok: true, output: `${header}\n${rows.join('\n')}${footer}` };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'edit_file',
    description:
      'Replace an exact snippet inside a file: {"path","old_string","new_string","replace_all"}. '
      + 'This is the preferred way to change existing code — it needs only the lines you touch, '
      + 'not the whole file. old_string must match exactly (including indentation); it must appear '
      + 'once unless replace_all is true.',
    async run(args, context) {
      const denied = readOnlyDenied(context, 'write_file');
      if (denied) return denied;
      const mirror = mirrorWriteDenied(String(args.path ?? ''));
      if (mirror) return mirror;
      try {
        const path = inside(context.outDir, String(args.path ?? ''));
        if (!existsSync(path) || statSync(path).isDirectory()) {
          return missingPathResult(context.outDir, String(args.path ?? ''));
        }
        const text = readFileSync(path, 'utf8');
        const oldString = String(args.old_string ?? '');
        const newString = String(args.new_string ?? '');
        if (!oldString) return { ok: false, output: 'old_string is required' };
        const occurrences = text.split(oldString).length - 1;
        if (occurrences === 0) {
          return {
            ok: false,
            output: `old_string not found in ${args.path}. Copy it exactly from read_file output (indentation matters).`,
          };
        }
        if (occurrences > 1 && args.replace_all !== true) {
          return {
            ok: false,
            output: `old_string appears ${occurrences} times in ${args.path}. Include more surrounding lines, or pass replace_all: true.`,
          };
        }
        const next = args.replace_all === true
          ? text.split(oldString).join(newString)
          : text.replace(oldString, newString);
        writeFileSync(path, next, 'utf8');
        const editedRelative = relative(context.outDir, path).replaceAll('\\', '/');
        const editedSize = path.endsWith('.gd')
          ? oversizedScriptNote(editedRelative, next.split('\n').length, scriptLineBudget(context.env), context.outDir)
          : '';
        // 改完也要校验，失败就退回原文。
        //
        // 现场：一轮 edit_file 在 survivor.gd:766 加了一处 `_refresh_hud_scene_label()` 调用，
        // 函数却没定义，然后那一轮被取消——项目从此 parse 失败，下一轮开局 check_script 就挂。
        // write_file 早就有回滚（AS44），edit_file 才是最常用的那个。
        if (path.endsWith('.gd')) {
          const checked = await checkGdScript(context, editedRelative);
          if (!checked.ok) {
            writeFileSync(path, text, 'utf8');
            return {
              ok: false,
              output: `GDScript check failed after edit, change rolled back (file left as it was).\n${checked.output}`,
            };
          }
        }
        return {
          ok: true,
          output: `edited ${args.path} (${occurrences} match${occurrences > 1 ? 'es' : ''})`
            + formatLineStats(lineStats(text, next))
            + editedSize,
        };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'write_file',
    description:
      'Write a UTF-8 file relative to the generated project. Use this to patch generated gameplay code or content.',
    async run(args, context) {
      const denied = readOnlyDenied(context, 'write_file');
      if (denied) return denied;
      const mirror = mirrorWriteDenied(String(args.path ?? ''));
      if (mirror) return mirror;
      try {
        const path = inside(context.outDir, String(args.path ?? ''));
        const content = String(args.content ?? '');
        // 旧内容先读出来：前端要显示"改了多少行"，工具结果是唯一能带出去的通道
        // （整份 diff 不能塞进这里，它会进模型上下文）
        const before = existsSync(path) && !statSync(path).isDirectory()
          ? readFileSync(path, 'utf8')
          : undefined;
        const stats = formatLineStats(lineStats(before, content));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, 'utf8');
        const relativePath = relative(context.outDir, path).replaceAll('\\', '/');
        const sizeNote = path.endsWith('.gd')
          ? oversizedScriptNote(relativePath, content.split('\n').length, scriptLineBudget(context.env), context.outDir)
          : '';
        if (path.endsWith('.gd')) {
          const checked = await checkGdScript(context, relativePath);
          if (!checked.ok) {
            // 写坏的文件必须撤回去。
            //
            // 以前只是"写进去 + 报个错"：坏文件留在原地，项目从"能跑"变成"不能跑"，
            // 而模型下一步往往在改别的地方，没人记得回来修——现场 15 次写出无法解析的
            // GDScript，就是这么把工程拖进不可运行状态的。回滚让失败只损失这一笔写入。
            if (before === undefined) rmSync(path, { force: true });
            else writeFileSync(path, before, 'utf8');
            return {
              ok: false,
              output: `GDScript check failed, write rolled back `
                + (before === undefined ? '(the file did not exist before, so it was removed).' : '(previous content restored).')
                + `\n${checked.output}`,
            };
          }
        }
        return { ok: true, output: `Wrote ${content.length} bytes to ${args.path}${stats}${sizeNote}` };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'list_files',
    description: 'List generated project files, optionally under a relative path.',
    async run(args, context) {
      try {
        const root = inside(context.outDir, String(args.path ?? '.'));
        const requested = String(args.path ?? '.');
        const prefix = requested === '.' ? '' : requested;
        const listing = listFiles(root, prefix).join('\n');
        // 镜像目录能列出来 ≠ 它是源码。不明说，模型会以为"这里也有 survivor.gd"，
        // 现场就是这样在两个目录之间来回看的（第 1/39/45/65 步）。
        if (isMirrorPath(requested)) {
          return {
            ok: true,
            output: `(.gamedream/modules and .gamedream/templates are the toolchain kit mirror — `
              + 'the game uses its own copy under modules/. Never edit here.)\n' + listing,
          };
        }
        return { ok: true, output: listing };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'check_script',
    description:
      'Parse one generated GDScript file with Godot --check-only before verify. Use after compose returns.',
    async run(args, context) {
      // 模型很自然会写 Godot 的 `res://` 形式；工具收的是项目相对路径。
      // 不认这个前缀会让一次正确的调用白白失败一轮（现场第 28 步）。
      const relative = String(args.path ?? '')
        .replaceAll('\\', '/')
        .replace(/^res:\/\//, '')
        .replace(/^\.\//, '');
      if (!relative.endsWith('.gd')) {
        return { ok: false, output: 'check_script requires a .gd path' };
      }
      try {
        const path = inside(context.outDir, relative);
        if (!existsSync(path)) return { ok: false, output: `script not found: ${relative}` };
        return await checkGdScript(context, relative);
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'mcp',
    description:
      'Call a discovered MCP tool. Args: {"server":"server_name","name":"tool_name","arguments":{...}}. Use server/tool names from the prompt.',
    async run(args, context) {
      const denied = readOnlyDenied(context, 'mcp');
      if (denied) return denied;
      if (!context.mcp) {
        return { ok: false, output: 'MCP is not configured; start with --mcp-config <file>' };
      }
      const name = String(args.name ?? '');
      if (!name) return { ok: false, output: 'mcp requires args.name' };
      const callArgs =
        typeof args.arguments === 'object' && args.arguments !== null
          ? (args.arguments as Record<string, unknown>)
          : {};
      try {
        return {
          ok: true,
          output: await context.mcp.call({
            server: typeof args.server === 'string' ? args.server : undefined,
            name,
            args: callArgs,
          }),
        };
      } catch (error) {
        return { ok: false, output: (error as Error).message };
      }
    },
  },
  {
    name: 'verify',
    description:
      'Run G1/G2/G3 (and optional G6) against the generated project. Fix failures with write_file, then verify again.',
    async run(args, context) {
      const report = await verifyCommand({
        projectDir: context.outDir,
        env: context.env,
        runner: context.runner,
        visual: context.visual,
      });
      const failed = Object.values(report.gates).some((gate) => gate.status === 'fail');
      const missing = missingExpectedMarkers(context.outDir, context.expectedMarkers);
      // 引擎缺失不是"再改改代码"能解决的，明确告诉模型停下，避免空转 scaffold
      if (report.engine === 'missing') {
        return {
          ok: false,
          output: JSON.stringify(
            {
              environment: 'engine-missing',
              message: ENGINE_MISSING_ERROR,
              gates: report.gates,
              missingExpectedMarkers: missing,
            },
            null,
            2,
          ),
          data: report,
        };
      }
      return {
        ok: !failed && missing.length === 0,
        output: JSON.stringify(
          { gates: report.gates, missingExpectedMarkers: missing },
          null,
          2,
        ),
        data: report,
      };
    },
  },
  {
    name: 'playtest',
    description:
      'Run the full verification plus G6 screenshot. Use this as the final playtest gate.',
    async run(_args, context) {
      const report = await verifyCommand({
        projectDir: context.outDir,
        env: context.env,
        runner: context.runner,
        visual: true,
      });
      const failed = Object.values(report.gates).some((gate) => gate.status === 'fail');
      if (report.engine === 'missing') {
        return {
          ok: false,
          output: JSON.stringify(
            { environment: 'engine-missing', message: ENGINE_MISSING_ERROR, gates: report.gates },
            null,
            2,
          ),
          data: report,
        };
      }
      return {
        ok: !failed,
        output: JSON.stringify(report.gates, null, 2),
        data: report,
      };
    },
  },
  {
    name: 'review_diff',
    description:
      'Show what this run actually changed: per file, added/removed line counts and a sample of the changed lines, '
      + 'plus bulk steps (scaffold/compose). Call it after your last edit and before finish — you cannot finish '
      + 'with an unreviewed diff.',
    async run() {
      return { ok: true, output: 'review_diff is handled by the runtime' };
    },
  },
  {
    name: 'run_game',
    description:
      'Run the project headless for N frames and return what it printed: exit code, every GAMEDREAM_* marker, '
      + 'and the tail of stdout. Acceptance like "the output contains GAMEDREAM_X_OK" can only be proven here — '
      + 'reading source code is not proof.',
    async run(args, context) {
      const godot = await detectGodot({ env: context.env, runner: context.runner });
      if (!godot) return { ok: false, output: 'Godot 4.4+ not found' };
      const frames = Math.min(3000, Math.max(60, Number(args.frames ?? 400) || 400));
      const runner = context.runner ?? runCommand;
      let result;
      try {
        result = await runner.run(
          godot.bin,
          ['--headless', '--path', context.outDir, '--quit-after', String(frames)],
          { timeoutMs: 120_000 },
        );
      } catch (error) {
        return { ok: false, output: `run failed: ${(error as Error).message}` };
      }
      const stdout = result.stdout ?? '';
      const markers = [...new Set(stdout.match(/GAMEDREAM_[A-Z0-9_]+/g) ?? [])].sort();
      const tail = stdout.trim().split(/\r?\n/).slice(-25).join('\n');
      const stderrTail = (result.stderr ?? '').trim().split(/\r?\n/).slice(-10).join('\n');

      // 和上一趟比标记，agent 就不用靠反复重跑来确认"有没有少"。
      //
      // 现场：一轮改完之后跑了 5 次 run_game（450/200/5000/1200/300 帧）。因为
      // manifest 只登记 13 个标记而实际打印 47-50 个，它对不上账，只能自己数。
      // 帧数不同触发的标记数本来就不一样，所以只在"跑得不比上次短"时比较。
      const markerFile = join(context.outDir, '.gamedream', 'last-run-markers.json');
      let previous: { markers: string[]; frames: number } | undefined;
      try {
        const parsed = JSON.parse(readFileSync(markerFile, 'utf8')) as {
          markers?: unknown;
          frames?: unknown;
        };
        if (Array.isArray(parsed.markers)) {
          previous = {
            markers: parsed.markers.map(String),
            frames: Number(parsed.frames ?? 0) || 0,
          };
        }
      } catch {
        previous = undefined;
      }
      let comparison = '';
      /** 本次新出现、但没登记进 game.manifest.json 的标记 */
      let undeclared: string[] = [];
      if (previous) {
        const before = new Set(previous.markers);
        const now = new Set(markers);
        const added = markers.filter((marker) => !before.has(marker));
        const lost = previous.markers.filter((marker) => !now.has(marker));
        if (frames < previous.frames) {
          comparison = `vs last run (${previous.frames} frames): ran fewer frames, not compared`;
        } else if (lost.length > 0) {
          comparison = `vs last run: ${lost.length} marker(s) GONE — ${lost.join(' ')}`
            + (added.length > 0 ? `; added ${added.join(' ')}` : '');
        } else {
          comparison = `vs last run: nothing lost (${previous.markers.length} → ${markers.length}`
            + `${added.length > 0 ? `, added ${added.join(' ')}` : ', unchanged'})`;
        }
        // 新标记要登记成"验收点"，否则下一轮读到的清单里没有它——现场加完连杀奖励，
        // 三个 STREAK 标记都打了，manifest 里还是原来那 13 个，后续轮次不知道它们是验收项。
        // 只在"本次新增"时提示：历史遗留的未登记标记（这个项目有 34 个）不该反复唠叨。
        if (added.length > 0) {
          const declared = new Set(existingMarkers(context.outDir, 500));
          undeclared = added.filter((marker) => !declared.has(marker));
        }
      }
      const undeclaredNote = undeclared.length > 0
        ? `new marker(s) not declared in game/game.manifest.json acceptance.markers: `
          + `${undeclared.join(' ')} — add them there so later runs treat them as acceptance points.`
        : '';
      /**
       * 连续几趟都没跑出新标记时，说清"再跑没用"。
       *
       * 现场：为了一个不肯出现的标记，一轮里跑了 6 次 run_game（300/900/1200/1500/2200/3000 帧），
       * 帧数越调越大，标记集合一模一样；间隙里还在改 autoplay 走位、调敌人伤害，想让标记"跑出来"。
       * 帧数不是变量：真触发不了，要么代码路径没执行（修代码），要么规则本身不可达（写进 finish）。
       * 这条提示只说事实（连续 N 趟没有新标记），并把"改玩法凑标记"点名为错误做法。
       */
      const progressFile = join(context.outDir, '.gamedream', 'marker-progress.json');
      let progress = { best: [] as string[], runsWithoutNew: 0, frames: [] as number[] };
      try {
        const parsed = JSON.parse(readFileSync(progressFile, 'utf8')) as {
          best?: unknown;
          runsWithoutNew?: unknown;
          frames?: unknown;
        };
        progress = {
          best: Array.isArray(parsed.best) ? parsed.best.map(String) : [],
          runsWithoutNew: Number(parsed.runsWithoutNew ?? 0) || 0,
          frames: Array.isArray(parsed.frames) ? parsed.frames.map(Number).filter(Number.isFinite) : [],
        };
      } catch {
        progress = { best: [], runsWithoutNew: 0, frames: [] };
      }
      const best = new Set(progress.best);
      const grew = markers.some((marker) => !best.has(marker));
      // 跑崩的那趟不算"没有新标记"：那是另一类问题（先修崩溃）
      const runsWithoutNew = result.exitCode === 0
        ? (grew ? 0 : progress.runsWithoutNew + 1)
        : progress.runsWithoutNew;
      const framesSeen = [...progress.frames, frames].slice(-4);
      try {
        mkdirSync(dirname(progressFile), { recursive: true });
        writeFileSync(
          progressFile,
          JSON.stringify(
            { best: [...new Set([...progress.best, ...markers])], runsWithoutNew, frames: framesSeen },
            null,
            2,
          ),
          'utf8',
        );
      } catch {
        // 记不进去不影响这次运行
      }
      const staleNote = runsWithoutNew >= 3
        ? `${runsWithoutNew} runs in a row produced no new marker (frames ${framesSeen.join('/')}). `
          + 'More frames will not change that: either the code path that should print the missing marker '
          + 'never runs (fix that code), or the stated rules make it unreachable — say so in finish with what '
          + 'you measured. Do not change gameplay, autoplay/targeting, spawn rates or damage to force a marker.'
        : '';
      try {
        mkdirSync(dirname(markerFile), { recursive: true });
        writeFileSync(
          markerFile,
          JSON.stringify({ markers, frames, at: new Date().toISOString() }, null, 2),
          'utf8',
        );
      } catch {
        // 记录写不进去不影响这次运行的结果
      }

      return {
        ok: result.exitCode === 0,
        output: [
          `exit=${result.exitCode} frames=${frames}`,
          `markers (${markers.length}): ${markers.join(' ') || '(none)'}`,
          ...(comparison ? [comparison] : []),
          ...(undeclaredNote ? [undeclaredNote] : []),
          ...(staleNote ? [staleNote] : []),
          'stdout tail:',
          tail || '(no output)',
          stderrTail ? `stderr tail:\n${stderrTail}` : '',
        ].filter(Boolean).join('\n'),
        data: { markers, exitCode: result.exitCode },
      };
    },
  },
  {
    name: 'finish',
    description: 'Finish development after verification passes.',
    async run(args) {
      return { ok: true, output: String(args.summary ?? 'finished') };
    },
  },
];

/**
 * 项目自己的模型配置（`.gamedream/studio/settings.json`），只取模型相关键。
 * 读不到就返回空对象，交给 process.env 决定。实现搬到了 model-settings.ts，
 * 因为 `dream scene build` 也需要同一套解析（它以前不读，就静默变成了假模型）。
 */
function settingsModelEnv(projectDir: string, workspaceDir?: string): NodeJS.ProcessEnv {
  return modelEnv(workspaceDir, projectDir);
}

/**
 * 工程地图：告诉模型"文件在哪、有多大"，省掉它用十几次 read_file 摸索。
 * 实测 24 步里有 20 步在读文件、一步没写——地图能把这段探索压掉。
 */
/**
 * 工程地图：告诉模型"文件在哪、从哪个文件下手"，省掉十几次 read_file 摸索。
 *
 * 原来的实现是"按字母序取前 120 个条目"——顶层目录按 addons/ assets/ game/ modules/ 排，
 * `assets/` 一展开就吃满预算，`modules/` 和 `game/scenes/` 根本进不了地图。
 * 于是首改平均第 27 步（有轮次到 79 步），时间全花在猜目录上。
 *
 * 现在按"结构优先"生成：顶层 → 模块与其入口 → 游戏目录与已有场景 → 建议起点。
 * 总行数封顶 40，宁可少列资产，也要把"该改哪个文件"说清楚。
 */
/**
 * 系统文件的一句话职责：取文件里第一个 `##` 注释。
 *
 * 这是个硬约定：每个 systems/*.gd 开头必须用一句 `##` 说清自己管什么。
 * 项目地图靠它告诉 agent「该改哪个文件」，写不清楚就等于没写。
 */
function systemPitch(path: string): string {
  try {
    const match = /^##\s*(.+)$/m.exec(readFileSync(path, 'utf8'));
    if (!match) return '';
    const pitch = match[1].trim();
    // 地图是给模型看的，一句话够了
    return pitch.length > 34 ? ` — ${pitch.slice(0, 34)}…` : ` — ${pitch}`;
  } catch {
    return '';
  }
}

export function projectMap(dir: string): string {
  const skip = new Set(['.godot', '.git', 'node_modules', '.gamedream', 'dist', 'build']);
  const listDir = (path: string): string[] => {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !skip.has(entry.name))
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  };
  const listFile = (path: string, pattern: RegExp, limit = 8): string[] => {
    try {
      return readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isFile() && pattern.test(entry.name))
        .map((entry) => entry.name)
        .sort()
        .slice(0, limit);
    } catch {
      return [];
    }
  };

  const lines: string[] = [];
  const topFiles = listFile(dir, /^(gamedream\.yaml|project\.godot|package\.json)$/i, 4);
  lines.push(`Top level: ${[...listDir(dir).map((name) => `${name}/`), ...topFiles].join('  ') || '(empty)'}`);

  // 1) 模块：这是"游戏源码"所在，需求里要改的代码几乎都在这
  // 游戏系统（system.*）排在基础库（core.*）前面：接场景、改战斗流程都落在 system 上
  const moduleRank = (id: string): number => (id.startsWith('system.') ? 0 : id.startsWith('core.') ? 2 : 1);
  const modules = listDir(join(dir, 'modules')).sort(
    (left, right) => moduleRank(left) - moduleRank(right) || left.localeCompare(right),
  );
  const entryOf = (id: string): string | undefined => {
    const src = listFile(join(dir, 'modules', id, 'src'), /\.gd$/, 20);
    return src.find((name) => /^(survivor|main|game|player)\.gd$/i.test(name)) ?? src[0];
  };
  if (modules.length > 0) {
    lines.push('Modules (this game\'s own copies — code to change lives here):');
    for (const id of modules) {
      const entry = entryOf(id);
      const moduleSrc = join(dir, 'modules', id, 'src');
      // 按系统拆过的模块：直接给出「哪个文件管什么」，比列目录有用得多。
      //
      // 现场：agent 每轮都要重新认识项目，改一个 HUD 功能要先翻主文件确认该动哪。
      // 地图里写清职责，它第一步就能定位到 systems/ 下的那一个文件。
      const systemsDir = join(moduleSrc, 'systems');
      const systemFiles = listFile(systemsDir, /\.gd$/, 12);
      if (systemFiles.length > 0) {
        lines.push(`  modules/${id}/src: ${entry ? `${entry} (orchestrator)` : '(no entry)'}`);
        lines.push(`    systems/ (one job per file — change the file that owns it):`);
        for (const name of systemFiles) {
          lines.push(`      ${name}${systemPitch(join(systemsDir, name))}`);
        }
        const hasYaml = listFile(join(dir, 'modules', id), /^module\.yaml$/, 1).length > 0;
        if (hasYaml) lines.push('    (+module.yaml)');
        continue;
      }
      const src = listFile(moduleSrc, /\.gd$/, 20)
        .filter((name) => name !== entry)
        .slice(0, 5);
      // 入口排第一位并标出来：只按字母序列，survivor.gd 会被一串 arena_* 挤掉
      const shown = [...(entry ? [`${entry} (start)`] : []), ...src];
      const hasYaml = listFile(join(dir, 'modules', id), /^module\.yaml$/, 1).length > 0;
      lines.push(`  modules/${id}/src: ${shown.join(', ') || '(no .gd)'}${hasYaml ? '  (+module.yaml)' : ''}`);
    }
  }

  // 2) 游戏侧：_generated 是脚手架产物，scenes 是地编资产（只读，不要改）
  const game = join(dir, 'game');
  const gameDirs = listDir(game);
  if (gameDirs.length > 0) {
    lines.push(`game/: ${gameDirs.map((name) => `${name}/`).join('  ')}`);
    const generated = listFile(join(game, '_generated'), /\.(gd|tscn)$/, 6);
    if (generated.length > 0) lines.push(`  game/_generated: ${generated.join(', ')}`);
    const scenes = listDir(join(game, 'scenes')).slice(0, 12);
    if (scenes.length > 0) {
      lines.push(`  game/scenes (read-only layout assets): ${scenes.join(' ')}`);
    }
  }

  // 3) 建议起点：名字最像主循环的那个文件
  const candidates: string[] = [];
  for (const id of modules) {
    const entry = entryOf(id);
    if (entry) candidates.push(`modules/${id}/src/${entry}`);
  }
  const generatedMain = listFile(join(game, '_generated'), /^(main|game)\.(gd|tscn)$/i, 2);
  for (const name of generatedMain) candidates.push(`game/_generated/${name}`);
  if (candidates.length > 0) {
    lines.push(`Start here (read one of these before editing): ${candidates.slice(0, 4).join(', ')}`);
  }
  return lines.join('\n');
}

function scriptedProvider(): ModelProvider {
  return new FakeProvider({ responses: [...SCRIPTED_ACTIONS] });
}

/**
 * 当前项目状态下真正该递给模型的工具。
 *
 * 两条裁剪都是"与其给了再报错，不如不给"：
 * - `mcp`：没连上就别递（实测模型会把步数花在"mcp 不可用"上）；
 * - `compose`：只从 `.gamedream/modules` + `.gamedream/templates` 重新生成，目录缺失时
 *   它**必然**失败（现场全项目 45 次调用、0% 成功）。更糟的是模型会把"compose 失败"
 *   读成"那我直接改镜像里的源码"，于是写出 8 次不生效的改动。
 */
/**
 * gamedream.yaml 里 `genre.template` 指定的模板名。
 *
 * 只做行匹配，不引 yaml 解析：这里只用它判一个文件在不在。
 */
function configuredTemplate(outDir: string): string | undefined {
  try {
    const text = readFileSync(join(outDir, 'gamedream.yaml'), 'utf8');
    return /^[ \t]*template:[ \t]*([\w.-]+)[ \t]*$/m.exec(text)?.[1];
  } catch {
    return undefined;
  }
}

export function selectTools(outDir: string, hasMcp: boolean): Tool[] {
  // compose 只从 `.gamedream/modules` + `.gamedream/templates/<genre.template>` 重新生成。
  // 光判"目录存在"不够：现场 gamedream.yaml 写的是 `survivor-topdown`，而镜像里只有
  // `survivor-demo`——两个目录都在，compose 却必然 ENOENT。一次失败就够让模型怀疑
  // 自己的改动会不会被覆盖，接着去翻模板和镜像（实测第 9/15/19 步都花在这上面）。
  const template = configuredTemplate(outDir);
  const templatesDir = join(outDir, '.gamedream', 'templates');
  const kitMirrorReady = existsSync(join(outDir, '.gamedream', 'modules'))
    && (template
      ? existsSync(join(templatesDir, template, 'template.yaml'))
      : existsSync(templatesDir));
  return TOOLS.filter((tool) => {
    if (tool.name === 'mcp') return hasMcp;
    if (tool.name === 'compose') return kitMirrorReady;
    return true;
  });
}

function systemPrompt(
  skillText: string,
  mcpTools: McpRegistryTool[] = [],
  nativeTools = false,
  tools: Tool[] = TOOLS,
): string {
  const mcpLines = mcpTools.length
    ? [
        '',
        'Discovered MCP tools (call with tool "mcp", args {server, name, arguments}):',
        ...mcpTools.map((tool) => `- ${tool.qualifiedName}: ${tool.description ?? ''}`),
      ]
    : [];
  return [
    'You are GameDream, an autonomous game developer.',
    'You build a playable Godot demo from the user prompt using tools.',
    nativeTools
      ? 'Use the native tool calls supplied by the API. Do not wrap tool calls in a JSON action.'
      : 'Respond with exactly one JSON object per turn: {"tool":"<name>","args":{...}}.',
    'Available tools:',
    ...tools.map((tool) => `- ${tool.name}: ${tool.description}`),
    ...mcpLines,
    'Start by splitting the request: call todo_write with 3-8 concrete steps (one subsystem each), exactly one active. A request that needs several systems is not one edit.',
    'Write the plan step titles in the same language as the request (a Chinese request gets Chinese steps) — the list is read by the person who wrote the request.',
    'The harness blocks every write (scaffold/compose/write_file/edit_file/patch) until todo_write has a plan; do not try to write first.',
    'Then execute the plan step by step: read only that step\'s files, edit them, mark the step done in todo_write, move to the next. Never try to write the whole feature in one reply.',
    'Start with scaffold only if the project is empty. Verify, inspect failures, then change code with edit_file (small, exact snippets) or write_file (whole file), and verify again.',
    'modules/ and game/ inside the project are THIS GAME copies of the preset systems — edit them freely.',
    '`.gamedream/` is the toolchain kit mirror (.gamedream/modules, .gamedream/templates). Never write game code there:',
    'writes there never reach the game and the harness refuses them. compose only regenerates from that mirror.',
    'Prefer editing an existing file over creating a new one. Before you create a file, list_files its directory:',
    'if a similar loader/runtime already exists (from an earlier round), extend it instead of adding a sibling.',
    'Never edit the shared kit (skills/, templates/, modules shipped with the CLI) unless the request explicitly asks to improve the shared system itself.',
    'Locate before you read: grep for the symbol/marker you need, outline a large file, then read only those lines.',
    'Never page through a 3000-line script from the top — that is how a run burns 30 steps without changing anything.',
    'Read what you need (2-5 files), then write. The work counts only when files change.',
    'Do not invent mechanics the request did not ask for. If an acceptance condition cannot be met under the stated',
    'rules, say so in finish (what you tried, why it cannot happen) instead of adding new systems, constants, or',
    'damage sources to force it. A marker that only fires because you invented a new attack is not a passing feature.',
    'Do not retune the game to make a marker fire either: no rewritten autoplay/targeting, no faster spawns, no',
    'bigger damage. Measure first if you need proof (a temporary print, one run_game), then report it — "X cannot',
    'happen because Y" is a good, complete answer. Breaking the demo (G3 fails) while chasing a marker is a failure,',
    'not a partial pass.',
    'If the project has src/systems/ (the project map lists what each file owns), that is where behaviour lives:',
    'pick the system that owns the change and edit it. Keep the orchestrator for assembly only — never move another',
    "system's rules into it, even if the file is short.",
    'Otherwise keep one script under ~600 lines (one responsibility). If a file is already over budget, put new behaviour in a',
    'new script and preload/instantiate it from the old one — do not keep growing a 3000-line file.',
    'Call finish only when verification passes AND every acceptance item in the request is met.',
    'finish takes {"summary","acceptance":[{"item","evidence"}]}: one entry per acceptance item, evidence names the file/marker/gate that proves it. It is rejected otherwise.',
    'Prove runtime acceptance with run_game (it returns the printed GAMEDREAM_* markers). Do not read log files to guess what the game printed.',
    'Before finish, call review_diff and read what you actually changed; finish is rejected while the diff is unreviewed.',
    'Pick art with find_art (kind/text -> rect + label). Do not read the whole art index JSON: it is truncated and you will loop.',
    '',
    'Selected skill:',
    skillText,
  ].join('\n');
}

function reportScore(report: DevelopReport): number {
  const gates = report.verify.gates;
  const gateScore =
    (gates.G1.status === 'pass' ? 100 : 0) +
    (gates.G2.status === 'pass' ? 100 : 0) +
    (gates.G3.status === 'pass' ? 100 : 0);
  const colors = Number(/(\d+) colors/.exec(gates.G6?.message ?? '')?.[1] ?? 0);
  return (report.finished ? 1000 : 0) +
    (report.missingMarkers.length === 0 ? 100 : 0) +
    gateScore +
    colors;
}

export async function developCandidates(
  options: DevelopOptions,
): Promise<CandidatesReport> {
  const count = Math.max(1, Math.min(options.candidates ?? 1, 8));
  const candidates: CandidateReport[] = [];
  for (let index = 0; index < count; index += 1) {
    const outDir = join(options.outDir, `candidate-${index + 1}`);
    rmSync(outDir, { recursive: true, force: true });
    const report = await developCommand({
      ...options,
      outDir,
      candidates: undefined,
    });
    candidates.push({
      index: index + 1,
      outDir,
      score: reportScore(report),
      report,
    });
  }
  const selected = [...candidates].sort((a, b) => b.score - a.score)[0];
  return { selected, candidates };
}

export async function developCommand(options: DevelopOptions): Promise<DevelopReport> {
  // CLI 也要读项目自己的模型配置：.gamedream/studio/settings.json。
  // 以前只看 process.env，没设 OPENAI_API_KEY 就会**静默**退到 FakeProvider——
  // 跑出来三条假动作（scaffold → verify → finish）看起来像"做完了"，实际一行没改。
  const env = { ...settingsModelEnv(options.outDir, options.workspaceDir), ...(options.env ?? process.env) };
  // 已有 Godot 项目但找不到引擎时，verify 会把 G2/G3 标成 skip，
  // 模型看不到硬失败就会一直 scaffold。这里在消耗任何模型步数之前先拦下来。
  if (!options.allowMissingEngine) {
    const existingProject = resolve(options.outDir, 'project.godot');
    if (existsSync(existingProject)) {
      const godot = await detectGodot({ env, runner: options.runner });
      if (!godot) throw new Error(ENGINE_MISSING_ERROR);
    }
  }
  const roots = skillRoots({ ...options, env });
  const availableSkills = listSkills(roots);
  const baseSkills = ['gdscript', 'godot-gdscript-patterns', 'godot-ui', 'game-feel'];
  const loadedBaseSkills = baseSkills
    .map((name) => availableSkills.find((skill) => skill.name === name))
    .filter((skill): skill is NonNullable<typeof skill> => Boolean(skill))
    .map((skill) => join(skill.directory, 'SKILL.md'))
    .filter((path) => existsSync(path))
    .map((path) => readFileSync(path, 'utf8'));
  let selectedSkill = '(no skill instructions found)';
  try {
    const skillDirectory = resolveSkillDirectory(roots, options.skill);
    const skillTextPath = join(skillDirectory, 'SKILL.md');
    if (existsSync(skillTextPath)) selectedSkill = readFileSync(skillTextPath, 'utf8');
  } catch {
    // An unknown skill still gets the generic prompt instead of reading outside skills roots.
  }
  const availableSkillText = availableSkills.length
    ? [
        'Available skills (read with tool "read_skill", args {skill, path}):',
        ...availableSkills.map((skill) => `- ${skill.name}`),
      ].join('\n')
    : '';
  const skillText = [...loadedBaseSkills, selectedSkill, availableSkillText]
    .filter(Boolean)
    .join('\n\n');
  const fakeBecauseNoKey = options.providerKind === 'auto' && !env.OPENAI_API_KEY;
  if (fakeBecauseNoKey) {
    process.stderr.write(
      'warning: 没有可用的模型 key（env 或 .gamedream/studio/settings.json 都没有），'
      + '这次会用脚本化的假 provider：它只会 scaffold → verify → finish，不会真的改代码。\n',
    );
  }
  const provider =
    options.provider ??
    (options.providerKind === 'fake' || fakeBecauseNoKey
      ? scriptedProvider()
      : createProvider({
          kind: options.providerKind,
          env,
          fetchImpl: options.fetchImpl,
        }));
  const pricing = options.pricing ?? resolveTokenPricing(provider, env);
  if (options.maxCostUsd !== undefined && !pricing.known) {
    throw new Error(
      `cost pricing unavailable for model "${pricing.model}"; set GAMEDREAM_PRICE_PROMPT_PER_MTOK and GAMEDREAM_PRICE_COMPLETION_PER_MTOK`,
    );
  }
  const costRates = tokenCostRates(pricing);
  let mcp: McpRegistry | undefined;
  const configPaths = mcpConfigPaths({ ...options, env });
  const explicitMcp = Boolean(options.mcpConfig || options.mcpConfigs?.length);
  if (configPaths.length > 0) {
    try {
      mcp = await McpRegistry.connect(
        configPaths,
        mcpServerNames({ ...options, env }),
      );
    } catch (error) {
      if (explicitMcp) throw error;
      // Auto-discovery is best-effort; the project can still be built without MCP.
    }
  }
  const context: DevelopContext = {
    ...options,
    projectDir: options.outDir,
    env,
    skillsDirs: roots,
    mcp,
  };
  const sortedMcpTools = [...(mcp?.tools ?? [])].sort((a, b) =>
    a.qualifiedName.localeCompare(b.qualifiedName),
  );
  const availableTools = selectTools(options.outDir, Boolean(mcp));
  const mcpTools = sortedMcpTools.map((tool) => tool.qualifiedName);
  const nativeTools = Boolean(provider.completeChatWithUsage);
  // 计划标题的语言按需求本身定：写死"用需求的语言"时，模型会把英文脚手架当成需求语言
  const planLanguage = /[\u4e00-\u9fa5]/.test(options.prompt) ? 'Chinese (中文)' : 'English';
  const system = `${systemPrompt(skillText, sortedMcpTools, nativeTools, availableTools)}\n`
    + `Write todo_write step titles in ${planLanguage}: that is the language the person wrote the request in.`;
  const sessionPath = options.sessionOut
    ? resolve(options.sessionOut)
    : join(options.outDir, '.gamedream', 'session.json');
  let resumed = false;
  let forked: string | undefined;
  /**
   * 首条用户消息：需求 + 输出目录 + 项目地图 + 已有验收标记 + 续接的旧计划。
   *
   * 必须和 `AgentLoop.initialUser` 用**同一个字符串**。之前 session 自己拼了个精简版
   * （只有需求 + 目录），而 loop 里那份带地图/标记的 initialUser 被
   * `options.session ?? ...` 短路掉——模型从头到尾没见过项目地图和标记清单，
   * 只能每次 grep GAMEDREAM_ 满仓库找；AS46 的地图因此一直是空转的。
   */
  const initialUser = [
    `Build this game://n${options.prompt}`,
    `Output directory: ${options.outDir}`,
    'Project map (already scaffolded - do not call scaffold):',
    projectMap(options.outDir),
    ...(() => {
      const markers = existingMarkers(options.outDir);
      return markers.length > 0
        ? [
          'Acceptance markers this project already prints — keep every one of them, and add yours here:',
          markers.join(', '),
        ]
        : [];
    })(),
    'Split the work with todo_write first, then implement step by step, verify, finish.',
  ].join('\n\n');
  let session: AgentSession;
  if (options.fork && (!options.resume || !existsSync(sessionPath))) {
    throw new Error('--fork requires --resume with a saved session');
  }
  if (options.resume && existsSync(sessionPath)) {
    const saved = JSON.parse(readFileSync(sessionPath, 'utf8')) as {
      events?: unknown;
      messages?: unknown;
      checkpoints?: unknown;
      generation?: unknown;
      parentGeneration?: unknown;
      parentCheckpoint?: unknown;
      generationCreatedAt?: unknown;
    };
    session = AgentSession.fromJSON(system, {
      events: Array.isArray(saved.events)
        ? (saved.events as Parameters<typeof AgentSession.fromJSON>[1]['events'])
        : undefined,
      messages: Array.isArray(saved.messages)
        ? (saved.messages as Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }>)
        : [],
      checkpoints: Array.isArray(saved.checkpoints)
        ? (saved.checkpoints as Parameters<typeof AgentSession.fromJSON>[1]['checkpoints'])
        : [],
      generation: typeof saved.generation === 'number' ? saved.generation : undefined,
      parentGeneration:
        typeof saved.parentGeneration === 'number' ? saved.parentGeneration : undefined,
      parentCheckpoint:
        typeof saved.parentCheckpoint === 'string' ? saved.parentCheckpoint : undefined,
      generationCreatedAt:
        typeof saved.generationCreatedAt === 'string' ? saved.generationCreatedAt : undefined,
    });
    resumed = true;
    if (options.fork) {
      session = session.fork(options.fork);
      forked = options.fork;
    }
  } else {
    session = new AgentSession(system, initialUser);
  }
  mkdirSync(dirname(sessionPath), { recursive: true });
  let eventSeq = options.eventSeqStart ?? 0;
  const emitEvent = (event: Record<string, unknown>) => {
    if (!options.eventsFile) return;
    mkdirSync(dirname(options.eventsFile), { recursive: true });
    appendFileSync(
      options.eventsFile,
      `${JSON.stringify({
        seq: ++eventSeq,
        at: new Date().toISOString(),
        runId: options.runId,
        ...event,
      })}\n`,
      'utf8',
    );
  };
  const saveSession = () => {
    writeFileSync(sessionPath, `${JSON.stringify(session.toJSON(), null, 2)}\n`, 'utf8');
    writeFileSync(`${sessionPath}l`, session.toJSONL(), 'utf8');
  };
  saveSession();
  session.onEvent((event) => emitEvent({ type: 'session/event', event }));
  emitEvent({
    type: 'run/start',
    prompt: options.prompt,
    outDir: options.outDir,
    skill: options.skill,
    provider: provider.name,
    resumed: options.resume === true,
  });
  const requestApproval = async (
    tool: string,
    args: Record<string, unknown>,
  ): Promise<boolean> => {
    if (!options.approvalDir) return false;
    const id = randomUUID();
    const directory = options.approvalDir;
    mkdirSync(directory, { recursive: true });
    const requestPath = join(directory, `${id}.request.json`);
    const decisionPath = join(directory, `${id}.decision.json`);
    writeFileSync(
      requestPath,
      `${JSON.stringify({ id, tool, args, createdAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    );
    emitEvent({ type: 'approval/request', id, tool, args });
    const deadline = Date.now() + 10 * 60_000;
    while (Date.now() < deadline) {
      if (existsSync(decisionPath)) {
        try {
          const decision = JSON.parse(readFileSync(decisionPath, 'utf8')) as {
            allowed?: unknown;
            reason?: unknown;
          };
          const allowed = decision.allowed === true;
          emitEvent({
            type: 'approval/decision',
            id,
            tool,
            allowed,
            reason: typeof decision.reason === 'string' ? decision.reason : undefined,
          });
          return allowed;
        } catch {
          // Wait for the Studio server to finish writing the decision.
        }
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
    emitEvent({
      type: 'approval/decision',
      id,
      tool,
      allowed: false,
      reason: 'approval timed out',
    });
    return false;
  };
  let lastVerify: VerifyReport | undefined;
  let lastMissingMarkers: string[] = [];
  /** 这一轮是否真的动过文件（决定能不能收工） */
  let mutated = false;
  /**
   * 收工时仍没勾完的计划项。
   *
   * 不再用它拦 finish（拦了只会磨步数），但要回给模型一句：在总结里说清楚
   * 哪些没做完——否则"本轮总结"会读起来像全做完了。
   */
  let openPlanNote: { count: number; titles: string[] } | undefined;
  const defaultPermissionPath = join(options.outDir, '.gamedream', 'permissions.json');
  const permissionPath =
    options.permissions ??
    (existsSync(defaultPermissionPath) ? defaultPermissionPath : undefined);
  const permissionPolicy = mergePermissionLists(
    loadPermissionPolicy(permissionPath),
    options.denyTools,
    options.askTools,
  );
  const permissionGate = new ToolPermissionGate({
    policy: permissionPolicy,
    autoApprove: options.yes,
    interactive: options.approvalDir ? true : undefined,
    prompt: options.approvalDir ? requestApproval : undefined,
    onDecision: (audit) => {
      emitEvent({
        type: 'permission/audit',
        tool: audit.tool,
        args: audit.args,
        mode: audit.mode,
        source: audit.source,
        allowed: audit.allowed,
        reason: audit.reason,
        rule: audit.rule,
      });
    },
  });
  let finished = false;
  let stopReason: string | undefined;
  let steps = 0;
  let actions: string[] = [];
  let usage: UsageTotals = {
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
  };
  let budgetExceeded: ManageBudgetExceeded | undefined;
  // 计划落盘在项目里，按需求文本区分：同一条需求重跑就接着做剩下的步骤，
  // 换一条需求就重新拆（否则上一轮没做完的清单会把新的运行永远卡在"不能 finish"）。
  const planFile = join(options.outDir, '.gamedream', 'plan.json');
  const planKey = createHash('sha1').update(options.prompt).digest('hex').slice(0, 12);
  const loadPlan = (): PlanItem[] | undefined => {
    try {
      const raw = JSON.parse(readFileSync(planFile, 'utf8')) as {
        key?: string;
        items?: PlanItem[];
      };
      if (raw?.key !== planKey || !Array.isArray(raw.items)) return undefined;
      return raw.items;
    } catch {
      return undefined;
    }
  };
  const savePlan = (items: PlanItem[]): void => {
    try {
      mkdirSync(dirname(planFile), { recursive: true });
      writeFileSync(
        planFile,
        `${JSON.stringify({ key: planKey, items, updatedAt: new Date().toISOString() }, null, 2)}\n`,
        'utf8',
      );
    } catch {
      // 计划存不下不该让整轮跑失败
    }
  };
  const plan = createPlanPlugin<DevelopContext>({ load: loadPlan, save: savePlan });
  // initialUser 在 plan 创建之前就定稿了，旧计划的续接提示只能在这里补
  if (plan.items().length > 0) {
    session.appendUser(
      `Plan from an earlier run of this same request - continue it, keep statuses accurate://n${plan.render()}`,
    );
  }

  /**
   * 同一个工具连续失败两次，就不再让它原样重试，必须先改计划。
   *
   * 实测：compose 失败一次就原样再来一遍，一路撞到步数耗尽。改计划（拆小 / 换做法）
   * 才是真的换动作，反复重试只是把预算烧在同一个错误上。
   */
  const repair = { failures: new Map<string, number>(), needReplan: false };
  // 自评：记录这次运行改了哪些文件（改之前的快照 + 改之后的内容），finish 前必须 review 一次
  const edits = new Map<string, EditSnapshot>();
  const bulkSteps = new Map<string, number>();
  let callSeq = 0;
  let lastMutationSeq = -1;
  let lastReviewSeq = -1;
  let lastMutationTool = '';
  // todo_write 是插件提供的工具，不经过下面那层包装，所以用"计划签名变化"判断它是否被改过
  let planSignature = '';
  const currentPlanSignature = (): string =>
    plan.items().map((item) => `${item.status}:${item.title}`).join('|');
  // run_game 是只读的诊断：跑一次游戏读 stdout，不改文件，重规划闸不该拦它
  const READ_ONLY_TOOLS = new Set([
    'read_file', 'list_files', 'read_skill', 'verify', 'check_script', 'run_game', 'list_art', 'find_art', 'todo_write',
  ]);
  const replanDenied = (tool: string): HarnessToolResult | null => {
    if (!repair.needReplan || READ_ONLY_TOOLS.has(tool)) return null;
    return {
      ok: false,
      output:
        'Blocked: this step already failed twice. Revise the plan with todo_write '
        + '(split the step, or change the approach) before retrying. Repeating the same call will not help.',
    };
  };
  const planFirstDenied = (tool: string): HarnessToolResult | null => {
    if (!MUTATING_TOOLS.has(tool) || plan.items().length > 0) return null;
    return {
      ok: false,
      output:
        'Blocked: no plan yet. Call todo_write first (3-8 steps for a feature, 2-4 for a small change), '
        + 'then change files. A request spanning several systems cannot be one edit.',
    };
  };

  /**
   * 收尾提醒：到 65% 预算、只剩最后一项没勾、且已经 verify 过一次时催它收工。
   * 不要求 canFinish().ok —— 那条要求计划全勾，而剩下的那一项正是"去 verify"。
   */
  let closingNudged = false;
  const closingPlugin: HarnessPlugin<DevelopContext> = {
    name: 'closing',
    onStepStart({ session, step }) {
      if (closingNudged || !mutated) return;
      const budget = options.maxSteps ?? DEFAULT_MAX_STEPS;
      const ratio = step / Math.max(1, budget);
      // 65%：只剩最后一项就催；80%：不管剩几项都催（快没步数了）
      if (ratio < 0.65) return;
      if (ratio < 0.8 && plan.remaining().length > 1) return;
      closingNudged = true;
      session.appendUser(CLOSING_NUDGE);
    },
  };

  const harnessTools: HarnessTool<DevelopContext>[] = availableTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    execute: async (args, toolContext) => {
      const started = Date.now();
      // 计划被改过（拆小 / 换做法）就解除"必须先重规划"的闸，并清空失败计数
      const signature = currentPlanSignature();
      if (signature !== planSignature) {
        planSignature = signature;
        repair.needReplan = false;
        repair.failures.clear();
      }
      emitEvent({ type: 'tool/start', tool: tool.name, args });
      callSeq += 1;
      const seq = callSeq;
      if (tool.name === 'review_diff') {
        const output = renderSelfReview(
          [...edits.values()],
          [...bulkSteps.entries()].map(([name, count]) => ({ tool: name, count })),
          scriptLineBudget(toolContext.env),
        ) || '(no file changes tracked in this run)';
        lastReviewSeq = seq;
        emitEvent({
          type: 'tool/end',
          tool: tool.name,
          ok: true,
          output,
          durationMs: Date.now() - started,
        });
        return { ok: true, output };
      }
      const denied = readOnlyDenied(toolContext, tool.name)
        ?? planFirstDenied(tool.name)
        ?? replanDenied(tool.name);
      if (denied) {
        emitEvent({
          type: 'tool/end',
          tool: tool.name,
          ok: false,
          output: denied.output,
          durationMs: Date.now() - started,
        });
        return denied;
      }
      const confirmation = await permissionGate.authorize(tool.name, args);
      if (!confirmation.allowed) {
        const output = `Permission denied: ${confirmation.reason ?? tool.name}`;
        emitEvent({
          type: 'tool/end',
          tool: tool.name,
          ok: false,
          output,
          durationMs: Date.now() - started,
        });
        return { ok: false, output };
      }
      if (tool.name === 'finish') {
        if (lastMutationSeq >= 0 && lastReviewSeq < lastMutationSeq) {
          const output =
            `finish rejected: the diff has not been reviewed since your last change (${lastMutationTool}). `
            + 'Call review_diff, read what you actually changed, then finish.';
          emitEvent({
            type: 'tool/end',
            tool: tool.name,
            ok: false,
            output,
            durationMs: Date.now() - started,
          });
          return { ok: false, output };
        }
        const problem = checkFinishAcceptance(args, options.acceptance);
        if (problem) {
          emitEvent({
            type: 'tool/end',
            tool: tool.name,
            ok: false,
            output: problem,
            durationMs: Date.now() - started,
          });
          return { ok: false, output: problem };
        }
      }
      // 改之前先留快照，review_diff 才能算出加了/删了哪些行
      let snapshotPath = '';
      if (MUTATING_TOOLS.has(tool.name) && typeof args.path === 'string') {
        try {
          const abs = inside(toolContext.outDir, args.path);
          snapshotPath = abs;
          if (!edits.has(abs)) {
            const current = existsSync(abs) ? readFileSync(abs, 'utf8') : '';
            edits.set(abs, {
              path: relative(toolContext.outDir, abs).split(sep).join('/'),
              before: current,
              after: current,
            });
          }
        } catch {
          // 路径非法/越界交给工具自己报错
        }
      }
      try {
        const result = await tool.run(args, toolContext);
        if (result.ok && MUTATING_TOOLS.has(tool.name)) {
          lastMutationSeq = seq;
          lastMutationTool = tool.name;
          if (tool.name === 'scaffold' || tool.name === 'compose' || tool.name === 'import_art') {
            bulkSteps.set(tool.name, (bulkSteps.get(tool.name) ?? 0) + 1);
          } else if (snapshotPath) {
            const entry = edits.get(snapshotPath);
            if (entry) {
              try {
                entry.after = readFileSync(snapshotPath, 'utf8');
              } catch {
                // 文件被删了就保留旧内容，review 里会显示为删除
              }
            }
          }
        }
        // 可以收工，但计划没勾完这件事必须让它知道：写进总结，别读起来像全做完了
        if (tool.name === 'finish' && result.ok && openPlanNote) {
          const shown = openPlanNote.titles.join(' / ');
          result.output = `${result.output}\n[note] ${openPlanNote.count} plan step(s) still open: ${shown}`
            + `${openPlanNote.count > openPlanNote.titles.length ? ' …' : ''}`
            + '. Say so in the summary; do not claim them as done.';
        }
        // 连续失败两次就不再让它原样重试；todo_write 成功即视为"换过做法"，闸门复位。
        if (tool.name === 'todo_write' && result.ok) {
          repair.needReplan = false;
          repair.failures.clear();
        } else if (result.ok) {
          repair.failures.delete(tool.name);
        } else {
          const streak = (repair.failures.get(tool.name) ?? 0) + 1;
          repair.failures.set(tool.name, streak);
          if (streak >= 2 && !repair.needReplan) {
            repair.needReplan = true;
            emitEvent({ type: 'run/replan', tool: tool.name, streak });
          }
        }
        emitEvent({
          type: 'tool/end',
          tool: tool.name,
          ok: result.ok,
          output: result.output.slice(0, 8000),
          durationMs: Date.now() - started,
        });
        return result;
      } catch (error) {
        const output = (error as Error).message;
        const streak = (repair.failures.get(tool.name) ?? 0) + 1;
        repair.failures.set(tool.name, streak);
        if (streak >= 2) repair.needReplan = true;
        emitEvent({
          type: 'tool/end',
          tool: tool.name,
          ok: false,
          output,
          durationMs: Date.now() - started,
        });
        throw error;
      }
    },
  }));

  const loop = new AgentLoop<DevelopContext>({
    system,
    initialUser: [
      `Build this game:\n${options.prompt}`,
      `Output directory: ${options.outDir}`,
      'Project map (already scaffolded - do not call scaffold):',
      projectMap(options.outDir),
      ...(() => {
        const markers = existingMarkers(options.outDir);
        return markers.length > 0
          ? [
            'Acceptance markers this project already prints — keep every one of them, and add yours here:',
            markers.join(', '),
          ]
          : [];
      })(),
      ...(plan.items().length > 0
        ? ['Plan from an earlier run of this same request - continue it, keep statuses accurate:', plan.render()]
        : []),
      'Split the work with todo_write first, then implement step by step, verify, finish.',
    ].join('\n\n'),
    provider,
    tools: harnessTools,
    pluginTree: new AgentPluginTree<DevelopContext>([
      { name: 'develop', plugins: [plan.plugin, closingPlugin, readBudgetPlugin()] },
    ]),
    context,
    maxSteps: options.maxSteps ?? DEFAULT_MAX_STEPS,
    maxTokens: options.maxTokens,
    maxPromptTokens: options.maxPromptTokens,
    maxCostUsd: options.maxCostUsd,
    costRates,
    compactChars: 160_000,
    nativeTools,
    stream: Boolean(provider.completeChatStream),
    onChunk: options.onChunk || options.eventsFile
      ? (chunk) => {
          emitEvent({ type: 'assistant/chunk', text: chunk });
          options.onChunk?.(chunk);
        }
      : undefined,
    cacheBreakpoints: options.cacheBreakpoints,
    session,
    canFinish: () => {
      const gates = lastVerify?.gates;
      // 一次都没 verify 过：先说清下一步，别让它去猜"为什么不能收工"
      if (!gates) return { ok: false, reason: 'run verify first' };
      const verified =
        gates.G1?.status === 'pass' &&
        gates.G2?.status === 'pass' &&
        gates.G3?.status === 'pass' &&
        lastMissingMarkers.length === 0;
      const decision = decideFinish({
        verified,
        mutated,
        planItems: plan.items().length,
        openItems: plan.remaining().map((item) => item.title),
      });
      if (decision.openPlan) openPlanNote = decision.openPlan;
      return { ok: decision.ok, ...(decision.reason ? { reason: decision.reason } : {}) };
    },
    onSession: () => saveSession(),
    onToolResult: (tool, result) => {
      if (result.ok && (tool === 'write_file' || tool === 'edit_file' || tool === 'patch' || tool === 'compose' || tool === 'scaffold')) {
        mutated = true;
      }
      appendFileSync(
        join(options.outDir, '.gamedream', 'audit.jsonl'),
        `${JSON.stringify({ tool, ok: result.ok, at: new Date().toISOString() })}\n`,
        'utf8',
      );
      if ((tool === 'verify' || tool === 'playtest') && result.data) {
        lastVerify = result.data as VerifyReport;
        lastMissingMarkers = missingExpectedMarkers(context.outDir, options.expectedMarkers);
      }
    },
  });

  try {
    try {
      const result = await loop.run();
      actions = result.actions;
      steps = result.steps;
      finished = result.finished;
      stopReason = result.stopReason;
      usage = result.usage;
      budgetExceeded = result.budgetExceeded;
      if (budgetExceeded) {
        emitEvent({ type: 'run/budget', ...budgetExceeded });
      }
    } finally {
      mcp?.close();
    }

    const verify = await verifyCommand({
      projectDir: options.outDir,
      env,
      runner: options.runner,
      visual: options.visual,
    });
    const report: DevelopReport = {
      provider: provider.name,
      skill: options.skill,
      outDir: options.outDir,
      steps,
      actions,
      finished,
      ...(stopReason ? { reason: stopReason } : {}),
      missingMarkers: missingExpectedMarkers(options.outDir, options.expectedMarkers),
      mcpTools,
      sessionPath,
      resumed,
      forked,
      generation: session.generation,
      usage,
      pricing: { model: pricing.model, source: pricing.source, known: pricing.known },
      budgetExceeded,
      plan: plan.items(),
      verify,
    };
    emitEvent({ type: 'run/end', report });
    return report;
  } catch (error) {
    emitEvent({
      type: 'run/error',
      error: (error as Error).message,
    });
    throw error;
  }
}
