// ============================================================
// 模块：碎碎冰拼图 (puzzle)
// 职责：处理 #碎碎冰猜立绘 和 #碎碎冰猜角色 指令
// 依赖：core, image, sharp
// ============================================================

import sharp from 'sharp'
import {
    games, puzzleGames, recentlyUsed,
    loadRoleData,
    randomItem, shuffleArray,
    withGameStartLock, withRoleReservation, isRoleReserved,
    replyOrThrow, cleanPuzzleGame, COOLDOWN_MS
} from './core.js'
import { diagnoseMissingAssets } from './install.js'
import {
    checkImageExists,
    getImagePath,
    generateVoronoiFragments,
    generateCrop
} from './image.js'
import { placeRevealedFragment, FRAGMENT_MIN_SCORE } from './engine/image-puzzle.js'

// ---------- 带超时的 Promise 包装 ----------
function withTimeout(promise, ms = 30000) {
    let timer
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('操作超时')), ms)
        })
    ]).finally(() => clearTimeout(timer))
}

export async function startPuzzle(e) {
    const groupId = e.group_id
    if (!groupId) return false
    return withGameStartLock(groupId,
        () => e.reply('当前群已有游戏，请先结束或等待超时'),
        () => startPuzzleReserved(e, groupId)
    )
}

async function startPuzzleReserved(e, groupId) {
    // 加载角色数据
    const { roleNames: loadedNames } = await loadRoleData()
    if (!loadedNames || loadedNames.length === 0) {
        await e.reply('角色数据还没准备好，请稍等片刻再试。若持续出现，可发送 #安装猜角色资源 检查素材状态。')
        return false
    }

    // 解析指令：匹配 #碎碎冰猜立绘 或 #碎碎冰猜角色，可选数量
    const cmdMatch = e.msg.match(/^#碎碎冰猜(立绘|角色)\s*(\d+)?$/)
    if (!cmdMatch) return false

    const imageType = cmdMatch[1] // '立绘' 或 '角色'
    const imageMode = imageType === '立绘' ? 'splash' : 'gacha'
    const modeName = imageType === '立绘' ? '立绘' : '角色'

    let fragmentCount = 100
    if (cmdMatch[2]) {
        const num = parseInt(cmdMatch[2])
        if (num >= 20 && num <= 200) {
            fragmentCount = num
        } else {
            await e.reply('碎片数量请设置在 20~200 之间，已使用默认值 100')
        }
    }

    // 自适应归位阈值（占比 5%、10%、15%、25%、40%）
    const ratios = [0.05, 0.10, 0.15, 0.25, 0.40]
    const mergeThresholds = ratios.map(r => Math.max(3, Math.round(fragmentCount * r)))

    // 冷却过滤
    const now = Date.now()
    const imageNames = loadedNames.filter(name => checkImageExists(imageMode, name))
    const allAvailable = imageNames.filter(name => !isRoleReserved(name))
    if (imageNames.length === 0) {
        await e.reply(await diagnoseMissingAssets('碎碎冰玩法'))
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
        logger?.info(`[猜角色] 碎碎冰${modeName}候选均在冷却中，本次从全部候选中选择`)
    }

    if (availableNames.length === 0) {
        await e.reply(await diagnoseMissingAssets('碎碎冰玩法'))
        return false
    }

    // 随机选角色
    const name = randomItem(availableNames)
    return withRoleReservation(name, commitRole => startPuzzleForRole(
        e, groupId, name, imageMode, modeName, imageType, fragmentCount, mergeThresholds, commitRole
    ))
}

async function startPuzzleForRole(e, groupId, name, imageMode, modeName, imageType, fragmentCount, mergeThresholds, commitRole) {
    const imgPath = getImagePath(imageMode, name)
    if (!imgPath) {
        await e.reply(await diagnoseMissingAssets('碎碎冰玩法'))
        return false
    }

    let fragments
    let originalWidth, originalHeight
    try {
        await e.reply(`⏳ 正在生成碎碎冰${modeName}碎片，请稍候…`)

        // 获取图片尺寸（带10秒超时）
        const meta = await withTimeout(sharp(imgPath).metadata(), 10000)
        originalWidth = meta.width
        originalHeight = meta.height

        // 生成 Voronoi 碎片（带 60s 超时；引擎内部全域随机撒点，不做 Lloyd 松弛，无递归）
        fragments = await withTimeout(
            generateVoronoiFragments(imgPath, fragmentCount),
            60000
        )
        logger?.info(`[碎碎冰猜${modeName}] 已生成 ${fragments.length} 个碎片`)
    } catch (err) {
        logger?.error(`[碎碎冰猜${modeName}] 生成碎片失败`, err)
        await e.reply(`生成碎片失败：${err.message || '未知错误'}`)
        cleanPuzzleGame(groupId)
        return false
    }

    // 初始揭示 2 块：从"可见块"里全域随机（避免抽到几乎透明的块，那看着就像没揭示）
    // 第 2 块避让第 1 块，否则两块挤在一起会看成 1 块
    const visible = fragments.filter(f => f.score >= FRAGMENT_MIN_SCORE)
    const initialPool = visible.length >= 2 ? visible : fragments
    const shuffled = shuffleArray([...initialPool])
    for (let i = 0; i < Math.min(2, shuffled.length); i++) {
        shuffled[i].isRevealed = true
        if (i > 0) {
            placeRevealedFragment(shuffled[i], [shuffled[0]], originalWidth, originalHeight)
        }
    }

    // 构建碎碎冰游戏状态
    const puzzleState = {
        fragments,
        originalWidth,
        originalHeight,
        name,
        groupId,
        startedAt: Date.now(),
        imgPath,
        wrongCount: 0,
        mergeThresholds: mergeThresholds,
        totalCount: fragments.length,
        imageType: imageType,
    }

    puzzleGames.set(groupId, puzzleState)

    // 同时存入普通 games 映射，用于 generateCrop 获取
    const game = {
        mode: 'puzzle',
        name,
        imgPath,
        startedAt: Date.now(),
        groupId,
    }
    games.set(groupId, game)

    try {
        // 渲染初始拼图状态（带30秒超时）
        const buffer = await withTimeout(generateCrop(game), 30000)
        puzzleState.startedAt = game.startedAt = Date.now()
        await replyOrThrow(e, [
            segment.image(buffer),
            `\n\n🧊 已分割为 ${fragmentCount} 块碎片（${modeName}），初始揭示 2 块（随机位置）\n猜错一次揭示 1 块并累计猜错次数，累计猜错 ${mergeThresholds.join('、')} 次时自动归位\n#提示 可额外揭示 1 块碎片（不消耗猜错次数）`
        ])
        commitRole()
        logger?.info(`[碎碎冰猜${modeName}] 群${groupId} 开始游戏，角色: ${name}，碎片: ${fragmentCount}块`)
    } catch (err) {
        logger?.error(`[碎碎冰猜${modeName}] 发送初始碎片失败`, err)
        cleanPuzzleGame(groupId)
        await e.reply(`发送碎片失败：${err.message || '未知错误'}`)
        return false
    }
    return true
}
