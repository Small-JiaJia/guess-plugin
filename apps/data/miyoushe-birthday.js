// ============================================================
// 模块：米游社当日生日补位 (miyoushe-birthday)
// 职责：仅当「今天」有角色过生日时，定向抓一次官方生日动态，
//       用它补上 wiki 主源当天可能还没更新的一条贺语与贺图。
//
// 定位说明（重要）：
//   这是「补位」而非主源。wiki 有 2020 年至今的全量历史，
//   而米游社论坛按时间流翻页，历史无法完整回溯（翻 8 页仅覆盖约 1.5 个月）。
//   因此本模块刻意只处理「当天」一个日期，绝不翻历史。
//
// 成本控制：
//   - 当天没有角色生日时，直接返回，零网络请求
//   - 有生日时最多翻 PAGE_LIMIT 页，命中即停
//   - 全程走独立节流器，并带熔断
//
// 风控要点（实测）：
//   不带 Referer 会直接 403 Forbidden；page 参数无效，必须用 last_id 游标翻页
// ============================================================

import fs from 'fs'
import path from 'path'
import { createThrottle } from '../shared/throttle.js'
import { createFingerprintStore } from '../shared/fingerprint.js'
import { CHARACTER_DIR, BIRTHDAY_FINGERPRINT_FILE } from '../shared/paths.js'
import {
    getBirthdayMessages,
    getBirthdayMessageOf,
    upsertBirthdayMessage,
} from './birthday-data.js'
import { getCharacterData } from './character-data.js'

const API_BASE = 'https://bbs-api.miyoushe.com/post/wapi'
// 28 = 原神官方公告区；75276539 = 官方发布账号
const FORUM_ID = 28
const OFFICIAL_UID = '75276539'

const PAGE_LIMIT = 3
const PAGE_SIZE = 20
const IMAGE_TIMEOUT_MS = 30000
const IMAGE_MIN_BYTES = 4096
const WEBP_QUALITY = 88

// 缺少 Referer 会被判定为爬虫并返回 403
const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
    'Referer': 'https://www.miyoushe.com/',
    'Accept': 'application/json, text/plain, */*',
}

const log = {
    info: message => globalThis.logger?.info?.(message),
    warn: message => globalThis.logger?.warn?.(message),
    error: message => globalThis.logger?.error?.(message),
}

const apiThrottle = createThrottle({
    minInterval: 800,
    jitter: 400,
    retry: 2,
    backoffBase: 2000,
    breakerThreshold: 4,
    cooldown: 15 * 60 * 1000,
    onWarn: reason => log.warn(`[米游社补位] ${reason}`),
})

const imageThrottle = createThrottle({
    minInterval: 400,
    jitter: 250,
    retry: 2,
    backoffBase: 1500,
    breakerThreshold: 5,
    cooldown: 10 * 60 * 1000,
    onWarn: reason => log.warn(`[米游社补位] ${reason}`),
})

let lastRunDate = null

// ---------- 日期工具 ----------
/** 把 birth 字段（"12-11"）与给定日期比对 */
export function isBirthdayToday(birth, date = new Date()) {
    if (typeof birth !== 'string') return false
    const match = birth.match(/^(\d{1,2})-(\d{1,2})$/)
    if (!match) return false
    return Number(match[1]) === date.getMonth() + 1
        && Number(match[2]) === date.getDate()
}

/** 找出今天过生日的角色 */
export function findTodaysBirthdayRoles(date = new Date(), messages = null) {
    const source = messages || getBirthdayMessages()
    const roles = []

    for (const name of Object.keys(source)) {
        const data = getCharacterData(name)
        if (!data?.birth) continue
        if (isBirthdayToday(data.birth, date)) roles.push({ name, birth: data.birth })
    }
    return roles
}

