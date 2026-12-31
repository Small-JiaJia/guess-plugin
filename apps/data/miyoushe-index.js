// ============================================================
// 模块：米游社生日帖索引与缺图回填 (miyoushe-index)
// 职责：
//   1) 深翻官方公告区，把历年官方生日帖建成索引（角色-年份 -> postId）
//   2) 用索引为「wiki 有文案但缺图」的条目回填贺图
//
// 为什么需要索引：
//   官方公告区只能用 last_id 游标翻页，回到 2025-10 需要约 68 页。
//   若每张缺图都翻一遍，成本不可接受。
//   因此把「深翻」与「取图」解耦：深翻一次建索引，之后补图直接查索引。
//
// 实测结论（2026-12）：
//   - 公告区 forum_id=28 可回溯到 2025-10 及更早，68 页覆盖约 14 个月
//   - userPost?uid= 接口的 last_id 无效（每页都返回同一批），不能用于回溯
//   - 官方 uid 75276539，标题形如「角色名生日快乐」
//   - 官方帖配图 3000x3000，与 wiki 存量规格一致，无 watermark
// ============================================================

import fs from 'fs'
import path from 'path'
import { createThrottle } from '../shared/throttle.js'
import { createFingerprintStore } from '../shared/fingerprint.js'
import {
    CHARACTER_DIR,
    BIRTHDAY_DATA_FILE,
    BIRTHDAY_FINGERPRINT_FILE,
    CHARACTER_DATA_FILE,
    MIYOUSHE_POST_INDEX_FILE,
} from '../shared/paths.js'

const API_BASE = 'https://bbs-api.miyoushe.com/post/wapi'
const FORUM_ID = 28
const OFFICIAL_UID = '75276539'

const PAGE_SIZE = 20
/**
 * 深翻上限。
 *
 * 实测（2026-12）公告区可回溯到 2019-12-30（原神开服前），
 * 即官方历史帖的完整范围，约 376 页 / 535 条生日帖。
 * 留 450 页余量，确保未来几年仍能一次翻到底。
 */
const MAX_PAGES = 450
const IMAGE_TIMEOUT_MS = 30000
const IMAGE_MIN_BYTES = 4096
const WEBP_QUALITY = 88

const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36',
    'Referer': 'https://www.miyoushe.com/',
    'Accept': 'application/json, text/plain, */*',
}

const log = {
    // info 走 mark：云崽的 info 只输出到控制台，mark 才会落盘到 logs/command.*.log
    info: message => (globalThis.logger?.mark || globalThis.logger?.info)?.call(globalThis.logger, message),
    warn: message => globalThis.logger?.warn?.(message),
    error: message => globalThis.logger?.error?.(message),
}

const apiThrottle = createThrottle({
    minInterval: 700,
    jitter: 300,
    retry: 2,
    backoffBase: 2500,
    breakerThreshold: 5,
    cooldown: 20 * 60 * 1000,
    onWarn: reason => log.warn(`[米游社索引] ${reason}`),
})

const imageThrottle = createThrottle({
    minInterval: 400,
    jitter: 250,
    retry: 2,
    backoffBase: 1500,
    breakerThreshold: 5,
    cooldown: 10 * 60 * 1000,
    onWarn: reason => log.warn(`[米游社索引] ${reason}`),
})

const fingerprints = createFingerprintStore(BIRTHDAY_FINGERPRINT_FILE)

// ---------- 索引读写 ----------
function loadIndex() {
    try {
        if (!fs.existsSync(MIYOUSHE_POST_INDEX_FILE)) return { posts: {}, updatedAt: 0, oldestReached: null }
        const parsed = JSON.parse(fs.readFileSync(MIYOUSHE_POST_INDEX_FILE, 'utf-8'))
        if (!parsed || typeof parsed !== 'object') return { posts: {}, updatedAt: 0, oldestReached: null }
        return {
            posts: parsed.posts && typeof parsed.posts === 'object' ? parsed.posts : {},
            updatedAt: parsed.updatedAt || 0,
            oldestReached: parsed.oldestReached || null,
        }
    } catch {
        return { posts: {}, updatedAt: 0, oldestReached: null }
    }
}

