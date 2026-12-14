// ============================================================
// 模块：资源解析 (resource-resolver)
// 职责：角色素材的统一寻址，支持跨插件复用 miao-plugin 的图源。
//
// 背景：
//   miao-plugin 的 meta-gs/character/<角色>/ 与本插件 resources/genshin/character/
//   目录结构完全一致（都有 icons/ 与 imgs/）。
//   实测 1973 个重叠文件 MD5 完全相同。
//
// 实际现状（2026-12 清理后，务必按这个理解）：
//   本地 icons/ 已全部删除（1168 个文件，全部与 miao 重复）。
//   本地 imgs/ 只剩 357 个文件，且都是 miao 不提供的三类：
//     portrait*.png / Introduction.png / Activityillustration*.png
//   这三类**只有剪影玩法读取**，且是直接拼路径读的，不走本模块。
//
//   因此对本模块的主要使用者（头像/立绘/名片/命座/天赋）来说：
//   本地命中 0 次，实际 100% 由 miao-plugin 提供。
//   「本地优先」只是保留了覆盖能力，不是当前的常态。
//
// 策略：本地优先，回落 miao。
//   1. 本地存在 -> 用本地（保留覆盖 miao 的能力）
//   2. 本地缺失 -> 用 miao（当前几乎所有情况都走这里）
//   3. 两边都没有 -> 返回 null，由调用方决定如何提示
//
// 注意：miao-plugin 缺失时，除剪影/生日/料理外的模式将无图可用。
//       各玩法入口通过 diagnoseMissingAssets() 给出明确提示。
// ============================================================

import fs from 'fs'
import path from 'path'
import { PLUGIN_ROOT, CHARACTER_DIR } from './paths.js'

/** 同级目录下的 miao-plugin 角色素材根目录 */
export const MIAO_CHARACTER_DIR = path.join(
    PLUGIN_ROOT, '..', 'miao-plugin', 'resources', 'meta-gs', 'character'
)

let _miaoAvailable = null

/**
 * miao-plugin 图源是否可用。
 * 结果缓存，避免每个文件都 stat 一次。
 */
export function isMiaoAvailable() {
    if (_miaoAvailable === null) {
        try {
            _miaoAvailable = fs.existsSync(MIAO_CHARACTER_DIR)
        } catch {
            _miaoAvailable = false
        }
    }
    return _miaoAvailable
}

/** 测试用：重置可用性缓存 */
export function _resetMiaoCache() {
    _miaoAvailable = null
}

/**
 * 按候选顺序找第一个存在的文件。
 * @param {Array<string|null>} candidates 绝对路径候选，按优先级排列
 * @returns {string|null}
 */
function firstExisting(candidates) {
    for (const p of candidates) {
        if (!p) continue
        try {
            if (fs.existsSync(p)) return p
        } catch { /* 忽略无权限等异常 */ }
    }
    return null
}

/**
 * 解析角色素材文件。
 *
 * @param {string} name 角色名
 * @param {...string} segments 相对角色目录的路径片段，如 'imgs', 'food.webp'
 * @returns {string|null} 绝对路径，找不到返回 null
 *
 * @example
 *   resolveCharacterFile('胡桃', 'imgs', 'face.webp')
 *   resolveCharacterFile('胡桃', 'icons', 'cons-1.webp')
 */
export function resolveCharacterFile(name, ...segments) {
    if (!name) return null
    const local = path.join(CHARACTER_DIR, name, ...segments)
    if (!isMiaoAvailable()) {
        return fs.existsSync(local) ? local : null
    }
    const miao = path.join(MIAO_CHARACTER_DIR, name, ...segments)
    return firstExisting([local, miao])
}

/**
 * 解析角色素材子目录。
 *
 * 返回第一个实际存在的目录（本地优先）。若本地目录不存在但 miao 存在，
 * 返回 miao 的目录，便于调用方 readdir。
 *
 * @param {string} name 角色名
 * @param {string} sub 'imgs' | 'icons'
 * @returns {string|null}
 */
export function resolveCharacterDir(name, sub) {
    if (!name) return null
    const local = path.join(CHARACTER_DIR, name, sub)
    if (!isMiaoAvailable()) {
        return fs.existsSync(local) ? local : null
    }
    const miao = path.join(MIAO_CHARACTER_DIR, name, sub)
    return firstExisting([local, miao])
}

/**
 * 合并列出角色某子目录下的文件（本地 + miao 去重）。
 *
 * 用于「随机取一个命座图标」这类需要枚举的场景：
 * 本地与 miao 都有同名文件时，只保留一份，且以本地路径为准。
 *
 * @param {string} name 角色名
 * @param {string} sub 'imgs' | 'icons'
 * @returns {Array<{file:string, path:string}>} file 为文件名，path 为绝对路径
 */
export function listCharacterFiles(name, sub) {
    if (!name) return []

    const result = new Map()  // 文件名 -> 绝对路径
    const dirs = []
    const local = path.join(CHARACTER_DIR, name, sub)
    if (fs.existsSync(local)) dirs.push(local)
    if (isMiaoAvailable()) {
        const miao = path.join(MIAO_CHARACTER_DIR, name, sub)
        if (fs.existsSync(miao)) dirs.push(miao)
    }

    for (const dir of dirs) {
        let entries
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch {
            continue
        }
        for (const e of entries) {
            if (!e.isFile()) continue
            // 先到先得：本地目录在前，因此本地文件不会被 miao 覆盖
            if (!result.has(e.name)) result.set(e.name, path.join(dir, e.name))
        }
    }

    return [...result].map(([file, abs]) => ({ file, path: abs }))
}

/**
 * 判断某角色是否存在指定的图片文件（跨源）。
 * 是 resolveCharacterFile 的布尔快捷方式。
 */
export function hasCharacterFile(name, ...segments) {
    return resolveCharacterFile(name, ...segments) !== null
}
