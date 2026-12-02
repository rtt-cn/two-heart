"use strict"

/* 鸽子扑克 (Two Heart) —— 两副牌红心大战变体，3-7 人
 *
 * 规则依据：各种项目文档/鸽子扑克.md（原作为"鸽子"）
 * 实现约定（原文模糊处的简化，详见 info/rules.html）：
 *   - 发牌：两副牌(104张) + 大王/小王各1 = 106 张；按人数去掉若干 2（7 人另去 ♣3、♦3 各 1），
 *     保证每人等量、保留恰好 1 张 ♣2（其持有者为起始玩家）。
 *     3人:102=34×3  4人:100=25×4  5人:100=20×5  6人:102=17×6  7人:98=14×7
 *   - 换牌：每盘发牌后所有玩家轮流选择 左传3/右传3/交叉3/不换，再轮流选 3 张牌，全部选定后同时交换。
 *   - 大小（"降级"体系）：单牌 > 对子 > 拖拉机(连对)；同类型比最大点数，同点先出为大。
 *     王视为最大的红心（跟♥时可跟，垫牌时也最大），大王 > 小王，王无分。
 *   - 跟牌：张数必须与首出相等；有同花色必须跟（同花色张数不少于 min(首出张数, 手牌同花色数)）。
 *   - 甩牌：多成分(单/对/拖拉机)组合打出；结算时若有人出的同花色牌含"更小的同类成分"则甩牌失败，
 *     甩牌者收回并强制打出最大的一张牌。
 *   - 全收：单盘得分 ≥ 50 → 本人 0 分，其余玩家各 +52 分。
 *   - 结束：任一玩家累计分 ≥ 目标分(默认200) → 游戏结束，累计最高分者（并列全输）输掉，其余玩家获胜。
 */

var states = {}
var game = null
var view = null

exports.scenarios = [ "Standard" ]

/* 创建游戏时固定 7 个座位（上限 7 人）；开始前服务器会把实际加入的
 * 角色列表写入 options.roles，本函数返回它作为本局角色。 */
exports.roles = function (scenario, options) {
	if (options && Array.isArray(options.roles) && options.roles.length >= 2)
		return options.roles
	return ["P1", "P2", "P3", "P4", "P5", "P6", "P7"]
}

/* 未满员时房主可手动开始游戏的下限 */
exports.min_players = 3

/* ---------- 基础常量与工具 ---------- */

const SUIT_CN = { S: "♠", H: "♥", D: "♦", C: "♣" }
const SUIT_IMG = { S: "Spade", H: "Heart", D: "Diamond", C: "Club" }
const RANK_IMG = { 2: "2", 3: "3", 4: "4", 5: "5", 6: "6", 7: "7", 8: "8", 9: "9", 10: "10", 11: "J", 12: "Q", 13: "K", 14: "A" }
const JOKER_BIG = 16   // 大王
const JOKER_SMALL = 15 // 小王
const TARGET_DEFAULT = 200
const SHOOTING_SCORE = 50
const FULL_SCORE = 52
const PASS_COUNT = 3

function player_count(options) {
	var n = options && options.players ? +options.players : 0
	if (!(n >= 3 && n <= 7)) n = 4
	return n
}

function role_list(n) {
	var roles = []
	for (var i = 1; i <= n; ++i)
		roles.push("P" + i)
	return roles
}

/* PRNG —— framework.js 同款 MLCG（可重现，种子存 game.seed） */
function random(range) {
	return (game.seed = game.seed * 200105 % 34359738337) % range
}

function shuffle(list) {
	var i, j, tmp
	for (i = list.length - 1; i > 0; --i) {
		j = random(i + 1)
		tmp = list[j]
		list[j] = list[i]
		list[i] = tmp
	}
}

function log(msg) {
	game.log.push(msg)
}

function push_undo() {
	var snap = {
		log_len: game.log.length,
		state: game.state,
		active: game.active,
		hands: JSON.parse(JSON.stringify(game.hands)),
		trick: game.trick.map(t => ({ p: t.p, cards: t.cards.slice() })),
		trick_suit: game.trick_suit,
		leader: game.leader,
		hearts_broken: game.hearts_broken,
		first_lead: game.first_lead,
		scores: Object.assign({}, game.scores),
		round_scores: Object.assign({}, game.round_scores),
		round: game.round,
		pass_choices: Object.assign({}, game.pass_choices),
		pass_cards: Object.assign({}, game.pass_cards),
		last_trick: game.last_trick,
		last_winner: game.last_winner,
		last_score: game.last_score,
	}
	game.undo.push(snap)
	if (game.undo.length > 20)
		game.undo.shift()
}

