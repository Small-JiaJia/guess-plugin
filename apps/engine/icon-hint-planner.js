// ============================================================
// 模块：图标猜角色 · 分层提示规划器（纯计算）
// 职责：按 uniqueness 分层生成安全、主题化的提示序列，并做猜错诊断
// 约束：不联网、不读盘、不修改入参，零外部依赖
// 路径：./plugins/guess-plugin/apps/engine/icon-hint-planner.js
// ============================================================

import { SAFE_MAX_UNIQUENESS, uniquenessOf, buildValueCounts, iconSlot } from './icon-index.js'

const WEAPON_MAP = { sword: '单手剑', claymore: '双手剑', polearm: '长柄武器', bow: '弓', catalyst: '法器' }
const ELEMENT_MAP = { pyro: '火', hydro: '水', anemo: '风', electro: '雷', geo: '岩', cryo: '冰', dendro: '草', none: '无' }
const FOOD_CATEGORY_WORDS = [
    '汤', '面', '饼', '茶', '酒', '羹', '饭', '肉', '鱼', '菜', '卷', '糕',
    '包', '串', '粥', '酥', '果', '汁', '布丁', '蛋糕', '披萨', '沙拉', '冰淇淋'
]
const TALENT_KEYWORDS = [
    '元素伤害', '重击', '精通', '体力', '烹饪', '暴击', '速度', '下落',
    '冲刺', '治疗', '回复', '合成', '抗性', '护盾', '充能',
]

export const DIFFICULTY_CONFIG = {
    困难: { initialHints: 0, maxHints: 3, allowL3: false },
    普通: { initialHints: 1, maxHints: 4, allowL3: false },
    简单: { initialHints: 2, maxHints: 5, allowL3: true },
}

/** 把 "7-5" 格式化为 "7月5日"；非法值返回 null */
function formatBirth(birth) {
    const match = typeof birth === 'string' ? birth.trim().match(/^(\d{1,2})-(\d{1,2})$/) : null
    return match ? `${Number(match[1])}月${Number(match[2])}日` : null
}

function birthMonth(birth) {
    const match = typeof birth === 'string' ? birth.trim().match(/^(\d{1,2})-(\d{1,2})$/) : null
    return match ? `${Number(match[1])}月` : null
}

function formatStar(star) {
    return Number(star) === 4 ? '四星 ★★★★' : '五星 ★★★★★'
}

/** 生成长度相同、□ 为通配符的掩码 */
export function maskThemeName(name, level) {
    const chars = [...String(name || '').trim()]
    if (chars.length === 0) return null
    if (level >= 4) return chars.join('')
    if (chars.length === 1) return level === 1 ? '□' : chars.join('')
    if (level === 1) return chars[0] + '□'.repeat(chars.length - 1)
    // level 2：保留首尾
    return chars[0] + '□'.repeat(chars.length - 2) + chars[chars.length - 1]
}

/** 判断一个主题名是否匹配掩码 */
export function matchMask(name, mask) {
    const a = [...String(name || '')]
    const b = [...String(mask || '')]
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (b[i] !== '□' && a[i] !== b[i]) return false
    }
    return true
}

/** 掩码安全校验：至少 7 个主题名命中，且掩码本身不是角色名或别名 */
export function isSafeThemeHint(mask, allThemeNames, roleNames = [], aliasMap = {}) {
    if (!mask) return false
    const hits = (allThemeNames || []).filter(n => matchMask(n, mask)).length
    if (hits < Math.ceil(1 / SAFE_MAX_UNIQUENESS)) return false
    if (roleNames.some(r => mask.includes(r))) return false
    if (aliasMap[mask]) return false
    return true
}

function maskUniqueness(mask, allThemeNames) {
    if (!mask) return 1
    const hits = (allThemeNames || []).filter(n => matchMask(n, mask)).length
    return hits > 0 ? 1 / hits : 1
}

/**
 * 从角色基础数据构建 uniqueness 统计上下文（纯计算，可进程级缓存）。
 * @param {Array<{name:string, extra:object}>} roles
 * @param {{food:string[], constellation:string[]}} themeNames
 * @param {string[]} roleNames
 * @param {Object} aliasMap
 * @param {Map<number, number>} [slotCounts] cons-N 的拥有角色数
 */
