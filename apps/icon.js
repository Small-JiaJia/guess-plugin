// ============================================================
// 模块：图标猜角色 (icon)
// 职责：处理 #命座猜角色、#天赋猜角色、#料理猜角色 及其难度变体
// 依赖：core, image
// ============================================================

import {
    games, recentlyUsed,
    loadRoleData,
    randomItem, shuffleArray,
    withGameStartLock, withRoleReservation, isRoleReserved,
    replyOrThrow, COOLDOWN_MS,
    getExtraData
} from './core.js'
import {
    checkImageExists,
    getFixedIconPath,
    generateCrop
} from './image.js'
import { getRoleInfo } from './data/food-data.js'
import { notInstalledMessage } from './install.js'
import {
    loadIconHistory, saveIconHistory,
    loadIconBag, saveIconBag,
    getIconHashIndex, getIconCandidates, getHintContext,
    getUnplayableTalentRoles,
} from './data/icon-state.js'
import { selectIcon, recordIconUse, recentHintKeys } from './engine/icon-selector.js'
import { iconSlot } from './engine/icon-index.js'
import {
    DIFFICULTY_CONFIG, planIconHints, formatIconHintMessage,
} from './engine/icon-hint-planner.js'
import { drawIconRole, commitIconDraw } from './engine/icon-roster.js'
import { getTalentForIcon } from './data/talent-data.js'

/** 启用新算法的图标模式 */
const V2_ICON_MODES = new Set(['constellation', 'food', 'talent'])

/**
 * 素材缺失时的统一引导文案。
 *
 * 本插件启动时不下载任何图片，首次使用需用户主动安装，
 * 所以缺图时不能只说「请检查图片目录」——那会让用户以为是文件坏了。
 */
function needsInstallMessage(modeName) {
    return notInstalledMessage(`${modeName}玩法`)
}

// ---------- 启动图标游戏 ----------
export async function startIconGame(e, baseMode, difficulty, modeName) {
    const groupId = e.group_id
    if (!groupId) return false
    return withGameStartLock(groupId,
        () => e.reply('当前群已有游戏，请先结束或等待超时'),
        () => startIconGameReserved(e, baseMode, difficulty, modeName, groupId)
    )
}

async function startIconGameReserved(e, baseMode, difficulty, modeName, groupId) {
    const { roleNames: loadedNames } = await loadRoleData()
    if (!loadedNames || loadedNames.length === 0) {
        await e.reply('角色数据还没准备好，请稍等片刻再试。若持续出现，可发送 #安装猜角色资源 检查素材状态。')
        return false
    }

    let mode, initialHintCount
    switch (difficulty) {
        case '简单':
            mode = baseMode + '_simple'
            initialHintCount = 2
            break
        case '困难':
            mode = baseMode + '_hard'
            initialHintCount = 0
            break
        default:
            mode = baseMode
            initialHintCount = 1
            break
    }

    const now = Date.now()
    const unplayableTalent = baseMode === 'talent' ? getUnplayableTalentRoles() : new Set()
    let imageNames = []
    for (const name of loadedNames) {
        // 提前剔除缺基础数据的角色，避免抽中后才发现无法开局。
        if (!getExtraData(name)) continue
        if (baseMode === 'food') {
            const info = getRoleInfo(name)
            if (!info || !info.specialDish) continue
        }
        if (unplayableTalent.has(name)) continue
        if (checkImageExists(mode, name)) imageNames.push(name)
    }

    if (imageNames.length === 0) {
        await e.reply(needsInstallMessage(modeName))
        return false
    }

    const allAvailable = imageNames.filter(name => !isRoleReserved(name))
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
        logger?.info('[猜角色] 图标模式候选均在冷却中，本次从全部候选中选择')
    }

    if (availableNames.length === 0) {
        await e.reply(needsInstallMessage(modeName))
        return false
    }

    let drawn
    const reservedNames = imageNames.filter(isRoleReserved)
    if (V2_ICON_MODES.has(baseMode)) {
        drawn = drawIconRole({
            availableNames, reservedNames,
            bagState: loadIconBag(baseMode),
            recentlyUsed,
            now,
            cooldownMs: COOLDOWN_MS,
        })
    }
    const name = drawn?.name || randomItem(availableNames)
    return withRoleReservation(name, commitRole => startIconGameForRole(
        e, baseMode, difficulty, modeName, groupId, name, mode, initialHintCount, () => {
            commitRole()
            if (!drawn) return
            // 发图期间其他群可能已扣过同一袋；仅扣本次成功的角色。
            const latest = loadIconBag(baseMode)
            const next = commitIconDraw(drawn, latest, availableNames.length + reservedNames.length)
            // 旧袋最后一人可能在本次重洗期间已成功发图。
            next.bag = next.bag.filter(n => !reservedNames.includes(n) || (recentlyUsed.get(n) || 0) < now)
            saveIconBag(baseMode, next)
        }
    ))
}

