// ============================================================
// 模块：特色料理数据 (food-data)
// 职责：从 genshin-db 构建「角色 -> 地区 / 特色料理」数据，
//       每次启动刷新 data/roleinformation.json，
//       并增量补齐 resources/genshin/character/<角色>/imgs/food.webp
//
// 数据来源说明：
//   料理名与图标名取自 genshin-db（本地离线 JSON，随 npm 包更新）
//   图标文件取自 yatta CDN，失败时回落 enka CDN
//   米游社观测枢经实测不收录特色料理，故不作为数据源
// ============================================================

import fs from 'fs'
import path from 'path'
import genshindb from 'genshin-db'
import { createFingerprintStore } from '../shared/fingerprint.js'
import {
    CHARACTER_DIR,
    FOOD_DATA_FILE as DATA_JSON,
    FOOD_DATA_MIRROR as DATA_JS,
    FOOD_FINGERPRINT_FILE as FINGERPRINT_FILE,
} from '../shared/paths.js'

// 输出顺序，与历史文件保持一致
const REGION_ORDER = ['蒙德', '璃月', '稻妻', '须弥', '枫丹', '纳塔', '挪德卡莱', '至冬', '其他']
const FALLBACK_REGION = '其他'

const ICON_SIZE = 128
const ICON_MIN_BYTES = 1024
const ICON_TIMEOUT_MS = 15000

// ---- 下载风控参数（避免触发 CDN 频控/拉黑） ----
// 全局串行度压到 2，且每个请求之间强制间隔，避免瞬间连发
const ICON_CONCURRENCY = 2
// 相邻两次请求的最小间隔（毫秒），带随机抖动
const ICON_MIN_INTERVAL_MS = 350
const ICON_JITTER_MS = 250
// 单次请求失败后的重试次数与退避基数
const ICON_RETRY = 2
const ICON_BACKOFF_BASE_MS = 1200
// 连续失败达到该次数即熔断，本次不再请求，避免被判定为恶意抓取
const ICON_BREAKER_THRESHOLD = 6
// 熔断后本次运行不再尝试的冷却时间
const ICON_COOLDOWN_MS = 10 * 60 * 1000

const ICON_CDN = [
    name => `https://gi.yatta.moe/assets/UI/${name}.png`,
    name => `https://enka.network/ui/${name}.png`,
]

// 进程内节流状态
let lastRequestAt = 0
let consecutiveFailures = 0
let breakerOpenedAt = 0

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 全局节流：保证任意两次请求之间至少间隔 ICON_MIN_INTERVAL_MS */
async function throttle() {
    const now = Date.now()
    const wait = Math.max(0, lastRequestAt + ICON_MIN_INTERVAL_MS - now)
    const jitter = Math.floor(Math.random() * ICON_JITTER_MS)
    if (wait > 0 || jitter > 0) await sleep(wait + jitter)
    lastRequestAt = Date.now()
}

function breakerOpen() {
    return breakerOpenedAt > 0 && Date.now() - breakerOpenedAt < ICON_COOLDOWN_MS
}

/**
 * 打开熔断。仅在实际发生状态迁移时返回 true 并记录日志，
 * 避免并发 worker 重复触发同一条告警。
 */
function openBreaker(reason) {
    if (breakerOpen()) return false
    breakerOpenedAt = Date.now()
    log.warn(`[料理数据] ${reason}，暂停本次图标下载 ${ICON_COOLDOWN_MS / 60000} 分钟`)
    return true
}

// genshin-db 未收录、但插件仍需保留的角色（游戏内确实没有特色料理）
const MANUAL_FALLBACK = {
    '旅行者': { region: '其他', specialDish: null },
    '空': { region: '其他', specialDish: null },
    '荧': { region: '其他', specialDish: null },
    '雷电将军': { region: '稻妻', specialDish: null },
}

// logger 是云崽注入的全局变量，裸 Node 环境下不存在，做安全降级
const log = {
    info: message => globalThis.logger?.info?.(message),
    warn: message => globalThis.logger?.warn?.(message),
    error: message => globalThis.logger?.error?.(message),
}

// ---------- 内存缓存（同步可读） ----------
let roleInfoCache = loadFromDisk()
let updateTask = null

function normalizeInfo(info) {
    const region = typeof info?.region === 'string' && info.region.trim()
        ? info.region.trim()
        : FALLBACK_REGION
    const specialDish = typeof info?.specialDish === 'string' && info.specialDish.trim()
        ? info.specialDish.trim()
        : null
    const icon = typeof info?.icon === 'string' && info.icon.trim() ? info.icon.trim() : null
    return { region, specialDish, icon }
}

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