export function buildHintContext(roles, themeNames, roleNames = [], aliasMap = {}, slotCounts = null) {
    const attrs = ['star', 'element', 'weapon', 'region', 'allegiance', 'astro', 'title', 'birth', 'birthMonth']
    const attrCounts = Object.fromEntries(attrs.map(k => [k, new Map()]))
    for (const { extra } of roles) {
        if (!extra) continue
        const values = {
            star: extra.star != null ? String(extra.star) : null,
            element: extra.element,
            weapon: extra.weapon,
            region: extra.region,
            allegiance: extra.allegiance,
            astro: extra.astro,
            title: extra.title,
            birth: formatBirth(extra.birth),
            birthMonth: birthMonth(extra.birth),
        }
        for (const [k, v] of Object.entries(values)) {
            if (v) attrCounts[k].set(String(v), (attrCounts[k].get(String(v)) || 0) + 1)
        }
    }
    return {
        attrCounts,
        themeNames: themeNames || { food: [], constellation: [] },
        themeCounts: {
            food: buildValueCounts(themeNames?.food || []),
            constellation: buildValueCounts(themeNames?.constellation || []),
        },
        roleNames,
        aliasMap,
        slotCounts: slotCounts || new Map(),
    }
}

/** 生成一种模式下的全部候选提示项 */
export function buildHintCandidates({ baseMode, extra, iconFile, context, role }) {
    if (!extra || !context) return []
    const { attrCounts, themeNames, themeCounts, roleNames, aliasMap, slotCounts } = context
    const allTheme = themeNames[baseMode] || []
    const themeCount = themeCounts[baseMode] || new Map()
    const out = []

    // ---------- L0 主题线索 ----------
    if (baseMode === 'food' && extra.specialDish) {
        const dish = String(extra.specialDish)
        const chars = [...dish]
        const sameLen = allTheme.filter(n => [...String(n)].length === chars.length).length
        out.push({
            key: 'theme_len', label: '料理线索', tier: 0,
            value: `这道特色料理名共 ${chars.length} 字`,
            uniqueness: sameLen > 0 ? 1 / sameLen : 1,
        })
        const m1 = maskThemeName(dish, 1)
        const m2 = maskThemeName(dish, 2)
        if (m1) {
            out.push({
                key: 'theme_mask1', label: '料理线索', tier: 0,
                value: `共 ${chars.length} 字，首字「${chars[0]}」`,
                uniqueness: maskUniqueness(m1, allTheme),
            })
        }
        if (m2 && isSafeThemeHint(m2, allTheme, roleNames, aliasMap)) {
            out.push({
                key: 'theme_mask2', label: '料理线索', tier: 0,
                value: `料理名：${m2}`,
                uniqueness: maskUniqueness(m2, allTheme),
            })
        }
        for (const word of FOOD_CATEGORY_WORDS) {
            if (!dish.includes(word)) continue
            const count = allTheme.filter(n => String(n).includes(word)).length
            if (count >= Math.ceil(1 / SAFE_MAX_UNIQUENESS)) {
                out.push({
                    key: `theme_cat_${word}`, label: '料理线索', tier: 0,
                    value: `料理名中含「${word}」`,
                    uniqueness: 1 / count,
                })
            }
        }
    } else if (baseMode === 'constellation') {
        const slot = iconSlot(iconFile)
        if (slot > 0) {
            const roleCount = slotCounts.get(slot) || Math.max(1, roleNames.length - 2)
            out.push({
                key: 'theme_slot', label: '命座线索', tier: 0,
                value: `这是某角色的第 ${slot} 命之座图标`,
                uniqueness: 1 / roleCount,
            })
        }
        if (extra.astro) {
            const astro = String(extra.astro)
            const chars = [...astro]
            out.push({
                key: 'theme_len', label: '命座线索', tier: 0,
                value: `命座名共 ${chars.length} 字`,
                uniqueness: maskUniqueness('□'.repeat(chars.length), allTheme),
            })
            const m1 = maskThemeName(astro, 1)
            const m2 = maskThemeName(astro, 2)
            if (m1 && isSafeThemeHint(m1, allTheme, roleNames, aliasMap)) {
                out.push({
                    key: 'theme_mask1', label: '命座线索', tier: 0,
                    value: `命座名：${m1}`,
                    uniqueness: maskUniqueness(m1, allTheme),
                })
            }
            if (m2 && isSafeThemeHint(m2, allTheme, roleNames, aliasMap)) {
                out.push({
                    key: 'theme_mask2', label: '命座线索', tier: 0,
                    value: `命座名：${m2}`,
                    uniqueness: maskUniqueness(m2, allTheme),
                })
            }
        }
    }
    else if (baseMode === 'talent') {
        const slot = iconSlot(iconFile)
        if (slot > 0) {
            out.push({
                key: 'theme_slot', label: '天赋线索', tier: 0,
                value: `这是某角色的第 ${slot + 1} 个固有天赋图标`,
                uniqueness: 1 / Math.max(1, roleNames.length),
            })
        }
        const talent = context.talentInfo?.[role]?.[slot]
        if (talent) {
            const allDescs = Object.values(context.talentInfo || {})
                .flat().map(t => t?.desc || '')
            for (const kw of TALENT_KEYWORDS) {
                if (!talent.desc?.includes(kw)) continue
                const count = allDescs.filter(d => d.includes(kw)).length
                if (count >= Math.ceil(1 / SAFE_MAX_UNIQUENESS)) {
                    out.push({
                        key: `talent_kw_${kw}`, label: '天赋线索', tier: 0,
                        value: `这个天赋涉及「${kw}」`,
                        uniqueness: 1 / count,
                    })
                }
            }
            if (talent.name) {
                const name = String(talent.name)
                const chars = [...name]
                const sameLen = allTheme.filter(n => [...String(n)].length === chars.length).length
                out.push({
                    key: 'theme_len', label: '天赋线索', tier: 0,
                    value: `固有天赋名共 ${chars.length} 字`,
                    uniqueness: sameLen > 0 ? 1 / sameLen : 1,
                })
                const m1 = maskThemeName(name, 1)
                const m2 = maskThemeName(name, 2)
                if (m1 && isSafeThemeHint(m1, allTheme, roleNames, aliasMap)) {
                    out.push({
                        key: 'theme_mask1', label: '天赋线索', tier: 0,
                        value: `固有天赋名：${m1}`,
                        uniqueness: maskUniqueness(m1, allTheme),
                    })
                }
                if (m2 && isSafeThemeHint(m2, allTheme, roleNames, aliasMap)) {
                    out.push({
                        key: 'theme_mask2', label: '天赋线索', tier: 0,
                        value: `固有天赋名：${m2}`,
                        uniqueness: maskUniqueness(m2, allTheme),
                    })
                }
                out.push({
                    key: 'theme_full', label: '固有天赋名', tier: 3,
                    value: name,
                    uniqueness: uniquenessOf(themeCount, name),
                })
            }
        }
    }

    // ---------- L1 宽分类 ----------
    const addL1 = (key, label, value, countKey, raw) => {
        if (!value) return
        out.push({
            key, label, value, tier: 1,
            uniqueness: uniquenessOf(attrCounts[countKey], raw),
        })
    }
    addL1('star', '稀有度', formatStar(extra.star), 'star', extra.star != null ? String(extra.star) : null)
    addL1('element', '元素属性', extra.element, 'element', extra.element)
    addL1('weapon', '武器类型', extra.weapon, 'weapon', extra.weapon)
    addL1('region', '所属地区', extra.region, 'region', extra.region)

    // ---------- L2 中区分：仅保留安全值 ----------
    if (extra.allegiance) {
        const u = uniquenessOf(attrCounts.allegiance, extra.allegiance)
        if (u <= SAFE_MAX_UNIQUENESS) {
            out.push({ key: 'allegiance', label: '所属', value: extra.allegiance, tier: 2, uniqueness: u })
        }
    }
    const month = birthMonth(extra.birth)
    if (month) {
        const u = uniquenessOf(attrCounts.birthMonth, month)
        if (u <= SAFE_MAX_UNIQUENESS) {
            out.push({ key: 'birth_month', label: '生日月份', value: month, tier: 2, uniqueness: u })
        }
    }

    // ---------- L3 高区分：仅简单档最后一条 ----------
    if (extra.title) {
        out.push({ key: 'title', label: '称号', value: extra.title, tier: 3, uniqueness: uniquenessOf(attrCounts.title, extra.title) })
    }
    const birth = formatBirth(extra.birth)
    if (birth) {
        out.push({ key: 'birth', label: '生日', value: birth, tier: 3, uniqueness: uniquenessOf(attrCounts.birth, birth) })
    }
    if (baseMode !== 'constellation' && extra.astro) {
        out.push({ key: 'astro', label: '命之座', value: extra.astro, tier: 3, uniqueness: uniquenessOf(attrCounts.astro, extra.astro) })
    }
    if (baseMode !== 'food' && extra.specialDish) {
        out.push({ key: 'specialDish', label: '特色料理', value: extra.specialDish, tier: 3, uniqueness: uniquenessOf(themeCounts.food, extra.specialDish) })
    }
    const fullTheme = baseMode === 'food' ? extra.specialDish : extra.astro
    if (fullTheme) {
        out.push({
            key: 'theme_full', label: baseMode === 'food' ? '特色料理名' : '命之座名',
            value: fullTheme, tier: 3, uniqueness: uniquenessOf(themeCount, fullTheme),
        })
    }

    return out
}