function pop_undo() {
	var snap = game.undo.pop()
	if (!snap) return
	game.log.length = snap.log_len
	game.state = snap.state
	game.active = snap.active
	game.hands = snap.hands
	game.trick = snap.trick
	game.trick_suit = snap.trick_suit
	game.leader = snap.leader
	game.hearts_broken = snap.hearts_broken
	game.first_lead = snap.first_lead
	game.scores = snap.scores
	game.round_scores = snap.round_scores
	game.round = snap.round
	game.pass_choices = snap.pass_choices
	game.pass_cards = snap.pass_cards
	game.last_trick = snap.last_trick
	game.last_winner = snap.last_winner
	game.last_score = snap.last_score
}

/* ---------- 牌 ---------- */

/* 牌编码 {s, r, d}：s=花色字符(S/H/D/C/J)，r=点数(2..14，王为15/16)，d=副(0/1，王恒0) */
function card_id(c) {
	return c.s + c.r + ":" + c.d
}

function build_deck() {
	var deck = []
	for (var si = 0; si < 4; ++si) {
		var s = "SHCD"[si]
		for (var r = 2; r <= 14; ++r)
			for (var d = 0; d < 2; ++d)
				deck.push({ s: s, r: r, d: d })
	}
	deck.push({ s: "J", r: JOKER_SMALL, d: 0 })
	deck.push({ s: "J", r: JOKER_BIG, d: 0 })
	return deck
}

/* 按人数去掉若干牌：每人等量且保留恰好 1 张 ♣2 */
function remove_cards(deck, n) {
	var remove = []
	function take(s, r) {
		for (var i = 0; i < deck.length; ++i)
			if (deck[i].s === s && deck[i].r === r) {
				remove.push(deck.splice(i, 1)[0])
				return
			}
	}
	if (n === 3 || n === 6) {
		take("C", 2); take("D", 2); take("S", 2); take("S", 2)
	} else if (n === 4 || n === 5) {
		take("C", 2); take("D", 2); take("S", 2); take("S", 2); take("H", 2); take("H", 2)
	} else { // n === 7
		take("C", 2); take("D", 2); take("S", 2); take("S", 2); take("H", 2); take("H", 2)
		take("C", 3); take("D", 3)
	}
}

function card_label(c) {
	if (c.s === "J")
		return c.r === JOKER_BIG ? "大王" : "小王"
	return SUIT_CN[c.s] + RANK_IMG[c.r]
}

function card_img(c) {
	if (c.s === "J")
		return "cards/" + (c.r === JOKER_BIG ? "JOKER-A" : "JOKER-B") + ".png"
	return "cards/" + SUIT_IMG[c.s] + RANK_IMG[c.r] + ".png"
}

/* 是否 ♥ 类（普通♥或王） */
function is_heart(c) {
	return c.s === "H" || c.s === "J"
}

/* ---------- 成分分解 ----------
 * 将同花色牌（无王）分解为成分：拖拉机(run) > 对子(pair) > 单(single)
 * 贪心：先取最长连续点数段(每组≥2张)为 run，其余两两成对，剩余为单。
 * 返回 { runs: [[cards...], ...], pairs: [[c1,c2],...], singles: [c,...] }
 */
function decompose(cards) {
	var groups = {}
	cards.forEach(function (c) {
		(groups[c.r] = groups[c.r] || []).push(c)
	})
	var ranks = Object.keys(groups).map(Number).sort(function (a, b) { return a - b })
	var consumed = {}
	var runs = []
	var i = 0
	while (i < ranks.length) {
		if (groups[ranks[i]].length >= 2) {
			var j = i
			while (j + 1 < ranks.length &&
			       ranks[j + 1] === ranks[j] + 1 &&
			       groups[ranks[j + 1]].length >= 2)
				++j
			if (j - i >= 1) {
				var run = []
				for (var k = i; k <= j; ++k) {
					run.push(groups[ranks[k]][0], groups[ranks[k]][1])
					consumed[card_id(groups[ranks[k]][0])] = true
					consumed[card_id(groups[ranks[k]][1])] = true
				}
				runs.push(run)
				i = j + 1
				continue
			}
		}
		++i
	}
	var pairs = []
	var singles = []
	var leftover = cards.filter(function (c) { return !consumed[card_id(c)] })
	var left_groups = {}
	leftover.forEach(function (c) {
		(left_groups[c.r] = left_groups[c.r] || []).push(c)
	})
	var left_ranks = Object.keys(left_groups).map(Number).sort(function (a, b) { return a - b })
	left_ranks.forEach(function (r) {
		var g = left_groups[r]
		for (var k = 0; k + 1 < g.length; k += 2)
			pairs.push([g[k], g[k + 1]])
		if (g.length % 2 === 1)
			singles.push(g[g.length - 1])
	})
	return { runs: runs, pairs: pairs, singles: singles }
}

