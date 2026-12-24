// ============================================================
// 模块：图标选择器（纯计算）
// 职责：在角色可用图标中按「撞车规避 + 7天防重 + 槽位轮转」加权选择
// 约束：不联网、不读盘、不修改入参，零外部依赖
// 路径：./plugins/guess-plugin/apps/engine/icon-selector.js
// ============================================================

import { isCollision, iconSlot } from './icon-index.js'

const DAY = 24 * 60 * 60 * 1000

function historyKey(role, file) {
    return `${role}/${file}`
}

function recentHits(timestamps = [], now, windowMs) {
    let count = 0
    for (const ts of timestamps) {
        if (now - ts <= windowMs) count++
    }
    return count
}

/** 统计某模式某槽位在最近 30 天被使用的总次数（用于槽位轮转） */
function slotUseCount(history, baseMode, slot, now) {
    if (!slot) return 0
    const entries = history?.icons?.[baseMode] || {}
    let count = 0
    for (const [key, timestamps] of Object.entries(entries)) {
        if (iconSlot(key.split('/').pop()) !== slot) continue
        for (const ts of timestamps || []) {
            if (now - ts <= 30 * DAY) count++
        }
    }
    return count
}

/**
 * 从角色的候选图标中挑一张。
 * @param {object} opts
 * @param {string} opts.role
 * @param {string} opts.baseMode  'constellation' | 'food'
 * @param {string} opts.difficulty '简单' | '普通' | '困难'
 * @param {Array<{file:string, path:string, hash:string}>} opts.candidates
 * @param {object} opts.hashIndex  buildIconHashIndex 的返回值
 * @param {object} opts.history    icon-history.json
 * @param {boolean} [opts.requireUnique] 只接受不跨角色撞车的图标，无可用时返回 null
 * @param {number} [opts.now]
 * @param {function} [opts.rng]
 * @returns {{file:string, path:string, hash:string, collision:boolean}|null}
 */
export function selectIcon({
    role, baseMode, difficulty = '普通', candidates = [],
    hashIndex, history = {}, requireUnique = false, now = Date.now(), rng = Math.random,
}) {
    if (!candidates.length) return null
    const modeHistory = history?.icons?.[baseMode] || {}
    const pool = requireUnique
        ? candidates.filter(c => !isCollision(hashIndex, c.hash))
        : candidates
    if (!pool.length) return null

    const scoreOf = (c, collision) => {
        if (collision && difficulty === '困难') return -Infinity
        let score = 10
        if (collision) score -= difficulty === '普通' ? 6 : 3
        const stamps = modeHistory[historyKey(role, c.file)] || []
        const hits7 = recentHits(stamps, now, 7 * DAY)
        const hits30 = recentHits(stamps, now, 30 * DAY)
        score -= hits7 * 3 + hits30 * 0.5
        score -= slotUseCount(history, baseMode, iconSlot(c.file), now) * 0.8
        score += rng() * 1.5
        return score
    }

    const scored = pool.map(c => {
        const collision = isCollision(hashIndex, c.hash)
        return { ...c, collision, score: scoreOf(c, collision) }
    })
    // 困难档若全部撞车，放宽到普通档规则，避免无图可用
    const eligible = scored.some(c => Number.isFinite(c.score))
        ? scored.filter(c => Number.isFinite(c.score))
        : scored.map(c => ({ ...c, score: scoreOf(c, false) }))

    let best = eligible[0]
    for (const item of eligible) {
        if (item.score > best.score) best = item
    }
    return { file: best.file, path: best.path, hash: best.hash, collision: best.collision }
}

/** 记录一次图标使用，返回新的 history（不修改入参） */
export function recordIconUse(history, { baseMode, role, file, hintKeys = [], now = Date.now() }) {
    const next = {
        version: 1,
        icons: { ...(history?.icons || {}) },
        hintKeys: { ...(history?.hintKeys || {}) },
        updatedAt: now,
    }
    const modeIcons = { ...(next.icons[baseMode] || {}) }
    const key = historyKey(role, file)
    const stamps = (modeIcons[key] || []).filter(ts => now - ts <= 30 * DAY)
    stamps.push(now)
    modeIcons[key] = stamps
    next.icons[baseMode] = modeIcons

    if (hintKeys.length) {
        const modeHints = { ...(next.hintKeys[baseMode] || {}) }
        const prev = modeHints[role] || []
        modeHints[role] = [...prev, hintKeys].slice(-3)
        next.hintKeys[baseMode] = modeHints
    }
    return next
}

/** 取某角色最近 3 局用过的提示 key（用于同 tier 内降权） */
export function recentHintKeys(history, baseMode, role) {
    return history?.hintKeys?.[baseMode]?.[role]?.flat?.() || []
}
