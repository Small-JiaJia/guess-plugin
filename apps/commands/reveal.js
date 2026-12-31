import { games, puzzleGames, cleanTimeout, withGameAction, getBirthdayMessage } from '../core.js'
import { generateCrop, renderReveal, renderPuzzleReveal } from '../image.js'
import { renderPixelReveal } from '../pixel.js'
import { renderShadowImage } from '../shadow.js'
import { sendIntelReveal } from '../intel.js'
import { formatIconAnswer } from '../icon.js'

// ---------- 看答案 ----------
export async function reveal(e) {
    const groupId = e.group_id
    if (!groupId) return false
    if (cleanTimeout(groupId)) {
        await e.reply('游戏已超时')
        return false
    }

    if (!games.has(groupId) && !puzzleGames.has(groupId)) {
        await e.reply('当前没有进行中的游戏')
        return false
    }
    return withGameAction(e, revealCurrent)
}

// 提示到达上限时已持有本局队列，直接揭晓，不能再次排队。
export async function revealCurrent({ game, puzzle: puzzleState, send }) {
    if (puzzleState) {
        let revealBuffer = null
        try {
            revealBuffer = await renderPuzzleReveal(puzzleState)
        } catch (err) {
            logger?.error('[碎碎冰] 生成揭晓图失败', err)
        }
        let replyParts = [`答案是：${puzzleState.name}`]
        if (revealBuffer) replyParts.push('\n\n', segment.image(revealBuffer))
        await send(replyParts, true)
        return true
    }

    // 生日模式
    if (game.mode === 'birthday' && game.year) {
        const msg = getBirthdayMessage(game.name, game.year)
        const formattedMsg = msg ? msg.replace(/<br>/g, '\n').trim() : null
        let revealBuffer = null
        try {
            revealBuffer = await renderReveal(game)
        } catch (err) {
            logger?.error('[猜生日贺图] 生成揭晓图失败', err)
        }
        let replyParts = [`答案是：\n${game.year}年 『${game.name}』 生日贺图`]
        if (revealBuffer) replyParts.push('\n\n', segment.image(revealBuffer))
        if (formattedMsg) replyParts.push(`\n\n${formattedMsg}`)
        await send(replyParts, true)
        return true
    }

    // 图标模式
    if (game.isIconMode && !game.shadowMode) {
        const parts = [formatIconAnswer(game)]
        if (game.iconBaseMode) {
            try {
                parts.unshift(segment.image(await generateCrop(game)), '\n\n')
            } catch (err) {
                logger?.error('[图标猜角色] 生成揭晓图失败', err)
            }
        }
        await send(parts, true)
        return true
    }

    // 像素模式
    if (game.isPixelMode) {
        let originalBuffer = null
        try {
            originalBuffer = await renderPixelReveal(game)
        } catch (err) {
            logger?.error('[像素猜角色] 生成原图失败', err)
        }
        let replyParts = [`答案是：${game.name}`]
        if (originalBuffer) replyParts.push('\n\n', segment.image(originalBuffer))
        await send(replyParts, true)
        return true
    }

    // ★ 剪影模式：显示答案 + 全揭示剪影图
    if (game.shadowMode) {
        let revealBuffer = null
        try {
            const data = game.shadowData
            const gridSize = game.shadowGridSize
            if (data && gridSize) {
                if (game.shadowInkPlan) {
                    revealBuffer = await renderShadowImage(data, {
                        gridSize,
                        inkPlan: game.shadowInkPlan,
                        inkRound: 5,
                    })
                } else {
                    // 旧状态兼容：全部格子标记为已揭示
                    const allRevealed = new Array(gridSize * gridSize).fill(true)
                    revealBuffer = await renderShadowImage(data, { gridSize, cellRevealed: allRevealed })
                }
            }
        } catch (err) {
            logger?.error('[剪影猜角色] 生成全揭示图失败', err)
        }
        let replyParts = [`答案是：${game.name}`]
        if (revealBuffer) replyParts.push('\n\n', segment.image(revealBuffer))
        await send(replyParts, true)
        return true
    }

    // 语言模式
    if (game.isLanguageMode) {
        await send(`答案是：${game.name}`, true)
        return true
    }

    // 芙一把
    if (game.isIntelMode) {
        return sendIntelReveal(game, send)
    }

    // 普通模式
    try {
        const revealBuffer = await renderReveal(game)
        await send([`答案是：${game.name}`, '\n\n', segment.image(revealBuffer)], true)
    } catch (err) {
        logger?.error('[猜角色] 生成揭晓图失败', err)
        await send(`答案是：${game.name}`, true)
    }
    return true
}
