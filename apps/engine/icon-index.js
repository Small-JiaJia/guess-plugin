// ============================================================
// 模块：图标索引与提示安全性度量（纯计算）
// 职责：按内容指纹识别跨角色撞车图标，按属性值共享人数计算 uniqueness
// 约束：不联网、不读盘、不修改入参，零外部依赖
// 路径：./plugins/guess-plugin/apps/engine/icon-index.js
// ============================================================

/** 安全阈值：uniqueness <= 0.15，即至少 7 个角色共享该值 */
export const SAFE_MAX_UNIQUENESS = 0.15

/** uniqueness = 1 / 共享该值的角色数；1 表示一锤定音 */
export function uniquenessOf(counts, value) {
    if (!value) return 1
    const count = counts.get(value) || 0
    return count > 0 ? 1 / count : 1
}

/** 统计一组值的出现次数 */
export function buildValueCounts(values) {
    const counts = new Map()
    for (const value of values) {
        if (!value) continue
        const key = String(value)
        counts.set(key, (counts.get(key) || 0) + 1)
    }
    return counts
}

/**
 * 构建图标指纹倒排索引。
 * @param {Array<{role:string, baseMode:string, file:string, hash:string}>} entries
 * @returns {{
 *   hashToEntries: Map<string, Array>,
 *   crossRoleHashes: Set<string>,
 *   byRole: Map<string, Map<string, Array>>
 * }}
 */
export function buildIconHashIndex(entries = []) {
    const hashToEntries = new Map()
    const byRole = new Map()

    for (const entry of entries) {
        if (!entry?.hash) continue
        if (!hashToEntries.has(entry.hash)) hashToEntries.set(entry.hash, [])
        hashToEntries.get(entry.hash).push(entry)

        if (!byRole.has(entry.role)) byRole.set(entry.role, new Map())
        const perMode = byRole.get(entry.role)
        if (!perMode.has(entry.baseMode)) perMode.set(entry.baseMode, [])
        perMode.get(entry.baseMode).push(entry)
    }

    const crossRoleHashes = new Set()
    for (const [hash, list] of hashToEntries) {
        const roles = new Set(list.map(e => e.role))
        if (roles.size > 1) crossRoleHashes.add(hash)
    }

    return { hashToEntries, crossRoleHashes, byRole }
}

/** 判断一个图标是否跨角色撞车 */
export function isCollision(hashIndex, hash) {
    return !!(hash && hashIndex?.crossRoleHashes?.has(hash))
}

/** 从 cons-N.webp / passive-N.webp 解析槽位号，其余返回 0 */
export function iconSlot(file) {
    const match = String(file || '').match(/(?:cons|passive)-(\d+)\.webp$/i)
    return match ? Number(match[1]) : 0
}
