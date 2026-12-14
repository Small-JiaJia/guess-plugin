/**
 * 角色名自动生成层（第一层）。
 *
 * 设计目标
 * ---------
 * `data/roleId.js` 是人工维护的别名表，其中社区俗称（胡桃、桃、核桃、蝴蝶）
 * 三个数据源都给不出，只能人工积累。但「官方词」是完全可以自动生成的：
 *
 *   主名        胡桃
 *   英文名      Hu Tao / hu tao / HuTao
 *   称号        雪霁梅香
 *   所属        往生堂
 *   命之座      引蝶座
 *   地区        璃月
 *   中文 CV     陶典
 *
 * 这一层把这些官方词自动产出，人工层只需专注社区俗称。
 * 合并时人工层优先，自动层只做补充，因此不会冲掉手工成果。
 *
 * 数据来源
 * ---------
 * 全部来自 genshin-db（经 character-data.js 的 buildFromGenshinDb），
 * **不依赖** resources/genshin/character/{角色}/data.json ——
 * 那批文件后续会被删除，不能作为数据源。
 *
 * 版本分组
 * ---------
 * 按 genshin-db 的 version 字段归入大版本（1.0 / 2.0 / ...），
 * 与原 roleId.js 的「// 6.0」这类分节注释保持一致。
 */

import { buildFromGenshinDb } from './character-data.js'

/** 自动层不收录的词（占位符 / 无意义值） */
const PLACEHOLDER_VALUES = new Set(['', '——', '-', '?', 'undefined', 'null', '未知'])

function isUsable(value) {
    return typeof value === 'string'
        && value.trim().length > 0
        && !PLACEHOLDER_VALUES.has(value.trim())
}

/**
 * 建立 游戏ID -> 英文名 映射。
 *
 * characterData 里的 abbr 其实是中文名，拿不到英文名；
 * genshin-db 只有英文条目，但带 id 字段。
 * 因此用 id 做桥接：characterData(中文+id) <-> genshin-db(id+英文)。
 *
 * 重要：结果会被缓存。因为 buildFromGenshinDb() 会全局切换 genshin-db
 * 的语言为中文，一旦切换，本进程内再也取不到英文名。首次取到后必须留存。
 *
 * @param {object} genshindb 已加载的 genshin-db 实例
 * @returns {Map<string, {en:string, version:string}>}
 */
let _enMapCache = null

export function buildEnglishNameMap(genshindb) {
    if (_enMapCache) return _enMapCache

    const map = new Map()
    if (!genshindb) return map

    /**
     * buildFromGenshinDb() 会把 genshin-db 的 resultLanguage 永久设为中文，
     * 之后 characters('Hu Tao') 会返回中文条目。
     * 这里显式切回英文再查询，保证无论调用顺序如何都能拿到英文名。
     */
    try {
        genshindb.setOptions({
            resultLanguage: 'English',
            queryLanguages: ['English'],
        })
    } catch { /* 老版本可能不支持该选项，忽略 */ }

    const names = genshindb.characters('names', { matchCategories: true })
    for (const en of names) {
        const c = genshindb.characters(en)
        if (c?.name && c?.id !== undefined) {
            // 切回英文后 name 应是英文；若仍是中文说明切换失败
            map.set(String(c.id), { en: c.name, version: c.version })
        }
    }

    // 只在确实取到数据时缓存，避免把空结果锁死
    if (map.size > 0) _enMapCache = map
    return map
}

/** 取大版本号：1.3 -> "1.0"，6 -> "6.0" */
export function majorVersion(ver) {
    if (ver === undefined || ver === null || ver === '') return null
    const num = Number.parseFloat(String(ver))
    if (!Number.isFinite(num)) return null
    return `${Math.floor(num)}.0`
}

/**
 * 生成单个角色的官方词列表（不含社区俗称）。
 *
 * @param {string} name 中文主名
 * @param {object} data characterData 形状
 * @param {{en:string}|null} [enInfo] 英文名信息（来自 genshin-db，按 id 关联）
 * @returns {string[]} 去重后的名称列表，首项固定为主名
 */
export function buildOfficialAliases(name, data, enInfo = null) {
    const out = []
    const push = value => {
        if (!isUsable(value)) return
        const v = value.trim()
        if (!out.includes(v)) out.push(v)
    }

    // 主名必须排第一（game-data 用 arr[0] 作为主名）
    push(name)

    // 英文名及常见大小写变体：玩家输入大小写不敏感
    if (enInfo?.en) {
        const en = enInfo.en
        push(en)                       // Hu Tao
        push(en.toLowerCase())         // hu tao
        push(en.replace(/\s+/g, ''))   // HuTao
        // 去掉中间名的简写：Hu Tao -> HuTao 已覆盖
    }

    if (data) {
        // 专属设定词（一个角色独有，可安全用作别名）
        push(data.title)        // 称号：雪霁梅香
        push(data.astro)        // 命之座：引蝶座
        push(data.cncv)         // 中文 CV：陶典
    }

    return out
}