function shuffle(items, rng) {
    const arr = [...items]
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1))
        ;[arr[i], arr[j]] = [arr[j], arr[i]]
    }
    return arr
}

function sortTier(items, recentKeys, rng) {
    return [...items].sort((a, b) => {
        if (a.uniqueness !== b.uniqueness) return a.uniqueness - b.uniqueness
        const pa = recentKeys.includes(a.key) ? 1 : 0
        const pb = recentKeys.includes(b.key) ? 1 : 0
        if (pa !== pb) return pa - pb
        return rng() - 0.5
    })
}

/**
 * 规划一条完整的提示序列。
 * @returns {Array<{key:string, label:string, value:string, tier:number, uniqueness:number}>}
 */
export function planIconHints({ baseMode, extra, iconFile, difficulty = '普通', context, role, recentKeys = [], rng = Math.random }) {
    const cfg = DIFFICULTY_CONFIG[difficulty] || DIFFICULTY_CONFIG['普通']
    const candidates = buildHintCandidates({ baseMode, extra, iconFile, context, role })
    const safe = candidates.filter(c => c.uniqueness <= SAFE_MAX_UNIQUENESS)
    const l0Raw = shuffle(sortTier(safe.filter(c => c.tier === 0), recentKeys, rng), rng)
    // 机制关键词（烹饪/重击/体力…）比长度/掩码更有信息感，优先作为首条主题线索
    const kwPriority = item => (item.key.startsWith('talent_kw_') || item.key.startsWith('theme_cat_')) ? 0 : 1
    const l0 = [...l0Raw].sort((a, b) => kwPriority(a) - kwPriority(b))
    const l1 = shuffle(sortTier(safe.filter(c => c.tier === 1), recentKeys, rng), rng)
    const l2 = shuffle(sortTier(safe.filter(c => c.tier === 2), recentKeys, rng), rng)
    const l3 = cfg.allowL3 ? shuffle(candidates.filter(c => c.tier === 3 && c.key === 'theme_full'), rng) : []

    let order
    if (difficulty === '简单') {
        order = [l1[0], l0[0], ...l1.slice(1), ...l2, ...l0.slice(1), l3[0]]
    } else {
        order = [l0[0], ...l1, ...l0.slice(1), ...l2]
    }
    const seen = new Set()
    const plan = []
    for (const item of order) {
        if (!item || seen.has(item.key)) continue
        seen.add(item.key)
        plan.push(item)
        if (plan.length >= cfg.maxHints) break
    }
    // 简单档保证最后一条是主题全名（送分放在最后一级）
    if (cfg.allowL3 && l3[0] && plan.length && plan[plan.length - 1].key !== l3[0].key) {
        plan[plan.length - 1] = l3[0]
    }
    return plan
}