// ---------- 读取磁盘 ----------
function readJsonData() {
    try {
        if (!fs.existsSync(DATA_JSON)) return null
        const parsed = JSON.parse(fs.readFileSync(DATA_JSON, 'utf-8'))
        if (!isPlainObject(parsed)) return null
        const out = {}
        for (const [name, info] of Object.entries(parsed)) {
            if (typeof name !== 'string' || !name) continue
            out[name] = normalizeInfo(info)
        }
        return Object.keys(out).length ? out : null
    } catch (err) {
        log.warn(`[料理数据] 读取 roleinformation.json 失败：${err.message}`)
        return null
    }
}

// 兼容旧的 JS 文件格式，作为 JSON 缺失时的种子
function readJsSeed() {
    try {
        if (!fs.existsSync(DATA_JS)) return null
        const content = fs.readFileSync(DATA_JS, 'utf-8')
        const pattern = /'([^']+)':\s*\{\s*region:\s*'([^']+)',\s*specialDish:\s*(null|'((?:[^'\\]|\\.)*)')/g
        const out = {}
        let match
        while ((match = pattern.exec(content))) {
            out[match[1]] = normalizeInfo({
                region: match[2],
                specialDish: match[3] === 'null' ? null : match[4].replace(/\\'/g, "'"),
            })
        }
        return Object.keys(out).length ? out : null
    } catch (err) {
        log.warn(`[料理数据] 解析 roleinformation.js 失败：${err.message}`)
        return null
    }
}

function loadFromDisk() {
    return readJsonData() || readJsSeed() || {}
}

// ---------- 从 genshin-db 构建 ----------
function buildFromGenshinDb() {
    genshindb.setOptions({
        resultLanguage: 'ChineseSimplified',
        queryLanguages: ['English', 'ChineseSimplified'],
    })

    // 角色 -> 地区
    const regionByRole = new Map()
    const characterNames = genshindb.characters('names', { matchCategories: true }) || []
    for (const enName of characterNames) {
        let character
        try {
            character = genshindb.characters(enName)
        } catch {
            continue
        }
        if (!character?.name) continue
        const region = typeof character.region === 'string' ? character.region.trim() : ''
        regionByRole.set(character.name, region || null)
    }

    // 特色料理：带 characterName 的料理即为角色特色料理
    const result = {}
    const foodNames = genshindb.foods('names', { matchCategories: true }) || []
    for (const foodName of foodNames) {
        let food
        try {
            food = genshindb.foods(foodName)
        } catch {
            continue
        }
        if (!food?.characterName) continue

        const role = String(food.characterName).trim()
        const dish = typeof food.name === 'string' ? food.name.trim() : ''
        if (!role || !dish) continue
        // 同一角色只取第一条，避免别名料理覆盖
        if (result[role]?.specialDish) continue

        result[role] = {
            region: regionByRole.get(role) || null,
            specialDish: dish,
            icon: food.images?.filename_icon || null,
        }
    }

    return { result, regionByRole }
}

// ---------- 合并：自动数据优先，旧数据兜底 ----------
function mergeData(generated, existing) {
    const merged = {}

    // 先铺旧数据，保证新角色上线而 genshin-db 未更新时不丢条目
    for (const [name, info] of Object.entries(existing || {})) {
        merged[name] = normalizeInfo(info)
    }

    for (const [name, info] of Object.entries(generated || {})) {
        const prev = merged[name]
        merged[name] = normalizeInfo({
            // genshin-db 地区可能为空（如丝柯克/尼可/兹白），此时沿用旧值
            region: info.region || prev?.region || FALLBACK_REGION,
            specialDish: info.specialDish ?? prev?.specialDish ?? null,
            icon: info.icon || prev?.icon || null,
        })
    }

    // 兜底角色补齐
    for (const [name, info] of Object.entries(MANUAL_FALLBACK)) {
        if (!merged[name]) merged[name] = normalizeInfo(info)
    }

    return merged
}

// ---------- 写盘 ----------
function sortByRegion(data) {
    const groups = new Map(REGION_ORDER.map(region => [region, []]))
    for (const [name, info] of Object.entries(data)) {
        const region = groups.has(info.region) ? info.region : FALLBACK_REGION
        groups.get(region).push([name, info])
    }
    for (const list of groups.values()) {
        list.sort((a, b) => a[0].localeCompare(b[0], 'zh-Hans-CN'))
    }
    return groups
}

