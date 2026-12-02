extends RefCounted
const RunState := preload("res://modules/system.survivor/src/run_state.gd")
## 掉落物：宝石的吸附、拾取与绘制。
##
## 生成在 EnemySystem.damage 里（死亡的一部分），这里只管「让宝石飞过来并被吃掉」。

const GrowthSystem := preload("res://modules/system.survivor/src/systems/growth_system.gd")
const GEM_TEXTURE := preload("res://modules/system.survivor/assets/gem.svg")

## 进入这个距离就开始被吸
const ATTRACT_RANGE := 150.0
## 吸附速度
const ATTRACT_SPEED := 260.0
## 判定拾取的距离
const PICKUP_RANGE := 28.0

static func tick(state: RunState, delta: float) -> void:
	for i in range(state.gems.size() - 1, -1, -1):
		var gem: Dictionary = state.gems[i]
		var position: Vector2 = gem["pos"]
		var offset := state.player_pos - position
		if offset.length() < ATTRACT_RANGE:
			gem["pos"] = position + offset.normalized() * ATTRACT_SPEED * delta
		if state.player_pos.distance_to(gem["pos"]) < PICKUP_RANGE:
			var value: int = gem["value"]
			state.gems.remove_at(i)
			GrowthSystem.gain_xp(state, value)

static func draw(canvas: CanvasItem, state: RunState) -> void:
	for gem in state.gems:
		var position: Vector2 = gem["pos"]
		canvas.draw_texture_rect(GEM_TEXTURE, Rect2(position - Vector2(10, 10), Vector2(20, 20)), false)