/** 按 cursor 生成提示文案，格式与旧版 buildHintMessage 完全一致 */
export function formatIconHintMessage({ plan = [], cursor = 0, modeName = '猜角色' }) {
    const revealed = plan.slice(0, Math.min(cursor, plan.length))
    const parts = [`【${modeName}猜角色】\n`]
    for (const h of revealed) parts.push(`${h.label}：${h.value}\n`)
    parts.push(revealed.length < plan.length ? '\n发送 #提示 获取更多信息' : '\n所有提示已给出，请作答！')
    return parts
}

/**
 * 猜错诊断：仅当输入能解析到已知角色，且存在安全且有区分度的维度差异时给提示。
 * @returns {string|null}
 */
export function diagnoseWrongGuess({ wrongName, wrongExtra, answerExtra, attrCounts }) {
    if (!wrongName || !wrongExtra || !answerExtra || !attrCounts) return null
    const dims = [
        ['element', '元素'],
        ['weapon', '武器'],
        ['region', '所属地区'],
        ['star', '稀有度'],
    ]
    for (const [key, label] of dims) {
        const a = answerExtra[key] != null ? String(answerExtra[key]) : null
        const b = wrongExtra[key] != null ? String(wrongExtra[key]) : null
        if (!a || !b || a === b) continue
        if (uniquenessOf(attrCounts[key], a) > SAFE_MAX_UNIQUENESS) continue
        return `不对哦，TA 的${label}和「${wrongName}」不一样~`
    }
    return null
}
