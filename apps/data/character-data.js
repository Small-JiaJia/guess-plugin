// ============================================================
// 模块：角色基础数据 (character-data)
// 职责：从 genshin-db（本地离线 JSON）构建角色基础信息，
//       每次启动刷新 data/characterData.json，
//       作为 resources/genshin/character/<角色>/data.json 的运行时数据源。
//
// 背景说明：
//   插件原本直接读取每个角色目录下的 data.json。该文件缺少稳定的更新来源，
//   新角色上线后需要手工补写。genshin-db 已随插件安装且自带全部基础字段，
//   因此改为「启动时从 genshin-db 生成，本地 data.json 兜底」。
//
// 字段映射（genshin-db -> data.json）：
//   id          <- id
//   name        <- name
//   title       <- title
//   star        <- rarity
//   gender      <- gender（"男" / "女"）
//   elem        <- elementType（转小写短名，如 hydro）
//   weapon      <- weaponType（转小写短名，如 catalyst）
//   allegiance  <- affiliation
//   birth       <- birthdaymmdd（"7/5" -> "7-5"，兼容既有解析）
//   astro       <- constellation
//   desc        <- description
//   cncv/jpcv   <- cv.chinese / cv.japanese
//   ver         <- version（数字，兼容既有玩法）
//   version     <- version（原始 "X.Y" 字符串，供 #芙一把 显示）
// ============================================================

import fs from 'fs'
import path from 'path'
import genshindb from 'genshin-db'
import {
    CHARACTER_DIR,
    CHARACTER_DATA_FILE as DATA_JSON,
} from '../shared/paths.js'

const log = {
    info: message => globalThis.logger?.info?.(message),
    warn: message => globalThis.logger?.warn?.(message),
    error: message => globalThis.logger?.error?.(message),
}

// 元素：genshin-db 的 ELEMENT_HYDRO -> data.json 的 hydro
const ELEMENT_SHORT = {
    ELEMENT_PYRO: 'pyro',
    ELEMENT_HYDRO: 'hydro',
    ELEMENT_ANEMO: 'anemo',
    ELEMENT_ELECTRO: 'electro',
    ELEMENT_GEO: 'geo',
    ELEMENT_CRYO: 'cryo',
    ELEMENT_DENDRO: 'dendro',
}

// 武器：WEAPON_CATALYST -> catalyst
const WEAPON_SHORT = {
    WEAPON_SWORD_ONE_HAND: 'sword',
    WEAPON_CLAYMORE: 'claymore',
    WEAPON_POLE: 'polearm',
    WEAPON_BOW: 'bow',
    WEAPON_CATALYST: 'catalyst',
}

let characterCache = loadFromDisk()
let updateTask = null

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function loadFromDisk() {
    try {
        if (!fs.existsSync(DATA_JSON)) return {}
        const parsed = JSON.parse(fs.readFileSync(DATA_JSON, 'utf-8'))
        return isPlainObject(parsed) ? parsed : {}
    } catch (err) {
        log.warn(`[角色数据] 读取 characterData.json 失败：${err.message}`)
        return {}
    }
}

/**
 * "7/5" -> "7-5"，保持与既有 getBirthDateString 的解析约定一致
 */
function normalizeBirthday(mmdd) {
    if (typeof mmdd !== 'string') return null
    const match = mmdd.match(/^(\d{1,2})[/-](\d{1,2})$/)
    if (!match) return null
    return `${Number(match[1])}-${Number(match[2])}`
}

/**
 * genshin-db 对尚未公开的信息会用「？？？」占位（如哥伦比娅、那维莱特的命之座）。
 * 这类值必须视为缺失，否则会覆盖本地已有的正确数据。
 */
export function isPlaceholder(value) {
    if (typeof value !== 'string') return false
    const trimmed = value.trim()
    if (!trimmed) return true
    return /^[?？]+$/.test(trimmed)
}

/** 把 genshin-db 的角色对象转成 data.json 形态 */
export function toDataJsonShape(character) {
    if (!character?.name) return null

    const cv = character.cv || {}
    const entry = {
        id: character.id ?? null,
        name: character.name,
        abbr: character.name,
        title: character.title || null,
        star: character.rarity ?? null,
        gender: character.gender || null,
        elem: ELEMENT_SHORT[character.elementType] || null,
        weapon: WEAPON_SHORT[character.weaponType] || null,
        allegiance: character.affiliation || null,
        birth: normalizeBirthday(character.birthdaymmdd),
        astro: character.constellation || null,
        desc: character.description || null,
        cncv: cv.chinese || null,
        jpcv: cv.japanese || null,
        region: character.region || null,
        ver: character.version ? Number.parseFloat(character.version) || null : null,
        version: character.version || null,
    }

    // 去掉空值与占位符，避免用无效值覆盖本地已有数据
    for (const [key, value] of Object.entries(entry)) {
        if (value === null || value === undefined || isPlaceholder(value)) delete entry[key]
    }
    return entry
}