/* 牌型的层级：单=3 > 对=2 > 拖拉机=1 */
function components_of(cards) {
	if (cards.length === 1)
		return { level: 3, max: cards[0].r }
	var dc = decompose(cards)
	if (dc.singles.length > 0)
		return { level: 3, max: Math.max.apply(null, dc.singles.map(c => c.r)) }
	if (dc.pairs.length > 0)
		return { level: 2, max: Math.max.apply(null, dc.pairs.map(p => p[0].r)) }
	if (dc.runs.length > 0)
		return { level: 1, max: Math.max.apply(null, dc.runs.map(run => run[run.length - 1].r)) }
	return { level: 0, max: 0 }
}

/* 首出牌的牌型名称与张数 */
function lead_shape(cards) {
	if (cards.length === 1)
		return { name: "单", count: 1, comps: null }
	var dc = decompose(cards)
	var comp_count = dc.runs.length + dc.pairs.length + dc.singles.length
	if (comp_count === 1) {
		if (dc.runs.length === 1)
			return { name: "拖拉机", count: cards.length, comps: null }
		if (dc.pairs.length === 1)
			return { name: "对子", count: 2, comps: null }
	}
	return { name: "甩牌", count: cards.length, comps: dc }
}

/* ---------- 发牌 ---------- */

function deal_new_round() {
	game.round += 1
	game.trick = []
	game.trick_suit = null
	game.leader = null
	game.last_trick = []
	game.last_winner = null
	game.last_score = null
	game.hearts_broken = false
	game.first_lead = true
	game.pass_choices = {}
	game.pass_cards = {}
	game.undo = []
	game.undo_request = null
	game.roles.forEach(function (p) {
		game.round_scores[p] = 0
	})
	var deck = build_deck()
	remove_cards(deck, game.roles.length)
	shuffle(deck)
	var n = game.roles.length
	var per = deck.length / n
	game.hands = {}
	game.roles.forEach(function (p, i) {
		game.hands[p] = deck.slice(i * per, (i + 1) * per)
	})
	// 起始玩家：持有 ♣2 者（发牌时保留了一张 ♣2，必然唯一）
	var starter = null
	game.roles.forEach(function (p) {
		if (!starter)
			for (var i = 0; i < game.hands[p].length; ++i)
				if (game.hands[p][i].s === "C" && game.hands[p][i].r === 2)
					starter = p
	})
	game.starter = starter
	game.active = starter
	game.state = "pass_dir"
	log("第 " + game.round + " 盘开始。每人 " + per + " 张牌。")
}

/* ---------- 状态：pass_dir / pass_cards ---------- */

const PASS_CN = { pass_left: "左传", pass_right: "右传", pass_cross: "交叉", pass_none: "不换" }

/* 首位玩家定方向后全桌统一：混用方向会破坏"每人寄出=收到 3 张"的双射，
 * 导致手牌数不均（曾实测出 P1 收 6 张、P3 收 0 张）。 */
function established_pass_dir() {
	for (var i = 0; i < game.roles.length; ++i)
		if (game.pass_choices[game.roles[i]] !== undefined)
			return game.pass_choices[game.roles[i]]
	return null
}

function pass_dir_prompt() {
	var fixed = established_pass_dir()
	if (fixed) {
		prompt("换牌方式已定为 " + PASS_CN[fixed] + "。")
		button(fixed)
	} else {
		prompt("请选择换牌方式。")
		button("pass_left")
		button("pass_right")
		button("pass_cross")
		button("pass_none")
	}
}

function pass_dir_action(choice, player) {
	if (game.pass_choices[player] !== undefined)
		throw new Error("already chose")
	var fixed = established_pass_dir()
	if (fixed && choice !== fixed)
		throw new Error("pass direction locked to " + fixed)
	if (!fixed)
		log(player + " 确定本盘换牌方式：" + PASS_CN[choice] + "。")
	game.pass_choices[player] = choice
	advance_pass_dir()
}

function advance_pass_dir() {
	var next = next_unset(game.pass_choices)
	if (next) {
		game.active = next
		game.state = "pass_dir"
		return
	}
	// 全部选完方向：进入传牌阶段（跳过选"不换"的玩家）
	var passer = next_pass_cards_player()
	if (passer) {
		log("换牌方式已确定，请各玩家选择要传出的 3 张牌。")
		game.state = "pass_cards"
		game.active = passer
	} else {
		// 所有玩家都选"不换"：跳过传牌阶段，直接开始出牌
		do_exchange()
	}
}

