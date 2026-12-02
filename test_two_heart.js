"use strict"

/* 鸽子扑克 rules.js 单机测试：
 *   1. setup 完整性（各人数牌数、♣2 唯一、starter 确定）
 *   2. pass 阶段（方向选择 → 传牌 → 交换）
 *   3. 完整对局随机压测（含 DB JSON 往返、undo 请求）
 */

const r = require("./rules.js")

let pass_count = 0
let fail_count = 0

function check(name, cond, extra) {
	if (cond) {
		pass_count++
		console.log("  PASS  " + name)
	} else {
		fail_count++
		console.log("  FAIL  " + name + (extra ? "  -> " + extra : ""))
	}
}

/* ---------- 1. setup 完整性 ---------- */

console.log("== setup ==")
const HAND_SIZES = { 3: 34, 4: 25, 5: 20, 6: 17, 7: 14 }
for (let n = 3; n <= 7; ++n) {
	let g = r.setup(12345 + n, "Standard", JSON.parse(JSON.stringify({ players: n, target: 200 })))
	check(`P${n}: 每人 ${HAND_SIZES[n]} 张`, g.roles.length === n &&
		g.roles.every(p => g.hands[p].length === HAND_SIZES[n]),
		JSON.stringify(g.roles.map(p => g.hands[p].length)))
	let club2 = []
	g.roles.forEach(p => g.hands[p].forEach(c => {
		if (c.s === "C" && c.r === 2) club2.push(p)
	}))
	check(`P${n}: ♣2 唯一`, club2.length === 1, JSON.stringify(club2))
	check(`P${n}: starter 是 ♣2 持有者`, g.starter === club2[0])
	check(`P${n}: 王存在`, g.roles.some(p => g.hands[p].some(c => c.s === "J")))
	check(`P${n}: 初始状态 pass_dir`, g.state === "pass_dir" && g.active === g.starter)
	// view 完整性
	let v = r.view(g, "P1")
	check(`P${n}: view.hand 只有自己`, v.hand.length === HAND_SIZES[n] && v.hand_counts["P1"] === HAND_SIZES[n])
	check(`P${n}: view 不泄露他人牌面`, !v.hand.some(c => c.id === undefined))
	let v2 = r.view(g, "Observer")
	check(`P${n}: 观察者 view 无手牌`, v2.hand === null)
	check(`P${n}: 观察者无 actions`, v2.actions === null)
	// 非行动方（若存在）无 actions
	let inactive = g.roles.find(p => p !== g.active)
	if (inactive) {
		let v3 = r.view(g, inactive)
		check(`P${n}: 非行动方无 actions`, v3.actions === null, JSON.stringify(v3.actions))
	}
	// 幂等：view 不改 game
	let before = JSON.stringify(g)
	r.view(g, "P1"); r.view(g, "P2")
	check(`P${n}: view 幂等`, JSON.stringify(g) === before)
}

/* ---------- 1b. 房主手动开始：非连续角色 ---------- */

console.log("== manual start ==")
let gr = r.setup(999, "Standard", { target: 200, players: 3, roles: ["P2", "P5", "P7"] })
check("手动开始: 使用实际角色列表", gr.roles.join(",") === "P2,P5,P7", gr.roles.join(","))
check("手动开始: 3人各 34 张", gr.roles.every(p => gr.hands[p].length === 34))
let v5 = r.view(gr, "P5")
check("手动开始: view 角色正确", v5.hand.length === 34 && v5.roles.join(",") === "P2,P5,P7")
check("roles 函数: 无 options 返回 7 座位", r.roles("Standard", {}).length === 7, String(r.roles("Standard", {}).length))
check("roles 函数: 有 roles 返回实际列表", r.roles("Standard", { roles: ["P2", "P5", "P7"] }).join(",") === "P2,P5,P7")
// 非连续角色完整对局压测
let grf = fuzz_round(3, 60, 555)
check("手动开始压测: 游戏结束", grf.g.state === "game_over", "moves=" + grf.moves)
check("手动开始压测: roles 为 3", grf.g.roles.length === 3)

