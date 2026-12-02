extends RefCounted
const RunState := preload("res://modules/system.survivor/src/run_state.gd")
## 敌人：每步移动、贴身伤害、受伤结算、最近目标、绘制。
##
## 掉落物只负责放进 state.gems，吸引与拾取是 LootSystem 的事——两件事分开以后，
## 改掉落规则不用碰伤害逻辑。

const CRAWLER_TEXTURE := preload("res://modules/system.survivor/assets/enemy_crawler.svg")
const BRUTE_TEXTURE := preload("res://modules/system.survivor/assets/enemy_brute.svg")
const BOSS_TEXTURE := preload("res://modules/system.survivor/assets/boss.svg")

## 贴身判定距离（玩家半径的量级）
const CONTACT_PADDING := 24.0
## Boss 掉半血时的强化幅度
const BOSS_ENRAGE_SPEED := 18.0
const BOSS_ENRAGE_DAMAGE := 8.0

## 每步：朝玩家移动，贴到了就持续掉血
static func tick(state: RunState, delta: float) -> void:
	for enemy in state.enemies:
		var position: Vector2 = enemy["pos"]
		var offset: Vector2 = state.player_pos - position
		var distance := offset.length()
		if distance > CONTACT_PADDING + float(enemy["radius"]):
			enemy["pos"] = position + offset.normalized() * float(enemy["speed"]) * delta
		else:
			state.player_hp -= float(enemy["damage"]) * delta

## 对第 index 个敌人造成伤害；打死了就结算掉落与计数。
static func damage(state: RunState, index: int, amount: int) -> void:
	if index < 0 or index >= state.enemies.size():
		return
	var enemy: Dictionary = state.enemies[index]
	if bool(enemy["boss"]):
		enemy["hp"] = int(enemy["hp"]) - amount
		if not state.boss_phase and int(enemy["hp"]) <= int(enemy["max_hp"]) / 2:
			state.boss_phase = true
			enemy["speed"] = float(enemy["speed"]) + BOSS_ENRAGE_SPEED
			enemy["damage"] = float(enemy["damage"]) + BOSS_ENRAGE_DAMAGE
			print("GAMEDREAM_BOSS_PHASE")
		if int(enemy["hp"]) > 0:
			return
	else:
		enemy["hp"] = int(enemy["hp"]) - amount
		if int(enemy["hp"]) > 0:
			return
	var death_pos: Vector2 = enemy["pos"]
	var boss := bool(enemy["boss"])
	var elite := bool(enemy.get("elite", false))
	state.enemies.remove_at(index)
	state.kills += 1
	state.coins += 5 if boss else (3 if elite else 1)
	if elite:
		state.elite_kills += 1
	# 掉落物交给 LootSystem 的 tick 去吸引/拾取
	state.gems.append({"pos": death_pos, "value": 5 if boss else (3 if elite else 1)})

## 离玩家最近的敌人下标，没有则 -1（武器索敌用）
static func nearest(state: RunState) -> int:
	var best := -1
	var best_distance := INF
	for i in range(state.enemies.size()):
		var position: Vector2 = state.enemies[i]["pos"]
		var distance := state.player_pos.distance_squared_to(position)
		if distance < best_distance:
			best = i
			best_distance = distance
	return best

static func draw(canvas: CanvasItem, state: RunState) -> void:
	for enemy in state.enemies:
		var position: Vector2 = enemy["pos"]
		var radius: float = enemy["radius"]
		var texture: Texture2D = CRAWLER_TEXTURE
		if bool(enemy["boss"]):
			texture = BOSS_TEXTURE
		elif String(enemy["type"]) == "brute":
			texture = BRUTE_TEXTURE
		canvas.draw_texture_rect(
			texture,
			Rect2(position - Vector2(radius * 1.35, radius * 1.35), Vector2(radius * 2.7, radius * 2.7)),
			false,
		)
		if bool(enemy["boss"]):
			canvas.draw_arc(position, radius + 8.0, 0.0, TAU, 32, Color(1.0, 0.4, 0.9), 3.0)
		elif bool(enemy.get("elite", false)):
			canvas.draw_arc(position, radius + 5.0, 0.0, TAU, 28, Color(1.0, 0.7, 0.2), 2.0)
