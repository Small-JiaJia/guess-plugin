// ============================================================
// 模块：生日贺图数据 (birthday-data)
// 职责：从 biligame wiki 抓取生日贺语文案与贺图，
//       每次启动增量刷新 data/birthdayMessages.json，
//       并补齐 resources/genshin/character/<角色>/imgs/Birthday-<年>.webp
//
// 数据来源说明：
//   米游社观测枢经实测不收录生日贺图（31 个频道均无相关栏目），故不使用
//   文案与图片均取自 biligame 原神 wiki 的「角色贺图/生日贺图/<年>」页面
//   图片直链与 sha1 取自 MediaWiki 的 imageinfo API，可免下载判断是否更新
//
// 风控要点（wiki 会对裸请求返回 HTTP 567 限流）：
//   必须携带 Referer 与浏览器 UA，且请求之间需要间隔
// ============================================================

import fs from 'fs'
import path from 'path'
import { createThrottle } from '../shared/throttle.js'
import { createFingerprintStore } from '../shared/fingerprint.js'
import {
    CHARACTER_DIR,
    BIRTHDAY_DATA_FILE as DATA_JSON,
    BIRTHDAY_FINGERPRINT_FILE as FINGERPRINT_FILE,
} from '../shared/paths.js'

const WIKI_BASE = 'https://wiki.biligame.com/ys'
const PAGE_TEMPLATE = year => `${WIKI_BASE}/index.php?title=${encodeURIComponent(`角色贺图/生日贺图/${year}`)}&action=raw`
const IMAGEINFO_API = `${WIKI_BASE}/api.php`

// 缺少 Referer 会被 wiki 判定为爬虫并返回 567
const WIKI_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
    'Referer': `${WIKI_BASE}/`,
    'Accept': 'text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
}

const IMAGE_HEADERS = {
    'User-Agent': WIKI_HEADERS['User-Agent'],
    'Referer': `${WIKI_BASE}/`,
}

const START_YEAR = 2020
const PAGE_RETRY = 3
const PAGE_RETRY_DELAY_MS = 3000
const IMAGEINFO_BATCH = 50
const IMAGE_CONCURRENCY = 2
const IMAGE_MIN_BYTES = 4096
const IMAGE_TIMEOUT_MS = 30000
const WEBP_QUALITY = 88

const log = {
    // info 走 mark：云崽的 info 只输出到控制台，mark 才会落盘到 logs/command.*.log
    info: message => (globalThis.logger?.mark || globalThis.logger?.info)?.call(globalThis.logger, message),
    warn: message => globalThis.logger?.warn?.(message),
    error: message => globalThis.logger?.error?.(message),
}

const pageThrottle = createThrottle({
    minInterval: 1500,
    jitter: 500,
    retry: 2,
    backoffBase: 3000,
    breakerThreshold: 4,
    cooldown: 15 * 60 * 1000,
    onWarn: reason => log.warn(`[生日贺图] ${reason}`),
})

const imageThrottle = createThrottle({
    minInterval: 400,
    jitter: 250,
    retry: 2,
    backoffBase: 1500,
    breakerThreshold: 6,
    cooldown: 10 * 60 * 1000,
    onWarn: reason => log.warn(`[生日贺图] ${reason}`),
})

// ---------- 内存缓存 ----------
let messagesCache = null
let messagesCacheMtimeMs = 0
messagesCache = loadMessagesFromDisk()
let updateTask = null

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function getMessagesFileMtimeMs() {
    try {
        return fs.statSync(DATA_JSON).mtimeMs
    } catch {
        return 0
    }
}

function loadMessagesFromDisk() {
    messagesCacheMtimeMs = getMessagesFileMtimeMs()
    try {
        if (!fs.existsSync(DATA_JSON)) return {}
        const parsed = JSON.parse(fs.readFileSync(DATA_JSON, 'utf-8'))
        return isPlainObject(parsed) ? parsed : {}
    } catch (err) {
        log.warn(`[生日贺图] 读取 birthdayMessages.json 失败：${err.message}`)
        return {}
    }
}

// 统一指纹仓库：hash(md5) 校验本地完整性，remoteHash(wiki sha1) 判断远端更新
const fingerprints = createFingerprintStore(FINGERPRINT_FILE)

// ---------- 文案清洗 ----------
/**
 * 清理贺语：去掉 HTML 注释与 div 包裹，保留 <br> 换行标记。
 * 与插件既有的 formatBirthdayMessage 保持一致的输出形态。
 */
