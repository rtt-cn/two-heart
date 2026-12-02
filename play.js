"use strict"
/* global view, player, roles, params, send_action, action_button, send_message, game_cookie, update_map_size */

/* 鸽子扑克 客户端
 * 手牌：底部横排（自动收缩间距以铺满桌面），点选多张后用"打出选中/确认传牌"发送
 * 桌面：中央显示当前墩各家出牌，顶部显示上一墩结果
 * 可用性一律由 view.actions 驱动，前端不复制规则判断
 * 移动端（≤800px）：画布切 640x480（与 play.css 媒体查询同步），牌多时手牌换两行
 */

var selected = []

/* 手牌布局常量（与 play.css 的 --cw/--ov 对应） */
const TABLE_INNER_W = 1140
const MOBILE_MAP_W = 640
const MOBILE_MAP_H = 480
const MOBILE_HAND_W = 600
const TOUCH_MIN_VIS = 40 /* 触控条宽：画布 40px ≈ 实机 24px，配合按压反馈 */
const CARD_MAX_W = 84
const CARD_MIN_W = 46

function is_mobile_map() {
	return innerWidth <= 800
}

/* 通知框架画布逻辑尺寸（client.js 用它算 fit 缩放） */
function apply_map_size() {
	if (typeof update_map_size === "function")
		update_map_size(is_mobile_map() ? MOBILE_MAP_W : 1180, is_mobile_map() ? MOBILE_MAP_H : 720)
}

const SUIT_ORDER = { S: 0, H: 1, D: 2, C: 3, J: 4 }
const SUIT_SYM = { S: "♠", H: "♥", D: "♦", C: "♣", J: "王" }
const PASS_NAME = { pass_left: "左传", pass_right: "右传", pass_cross: "交叉", pass_none: "不换" }

/* ---------- 生命周期 ---------- */

function on_init() {
	apply_map_size()
	let handDiv = document.getElementById("hand")
	// 事件委托：一次绑定，覆盖全部手牌
	handDiv.addEventListener("click", function (evt) {
		let img = evt.target.closest("img.card")
		if (img && img.dataset.cid)
			toggle_select(img.dataset.cid)
	})
	handDiv.addEventListener("mouseover", function (evt) {
		let img = evt.target.closest("img.card")
		if (img) show_status(img.dataset.label + (img.title_extra || ""))
	})
	handDiv.addEventListener("mouseout", function (evt) {
		if (evt.target.closest("img.card"))
			show_status(selected.length ? selection_error() || "" : "", true)
	})
	window.addEventListener("resize", function () {
		apply_map_size()
		if (view) on_update()
	})
}

function on_update() {
	if (!view) return
	try {
		update_role_cards()
		update_turn_info()
		render_hand()
		render_trick()
		render_last()
		render_actions()
	} catch (err) {
		console.error(err)
		let el = document.getElementById("turn_info")
		if (el) el.textContent = "渲染错误: " + err
	}
}

/* ---------- 侧栏角色卡 ---------- */

/* 注意：client.js 的角色元素 id 是 role_<名字>，roles[名字] 持有元素引用；
 * 函数名不能叫 update_roles —— 会覆盖 client.js 的全局同名函数，
 * 导致回合高亮(.active class)失效（历史 bug）。 */

function update_role_cards() {
	if (typeof roles === "undefined" || !roles) return
	for (let r of view.roles) {
		let ro = roles[r]
		if (!ro || !ro.element) continue
		let stat = ro.element.querySelector(".role_stat")
		if (stat) {
			let parts = [view.scores[r] + "分"]
			if (view.round_scores && view.round_scores[r])
				parts.push("本盘+" + view.round_scores[r])
			parts.push((view.hand_counts[r] || 0) + "张")
			stat.textContent = parts.join(" ")
		}
		let info = ro.element.querySelector(".role_info")
		if (info) {
			let marks = []
			if (view.state === "game_over") {
				let max = Math.max.apply(null, view.roles.map(p => view.scores[p]))
				if (view.scores[r] === max) marks.push("出局")
			} else {
				if (view.starter === r) marks.push("♣2")
				if (view.active === r) marks.push("行动中")
				if (view.last_winner === r) marks.push("上墩赢")
				if (view.pass_status && view.pass_status[r]) marks.push("已选换牌")
			}
			info.textContent = marks.join(" ")
		}
	}
}