function next_pass_cards_player() {
	var start = game.roles.indexOf(game.active)
	for (var k = 1; k <= game.roles.length; ++k) {
		var p = game.roles[(start + k) % game.roles.length]
		if (game.pass_choices[p] !== "pass_none" && game.pass_cards[p] === undefined)
			return p
	}
	return null
}

function pass_cards_prompt() {
	prompt("请选择要传出的 " + PASS_COUNT + " 张牌。")
	button("pass_cards")
}

function pass_cards_action(ids, player) {
	if (game.pass_cards[player] !== undefined)
		throw new Error("already passed")
	var cards = parse_card_ids(ids)
	if (cards.length !== PASS_COUNT)
		throw new Error("must pass exactly " + PASS_COUNT + " cards")
	take_from_hand(player, cards)
	game.pass_cards[player] = cards
	var next = next_pass_cards_player()
	if (next) {
		game.active = next
		game.state = "pass_cards"
	} else {
		do_exchange()
	}
}

function do_exchange() {
	var n = game.roles.length
	// 先全部移出，再发放（交叉互换需要双方同时换）
	var outgoing = {}
	game.roles.forEach(function (p) {
		outgoing[p] = null
		var ch = game.pass_choices[p]
		if (ch === "pass_none") return
		var target = game.roles[(game.roles.indexOf(p) + (ch === "pass_left" ? 1 : ch === "pass_right" ? n - 1 : 2)) % n]
		outgoing[p] = { to: target, cards: game.pass_cards[p] }
	})
	game.roles.forEach(function (p) {
		if (outgoing[p])
			log(p + " 确认" + PASS_CN[game.pass_choices[p]] + "，传 " + outgoing[p].cards.length + " 张牌给 " + outgoing[p].to + "。")
	})
	game.roles.forEach(function (p) {
		if (!outgoing[p]) return
		game.hands[outgoing[p].to] = game.hands[outgoing[p].to].concat(outgoing[p].cards)
	})
	game.pass_cards = {}
	game.state = "lead"
	// 换牌后重新确定 ♣2 持有者为先手（♣2 可能在换牌中被传出）
	game.starter = find_club2()
	game.active = game.starter
	game.trick = []
	game.trick_suit = null
	log("换牌完成。" + game.starter + " 持有 ♣2，先出牌。")
}

/* 扫描当前持有 ♣2 的玩家（发牌时保留了一张 ♣2，必然唯一） */
function find_club2() {
	for (var i = 0; i < game.roles.length; ++i) {
		var p = game.roles[i]
		for (var j = 0; j < game.hands[p].length; ++j)
			if (game.hands[p][j].s === "C" && game.hands[p][j].r === 2)
				return p
	}
	return game.roles[0]
}

/* ---------- 状态：lead / follow ---------- */

function lead_prompt() {
	if (game.first_lead)
		prompt("你是起始玩家，请打出 ♣2。")
	else if (game.hearts_broken || hand_all_hearts(game.active))
		prompt("请出牌（单 / 对子 / 拖拉机 / 甩牌）。")
	else
		prompt("请出牌（不能先出 ♥，除非手牌全是 ♥）。")
	button("play_cards")
}

function hand_all_hearts(p) {
	return game.hands[p].every(is_heart)
}

function lead_action(ids, player) {
	var cards = parse_card_ids(ids)
	validate_lead(player, cards)
	push_undo()
	play_cards(player, cards)
}

function follow_prompt() {
	var m = Math.min(game.trick[0].cards.length, game.hands[game.active].length)
	var have = have_suit_cards(game.active)
	if (have)
		prompt("请跟牌（出 " + m + " 张）。")
	else
		prompt("你没有 " + SUIT_CN[game.trick_suit] + " 花色，请垫牌（出 " + m + " 张）。")
	button("play_cards")
}

function follow_action(ids, player) {
	var cards = parse_card_ids(ids)
	validate_follow(player, cards)
	push_undo()
	play_cards(player, cards)
}

function play_cards(player, cards) {
	game.hands[player] = game.hands[player].filter(function (c) {
		return !cards.some(function (x) { return card_id(x) === card_id(c) })
	})
	var shape = game.trick.length === 0 ? lead_shape(cards) : lead_shape(game.trick[0].cards)
	game.trick.push({ p: player, cards: cards })
	if (game.trick.length === 1) {
		game.leader = player
		game.trick_suit = cards[0].s === "J" ? "H" : cards[0].s
		log(player + " 打出 " + cards.map(card_label).join(" ") + (cards.length > 1 ? "（" + shape.name + "）" : "") + "。")
	} else {
		// 任何非首出的出牌含 ♥（含王）即视为"垫出 ♥"，打破 ♥ 禁令
		var hearts_played = cards.some(is_heart)
		if (hearts_played && game.trick.length >= 2)
			game.hearts_broken = true
		log(player + " 打出 " + cards.map(card_label).join(" ") + "。")
	}
	if (game.trick.length >= active_players_count()) {
		resolve_trick()
	} else {
		game.active = next_active_player(player)
		game.state = "follow"
	}
}