/** YYYY-MM-DD，用于按日去重 */
function dateKey(date) {
    const y = date.getFullYear()
    const m = String(date.getMonth() + 1).padStart(2, '0')
    const d = String(date.getDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
}

// ---------- 正文清洗 ----------
/**
 * 官方帖正文是富文本 HTML，图片被包在 <div class="ql-image"> 里，
 * 需要整体剔除后再去标签，否则会把图片标记残留进贺语。
 */
export function cleanPostContent(html) {
    if (typeof html !== 'string') return ''
    let text = html
    // 移除整块图片容器（含内部 img）
    text = text.replace(/<div[^>]*class="[^"]*ql-image[^"]*"[\s\S]*?<\/div>\s*<\/div>/g, '')
    // 兜底：移除任何残留的 img 标签
    text = text.replace(/<img[^>]*>/g, '')
    // 段落与换行转成 <br>，与 wiki 来源的格式保持一致
    // 段落结束视作换行，与 wiki 来源的 <br> 保持一致
    text = text.replace(/<\/p>\s*/g, '\u0000BR\u0000')
    text = text.replace(/<br\s*\/?>/g, '\u0000BR\u0000')
    // 去掉剩余标签（此时 <br> 已被占位符保护，不会被误删）
    text = text.replace(/<[^>]+>/g, '')
    // 还原换行标记
    text = text.replace(/\u0000BR\u0000/g, '<br>')
    // 空白归一
    text = text.replace(/[ \t]+/g, ' ').replace(/(<br>)+/g, '<br>')
    return text.trim().replace(/^<br>|<br>$/g, '').trim()
}

// ---------- 抓取 ----------
async function fetchJson(url) {
    if (apiThrottle.breakerOpen()) return null
    try {
        await apiThrottle.waitTurn()
        const response = await fetch(url, {
            headers: HEADERS,
            signal: AbortSignal.timeout(20000),
        })
        if (!response.ok) {
            apiThrottle.noteFailure()
            return null
        }
        const json = await response.json()
        // retcode 1102 是频控信号，非「不存在」
        if (json?.retcode !== 0) {
            apiThrottle.noteFailure()
            return null
        }
        apiThrottle.noteSuccess()
        return json.data
    } catch {
        apiThrottle.noteFailure()
        return null
    }
}

/**
 * 在官方公告区里找今天的生日帖。
 * 只翻有限页数，且只认官方账号发布的、标题形如「XX生日快乐」的帖子。
 */
export async function findBirthdayPost(roleName, date = new Date()) {
    let lastId = null

    for (let page = 0; page < PAGE_LIMIT; page++) {
        if (apiThrottle.breakerOpen()) return null
        const url = `${API_BASE}/getForumPostList?forum_id=${FORUM_ID}&page_size=${PAGE_SIZE}&type=2`
            + (lastId ? `&last_id=${lastId}` : '')
        const data = await fetchJson(url)
        const list = data?.list || []
        if (!list.length) return null

        for (const item of list) {
            const post = item?.post
            if (!post) continue
            if (String(post.uid) !== OFFICIAL_UID) continue

            const subject = post.subject || ''
            if (!subject.includes(roleName)) continue
            if (!/生日快乐/.test(subject)) continue

            // 只接受当天（或前一天深夜）发布的，避免抓到去年同名的帖
            const created = new Date((post.created_at || 0) * 1000)
            if (dateKey(created) !== dateKey(date)) continue

            return {
                postId: post.post_id,
                subject,
                createdAt: created,
            }
        }

        lastId = list[list.length - 1]?.post?.post_id
        if (!lastId) return null
    }
    return null
}

/** 取帖子详情：正文文案 + 贺图直链 */
export async function fetchPostDetail(postId) {
    const data = await fetchJson(`${API_BASE}/getPostFull?post_id=${postId}`)
    const post = data?.post?.post
    if (!post) return null

    const images = data?.post?.image_list || []
    // 贺图是正方形大图，取最大的一张
    const best = images
        .filter(img => img?.url)
        .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0]

    return {
        message: cleanPostContent(post.content),
        image: best ? { url: best.url, width: best.width, height: best.height } : null,
    }
}

// 与 wiki 主源共用同一份生日图指纹文件：
// 米游社补位写入的图同样要能被主源的完整性校验识别，否则会被反复重下
const fingerprints = createFingerprintStore(BIRTHDAY_FINGERPRINT_FILE)