function update_turn_info() {
	let el = document.getElementById("turn_info")
	if (!el) return
	let lines = []
	lines.push("第 " + view.round + " 盘 · 目标 " + view.target + " 分")
	if (view.state === "game_over")
		lines.push("游戏结束")
	else if (view.hearts_broken)
		lines.push("♥ 已破禁")
	else
		lines.push("♥ 未破禁")
	if (view.trick_suit)
		lines.push("本墩花色：" + SUIT_SYM[view.trick_suit])
	if (view.my_pass && PASS_NAME[view.my_pass])
		lines.push("你的换牌选择：" + PASS_NAME[view.my_pass])
	el.textContent = lines.join("\n")
}

/* ---------- 手牌 ---------- */

function cmp_cards(a, b) {
	if (SUIT_ORDER[a.s] !== SUIT_ORDER[b.s])
		return SUIT_ORDER[a.s] - SUIT_ORDER[b.s]
	return b.r - a.r
}

/* 单行铺开：能放 84px 就 84px，牌多时按比例收缩，保证全部可见可点。
 * min_vis：触控时每张牌至少露出的可点条宽（画布坐标）。 */
function fit_hand(n, avail, min_vis) {
	if (n <= 1)
		return { w: CARD_MAX_W, vis: CARD_MAX_W }
	let vis = (avail - CARD_MAX_W) / (n - 1)
	let w = CARD_MAX_W
	if (vis < w * 0.45) {
		w = Math.max(CARD_MIN_W, Math.round(avail / (1 + 0.45 * (n - 1))))
		vis = (avail - w) / (n - 1)
	}
	if (min_vis && vis < min_vis) {
		w = Math.max(CARD_MIN_W, Math.min(w, avail - min_vis * (n - 1)))
		vis = (avail - w) / (n - 1)
	}
	return { w: Math.round(w), vis: Math.max(6, Math.min(Math.floor(vis), w)) }
}

function render_hand() {
	let handDiv = document.getElementById("hand")
	handDiv.replaceChildren()
	if (!view.hand) {
		let hint = document.createElement("div")
		hint.className = "hand_hint"
		hint.textContent = "（观察者视角 · 看不到任何手牌）"
		handDiv.appendChild(hint)
		return
	}
	let cards = view.hand.slice().sort(cmp_cards)
	selected = selected.filter(id => cards.some(c => c.id === id))

	let mob = is_mobile_map()
	let f = mob && cards.length > 14
		? fit_hand(Math.ceil(cards.length / 2), MOBILE_HAND_W, TOUCH_MIN_VIS)
		: fit_hand(cards.length, mob ? MOBILE_HAND_W : TABLE_INNER_W, mob ? TOUCH_MIN_VIS : 0)
	handDiv.style.setProperty("--cw", f.w + "px")
	handDiv.style.setProperty("--ch", Math.round(f.w * 1.4) + "px")
	handDiv.style.setProperty("--ov", "-" + (f.w - f.vis) + "px")

	let can_select = selection_mode()
	let hint_info = lead_hint(cards)
	cards.forEach(c => {
		let img = document.createElement("img")
		img.src = c.img
		img.draggable = false
		img.dataset.cid = c.id
		img.dataset.label = c.label
		img.className = "card" + (selected.indexOf(c.id) >= 0 ? " selected" : "")
		if (!can_select) img.classList.add("locked")
		if (hint_info === "club2" && c.s === "C" && c.r === 2) img.classList.add("must")
		if (hint_info === "noheart" && (c.s === "H" || c.s === "J")) img.classList.add("risky")
		if (hint_info === "follow" && is_follow_suit(c)) img.classList.add("match")
		handDiv.appendChild(img)
	})
}

/* 纯展示提示，合法性仍由服务端裁决 */
function lead_hint(cards) {
	if (!view.actions) return null
	if (view.state === "lead" && view.first_lead && view.starter === player) return "club2"
	if (view.state === "lead" && !view.hearts_broken &&
		cards.some(c => c.s !== "H" && c.s !== "J")) return "noheart"
	if (view.state === "follow" && view.trick_suit) return "follow"
	return null
}

function is_follow_suit(c) {
	let suit = view.trick_suit
	return c.s === suit || (suit === "H" && c.s === "J")
}

function selection_mode() {
	return !!(view.actions &&
		("play_cards" in view.actions || "pass_cards" in view.actions))
}

/* ---------- 客户端预校验 ----------
 * 镜像 rules.js 的首出/跟牌约束。服务端抛错时不回发状态（game_cookie 已
 * 前移），界面会卡到刷新，所以非法选择必须在客户端被拦住。
 * 返回 null = 可发送；返回字符串 = 禁用按钮并在状态栏显示原因。 */

function is_heart(c) {
	return c.s === "H" || c.s === "J"
}

