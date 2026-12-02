extends RefCounted
const RunState := preload("res://modules/system.survivor/src/run_state.gd")
## 刷怪：出场节奏、敌人类型、精英、Boss。
##
## 只负责「往 state.enemies 里放东西」，不负责移动和伤害——那是 EnemySystem 的事。

const SPAWN_POINTS := [
	Vector2(60, 65),
	Vector2(480, 55),
	Vector2(900, 65),
	Vector2(60, 475),
	Vector2(480, 485),
	Vector2(900, 475),
	Vector2(250, 55),
	Vector2(710, 475),
]

## 一局最多同时存在多少敌人
const MAX_ALIVE := 42

## 每步：Boss 是否该出场 + 常规刷怪节奏
static func tick(state: RunState, delta: float) -> void:
	if state.elapsed >= RunState.BOSS_TIME and not state.boss_spawned:
		spawn_boss(state)
	if state.elapsed >= RunState.RUN_SECONDS:
		return
	state.spawn_timer -= delta
	if state.spawn_timer > 0.0:
		return
	if state.elapsed < 20.0:
		state.spawn_timer = 0.9
	elif state.elapsed < 35.0:
		state.spawn_timer = 0.65
	else:
		state.spawn_timer = 0.48
	if state.enemies.size() < MAX_ALIVE:
		spawn_enemy(state, pick_enemy_type(state))

static func pick_enemy_type(state: RunState) -> String:
	if state.elapsed < 17.0:
		return "crawler"
	if state.elapsed < 30.0:
		return "brute" if state.spawn_index % 3 == 0 else "crawler"
	return "brute" if state.spawn_index % 2 == 0 else "crawler"

static func spawn_enemy(state: RunState, type: String) -> void:
	var position: Vector2 = SPAWN_POINTS[state.spawn_index % SPAWN_POINTS.size()]
	var elite := state.spawn_index > 0 and state.spawn_index % RunState.ELITE_EVERY == 0
	state.spawn_index += 1
	var hp := 1
	var speed := 55.0
	var radius := 12.0
	var damage := 8.0
	var color := Color(0.95, 0.3, 0.35)
	match type:
		"brute":
			hp = 4
			speed = 36.0
			radius = 16.0
			damage = 12.0
			color = Color(0.8, 0.45, 0.2)
	if elite:
		hp += 2
		radius += 4.0
		color = Color(1.0, 0.7, 0.2)
		if not state.elite_marker_printed:
			state.elite_marker_printed = true
			print("GAMEDREAM_ELITE")
			print("SURVIVOR_ELITE")
	state.enemies.append({
		"pos": position,
		"hp": hp,
		"max_hp": hp,
		"speed": speed,
		"radius": radius,
		"damage": damage,
		"type": type,
		"elite": elite,
		"boss": false,
		"color": color,
	})

static func spawn_boss(state: RunState) -> void:
	state.boss_spawned = true
	state.enemies.append({
		"pos": Vector2(480, 90),
		"hp": 80,
		"max_hp": 80,
		"speed": 38.0,
		"radius": 28.0,
		"damage": 18.0,
		"type": "boss",
		"elite": false,
		"boss": true,
		"color": Color(0.7, 0.3, 0.95),
	})
	print("GAMEDREAM_BOSS")