/* 还有手牌的玩家人数（每墩只需他们都出过牌即可结算） */
function active_players_count() {
	return game.roles.filter(function (p) { return game.hands[p].length > 0 }).length
}

/* 环上下一个还有手牌的玩家（跳过已出完牌的人） */
function next_active_player(p) {
	for (var k = 1; k <= game.roles.length; ++k) {
		var q = game.roles[(game.roles.indexOf(p) + k) % game.roles.length]
		if (game.hands[q].length > 0)
			return q
	}
	return p
}

/* 首出校验 */
function validate_lead(player, cards) {
	var hand = game.hands[player]
	if (cards.length < 1 || cards.length > hand.length)
		throw new Error("invalid cards")
	// 首墩首手必须单出 ♣2
	if (game.first_lead) {
		if (game.trick.length !== 0)
			throw new Error("not your lead")
		if (cards.length !== 1 || cards[0].s !== "C" || cards[0].r !== 2)
			throw new Error("first card must be the club 2")
		return
	}
	// 非王牌必须同花色；王视为 ♥
	var normal = cards.filter(function (c) { return c.s !== "J" })
	var suit = normal.length > 0 ? normal[0].s : "H"
	for (var i = 1; i < normal.length; ++i)
		if (normal[i].s !== suit)
			throw new Error("lead cards must share a suit")
	if (cards.some(function (c) { return c.s === "J" }) && suit !== "H")
		throw new Error("jokers count as hearts")
	// ♥ 禁令：红心未破禁时不能首出 ♥/王，除非手牌全是 ♥ 类
	if (!game.hearts_broken && cards.some(is_heart) && !hand_all_hearts(player))
		throw new Error("hearts are not broken")
	// 王只能单独打出
	var jokers = cards.filter(function (c) { return c.s === "J" })
	if (jokers.length > 0 && cards.length !== 1)
		throw new Error("a joker must be played alone")
}

/* 跟牌校验 */
function validate_follow(player, cards) {
	var hand = game.hands[player]
	var lead = game.trick[0]
	var m = Math.min(lead.cards.length, hand.length)
	if (cards.length !== m)
		throw new Error("must play " + m + " cards")
	// 王只能单独打出（与首出校验一致）。例外（否则会无合法出牌）：
	//   - 被迫打完整手牌（cards.length === hand.length）
	//   - 非王手牌不够凑足出牌张数（nonjoker_total < cards.length）
	//   - 同花色必须跟满，而王也算同花色（♥ 时）且非王同花色牌不够
	// 两个王同出仅在"被迫整手"或"同花色必须由两王补齐"时允许。
	var jokers = cards.filter(function (c) { return c.s === "J" })
	if (jokers.length > 0 && cards.length !== 1) {
		var suit = game.trick_suit
		var nonjoker_total = hand.length - hand.filter(function (c) { return c.s === "J" }).length
		var hand_suit_total = hand.filter(function (c) {
			return c.s === suit || (suit === "H" && c.s === "J")
		}).length
		var need_suit = Math.min(m, hand_suit_total)
		var nonjoker_suit_total = hand.filter(function (c) {
			return (c.s === suit || (suit === "H" && c.s === "J")) && c.s !== "J"
		}).length
		var forced = cards.length === hand.length ||
		             nonjoker_total < cards.length ||
		             need_suit > nonjoker_suit_total
		if (jokers.length > 1) {
			// 两个王同出：仅"被迫整手"或"同花色必须由两王补齐"时允许
			if (cards.length !== hand.length && need_suit - nonjoker_suit_total < 2)
				throw new Error("a joker must be played alone")
		} else if (!forced) {
			throw new Error("a joker must be played alone")
		}
	}
	// 有同花色必须跟（同花色张数 >= min(首出张数, 手牌同花色总数)）
	var suit = game.trick_suit
	var hand_suit_total = hand.filter(function (c) {
		return c.s === suit || (suit === "H" && c.s === "J")
	}).length
	if (hand_suit_total > 0) {
		var played_suit = cards.filter(function (c) {
			return c.s === suit || (suit === "H" && c.s === "J")
		})
		var need = Math.min(m, hand_suit_total)
		if (played_suit.length < need)
			throw new Error("must follow suit")
	}
}

/* 手牌中是否有可跟的同花色（用于提示） */
function have_suit_cards(p) {
	var suit = game.trick_suit
	return game.hands[p].some(function (c) {
		return c.s === suit || (suit === "H" && c.s === "J")
	})
}

/* ---------- 墩结算 ---------- */