/** 从 genshin-db 构建全部角色基础数据 */
export function buildFromGenshinDb() {
    genshindb.setOptions({
        resultLanguage: 'ChineseSimplified',
        queryLanguages: ['English', 'ChineseSimplified'],
    })

    const result = {}
    const names = genshindb.characters('names', { matchCategories: true }) || []
    for (const enName of names) {
        let character
        try {
            character = genshindb.characters(enName)
        } catch {
            continue
        }
        const shaped = toDataJsonShape(character)
        if (!shaped?.name) continue
        // 同名只保留第一条
        if (result[shaped.name]) continue
        result[shaped.name] = shaped
    }
    return result
}

/**
 * 合并策略：以 genshin-db 的结果为准。
 *
 * 历史说明：早期会读取本地 data.json 并用它补齐 talent / cons / passive /
 * materials / baseAttr 等复杂字段。这些字段在玩法代码里从未被读取，
 * 且 127 个 data.json 已全部删除，所以不再做本地合并。
 *
 * localReader 参数保留，仅为兼容既有测试的注入用法。
 */
export function mergeData(generated, localReader = null) {
    const merged = {}

    // genshin-db 的结果
    for (const [name, info] of Object.entries(generated || {})) {
        merged[name] = { ...info }
    }

    return merged
}

function writeDataFile(data) {
    try {
        fs.mkdirSync(path.dirname(DATA_JSON), { recursive: true })
        // 只持久化基础字段，避免把庞大的天赋数据写进 JSON
        const slim = {}
        for (const [name, info] of Object.entries(data)) {
            const { id, name: _n, abbr, title, star, gender, elem, weapon, allegiance, birth, astro, desc, cncv, jpcv, region, ver, version } = info
            slim[name] = { id, abbr, title, star, gender, elem, weapon, allegiance, birth, astro, desc, cncv, jpcv, region, ver, version }
            for (const key of Object.keys(slim[name])) {
                if (slim[name][key] === undefined) delete slim[name][key]
            }
        }
        fs.writeFileSync(DATA_JSON, JSON.stringify(slim, null, 2) + '\n', 'utf-8')
        return true
    } catch (err) {
        log.error(`[角色数据] 写入 characterData.json 失败：${err.message}`)
        return false
    }
}

/**
 * 刷新角色基础数据。
 * @param {{ persist?: boolean }} options
 */
export async function updateCharacterData(options = {}) {
    const { persist = true } = options
    const generated = buildFromGenshinDb()

    if (!Object.keys(generated).length) {
        log.warn('[角色数据] genshin-db 未返回角色数据，保留本地缓存')
        return { ok: false, reason: 'no-generated-data', total: Object.keys(characterCache).length }
    }

    const merged = mergeData(generated)
    characterCache = merged

    if (persist) writeDataFile(merged)

    log.info(`[角色数据] 已刷新 ${Object.keys(merged).length} 个角色基础信息`)
    return { ok: true, total: Object.keys(merged).length }
}

/** 启动时自动刷新（后台执行，不阻塞插件加载）
 *
 * 任务结束后把 updateTask 置回 null，保证后续可以再次刷新
 * （例如首次安装时 genshin-db 尚未就绪，之后可重试）。
 */
export function startCharacterDataAutoUpdate() {
    if (updateTask) return updateTask
    updateTask = updateCharacterData()
        .catch(err => {
            log.error(`[角色数据] 自动更新失败：${err.message}`)
            return { ok: false, reason: err.message }
        })
        .finally(() => {
            updateTask = null
        })
    return updateTask
}

// ---------- 对外接口 ----------
/**
 * 获取角色数据（供 readDataJson 使用）。
 *
 * 数据全部来自 cache/characterData.json（启动时由 genshin-db 生成）。
 *
 * 历史说明：早期还会合并 resources/.../character/<角色>/data.json 的复杂字段
 * （talent / cons / passive / materials / baseAttr 等）。这些字段在玩法的
 * 任何代码路径里都没有被读取，且数据已过时（如尼可生日 9-26，官方是 9-29），
 * 因此 127 个 data.json 已全部删除，这里不再做本地合并。
 */
export function getCharacterData(name) {
    return characterCache[name] || null
}

/** 获取全部角色基础数据（供每日生日补图扫描全部角色生日） */
export function getAllCharacterData() {
    return characterCache
}

export function reloadCharacterData() {
    characterCache = loadFromDisk()
    return characterCache
}

/** 仅供测试：重置内部状态 */
export function _resetForTests() {
    characterCache = loadFromDisk()
    updateTask = null
}

export const _internals = {
    DATA_JSON,
    CHARACTER_DIR,
    toDataJsonShape,
    buildFromGenshinDb,
    mergeData,
    normalizeBirthday,
    isPlaceholder,
    writeDataFile,
    ELEMENT_SHORT,
    WEAPON_SHORT,
}
