extends RefCounted
## 一局游戏的全部可变状态。
##
## 拆分前的 survivor.gd 是 536 行、26 个成员变量混在一起：改武器要看敌人逻辑，
## 加一个 HUD 字段要翻半个文件。现在状态集中在这里，各系统只读、只改自己那一段。
##
## 约定：
## - 系统都是 `static func`，状态只有这一份（不复制、不缓存）。
## - 新增功能时先问「这个字段属于哪个系统」，再决定放这里还是放系统的内部常量。
## - 只在状态下加字段、不在系统里加 `var`——否则又会长回一个隐形的 God object。

## ---- 场地与节奏 ----------------------------------------------------------
const ARENA := Rect2(40, 40, 880, 460)
const PLAYER_SPEED := 240.0
const PLAYER_MAX_HP := 180.0
const RUN_SECONDS := 60.0
const BOSS_TIME := 40.0
const MAX_WEAPON_LEVEL := 5
const ELITE_EVERY := 7
const EVOLVE_LEVEL := 3
const META_PATH := "user://survivor_meta.json"

## ---- 玩家 ----------------------------------------------------------------
var player_pos := Vector2(480, 280)
var player_hp := PLAYER_MAX_HP
var player_max_hp := PLAYER_MAX_HP
var player_level := 1
var xp := 0
var next_xp := 6
var weapon_damage := 1
var weapon_evolved := false

## ---- 局内资源 ------------------------------------------------------------
var coins := 0
var kills := 0
var elite_kills := 0
var elapsed := 0.0

## ---- 实体（谁生成谁维护） -------------------------------------------------
var enemies: Array = []
var gems: Array = []
var projectiles: Array = []
var pulses: Array = []
var weapons: Array = [
	{"id": "bolt", "level": 1, "timer": 0.0},
	{"id": "aura", "level": 0, "timer": 0.0},
	{"id": "nova", "level": 0, "timer": 0.0},
]

## ---- 刷怪 ----------------------------------------------------------------
var spawn_timer := 0.5
var spawn_index := 0
var boss_spawned := false
var boss_phase := false

## ---- 升级三选一 ----------------------------------------------------------
var choosing := false
var choices: Array = []

## ---- 跨局进度（读档会覆盖） ----------------------------------------------
var meta: Dictionary = {}

## ---- 标记去重（每个标记一局只打一次） ------------------------------------
var level_marker_printed := false
var upgrade_marker_printed := false
var elite_marker_printed := false

## ---- 流程 ----------------------------------------------------------------
var finished := false
var autoplay := false

## ---- UI 节点（HudSystem 创建，其它系统通过 HudSystem 使用） ----------------
var hud: Label
var choice_label: Label
