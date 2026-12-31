// ============================================================
// 模块：图标猜角色状态与索引（允许读盘）
// 职责：图标使用历史、洗牌袋、md5 指纹索引、提示 uniqueness 上下文
// 约束：对外暴露同步读取接口；所有磁盘操作集中在 data 层
// 路径：./plugins/guess-plugin/apps/data/icon-state.js
// ============================================================

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
    ICON_HISTORY_FILE, ICON_BAG_FILE, ICON_INDEX_FILE,
    CHARACTER_DIR, foodImagePath,
} from '../shared/paths.js'
import { MIAO_CHARACTER_DIR, listCharacterFiles } from '../shared/resource-resolver.js'
import { getAllCharacterData } from './character-data.js'
import { getAllRoleInfo } from './food-data.js'
import { getTalentData } from './talent-data.js'
import { buildIconHashIndex, buildValueCounts, iconSlot } from '../engine/icon-index.js'
import { buildHintContext } from '../engine/icon-hint-planner.js'

const DAY = 24 * 60 * 60 * 1000
const INDEX_VERSION = 3
const WEAPON_MAP = { sword: '单手剑', claymore: '双手剑', polearm: '长柄武器', bow: '弓', catalyst: '法器' }
const ELEMENT_MAP = { pyro: '火', hydro: '水', anemo: '风', electro: '雷', geo: '岩', cryo: '冰', dendro: '草', none: '无' }

function readJson(file, fallback) {
    try {
        if (!fs.existsSync(file)) return fallback
        const data = JSON.parse(fs.readFileSync(file, 'utf-8'))
        return data && typeof data === 'object' ? data : fallback
    } catch {
        return fallback
    }
}

function writeJson(file, data) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const tmp = `${file}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8')
        fs.renameSync(tmp, file)
    } catch (err) {
        globalThis.logger?.warn?.(`[图标猜角色] 状态写入失败：${err.message}`)
    }
}

function md5(buf) {
    return crypto.createHash('md5').update(buf).digest('hex')
}

// ---------- 历史 ----------
export function loadIconHistory() {
    const state = readJson(ICON_HISTORY_FILE, { version: 1, icons: {}, hintKeys: {}, updatedAt: 0 })
    state.icons = state.icons && typeof state.icons === 'object' ? state.icons : {}
    state.hintKeys = state.hintKeys && typeof state.hintKeys === 'object' ? state.hintKeys : {}
    return state
}

export function saveIconHistory(state) {
    const now = Date.now()
    const pruned = { version: 1, icons: {}, hintKeys: {}, updatedAt: now }
    for (const [mode, entries] of Object.entries(state?.icons || {})) {
        const kept = {}
        for (const [key, stamps] of Object.entries(entries || {})) {
            const fresh = (Array.isArray(stamps) ? stamps : []).filter(ts => now - ts <= 30 * DAY)
            if (fresh.length) kept[key] = fresh
        }
        if (Object.keys(kept).length) pruned.icons[mode] = kept
    }
    pruned.hintKeys = state?.hintKeys || {}
    writeJson(ICON_HISTORY_FILE, pruned)
    return pruned
}

// ---------- 洗牌袋 ----------
export function loadIconBag(baseMode) {
    const all = readJson(ICON_BAG_FILE, {})
    return all[baseMode] || { bag: [], lastTail: [] }
}

export function saveIconBag(baseMode, bagState) {
    const all = readJson(ICON_BAG_FILE, {})
    all[baseMode] = bagState
    writeJson(ICON_BAG_FILE, all)
}

// ---------- md5 指纹索引 ----------
let hashIndexCache = null
let hashIndexStamp = 0

/** 包含本地料理文件本身，安装或删除时角色目录的 mtime 未必会变。 */
function assetsStamp() {
    const stamp = crypto.createHash('md5')
    for (const root of [CHARACTER_DIR, MIAO_CHARACTER_DIR]) {
        stamp.update(root)
        try {
            for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue
                const st = fs.statSync(path.join(root, entry.name))
                stamp.update(`${entry.name}:${st.mtimeMs};`)
                if (root === CHARACTER_DIR) {
                    const food = fs.statSync(foodImagePath(entry.name), { throwIfNoEntry: false })
                    if (food) stamp.update(`${food.size}:${food.mtimeMs};`)
                }
            }
        } catch { /* 目录不存在时忽略 */ }
    }
    return stamp.digest('hex')
}

function scanIconEntries() {
    const entries = []
    const dirs = [CHARACTER_DIR, MIAO_CHARACTER_DIR]
    for (const root of dirs) {
        let roles
        try {
            roles = fs.readdirSync(root, { withFileTypes: true })
        } catch {
            continue
        }
        for (const roleEntry of roles) {
            if (!roleEntry.isDirectory()) continue
            const role = roleEntry.name
            const iconsDir = path.join(root, role, 'icons')
            if (fs.existsSync(iconsDir)) {
                let files
                try { files = fs.readdirSync(iconsDir) } catch { continue }
                for (const file of files) {
                    // 必须按文件判定模式：同一 icons/ 目录下同时有 cons-* 与 passive-*
                    const baseMode = /^cons-\d+\.webp$/i.test(file)
                        ? 'constellation'
                        : (/^passive-\d+\.webp$/i.test(file) ? 'talent' : null)
                    if (!baseMode) continue
                    const filePath = path.join(iconsDir, file)
                    try {
                        entries.push({ role, baseMode, file, path: filePath, hash: md5(fs.readFileSync(filePath)) })
                    } catch { /* 单文件不可读时跳过 */ }
                }
            }
            if (root !== CHARACTER_DIR) continue
            const foodPath = foodImagePath(role)
            if (fs.existsSync(foodPath)) {
                try {
                    entries.push({ role, baseMode: 'food', file: 'food.webp', path: foodPath, hash: md5(fs.readFileSync(foodPath)) })
                } catch { /* 忽略 */ }
            }
        }
    }
    // 本地优先：同一 role/baseMode/file 只保留第一条
    const seen = new Set()
    return entries.filter(e => {
        const key = `${e.role}/${e.baseMode}/${e.file}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
}