export function cleanMessage(raw) {
    if (typeof raw !== 'string') return ''
    let message = raw
    // 移除 HTML 注释（未闭合则删到末尾）
    message = message.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    // 剥掉 div 包裹，保留内部内容（循环处理嵌套）
    let prev = null
    while (prev !== message) {
        prev = message
        message = message.replace(/<div[^>]*>([\s\S]*?)<\/div>/g, '$1')
    }
    return message.replace(/\s+/g, ' ').trim()
}

/**
 * 解析某年份页面的 wikitext。
 * 页面结构形如：
 *   ====角色名·2026====
 *   贺语正文<br>
 *   [[文件:生贺·角色名·2026.png|500px]]
 */
export function parseYearWikitext(wikitext, year) {
    if (typeof wikitext !== 'string' || !wikitext) return {}

    // 统一换行符，并补前导换行：
    // 页面首个标题可能紧贴字符串开头（前面没有 \n），不补就会漏掉第一条
    const text = `\n${wikitext.replace(/\r\n?/g, '\n')}`

    // 以「====名字·年份====」为分隔符切块
    const blocks = text.split(/\n={2,4}\s*([^·\n]+)[·.]\s*(\d{4})\s*={2,4}\s*\n/)
    const result = {}

    for (let i = 1; i + 2 < blocks.length; i += 3) {
        const name = blocks[i].trim()
        const blockYear = blocks[i + 1].trim()
        const content = blocks[i + 2]
        if (!name || blockYear !== String(year)) continue

        const imageMatch = content.match(/\[\[(?:File|文件|Image):([^|\]]+)/)
        const image = imageMatch ? imageMatch[1].trim() : null

        // 图片引用要从贺语里剔除，只保留文字
        const withoutImage = content.replace(/\[\[(?:File|文件|Image):[^\]]*\]\]/g, '')
        const message = cleanMessage(withoutImage)
        if (!message) continue

        // 同一年份同一角色重复出现时保留第一条
        if (result[name]?.[year] !== undefined) continue

        if (!result[name]) result[name] = {}
        result[name][year] = { message, image }
    }

    return result
}

// ---------- 抓取页面 ----------
async function fetchYearWikitext(year) {
    for (let attempt = 0; attempt < PAGE_RETRY; attempt++) {
        if (pageThrottle.breakerOpen()) return null
        try {
            await pageThrottle.waitTurn()
            const response = await fetch(PAGE_TEMPLATE(year), {
                headers: WIKI_HEADERS,
                signal: AbortSignal.timeout(20000),
            })

            if (response.status === 200) {
                const text = await response.text()
                // 被限流时会返回 HTML 页面而非 wikitext
                if (text.startsWith('<!doctype') || text.startsWith('<!DOCTYPE')) {
                    log.warn(`[生日贺图] ${year} 返回 HTML 而非 wikitext，疑似被限流`)
                    pageThrottle.noteFailure()
                    continue
                }
                pageThrottle.noteSuccess()
                return text
            }

            // 567 是 wiki 特有的限流状态码
            if (response.status === 567 || response.status === 429 || response.status === 503) {
                pageThrottle.noteFailure()
                log.warn(`[生日贺图] ${year} 被限流（HTTP ${response.status}），稍后重试`)
            }
        } catch {
            pageThrottle.noteFailure()
        }

        if (attempt < PAGE_RETRY - 1) {
            await new Promise(resolve => setTimeout(resolve, PAGE_RETRY_DELAY_MS * (attempt + 1)))
        }
    }
    return null
}

// ---------- 图片信息（直链 + sha1） ----------
async function fetchImageInfo(items) {
    const results = new Map()
    for (let i = 0; i < items.length; i += IMAGEINFO_BATCH) {
        if (imageThrottle.breakerOpen()) break
        const batch = items.slice(i, i + IMAGEINFO_BATCH)
        const titles = batch.map(item => `文件:${item.image}`).join('|')
        const url = `${IMAGEINFO_API}?action=query&format=json&prop=imageinfo&iiprop=url|size|mime|sha1&titles=${encodeURIComponent(titles)}`

        try {
            await imageThrottle.waitTurn()
            const response = await fetch(url, {
                headers: WIKI_HEADERS,
                signal: AbortSignal.timeout(20000),
            })
            if (!response.ok) {
                imageThrottle.noteFailure()
                continue
            }
            const json = await response.json()
            const pages = json?.query?.pages || {}
            for (const page of Object.values(pages)) {
                const info = page?.imageinfo?.[0]
                if (!info?.url) continue
                const file = String(page.title || '').replace(/^文件:/, '')
                const owner = batch.find(item => item.image === file)
                if (!owner) continue
                results.set(`${owner.role}-${owner.year}`, {
                    url: info.url,
                    sha1: info.sha1 || null,
                    mime: info.mime || null,
                    width: info.width || null,
                    height: info.height || null,
                })
            }
            imageThrottle.noteSuccess()
        } catch {
            imageThrottle.noteFailure()
        }
    }
    return results
}

