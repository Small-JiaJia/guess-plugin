// ============================================================
// 模块：多语言选项求解器（纯计算）
// 职责：从角色多语言名称中生成 6 个真实、字形多样、无同形碰撞的选项
// 约束：不联网、不读盘、不修改 genshin-db 全局状态，零外部依赖
// 路径：./plugins/guess-plugin/apps/engine/language-options.js
// ============================================================

const CORE_LANGS = ['ChineseSimplified', 'English', 'Japanese', 'Korean', 'Russian']
const RARE_LANGS = ['German', 'Spanish', 'French', 'Indonesian', 'Portuguese', 'Thai', 'Vietnamese']
const VARIANT_LANGS = ['ChineseTraditional']
const ALL_LANGS = [...CORE_LANGS, ...VARIANT_LANGS, ...RARE_LANGS]

// 正确答案只从「中文 5% + 核心非中文 4 语」抽；稀有语种仅作干扰项彩蛋
const ANSWER_LANGS = ['English', 'Japanese', 'Korean', 'Russian']
const CHINESE_CORRECT_RATE = 0.05
const RARE_SLOT_RATE = 0.70

// 繁简共享字符比例 >= 该阈值时，视为简体玩家零辨识成本，与简中锚点互斥
const HIGH_LEGIBILITY_RATIO = 0.70

const DEFAULT_OPTION_COUNT = 6
const SOLVE_ROUNDS = 1

const isRare = lang => RARE_LANGS.includes(lang)

/** 按名称文本判定实际字形，而非按语言代码推断 */
export function detectScript(name) {
    if (!name) return 'unknown'
    if (/[\u3040-\u30ff]/.test(name)) return 'kana'
    if (/[\uac00-\ud7af]/.test(name)) return 'hangul'
    if (/[\u0400-\u04ff]/.test(name)) return 'cyrillic'
    if (/[\u0e00-\u0e7f]/.test(name)) return 'thai'
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(name)) return 'han'
    if (/[A-Za-z]/.test(name)) return 'latin'
    return 'other'
}

/** 繁简共享字符比例：用于识别「相似度太高」的繁体名 */
export function sharedRatio(a, b) {
    const left = String(a || '')
    const right = String(b || '')
    if (!left.length || !right.length) return 0
    const chars = new Set(right)
    let same = 0
    for (const ch of left) if (chars.has(ch)) same++
    return same / Math.max(left.length, right.length)
}

const normalize = name => String(name || '').trim().toLowerCase().replace(/\s+/g, '')

function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[arr[i], arr[j]] = [arr[j], arr[i]]
    }
    return arr
}

/** 有效语言：核心/繁体恒有效；稀有语种仅当该角色有独立写法（≠ 英文名） */
function isValidEntry(langs, lang) {
    const name = langs[lang]
    if (!name || !String(name).trim()) return false
    if (CORE_LANGS.includes(lang) || VARIANT_LANGS.includes(lang)) return true
    return normalize(name) !== normalize(langs.English)
}

/**
 * 是否为「简体玩家零辨识成本」的汉字名：
 * - 简体中文恒为是
 * - 繁体中文：与简中共享字符比例 >= 阈值时是（完全相同 54 条 + 高相似 5 条）
 * - 日文名：与简中同形时是（15 条）
 */
export function isZeroCostHan(roleLangs, lang, name) {
    if (detectScript(name) !== 'han') return false
    if (lang === 'ChineseSimplified') return true
    if (lang === 'ChineseTraditional') {
        return sharedRatio(roleLangs.ChineseSimplified, name) >= HIGH_LEGIBILITY_RATIO
    }
    if (lang === 'Japanese') return name === roleLangs.ChineseSimplified
    return false
}

function toEntry(role, lang, roleLangs) {
    const name = roleLangs[lang]
    return {
        role,
        lang,
        name,
        script: detectScript(name),
        norm: normalize(name),
        zeroCostHan: isZeroCostHan(roleLangs, lang, name),
    }
}

/** 构建按语言分组的倒排索引；语言数据变化极慢，可随角色数据缓存 */
export function buildLanguageIndex(roleNames, roleData) {
    const byLang = new Map()
    const all = []
    for (const role of roleNames) {
        const langs = roleData[role]?.langs
        if (!langs) continue
        for (const lang of ALL_LANGS) {
            if (!isValidEntry(langs, lang)) continue
            const entry = toEntry(role, lang, langs)
            if (!byLang.has(lang)) byLang.set(lang, [])
            byLang.get(lang).push(entry)
            all.push(entry)
        }
    }
    return { byLang, all, rare: all.filter(e => isRare(e.lang)) }
}

// 模块级索引缓存：roleData 引用不变时复用，避免每局重建 807 条
let cachedIndex = null
let cachedRoleDataRef = null