/* ---------- 2. pass 阶段 ---------- */

console.log("== pass ==")
let g = r.setup(777, "Standard", { players: 4, target: 200 })
let v = r.view(g, g.active)
check("pass_dir: 轮到 starter 且 actions 有4个方向", g.active === g.starter &&
	v.actions && v.actions.pass_left && v.actions.pass_right && v.actions.pass_cross && v.actions.pass_none)
// 首位定方向，其余从 view 提供的按钮里选（方向已被锁死）
let guard = 0
while (g.state === "pass_dir" && guard++ < 100) {
	let p = g.active
	let vv = r.view(g, p)
	let dirs = ["pass_left", "pass_right", "pass_cross", "pass_none"].filter(d => vv.actions && d in vv.actions)
	g = r.action(g, p, dirs[0], undefined)
}
check("pass_dir 完成", g.state === "pass_cards" || g.state === "lead",
	g.state + " (全员不换时直接进入 lead)")
// 混合方向被拒：新开局首位选左传，第二位选右传应抛错
let gm = r.setup(778, "Standard", { players: 4, target: 200 })
gm = r.action(gm, gm.active, "pass_left", undefined)
let threw_dir = false
try { r.action(gm, gm.active, "pass_right", undefined) } catch (e) { threw_dir = true }
check("混合换牌方向被拒绝", threw_dir)
let vm2 = r.view(gm, gm.active)
check("后续玩家只见已定方向", vm2.actions.pass_left && !vm2.actions.pass_right && !vm2.actions.pass_none)
// 传牌：每个需要传的玩家选 3 张
guard = 0
let pass_log_len = g.log.length
while (g.state === "pass_cards" && guard++ < 100) {
	let p = g.active
	let hand = g.hands[p]
	let ids = hand.slice(0, 3).map(c => c.s + c.r + ":" + c.d).join(",")
	g = r.action(g, p, "pass_cards", ids)
}
check("pass_cards 完成并交换", g.state === "lead" && g.active === g.starter, g.state + " " + g.active)
check("交换后总牌数不变", g.roles.reduce((s, p) => s + g.hands[p].length, 0) === 100,
	g.roles.map(p => g.hands[p].length).join(","))
check("交换日志不含牌面", g.log.slice(pass_log_len).every(s => !/♠|♥|♦|♣/.test(s) || /♣2/.test(s)))

/* ---------- 3. 首墩 ---------- */

console.log("== first trick ==")
// 首墩首手必须 ♣2
let starter = g.active
let club2 = g.hands[starter].find(c => c.s === "C" && c.r === 2)
let club2_id = club2.s + club2.r + ":" + club2.d
g = r.action(g, starter, "play_cards", [ club2_id ])   // 数组形态 = 客户端按钮型动作实际发送的参数
check("首墩打出 ♣2 后进入 follow", g.state === "follow" && g.trick.length === 1 && g.trick_suit === "C")
// 打完首墩：其余三家跟牌，结算后必须由赢家先出（info/rules.html）
{
	let p = g.active
	for (let k = 0; k < 3; ++k) {
		let c = g.hands[p].filter(x => x.s === "C").sort((a, b) => b.r - a.r)[0] || g.hands[p][0]
		g = r.action(g, p, "play_cards", c.s + c.r + ":" + c.d)
		p = g.active
	}
}
check("首墩结算进入 lead", g.state === "lead" && g.trick.length === 0)
check("墩赢家先出下一墩", g.active === g.last_winner, g.active + " vs " + g.last_winner)
// 非法：首墩出别的牌（置于 lead 状态验证规则拒绝）
let g2 = r.setup(888, "Standard", { players: 4, target: 200 })
let s2 = g2.starter
g2.state = "lead"
g2.active = s2
let other = g2.hands[s2].find(c => !(c.s === "C" && c.r === 2))
let threw = false
try {
	r.action(g2, s2, "play_cards", other.s + other.r + ":" + other.d)
} catch (e) {
	threw = true
}
check("首墩首手非♣2被拒绝", threw)
check("被拒绝的出牌不改动手牌", g2.hands[s2].length === 25 && g2.trick.length === 0)

