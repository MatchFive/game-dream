extends RefCounted
const RunState := preload("res://modules/system.survivor/src/run_state.gd")
## HUD：状态栏的构建与刷新、升级三选一的文本框。
##
## 别的系统不直接改 Label，只通过这里的 show_choices / hide_choices / tick 表达意图——
## 以后要把 Label 换成更复杂的界面，改这一个文件就够。

## 状态栏位置与选择框位置（原来散在 _build_hud 里）
const HUD_POSITION := Vector2(20, 20)
const CHOICE_POSITION := Vector2(300, 230)
const HUD_LAYER := 5

## 建一次，挂在宿主节点下
static func build(host: Node, state: RunState) -> void:
	var layer := CanvasLayer.new()
	layer.layer = HUD_LAYER
	host.add_child(layer)
	state.hud = Label.new()
	state.hud.position = HUD_POSITION
	layer.add_child(state.hud)
	state.choice_label = Label.new()
	state.choice_label.position = CHOICE_POSITION
	state.choice_label.visible = false
	layer.add_child(state.choice_label)
	tick(state)

## 刷新状态栏文字（每步调用，代价很小）
static func tick(state: RunState) -> void:
	if state.hud == null:
		return
	var weapon_text := ""
	for weapon in state.weapons:
		if int(weapon["level"]) > 0:
			weapon_text += " %s%d" % [String(weapon["id"]), int(weapon["level"])]
	state.hud.text = "Time %.1f/%.0f   Lv %d   HP %d/%d   XP %d/%d   Kills %d   Coins %d%s%s" % [
		minf(state.elapsed, RunState.RUN_SECONDS),
		RunState.RUN_SECONDS,
		state.player_level,
		maxi(0, int(state.player_hp)),
		int(state.player_max_hp),
		state.xp,
		state.next_xp,
		state.kills,
		state.coins,
		" EVOLVED" if state.weapon_evolved else "",
		weapon_text,
	]

static func show_choices(state: RunState, text: String) -> void:
	if state.choice_label == null:
		return
	state.choice_label.visible = true
	state.choice_label.text = text

static func hide_choices(state: RunState) -> void:
	if state.choice_label == null:
		return
	state.choice_label.visible = false
