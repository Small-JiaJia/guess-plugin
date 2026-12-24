// ============================================================
// 模块：像素猜角色 (pixel)
// 职责：游戏编排——选角色、开局预计算像素帧、提示切档、揭晓。
// 图像算法位于 ./engine/pixel-engine.js（保持原图比例、矩形输出）。
// 路径：./plugins/guess-plugin/apps/pixel.js
// 依赖：core, image, pixel-engine, sharp
// ============================================================

import {
    games, recentlyUsed,
    loadRoleData,
    randomItem,
    withGameStartLock, withRoleReservation, isRoleReserved,
    replyOrThrow, COOLDOWN_MS,
    getExtraData
} from './core.js'
import { diagnoseMissingAssets } from './install.js'
import {
    checkImageExists,
    getImagePath
} from './image.js'
import {
    PIXEL_STAGES,
    preparePixelFrames,
    renderPixelOriginal
} from './engine/pixel-engine.js'

// 导出阶梯供提示/测试使用（保留 GRID_STAGES 名称以兼容外部引用）
export const GRID_STAGES = PIXEL_STAGES

/**
 * 启动像素猜角色游戏
 */
export async function startPixelGame(e) {
    const groupId = e.group_id
    if (!groupId) return false
    return withGameStartLock(groupId,
        () => e.reply('当前群已有游戏，请先结束或等待超时'),
        () => startPixelGameReserved(e, groupId)
    )
}

async function startPixelGameReserved(e, groupId) {
    const { roleNames: loadedNames } = await loadRoleData()
    if (!loadedNames || loadedNames.length === 0) {
        await e.reply('角色数据还没准备好，请稍等片刻再试。若持续出现，可发送 #安装猜角色资源 检查素材状态。')
        return false
    }

    // 固定使用立绘（splash）
    const mode = 'splash'
    const now = Date.now()
    const imageNames = loadedNames.filter(name => checkImageExists(mode, name))
    const allAvailable = imageNames.filter(name => !isRoleReserved(name))
    if (imageNames.length === 0) {
        await e.reply(await diagnoseMissingAssets('像素玩法'))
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
        logger?.info('[猜角色] 像素猜角色候选均在冷却中，本次从全部候选中选择')
    }

    if (availableNames.length === 0) {
        await e.reply(await diagnoseMissingAssets('像素玩法'))
        return false
    }

    const name = randomItem(availableNames)
    return withRoleReservation(name, commitRole => startPixelGameForRole(e, groupId, name, commitRole))
}

async function startPixelGameForRole(e, groupId, name, commitRole) {
    const extra = getExtraData(name)
    if (!extra) {
        await e.reply(`角色 ${name} 的 data.json 不存在，无法开始游戏`)
        return false
    }

    const imgPath = getImagePath('splash', name)
    if (!imgPath) {
        await e.reply(await diagnoseMissingAssets('像素玩法'))
        return false
    }

    // 开局一次性预计算所有档位的像素帧（矩形输出，保持原图比例）
    let frames
    try {
        frames = await preparePixelFrames(imgPath)
    } catch (err) {
        logger?.error('[像素猜角色] 预计算像素帧失败', err)
        await e.reply(`生成像素图失败：${err.message}`)
        return false
    }

    const initialStage = PIXEL_STAGES[0]
    const game = {
        mode: 'pixel',
        name,
        imgPath,
        startedAt: Date.now(),
        groupId,
        extra,
        isPixelMode: true,           // 标记：像素模式
        originalPath: imgPath,
        currentGridIndex: 0,         // 当前阶梯索引（0 → 短边 4 块）
        pixelFrames: frames,         // 预计算的各档像素帧 buffer
    }
    games.set(groupId, game)

    try {
        await replyOrThrow(e, [
            segment.image(frames[0]),
            `\n\n🧱 短边 ${initialStage} 块像素化立绘（保持原图比例），猜猜这是谁？\n发送 #提示 提升清晰度，直接发送角色名作答`
        ])
        commitRole()
        logger?.info(`[像素猜角色] 群${groupId} 开始游戏，角色: ${name}，初始短边: ${initialStage} 块`)
    } catch (err) {
        logger?.error('[像素猜角色] 发送图片失败', err)
        games.delete(groupId)
        await e.reply(`发送图片失败：${err.message}`)
        return false
    }
    return true
}

/**
 * 处理像素模式的 #提示：切到下一档预计算的像素帧
 * @param {object} game - 游戏状态对象
 * @returns {{buffer: Buffer|null, nextGridIndex: number, message: string}}
 */
export async function handlePixelHint(game) {
    const frames = game.pixelFrames

    // 兼容旧状态：没有预计算帧时，提示用户重开
    if (!frames || !Array.isArray(frames) || frames.length === 0) {
        return {
            buffer: null,
            nextGridIndex: game.currentGridIndex || 0,
            message: '本局像素图尚未预计算，请发送 #结束 后重新开始'
        }
    }

    // 已到达最高清晰度
    if (game.currentGridIndex >= frames.length - 1) {
        return {
            buffer: null,
            message: `🔍 已是最高清晰度（短边 ${PIXEL_STAGES[PIXEL_STAGES.length - 1]} 块），请作答或发送 #看答案`
        }
    }

    const nextGridIndex = game.currentGridIndex + 1
    const newStage = PIXEL_STAGES[nextGridIndex]
    return {
        buffer: frames[nextGridIndex],
        nextGridIndex,
        message: `🧱 清晰度已提升（第 ${nextGridIndex + 1}/${PIXEL_STAGES.length} 档，短边 ${newStage} 块）`
    }
}

/**
 * 揭晓答案时使用：返回保持原图比例的缩略图
 */
export async function renderPixelReveal(game) {
    if (!game.originalPath) return null
    try {
        return await renderPixelOriginal(game.originalPath)
    } catch (err) {
        logger?.error('[像素猜角色] 生成揭晓图失败', err)
        return null
    }
}