export function getIconHashIndex({ force = false } = {}) {
    const stamp = assetsStamp()
    if (!force && hashIndexCache && stamp === hashIndexStamp) return hashIndexCache

    const cached = readJson(ICON_INDEX_FILE, null)
    if (!force && cached && cached.version === INDEX_VERSION && cached.stamp === stamp && Array.isArray(cached.entries)) {
        hashIndexCache = buildIconHashIndex(cached.entries)
        hashIndexStamp = stamp
        return hashIndexCache
    }

    const entries = scanIconEntries()
    writeJson(ICON_INDEX_FILE, { version: INDEX_VERSION, stamp, count: entries.length, entries })
    hashIndexCache = buildIconHashIndex(entries)
    hashIndexStamp = stamp
    return hashIndexCache
}

/** 取某角色某模式的图标候选（含 hash） */
export function getIconCandidates(role, baseMode) {
    // 不信任旧索引中的绝对路径；补图后立即可用，删图后立即退出候选。
    if (baseMode === 'food') {
        const local = foodImagePath(role)
        try {
            return [{ file: 'food.webp', path: local, hash: md5(fs.readFileSync(local)) }]
        } catch { return [] }
    }
    const index = getIconHashIndex()
    const byRole = index.byRole.get(role)
    const list = byRole?.get(baseMode) || []
    if (list.length) return list.map(e => ({ file: e.file, path: e.path, hash: e.hash }))
    // 索引未覆盖时的兜底：直接读盘
    if (baseMode === 'constellation') {
        return listCharacterFiles(role, 'icons')
            .filter(({ file }) => /^cons-\d+\.webp$/i.test(file))
            .map(({ file, path: p }) => ({ file, path: p, hash: md5(fs.readFileSync(p)) }))
    }
    if (baseMode === 'talent') {
        return listCharacterFiles(role, 'icons')
            .filter(({ file }) => /^passive-\d+\.webp$/i.test(file))
            .map(({ file, path: p }) => ({ file, path: p, hash: md5(fs.readFileSync(p)) }))
    }
    return []
}

/** 天赋图标全部撞车（或缺失）的角色：无论如何都无法靠图标唯一确定，必须排除 */
export function getUnplayableTalentRoles() {
    const index = getIconHashIndex()
    const out = new Set()
    const roles = new Set([...Object.keys(getAllCharacterData()), ...index.byRole.keys()])
    for (const role of roles) {
        const list = index.byRole.get(role)?.get('talent') || []
        if (!list.length || list.every(e => index.crossRoleHashes.has(e.hash))) out.add(role)
    }
    return out
}

// ---------- 提示上下文 ----------
let hintContextCache = null

function extraOf(json, foodInfo) {
    if (!json) return null
    return {
        star: json.star || 5,
        weapon: WEAPON_MAP[json.weapon] || json.weapon || '未知',
        allegiance: json.allegiance || '未知',
        region: foodInfo.region || '未知',
        specialDish: foodInfo.specialDish || null,
        element: ELEMENT_MAP[json.elem] || json.elem || '未知',
        title: json.title || null,
        astro: json.astro || null,
        birth: typeof json.birth === 'string' && /^\d{1,2}-\d{1,2}$/.test(json.birth.trim()) ? json.birth.trim() : null,
    }
}

export function getHintContext({ force = false } = {}) {
    if (!force && hintContextCache) return hintContextCache
    const charData = getAllCharacterData()
    const foodInfo = getAllRoleInfo()
    const names = Object.keys(charData)
    const roles = []
    const talentInfo = getTalentData()
    const themeNames = { food: [], constellation: [], talent: [] }
    for (const name of names) {
        const extra = extraOf(charData[name], foodInfo[name] || {})
        if (!extra) continue
        roles.push({ name, extra })
        if (extra.specialDish) themeNames.food.push(extra.specialDish)
        if (extra.astro) themeNames.constellation.push(extra.astro)
        for (const item of talentInfo[name] || []) {
            if (item?.name) themeNames.talent.push(item.name)
        }
    }
    const index = getIconHashIndex()
    const slotCounts = new Map()
    for (const entries of index.byRole.values()) {
        const slots = new Set()
        for (const item of entries.get('constellation') || []) {
            const slot = iconSlot(item.file)
            if (slot) slots.add(slot)
        }
        for (const slot of slots) slotCounts.set(slot, (slotCounts.get(slot) || 0) + 1)
    }
    hintContextCache = {
        ...buildHintContext(roles, themeNames, names, {}, slotCounts),
        talentInfo,
    }
    return hintContextCache
}

/** 仅供测试：重置内存缓存 */
export function _resetForTests() {
    hashIndexCache = null
    hashIndexStamp = 0
    hintContextCache = null
}