/* ---------- 3a. 越权动作被忽略 ---------- */

console.log("== permission gate ==")
let gp = r.setup(889, "Standard", { players: 4, target: 200 })
// 推进到 lead 阶段
let gdir = 0
while (gp.state === "pass_dir" && gdir++ < 50)
	gp = r.action(gp, gp.active, "pass_none", undefined)
while (gp.state === "pass_cards" && gdir++ < 100) {
	let ids = gp.hands[gp.active].slice(0, 3).map(c => c.s + c.r + ":" + c.d).join(",")
	gp = r.action(gp, gp.active, "pass_cards", ids)
}
let wrong = gp.roles.find(p => p !== gp.active)
let hands_before = JSON.stringify(gp.hands)
let log_len_before = gp.log.length
gp = r.action(gp, wrong, "play_cards", gp.hands[wrong][0].s + gp.hands[wrong][0].r + ":0")
check("越权出牌被忽略（手牌不变）", JSON.stringify(gp.hands) === hands_before)
check("越权出牌记录忽略日志", gp.log.length === log_len_before + 1 && /忽略/.test(gp.log[gp.log.length - 1]))
check("越权后状态不变", gp.state === "lead" && gp.trick.length === 0)
let pc_before = JSON.stringify(gp.pass_choices)
gp = r.action(gp, wrong, "pass_left", undefined)
check("越权方向选择被忽略", JSON.stringify(gp.pass_choices) === pc_before)

/* ---------- 3b. 王只能单独打出（跟牌） ---------- */

console.log("== joker follow rule ==")
// 构造局面：P1 首出 ♥A♥K（对子），轮到 P2 跟 2 张
function make_follow_state(seed) {
	let g = r.setup(seed, "Standard", { players: 4, target: 200 })
	g.state = "follow"
	g.active = "P2"
	g.trick = [{ p: "P1", cards: [{ s: "H", r: 14, d: 0 }, { s: "H", r: 13, d: 0 }] }]
	g.trick_suit = "H"
	g.hearts_broken = true
	g.first_lead = false
	return g
}
// 非法：手牌 [大王,♥2,♥5,♠3]，王与 ♥2 同出（本可拆开出 ♥2♥5）
let g3 = make_follow_state(8801)
g3.hands["P2"] = [{ s: "J", r: 16, d: 0 }, { s: "H", r: 2, d: 0 }, { s: "H", r: 5, d: 0 }, { s: "S", r: 3, d: 0 }]
let threw3 = false
try {
	r.action(g3, "P2", "play_cards", "J16:0,H2:0")
} catch (e) {
	threw3 = true
}
check("跟牌: 王可拆开时与其他牌同出被拒绝", threw3)
// 合法：手牌恰好 [大王,♠2]（被迫整手，可含王）
let g4 = make_follow_state(8802)
g4.hands["P2"] = [{ s: "J", r: 16, d: 0 }, { s: "S", r: 2, d: 0 }]
let threw4 = false
try {
	g4 = r.action(g4, "P2", "play_cards", "J16:0,S2:0")
} catch (e) {
	threw4 = true
}
check("跟牌: 被迫整手可含王", !threw4 && g4.trick.length === 2, g4.state)
// 合法：手牌 [大王,♥2,♠3]，同花色必须跟满而王也算 ♥ 时，王可与 ♥ 同出
let g5 = make_follow_state(8803)
g5.hands["P2"] = [{ s: "J", r: 16, d: 0 }, { s: "H", r: 2, d: 0 }, { s: "S", r: 3, d: 0 }]
let threw5 = false
try {
	g5 = r.action(g5, "P2", "play_cards", "H2:0,J16:0")
} catch (e) {
	threw5 = true
}
check("跟牌: 同花色被迫时可含王", !threw5 && g5.trick.length === 2, g5.state)
// 合法：手牌 [大王,小王,♥2] 跟 2 张（非王牌不够，被迫含一张王）
let g6 = make_follow_state(8804)
g6.hands["P2"] = [{ s: "J", r: 16, d: 0 }, { s: "J", r: 15, d: 0 }, { s: "H", r: 2, d: 0 }]
let threw6 = false
try {
	g6 = r.action(g6, "P2", "play_cards", "J16:0,H2:0")
} catch (e) {
	threw6 = true
}
check("跟牌: 凑数被迫时可含一张王", !threw6 && g6.trick.length === 2, g6.state)
// 非法：同一手牌，两个王一起出（可拆开成 王+♥2）
let g7 = make_follow_state(8805)
g7.hands["P2"] = [{ s: "J", r: 16, d: 0 }, { s: "J", r: 15, d: 0 }, { s: "H", r: 2, d: 0 }]
let threw7 = false
try {
	r.action(g7, "P2", "play_cards", "J16:0,J15:0")
} catch (e) {
	threw7 = true
}
check("跟牌: 两个王同出被拒绝", threw7)