async function startIconGameForRole(e, baseMode, difficulty, modeName, groupId, name, mode, initialHintCount, commitRole) {
    const extra = getExtraData(name)
    if (!extra) {
        await e.reply(`角色 ${name} 的 data.json 不存在，无法开始游戏`)
        return false
    }

    if (baseMode === 'food' && !extra.specialDish) {
        await e.reply(`角色 ${name} 缺少特色料理数据，无法开始游戏`)
        return false
    }

    const isV2 = V2_ICON_MODES.has(baseMode)
    let iconPath = null
    let iconFile = null
    let iconHash = null
    let iconCollision = false
    let hintPool
    let hintIndex
    let hintPlan = null
    let hintCursor = 0

    if (isV2) {
        const history = loadIconHistory()
        const picked = selectIcon({
            role: name,
            baseMode,
            difficulty,
            candidates: getIconCandidates(name, baseMode),
            hashIndex: getIconHashIndex(),
            history,
            requireUnique: true,
        })
        iconPath = picked?.path || getFixedIconPath(mode, name)
        iconFile = picked?.file || null
        iconHash = picked?.hash || null
        iconCollision = !!picked?.collision

        const cfg = DIFFICULTY_CONFIG[difficulty] || DIFFICULTY_CONFIG['普通']
        hintPlan = planIconHints({
            baseMode,
            extra,
            iconFile,
            difficulty,
            context: getHintContext(),
            role: name,
            recentKeys: recentHintKeys(history, baseMode, name),
        })
        hintCursor = Math.min(cfg.initialHints, hintPlan.length)
        hintPool = hintPlan
        hintIndex = hintCursor - 1
    } else {
        iconPath = getFixedIconPath(mode, name)
        const hintPoolLegacy = [
            { key: 'star', label: '稀有度', value: extra.star === 5 ? '五星 ★★★★★' : '四星 ★★★★' },
            { key: 'element', label: '元素属性', value: extra.element },
            { key: 'weapon', label: '武器类型', value: extra.weapon },
            { key: 'region', label: '所属地区', value: extra.region },
            { key: 'allegiance', label: '所属', value: extra.allegiance },
            { key: 'astro', label: '命之座', value: extra.astro },
            { key: 'title', label: '称号', value: extra.title },
            { key: 'birth', label: '生日', value: extra.birth },
        ].filter(h => h.value !== null && h.value !== undefined && h.value !== '')
        const shuffledPool = shuffleArray([...hintPoolLegacy])
        hintPool = shuffledPool
        hintIndex = Math.min(initialHintCount, shuffledPool.length) - 1
    }

    if (!iconPath) {
        await e.reply(needsInstallMessage(modeName))
        return false
    }

    const game = {
        mode,
        name,
        iconPath,
        startedAt: Date.now(),
        groupId,
        extra,
        hintIndex,
        hintPool,
        isIconMode: true,
        ...(isV2 ? {
            iconBaseMode: baseMode,
            iconFile,
            iconHash,
            iconCollision,
            hintPlan,
            hintCursor,
        } : {}),
    }

    try {
        const buffer = await generateCrop(game)
        game.startedAt = Date.now()
        games.set(groupId, game)
        if (initialHintCount > 0 && game.hintIndex >= 0) {
            const msgParts = buildHintMessage(game)
            await replyOrThrow(e, [segment.image(buffer), '\n\n', ...msgParts])
        } else {
            await replyOrThrow(e, segment.image(buffer))
        }
        if (games.get(groupId) !== game) return false
        commitRole()
        if (isV2 && iconFile) {
            saveIconHistory(recordIconUse(loadIconHistory(), {
                baseMode,
                role: name,
                file: iconFile,
                hintKeys: hintPlan.slice(0, hintCursor).map(h => h.key),
            }))
        }
        const diffName = difficulty === '普通' ? '' : difficulty
        logger?.info(`[猜角色] 群${groupId} 开始${modeName}猜角色${diffName}，角色: ${name}，初始提示: ${initialHintCount}条`)
    } catch (err) {
        if (games.get(groupId) === game) games.delete(groupId)
        logger?.error('[猜角色] 生成图片失败', err)
        await e.reply(`生成图片失败：${err.message}`)
        return false
    }
    return true
}

// ---------- 构建提示消息 ----------
export function buildHintMessage(game) {
    // 防御：确保 game 及必要属性存在
    if (!game || !game.hintPool) {
        return ['游戏状态异常，请重新开始']
    }

    let modeName = ''
    if (game.mode.startsWith('constellation')) modeName = '命座'
    else if (game.mode.startsWith('talent')) modeName = '天赋'
    else if (game.mode.startsWith('food')) modeName = '料理'
    else modeName = '猜角色'

    if (game.iconBaseMode && game.hintPlan) {
        return formatIconHintMessage({
            plan: game.hintPlan,
            cursor: game.hintCursor ?? 0,
            modeName,
        })
    }

    const revealedCount = Math.min(game.hintIndex + 1, game.hintPool.length)
    const revealedHints = game.hintPool.slice(0, revealedCount)
    const msgParts = [`【${modeName}猜角色】\n`]
    for (const h of revealedHints) {
        msgParts.push(`${h.label}：${h.value}\n`)
    }

    if (revealedCount < game.hintPool.length) {
        msgParts.push('\n发送 #提示 获取更多信息')
    } else {
        msgParts.push('\n所有提示已给出，请作答！')
    }
    return msgParts
}

/** 图标模式揭晓文案：带主题名与素材撞车说明 */
export function formatIconAnswer(game, prefix = '答案是：') {
    const name = game?.name || ''
    const extra = game?.extra || {}
    const base = game?.iconBaseMode
    const lines = [`${prefix}${name}`]
    if (base === 'food' && extra.specialDish) {
        lines.push(`特色料理：${extra.specialDish}`)
    } else if (base === 'constellation' && extra.astro) {
        const slot = iconSlot(game.iconFile)
        lines.push(`命之座：${extra.astro}${slot ? `（第 ${slot} 命）` : ''}`)
    } else if (base === 'talent') {
        const talent = getTalentForIcon(game.name, game.iconFile)
        const slotMatch = String(game.iconFile || '').match(/^passive-(\d+)\.webp$/i)
        if (talent?.name) {
            const suffix = slotMatch ? `（第 ${Number(slotMatch[1]) + 1} 个固有天赋）` : ''
            lines.push(`固有天赋：${talent.name}${suffix}`)
        }
    }
    let text = lines.join('\n') + '\n'
    if (game?.iconCollision) text += '\n（该图标同时对应多个角色，属于素材重复）'
    return text
}
