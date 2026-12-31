// ============================================================
// 模块：资源安装 (install)
// 职责：`#安装猜角色资源` 展示说明，`#更新猜角色资源` 执行下载。
//
// 背景：
//   早期版本在启动钩子里静默下载料理图标、生日贺图、米游社补位等素材。
//   首次安装时用户会看到几百次未知网络请求和大量磁盘写入，
//   容易误以为插件在做别的事。改为显式指令后：
//     - 启动只做纯本地生成（genshin-db -> cache）
//     - 下载由用户主动触发，并先收到「将要下载什么、多大体积」的说明
//
// 并发风险（本文件的核心关注点）：
//   1. 多群同时发送指令 —— 用进程级单例锁串行化，后来者收到「正在安装」
//   2. 同一用户连点       —— 同上，锁在第一个 await 前置位
//   3. 进程被重启中断     —— 素材文件用临时文件 + rename 原子落盘，
//                           半截文件不会污染正式路径
//   4. 重复下载           —— 各阶段自带指纹/存在性判断，已存在则跳过
//
// 性能说明：
//   下载模块（food/birthday/miyoushe）体积大且会间接拉起 genshin-db，
//   因此采用**动态导入**，只在真正安装时才加载。
//   各玩法入口只用到 checkAssetsInstalled / notInstalledMessage，
//   这两个函数不依赖任何下载模块。
// ============================================================

import fs from 'fs'
import path from 'path'
import {
    CHARACTER_DIR, characterImgsDir, FOOD_DATA_FILE,
    BIRTHDAY_DATA_FILE,
    MIYOUSHE_POST_INDEX_FILE,
    FACE_MODEL_FILE,
    FACE_MODEL_URL,
    U2NETP_MODEL_FILE,
    U2NETP_MODEL_URL,
} from './shared/paths.js'

/**
 * 安装任务单例。
 *
 * 注意：必须用「同步置位」的方式加锁——若先 await 再置位，
 * 两个几乎同时到达的请求都会通过 `if (installTask)` 检查。
 * 这里的写法保证从「检查」到「置位」之间没有 await。
 */
let installTask = null

/** 安装是否正在进行 */
export function isInstalling() {
    return installTask !== null
}

/** 安装进度信息（供状态查询） */
let installProgress = { stage: '', startedAt: 0 }

export function getInstallProgress() {
    return { ...installProgress, running: isInstalling() }
}

/** 安装说明文案 */
export const INSTALL_INTRO = [
    '【安装猜角色资源】',
    '',
    '本插件启动时不会自动下载任何素材，需要手动安装一次。',
    '',
    '将要下载：',
    '1. 生日贺语与贺图（约 460 张，220 MB）',
    '2. 特色料理图标（约 120 张，2 MB）',
    '3. 米游社补位与缺图回填（按需）',
    '4. 动漫脸检测模型（约 12 MB，用于精确避开脸部）',
    '5. 显著性模型（约 4.4 MB，用于生日贺图选区）',
    '',
    '合计约 240 MB，视网络需 5~20 分钟。',
    '安装期间其它玩法可正常使用，但不要重复发送本指令。',
    '',
    '开始下载或补齐素材，请发送：#更新猜角色资源',
].join('\n')

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8')) || {}
    } catch {
        return {}
    }
}

/**
 * 检测文字数据是否就绪。
 *
 * 文字数据与图片不同：它体积小、生成快，但同样需要联网，
 * 因此统一由安装流程负责，避免用户以为「装完图片就万事大吉」。
 *
 * 两项需要联网获取：
 *   - 生日贺语：猜对后展示的文案，来自 Bwiki
 *   - 米游社索引：生日帖索引，用于补位与缺图回填
 *
 * 多语言名称不在此列：它由 genshin-db 在内存中直接生成，不落地文件，
 * 也不受安装流程影响。
 *
 * @returns {{ birthdayMessages: number, postIndex: number }}
 */