function saveIndex(index) {
    try {
        fs.mkdirSync(path.dirname(MIYOUSHE_POST_INDEX_FILE), { recursive: true })
        fs.writeFileSync(MIYOUSHE_POST_INDEX_FILE, JSON.stringify(index, null, 2) + '\n', 'utf-8')
        return true
    } catch (err) {
        log.warn(`[米游社索引] 写入索引失败：${err.message}`)
        return false
    }
}

/** 查询某角色某年的官方生日帖索引记录（无则返回 null） */
export function getPostIndexRecord(role, year) {
    const index = loadIndex()
    return index.posts[`${role}-${year}`] || null
}

function loadMessages() {
    try {
        if (!fs.existsSync(BIRTHDAY_DATA_FILE)) return {}
        return JSON.parse(fs.readFileSync(BIRTHDAY_DATA_FILE, 'utf-8')) || {}
    } catch {
        return {}
    }
}

// ---------- 标题解析 ----------
/**
 * 从官方帖标题中解析出角色名。
 *
 * 标准格式（2021 年起）：「菲林斯生日快乐｜很荣幸能在这里遇到你…」
 * 早期格式（2020 年）：标题是角色台词，如「欸？祝我…生日快乐？」
 *   —— 这类无法从标题解析，需靠发布日期匹配（见 parseEarlySubject）。
 */
