import fs from 'node:fs'
import path from 'node:path'
import { ROLE_COOLDOWN_FILE } from '../shared/paths.js'

export const GAME_TIMEOUT = 5 * 60 * 1000
export const COOLDOWN_MS = 24 * 60 * 60 * 1000

// ---------- 超时调度：按最近到期时间精确 setTimeout，不轮询 ----------
let timeoutTimer = null
let timeoutTimerAt = Infinity

function nextTimeoutAt() {
    let next = Infinity
    for (const game of games.values()) {
        if (!game) continue
        const at = (game.startedAt || 0) + (game.timeoutMs ?? GAME_TIMEOUT)
        if (at < next) next = at
    }
    for (const pState of puzzleGames.values()) {
        if (!pState) continue
        const at = (pState.startedAt || 0) + GAME_TIMEOUT
        if (at < next) next = at
    }
    return next
}

function scheduleTimeoutCheck() {
    const next = nextTimeoutAt()
    if (timeoutTimer && next === timeoutTimerAt) return
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null }
    timeoutTimerAt = next
    if (next === Infinity) return
    const delay = Math.max(1, next - Date.now() + 30)   // 少量缓冲，确保跨过超时阈值
    timeoutTimer = setTimeout(() => {
        timeoutTimer = null
        timeoutTimerAt = Infinity
        const groupIds = new Set([...games.keys(), ...puzzleGames.keys()])
        for (const groupId of groupIds) cleanTimeout(groupId)
        scheduleTimeoutCheck()   // 若 startedAt 中途被游戏自身更新（如碎碎冰收尾），按新时间重排
    }, delay)
    timeoutTimer.unref?.()
}

class GameMap extends Map {
    set(key, value) {
        const result = super.set(key, value)
        scheduleTimeoutCheck()
        return result
    }
    delete(key) {
        const result = super.delete(key)
        scheduleTimeoutCheck()
        return result
    }
    clear() {
        super.clear()
        scheduleTimeoutCheck()
    }
}

export const games = new GameMap()
export const puzzleGames = new GameMap()

// ---------- 角色冷却池（落盘，重启不丢） ----------
// 只存未过期的条目；过期条目在加载和写入时顺手清掉，文件不会无限增长。
function loadCooldown() {
    try {
        if (!fs.existsSync(ROLE_COOLDOWN_FILE)) return new Map()
        const parsed = JSON.parse(fs.readFileSync(ROLE_COOLDOWN_FILE, 'utf-8'))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map()
        const now = Date.now()
        const map = new Map()
        for (const [name, ts] of Object.entries(parsed)) {
            const at = Number(ts)
            if (Number.isFinite(at) && now - at < COOLDOWN_MS) map.set(name, at)
        }
        return map
    } catch {
        // 文件损坏不应阻断启动——冷却记录丢失只会让角色池变宽，不影响游戏可玩
        return new Map()
    }
}

export const recentlyUsed = loadCooldown()

function saveCooldown() {
    try {
        fs.mkdirSync(path.dirname(ROLE_COOLDOWN_FILE), { recursive: true })
        const now = Date.now()
        const out = {}
        for (const [name, ts] of recentlyUsed) {
            if (now - ts < COOLDOWN_MS) out[name] = ts
        }
        fs.writeFileSync(ROLE_COOLDOWN_FILE, JSON.stringify(out, null, 2) + '\n', 'utf-8')
    } catch (err) {
        globalThis.logger?.warn?.(`[猜角色] 冷却记录写入失败：${err.message}`)
    }
}

const startingGroups = new Set()
const reservedRoles = new Set()

export async function withGameStartLock(groupId, onBusy, start) {
    cleanTimeout(groupId)
    if (startingGroups.has(groupId) || games.has(groupId) || puzzleGames.has(groupId)) {
        await onBusy()
        return false
    }

    startingGroups.add(groupId)
    try {
        return await start()
    } finally {
        startingGroups.delete(groupId)
    }
}

export function isRoleReserved(name) {
    return reservedRoles.has(name)
}

export async function withRoleReservation(name, start) {
    if (!name || reservedRoles.has(name)) return false
    reservedRoles.add(name)
    try {
        return await start(() => {
            recentlyUsed.set(name, Date.now())
            saveCooldown()
        })
    } finally {
        reservedRoles.delete(name)
    }
}

export async function replyOrThrow(e, message) {
    const result = await e.reply(message)
    if (result === false || result == null) {
        throw new Error('消息发送失败')
    }
    return result
}

// 队列跟随对局对象，新局不必等待旧局的网络回复。#结束和超时可随时使队列失效。
const actionQueues = new WeakMap()