export function checkTextData(birthday = readJson(BIRTHDAY_DATA_FILE)) {
    const index = readJson(MIYOUSHE_POST_INDEX_FILE)

    return {
        birthdayMessages: birthday ? Object.keys(birthday).length : 0,
        postIndex: index?.posts ? Object.keys(index.posts).length : 0,
    }
}

/** 只查本地目录和元数据，不联网、不解码图片。料理范围与下载器一致。 */
export function checkAssetsInstalled() {
    let birthdayRoles = 0
    let foodRoles = 0
    const food = readJson(FOOD_DATA_FILE)
    const birthday = readJson(BIRTHDAY_DATA_FILE)
    const missingFood = []
    const presentBirthday = new Set()

    let dirs = []
    try {
        dirs = fs.readdirSync(CHARACTER_DIR, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => d.name)
    } catch { /* 未安装时按空目录统计 */ }

    for (const name of dirs) {
        let files = []
        try {
            files = fs.readdirSync(characterImgsDir(name), { withFileTypes: true })
                .filter(f => f.isFile()).map(f => f.name)
        } catch { /* 缺少 imgs 目录的角色也应计入缺图 */ }
        const before = presentBirthday.size
        for (const file of files) {
            const match = /^Birthday-(\d+)\.(webp|png|jpg|jpeg)$/i.exec(file)
            if (match) presentBirthday.add(`${name}-${match[1]}`)
        }
        if (presentBirthday.size > before) birthdayRoles++
        if (food[name]?.specialDish && food[name].icon) {
            if (files.includes('food.webp')) foodRoles++
            else missingFood.push(name)
        }
    }
    let missingBirthday = 0
    for (const [role, years] of Object.entries(birthday)) {
        for (const year of Object.keys(years || {})) {
            if (!presentBirthday.has(`${role}-${year}`)) missingBirthday++
        }
    }
    const status = {
        ...checkTextData(birthday), birthdayRoles, missingBirthday, totalRoles: dirs.length,
        foodRoles, foodTotal: foodRoles + missingFood.length, missingFood,
    }
    return { ...status, installed: !deriveStatusFlags(status).needDownload }
}

/**
 * 汇总素材状态，供 `#查看素材状态` 展示。
 *
 * 与 checkAssetsInstalled 的区别：这里会一并检查 miao-plugin 是否可用，
 * 因为基础图（头像/立绘/名片/命座/天赋）全部来自它，
 * 用户看到「头像能玩但料理不能玩」时容易困惑，需要把来源讲清楚。
 *
 * @returns {Promise<object>} 状态快照
 */
export async function getAssetStatus() {
    const { isMiaoAvailable } = await import('./shared/resource-resolver.js')
    const { isFaceDetectorAvailable } = await import('./engine/face-detector.js')
    const { isSaliencyAvailable } = await import('./engine/u2net-saliency.js')
    const base = checkAssetsInstalled()

    return {
        ...base,
        miaoAvailable: isMiaoAvailable(),
        faceModel: isFaceDetectorAvailable(),
        u2netp: isSaliencyAvailable(),
        installing: isInstalling(),
        stage: installProgress.stage,
    }
}

/**
 * 从状态快照派生展示/判定用的标志位。
 *
 * 集中在一处，避免「展示行」与「needDownload 判定」对同一字段做出不同解释
 * （历史上 faceModel 的 undefined/false 就曾在此分叉，导致测试出现假失败）。
 */
export function deriveStatusFlags(status) {
    const { birthdayRoles = 0, foodRoles = 0, foodTotal = foodRoles, birthdayMessages = 0, faceModel } = status
    const foodMissing = foodRoles === 0 || foodRoles < foodTotal
    const birthdayMissing = birthdayRoles === 0 || status.missingBirthday > 0
    return {
        // 旧调用方可能不传 faceModel；undefined 时既不高亮也不算缺失
        showFaceRow: faceModel !== undefined,
        faceMissing: faceModel === false,
        foodMissing, birthdayMissing,
        needDownload: birthdayMissing || foodMissing || birthdayMessages === 0,
    }
}