export function parseBirthdaySubject(subject) {
    if (typeof subject !== 'string') return null

    /**
     * 部分标题会把「生日」用引号括起来，例如：
     *   班尼特“生日”快乐｜我今天确实找到了不错的宝藏呢！
     * 直接匹配「生日快乐」会漏掉这类，先归一化掉引号。
     */
    const normalized = subject.replace(/[“”"'‘’「」]/g, '')
    if (!normalized.includes('生日快乐')) return null

    // 取「生日快乐」之前的部分作为角色名
    const name = normalized.split('生日快乐')[0].trim()
    if (!name) return null
    // 角色名不该包含标点或过长
    if (name.length > 12) return null
    if (/[|｜。，,！!？?]/.test(name)) return null

    return { role: name }
}

/**
 * 识别早期（2020 年）生日帖。
 *
 * 这类帖子的标题是角色台词而非「XX生日快乐」，无法从标题取名字。
 * 但它们有一个稳定特征：**发布日期恰好是某角色的生日**。
 * 因此用「日期 -> 角色」反查来定位。
 *
 * 注意早期标题连「生日」二字都可能没有，例如：
 *   「今天的午休时间，要陪姐姐一起吃蛋糕吗？」（丽莎 2020-06-09）
 *   「能够与你相识，是绫华我的幸运。」（神里绫华 2020-09-28）
 * 所以不能要求标题含「生日」，只能靠日期 + 后续过滤。
 *
 * @param {string} subject  帖子标题
 * @param {number} createdAt 发布时间戳（秒）
 * @param {Map<string,string[]>} birthdayMap  "M-D" -> [角色名...]
 */
export function parseEarlySubject(subject, createdAt, birthdayMap) {
    if (typeof subject !== 'string' || !subject) return null
    // 已能被标准规则解析的，交给 parseBirthdaySubject
    if (parseBirthdaySubject(subject)) return null

    const date = new Date(createdAt * 1000)
    // 官方帖固定在 UTC 04:00 左右发布（北京时间 12:00）。
    // 换算到 UTC+8 后取日期，避免跨时区错位。
    const local = new Date(date.getTime() + 8 * 3600 * 1000)
    const key = `${local.getUTCMonth() + 1}-${local.getUTCDate()}`

    const candidates = birthdayMap.get(key)

    /**
     * 特例：派蒙没有正式生日（角色数据里 birth 为 "?"），
     * 但官方在 2020-06-01 发过她的生日帖（正文明确写「派蒙的意思是…」）。
     * 这一天在 birthdayMap 里会被映射到「荒泷一斗」（2021 年才上线，2020 年无帖），
     * 所以必须把派蒙并入候选，再交给正文消歧。
     */
    if (key === '6-1') {
        const merged = new Set([...(candidates || []), '派蒙'])
        return { roles: [...merged], dateKey: key, special: true }
    }

    if (!candidates || !candidates.length) return null
    return { roles: candidates, dateKey: key }
}

/**
 * 用「标题 + 正文里出现的角色名」来消歧。
 *
 * 早期帖标题是台词，但正文常直接点名（如派蒙帖正文写「派蒙的意思是…」）。
 * 这一步能把「同一天多个角色」的候选收敛到唯一一个。
 *
 * @param {string} text 标题 + 正文
 * @param {string[]} candidates 候选角色名
 * @param {Set<string>} knownRoles 有文案的角色全集（用于校验）
 */
export function disambiguateByText(text, candidates, knownRoles) {
    if (!text || !candidates || candidates.length <= 1) return candidates || []

    const hits = candidates.filter(role => text.includes(role))
    if (hits.length) return hits

    // 正文没点名时，退回「有文案」的候选
    const withMessages = candidates.filter(role => knownRoles.has(role))
    if (withMessages.length) return withMessages

    return candidates
}

/**
 * 判断一条早期候选帖是否真的是生日贺图。
 *
 * 放开「标题含生日」的限制后，同一天的普通公告也会进候选
 * （例如 2020-08-26 既有凝光生日帖，也有「关注数突破70W」公告）。
 *
 * 重要：列表接口（userPost / getForumPostList）返回的 `images` 是
 * **纯 URL 字符串数组**，没有 width/height；只有 getPostFull 的
 * `image_list` 才带尺寸。因此这里不能强依赖尺寸，需按信息可得性降级：
 *
 *   1) 有画师署名  => 是贺图（最强判据）
 *   2) 有尺寸信息  => 方形 + 正文短
 *   3) 无尺寸信息  => 正文短 + 恰好有图片（列表摘要足够区分公告）
 *
 * 实测对照（2020 年，getPostFull 数据）：
 *   生日帖  3000x2500 / 2500x2500 / 3200x2500 / 4800x4800 / 800x800
 *           正文纯文本约 35~145 字
 *   公告帖  1380x2118（竖长）/ 1000x565（横幅）/ 1500x1500（OST 封面）
 *           正文纯文本通常超过 150 字
 *
 * @param {{content?:string, images?:Array}} post 帖子
 * @param {Array<{width?:number,height?:number}|string>} imageList 图片信息（可含尺寸或纯 URL）
 */
export function looksLikeBirthdayArt(post, imageList = []) {
    const raw = post?.content || ''
    // 1) 画师署名是强特征
    if (/感谢画师|画师[:：]|绘制贺图/.test(raw)) return true

    if (!Array.isArray(imageList) || !imageList.length) return false

    // 长度按纯文本算：正文含 HTML 标签会让字符数虚高
    const text = raw.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    // 贺图正文是一句台词；公告通常有大段说明
    const shortBody = text.length > 0 && text.length <= 200

    // 2) 有尺寸信息时，额外要求接近方形
    const first = imageList[0]
    if (first && typeof first === 'object' && first.width && first.height) {
        const ratio = first.height / first.width
        const isSquare = ratio >= 0.85 && ratio <= 1.2
        return isSquare && first.width >= 700 && shortBody
    }

    /**
     * 3) 无尺寸信息（列表接口）
     *
     * 列表返回的 content 是**被截断的摘要**（实测约 60~100 字），
     * 因此「正文短」在这里失去区分力——长文公告也会被截短。
     * 改为要求标题本身带生日语义：早期生日帖标题虽是台词，
     * 但大多含「生日」字样或第一人称口吻，而官方公告通常是
     * 陈述式标题（含《》、「」、数字、公告类词汇）。
     */
    const subject = post?.subject || ''
    if (/《|》|公告|说明|预告|上线|开启|活动|测试|版本|更新|关注数|直播|OST/.test(subject)) return false

    return shortBody
}

/** 从 created_at（秒）推算年份 */
function yearOf(createdAt) {
    return new Date(createdAt * 1000).getFullYear()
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
 * 构建「M-D -> [角色名...]」反查表，用于识别早期无标准标题的生日帖。
 *
 * 数据来自 birthdayMessages.json（wiki 主源）与角色数据，
 * 二者都已在启动时刷新，因此这里只读本地文件，不联网。
 */
export function buildBirthdayMap() {
    const map = new Map()

    // 优先用角色数据的 birth 字段（"7-5" 格式）
    let characterNames = []
    try {
        const raw = fs.existsSync(CHARACTER_DATA_FILE)
            ? JSON.parse(fs.readFileSync(CHARACTER_DATA_FILE, 'utf-8'))
            : {}
        for (const [name, data] of Object.entries(raw)) {
            const birth = data?.birth
            if (typeof birth !== 'string') continue
            const match = birth.match(/^(\d{1,2})-(\d{1,2})$/)
            if (!match) continue
            const key = `${Number(match[1])}-${Number(match[2])}`
            if (!map.has(key)) map.set(key, [])
            map.get(key).push(name)
            characterNames.push(name)
        }
    } catch { /* 忽略，退回文案表 */ }

    // 兜底：从贺语文案里出现过的角色补齐
    if (!characterNames.length) {
        try {
            const messages = loadMessages()
            for (const name of Object.keys(messages)) {
                const data = getCharacterBirth(name)
                if (!data) continue
                const match = data.match(/^(\d{1,2})-(\d{1,2})$/)
                if (!match) continue
                const key = `${Number(match[1])}-${Number(match[2])}`
                if (!map.has(key)) map.set(key, [])
                map.get(key).push(name)
            }
        } catch { /* 忽略 */ }
    }

    return map
}

/** 从 characterData.json 直接读某角色生日（避免循环依赖 character-data 模块） */
function getCharacterBirth(name) {
    try {
        const raw = JSON.parse(fs.readFileSync(CHARACTER_DATA_FILE, 'utf-8'))
        return raw?.[name]?.birth || null
    } catch {
        return null
    }
}

/**
 * 深翻官方公告区，建立「角色-年份 -> postId」索引。
 *
 * @param {object} options
 * @param {number} options.maxPages     最多翻多少页（默认 MAX_PAGES）
 * @param {string} options.stopBefore   早于该日期(YYYY-MM-DD)时停止
 * @param {(info:object)=>void} options.onProgress 进度回调
 * @returns {Promise<{scanned:number, found:number, pages:number, oldestReached:string|null}>}
 */
export async function buildPostIndex(options = {}) {
    const {
        maxPages = MAX_PAGES,
        stopBefore = null,
        onProgress = null,
        /**
         * 增量模式：翻到「已知最新帖」就停。
         *
         * 索引一旦建立，日常只需补齐「上次之后新增的帖子」。
         * 默认翻 1 页即可覆盖约 2 周，成本可忽略；
         * 若隔了很久没更新，会自动多翻几页直到接上已知记录。
         */
        incremental = false,
        /**
         * 数据源：
         *   'forum'    官方公告区（默认，回溯快）
         *   'userPost' 官方账号全板块（能覆盖 2020 年 forum 26 的早期帖）
         */
        source = 'forum',
    } = options

    const index = loadIndex()
    const stopDate = stopBefore ? new Date(stopBefore) : null

    // 早期帖识别所需的「M-D -> 角色」反查表
    const birthdayMap = buildBirthdayMap()
    // 只收录 wiki 确实有文案的组合，避免把同一天的其他帖子误当生日帖
    const expectedKeys = new Set()
    const messageRoles = new Set()
    for (const [role, byYear] of Object.entries(loadMessages())) {
        messageRoles.add(role)
        for (const year of Object.keys(byYear)) expectedKeys.add(`${role}-${year}`)
    }

    // 已知的最新帖时间戳，作为增量模式的停止条件
    const knownLatest = incremental
        ? Math.max(0, ...Object.values(index.posts).map(p => p.createdAt || 0))
        : 0

    let lastId = null
    let offset = null
    let page = 0
    let found = 0
    let oldestReached = index.oldestReached

    while (page < maxPages) {
        if (apiThrottle.breakerOpen()) {
            log.warn('[米游社索引] 已熔断，提前结束翻页')
            break
        }

        /**
         * 两种数据源，按可用性选择：
         *
         * getForumPostList（forum_id=28）
         *   官方公告区，帖子密、回溯快（381 页到 2019）。
         *   但 2020 年部分生日帖发在 forum 26，这里看不到。
         *
         * userPost（uid=75276539）
         *   官方账号全板块发帖，能覆盖 forum 26 的早期内容。
         *   但混入大量非生日公告，同样页数覆盖的时间更短（180 页才到 2020-06）。
         *   分页用 offset + next_offset（last_id 在此接口无效）。
         */
        const useUserPost = source === 'userPost'
        const url = useUserPost
            ? `${API_BASE}/userPost?uid=${OFFICIAL_UID}&page_size=${PAGE_SIZE}`
                + (offset ? `&offset=${offset}` : '')
            : `${API_BASE}/getForumPostList?forum_id=${FORUM_ID}&page_size=${PAGE_SIZE}&type=2`
                + (lastId ? `&last_id=${lastId}` : '')
        const data = await fetchJson(url)
        const list = data?.list || []
        if (!list.length) break

        for (const item of list) {
            const post = item?.post
            if (!post) continue
            if (String(post.uid) !== OFFICIAL_UID) continue

            const year = yearOf(post.created_at)

            // 1) 标准格式：标题形如「XX生日快乐」
            const parsed = parseBirthdaySubject(post.subject)
            if (parsed) {
                const key = `${parsed.role}-${year}`
                if (!index.posts[key]) {
                    index.posts[key] = {
                        postId: post.post_id,
                        createdAt: post.created_at,
                        subject: post.subject,
                    }
                    found++
                }
                continue
            }

            // 2) 早期格式：标题是台词，用「发布日期 == 角色生日」反查
            const early = parseEarlySubject(post.subject, post.created_at, birthdayMap)
            if (!early) continue

            // 同一天既有生日帖也有普通公告，先用贺图特征过滤
            if (!looksLikeBirthdayArt(post, post.images || [])) continue

            // 同一天可能有多个角色生日，用标题+正文里出现的名字消歧
            const text = `${post.subject || ''} ${post.content || ''}`
            const roles = disambiguateByText(text, early.roles, messageRoles)

            for (const role of roles) {
                const key = `${role}-${year}`
                if (index.posts[key]) continue
                // 只收录 wiki 确实有文案的组合，避免误收同日其他帖
                if (!expectedKeys.has(key)) continue
                index.posts[key] = {
                    postId: post.post_id,
                    createdAt: post.created_at,
                    subject: post.subject,
                    early: true,
                }
                found++
            }
        }

        const last = list[list.length - 1].post
        const oldest = new Date(last.created_at * 1000)
        oldestReached = oldest.toISOString().slice(0, 10)

        page++
        if (onProgress) onProgress({ page, oldestReached, found })

        // 增量模式：本页最旧帖已不晚于已知最新帖，说明接上了，可以停。
        // 注意 createdAt 存的是「秒」，两边必须同单位比较。
        if (incremental && knownLatest && last.created_at <= knownLatest) break

        if (stopDate && oldest < stopDate) break

        // 两种数据源的游标字段不同：
        //   forum 用 last_id（帖子 ID）
        //   userPost 用 next_offset（接口显式返回，last_id 对它无效）
        if (useUserPost) {
            offset = data?.next_offset
            if (!offset) break
        } else {
            lastId = last.post_id
            if (!lastId) break
        }
    }

    index.updatedAt = Date.now()
    // 增量模式不更新 oldestReached（它只前进第一页，会误导「已回溯到哪」的记录）
    if (!incremental) index.oldestReached = oldestReached
    saveIndex(index)

    if (found) log.info(`[米游社索引] 新增 ${found} 条官方生日帖索引（共 ${Object.keys(index.posts).length} 条）`)

    return {
        scanned: page * PAGE_SIZE,
        found,
        pages: page,
        total: Object.keys(index.posts).length,
        oldestReached,
    }
}

/** 取帖子详情：正文 + 最大图 */
export async function fetchPostDetail(postId) {
    const data = await fetchJson(`${API_BASE}/getPostFull?post_id=${postId}`)
    const post = data?.post?.post
    if (!post) return null

    const images = data?.post?.image_list || []
    const best = images
        .filter(img => img?.url)
        .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0]

    // structured_content 是结构化富文本，比 HTML 清洗可靠
    let message = ''
    const structured = post.structured_content
    if (structured) {
        try {
            const blocks = typeof structured === 'string' ? JSON.parse(structured) : structured
            message = (Array.isArray(blocks) ? blocks : [])
                .filter(block => typeof block?.insert === 'string')
                .map(block => block.insert)
                .join('')
                .trim()
        } catch { /* 解析失败则留空 */ }
    }

    return {
        message,
        image: best ? { url: best.url, width: best.width, height: best.height } : null,
    }
}

// ---------- 缺图检测 ----------
/**
 * 找出「有文案但缺图或图损坏」的条目。
 *
 * 除了贺语表，还把米游社索引中已确认的常规生日帖（非 early 误收）
 * 一并纳入巡检：wiki 页面偶尔会把刚过生日/待发布的条目用 <!-- --> 注释掉，
 * 若只看贺语表会漏检这些角色（例如 2026-12-18 那维莱特）。
 */
export async function findMissingImages() {
    const messages = loadMessages()
    const seen = new Set()
    const candidates = []

    for (const [role, byYear] of Object.entries(messages)) {
        for (const year of Object.keys(byYear)) {
            const key = `${role}-${year}`
            if (seen.has(key)) continue
            seen.add(key)
            candidates.push({ role, year, key })
        }
    }

    const index = loadIndex()
    for (const [key, record] of Object.entries(index.posts)) {
        if (seen.has(key) || record?.early) continue
        const sep = key.lastIndexOf('-')
        if (sep <= 0) continue
        const role = key.slice(0, sep)
        const year = key.slice(sep + 1)
        if (!/^\d{4}$/.test(year)) continue
        seen.add(key)
        candidates.push({ role, year, key })
    }

    const missing = []
    for (const item of candidates) {
        const filePath = path.join(CHARACTER_DIR, item.role, 'imgs', `Birthday-${item.year}.webp`)
        const check = await fingerprints.verify(item.key, filePath, { minBytes: IMAGE_MIN_BYTES })
        if (check.valid) continue
        missing.push({ role: item.role, year: item.year, key: item.key, reason: check.reason })
    }
    return missing
}

// ---------- 回填 ----------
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
        return true
    } catch (err) {
        try {
            if (fs.existsSync(temp)) fs.unlinkSync(temp)
        } catch { /* 忽略清理失败 */ }
        log.warn(`[米游社索引] 保存 ${role}-${year} 贺图失败：${err.message}`)
        imageThrottle.noteFailure()
        return false
    }
}