function selection_error() {
	if (!selection_mode()) return null
	if ("pass_cards" in view.actions)
		return selected.length === 3 ? null : "传牌需恰好选择 3 张"
	if (selected.length === 0)
		return "请先点选手牌"
	let cards = view.hand.filter(c => selected.includes(c.id))
	let hand = view.hand
	if (view.state === "lead") {
		if (view.first_lead)
			return cards.length === 1 && cards[0].s === "C" && cards[0].r === 2
				? null : "首墩第一张必须打 ♣2"
		let jokers = cards.filter(c => c.s === "J")
		if (jokers.length && cards.length !== 1)
			return "王只能单独打出"
		let normal = cards.filter(c => c.s !== "J")
		let suit = normal.length ? normal[0].s : "H"
		if (normal.some(c => c.s !== suit))
			return "首出必须同一花色（王算红心）"
		if (jokers.length && suit !== "H")
			return "王只能当红心打出"
		if (!view.hearts_broken && cards.some(is_heart) && !hand.every(is_heart))
			return "♥ 尚未破禁，不能首出红心"
		return null
	}
	if (view.state === "follow") {
		let lead = view.trick[0]
		if (!lead) return null
		let m = Math.min(lead.cards.length, hand.length)
		if (cards.length !== m)
			return "必须出 " + m + " 张"
		let suit = view.trick_suit
		let in_suit = c => c.s === suit || (suit === "H" && c.s === "J")
		let jokers = cards.filter(c => c.s === "J")
		if (jokers.length && cards.length !== 1) {
			let nonjoker_total = hand.length - hand.filter(c => c.s === "J").length
			let hand_suit_total = hand.filter(in_suit).length
			let need_suit = Math.min(m, hand_suit_total)
			let nonjoker_suit_total = hand.filter(c => in_suit(c) && c.s !== "J").length
			let forced = cards.length === hand.length ||
				nonjoker_total < cards.length || need_suit > nonjoker_suit_total
			if (jokers.length > 1 && cards.length !== hand.length &&
				need_suit - nonjoker_suit_total < 2)
				return "两张王只在被迫打满整手时才能同出"
			if (!forced)
				return "王只能单独打出"
		}
		let hand_suit_total = hand.filter(in_suit).length
		if (hand_suit_total > 0) {
			let need = Math.min(m, hand_suit_total)
			if (cards.filter(in_suit).length < need)
				return "有 " + SUIT_SYM[suit] + " 必须跟 " + need + " 张"
		}
		return null
	}
	return null
}

function toggle_select(id) {
	if (!selection_mode()) return
	let ix = selected.indexOf(id)
	if (ix >= 0)
		selected.splice(ix, 1)
	else
		selected.push(id)
	// 只切换被点那张牌的样式，避免整手重渲染打断连续点选
	let img = document.querySelector('#hand img[data-cid="' + CSS.escape(id) + '"]')
	if (img) img.classList.toggle("selected", ix < 0)
	update_selection_buttons()
}

/* ---------- 桌面 ---------- */

function make_card_img(c, title) {
	let img = document.createElement("img")
	img.src = c.img
	img.draggable = false
	img.title = title || c.label
	return img
}

function render_trick() {
	let area = document.getElementById("trick_area")
	area.replaceChildren()
	if (!view.trick || view.trick.length === 0) return
	view.trick.forEach((t, ix) => {
		let div = document.createElement("div")
		div.className = "trick_player" + (ix === view.trick.length - 1 ? " newest" : "")
		let label = document.createElement("div")
		label.className = "trick_label role_tint_" + t.p
		label.textContent = t.p
		div.appendChild(label)
		let stack = document.createElement("div")
		stack.className = "trick_cards"
		t.cards.forEach(c => stack.appendChild(make_card_img(c)))
		div.appendChild(stack)
		area.appendChild(div)
	})
	// 等待位：本墩还需几人出牌
	let waiting = view.hand_counts && view.trick
		? Object.keys(view.hand_counts).filter(p => view.hand_counts[p] > 0).length - view.trick.length
		: 0
	if (waiting > 0 && view.state !== "game_over") {
		let slot = document.createElement("div")
		slot.className = "trick_wait"
		slot.textContent = waiting > 1 ? "等待 " + waiting + " 家出牌…" : "等待最后一家出牌…"
		area.appendChild(slot)
	}
}

function render_last() {
	let area = document.getElementById("last_area")
	area.replaceChildren()
	if (!view.last_trick || view.last_trick.length === 0 || !view.last_winner)
		return
	let box = document.createElement("div")
	box.className = "last_box"
	let text = document.createElement("b")
	text.textContent = view.last_winner + " 赢得 " + (view.last_score || 0) + " 分"
	box.appendChild(text)
	view.last_trick.forEach(t => {
		t.cards.forEach(c => box.appendChild(make_card_img(c, t.p + " " + c.label)))
	})
	area.appendChild(box)
}

