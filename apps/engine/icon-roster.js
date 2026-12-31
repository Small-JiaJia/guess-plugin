// ============================================================
// 模块：图标玩法选角（纯计算）
// 职责：洗牌袋 + 冷却软权重，避免短期重复与冷却耗尽后的无差别回退
// 约束：不联网、不读盘、不修改入参，零外部依赖
// 路径：./plugins/guess-plugin/apps/engine/icon-roster.js
// ============================================================

function shuffle(items, rng) {
    const arr = [...items]
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        ;[arr[i], arr[j]] = [arr[j], arr[i]]
    }
    return arr
}

function findLastIndex(list, predicate) {
    for (let i = list.length - 1; i >= 0; i--) {
        if (predicate(list[i])) return i
    }
    return -1
}

function tailSize(count) {
    return Math.min(8, Math.max(1, Math.floor(count / 4)))
}

/** 发送完成时基于最新一袋扣除；只有本次触发重洗时才用预抽的新袋。 */
export function commitIconDraw({ name, bagState }, latest, count) {
    if (!Array.isArray(latest?.bag) || !latest.bag.includes(name)) return bagState
    const tail = Array.isArray(latest.lastTail) ? latest.lastTail : []
    return {
        bag: latest.bag.filter(n => n !== name),
        lastTail: [...tail, name].slice(-tailSize(count)),
    }
}

/**
 * 从可用角色中抽一个，并更新洗牌袋状态。
 * @param {object} opts
 * @param {string[]} opts.availableNames 已过滤 reserved 与无图角色
 * @param {string[]} [opts.reservedNames] 其它开局尚未提交的角色，留在袋中但不可抽取
 * @param {{bag:string[], lastTail:string[]}} [opts.bagState]
 * @param {Map<string, number>} opts.recentlyUsed
 * @param {number} opts.now
 * @param {number} opts.cooldownMs
 * @param {function} [opts.rng]
 * @returns {{name:string, bagState:{bag:string[], lastTail:string[]}}|null}
 */
export function drawIconRole({
    availableNames = [], reservedNames = [], bagState = {}, recentlyUsed = new Map(),
    now = Date.now(), cooldownMs = 24 * 60 * 60 * 1000, rng = Math.random,
}) {
    if (!availableNames.length) return null
    const availableSet = new Set(availableNames)
    const pool = new Set([...availableNames, ...reservedNames])
    const previous = Array.isArray(bagState.bag) ? bagState.bag : []
    let bag = [...new Set(previous.filter(n => pool.has(n)))]
    let lastTail = Array.isArray(bagState.lastTail) ? bagState.lastTail : []

    if (!bag.some(n => availableSet.has(n))) {
        const fresh = shuffle([...pool], rng)
        const front = lastTail.slice(-tailSize(pool.size)).filter(n => pool.has(n))
        bag = [...front, ...fresh.filter(n => !front.includes(n))]
        lastTail = []
    }

    const isCooled = n => availableSet.has(n) && now - (recentlyUsed.get(n) || 0) >= cooldownMs
    const freshIdx = findLastIndex(bag, isCooled)
    let name
    if (freshIdx >= 0) {
        name = bag.splice(freshIdx, 1)[0]
    } else {
        // 全员冷却：按最久未用优先取前 20 名加权抽，不退回全池随机
        const sorted = bag.filter(n => availableSet.has(n)).sort((a, b) => (recentlyUsed.get(a) || 0) - (recentlyUsed.get(b) || 0))
        const pool = sorted.slice(0, Math.min(20, sorted.length))
        name = pool[Math.floor(rng() * pool.length)]
        bag = bag.filter(n => n !== name)
    }

    const edge = tailSize(pool.size)
    return {
        name,
        bagState: { bag, lastTail: [...lastTail, name].slice(-edge) },
    }
}