/**
 * 为缺图条目回填贺图。
 *
 * 只有当「有缺图」且「索引里查不到」时才会翻页补索引，
 * 因此日常启动（无缺图）不会产生任何网络请求。
 *
 * @param {object} options
 * @param {boolean} options.rebuildIndex  强制重建/补全索引
 * @param {boolean} options.incremental   增量模式：只补最近新增的帖子（翻 1~2 页即停）
 * @param {string}  options.stopBefore    索引回溯下限（YYYY-MM-DD）
 * @param {number}  options.limit         最多回填多少张
 * @param {boolean} options.dryRun        只报告不下载
 */
export async function backfillMissingImages(options = {}) {
    const {
        rebuildIndex = false,
        incremental = false,
        stopBefore = null,
        limit = Infinity,
        dryRun = false,
    } = options

    const missing = await findMissingImages()
    if (!missing.length) {
        // 无缺图：不碰网络。索引的日常更新交给 refreshIndex 单独负责。
        return { ok: true, missing: 0, filled: 0, failed: 0, skipped: 0, details: [] }
    }

    log.info(`[米游社索引] 发现 ${missing.length} 张缺图/损坏，开始回填`)

    let index = loadIndex()
    const missingKeys = new Set(missing.map(item => item.key))
    const notIndexed = [...missingKeys].filter(key => !index.posts[key])

    let indexInfo = null
    // 只有「有缺图且索引查不到」时才值得翻页，避免无谓开销
    if (rebuildIndex || (notIndexed.length && incremental)) {
        indexInfo = await buildPostIndex({ stopBefore, incremental })
        index = loadIndex()
    }

    const details = []
    let filled = 0
    let failed = 0
    let skipped = 0

    for (const item of missing) {
        if (filled >= limit) break

        const record = index.posts[item.key]
        if (!record) {
            skipped++
            details.push({ key: item.key, status: 'no-index' })
            continue
        }

        if (dryRun) {
            details.push({ key: item.key, status: 'would-fill', postId: record.postId })
            continue
        }

        const detail = await fetchPostDetail(record.postId)
        if (!detail?.image?.url) {
            failed++
            details.push({ key: item.key, status: 'no-image', postId: record.postId })
            continue
        }

        const ok = await downloadImage(item.role, item.year, detail.image.url)
        if (!ok) {
            failed++
            details.push({ key: item.key, status: 'download-failed', postId: record.postId })
            continue
        }

        await fingerprints.record(item.key, path.join(CHARACTER_DIR, item.role, 'imgs', `Birthday-${item.year}.webp`), {
            source: 'miyoushe',
            postId: record.postId,
            width: detail.image.width,
            height: detail.image.height,
        })
        filled++
        details.push({ key: item.key, status: 'filled', postId: record.postId })
    }

    fingerprints.save()

    if (filled) log.info(`[米游社索引] 已回填 ${filled} 张贺图`)

    return {
        ok: true,
        missing: missing.length,
        filled,
        failed,
        skipped,
        details,
        index: indexInfo,
    }
}

