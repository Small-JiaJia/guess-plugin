// ============================================================
// 模块：每日生日贺图自动补全 (birthday-auto)
// 职责：每天定时刷新 wiki 贺语/贺图、增量更新米游社索引，
//       并回补近期过生日角色的缺失贺语与贺图。
//
// 背景：
//   重构后素材下载被收进 `#安装猜角色资源` 手动指令，启动不再联网。
//   但官方生日贺图在角色生日当天才发布，手动安装之后的新生日不会自动补。
//   本模块提供每日定时任务（默认 12:30 与 18:30，北京时间）：
//     1) wiki 主源刷新贺语并在有新增时下载贺图
//     2) 米游社索引增量刷新（覆盖前一天以来新发布的官方生日帖）
//     3) 近期生日角色定向补图（不依赖 wiki 是否已收录）
//     4) 已收录索引的缺图回填
// ============================================================

import cron from 'node-cron'
import { updateBirthdayData } from './birthday-data.js'
import { refreshIndex, backfillMissingImages } from './miyoushe-index.js'
import { catchUpBirthdayArt } from './miyoushe-birthday.js'

/** 每天 12:30 与 18:30 各跑一次（官方生日动态通常中午前后发布） */
export const BIRTHDAY_AUTO_SCHEDULE = '30 12,18 * * *'
export const BIRTHDAY_AUTO_TIMEZONE = 'Asia/Shanghai'
/** 回补最近多少天内过生日但缺图的角色 */
export const BIRTHDAY_AUTO_LOOKBACK_DAYS = 7

const log = {
    // info 走 mark：云崽的 info 只输出到控制台，mark 才会落盘到 logs/command.*.log
    info: message => (globalThis.logger?.mark || globalThis.logger?.info)?.call(globalThis.logger, message),
    warn: message => globalThis.logger?.warn?.(message),
    error: message => globalThis.logger?.error?.(message),
}

let runningTask = null
let scheduleStarted = false

export function isBirthdayAutoRunning() {
    return runningTask !== null
}

export function getBirthdayAutoSchedule() {
    return {
        expression: BIRTHDAY_AUTO_SCHEDULE,
        timezone: BIRTHDAY_AUTO_TIMEZONE,
        lookbackDays: BIRTHDAY_AUTO_LOOKBACK_DAYS,
    }
}

/**
 * 执行一次完整的每日补图流程。
 *
 * 各步骤相互独立：某一步失败不影响后续步骤，结果中逐项标记 ok。
 * 并发调用时复用同一个任务，避免定时与手动触发重复请求。
 *
 * @param {{ date?: Date, lookbackDays?: number }} options
 */
export async function runBirthdayAutoUpdate(options = {}) {
    if (runningTask) return runningTask

    const { date = new Date(), lookbackDays = BIRTHDAY_AUTO_LOOKBACK_DAYS } = options
    const steps = []

    const runStep = async (name, fn) => {
        try {
            const result = await fn()
            if (result && result.ok === false) {
                throw new Error(result.reason || '返回失败')
            }
            steps.push({ name, ok: true, result })
            return result
        } catch (err) {
            log.error(`[生日自动补图] ${name} 失败：${err.message}`)
            steps.push({ name, ok: false, error: err.message })
            return null
        }
    }

    runningTask = (async () => {
        const startedAt = Date.now()

        // 1) wiki 主源：刷新贺语并下载新增贺图
        await runStep('wiki 生日贺语与贺图', () => updateBirthdayData({ downloadImages: true }))

        // 2) 米游社索引：增量补齐上次刷新后的新帖子
        await runStep('米游社索引增量刷新', () => refreshIndex({ maxPages: 5 }))

        // 3) 近期生日角色：直接按官方帖补齐缺失的贺语/贺图（覆盖 wiki 未收录的情况）
        await runStep('近期生日补图', () => catchUpBirthdayArt({ date, lookbackDays }))

        // 4) 已收录索引但本地缺图/损坏的条目回填
        await runStep('米游社缺图回填', () => backfillMissingImages({ incremental: true }))

        const ok = steps.every(step => step.ok)
        const seconds = Math.round((Date.now() - startedAt) / 1000)
        log.info(`[生日自动补图] 本轮结束（${ok ? '成功' : '部分失败'}，耗时 ${seconds} 秒）`)
        return { ok, seconds, steps }
    })().finally(() => {
        runningTask = null
    })

    return runningTask
}

/**
 * 注册每日定时任务（仅在插件入口调用一次）。
 * 只挂定时器，不在启动时发起任何网络请求。
 */
export function startBirthdayAutoTask() {
    if (scheduleStarted) return false
    scheduleStarted = true

    cron.schedule(BIRTHDAY_AUTO_SCHEDULE, () => {
        log.info('[生日自动补图] 定时任务触发')
        runBirthdayAutoUpdate().catch(err => {
            log.error(`[生日自动补图] 执行失败：${err.message}`)
        })
    }, { timezone: BIRTHDAY_AUTO_TIMEZONE })

    log.info(`[生日自动补图] 已启动每日定时任务（${BIRTHDAY_AUTO_SCHEDULE}，时区 ${BIRTHDAY_AUTO_TIMEZONE}）`)
    return true
}