function resolve_trick() {
	var lead = game.trick[0]
	var lead_cards = lead.cards
	var failed = null
	// 甩牌失败判定：他人出的同花色牌中含"更小的同类成分"
	if (lead_cards.length > 1 && lead_shape(lead_cards).comps) {
		var lead_comps = lead_shape(lead_cards).comps
		for (var i = 1; i < game.trick.length; ++i) {
			var t = game.trick[i]
			var main = t.cards.filter(function (c) {
				return c.s === game.trick_suit || c.s === "J"
			})
			if (main.length === 0) continue
			var dc = decompose(main.filter(function (c) { return c.s !== "J" }))
			if (challenge_found(lead_comps, dc)) {
				failed = t
				break
			}
		}
	}
	if (failed) {
		// 甩牌失败：甩牌者收回全部牌，强制打出其中最大的一张
		var winner_card = lead_cards.slice().sort(function (a, b) { return b.r - a.r })[0]
		var rest = lead_cards.filter(function (c) { return card_id(c) !== card_id(winner_card) })
		game.hands[lead.p] = game.hands[lead.p].concat(rest)
		lead.cards = [winner_card]
		log(failed.p + " 出示了更小的成分，" + lead.p + " 甩牌失败！收回并强制打出 " + card_label(winner_card) + "。")
	}
	// 赢家：主牌（同花色或王）中最高层级成分；层级相同比点数；同点先出为大
	var best = null
	var winner = null
	game.trick.forEach(function (t, ix) {
		var main = t.cards.filter(function (c) {
			return c.s === game.trick_suit || c.s === "J"
		})
		var jokers = main.filter(function (c) { return c.s === "J" })
		var normal = main.filter(function (c) { return c.s !== "J" })
		var level = 0
		var max = 0
		if (normal.length > 0) {
			var cp = components_of(normal)
			level = cp.level
			max = cp.max
		}
		if (jokers.length > 0) {
			// 王作为最大的♥：单牌层级、点数 15/16，压过一切普通牌
			var jmax = Math.max.apply(null, jokers.map(c => c.r))
			if (level < 3 || (level === 3 && jmax > max)) {
				level = 3
				max = jmax
			}
		}
		if (level === 0) return // 纯垫牌
		if (!best || level > best.level || (level === best.level && max > best.max)) {
			best = { level: level, max: max }
			winner = t.p
		}
	})
	// 记分
	var score = 0
	game.trick.forEach(function (t) {
		t.cards.forEach(function (c) {
			if (c.s === "H") score += 1
			else if (c.s === "S" && c.r === 12) score += 13
		})
	})
	game.round_scores[winner] += score
	game.last_trick = game.trick.map(function (t) {
		return { p: t.p, cards: t.cards.slice(), labels: t.cards.map(card_label) }
	})
	game.last_winner = winner
	game.last_score = score
	var logline = game.trick.map(function (t) {
		return t.p + " 出 " + t.cards.map(card_label).join(" ")
	}).join("；")
	log(logline + "。")
	log(winner + " 赢得本墩" + (score > 0 ? " " + score + " 分" : "（无分）") + "。")
	game.trick = []
	game.trick_suit = null
	if (game.first_lead)
		game.first_lead = false
	// 盘结束？
	if (game.roles.every(function (p) { return game.hands[p].length === 0 })) {
		end_round()
	} else {
		// 赢家先出（info/rules.html）；赢家已出完牌时顺延给下一位还有牌的玩家
		game.active = game.hands[winner].length > 0 ? winner : next_active_player(winner)
		game.state = "lead"
	}
}

/* 检查是否有人出的成分比甩牌的同类成分更小 */
function challenge_found(lead_comps, dc) {
	function smaller_than(list, val) {
		for (var i = 0; i < list.length; ++i)
			if (list[i] < val) return true
		return false
	}
	if (dc.singles.length > 0 && lead_comps.singles.length > 0) {
		var lmax = Math.max.apply(null, lead_comps.singles.map(c => c.r))
		var dmax = Math.max.apply(null, dc.singles.map(c => c.r))
		if (dmax < lmax) return true
	}
	if (dc.pairs.length > 0 && lead_comps.pairs.length > 0) {
		var lp = Math.max.apply(null, lead_comps.pairs.map(p => p[0].r))
		var dp = Math.max.apply(null, dc.pairs.map(p => p[0].r))
		if (dp < lp) return true
	}
	if (dc.runs.length > 0 && lead_comps.runs.length > 0) {
		var lr = Math.max.apply(null, lead_comps.runs.map(run => run[run.length - 1].r))
		var dr = Math.max.apply(null, dc.runs.map(run => run[run.length - 1].r))
		if (dr < lr) return true
	}
	return false
}

