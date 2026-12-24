// ============================================================
// 模块：固有天赋文本数据 (talent-data)
// 职责：从 miao-plugin 的 data.json 读取 passive[N]（名称 + 描述），
//       与 icons/passive-N.webp 的槽位一一对应，供天赋猜角色生成线索
// 约束：本地读盘、零联网、零新依赖；不修改 miao 文件
// 路径：./plugins/guess-plugin/apps/data/talent-data.js
// ============================================================

import fs from 'node:fs'
import path from 'node:path'
import { CACHE_DIR, CHARACTER_DIR } from '../shared/paths.js'
import { MIAO_CHARACTER_DIR } from '../shared/resource-resolver.js'

const CACHE_FILE = path.join(CACHE_DIR, 'talent-data.json')
const CACHE_VERSION = 1

let cache = null

function readJson(file) {
    try {
        if (!fs.existsSync(file)) return null
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
        return parsed && typeof parsed === 'object' ? parsed : null
    } catch {
        return null
    }
}

function writeJson(file, data) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const tmp = `${file}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf-8')
        fs.renameSync(tmp, file)
    } catch (err) {
        globalThis.logger?.warn?.(`[天赋数据] 缓存写入失败：${err.message}`)
    }
}

function normalizePassive(item) {
    if (!item || typeof item !== 'object') return null
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const desc = Array.isArray(item.desc)
        ? item.desc.filter(d => typeof d === 'string').map(d => d.replace(/<[^>]+>/g, '').trim()).filter(Boolean).join(' ')
        : (typeof item.desc === 'string' ? item.desc.replace(/<[^>]+>/g, '').trim() : '')
    if (!name && !desc) return null
    return { name, desc }
}

/** 扫描本地 + miao 的 data.json，构建 角色 -> passive[] 映射 */
function buildFromDisk() {
    const result = {}
    const dirs = [CHARACTER_DIR, MIAO_CHARACTER_DIR]
    for (const root of dirs) {
        let entries
        try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { continue }
        for (const entry of entries) {
            if (!entry.isDirectory() || result[entry.name]) continue
            const data = readJson(path.join(root, entry.name, 'data.json'))
            if (!Array.isArray(data?.passive) || !data.passive.length) continue
            const passives = data.passive.map(normalizePassive).filter(Boolean)
            if (passives.length) result[entry.name] = passives
        }
    }
    return result
}

export function getTalentData() {
    if (cache) return cache
    const cached = readJson(CACHE_FILE)
    if (cached?.version === CACHE_VERSION && cached.data && typeof cached.data === 'object') {
        cache = cached.data
        return cache
    }
    cache = buildFromDisk()
    writeJson(CACHE_FILE, { version: CACHE_VERSION, data: cache })
    return cache
}

/** 取某角色第 N 个图标（passive-N.webp）对应的天赋名与描述 */
export function getTalentForIcon(role, iconFile) {
    const match = String(iconFile || '').match(/^passive-(\d+)\.webp$/i)
    if (!match) return null
    const slot = Number(match[1])
    return getTalentData()[role]?.[slot] || null
}

/** 仅供测试 */
export function _resetForTests() {
    cache = null
}