/** 把状态渲染成给人看的多行文本 */
export function renderAssetStatus(status) {
    const {
        totalRoles, birthdayRoles, foodRoles,
        birthdayMessages = 0, postIndex = 0,
        miaoAvailable, faceModel, u2netp, installing, stage,
    } = status
    const { showFaceRow, needDownload, foodMissing, birthdayMissing } = deriveStatusFlags(status)

    const mark = (ok, partial) => (ok ? '✅' : partial ? '⚠️' : '❌')

    const lines = ['【猜角色素材状态】', '']

    // 基础图源：决定大部分模式能否玩
    lines.push(
        `${mark(miaoAvailable, false)} 基础图源（miao-plugin）` +
        (miaoAvailable ? '：已就绪' : '：未检测到')
    )
    lines.push('   头像 / 立绘 / 名片 / 命座 / 天赋 依赖此项')

    if (!miaoAvailable) {
        lines.push('   请安装 miao-plugin，否则以上模式无法使用')
    }

    // 文字数据：体积小但同样需要联网
    lines.push('')
    lines.push(`${mark(birthdayMessages > 0, false)} 生日贺语：${birthdayMessages} 个角色`)
    lines.push(`${mark(postIndex > 0, false)} 米游社帖子索引：${postIndex} 条`)

    // 需要下载的图片
    lines.push('')
    lines.push(
        `${mark(!birthdayMissing, birthdayRoles > 0)} 生日贺图：${birthdayRoles}/${totalRoles} 个角色` +
        (status.missingBirthday ? `（缺 ${status.missingBirthday} 张）` : '')
    )
    lines.push(
        `${mark(!foodMissing, foodRoles > 0)} 特色料理：${foodRoles}/${status.foodTotal || '未知'} 个角色`
    )
    if (status.missingFood?.length) {
        lines.push(`   本地缺图：${status.missingFood.slice(0, 8).join('、')}${status.missingFood.length > 8 ? '等' : ''}`)
    }

    // 脸检测模型：精确避脸用，缺失时自动退回启发式（仍能玩）
    // undefined = 旧调用方未传该字段，不显示这一行
    if (showFaceRow) {
        lines.push('')
        lines.push(
            `${mark(faceModel, false)} 脸检测模型` +
            (faceModel ? '：已就绪（精确避脸）' : '：未安装（将退回启发式避脸）')
        )
        if (!faceModel) lines.push('   安装后可精确避开脸部，需重新 pnpm install -P 并下载模型')
    }

    // u2netp 显著性模型：生日贺图选区的可选增强（缺失自动退回纯 JS，不影响可玩性）
    if (u2netp !== undefined) {
        lines.push('')
        lines.push(
            `${mark(u2netp, false)} 显著性模型（生日贺图增强）` +
            (u2netp ? '：已就绪' : '：未安装（贺图选区将用纯 JS）')
        )
    }

    lines.push('')

    if (installing) {
        lines.push(`⏳ 正在安装中（当前：${stage || '进行中'}）`)
        lines.push('请等待完成后再开始游戏。')
    } else if (needDownload) {
        lines.push('部分素材尚未下载。')
        lines.push('请主人发送 #更新猜角色资源 补齐素材。')
    } else if (!miaoAvailable) {
        lines.push('本地素材已就绪，基础图源尚未就绪。')
    } else {
        lines.push('素材完整，可以开始游戏。')
    }

    return lines.join('\n')
}

/** 未安装时的引导文案（供各玩法共用） */
export function notInstalledMessage(modeName = '该模式') {
    return [
        `${modeName}需要先下载素材才能开始。`,
        '',
        '请主人发送 #安装猜角色资源 查看说明，或发送 #更新猜角色资源 下载素材。',
    ].join('\n')
}