// ---------- 图片下载 ----------
function targetPath(role, year) {
    return path.join(CHARACTER_DIR, role, 'imgs', `Birthday-${year}.webp`)
}

function localImageExists(role, year) {
    const filePath = targetPath(role, year)
    try {
        return fs.statSync(filePath).size >= IMAGE_MIN_BYTES
    } catch {
        return false
    }
}

async function saveImage(role, year, info) {
    const filePath = targetPath(role, year)
    const temp = `${filePath}.tmp`

    try {
        await imageThrottle.waitTurn()
        const response = await fetch(info.url, {
            headers: IMAGE_HEADERS,
            signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
        })
        if (!response.ok) {
            imageThrottle.noteFailure()
            return false
        }

        const buffer = Buffer.from(await response.arrayBuffer())
        if (buffer.length < IMAGE_MIN_BYTES) {
            imageThrottle.noteFailure()
            return false
        }

        const sharp = (await import('sharp')).default
        // 保持原始分辨率：既有贺图为 2500~3000px，
        // 缩放到其他尺寸会让新图与存量图不一致，影响裁剪效果
        const webp = await sharp(buffer)
            .webp({ quality: WEBP_QUALITY })
            .toBuffer()

        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(temp, webp)
        fs.renameSync(temp, filePath)

        imageThrottle.noteSuccess()
        return true
    } catch (err) {
        try {
            if (fs.existsSync(temp)) fs.unlinkSync(temp)
        } catch { /* 忽略清理失败 */ }
        log.warn(`[生日贺图] 保存 ${role}-${year} 失败：${err.message}`)
        imageThrottle.noteFailure()
        return false
    }
}

async function downloadImages(tasks) {
    if (!tasks.length) return { downloaded: 0, failed: 0 }

    let downloaded = 0
    let failed = 0
    let cursor = 0

    const worker = async () => {
        while (cursor < tasks.length) {
            if (imageThrottle.breakerOpen()) {
                failed += tasks.length - cursor
                cursor = tasks.length
                break
            }
            const task = tasks[cursor++]
            if (await saveImage(task.role, task.year, task.info)) downloaded++
            else failed++
        }
    }

    await Promise.all(
        Array.from({ length: Math.min(IMAGE_CONCURRENCY, tasks.length) }, worker)
    )

    return { downloaded, failed }
}

// ---------- 主流程 ----------
/**
 * 刷新生日贺语文案与贺图。
 * @param {{ downloadImages?: boolean, maxYears?: number }} options
 */