export async function withGameAction(e, action, onStale) {
    const id = e.group_id
    const game = games.get(id)
    const puzzle = puzzleGames.get(id)
    const key = game || puzzle
    if (!key) return false
    const isCurrentGame = () => games.get(id) === game && puzzleGames.get(id) === puzzle
    const previous = actionQueues.get(key)
    let release
    const gate = new Promise(resolve => { release = resolve })
    actionQueues.set(key, gate)
    try {
        if (previous) await previous
        if (!isCurrentGame() || cleanTimeout(id)) {
            if (onStale) await onStale()
            return false
        }
        async function send(message, finish = false) {
            if (!isCurrentGame()) return false
            try {
                await replyOrThrow(e, message)
            } catch (err) {
                globalThis.logger?.warn?.(`[猜角色] 回复失败，保留对局进度：${err.message}`)
                return false
            }
            if (!isCurrentGame()) return false
            if (finish) cleanPuzzleGame(id)
            return true
        }
        return await action({ game, puzzle, isCurrentGame, send })
    } finally {
        release()
        if (actionQueues.get(key) === gate) actionQueues.delete(key)
    }
}

export function cleanPuzzleGame(groupId) {
    if (puzzleGames.has(groupId)) {
        const pState = puzzleGames.get(groupId)
        if (pState && pState.fragments) {
            pState.fragments = null
        }
        puzzleGames.delete(groupId)
    }
    if (games.has(groupId)) {
        games.delete(groupId)
    }
}

export function cleanTimeout(groupId) {
    const game = games.get(groupId)
    if (game && Date.now() - game.startedAt > (game.timeoutMs ?? GAME_TIMEOUT)) {
        cleanPuzzleGame(groupId)
        notifyTimeout(game)
        return true
    }
    if (puzzleGames.has(groupId)) {
        const pState = puzzleGames.get(groupId)
        if (Date.now() - pState.startedAt > GAME_TIMEOUT) {
            const expired = { ...pState, mode: 'puzzle', timeoutMs: GAME_TIMEOUT }
            cleanPuzzleGame(groupId)
            notifyTimeout(expired)
            return true
        }
    }
    return false
}

// ---------- 超时主动提示 ----------
const TIMEOUT_MODE_LABELS = {
    avatar: '猜头像',
    avatar_side: '猜头像侧脸',
    splash: '猜立绘',
    hard: '猜角色·困难',
    hell: '猜角色·地狱',
    banner: '猜角色·小名片',
    card: '猜角色·名片',
    gacha: '猜角色',
}

function timeoutModeLabel(game) {
    if (!game) return '猜角色'
    if (game.shadowMode) return '剪影猜角色'
    if (game.isIntelMode) return '芙一把'
    if (game.isLanguageMode) return '多语言猜角色'
    if (game.isPixelMode) return '像素猜角色'
    if (game.mode === 'birthday') return '猜生日贺图'
    if (game.mode === 'puzzle') return '碎碎冰'
    if (game.isIconMode) {
        const base = game.iconBaseMode || String(game.mode || '').split('_')[0]
        const map = { constellation: '命座猜角色', food: '料理猜角色', talent: '天赋猜角色' }
        return map[base] || '猜角色'
    }
    return TIMEOUT_MODE_LABELS[game.mode] || '猜角色'
}

/** 生成超时提示文案（纯函数，便于测试） */
export function formatTimeoutMessage(game) {
    const label = timeoutModeLabel(game)
    const name = game?.name || '未知角色'
    const answer = game?.mode === 'birthday' && game?.year
        ? `${game.year}年 『${name}』 生日贺图`
        : name
    return `⏰ 【${label}】时间到！\n本局答案是：${answer}\n游戏已自动结束，发送开始指令可再来一局`
}

/** 主动向群发送超时提示（定时器无事件对象，用云崽全局 Bot） */
function notifyTimeout(game) {
    try {
        if (!game || !game.groupId) return
        const bot = globalThis.Bot
        if (!bot) return
        const client = typeof bot.pickGroup === 'function' ? bot : bot[bot.uin]
        const group = client?.pickGroup?.(game.groupId)
        if (!group?.sendMsg) return
        const msg = formatTimeoutMessage(game)
        Promise.resolve(group.sendMsg(msg))
            .then(() => {
                globalThis.logger?.info?.(`[猜角色] 群${game.groupId} 游戏超时，已发送提示：${game.name || ''}`)
            })
            .catch(err => {
                globalThis.logger?.warn?.(`[猜角色] 超时提示发送失败：${err?.message || err}`)
            })
    } catch (err) {
        globalThis.logger?.warn?.(`[猜角色] 超时提示发送失败：${err?.message || err}`)
    }
}

// 定时器由上面的 scheduleTimeoutCheck() 按游戏到期时间按需挂载，不再固定轮询。