/**
 * 从 genshin-db 生成完整的自动层。
 *
 * @param {object} [genshindb] genshin-db 实例，用于补充英文名。
 *   不传时只产出中文官方词（英文名缺失但不影响主流程）。
 * @returns {{ byVersion: object, all: object, multiValue: object, meta: object }}
 *   byVersion  { "1.0": { "胡桃": ["胡桃", "Hu Tao", ...] }, ... }
 *   all        拍平后的 { 角色名: [名称...] }（已剔除多值词）
 *   multiValue { 名称: [角色名...] } 一名对多角色（多为 CV），不进唯一别名
 *   meta       统计信息
 *
 * 说明：region / allegiance 不在这里输出。
 * `#提示` 直接读 cache/characterData.json，与这里同源，
 * 单独存一份没有增量价值。
 */
export function buildAutoRoleData(genshindb = null, presetEnMap = null) {
    /**
     * 重要：必须先取英文名，再调 buildFromGenshinDb()。
     *
     * character-data.js 的 buildFromGenshinDb() 内部会调用
     * genshindb.setOptions({ language: 'ChineseSimplified' })，
     * 那是**全局**状态切换。一旦执行，后续 genshin-db 查询全部返回中文，
     * 英文名就再也取不到了（characters('Hu Tao').name 会变成 '胡桃'）。
     *
     * presetEnMap 用于调用方已经提前算好的场景（如启动流程），
     * 避免因调用顺序导致英文名丢失。
     */
    const enMap = presetEnMap || buildEnglishNameMap(genshindb)

    const generated = buildFromGenshinDb()
    const raw = {}
    let aliasCount = 0

    for (const [name, data] of Object.entries(generated)) {
        if (!name || !name.trim()) continue
        raw[name] = buildOfficialAliases(name, data, enMap.get(String(data?.id)))
    }

    /**
     * 地区与所属**一律不进别名**。
     *
     * 两者都是「地点 / 组织」语义，不是角色标识：
     *   地区  璃月(21人) / 蒙德(24人) / 稻妻(17人)
     *   所属  西风骑士团(12人) / 往生堂 / 奥藏山 / 月海亭
     *
     * 即便某个所属只对应 1 个角色，也不能收录。原因：
     *   「往生堂」在数据里只挂着胡桃（钟离的 allegiance 填的是「璃月港」），
     *   但玩家输入「往生堂」很可能想的是钟离，会命中胡桃 —— 错误匹配。
     *   同理「须弥教令院」只挂艾尔海森，实际该机构角色众多。
     *
     * 判定一个词能否当别名，标准是「它是否唯一指向这个角色」，
     * 而不是「当前数据里恰好只有它一个人填了这个值」。
     * 地点/组织天然不具备这种唯一性，所以整体排除。
     */
    const cdFields = new Set()
    for (const data of Object.values(generated)) {
        if (isUsable(data?.region)) cdFields.add(data.region.trim())
        if (isUsable(data?.allegiance)) cdFields.add(data.allegiance.trim())
    }

    // 兜底：万一别名里混入了地点/组织名，剔除
    for (const [name, names] of Object.entries(raw)) {
        const filtered = names.filter((n, i) => i === 0 || !cdFields.has(n))
        if (filtered.length !== names.length) raw[name] = filtered
    }

    /**
     * 处理「一个名称对应多个角色」的情况。
     *
     * 最典型的是 CV：陶典同时配音胡桃和杜林，这完全正常，
     * 不是数据错误。但这类名称**不能作为唯一匹配键**——
     * 玩家输入「陶典」无法确定指的是哪个角色，若硬塞进 aliasMap
     * 会变成「最后写入的那个独占」，属于静默的错误匹配。
     *
     * 所以区分处理：
     *   multiValue  记录「名称 -> [角色...]」，保留信息供查询/提示使用
     *   all         每个角色只保留唯一名称，保证 aliasMap 无歧义
     *
     * 主名（arr[0]）永远保留，因为它是角色的唯一标识。
     */
    const nameToRoles = {}
    for (const [role, names] of Object.entries(raw)) {
        for (const n of names) (nameToRoles[n] ||= []).push(role)
    }

    const multiValue = {}
    for (const [n, roles] of Object.entries(nameToRoles)) {
        if (roles.length > 1) multiValue[n] = roles
    }

    const all = {}
    for (const [role, names] of Object.entries(raw)) {
        const kept = names.filter(n => {
            // 主名保留
            if (n === role) return true
            // 多值名称不进唯一映射（但仍记录在 multiValue 里）
            return !multiValue[n]
        })
        all[role] = kept
        aliasCount += kept.length
    }

    // 按版本分组
    const byVersion = {}
    for (const [name, names] of Object.entries(all)) {
        const major = majorVersion(generated[name]?.ver) || '未知'
        if (!byVersion[major]) byVersion[major] = {}
        byVersion[major][name] = names
    }

    // 版本键排序：数值升序，"未知" 排最后
    const sorted = {}
    for (const key of Object.keys(byVersion).sort((a, b) => {
        if (a === '未知') return 1
        if (b === '未知') return -1
        return Number.parseFloat(a) - Number.parseFloat(b)
    })) {
        sorted[key] = byVersion[key]
    }

    return {
        byVersion: sorted,
        all,
        multiValue,
        meta: {
            characters: Object.keys(all).length,
            names: aliasCount,
            versions: Object.keys(sorted),
            multiValue: Object.keys(multiValue).length,
            generatedAt: Date.now(),
        },
    }
}