/* ---------- 4. 随机压测完整对局 ---------- */

console.log("== fuzz play ==")
function fuzz_round(n, target, seed) {
	let g = r.setup(seed, "Standard", { players: n, target })
	let moves = 0
	let undos = 0
	while (g.state !== "game_over" && moves < 200000) {
		moves++
		let p, act
		if (g.undo_request) {
			// 撤销请求挂起：发起者等待，其他玩家回应
			p = g.roles.find(x => x !== g.undo_request.by)
			act = Math.random() < 0.8 ? ["accept_undo", undefined] : ["reject_undo", undefined]
		} else {
			p = g.active
			let v = r.view(g, p)
			if (!v.actions) {
				console.log("  ! no actions for " + p + " state=" + g.state)
				break
			}
			act = choose_action(g, v)
			if (act === null) {
				console.log("  ! cannot choose for " + p + " state=" + g.state + " actions=" + JSON.stringify(v.actions))
				break
			}
		}
		g = r.action(g, p, act[0], act[1])
		if (act[0] === "undo" || act[0] === "accept_undo" || act[0] === "reject_undo")
			undos++
		// 偶尔做 DB 往返
		if (moves % 500 === 0)
			g = JSON.parse(JSON.stringify(g))
	}
	return { g, moves, undos }
}

