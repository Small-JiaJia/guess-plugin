// ============================================================
// 模块：插件配置 (settings)
// 职责：读取 config/default.yaml 默认配置与 config/config.yaml 用户覆盖，
//       深度合并；按文件 mtime 自动热重载（改完配置无需重启）。
// 说明：与其它玩法无关，目前只有剪影猜角色的活动插画开关。
// ============================================================

import fs from 'fs'
import path from 'path'
import YAML from 'yaml'
import { CONFIG_DIR } from './paths.js'

/** 随插件发布的默认配置 */
export const DEFAULT_CONFIG_FILE = path.join(CONFIG_DIR, 'default.yaml')
/** 用户自定义配置（可不存在；存在时覆盖默认值） */
export const USER_CONFIG_FILE = path.join(CONFIG_DIR, 'config.yaml')

/** 内置兜底默认值（default.yaml 丢失/损坏时仍能工作） */
const BUILTIN_DEFAULTS = {
    shadow: {
        activityEnabled: false,
    },
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function fileMtime(file) {
    try {
        return fs.statSync(file).mtimeMs
    } catch {
        return 0
    }
}

function readYaml(file) {
    if (!fs.existsSync(file)) return {}
    try {
        const parsed = YAML.parse(fs.readFileSync(file, 'utf8'))
        return isPlainObject(parsed) ? parsed : {}
    } catch (err) {
        globalThis.logger?.warn?.(`[猜角色] 配置文件解析失败 ${path.basename(file)}：${err.message}`)
        return {}
    }
}

function deepMerge(base, over) {
    const out = { ...base }
    for (const [key, value] of Object.entries(over || {})) {
        out[key] = isPlainObject(value) && isPlainObject(base[key])
            ? deepMerge(base[key], value)
            : value
    }
    return out
}

let cached = null
let cachedSig = ''

/** 合并后的完整配置；default.yaml / config.yaml 变化后下次调用自动重载 */
export function getSettings() {
    const sig = `${fileMtime(DEFAULT_CONFIG_FILE)}|${fileMtime(USER_CONFIG_FILE)}`
    if (cached && sig === cachedSig) return cached
    const defaults = deepMerge(BUILTIN_DEFAULTS, readYaml(DEFAULT_CONFIG_FILE))
    cached = deepMerge(defaults, readYaml(USER_CONFIG_FILE))
    cachedSig = sig
    return cached
}

/** 强制重读磁盘配置（测试/诊断用） */
export function reloadSettings() {
    cached = null
    cachedSig = ''
    return getSettings()
}

function toBool(value, fallback) {
    if (value === undefined || value === null) return fallback
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return value !== 0
    const s = String(value).trim().toLowerCase()
    if (['false', '0', 'off', 'no', 'disable', 'disabled'].includes(s)) return false
    if (['true', '1', 'on', 'yes', 'enable', 'enabled'].includes(s)) return true
    return fallback
}

/** 剪影是否启用 Activityillustration*.png 自定义插画图源（默认 false，关闭） */
export function isShadowActivityEnabled() {
    const cfg = getSettings()
    return toBool(cfg?.shadow?.activityEnabled, false)
}
