extends RefCounted
const RunState := preload("res://modules/system.survivor/src/run_state.gd")
## 武器：三种武器的开火节奏、投射物与脉冲的推进、范围伤害。
##
## 武器只负责「打出什么」，命中结算交给 EnemySystem——所以加一种武器不用碰敌人代码。

const EnemySystem := preload("res://modules/system.survivor/src/systems/enemy_system.gd")

## 脉冲动画时长（秒），绘制时用它算扩散进度
const PULSE_LIFE := 0.22

## 每步：先按节奏开火，再推进已经打出去的东西
static func tick(state: RunState, delta: float) -> void:
	_fire_due_weapons(state, delta)
	_update_projectiles(state, delta)
	_update_pulses(state, delta)

static func _fire_due_weapons(state: RunState, delta: float) -> void:
	for weapon in state.weapons:
		var weapon_id: String = weapon["id"]
		var weapon_level: int = weapon["level"]
		if weapon_level <= 0:
			continue
		weapon["timer"] = float(weapon["timer"]) - delta
		if float(weapon["timer"]) > 0.0:
			continue
		match weapon_id:
			"bolt":
				_fire_bolt(state, weapon_level)
				weapon["timer"] = maxf(0.16, 0.38 - weapon_level * 0.03)
			"aura":
				_pulse(state, 70.0 + weapon_level * 9.0, 1 + weapon_level, Color(0.3, 0.9, 0.8))
				weapon["timer"] = maxf(0.45, 1.0 - weapon_level * 0.08)
			"nova":
				_pulse(state, 140.0 + weapon_level * 16.0, 2 + weapon_level, Color(0.9, 0.7, 0.25))
				weapon["timer"] = maxf(1.3, 2.3 - weapon_level * 0.15)

## 飞镖：朝最近的敌人发射一发直线投射物
static func _fire_bolt(state: RunState, weapon_level: int) -> void:
	var index := EnemySystem.nearest(state)
	if index < 0:
		return
	var target_pos: Vector2 = state.enemies[index]["pos"]
	var direction := (target_pos - state.player_pos).normalized()
	if direction == Vector2.ZERO:
		direction = Vector2.RIGHT
	state.projectiles.append({
		"pos": state.player_pos,
		"velocity": direction * 720.0,
		"damage": state.weapon_damage + weapon_level,
		"color": Color(1.0, 0.86, 0.3),
	})

## 脉冲：以玩家为中心的一次范围伤害 + 一圈扩散动画
static func _pulse(state: RunState, radius: float, damage: int, color: Color) -> void:
	state.pulses.append({"pos": state.player_pos, "radius": radius, "timer": PULSE_LIFE, "color": color})
	for i in range(state.enemies.size() - 1, -1, -1):
		var enemy_pos: Vector2 = state.enemies[i]["pos"]
		var enemy_radius: float = state.enemies[i]["radius"]
		if state.player_pos.distance_to(enemy_pos) <= radius + enemy_radius:
			EnemySystem.damage(state, i, damage)

static func _update_projectiles(state: RunState, delta: float) -> void:
	for i in range(state.projectiles.size() - 1, -1, -1):
		var projectile: Dictionary = state.projectiles[i]
		var position: Vector2 = projectile["pos"]
		position += projectile["velocity"] * delta
		projectile["pos"] = position
		if not RunState.ARENA.has_point(position):
			state.projectiles.remove_at(i)
			continue
		var hit := false
		for j in range(state.enemies.size() - 1, -1, -1):
			var enemy: Dictionary = state.enemies[j]
			var enemy_pos: Vector2 = enemy["pos"]
			var radius: float = enemy["radius"]
			if position.distance_to(enemy_pos) <= radius + 5.0:
				EnemySystem.damage(state, j, int(projectile["damage"]))
				state.projectiles.remove_at(i)
				hit = true
				break
		if hit:
			continue

static func _update_pulses(state: RunState, delta: float) -> void:
	for i in range(state.pulses.size() - 1, -1, -1):
		state.pulses[i]["timer"] = float(state.pulses[i]["timer"]) - delta
		if float(state.pulses[i]["timer"]) <= 0.0:
			state.pulses.remove_at(i)

static func draw(canvas: CanvasItem, state: RunState) -> void:
	for projectile in state.projectiles:
		canvas.draw_circle(projectile["pos"], 5.0, projectile["color"])
	for pulse in state.pulses:
		var progress := 1.0 - float(pulse["timer"]) / PULSE_LIFE
		canvas.draw_arc(pulse["pos"], float(pulse["radius"]) * progress, 0.0, TAU, 40, pulse["color"], 3.0)