/**
 * 把自动层转成 game-data.js 需要的 { roleNames, aliasMap } 形状。
 *
 * 注意：这里只产出自动层。实际使用时需与人工层合并，
 * 且人工层优先（见 mergeWithManual）。
 */
export function toAliasMap(autoAll) {
    const roleNames = []
    const aliasMap = {}
    for (const [name, names] of Object.entries(autoAll)) {
        roleNames.push(name)
        for (const alias of names) {
            if (!aliasMap[alias]) aliasMap[alias] = name
        }
    }
    return { roleNames, aliasMap }
}

/**
 * 合并自动层与人工层，人工层优先。
 *
 * @param {object} manualAll 人工层 { 角色名: [名称...] } 或 { id: [名称...] }
 * @param {object} autoAll   自动层 { 角色名: [名称...] }
 */
export function mergeWithManual(manualAll, autoAll) {
    const merged = {}

    // 先铺自动层
    for (const [name, names] of Object.entries(autoAll || {})) {
        merged[name] = [...names]
    }

    // 人工层覆盖/追加
    for (const arr of Object.values(manualAll || {})) {
        if (!Array.isArray(arr) || !arr.length || !arr[0]) continue
        const mainName = arr[0]
        const existing = merged[mainName] || []
        const combined = [...arr]
        for (const a of existing) if (!combined.includes(a)) combined.push(a)
        merged[mainName] = combined
    }

    return merged
}

/**
 * 生成并写入 cache/role-data-auto.js。
 *
 * 产物按大版本分组，与原 roleId.js 的「// 6.0」分节注释保持一致，
 * 方便人工对照检查。
 *
 * @param {object} [genshindb] genshin-db 实例
 * @returns {object} buildAutoRoleData 的结果
 */
export async function writeAutoRoleData(genshindb = null, presetEnMap = null) {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const { AUTO_ROLE_DATA_FILE } = await import('../shared/paths.js')

    const result = buildAutoRoleData(genshindb, presetEnMap)

    fs.mkdirSync(path.dirname(AUTO_ROLE_DATA_FILE), { recursive: true })
    fs.writeFileSync(AUTO_ROLE_DATA_FILE, renderAutoRoleDataFile(result), 'utf8')
    return result
}

/**
 * 读取已生成的自动层。
 *
 * 文件不存在时返回 null（调用方应退回纯人工层，不影响主流程）。
 */
export async function loadAutoRoleData() {
    const fs = await import('node:fs')
    const { pathToFileURL } = await import('node:url')
    const { AUTO_ROLE_DATA_FILE } = await import('../shared/paths.js')

    if (!fs.existsSync(AUTO_ROLE_DATA_FILE)) return null
    try {
        const url = pathToFileURL(AUTO_ROLE_DATA_FILE).href + '?t=' + Date.now()
        const mod = await import(url)
        const byVersion = mod.byVersion || mod.default || {}

        // 拍平一份 { 角色名: [名称...] }，方便调用方直接查
        const all = {}
        for (const roles of Object.values(byVersion)) {
            for (const [name, names] of Object.entries(roles)) all[name] = names
        }

        return {
            byVersion,
            all,
            multiValue: mod.multiValue || {},
            meta: mod.meta || {},
        }
    } catch {
        // 文件损坏时安全降级：当作没有自动层
        return null
    }
}

/**
 * 完整流程：初始化 genshin-db -> 生成 -> 写文件。
 * 供启动流程和手动调用。
 */
export async function updateRoleDataAuto() {
    const mod = await import('genshin-db')
    const genshindb = mod.default || mod
    // 先取英文映射，再生成（避免 buildFromGenshinDb 切换语言后取不到）
    const enMap = buildEnglishNameMap(genshindb)
    return writeAutoRoleData(genshindb, enMap)
}

