import { pathToFileURL } from 'url'
import { ROLE_ID_FILE } from '../shared/paths.js'
import { getRoleInfo } from './food-data.js'
import { getBirthdayMessages } from './birthday-data.js'
import { getCharacterData } from './character-data.js'

const ROLE_DATA_PATH = ROLE_ID_FILE

export let roleNames = null
export let aliasMap = null
export let birthdayMessages = null

let roleLoading = null
let msgLoading = null

export async function loadRoleData() {
    if (roleNames && aliasMap) return { roleNames, aliasMap }
    if (!roleLoading) {
        roleLoading = (async () => {
            try {
                const fileUrl = pathToFileURL(ROLE_DATA_PATH).href + '?t=' + Date.now()
                const module = await import(fileUrl)
                const data = module.default || module

                const names = []
                const alias = {}

                /**
                 * 两层合并：
                 *   人工层 data/roleId.js   —— 社区俗称（胡桃、桃、核桃），优先级高
                 *   自动层 cache/role-data-auto.js —— 官方词（英文名、称号、命之座）
                 *
                 * 先铺人工层，再用自动层补空缺，保证人工成果不会被生成物冲掉。
                 */
                for (const arr of Object.values(data)) {
                    if (!Array.isArray(arr) || arr.length === 0) continue
                    const mainName = arr[0]
                    if (!mainName) continue
                    names.push(mainName)
                    for (const aliasName of arr) {
                        if (aliasName && typeof aliasName === 'string') {
                            alias[aliasName] = mainName
                        }
                    }
                }

                // 补充自动层（只填空缺，不覆盖人工层已有的映射）
                let autoAdded = 0
                try {
                    const { loadAutoRoleData } = await import('./role-data-auto.js')
                    const auto = await loadAutoRoleData()
                    if (auto?.byVersion) {
                        for (const roles of Object.values(auto.byVersion)) {
                            for (const [mainName, aliasList] of Object.entries(roles)) {
                                if (!Array.isArray(aliasList) || !aliasList.length) continue
                                if (!names.includes(mainName)) names.push(mainName)
                                for (const aliasName of aliasList) {
                                    if (!aliasName || typeof aliasName !== 'string') continue
                                    if (alias[aliasName]) continue   // 人工层优先
                                    alias[aliasName] = mainName
                                    autoAdded++
                                }
                            }
                        }
                    }
                } catch {
                    // 自动层缺失或损坏时静默降级，不影响纯人工层可用
                }

                if (names.length === 0) throw new Error('角色列表为空')
                roleNames = names
                aliasMap = alias
                logger?.info(
                    `[猜角色] 加载了 ${names.length} 个角色，${Object.keys(alias).length} 个别名`
                    + (autoAdded ? `（自动层补充 ${autoAdded} 个）` : '')
                )
                return { roleNames, aliasMap }
            } catch (err) {
                logger?.error('[猜角色] 加载角色数据失败', err)
                throw err
            } finally {
                roleLoading = null
            }
        })()
    }
    return roleLoading
}

export async function loadBirthdayMessages() {
    if (!msgLoading) {
        msgLoading = Promise.resolve()
            .then(() => {
                // 运行时数据源：自动更新后无需重启即可读到新贺语
                const latest = getBirthdayMessages()
                if (latest === birthdayMessages) return latest
                birthdayMessages = latest
                const count = Object.keys(birthdayMessages).length
                logger?.info(`[猜角色] 加载了 ${count} 个角色的生日贺语`)
                return birthdayMessages
            })
            .catch(err => {
                logger?.error('[猜角色] 加载生日贺语失败', err)
                return {}
            })
            .finally(() => {
                msgLoading = null
            })
    }
    return msgLoading
}

export function readDataJson(name) {
    // 运行时数据源：启动时由 character-data 从 genshin-db 合并生成，
    // 命中不到时内部会回落到磁盘上的原始 data.json
    return getCharacterData(name)
}

export function getExtraData(name) {
    const json = readDataJson(name)
    if (!json) return null
    const roleInfo = getRoleInfo(name) || {}

    const weaponMap = {
        'sword': '单手剑',
        'claymore': '双手剑',
        'polearm': '长柄武器',
        'bow': '弓',
        'catalyst': '法器'
    }
    const elementMap = {
        'pyro': '火',
        'hydro': '水',
        'anemo': '风',
        'electro': '雷',
        'geo': '岩',
        'cryo': '冰',
        'dendro': '草',
        'none': '无'
    }

    return {
        star: json.star || 5,
        rarity: json.star || 5,
        weapon: weaponMap[json.weapon] || json.weapon || '未知',
        allegiance: json.allegiance || '未知',
        region: roleInfo.region || '未知',
        specialDish: roleInfo.specialDish || null,
        element: elementMap[json.elem] || json.elem || '未知',
        title: json.title || null,
        astro: json.astro || null,
        birth: formatBirth(json.birth),
    }
}

/**
 * "7-5" -> "7月5日"。
 * 旅行者这类无固定生日的角色，data.json 里记作 "-"，此时应视为无生日，
 * 否则会渲染出「月日」这种残缺提示。
 */
function formatBirth(birth) {
    if (typeof birth !== 'string') return null
    const match = birth.trim().match(/^(\d{1,2})-(\d{1,2})$/)
    if (!match) return null
    return `${Number(match[1])}月${Number(match[2])}日`
}

export function getBirthdayMessage(name, year) {
    birthdayMessages = getBirthdayMessages()
    const msgs = birthdayMessages[name] || {}
    if (msgs[year]) return msgs[year]
    const years = Object.keys(msgs).map(Number).sort((a, b) => b - a)
    for (const y of years) {
        if (y <= year) return msgs[y]
    }
    return null
}
