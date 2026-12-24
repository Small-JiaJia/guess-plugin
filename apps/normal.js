// ============================================================
// 模块：普通猜角色 (normal)
// 职责：处理 #猜头像、#猜立绘、#猜角色 等指令
// 依赖：core, image
// ============================================================

import {
    games, recentlyUsed,
    loadRoleData,
    randomItem,
    withGameStartLock, withRoleReservation, isRoleReserved,
    replyOrThrow, COOLDOWN_MS
} from './core.js'
import { diagnoseMissingAssets } from './install.js'
import {
    checkImageExists,
    getImagePath,
    generateCrop,
    renderReveal,
    enlargeCrop
} from './image.js'

// ---------- 解析 #猜... 指令 ----------
export async function guessCommand(e) {
    const match = e.msg.match(/^#猜(头像(?:侧脸)?|角色(?:困难|地狱|小名片|名片)?|立绘)$/)
    if (!match) return false
    const fullMatch = match[1]
    let mode = ''

    if (fullMatch === '头像') {
        mode = 'avatar'
    } else if (fullMatch === '头像侧脸') {
        mode = 'avatar_side'
    } else if (fullMatch === '立绘') {
        mode = 'splash'
    } else if (fullMatch.startsWith('角色')) {
        const suffix = fullMatch.replace('角色', '')
        switch (suffix) {
            case '困难':
                mode = 'hard'
                break
            case '地狱':
                mode = 'hell'
                break
            case '小名片':
                mode = 'banner'
                break
            case '名片':
                mode = 'card'
                break
            default:
                mode = 'gacha'
        }
    } else {
        return false
    }
    return await startGame(e, mode)
}

// ---------- 启动普通猜角色 ----------
export async function startGame(e, mode) {
    const groupId = e.group_id
    if (!groupId) return false
    return withGameStartLock(groupId,
        () => e.reply('当前群已有游戏，请先结束或等待超时'),
        () => startGameReserved(e, mode, groupId)
    )
}

async function startGameReserved(e, mode, groupId) {
    // 确保数据已加载（如果未加载，需等待，此处直接调用 core 中的加载函数）
    // 注意：主入口会预先加载，但这里为安全可再检查
    const { roleNames: loadedNames } = await loadRoleData()
    if (!loadedNames || loadedNames.length === 0) {
        // 数据层异常（非缺图）：多半是首次启动时 genshin-db 尚未生成缓存
        await e.reply([
            '角色数据还没准备好，请稍等片刻再试。',
            '',
            '若持续出现，可发送 #安装猜角色资源 检查素材状态。',
        ].join('\n'))
        return false
    }

    const now = Date.now()
    const imageNames = loadedNames.filter(name => checkImageExists(mode, name))
    const allAvailable = imageNames.filter(name => !isRoleReserved(name))
    if (imageNames.length === 0) {
        await e.reply(await diagnoseMissingAssets('该玩法'))
        return false
    }
    if (allAvailable.length === 0) {
        await e.reply('所有可用角色正在生成游戏，请稍后重试')
        return false
    }
    let availableNames = allAvailable.filter(name => {
        const lastUsed = recentlyUsed.get(name) || 0
        return now - lastUsed >= COOLDOWN_MS
    })
    if (availableNames.length === 0) {
        availableNames = allAvailable
        logger?.info('[猜角色] 候选角色均在冷却中，本次从全部候选中选择')
    }

    if (availableNames.length === 0) {
        await e.reply(await diagnoseMissingAssets('该玩法'))
        return false
    }

    const name = randomItem(availableNames)
    return withRoleReservation(name, commitRole => startGameForRole(e, mode, groupId, name, commitRole))
}

async function startGameForRole(e, mode, groupId, name, commitRole) {
    const imgPath = getImagePath(mode, name)
    if (!imgPath) {
        await e.reply(await diagnoseMissingAssets('该玩法'))
        return false
    }

    const game = {
        mode,
        name,
        imgPath,
        startedAt: 0,
        groupId,
        cropSide: 0,
        shownBounds: [],
    }

    try {
        const buffer = await generateCrop(game)
        game.startedAt = Date.now()
        games.set(groupId, game)
        if (mode === 'splash') {
            await replyOrThrow(e, [segment.image(buffer), '\n\n发送 #提示 获取更多信息'])
        } else {
            await replyOrThrow(e, segment.image(buffer))
        }
        commitRole()
        logger?.info(`[猜角色] 群${groupId} 开始游戏，角色: ${name}, 模式: ${mode}`)
    } catch (err) {
        if (games.get(groupId) === game) games.delete(groupId)
        logger?.error('[猜角色] 生成图片失败', err)
        await e.reply(`生成图片失败：${err.message}`)
        return false
    }
    return true
}