/**
 * 基础图源缺失时的诊断与引导。
 *
 * 本插件的基础图（头像/立绘/名片/命座/天赋图标）复用 miao-plugin，
 * 若用户没装 miao-plugin，这些模式会全部无图可玩。
 * 此时不能只回「未找到图片，请检查资源」——那会让用户去翻文件，
 * 而真正的原因是缺一个依赖插件。
 *
 * @param {string} modeName 玩法名，用于文案
 * @returns {Promise<string>} 面向用户的说明
 */
export async function diagnoseMissingAssets(modeName = '该模式') {
    const { isMiaoAvailable } = await import('./shared/resource-resolver.js')

    if (!isMiaoAvailable()) {
        return [
            `${modeName}的基础图片来自 miao-plugin，但当前没有检测到它。`,
            '',
            '请任选其一：',
            '1. 安装 miao-plugin（推荐，可玩全部模式）',
            '2. 请主人发送 #更新猜角色资源 补充可下载的素材',
        ].join('\n')
    }

    return notInstalledMessage(modeName)
}

/**
 * 下载动漫脸检测模型（约 12MB），用于精确避脸。
 *
 * 用「临时文件 + rename 原子落盘」：中途中断不会留下半截文件污染正式路径。
 * 已存在且体积合理（>1MB）时直接跳过，支持重试。
 *
 * @returns {Promise<{ skipped: boolean, bytes: number }>}
 */
export async function updateFaceModel() {
    const MIN_SIZE = 1024 * 1024
    try {
        if (fs.existsSync(FACE_MODEL_FILE) && fs.statSync(FACE_MODEL_FILE).size > MIN_SIZE) {
            return { skipped: true, bytes: fs.statSync(FACE_MODEL_FILE).size }
        }
    } catch { /* 继续下载 */ }

    const tmp = FACE_MODEL_FILE + '.tmp'
    fs.mkdirSync(path.dirname(FACE_MODEL_FILE), { recursive: true })

    const resp = await fetch(FACE_MODEL_URL, { signal: AbortSignal.timeout(120000) })
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`)

    const chunks = []
    let bytes = 0
    for await (const chunk of resp.body) {
        chunks.push(chunk)
        bytes += chunk.length
    }
    if (bytes < MIN_SIZE) throw new Error(`模型过小（${bytes}B），疑似下载失败`)

    fs.writeFileSync(tmp, Buffer.concat(chunks))
    fs.renameSync(tmp, FACE_MODEL_FILE)   // 原子落盘
    return { skipped: false, bytes }
}

/**
 * 下载 u2netp 显著性模型（约 4.4MB），用于生日贺图选区增强。
 * 与脸模型同款「临时文件 + rename 原子落盘」；已存在且体积合理则跳过。
 * 可选增强：下载失败不影响游戏，选区会自动退回纯 JS。
 *
 * @returns {Promise<{ skipped: boolean, bytes: number }>}
 */
export async function updateU2netpModel() {
    const MIN_SIZE = 2 * 1024 * 1024
    try {
        if (fs.existsSync(U2NETP_MODEL_FILE) && fs.statSync(U2NETP_MODEL_FILE).size > MIN_SIZE) {
            return { skipped: true, bytes: fs.statSync(U2NETP_MODEL_FILE).size }
        }
    } catch { /* 继续下载 */ }

    const tmp = U2NETP_MODEL_FILE + '.tmp'
    fs.mkdirSync(path.dirname(U2NETP_MODEL_FILE), { recursive: true })

    const resp = await fetch(U2NETP_MODEL_URL, { signal: AbortSignal.timeout(180000) })
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`)

    const chunks = []
    let bytes = 0
    for await (const chunk of resp.body) {
        chunks.push(chunk)
        bytes += chunk.length
    }
    if (bytes < MIN_SIZE) throw new Error(`模型过小（${bytes}B），疑似下载失败`)

    fs.writeFileSync(tmp, Buffer.concat(chunks))
    fs.renameSync(tmp, U2NETP_MODEL_FILE)   // 原子落盘
    return { skipped: false, bytes }
}