function renderJsModule(data) {
    const groups = sortByRegion(data)
    const lines = [
        '// 本文件由 apps/internal/food-data.js 自动生成，请勿手工编辑。',
        '// 数据源：genshin-db（本地离线）；图标：yatta CDN',
        'export default {',
    ]
    const orderedRegions = [...REGION_ORDER, ...[...groups.keys()].filter(r => !REGION_ORDER.includes(r))]
    for (const region of orderedRegions) {
        const list = groups.get(region)
        if (!list?.length) continue
        lines.push(`  // ==================== ${region} ====================`)
        for (const [name, info] of list) {
            const dish = info.specialDish === null
                ? 'null'
                : `'${info.specialDish.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
            lines.push(`  '${name.replace(/'/g, "\\'")}': { region: '${region}', specialDish: ${dish} },`)
        }
        lines.push('')
    }
    if (lines[lines.length - 1] === '') lines.pop()
    lines.push('}')
    return lines.join('\n')
}

function writeDataFiles(data) {
    fs.mkdirSync(path.dirname(DATA_JSON), { recursive: true })

    // JSON 为运行时数据源（含图标名）
    const jsonPayload = {}
    for (const [name, info] of Object.entries(data)) {
        jsonPayload[name] = info
    }
    fs.writeFileSync(DATA_JSON, JSON.stringify(jsonPayload, null, 2) + '\n', 'utf-8')

    // JS 保留为可读镜像与种子文件
    fs.writeFileSync(DATA_JS, renderJsModule(data) + '\n', 'utf-8')
}

// ---------- 图标下载 ----------
function hasCharacterDir(role) {
    try {
        return fs.statSync(path.join(CHARACTER_DIR, role)).isDirectory()
    } catch {
        return false
    }
}

// ---------- 指纹仓库 ----------

// ---------- 指纹仓库 ----------
// 内容指纹（md5）判断本地图标是否完好；etag 用于低成本确认远端是否更新
const fingerprints = createFingerprintStore(FINGERPRINT_FILE)

/**
 * 判断本地图标是否仍然有效。
 * 命中指纹且 md5 一致 => 文件完好，无需任何网络请求。
 */
async function iconIsValid(role, iconName) {
    const filePath = path.join(CHARACTER_DIR, role, 'imgs', 'food.webp')
    const record = fingerprints.get(role)

    // 图标源发生变化（例如角色换了特色料理）时必须重新下载，
    // 这一判断优先于内容校验——文件本身完好也不代表仍是正确的图
    if (!record || record.icon !== iconName) {
        return { valid: false, reason: record ? 'icon-changed' : 'no-fingerprint' }
    }

    const check = await fingerprints.verify(role, filePath, { minBytes: ICON_MIN_BYTES })
    if (!check.valid) return check

    return { valid: true, md5: check.hash, etag: record.etag || null }
}

/**
 * 带节流、退避与条件请求的图标抓取。
 * 返回 { buffer } | { notModified: true, etag } | null
 */
async function fetchIconBuffer(iconName, knownEtag = null) {
    if (breakerOpen()) return null

    for (let attempt = 0; attempt <= ICON_RETRY; attempt++) {
        for (const buildUrl of ICON_CDN) {
            const url = buildUrl(iconName)
            try {
                await throttle()

                const headers = {
                    'User-Agent': 'Mozilla/5.0 (compatible; guess-plugin/1.0)',
                    'Accept': 'image/png,image/webp,image/*;q=0.8',
                }
                // 条件请求：命中 304 时无响应体，流量几乎为零
                if (knownEtag) headers['If-None-Match'] = knownEtag

                const response = await fetch(url, {
                    headers,
                    signal: AbortSignal.timeout(ICON_TIMEOUT_MS),
                })

                if (response.status === 304) {
                    consecutiveFailures = 0
                    return { notModified: true, etag: knownEtag }
                }

                // 429/503 是明确的限流信号：累计失败并退避重试
                if (response.status === 429 || response.status === 503) {
                    consecutiveFailures++
                    if (consecutiveFailures >= ICON_BREAKER_THRESHOLD) {
                        openBreaker(`连续 ${consecutiveFailures} 次被限流`)
                    }
                    // 限流已计数，不再走尾部重复累计
                    throw Object.assign(new Error('rate-limited'), { rateLimited: true })
                }

                if (!response.ok) continue

                const buffer = Buffer.from(await response.arrayBuffer())
                if (buffer.length < ICON_MIN_BYTES) continue

                consecutiveFailures = 0
                return { buffer, etag: response.headers.get('etag') || null }
            } catch (err) {
                // 限流已单独计数，不再走尾部累计
                if (err?.rateLimited) return null
                continue
            }
        }

        // 本轮全部源失败，指数退避后再试
        if (attempt < ICON_RETRY) {
            await sleep(ICON_BACKOFF_BASE_MS * Math.pow(2, attempt))
        }
    }

    consecutiveFailures++
    if (consecutiveFailures >= ICON_BREAKER_THRESHOLD) {
        openBreaker(`连续 ${consecutiveFailures} 次下载失败`)
    }
    return null
}