/* ---------- 动作按钮 ---------- */

function make_button(label, fn) {
	let b = document.createElement("button")
	b.textContent = label
	b.addEventListener("click", fn)
	return b
}

/* play_cards / pass_cards 在 rules 中注册为按钮型动作（view.actions[name]=1），
 * 框架的 send_action(verb, noun) 只对数组型动作安全，且服务端 is_valid_action
 * 对按钮型动作只接受对象参数（字符串会被判 Invalid action）。因此带自由参数
 * （多张牌 id）时直接走 send_message 并传数组（paths-of-glory 同款惯例）。 */
function send_selection(name, ids) {
	if (params.mode === "replay" || params.mode === "debug")
		return false
	if (!view || !view.actions || !(name in view.actions))
		return false
	view.actions = null
	send_message("action", [ name, ids, game_cookie ])
	return true
}

function update_selection_buttons() {
	let err = selection_error()
	let b = document.getElementById("play_cards_button")
	if (b) {
		b.textContent = "打出选中（" + selected.length + "张）"
		b.disabled = !!err
		b.title = err || ""
	}
	let b2 = document.getElementById("pass_cards_button")
	if (b2) {
		b2.textContent = "确认传牌（" + selected.length + "/3）"
		b2.disabled = !!err
		b2.title = err || ""
	}
	let clr = document.getElementById("clear_selection_button")
	if (clr) clr.hidden = selected.length === 0
	let st = document.getElementById("status")
	if (st && selected.length > 0) {
		st.textContent = err || ""
		st.classList.toggle("bad", !!err)
	}
}

function check_selection() {
	let err = selection_error()
	if (err) show_status(err, true)
	return err
}

function render_actions() {
	let actionsDiv = document.getElementById("actions")
	if (!actionsDiv) return
	actionsDiv.replaceChildren()
	if (!view || !view.actions) return
	if (params.mode === "replay") return

	if ("pass_cards" in view.actions) {
		let b = make_button("确认传牌（0/3）", () => {
			if (check_selection()) return
			if (send_selection("pass_cards", selected))
				selected = []
		})
		b.id = "pass_cards_button"
		b.disabled = true
		actionsDiv.appendChild(b)
	}
	if ("play_cards" in view.actions) {
		let b = make_button("打出选中（0张）", () => {
			if (check_selection()) return
			if (send_selection("play_cards", selected))
				selected = []
		})
		b.id = "play_cards_button"
		b.disabled = true
		actionsDiv.appendChild(b)
	}
	if (selection_mode()) {
		let clr = make_button("清空选择", () => {
			selected = []
			render_hand()
			update_selection_buttons()
		})
		clr.id = "clear_selection_button"
		clr.className = "secondary"
		clr.hidden = true
		actionsDiv.appendChild(clr)
	}
	if (view.actions.pass_left) action_button("pass_left", "左传3张")
	if (view.actions.pass_right) action_button("pass_right", "右传3张")
	if (view.actions.pass_cross) action_button("pass_cross", "交叉3张")
	if (view.actions.pass_none) action_button("pass_none", "不换")
	if (view.actions.accept_undo) action_button("accept_undo", "同意撤销")
	if (view.actions.reject_undo) action_button("reject_undo", "拒绝撤销")
	if (view.actions.undo) action_button("undo", "撤销")
	update_selection_buttons()
}

/* ---------- 杂项 ---------- */

function show_status(text, bad) {
	let el = document.getElementById("status")
	if (el) {
		el.textContent = text
		el.classList.toggle("bad", !!bad && !!text)
	}
}

/* 日志上色：自家/他人前缀着色，系统行弱化，关键行加粗 */
function on_log(text) {
	let div = document.createElement("div")
	if (/^\[(忽略|无效动作)\]/.test(text)) {
		div.className = "log_quiet"
		div.textContent = text
		return div
	}
	let m = /^(P\d)(.*?)$/.exec(text)
	if (m) {
		let who = document.createElement("span")
		who.className = "log_who role_tint_" + m[1]
		who.textContent = m[1]
		div.appendChild(who)
		let body = document.createElement("span")
		body.textContent = m[2]
		div.appendChild(body)
		if (/赢得|全收|甩牌失败|游戏结束|已撤销/.test(text))
			div.classList.add("log_event")
		return div
	}
	div.textContent = text
	if (/盘开始|换牌完成|游戏结束|全收/.test(text))
		div.classList.add("log_event")
	return div
}
