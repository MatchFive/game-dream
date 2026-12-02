extends RefCounted
const RunState := preload("res://modules/system.survivor/src/run_state.gd")
## 成长：经验、升级、武器进化、升级三选一。
##
## 三选一的界面文字通过 HudSystem 显示——成长系统不直接碰节点，只描述「该显示什么」。

const HudSystem := preload("res://modules/system.survivor/src/systems/hud_system.gd")

## 一次选择最多几个选项
const MAX_CHOICES := 3
## 选「回复生命」时恢复多少
const HEAL_AMOUNT := 45.0

## 加经验：可能连升多级，每级都要开一次三选一
static func gain_xp(state: RunState, amount: int) -> void:
	state.xp += amount
	while state.xp >= state.next_xp:
		state.xp -= state.next_xp
		state.player_level += 1
		state.next_xp = 6 + state.player_level * 3
		if not state.level_marker_printed:
			print("GAMEDREAM_SURVIVOR_LEVEL")
			state.level_marker_printed = true
		if state.player_level >= RunState.EVOLVE_LEVEL and not state.weapon_evolved:
			state.weapon_evolved = true
			state.weapon_damage += 1
			print("GAMEDREAM_EVOLUTION")
			print("SURVIVOR_EVOLUTION")
		open_choices(state)
		if state.choosing and state.autoplay:
			choose(state, 0)

static func open_choices(state: RunState) -> void:
	if state.choosing:
		return
	state.choices = []
	for weapon in state.weapons:
		var weapon_level: int = weapon["level"]
		if weapon_level < RunState.MAX_WEAPON_LEVEL:
			state.choices.append({"type": "weapon", "id": weapon["id"], "level": weapon_level})
	if state.choices.size() < MAX_CHOICES and state.player_hp < state.player_max_hp:
		state.choices.append({"type": "heal"})
	if state.choices.is_empty():
		state.choices.append({"type": "heal"})
	state.choices = state.choices.slice(0, MAX_CHOICES)
	state.choosing = true
	HudSystem.show_choices(state, choice_text(state))
	HudSystem.tick(state)
	if state.autoplay:
		choose(state, 0)

static func choice_text(state: RunState) -> String:
	var lines: Array = ["LEVEL UP — choose an upgrade", ""]
	for i in range(state.choices.size()):
		var choice: Dictionary = state.choices[i]
		if choice["type"] == "heal":
			lines.append("%d. Restore HP" % (i + 1))
		else:
			var weapon_id: String = choice["id"]
			var weapon_level: int = choice["level"]
			lines.append("%d. %s  Lv %d -> %d" % [i + 1, weapon_id.capitalize(), weapon_level + 1, weapon_level + 2])
	return "\n".join(lines)

## 三选一期间接管输入：按 1/2/3 选，autoplay 时自动选第一个
static func update_input(state: RunState) -> void:
	if state.autoplay:
		choose(state, 0)
		return
	for i in range(MAX_CHOICES):
		if Input.is_action_just_pressed("upgrade_%d" % (i + 1)):
			choose(state, i)
			return

static func choose(state: RunState, index: int) -> void:
	if not state.choosing or index < 0 or index >= state.choices.size():
		return
	var choice: Dictionary = state.choices[index]
	if choice["type"] == "heal":
		state.player_hp = minf(state.player_max_hp, state.player_hp + HEAL_AMOUNT)
	else:
		var weapon_id: String = choice["id"]
		for weapon in state.weapons:
			if weapon["id"] == weapon_id:
				weapon["level"] = int(weapon["level"]) + 1
				break
	state.choosing = false
	HudSystem.hide_choices(state)
	if not state.upgrade_marker_printed:
		print("GAMEDREAM_UPGRADE")
		state.upgrade_marker_printed = true
	HudSystem.tick(state)
	# 选择期间可能又攒够经验：补一次升级检查
	if state.xp >= state.next_xp:
		gain_xp(state, 0)