/**
 * 增量刷新索引（日常维护）。
 *
 * 索引随仓库分发，但官方每年都会新增生日帖，需要持续补齐。
 * 增量模式翻到「已知最新帖」就停，通常 1~2 页即可，成本可忽略。
 *
 * @param {object} options
 * @param {number} options.maxPages 本次最多翻多少页（默认 10，足够覆盖数月空窗）
 */
export async function refreshIndex(options = {}) {
    const { maxPages = 10 } = options
    const index = loadIndex()

    /**
     * 索引为空说明从未建立过，需要完整重建。
     *
     * 注意必须跑**两个源**：
     *   forum    覆盖 2021 年起的标准帖（帖子密、回溯快）
     *   userPost 覆盖 2020 年发在 forum 26 的早期帖
     * 只跑 forum 会丢掉 2020 年那批（约 20 条），且不会有任何报错提示。
     */
    if (!Object.keys(index.posts).length) {
        const forum = await buildPostIndex({ source: 'forum', maxPages: MAX_PAGES })
        const userPost = await buildPostIndex({ source: 'userPost', maxPages: MAX_PAGES })
        return {
            rebuilt: true,
            found: forum.found + userPost.found,
            pages: forum.pages + userPost.pages,
            total: Object.keys(loadIndex().posts).length,
            oldestReached: loadIndex().oldestReached,
        }
    }

    return buildPostIndex({ maxPages, incremental: true })
}

/** 仅供测试 */
export function _resetForTests() {
    apiThrottle.reset()
    imageThrottle.reset()
}

export const _internals = {
    FORUM_ID,
    OFFICIAL_UID,
    MAX_PAGES,
    HEADERS,
    MIYOUSHE_POST_INDEX_FILE,
    apiThrottle,
    imageThrottle,
    fingerprints,
    loadIndex,
    saveIndex,
    parseBirthdaySubject,
    findMissingImages,
}