/**
 * 把生成结果序列化成文件内容。
 * 抽出来是为了让异步/同步两条路径共用同一份格式定义。
 */
function renderAutoRoleDataFile(result) {
    const lines = [
        '/**',
        ' * 角色名自动生成层（请勿手工编辑）。',
        ' *',
        ' * 重建方式：await updateRoleDataAuto()',
        ' *',
        ' * 只含官方词：主名 / 英文名 / 称号 / 命之座 / 中文CV(无冲突者)。',
        ' * 地区不进别名（对应多个角色）；所属按人数分流，专属词才收录。',
        ' * 社区俗称请维护在 data/roleId.js。',
        ' *',
        ` * 生成时间: ${new Date().toISOString()}`,
        ` * 角色数: ${result.meta.characters}  名称数: ${result.meta.names}`,
        ` * 一名称对应多角色（多为 CV）: ${result.meta.multiValue} 个，见 multiValue`,
        ' */',
        '',
        '/**',
        ' * 一个名称对应多个角色（如 CV 陶典配音胡桃和杜林）。',
        ' * 这属于正常情况，但不能作为唯一匹配键，故不进 byVersion 的别名列表。',
        ' */',
        'export const multiValue = ' + JSON.stringify(result.multiValue, null, 2),
        '',
        'export const byVersion = {',
    ]

    for (const [ver, roles] of Object.entries(result.byVersion)) {
        lines.push(`  // ${ver}`)
        lines.push(`  ${JSON.stringify(ver)}: {`)
        for (const [name, names] of Object.entries(roles)) {
            lines.push(`    ${JSON.stringify(name)}: ${JSON.stringify(names)},`)
        }
        lines.push('  },')
    }
    lines.push('};', '')
    lines.push('export const meta = ' + JSON.stringify(result.meta, null, 2), '')
    lines.push('export default byVersion', '')
    return lines.join('\n')
}

/** 进行中的重建任务，用于并发去重（与 character-data.js 的 updateTask 对齐） */
let autoUpdateTask = null

/**
 * 启动时自动维护自动层。
 *
 * 策略：角色数量有变化才重建，避免每次启动都写文件。
 * 角色数量是 genshin-db 版本升级最直接的信号（新角色上线）。
 *
 * 并发去重：重复调用会复用同一个 Promise，不会重复写盘。
 * 任务结束后置回 null，保证后续（如手动重建）仍可再次触发。
 */
export function startRoleDataAutoUpdate() {
    if (autoUpdateTask) return autoUpdateTask
    autoUpdateTask = doRoleDataAutoUpdate().finally(() => { autoUpdateTask = null })
    return autoUpdateTask
}

async function doRoleDataAutoUpdate() {
    try {
        const fs = await import('node:fs')
        const path = await import('node:path')
        const { AUTO_ROLE_DATA_FILE } = await import('../shared/paths.js')

        const mod = await import('genshin-db')
        const genshindb = mod.default || mod

        /**
         * 必须在任何 buildFromGenshinDb() 调用之前取英文映射。
         *
         * buildFromGenshinDb 会 setOptions({language:'ChineseSimplified'})，
         * 那是全局状态；一旦切换，characters('Hu Tao').name 会返回「胡桃」，
         * 英文名就永久取不到了（表现为名称数从 720 掉到 454）。
         *
         * 这里把 enMap 作为参数显式传下去，而不是让 writeAutoRoleData
         * 内部再取一次，避免顺序依赖。
         */
        const enMap = buildEnglishNameMap(genshindb)
        const fingerprint = String(enMap.size)

        const stampFile = path.join(path.dirname(AUTO_ROLE_DATA_FILE), 'role-data-auto.stamp')
        let previous = null
        try { previous = fs.readFileSync(stampFile, 'utf8').trim() } catch { /* 首次运行 */ }

        // 已是最新且文件存在 -> 跳过
        if (previous === fingerprint && fs.existsSync(AUTO_ROLE_DATA_FILE)) {
            logger?.info('[猜角色] 自动层已是最新，跳过重建')
            return { skipped: true, characters: enMap.size }
        }

        const result = await writeAutoRoleData(genshindb, enMap)
        fs.writeFileSync(stampFile, fingerprint, 'utf8')
        logger?.info(
            `[猜角色] 自动层已重建：${result.meta.characters} 角色 / ${result.meta.names} 名称`
            + ` / 版本 ${result.meta.versions.join(',')}`
        )
        return result
    } catch (err) {
        // 自动层失败不应阻断插件启动，人工层仍可用
        logger?.warn?.('[猜角色] 自动层重建失败，退回人工层', err?.message || err)
        return null
    }
}

/** 仅供测试 */
export const _internals = {
    isUsable,
    PLACEHOLDER_VALUES,
}