export async function updateBirthdayData(options = {}) {
    const { downloadImages: shouldDownload = true } = options

    const existing = loadMessagesFromDisk()

    // 探测最新年份：从当年往后试，直到连续两年都取不到
    const currentYear = new Date().getFullYear()
    const years = []
    for (let year = START_YEAR; year <= currentYear; year++) years.push(year)
    // 预留未来一年，避免跨年时漏抓
    years.push(currentYear + 1)

    const merged = {}
    for (const [name, byYear] of Object.entries(existing)) {
        merged[name] = { ...byYear }
    }

    const pendingImages = []
    let parsedYears = 0
    let newMessages = 0
    let consecutiveEmpty = 0

    for (const year of years) {
        if (pageThrottle.breakerOpen()) {
            log.warn('[生日贺图] 页面抓取已熔断，本轮跳过剩余年份')
            break
        }

        const wikitext = await fetchYearWikitext(year)
        if (!wikitext) {
            consecutiveEmpty++
            // 连续两年取不到说明已超出收录范围
            if (consecutiveEmpty >= 2) break
            continue
        }

        const parsed = parseYearWikitext(wikitext, year)
        const entries = Object.entries(parsed)
        if (!entries.length) {
            consecutiveEmpty++
            if (consecutiveEmpty >= 2) break
            continue
        }

        consecutiveEmpty = 0
        parsedYears++

        for (const [name, byYear] of entries) {
            const { message, image } = byYear[year]
            if (!merged[name]) merged[name] = {}
            if (merged[name][year] !== message) {
                merged[name][year] = message
                newMessages++
            }
            if (image) {
                pendingImages.push({ role: name, year, image })
            }
        }
    }

    if (!parsedYears) {
        log.warn('[生日贺图] 未抓取到任何年份数据，保留本地缓存')
        return { ok: false, reason: 'no-page-data', total: Object.keys(existing).length }
    }

    // 落盘文案
    try {
        fs.mkdirSync(path.dirname(DATA_JSON), { recursive: true })
        fs.writeFileSync(DATA_JSON, JSON.stringify(merged, null, 2) + '\n', 'utf-8')
        messagesCache = merged
        messagesCacheMtimeMs = getMessagesFileMtimeMs()
    } catch (err) {
        log.error(`[生日贺图] 写入 birthdayMessages.json 失败：${err.message}`)
        return { ok: false, reason: err.message }
    }

    const totalMessages = Object.values(merged).reduce((sum, byYear) => sum + Object.keys(byYear).length, 0)
    log.info(`[生日贺图] 已刷新 ${Object.keys(merged).length} 个角色 / ${totalMessages} 条贺语（更新 ${newMessages} 条）`)

    if (!shouldDownload) {
        return { ok: true, roles: Object.keys(merged).length, totalMessages, newMessages, downloaded: 0, failed: 0 }
    }

    // 先用内容指纹校验本地图：缺图、截断、损坏都会判为无效需要重下
    const needImage = []
    let verifiedOk = 0
    for (const item of pendingImages) {
        const key = `${item.role}-${item.year}`
        const check = await fingerprints.verify(key, targetPath(item.role, item.year), {
            minBytes: IMAGE_MIN_BYTES,
        })
        if (check.valid) { verifiedOk++; continue }
        needImage.push({ ...item, reason: check.reason })
    }

    if (!needImage.length) {
        fingerprints.save()
        return {
            ok: true,
            roles: Object.keys(merged).length,
            totalMessages,
            newMessages,
            downloaded: 0,
            failed: 0,
            verified: verifiedOk,
        }
    }

    if (needImage.length) {
        const broken = needImage.filter(item => item.reason !== 'missing')
        if (broken.length) {
            log.info(`[生日贺图] 检测到 ${broken.length} 张贺图异常，将重新获取`)
        }
    }

    const infoMap = await fetchImageInfo(needImage)
    const tasks = []
    for (const item of needImage) {
        const info = infoMap.get(`${item.role}-${item.year}`)
        if (!info) continue
        const key = `${item.role}-${item.year}`
        // 本地图完好且远端 sha1 未变 => 无需下载
        if (item.reason === 'no-fingerprint') {
            const record = fingerprints.get(key)
            if (record?.remoteHash && info.sha1 && record.remoteHash === info.sha1 && localImageExists(item.role, item.year)) {
                continue
            }
        }
        tasks.push({ role: item.role, year: item.year, info, sha1: info.sha1 })
    }

    const { downloaded, failed } = await downloadImages(tasks)

    // 下载成功的登记内容指纹 + 来源指纹
    for (const task of tasks) {
        const key = `${task.role}-${task.year}`
        const filePath = targetPath(task.role, task.year)
        if (!localImageExists(task.role, task.year)) continue
        await fingerprints.record(key, filePath, {
            remoteHash: task.sha1,
            mime: task.info.mime,
            width: task.info.width,
            height: task.info.height,
            source: 'wiki',
        })
    }
    fingerprints.save()

    if (downloaded || failed) {
        log.info(`[生日贺图] 贺图补齐：新增 ${downloaded} 张，失败 ${failed} 张`)
    }

    return {
        ok: true,
        roles: Object.keys(merged).length,
        totalMessages,
        newMessages,
        downloaded,
        failed,
    }
}

/** 启动时自动刷新（后台执行，不阻塞插件加载）
 *
 * 注意：任务结束后必须把 updateTask 置回 null，否则后续调用
 * 会永远拿到那个已完成的旧 Promise，导致「重试安装」无效。
 */
export function startBirthdayDataAutoUpdate() {
    if (updateTask) return updateTask
    updateTask = updateBirthdayData()
        .catch(err => {
            log.error(`[生日贺图] 自动更新失败：${err.message}`)
            return { ok: false, reason: err.message }
        })
        .finally(() => {
            updateTask = null
        })
    return updateTask
}

