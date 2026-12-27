import fs from 'node:fs'
import path from 'node:path'
import { ROLE_COOLDOWN_FILE } from '../shared/paths.js'

export const games = new Map()
export const puzzleGames = new Map()
export const GAME_TIMEOUT = 5 * 60 * 1000
export const COOLDOWN_MS = 24 * 60 * 60 * 1000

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
        return true
    }
    if (puzzleGames.has(groupId)) {
        const pState = puzzleGames.get(groupId)
        if (Date.now() - pState.startedAt > GAME_TIMEOUT) {
            cleanPuzzleGame(groupId)
            return true
        }
    }
    return false
}

const gameCleanupTimer = setInterval(() => {
    const groupIds = new Set([...games.keys(), ...puzzleGames.keys()])
    for (const groupId of groupIds) cleanTimeout(groupId)
}, Math.min(GAME_TIMEOUT, 60_000))
gameCleanupTimer.unref?.()