async function saveIcon(role, iconName, knownEtag = null) {
    const fetched = await fetchIconBuffer(iconName, knownEtag)
    if (!fetched) return { ok: false }

    const imgsDir = path.join(CHARACTER_DIR, role, 'imgs')
    const target = path.join(imgsDir, 'food.webp')

    // 304：远端未变，仅登记当前文件的指纹（保留已有 icon 标记）
    if (fetched.notModified) {
        const prev = fingerprints.get(role) || {}
        const recorded = await fingerprints.record(role, target, {
            icon: iconName,
            etag: fetched.etag,
            source: prev.source || 'yatta',
        })
        if (recorded) return { ok: true, notModified: true }
        // 本地文件不可读，退回重新下载
        return { ok: false }
    }

    const temp = `${target}.tmp`
    try {
        const sharp = (await import('sharp')).default
        const webp = await sharp(fetched.buffer)
            .resize(ICON_SIZE, ICON_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
            .webp({ quality: 88 })
            .toBuffer()

        fs.mkdirSync(imgsDir, { recursive: true })
        // 先写临时文件再重命名，避免并发读到半截文件
        fs.writeFileSync(temp, webp)
        fs.renameSync(temp, target)

        // 记录落盘后文件的指纹（校验的是最终产物，而非原始 PNG）
        await fingerprints.record(role, target, {
            icon: iconName,
            etag: fetched.etag,
            source: 'yatta',
        })
        return { ok: true, notModified: false }
    } catch (err) {
        try {
            if (fs.existsSync(temp)) fs.unlinkSync(temp)
        } catch { /* 清理失败忽略 */ }
        log.warn(`[料理数据] 保存 ${role} 的 food.webp 失败：${err.message}`)
        return { ok: false }
    }
}

async function downloadMissingIcons(data) {
    const pending = []
    let valid = 0

    for (const [role, info] of Object.entries(data)) {
        if (!info.specialDish || !info.icon) continue
        if (!hasCharacterDir(role)) continue

        const check = await iconIsValid(role, info.icon)
        if (check.valid) { valid++; continue }
        pending.push({ role, icon: info.icon, etag: check.etag || null, reason: check.reason })
    }

    if (!pending.length) {
        fingerprints.save()
        return { downloaded: 0, failed: 0, skipped: valid }
    }

    const broken = pending.filter(task => task.reason && task.reason !== 'missing' && task.reason !== 'no-fingerprint')
    if (broken.length) {
        log.info(`[料理数据] 检测到 ${broken.length} 张料理图异常，将重新获取`)
    }

    let downloaded = 0
    let failed = 0
    let notModified = 0
    let cursor = 0

    const worker = async () => {
        while (cursor < pending.length) {
            // 熔断后直接收工，剩余条目计入失败，避免无意义的空转
            if (breakerOpen()) {
                failed += pending.length - cursor
                cursor = pending.length
                break
            }
            const task = pending[cursor++]
            const result = await saveIcon(task.role, task.icon, task.etag)
            if (result.ok && result.notModified) notModified++
            else if (result.ok) downloaded++
            else failed++
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(ICON_CONCURRENCY, pending.length) }, worker)
    )

    fingerprints.save()
    return { downloaded, failed, skipped: valid, notModified }
}

// ---------- 对外接口 ----------
export function getRoleInfo(name) {
    return roleInfoCache[name] || null
}

export function getAllRoleInfo() {
    return roleInfoCache
}

export function reloadRoleInfo() {
    roleInfoCache = loadFromDisk()
    return roleInfoCache
}