/**
 * 依次执行各阶段下载，单阶段失败不影响后续。
 *
 * @param {(msg: string) => Promise<void>} report 进度回调
 */
async function runInstall(report) {
    const stages = []

    const run = async (name, fn) => {
        installProgress.stage = name
        try {
            await report(`正在下载：${name}…`)
            const result = await fn()
            if (result?.ok === false) {
                throw new Error(result.reason === 'no-page-data' ? '未获取到生日页面数据' : result.reason || '任务失败')
            }
            if (result?.failed > 0) throw new Error(`${result.failed} 项下载失败`)
            if (result?.missing > result?.filled) {
                throw new Error(`仍有 ${result.missing - result.filled} 张缺图未回填`)
            }
            stages.push({ name, ok: true, result })
            return result
        } catch (err) {
            // 素材之间相互独立：某个源临时不可用不该让用户整体重来
            globalThis.logger?.error?.(`[猜角色] 资源安装「${name}」失败：${err.message}`)
            stages.push({ name, ok: false, error: err.message })
            await report(`${name} 失败：${err.message}（继续下一项）`)
            return null
        }
    }

    // 动态导入：这些模块体积大且会拉起 genshin-db，
    // 不能因为「某个玩法要读一下安装状态」就全量加载。
    //
    // 生日贺语与生日贺图必须合并为一个阶段：
    //   updateBirthdayData 会抓 8 个年份的 wiki 页面（间隔 1.5s，约 12 秒），
    //   同一次解析里同时拿到「文案」和「图片 URL」。
    //   若拆成两个阶段调用两次，页面会被完整抓取两遍——白等 12 秒且多一倍请求。
    await run('生日贺语与贺图', async () => {
        const { updateBirthdayData } = await import('./data/birthday-data.js')
        // downloadImages: true —— 文案与图片在同一次抓取中完成
        return updateBirthdayData({ downloadImages: true })
    })

    await run('特色料理图标', async () => {
        const { updateFoodData } = await import('./data/food-data.js')
        return updateFoodData({ downloadIcons: true })
    })

    await run('米游社补位', async () => {
        const { startMiyousheBirthdaySupplement } = await import('./data/miyoushe-birthday.js')
        return startMiyousheBirthdaySupplement()
    })

    await run('缺图回填', async () => {
        const { backfillMissingImages } = await import('./data/miyoushe-index.js')
        return backfillMissingImages({ incremental: true })
    })

    await run('脸检测模型（精确避脸）', async () => {
        return updateFaceModel()
    })

    await run('显著性模型（生日贺图增强）', async () => {
        return updateU2netpModel()
    })

    return { ok: stages.every(s => s.ok), stages }
}

/**
 * 执行安装（进程级单例，天然防并发）。
 *
 * 锁必须在**第一个 await 之前**同步置位，否则并发请求会全部穿过检查。
 * 这里用一个「占位 Promise」先行占锁：调用方立刻拿到一个可等待的对象，
 * 真正的任务在内部替换进去。
 *
 * @param {(msg: string) => Promise<void>} report
 */
function startInstall(report) {
    if (installTask) return installTask

    installProgress = { stage: '准备中', startedAt: Date.now() }

    // 先占锁，下一个微任务再调用进度回调，避免同步重入。
    installTask = Promise.resolve().then(() => runInstall(report))
        .catch(err => {
            globalThis.logger?.error?.(`[猜角色] 资源安装失败：${err.message}`)
            return { ok: false, stages: [{ name: '安装', ok: false, error: err.message }] }
        })
        .finally(() => {
            installTask = null
            installProgress = { stage: '', startedAt: 0 }
        })

    return installTask
}