async function downloadImage(role, year, imageUrl) {
    const imgsDir = path.join(CHARACTER_DIR, role, 'imgs')
    const target = path.join(imgsDir, `Birthday-${year}.webp`)
    const temp = `${target}.tmp`

    if (imageThrottle.breakerOpen()) return false
    try {
        await imageThrottle.waitTurn()
        const response = await fetch(imageUrl, {
            headers: { 'User-Agent': HEADERS['User-Agent'], 'Referer': HEADERS.Referer },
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
        // 保持原始分辨率，与 wiki 来源的存量图一致
        const webp = await sharp(buffer).webp({ quality: WEBP_QUALITY }).toBuffer()

        fs.mkdirSync(imgsDir, { recursive: true })
        fs.writeFileSync(temp, webp)
        fs.renameSync(temp, target)
        imageThrottle.noteSuccess()
        // 返回落盘后的 webp，供调用方登记内容指纹
        return webp
    } catch (err) {
        try {
            if (fs.existsSync(temp)) fs.unlinkSync(temp)
        } catch { /* 忽略清理失败 */ }
        log.warn(`[米游社补位] 保存 ${role}-${year} 贺图失败：${err.message}`)
        imageThrottle.noteFailure()
        return null
    }
}

/**
 * 当日补位主流程。
 *
 * @param {object} options
 * @param {Date}   options.date        指定日期（测试用，默认今天）
 * @param {boolean} options.force      忽略「今天已跑过」的去重
 * @param {boolean} options.download   是否下载贺图
 * @returns {Promise<object>} 执行结果摘要
 */
export async function runMiyousheBirthdaySupplement(options = {}) {
    const { date = new Date(), force = false, download = true } = options
    const today = dateKey(date)

    // 非当日重复执行直接跳过，避免每次重启都重复请求
    if (!force && lastRunDate === today) {
        return { ok: true, skipped: 'already-ran-today', date: today }
    }

    const roles = findTodaysBirthdayRoles(date)
    if (!roles.length) {
        // 今天没人过生日：零网络请求
        lastRunDate = today
        return { ok: true, skipped: 'no-birthday-today', date: today }
    }

    log.info(`[米游社补位] 今日生日角色：${roles.map(r => r.name).join('、')}，尝试获取官方动态`)

    const year = date.getFullYear()
    const results = []

    for (const { name } of roles) {
        const result = { role: name, message: false, image: false, found: false }

        const post = await findBirthdayPost(name, date)
        if (!post) {
            result.found = false
            results.push(result)
            continue
        }

        result.found = true
        const detail = await fetchPostDetail(post.postId)
        if (!detail) {
            results.push(result)
            continue
        }

        // 只有当官方文案与现有不同才覆盖
        if (detail.message) {
            const existing = getBirthdayMessageOf(name, year)
            if (existing !== detail.message) {
                result.message = upsertBirthdayMessage(name, year, detail.message)
            }
        }

        // 贺图：用内容指纹判断是否需要补，而不是只看文件是否存在
        const imgPath = path.join(CHARACTER_DIR, name, 'imgs', `Birthday-${year}.webp`)
        const key = `${name}-${year}`
        const integrity = await fingerprints.verify(key, imgPath, { minBytes: IMAGE_MIN_BYTES })

        if (download && !integrity.valid && detail.image?.url) {
            // 本地图损坏（非缺失）时记一笔，便于排查
            if (integrity.reason && integrity.reason !== 'missing' && integrity.reason !== 'no-fingerprint') {
                log.info(`[米游社补位] ${name}-${year} 贺图异常(${integrity.reason})，重新获取`)
            }
            const webp = await downloadImage(name, year, detail.image.url)
            if (webp) {
                result.image = true
                // 登记内容指纹 + 米游社来源信息
                await fingerprints.record(key, imgPath, {
                    source: 'miyoushe',
                    postId: post.postId,
                    width: detail.image.width,
                    height: detail.image.height,
                })
            }
        }
        results.push(result)
    }

    fingerprints.save()
    lastRunDate = today

    const okCount = results.filter(r => r.message || r.image).length
    if (okCount) {
        log.info(`[米游社补位] 已更新 ${okCount} 个角色的当日贺语/贺图`)
    }

    return {
        ok: true,
        date: today,
        roles: roles.map(r => r.name),
        results,
        updated: okCount,
    }
}

/** 启动时补位（后台执行，绝不抛错影响插件加载） */
export function startMiyousheBirthdaySupplement(options = {}) {
    return runMiyousheBirthdaySupplement(options)
        .catch(err => {
            log.error(`[米游社补位] 执行失败：${err.message}`)
            return { ok: false, reason: err.message }
        })
}

/** 仅供测试 */
export function _resetForTests() {
    lastRunDate = null
    apiThrottle.reset()
    imageThrottle.reset()
}

export const _internals = {
    FORUM_ID,
    OFFICIAL_UID,
    PAGE_LIMIT,
    HEADERS,
    cleanPostContent,
    findBirthdayPost,
    fetchPostDetail,
    apiThrottle,
    imageThrottle,
    isBirthdayToday,
    dateKey,
}
