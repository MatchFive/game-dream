extends Node2D
const RunState := preload("res://modules/system.survivor/src/run_state.gd")
## 生存关卡的编排器。
##
## 这里只做四件事：装配各系统、处理输入与移动、把绘制委托出去、判定开局与收尾。
## 具体规则都在 systems/ 下：刷怪 / 敌人 / 武器 / 掉落 / 成长 / HUD 各一个文件。
##
## 加新功能时先看该改哪个系统文件，别再往这个文件里堆——判断标准不是行数够不够短，
## 而是「这里有没有别的系统的规则」。装配写多长都行，塞进一条玩法规则就不行。

const SpawnSystem := preload("res://modules/system.survivor/src/systems/spawn_system.gd")
const EnemySystem := preload("res://modules/system.survivor/src/systems/enemy_system.gd")
const WeaponSystem := preload("res://modules/system.survivor/src/systems/weapon_system.gd")
const LootSystem := preload("res://modules/system.survivor/src/systems/loot_system.gd")
const GrowthSystem := preload("res://modules/system.survivor/src/systems/growth_system.gd")
const HudSystem := preload("res://modules/system.survivor/src/systems/hud_system.gd")

const PLAYER_TEXTURE := preload("res://modules/system.survivor/assets/player.svg")
## 开局先放几只，避免第一秒空场
const OPENING_ENEMIES := 8

var state := RunState.new()
var bgm: AudioStreamPlayer

func _ready() -> void:
	_load_meta()
	HudSystem.build(self, state)
	state.autoplay = DisplayServer.get_name() == "headless"
	if state.autoplay:
		Engine.time_scale = 6.0
	else:
		_start_bgm()
	for i in range(OPENING_ENEMIES):
		SpawnSystem.spawn_enemy(state, "crawler")
	print("GAMEDREAM_SURVIVOR_SPAWN")
	queue_redraw()

## 跨局进度：读档覆盖生命上限与武器伤害
func _load_meta() -> void:
	if FileAccess.file_exists(RunState.META_PATH):
		var file := FileAccess.open(RunState.META_PATH, FileAccess.READ)
		if file != null:
			var parsed = JSON.parse_string(file.get_as_text())
			if parsed is Dictionary:
				state.meta = parsed
	state.player_max_hp = RunState.PLAYER_MAX_HP + maxi(0, int(state.meta.get("max_hp", 0)))
	state.player_hp = state.player_max_hp
	state.weapon_damage = 1 + maxi(0, int(state.meta.get("damage", 0)))

func _save_meta(won: bool) -> void:
	state.meta["coins"] = int(state.meta.get("coins", 0)) + state.coins
	state.meta["runs"] = int(state.meta.get("runs", 0)) + 1
	state.meta["wins"] = int(state.meta.get("wins", 0)) + (1 if won else 0)
	var file := FileAccess.open(RunState.META_PATH, FileAccess.WRITE)
	if file == null:
		return
	file.store_string(JSON.stringify(state.meta))
	print("GAMEDREAM_META_SAVED")
	print("SURVIVOR_META_SAVED")

## 背景音乐：有资源才播，headless 下不播
func _start_bgm() -> void:
	var path := "res://modules/system.survivor/assets/bgm.mp3"
	if not ResourceLoader.exists(path):
		return
	var stream := load(path) as AudioStreamMP3
	if stream == null:
		return
	stream.loop = true
	bgm = AudioStreamPlayer.new()
	bgm.stream = stream
	bgm.volume_db = -12.0
	add_child(bgm)
	bgm.play()
	print("GAMEDREAM_BGM_OK")

func _process(delta: float) -> void:
	if state.finished:
		return
	if state.choosing:
		GrowthSystem.update_input(state)
		return
	if Input.is_action_just_pressed("restart"):
		get_tree().reload_current_scene()
		return
	_move_player(delta)
	state.elapsed += delta
	SpawnSystem.tick(state, delta)
	WeaponSystem.tick(state, delta)
	LootSystem.tick(state, delta)
	EnemySystem.tick(state, delta)
	HudSystem.tick(state)
	queue_redraw()
	if state.elapsed >= RunState.RUN_SECONDS:
		_finish(true)
	elif state.player_hp <= 0.0:
		_finish(false)

## 玩家移动：autoplay 时绕圈跑，否则读输入；都限制在场地内
func _move_player(delta: float) -> void:
	if state.autoplay:
		var angle := state.elapsed * 0.8
		var target := Vector2(480, 280) + Vector2(cos(angle) * 180.0, sin(angle) * 110.0)
		state.player_pos = state.player_pos.move_toward(target, RunState.PLAYER_SPEED * delta)
	else:
		var direction := Input.get_vector("move_left", "move_right", "move_up", "move_down")
		state.player_pos += direction * RunState.PLAYER_SPEED * delta
	state.player_pos.x = clampf(
		state.player_pos.x,
		RunState.ARENA.position.x + 22,
		RunState.ARENA.end.x - 22,
	)
	state.player_pos.y = clampf(
		state.player_pos.y,
		RunState.ARENA.position.y + 22,
		RunState.ARENA.end.y - 22,
	)

func _draw() -> void:
	draw_rect(Rect2(Vector2(-100, -100), Vector2(1200, 800)), Color(0.04, 0.05, 0.08))
	draw_rect(RunState.ARENA, Color(0.08, 0.1, 0.15))
	draw_rect(RunState.ARENA, Color(0.2, 0.28, 0.4), false, 3.0)
	_draw_bars()
	LootSystem.draw(self, state)
	EnemySystem.draw(self, state)
	WeaponSystem.draw(self, state)
	draw_texture_rect(
		PLAYER_TEXTURE,
		Rect2(state.player_pos - Vector2(22, 22), Vector2(44, 44)),
		false,
	)
	if state.choosing:
		draw_rect(Rect2(240, 150, 500, 250), Color(0.03, 0.04, 0.07, 0.92))
		draw_rect(Rect2(240, 150, 500, 250), Color(0.4, 0.65, 1.0), false, 2.0)

## 生命条与经验条（HUD 文字之外的图形部分）
func _draw_bars() -> void:
	draw_rect(Rect2(20, 48, 280, 10), Color(0.15, 0.18, 0.24))
	draw_rect(
		Rect2(20, 48, 280.0 * clampf(state.player_hp / state.player_max_hp, 0.0, 1.0), 10),
		Color(0.35, 0.85, 0.5),
	)
	draw_rect(Rect2(20, 64, 280, 8), Color(0.15, 0.18, 0.24))
	var xp_ratio := clampf(float(state.xp) / float(state.next_xp), 0.0, 1.0)
	draw_rect(Rect2(20, 64, 280.0 * xp_ratio, 8), Color(0.4, 0.65, 1.0))

func _finish(won: bool) -> void:
	if state.finished:
		return
	state.finished = true
	if won:
		print("GAMEDREAM_WIN")
	else:
		print("GAMEDREAM_LOSE")
	_save_meta(won)
	await get_tree().process_frame
	get_tree().quit(0 if won else 1)
