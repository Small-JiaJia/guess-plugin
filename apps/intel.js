// ============================================================
// 模块：#芙一把（千星奇域单人情报猜角色）
// 职责：开局、作答编排；算法在 engine/intel-feedback.js，取数在 data/intel-data.js
// 路径：./plugins/guess-plugin/apps/intel.js
// ============================================================

import fs from 'node:fs'
import {
    games,
    COOLDOWN_MS,
    recentlyUsed,
    randomItem,
    withGameStartLock,
    withRoleReservation,
    isRoleReserved,
    replyOrThrow,
    getExtraData,
} from './core.js'
import { getIntelRoster, getIntelProfile, resolveIntelName } from './data/intel-data.js'
import { evaluateGuess, INTEL_MAX_ATTEMPTS } from './engine/intel-feedback.js'
import { renderIntelTable, renderIntelAnswerRow } from './intel-image.js'
import { resolveCharacterFile, isMiaoAvailable } from './shared/resource-resolver.js'
import { diagnoseMissingAssets } from './install.js'

export const INTEL_TIMEOUT_MS = 3 * 60 * 1000

export const INTEL_RULES_TEXT = [
    '【芙一把】3 分钟 · 8 次机会',
    '🟩 正确   🟨 接近   ⬜ 错误',
    '↑↓ 目标数值方向',
    '接近范围：版本同一/相邻大版本，生日同月/相邻月',
    '发角色名作答 · #看答案 判负',
].join('\n')

export async function startIntelGame(e) {
    const groupId = e.group_id
    if (!groupId) return false

    // 锁必须在第一个 await 之前同步置位
    return withGameStartLock(
        groupId,
        () => e.reply('当前群已有游戏，请先结束或等待超时'),
        () => startIntelGameReserved(e, groupId)
    )
}

async function startIntelGameReserved(e, groupId) {
    if (!isMiaoAvailable()) {
        await e.reply(await diagnoseMissingAssets('芙一把'))
        return false
    }

    const roster = getIntelRoster()
    if (!roster.length) {
        await e.reply('角色数据还没准备好，请稍等片刻再试')
        return false
    }

    const now = Date.now()
    const unreserved = roster.filter(p => !isRoleReserved(p.name))
    if (!unreserved.length) {
        await e.reply('所有可用角色正在生成游戏，请稍后重试')
        return false
    }
    let cooled = unreserved.filter(p => now - (recentlyUsed.get(p.name) || 0) >= COOLDOWN_MS)
    if (cooled.length === 0) cooled = unreserved

    const target = randomItem(cooled)
    return withRoleReservation(target.name, commitRole => startIntelForRole(e, groupId, target, commitRole))
}

async function startIntelForRole(e, groupId, target, commitRole) {
    let emptyTable
    try {
        emptyTable = await renderIntelTable([])
    } catch (err) {
        logger?.error('[芙一把] 开局表格渲染失败', err)
        await e.reply('开局表格渲染失败，请稍后重试')
        return false
    }

    const game = {
        mode: 'intel',
        isIntelMode: true,
        name: target.name,
        startedAt: Date.now(),
        timeoutMs: INTEL_TIMEOUT_MS,
        groupId,
        guesses: [],
        extra: getExtraData(target.name),
    }
    games.set(groupId, game)

    // Lain 已修复换行：单条 e.reply，图片在上、文案在下，沿用 apps/icon.js 的现版排版
    try {
        await replyOrThrow(e, [segment.image(emptyTable), '\n\n', INTEL_RULES_TEXT])
        commitRole()
        logger?.info(`[芙一把] 群${groupId} 开始游戏，角色: ${target.name}`)
        return true
    } catch (err) {
        logger?.error('[芙一把] 发送开局消息失败', err)
        games.delete(groupId)
        await e.reply(`发送开局消息失败：${err.message}`)
        return false
    }
}

/** 作答处理，由 apps/commands/guess.js 分流调用 */
export async function handleIntelGuess(e, game) {
    const input = e.msg?.trim()
    const name = await resolveIntelName(input)
    if (!name) return false

    const groupId = e.group_id
    if (game.guesses.some(item => item.name === name)) {
        await e.reply('这名角色已经猜过了')
        return true
    }

    const answerProfile = getIntelProfile(game.name)
    const guessProfile = getIntelProfile(name)
    if (!answerProfile || !guessProfile) {
        await e.reply('角色数据异常，请发送 #结束 后重试')
        return true
    }

    const evaluation = evaluateGuess(guessProfile, answerProfile)
    game.guesses.push({ name, columns: evaluation.columns })

    let tableBuffer
    try {
        tableBuffer = await renderIntelTable(game.guesses)
    } catch (err) {
        logger?.error('[芙一把] 表格渲染失败', err)
        await e.reply('表格渲染失败，请稍后重试')
        game.guesses.pop()
        return true
    }

    if (evaluation.isWin) {
        games.delete(groupId)
        return sendWinReply(e, answerProfile)
    }

    if (game.guesses.length >= INTEL_MAX_ATTEMPTS) {
        games.delete(groupId)
        await replyOrThrow(e, [segment.image(tableBuffer), '\n\n', `8 次机会已用尽，答案是 ${game.name}`])
        return true
    }

    await replyOrThrow(e, segment.image(tableBuffer))
    return true
}

/** 猜对：上方 face.webp + 下方答案全绿行与文案，单条 e.reply 内用 \n\n 换行 */
async function sendWinReply(e, answerProfile) {
    const parts = []
    const facePath = resolveCharacterFile(answerProfile.name, 'imgs', 'face.webp')
    if (facePath) {
        try {
            const faceBuffer = fs.readFileSync(facePath)
            parts.push(segment.image(faceBuffer), '\n\n')
        } catch (err) {
            logger?.error('[芙一把] 读取 face.webp 失败', err)
        }
    }

    try {
        parts.push(segment.image(await renderIntelAnswerRow(answerProfile)), '\n\n')
    } catch (err) {
        logger?.error('[芙一把] 答案行渲染失败', err)
    }
    parts.push(`猜对了！答案是 ${answerProfile.name}`)
    await replyOrThrow(e, parts)
    return true
}

/** #看答案 / 失败时展示最终累积图与答案 */
export async function sendIntelReveal(e, game) {
    const answerProfile = getIntelProfile(game.name)
    const rows = (game.guesses || []).map(item => ({ name: item.name, columns: item.columns }))
    let tableBuffer
    try {
        tableBuffer = await renderIntelTable(rows)
    } catch (err) {
        logger?.error('[芙一把] 揭晓表格渲染失败', err)
    }
    const parts = []
    if (tableBuffer) parts.push(segment.image(tableBuffer), '\n\n')
    parts.push(`答案是：${game.name}`)
    await replyOrThrow(e, parts)
    games.delete(e.group_id)
    return true
}