/**
 * 离线为本地已有贺图建立内容指纹（不联网）。
 *
 * 已有存量图在引入指纹机制前就已存在，缺少记录。
 * 该方法只扫描本地文件并登记 md5，可随时安全重跑；
 * 已登记且校验通过的文件会被跳过，不会重复计算。
 *
 * @returns {Promise<{ scanned:number, added:number, skipped:number, invalid:number }>}
 */
export async function buildLocalFingerprints() {
    const messages = loadMessagesFromDisk()
    let scanned = 0
    let added = 0
    let skipped = 0
    let invalid = 0

    for (const [role, byYear] of Object.entries(messages)) {
        for (const year of Object.keys(byYear)) {
            const key = `${role}-${year}`
            const filePath = targetPath(role, year)
            if (!fs.existsSync(filePath)) continue

            scanned++
            const check = await fingerprints.verify(key, filePath, { minBytes: IMAGE_MIN_BYTES })
            if (check.valid) { skipped++; continue }

            // 无记录或校验失败都重新登记（以当前磁盘内容为准）
            // 保留已有的来源标记（如米游社补位写入的 source/postId），避免被覆盖
            const prev = fingerprints.get(key) || {}
            const recorded = await fingerprints.record(key, filePath, {
                source: prev.source || 'local',
                ...(prev.remoteHash ? { remoteHash: prev.remoteHash } : {}),
                ...(prev.postId ? { postId: prev.postId } : {}),
            })
            if (recorded) added++
            else invalid++
        }
    }

    fingerprints.save()
    if (added) log.info(`[生日贺图] 已为 ${added} 张本地贺图建立指纹（扫描 ${scanned} 张）`)
    return { scanned, added, skipped, invalid }
}

// ---------- 对外接口 ----------
export function getBirthdayMessages() {
    // 文件被其它流程（如独立脚本或手动补图）改写后自动重读，避免进程内缓存过旧
    if (getMessagesFileMtimeMs() !== messagesCacheMtimeMs) messagesCache = loadMessagesFromDisk()
    return messagesCache
}

export function reloadBirthdayMessages() {
    messagesCache = loadMessagesFromDisk()
    return messagesCache
}

/**
 * 写入/覆盖单个角色某年的贺语，并落盘。
 *
 * 供「米游社当日补位」使用：wiki 主源跑完后，若官方当天已发帖，
 * 可用官方文案覆盖同一条记录（官方文案更完整、发得更早）。
 *
 * @param {string} role   角色中文名
 * @param {number|string} year 年份
 * @param {string} message 贺语文案
 * @returns {boolean} 是否有实际变更
 */
export function upsertBirthdayMessage(role, year, message) {
    if (!role || !year || typeof message !== 'string' || !message.trim()) return false

    const yearKey = String(year)
    const messages = getBirthdayMessages()
    const current = messages[role]?.[yearKey]
    // 内容相同则不重复写盘
    if (current === message) return false

    const next = { ...messages, [role]: { ...messages[role], [yearKey]: message } }

    try {
        fs.mkdirSync(path.dirname(DATA_JSON), { recursive: true })
        fs.writeFileSync(DATA_JSON, JSON.stringify(next, null, 2) + '\n', 'utf-8')
        messagesCache = next
        messagesCacheMtimeMs = getMessagesFileMtimeMs()
    } catch (err) {
        log.error(`[生日贺图] 写入 ${role} ${yearKey} 贺语失败：${err.message}`)
        return false
    }
    return true
}

/** 查询单个角色某年已有贺语 */
export function getBirthdayMessageOf(role, year) {
    return getBirthdayMessages()[role]?.[String(year)] ?? null
}

/** 仅供测试：重置内部状态 */
export function _resetForTests() {
    messagesCache = loadMessagesFromDisk()
    updateTask = null
    pageThrottle.reset()
    imageThrottle.reset()
}

/** 生日图指纹仓库（供巡检与补位模块共享同一份记录） */
export { fingerprints as birthdayFingerprints }

export const _internals = {
    DATA_JSON,
    FINGERPRINT_FILE,
    CHARACTER_DIR,
    PAGE_TEMPLATE,
    WIKI_HEADERS,
    parseYearWikitext,
    cleanMessage,
    fingerprints,
    targetPath,
    localImageExists,
    pageThrottle,
    imageThrottle,
}