/* ---------- 盘结算 / 游戏结束 ---------- */

function end_round() {
	// 全收判定：单盘得分 ≥ 50 → 本人 0 分，其余每人 +52
	var shooter = null
	game.roles.forEach(function (p) {
		if (game.round_scores[p] >= SHOOTING_SCORE)
			shooter = p
	})
	game.roles.forEach(function (p) {
		if (shooter && p !== shooter)
			game.scores[p] += FULL_SCORE
		else if (!shooter)
			game.scores[p] += game.round_scores[p]
	})
	if (shooter) {
		log(game.round_scores[shooter] + " 分——" + shooter + " 全收！" + shooter + " 得 0 分，其余玩家各 +" + FULL_SCORE + " 分。")
	} else {
		log("本盘得分：" + game.roles.map(function (p) {
			return p + " " + game.round_scores[p]
		}).join("，") + "。")
	}
	log("当前总分：" + game.roles.map(function (p) {
		return p + " " + game.scores[p]
	}).join("，") + "。")
	// 结束判定：任一玩家累计分 ≥ 目标
	var target = game.options.target
	var max_score = Math.max.apply(null, game.roles.map(function (p) { return game.scores[p] }))
	if (max_score < target) {
		deal_new_round()
		return
	}
	var losers = game.roles.filter(function (p) { return game.scores[p] === max_score })
	var winners = game.roles.filter(function (p) { return game.scores[p] !== max_score })
	game.state = "game_over"
	game.active = "None"
	game.result = winners.join(", ")
	game.victory = "游戏结束！" + losers.join("、") + " 累计 " + max_score + " 分（达到目标 " + target + "），输掉比赛。" +
		(winners.length > 0 ? " " + winners.join("、") + " 获胜！" : "")
	log(game.victory)
}

/* ---------- 撤销 ---------- */

function request_undo(player) {
	game.undo_request = {
		by: player,
		accepts: {},
	}
	log(player + " 请求撤销上一手。")
}

function accept_undo_action(player) {
	if (!game.undo_request || game.undo_request.by === player)
		return
	game.undo_request.accepts[player] = true
	var all = game.roles.every(function (p) {
		return p === game.undo_request.by || game.undo_request.accepts[p]
	})
	if (all) {
		log("所有人同意撤销。")
		pop_undo()
		game.undo_request = null
	}
}

function reject_undo_action(player) {
	if (!game.undo_request || game.undo_request.by === player)
		return
	log(player + " 拒绝了撤销。")
	game.undo_request = null
}

/* ---------- 工具 ---------- */

function parse_card_ids(ids) {
	if (Array.isArray(ids)) ids = ids.join(",")   // 客户端按钮型动作只允许对象参数，数组在此归一
	if (typeof ids !== "string")
		throw new Error("bad cards argument")
	var list = ids.split(",")
	var cards = []
	var seen = {}
	list.forEach(function (id) {
		var m = /^([SHCDJ])(\d+):(\d)$/.exec(id.trim())
		if (!m) throw new Error("bad card id: " + id)
		var c = { s: m[1], r: +m[2], d: +m[3] }
		if (seen[card_id(c)]) throw new Error("duplicate card")
		seen[card_id(c)] = true
		cards.push(c)
	})
	return cards
}

function take_from_hand(player, cards) {
	var hand = game.hands[player]
	cards.forEach(function (c) {
		var ix = hand.findIndex(function (x) { return card_id(x) === card_id(c) })
		if (ix < 0) throw new Error("card not in hand")
		hand.splice(ix, 1)
	})
}

function next_role(p) {
	return game.roles[(game.roles.indexOf(p) + 1) % game.roles.length]
}

function next_unset(obj) {
	for (var i = 0; i < game.roles.length; ++i)
		if (obj[game.roles[i]] === undefined)
			return game.roles[i]
	return null
}

/* ---------- view 工具 ---------- */

function prompt(text) {
	view.prompt = text
}

function action(name, argument) {
	if (!(name in view.actions))
		view.actions[name] = []
	view.actions[name].push(argument)
}

function button(name) {
	view.actions[name] = 1
}

/* ---------- 状态表 ---------- */

states.pass_dir = {
	inactive: "正在选择换牌方式",
	prompt: pass_dir_prompt,
	pass_left: function (arg, player) { pass_dir_action("pass_left", player) },
	pass_right: function (arg, player) { pass_dir_action("pass_right", player) },
	pass_cross: function (arg, player) { pass_dir_action("pass_cross", player) },
	pass_none: function (arg, player) { pass_dir_action("pass_none", player) },
}

states.pass_cards = {
	inactive: "正在传牌",
	prompt: pass_cards_prompt,
	pass_cards: pass_cards_action,
}