function getIndex(roleNames, roleData, index) {
    if (index) return index
    if (cachedIndex && cachedRoleDataRef === roleData) return cachedIndex
    cachedIndex = buildLanguageIndex(roleNames, roleData)
    cachedRoleDataRef = roleData
    return cachedIndex
}

function pickCorrectLang(langs) {
    if (Math.random() < CHINESE_CORRECT_RATE && langs.ChineseSimplified) {
        return 'ChineseSimplified'
    }
    const pool = ANSWER_LANGS.filter(l => langs[l] && String(langs[l]).trim())
    return pool.length ? pool[Math.floor(Math.random() * pool.length)] : 'ChineseSimplified'
}

function scoreOptions(options) {
    const scripts = new Set(options.map(o => o.script))
    const latin = options.filter(o => o.script === 'latin').length
    const rare = options.filter(o => isRare(o.lang)).length
    const correct = options.find(o => o.isCorrect)
    const initialHit = options.filter(o =>
        !o.isCorrect && o.name[0] && correct.name[0] &&
        o.name[0].toLowerCase() === correct.name[0].toLowerCase()
    ).length
    const han = options.filter(o => o.script === 'han').length
    return scripts.size * 10
        - Math.max(0, latin - 2) * 8
        - Math.max(0, han - 2) * 6
        - initialHit * 3
        + rare * 4
        + (options.some(o => o.lang === 'ChineseSimplified') ? 2 : 0)
}

/**
 * 生成 N 个选项；输出结构与原实现一致：{ name, lang, role, isCorrect, script }
 * 返回 null 仅当角色数据不足以凑齐 N 个不同角色
 */
export function buildLanguageOptions({
    targetName,
    roleNames,
    roleData,
    index,
    optionCount = DEFAULT_OPTION_COUNT,
}) {
    const langs = roleData[targetName]?.langs
    if (!langs) return null

    const idx = getIndex(roleNames, roleData, index)
    const correctLang = pickCorrectLang(langs)
    const correctName = langs[correctLang]
    if (!correctName) return null
    const correct = { ...toEntry(targetName, correctLang, langs), isCorrect: true }

    // 配方：4 个核心语种（去掉正确语种）+ 第 5 槽（稀有独立名 / 繁体）
    const slots = CORE_LANGS.filter(l => l !== correctLang)
    const rareLang = idx.rare.length
        ? idx.rare[Math.floor(Math.random() * idx.rare.length)].lang
        : 'ChineseTraditional'
    slots.push(Math.random() < RARE_SLOT_RATE ? rareLang : 'ChineseTraditional')
    shuffle(slots)

    const distractorCount = optionCount - 1
    let best = null
    let bestScore = -Infinity

    for (let round = 0; round < SOLVE_ROUNDS; round++) {
        const usedRoles = new Set([targetName])
        const usedNorms = new Set([correct.norm])
        const chosen = [correct]
        let zeroCostHan = correct.zeroCostHan ? 1 : 0

        // 硬约束：无同形、无重复角色、无英文马甲、零成本汉字名 <= 1
        const accept = e => {
            if (usedRoles.has(e.role) || usedNorms.has(e.norm)) return false
            if (e.zeroCostHan && zeroCostHan >= 1) return false
            return true
        }
        const take = e => {
            chosen.push(e)
            usedRoles.add(e.role)
            usedNorms.add(e.norm)
            if (e.zeroCostHan) zeroCostHan++
        }

        for (const lang of slots) {
            const pool = (idx.byLang.get(lang) || []).filter(accept)
            if (!pool.length) continue
            take(pool[Math.floor(Math.random() * pool.length)])
            if (chosen.length >= optionCount) break
        }

        // 确定性补齐：槽位候选耗尽时按全量有效条目顺序扫描，不触发「干扰项不足」
        if (chosen.length < optionCount) {
            const fallback = shuffle(idx.all.filter(accept))
            for (const e of fallback) {
                if (chosen.length >= optionCount) break
                take(e)
            }
        }

        if (chosen.length === optionCount) {
            const s = scoreOptions(chosen)
            if (s > bestScore) {
                bestScore = s
                best = chosen
            }
        }
    }

    // 正确性自检：若配额导致凑不齐，放宽零成本汉字配额再补一次
    if (!best) {
        const usedRoles = new Set([targetName])
        const usedNorms = new Set([correct.norm])
        const chosen = [correct]
        const fallback = shuffle(idx.all.filter(e => !usedRoles.has(e.role) && !usedNorms.has(e.norm)))
        for (const e of fallback) {
            if (chosen.length >= optionCount) break
            chosen.push(e)
            usedRoles.add(e.role)
            usedNorms.add(e.norm)
        }
        if (chosen.length === optionCount) best = chosen
    }

    if (!best) return null
    return shuffle(best)
}