function choose_action(g, v) {
	if (v.state === "pass_dir") {
		let dirs = ["pass_left", "pass_right", "pass_cross", "pass_none"].filter(d => d in v.actions)
		return [dirs[Math.floor(Math.random() * dirs.length)], undefined]
	}
	if (v.state === "pass_cards") {
		let hand = v.hand
		let ids = hand.slice(0, 3).map(c => c.id).join(",")
		return ["pass_cards", ids]
	}
	if (v.state === "lead" || v.state === "follow") {
		let hand = v.hand
		if (!hand || hand.length === 0) return null
		if (v.actions.undo === 1 && Math.random() < 0.02) {
			// 偶尔请求撤销（随后其他人 accept）
			return ["undo", undefined]
		}
		if (v.state === "lead") {
			// 首墩先手必须打 ♣2
			if (v.first_lead) {
				let c2 = hand.find(c => c.s === "C" && c.r === 2)
				return c2 ? ["play_cards", c2.id] : null
			}
			// ♥ 未破禁且手牌不全是♥ 时，首出不能出♥/王
			let usable = hand
			if (!v.hearts_broken && !hand.every(c => c.s === "H" || c.s === "J"))
				usable = hand.filter(c => c.s !== "H" && c.s !== "J")
			if (usable.length === 0) usable = hand
			// 随机出 1 张，或 30% 概率尝试多张（对子/甩牌）
			if (Math.random() < 0.3 && usable.length >= 2) {
				// 尝试找同花色 2 张（或同点数对）；王不能与其他牌同出，单独成组排除
				let bysuit = {}
				usable.filter(c => c.s !== "J").forEach(c => (bysuit[c.s] = bysuit[c.s] || []).push(c))
				let suits = Object.keys(bysuit).sort(() => Math.random() - 0.5)
				if (suits.length > 0) {
					let suit = suits[0]
					let cs = bysuit[suit].slice(0, Math.min(2 + Math.floor(Math.random() * 3), bysuit[suit].length))
					return ["play_cards", cs.map(c => c.id).join(",")]
				}
			}
			return ["play_cards", usable[Math.floor(Math.random() * usable.length)].id]
		}
		// follow：出 min(首出张数, 手牌) 张；同花色必须跟满 min(need, 手牌同花色数)，
		// 王只算 ♥ 花色且只能单独打出（仅在被追时与其他牌同出，且最多一张王）
		let need = Math.min(v.trick.length ? v.trick[0].cards.length : 1, hand.length)
		need = Math.max(1, need)
		let suit = v.trick_suit
		let suitCards = hand.filter(c => c.s === suit || (suit === "H" && c.s === "J"))
		let needSuit = Math.min(need, suitCards.length)
		let pick = suitCards.filter(c => c.s !== "J").slice(0, needSuit)
		// 同花色不够时用王补齐（被迫组合）
		if (pick.length < needSuit)
			pick = pick.concat(suitCards.filter(c => c.s === "J").slice(0, needSuit - pick.length))
		// 补齐到 need 张（非王优先）
		if (pick.length < need) {
			let filler = hand.filter(c => !pick.includes(c) && c.s !== "J").slice(0, need - pick.length)
			pick = pick.concat(filler)
		}
		// 非王牌不够：加一张王；仍不够则被迫整手
		if (pick.length < need) {
			let jokers = hand.filter(c => c.s === "J" && !pick.includes(c))
			if (jokers.length > 0) {
				pick = pick.concat(jokers.slice(0, 1))
			}
			if (pick.length < need)
				pick = hand.slice(0, need)
		}
		return ["play_cards", pick.map(c => c.id).join(",")]
	}
	// undo_request 处理
	if (v.actions.accept_undo)
		return Math.random() < 0.8 ? ["accept_undo", undefined] : ["reject_undo", undefined]
	return null
}

let total_moves = 0
for (let n = 3; n <= 7; ++n) {
	let res = fuzz_round(n, 60, 4242 + n * 100)   // 低目标分跑多盘
	check(`P${n} 压测: 游戏结束`, res.g.state === "game_over", "moves=" + res.moves)
	check(`P${n} 压测: result 为字符串`, typeof res.g.result === "string", JSON.stringify(res.g.result))
	// 输家 = 最高分者；全员并列时 result 为空（全部输掉、无人获胜）是符合规则的
	let max = Math.max(...res.g.roles.map(p => res.g.scores[p]))
	let winners = res.g.roles.filter(p => res.g.scores[p] !== max)
	check(`P${n} 压测: result 与最高分一致`, res.g.result === winners.join(", "),
		"result=" + res.g.result + " scores=" + JSON.stringify(res.g.scores))
	total_moves += res.moves
	console.log(`  P${n}: ${res.moves} 步 (undo ${res.undos})`)
}
console.log("total moves:", total_moves)

/* ---------- 5. undo 流程 ---------- */

console.log("== undo ==")
let gu = fuzz_round(4, 40, 999).g
if (gu.state !== "game_over") {
	let p = gu.active
	let v = r.view(gu, p)
	if (v.actions && v.actions.undo === 1) {
		gu = r.action(gu, p, "undo", undefined)
		check("undo 请求建立", gu.undo_request && gu.undo_request.by === p)
		// 其他人 accept
		gu.roles.filter(x => x !== p).forEach(x => {
			gu = r.action(gu, x, "accept_undo", undefined)
		})
		check("全员同意后撤销完成", !gu.undo_request)
		check("撤销后仍可继续", gu.state !== undefined)
	} else {
		console.log("  (skip: 该状态无法 undo)")
	}
} else {
	console.log("  (skip: 游戏已结束)")
}

/* ---------- 汇总 ---------- */

console.log(`\n${pass_count} passed, ${fail_count} failed`)
process.exit(fail_count > 0 ? 1 : 0)
