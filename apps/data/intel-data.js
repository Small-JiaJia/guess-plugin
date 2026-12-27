// ============================================================
// 模块：#芙一把 · 候选池与别名解析
// 数据源：cache/characterData.json（genshin-db 启动时生成）为主，
//         cache/roleinformation.json 提供归一化地区/元素/武器，
//         cache/miyoushe-post-index.json 仅作生日托底（同步读缓存，不联网）
// ============================================================

import fs from 'node:fs'
import { MIYOUSHE_POST_INDEX_FILE } from '../shared/paths.js'
import { getAllCharacterData } from './character-data.js'
import { getExtraData, loadRoleData } from './game-data.js'
import { parseBirthday, parseVersion, INTEL_COLUMNS } from '../engine/intel-feedback.js'

let cachedRoster = null
let cachedByName = null
let cachedMiyousheBirthdays = null

/** 从观测枢官方生日帖索引反推生日："M-D"；createdAt 是秒，须乘 1000 */
function getMiyousheBirthdays() {
    if (cachedMiyousheBirthdays) return cachedMiyousheBirthdays
    const result = {}
    cachedMiyousheBirthdays = result
    try {
        if (!fs.existsSync(MIYOUSHE_POST_INDEX_FILE)) return result
        const parsed = JSON.parse(fs.readFileSync(MIYOUSHE_POST_INDEX_FILE, 'utf-8'))
        const posts = parsed?.posts || {}
        for (const [key, post] of Object.entries(posts)) {
            const match = key.match(/^(.+)-(\d{4})$/)
            if (!match || !post?.createdAt) continue
            const name = match[1]
            const ts = Number(post.createdAt) * 1000 + 8 * 3_600_000
            const date = new Date(ts)
            const month = date.getUTCMonth() + 1
            const day = date.getUTCDate()
            // 同一角色多年份时只取最早存的一条（日期应一致）
            if (!result[name] && /^\d{1,2}-\d{1,2}$/.test(`${month}-${day}`)) {
                result[name] = `${month}-${day}`
            }
        }
    } catch (err) {
        globalThis.logger?.warn?.(`[芙一把] 观测枢生日索引读取失败，跳过托底：${err.message}`)
    }
    return result
}

function buildProfile(name, raw, extra) {
    const region = extra?.region && extra.region !== '未知' ? extra.region : null
    const version = raw.version || (raw.ver != null ? String(raw.ver) : null)
    const birthday = raw.birth || getMiyousheBirthdays()[name] || extra?.birth || null
    const star = raw.star ?? extra?.star ?? null

    if (!raw.gender || !region) return null
    if (!extra?.element || extra.element === '未知') return null
    if (!extra?.weapon || extra.weapon === '未知') return null
    if (!parseVersion(version) || !parseBirthday(birthday)) return null
    if (star !== 4 && star !== 5) return null

    return {
        name,
        gender: raw.gender,
        region,
        allegiance: extra?.allegiance || '未知',
        element: extra.element,
        weapon: extra.weapon,
        version,
        birthday,
        star,
    }
}

/** 七列齐全的候选池；随 genshin-db 自动更新，无持久化副本 */
export function getIntelRoster() {
    if (cachedRoster) return cachedRoster

    const rawData = getAllCharacterData() || {}
    const roster = []
    for (const name of Object.keys(rawData)) {
        const profile = buildProfile(name, rawData[name], getExtraData(name))
        if (!profile) continue
        if (INTEL_COLUMNS.some(({ key }) => profile[key] == null || profile[key] === '')) continue
        roster.push(profile)
    }

    cachedRoster = roster
    cachedByName = new Map(roster.map(profile => [profile.name, profile]))
    globalThis.logger?.info?.(`[芙一把] 候选池就绪：${roster.length} 名角色`)
    return roster
}

export function getIntelProfile(name) {
    getIntelRoster()
    return cachedByName.get(name) || null
}

/** 用现有别名层（人工俗称 + 自动官方词）把玩家输入解析成候选池内的标准中文名 */
export async function resolveIntelName(input) {
    if (typeof input !== 'string' || !input.trim()) return null
    const trimmed = input.trim()
    getIntelRoster()
    if (cachedByName.has(trimmed)) return trimmed

    const { aliasMap } = await loadRoleData()
    const canonical = aliasMap?.[trimmed]
    return canonical && cachedByName.has(canonical) ? canonical : null
}