states.lead = {
	inactive: "正在出牌",
	prompt: lead_prompt,
	play_cards: lead_action,
}

states.follow = {
	inactive: "正在出牌",
	prompt: follow_prompt,
	play_cards: follow_action,
}

states.game_over = {
	inactive: "游戏结束",
	prompt: function () {
		prompt(game.victory)
	},
}

/* ---------- 导出接口 ---------- */

exports.setup = function (seed, scenario, options) {
	var target = options && options.target ? +options.target : TARGET_DEFAULT
	if (!(target > 0)) target = TARGET_DEFAULT
	// 角色：优先用服务器写入的实际加入角色列表（房主手动开始时），
	// 否则按人数生成连续的 P1..Pn
	var roles = (options && Array.isArray(options.roles) && options.roles.length >= 2)
		? options.roles.slice()
		: role_list(player_count(options))
	if (roles.length < 3 || roles.length > 7)
		roles = role_list(Math.max(3, Math.min(7, roles.length)))
	game = {
		seed: seed,
		state: "pass_dir",
		log: [],
		undo: [],
		undo_request: null,
		active: null,
		roles: roles,
		options: { players: roles.length, target: target },
		round: 0,
		scores: {},
		round_scores: {},
		hands: {},
		pass_choices: {},
		pass_cards: {},
		trick: [],
		trick_suit: null,
		leader: null,
		hearts_broken: false,
		first_lead: true,
		starter: null,
		last_trick: [],
		last_winner: null,
		last_score: null,
		result: null,
		victory: null,
	}
	game.roles.forEach(function (p) {
		game.scores[p] = 0
		game.round_scores[p] = 0
	})
	deal_new_round()
	return game
}

exports.action = function (state, player, action, arg) {
	game = state
	if (game.state === "game_over")
		return game
	if (action === "undo") {
		if (game.undo_request || game.undo.length === 0)
			return game
		request_undo(player)
		return game
	}
	if (action === "accept_undo") {
		if (game.undo_request)
			accept_undo_action(player)
		return game
	}
	if (action === "reject_undo") {
		if (game.undo_request)
			reject_undo_action(player)
		return game
	}
	// 权限闸门：只有当前行动玩家可以走状态机（防越权出牌/传牌）
	if (game.active !== player) {
		log("[忽略] " + player + " 在非本方回合执行 " + action)
		return game
	}
	let S = states[game.state]
	if (S && action in S)
		S[action](arg, player)
	else
		log("[无效动作] " + action + " @ " + game.state)
	return game
}

exports.view = function (state, player) {
	game = state
	view = {
		log: game.log,
		prompt: null,
		active: game.active,
		state: game.state,
		roles: game.roles,
		round: game.round,
		scores: game.scores,
		round_scores: game.round_scores,
		target: game.options.target,
		hand: null,
		hand_counts: {},
		trick: game.trick.map(function (t) {
			return { p: t.p, cards: t.cards.map(c => ({ label: card_label(c), img: card_img(c) })) }
		}),
		trick_suit: game.trick_suit,
		leader: game.leader,
		hearts_broken: game.hearts_broken,
		first_lead: game.first_lead,
		starter: game.starter,
		last_trick: game.last_trick ? game.last_trick.map(function (t) {
			return { p: t.p, cards: t.cards.map(c => ({ label: card_label(c), img: card_img(c) })) }
		}) : [],
		last_winner: game.last_winner,
		last_score: game.last_score,
		pass_status: {},
		my_pass: player in game.pass_choices ? game.pass_choices[player] : null,
		actions: null,
	}
	if (game.roles.indexOf(player) >= 0)
		view.hand = game.hands[player].map(function (c) {
			return { id: card_id(c), s: c.s, r: c.r, label: card_label(c), img: card_img(c) }
		})
	game.roles.forEach(function (p) {
		view.hand_counts[p] = game.hands[p].length
		view.pass_status[p] = game.pass_choices[p] !== undefined
	})
	if (game.state === "game_over") {
		view.prompt = game.victory
	} else if (game.roles.indexOf(player) < 0) {
		view.prompt = "观察者"
	} else if (game.undo_request) {
		view.actions = {}
		if (game.undo_request.by === player)
			view.prompt = "等待其他玩家同意撤销..."
		else {
			view.prompt = game.undo_request.by + " 请求撤销上一手。"
			view.actions.accept_undo = 1
			view.actions.reject_undo = 1
		}
	} else if (game.active === player) {
		view.actions = {}
		states[game.state].prompt()
		if (game.undo.length > 0)
			view.actions.undo = 1
		else
			view.actions.undo = 0
	} else {
		view.prompt = "等待 " + game.active + " " + states[game.state].inactive + "。"
	}
	return view
}