/**
 * 离线为本地已有料理图建立内容指纹（不联网）。
 *
 * 存量图在引入指纹机制前就已存在，缺少记录。
 * 只扫描本地文件并登记 md5，可随时安全重跑。
 */
export async function buildLocalFingerprints() {
    const data = roleInfoCache
    let scanned = 0
    let added = 0
    let skipped = 0
    let invalid = 0

    for (const [role, info] of Object.entries(data)) {
        if (!info.specialDish || !info.icon) continue
        if (!hasCharacterDir(role)) continue

        const filePath = path.join(CHARACTER_DIR, role, 'imgs', 'food.webp')
        if (!fs.existsSync(filePath)) continue

        scanned++
        const check = await fingerprints.verify(role, filePath, { minBytes: ICON_MIN_BYTES })
        if (check.valid) { skipped++; continue }

        const prev = fingerprints.get(role) || {}
        const recorded = await fingerprints.record(role, filePath, {
            icon: info.icon,
            ...(prev.etag ? { etag: prev.etag } : {}),
            source: prev.source || 'local',
        })
        if (recorded) added++
        else invalid++
    }

    fingerprints.save()
    if (added) log.info(`[料理数据] 已为 ${added} 张本地料理图建立指纹（扫描 ${scanned} 张）`)
    return { scanned, added, skipped, invalid }
}

/**
 * 刷新特色料理数据并补齐缺失图标。
 * @param {{ downloadIcons?: boolean }} options
 */
export async function updateFoodData(options = {}) {
    const { downloadIcons = true } = options
    const existing = loadFromDisk()
    const { result: generated } = buildFromGenshinDb()

    if (!Object.keys(generated).length) {
        // genshin-db 不可用时不覆盖既有数据
        log.warn('[料理数据] genshin-db 未返回特色料理数据，保留本地缓存')
        return { ok: false, reason: 'no-generated-data', total: Object.keys(existing).length }
    }

    const merged = mergeData(generated, existing)
    writeDataFiles(merged)
    roleInfoCache = merged

    const withDish = Object.values(merged).filter(info => info.specialDish).length
    log.info(`[料理数据] 已刷新 ${Object.keys(merged).length} 个角色，其中 ${withDish} 个有特色料理`)

    let iconResult = { downloaded: 0, failed: 0, skipped: 0, notModified: 0 }
    if (downloadIcons) {
        iconResult = await downloadMissingIcons(merged)
        if (iconResult.downloaded || iconResult.failed) {
            log.info(`[料理数据] 图标补齐：新增 ${iconResult.downloaded} 张，失败 ${iconResult.failed} 张，本地已有效 ${iconResult.skipped} 张`)
        }
    }

    return {
        ok: true,
        total: Object.keys(merged).length,
        withDish,
        ...iconResult,
    }
}

/**
 * 启动时自动刷新（后台执行，不阻塞插件加载；同进程内只跑一次）。
 *
 * 注意：任务结束后必须把 updateTask 置回 null，否则后续调用
 * 会永远拿到那个已完成的旧 Promise，导致「重试安装」无效。
 */
export function startFoodDataAutoUpdate() {
    if (updateTask) return updateTask
    updateTask = updateFoodData()
        .catch(err => {
            log.error(`[料理数据] 自动更新失败：${err.message}`)
            return { ok: false, reason: err.message }
        })
        .finally(() => {
            updateTask = null
        })
    return updateTask
}

/** 仅供测试：重置内部状态 */
export function _resetForTests() {
    roleInfoCache = loadFromDisk()
    updateTask = null
    lastRequestAt = 0
    consecutiveFailures = 0
    breakerOpenedAt = 0
}

/** 料理图指纹仓库（供巡检模块使用） */
export { fingerprints as foodFingerprints }

export const _internals = {
    DATA_JSON,
    DATA_JS,
    CHARACTER_DIR,
    FINGERPRINT_FILE,
    buildFromGenshinDb,
    mergeData,
    renderJsModule,
    normalizeInfo,
    fingerprints,
    iconIsValid,
    throttle,
    breakerOpen,
    get throttleConfig() {
        return {
            concurrency: ICON_CONCURRENCY,
            minInterval: ICON_MIN_INTERVAL_MS,
            jitter: ICON_JITTER_MS,
            retry: ICON_RETRY,
            backoffBase: ICON_BACKOFF_BASE_MS,
            breakerThreshold: ICON_BREAKER_THRESHOLD,
        }
    },
}