// ---------- 指令：查看状态（所有人可用） ----------

/**
 * `#查看素材状态` —— 只读查询，不限制权限。
 *
 * 普通群员发 `#安装猜角色资源` 会被拒绝，但他们需要知道「为什么玩不了」
 * 以及「该找谁解决」，所以提供一个只读入口。
 *
 * 这个指令**不触发任何下载**，也不占用安装锁。
 */
export async function showAssetStatus(e) {
    const status = await getAssetStatus()
    await e.reply(renderAssetStatus(status))
    return true
}

// ---------- 指令：首次说明 ----------

/**
 * 主人校验。
 *
 * 安装会写入数百 MB 文件、发起大量外部请求，属于高开销操作，
 * 不能让任意群成员触发（否则可能被用来刷磁盘或当作网络放大器）。
 * 仅限主人（Miao-Yunzai 的 e.isMaster）。
 *
 * @param {object} e 消息事件
 * @returns {boolean} 是否为主人
 */
function isMaster(e) {
    return e?.isMaster === true
}

/** `#安装猜角色资源` —— 先给说明，等用户确认 */
export async function installHint(e) {
    if (!isMaster(e)) {
        await e.reply('安装素材仅限主人操作，请联系 bot 主人。')
        return true
    }

    // 同步读取状态，避免 await 期间被并发请求改变
    if (installTask) {
        await e.reply('资源正在安装中，请等待当前任务完成后再操作。')
        return true
    }

    const status = checkAssetsInstalled()
    if (status.installed) {
        await e.reply([
            '素材已安装。',
            '',
            `当前已有 ${status.birthdayRoles} 个角色的生日贺图、${status.foodRoles} 个角色的料理图。`,
            '',
            '如需重新检查并补齐，发送：#更新猜角色资源',
        ].join('\n'))
        return true
    }

    await e.reply(INSTALL_INTRO)
    return true
}

// ---------- 指令：更新资源 ----------

/** `#更新猜角色资源` —— 首次下载或检查并补齐素材 */
export async function installConfirm(e) {
    // 权限校验放在最前：任何 await 之前，防止非主人进入下载流程
    if (!isMaster(e)) {
        await e.reply('安装素材仅限主人操作，请联系 bot 主人。')
        return true
    }

    /**
     * 并发要点：
     *   这里必须在任何 await 之前完成「检查 + 占位」。
     *   早期版本先 await e.reply('开始安装…') 再进 startInstall，
     *   导致 5 个群同时发指令时全部通过检查、各自启动一遍下载。
     *
     *   现在改为同步占锁：先拿到任务引用，再发消息。
     */
    if (installTask) {
        const { stage } = getInstallProgress()
        await e.reply(`资源正在安装中（当前：${stage || '进行中'}），请等待完成后再试。`)
        return true
    }

    const send = async msg => {
        try {
            await e.reply(msg)
        } catch { /* 撤回或风控导致发送失败，不影响下载本身 */ }
    }

    // 同步占锁：startInstall 内部会立即赋值 installTask
    const task = startInstall(send)

    // 占锁之后再发「开始」提示，此时后续请求必然被 installTask 拦下
    await send('开始安装，请稍候…（完成后会通知）')

    const started = Date.now()
    const { ok, stages } = await task
    const seconds = Math.round((Date.now() - started) / 1000)

    const lines = ['【安装结果】']
    for (const s of stages) {
        lines.push(s.ok ? `✅ ${s.name}` : `❌ ${s.name}：${s.error}`)
    }
    lines.push('', `耗时 ${seconds} 秒`)

    if (ok) {
        lines.push('全部完成，现在可以开始游戏了。')
    } else {
        lines.push('部分素材失败，可稍后重发 #更新猜角色资源 重试（已完成的会自动跳过）。')
    }

    await send(lines.join('\n'))
    return true
}
