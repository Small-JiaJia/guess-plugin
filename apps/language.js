// ============================================================
// 模块：多语言猜角色 (language)
// 职责：显示角色 face.webp，从 6 个不同语言的名称中选出正确的
// 路径：./plugins/guess-plugin/apps/language.js
// 依赖：core, language-data, engine/language-options, sharp, fs, path
// ============================================================

import sharp from 'sharp'
import fs from 'fs'
import path from 'path'
import { loadAllRoleData } from './data/language-data.js'
import { buildLanguageOptions } from './engine/language-options.js'
import { resolveCharacterFile } from './shared/resource-resolver.js'
import {
    games, recentlyUsed,
    randomItem,
    withGameStartLock, withRoleReservation, isRoleReserved,
    replyOrThrow, COOLDOWN_MS,
    getExtraData
} from './core.js'
import { diagnoseMissingAssets } from './install.js'

// ---------- 常量 ----------
const OPTION_COUNT = 6

// ---------- 本地资源辅助 ----------

function hasFaceImage(chineseName) {
    return resolveCharacterFile(chineseName, 'imgs', 'face.webp') !== null
}

function getFaceImagePath(chineseName) {
    return resolveCharacterFile(chineseName, 'imgs', 'face.webp')
}

// ============================================================
// 4. 启动多语言猜角色
// ============================================================

export async function startLanguageGame(e) {
    const groupId = e.group_id
    if (!groupId) return false
    return withGameStartLock(groupId,
        () => e.reply('当前群已有游戏，请先结束或等待超时'),
        () => startLanguageGameReserved(e, groupId)
    )
}

async function startLanguageGameReserved(e, groupId) {
    let roleNames, roleData
    try {
        const data = await loadAllRoleData()
        roleNames = data.names
        roleData = data.data
    } catch (err) {
        await e.reply('角色数据还没准备好，请稍等片刻再试。若持续出现，可发送 #安装猜角色资源 检查素材状态。')
        return false
    }

    if (!roleNames || roleNames.length === 0) {
        await e.reply('角色数据还没准备好，请稍等片刻再试。若持续出现，可发送 #安装猜角色资源 检查素材状态。')
        return false
    }

    // ★ 以中文名为主键；只保留本地有 face.webp 的
    const available = roleNames.filter(name => hasFaceImage(name))
    if (available.length < OPTION_COUNT + 1) {
        await e.reply(await diagnoseMissingAssets('多语言玩法'))
        return false
    }

    // 冷却过滤（用中文名做键）
    const now = Date.now()
    const unreserved = available.filter(name => !isRoleReserved(name))
    if (unreserved.length === 0) {
        await e.reply('所有可用角色正在生成游戏，请稍后重试')
        return false
    }

    let cooled = unreserved.filter(name => {
        const lastUsed = recentlyUsed.get(name) || 0
        return now - lastUsed >= COOLDOWN_MS
    })
    if (cooled.length < OPTION_COUNT + 1) {
        cooled = unreserved
    }
    // 选目标角色（中文名）
    const targetName = randomItem(cooled)
    return withRoleReservation(targetName, commitRole => startLanguageGameForRole(
        e, groupId, targetName, roleNames, roleData, commitRole
    ))
}

async function startLanguageGameForRole(e, groupId, targetName, roleNames, roleData, commitRole) {
    // ========== 1. 生成 6 个选项（有效语言 + 字形多样性约束求解） ==========
    const options = buildLanguageOptions({ targetName, roleNames, roleData })
    if (!options) {
        await e.reply('生成选项失败（干扰项不足），请重试')
        return false
    }
    const correctLang = options.find(o => o.isCorrect).lang

    // ========== 2. 生成头像 ==========
    const imgPath = getFaceImagePath(targetName)
    if (!imgPath) {
        await e.reply(await diagnoseMissingAssets('多语言玩法'))
        return false
    }

    let imgBuffer
    try {
        imgBuffer = await sharp(imgPath).webp({ quality: 90 }).toBuffer()
    } catch (err) {
        logger?.error('[多语言猜角色] 生成图片失败', err)
        await e.reply(`生成图片失败：${err.message}`)
        return false
    }

    // ========== 3. 保存游戏状态 ==========
    const game = {
        mode: 'language',
        name: targetName,
        imgPath,
        options,
        startedAt: Date.now(),
        groupId,
        extra: getExtraData(targetName),
        isLanguageMode: true,
    }
    // ========== 4. 组装并发送题目 ==========
    const letters = ['A', 'B', 'C', 'D', 'E', 'F']
    const title = '【多语言猜角色】'
    let msg = `${title}\n图片中的角色是？\n\n`
    options.forEach((opt, i) => {
        msg += `${letters[i]}. ${opt.name}\n`
    })
    msg += `\n发送 A-F 中对应字母作答（不分大小写）`

    try {
        games.set(groupId, game)
        await replyOrThrow(e, [segment.image(imgBuffer), '\n\n' + msg])
        commitRole()
        const correctLetter = letters[options.findIndex(o => o.isCorrect)]
        logger?.info(`[多语言猜角色] 群${groupId} 开始游戏，角色: ${targetName}，正确选项: ${correctLetter}（${correctLang}）`)
    } catch (err) {
        logger?.error('[多语言猜角色] 发送题目失败', err)
        games.delete(groupId)
        await e.reply(`发送题目失败：${err.message}`)
        return false
    }
    return true
}
