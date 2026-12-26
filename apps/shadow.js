// ============================================================
// 模块：剪影猜角色 (shadow)
// 负责开局和游戏状态编排；图像算法位于 ./internal/shadow-engine.js
// ============================================================

import path from 'path'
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
    GRID_SIZE,
    checkShadowImageExists,
    getRandomShadowSource,
    getShadowSourceCandidates,
    prepareShadowData,
    renderShadowImage,
    computeInnerCells,
    countAllInnerCells,
    buildShadowInkPlan
} from './engine/shadow-engine.js'

export {
    prepareShadowData,
    computeInnerCells,
    countAllInnerCells,
    renderShadowImage,
    buildShadowInkPlan,
    getInkCellStrengths
} from './engine/shadow-engine.js'

export async function startShadowGame(e) {
    if (!e || !e.group_id) return false
    const groupId = e.group_id
    return withGameStartLock(groupId,
        () => e.reply('当前群已有游戏，请先结束或等待超时'),
        () => startShadowGameReserved(e, groupId)
    )
}

async function startShadowGameReserved(e, groupId) {
    const { roleNames: loadedNames } = await loadRoleData()
    if (!loadedNames || loadedNames.length === 0) {
        await e.reply('角色数据还没准备好，请稍等片刻再试。若持续出现，可发送 #安装猜角色资源 检查素材状态。')
        return false
    }

    const sourceNames = loadedNames.filter(name => checkShadowImageExists(name))
    if (sourceNames.length === 0) {
        await e.reply(await diagnoseMissingAssets('剪影玩法'))
        return false
    }
    const allAvailable = sourceNames.filter(name => !isRoleReserved(name))
    if (allAvailable.length === 0) {
        await e.reply('所有可用角色正在生成游戏，请稍后重试')
        return false
    }

    const now = Date.now()
    let availableNames = allAvailable.filter(name => {
        const lastUsed = recentlyUsed.get(name) || 0
        return now - lastUsed >= COOLDOWN_MS
    })
    if (availableNames.length === 0) {
        availableNames = allAvailable
        logger?.info('[剪影猜角色] 候选角色均在冷却中，本次从全部候选中选择')
    }

    const name = randomItem(availableNames)
    return withRoleReservation(name, commitRole => startShadowGameForRole(e, groupId, name, commitRole))
}

async function startShadowGameForRole(e, groupId, name, commitRole) {
    const extra = getExtraData(name)
    if (!extra) {
        await e.reply(`角色 ${name} 的 data.json 不存在，无法开始游戏`)
        return false
    }

    // 按家族权重抽源，单张失败时在同角色内换源，不直接报错
    const maxAttempts = Math.min(6, Math.max(1, getShadowSourceCandidates(name).length))
    const tried = new Set()
    let imgPath = null
    let data = null
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const picked = getRandomShadowSource(name)
        if (!picked || tried.has(picked.path)) continue
        tried.add(picked.path)
        try {
            data = await prepareShadowData(picked.path)
            imgPath = picked.path
            break
        } catch (err) {
            logger?.warn?.(`[剪影猜角色] 跳过无效图源 ${path.basename(picked.path)}：${err.message}`)
        }
    }
    if (!data || !imgPath) {
        await e.reply(await diagnoseMissingAssets('剪影玩法'))
        return false
    }

    const inkSeed = ((Date.now() & 0x7fffffff) ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0
    const inkPlan = buildShadowInkPlan(data, inkSeed)
    const cellRevealed = new Array(GRID_SIZE * GRID_SIZE).fill(false)
    const totalInner = inkPlan.total

    let buffer
    try {
        buffer = await renderShadowImage(data, { gridSize: GRID_SIZE, inkPlan, inkRound: 0, cellRevealed })
    } catch (err) {
        logger?.error('[剪影猜角色] 生成剪影失败', err)
        await e.reply(`生成剪影失败：${err.message}`)
        return false
    }

    const game = {
        mode: 'shadow',
        name,
        imgPath,
        startedAt: Date.now(),
        groupId,
        extra,
        isIconMode: true,
        shadowMode: true,
        shadowBuffer: buffer,
        shadowData: data,
        shadowGridSize: GRID_SIZE,
        shadowCellRevealed: cellRevealed,
        shadowTotalInner: totalInner,
        shadowInkPlan: inkPlan,
        shadowInkRound: 0,
    }

    const msg = '【剪影猜角色】\n请根据剪影猜角色\n\n发送 #提示 逐步揭示剪影内部，直接发送角色名作答'

    try {
        games.set(groupId, game)
        await replyOrThrow(e, [segment.image(buffer), '\n\n' + msg])
        commitRole()
        logger?.info(`[剪影猜角色] 群${groupId} 开始游戏，角色: ${name}，图源: ${path.basename(imgPath)}，内部格数: ${totalInner}`)
    } catch (err) {
        if (games.get(groupId) === game) games.delete(groupId)
        logger?.error('[剪影猜角色] 发送失败', err)
        await e.reply(`发送失败：${err.message}`)
        return false
    }
    return true
}
