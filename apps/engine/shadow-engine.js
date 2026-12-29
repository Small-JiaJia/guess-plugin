// ============================================================
// 模块：剪影猜角色 (shadow-engine)
// 职责：家族加权选源、alpha 质量门、蒙版/缓存、排名渗墨显影与渲染
// ============================================================

import sharp from 'sharp'
import fs from 'fs'
import path from 'path'
import { CHARACTER_DIR as GENSHIN_CHARACTER_DIR } from '../shared/paths.js'
import { isShadowActivityEnabled } from '../shared/settings.js'

// ---------- 皮影戏视觉参数（历史感保持不变） ----------
const BG_COLOR = { r: 235, g: 215, b: 180 }
const DARK_COLOR = { r: 75, g: 48, b: 25 }
const LIGHT_COLOR = { r: 245, g: 225, b: 190 }   // 旧版 cellRevealed 兼容路径
const INK_MID_COLOR = { r: 150, g: 116, b: 82 }  // 排名渗墨最终中褐上限
const OUTLINE_COLOR = { r: 250, g: 240, b: 215 }
const OUTLINE_WIDTH = 3
const GAMMA = 1.6
const SILHOUETTE_OPACITY = 1.0
const GLOW_ALPHA = 0.25
const GLOW_BLUR = 12
const TRIM_PADDING_RATIO = 0.03

export const GRID_SIZE = 12
const CELL_FG_THRESHOLD = 0.10

// 剪影候选池排除名单：奇偶角色没有任何本地图源，直接排除；
// 空、荧不受此限制——开启 shadow.activityEnabled 且活动插画通过 alpha 质量门后会进入候选。
const EXCLUDED_ROLES = new Set(['奇偶·男性', '奇偶·女性'])

// ---------- 图源家族与权重 ----------
const SOURCE_FAMILIES = [
    { key: 'portrait', weight: 4, files: ['portrait.png'] },
    { key: 'introduction', weight: 4, files: ['Introduction.png'] },
    { key: 'portrait2', weight: 3, files: ['portrait2.png'] },
    { key: 'activity', weight: 1, regex: /^Activityillustration.*\.png$/i },
]

// 排名渗墨曲线：按内格数量推进，任意宽高比/前景占比节奏一致
const INK_F = [0, 0.10, 0.25, 0.45, 0.72, 1.00]
const INK_A = [0, 0.45, 0.65, 0.80, 0.92, 1.00]
const INK_NOISE_RANGE = 0.08

const alphaCache = new Map()   // filePath#mtimeMs -> boolean
const dataCache = new Map()    // filePath#mtimeMs -> prepared data

function cacheKey(filePath) {
    try {
        return `${filePath}#${fs.statSync(filePath).mtimeMs}`
    } catch {
        return `${filePath}#na`
    }
}

export function clearShadowCache() {
    alphaCache.clear()
    dataCache.clear()
}

// ---------- alpha 质量门 ----------
async function hasUsableAlpha(filePath, meta) {
    if (!meta.hasAlpha) return false
    const key = cacheKey(filePath)
    const hit = alphaCache.get(key)
    if (hit !== undefined) return hit

    try {
        const { data } = await sharp(filePath)
            .ensureAlpha().extractChannel('alpha').raw()
            .toBuffer({ resolveWithObject: true })
        const total = data.length
        let transparent = 0, opaque = 0, edgeSum = 0, edgeCount = 0
        const w = meta.width, h = meta.height
        for (let i = 0; i < total; i++) {
            const a = data[i]
            if (a < 16) transparent++
            else if (a > 240) opaque++
        }
        for (let x = 0; x < w; x++) {
            edgeSum += data[x] + data[(h - 1) * w + x]
            edgeCount += 2
        }
        for (let y = 0; y < h; y++) {
            edgeSum += data[y * w] + data[y * w + w - 1]
            edgeCount += 2
        }
        const transparentRatio = transparent / total
        const opaqueRatio = opaque / total
        const edgeAvg = edgeSum / edgeCount
        // 小体型角色在 2880×1440 画布上透明占比可达 95%+，上限放宽到 98.5%，
        // 同时要求至少 1.5% 不透明像素，排除全透明坏图
        const ok = transparentRatio >= 0.05 && transparentRatio <= 0.985 &&
            opaqueRatio >= 0.015 && opaqueRatio < 0.95 && edgeAvg < 160
        alphaCache.set(key, ok)
        return ok
    } catch (err) {
        globalThis.logger?.warn?.(`[剪影猜角色] alpha 质量门读取失败 ${path.basename(filePath)}：${err.message}`)
        alphaCache.set(key, false)
        return false
    }
}

// 返回该角色所有通过质量门的图源，按家族分组
export function getShadowSourceCandidates(name) {
    if (!name || typeof name !== 'string') return []
    if (EXCLUDED_ROLES.has(name)) return []
    const dir = path.join(GENSHIN_CHARACTER_DIR, name, 'imgs')
    let files = []
    if (fs.existsSync(dir)) {
        try { files = fs.readdirSync(dir) } catch { files = [] }
    }
    const result = []
    // 用户开关（config/config.yaml → shadow.activityEnabled，默认 false）关闭时
    // 剪影不读取 Activityillustration*.png，只用 portrait / Introduction / portrait2
    const activityEnabled = isShadowActivityEnabled()
    for (const family of SOURCE_FAMILIES) {
        if (family.key === 'activity' && !activityEnabled) continue
        const matched = family.files
            ? family.files.filter(f => files.includes(f))
            : files.filter(f => family.regex.test(f)).sort()
        for (const file of matched) {
            result.push({ path: path.join(dir, file), family: family.key, weight: family.weight })
        }
    }
    return result
}

export function checkShadowImageExists(name) {
    return getShadowSourceCandidates(name).length > 0
}

// 家族加权：先抽家族，再在家族内均匀选文件
export function getRandomShadowSource(name, exclude = null) {
    let candidates = getShadowSourceCandidates(name)
    if (exclude && exclude.size) candidates = candidates.filter(c => !exclude.has(c.path))
    if (!candidates.length) return null
    const byFamily = new Map()
    for (const c of candidates) {
        if (!byFamily.has(c.family)) byFamily.set(c.family, { key: c.family, weight: c.weight, files: [] })
        byFamily.get(c.family).files.push(c.path)
    }
    const families = [...byFamily.values()]
    const totalWeight = families.reduce((s, f) => s + f.weight, 0)
    let r = Math.random() * totalWeight
    let chosen = families[families.length - 1]
    for (const f of families) {
        r -= f.weight
        if (r <= 0) { chosen = f; break }
    }
    const imgPath = chosen.files[Math.floor(Math.random() * chosen.files.length)]
    return { path: imgPath, family: chosen.key }
}

export function getRandomShadowImagePath(name) {
    const picked = getRandomShadowSource(name)
    return picked ? picked.path : null
}

// ---------- 填平所有封闭洞（存量 alpha 素材的白底/高光洞应补全） ----------
function fillHoles(maskBuf, width, height) {
    const size = width * height
    const visited = new Uint8Array(size)
    const queue = new Int32Array(size)
    let head = 0, tail = 0
    const push = (idx) => {
        if (maskBuf[idx] === 0 && !visited[idx]) { visited[idx] = 1; queue[tail++] = idx }
    }
    for (let x = 0; x < width; x++) { push(x); push((height - 1) * width + x) }
    for (let y = 0; y < height; y++) { push(y * width); push(y * width + width - 1) }
    while (head < tail) {
        const idx = queue[head++]
        const x = idx % width
        const y = (idx - x) / width
        if (x > 0) push(idx - 1)
        if (x < width - 1) push(idx + 1)
        if (y > 0) push(idx - width)
        if (y < height - 1) push(idx + width)
    }
    const result = Buffer.from(maskBuf)
    for (let i = 0; i < size; i++) if (maskBuf[i] === 0 && !visited[i]) result[i] = 255
    return result
}

function labelComponents(maskBuf, width, height) {
    const size = width * height
    const labels = new Int32Array(size)
    const queue = new Int32Array(size)
    const comps = []
    let cur = 0
    for (let s = 0; s < size; s++) {
        if (maskBuf[s] <= 128 || labels[s]) continue
        cur++
        let head = 0, tail = 0
        labels[s] = cur; queue[tail++] = s
        let area = 0, minX = width, minY = height, maxX = 0, maxY = 0
        while (head < tail) {
            const idx = queue[head++]; area++
            const x = idx % width, y = (idx - x) / width
            if (x < minX) minX = x; if (x > maxX) maxX = x
            if (y < minY) minY = y; if (y > maxY) maxY = y
            const tryPush = (j) => { if (maskBuf[j] > 128 && !labels[j]) { labels[j] = cur; queue[tail++] = j } }
            if (x > 0) tryPush(idx - 1)
            if (x < width - 1) tryPush(idx + 1)
            if (y > 0) tryPush(idx - width)
            if (y < height - 1) tryPush(idx + width)
        }
        comps.push({ label: cur, area, minX, minY, maxX, maxY })
    }
    return { labels, comps }
}

// 主连通域 + 近邻/足够大的配件
function keepSignificantComponents(maskBuf, width, height) {
    const { labels, comps } = labelComponents(maskBuf, width, height)
    if (!comps.length) return maskBuf
    const sorted = comps.slice().sort((a, b) => b.area - a.area)
    const main = sorted[0]
    const size = width * height
    const diag = Math.hypot(width, height)
    const keep = new Set([main.label])
    for (const c of sorted.slice(1)) {
        const dx = Math.max(0, main.minX - c.maxX, c.minX - main.maxX)
        const dy = Math.max(0, main.minY - c.maxY, c.minY - main.maxY)
        const dist = Math.hypot(dx, dy)
        if ((c.area >= 0.002 * size && dist <= 0.08 * diag) || c.area >= 0.05 * main.area) {
            keep.add(c.label)
        }
    }
    const result = Buffer.alloc(size)
    for (let i = 0; i < size; i++) if (keep.has(labels[i])) result[i] = 255
    globalThis.logger?.info?.(`[剪影猜角色] 连通域过滤：保留 ${keep.size}/${comps.length} 块`)
    return result
}

// ---------- 边界裁剪 ----------
function computeTrimBounds(maskBuf, width, height) {
    let minX = width, minY = height, maxX = -1, maxY = -1
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (maskBuf[y * width + x] > 128) {
                if (x < minX) minX = x
                if (x > maxX) maxX = x
                if (y < minY) minY = y
                if (y > maxY) maxY = y
            }
        }
    }
    return maxX < 0 ? null : { minX, minY, maxX, maxY }
}

// ---------- 预计算（原分辨率建蒙版 + 缓存） ----------
export async function prepareShadowData(inputPath) {
    if (!inputPath || typeof inputPath !== 'string') throw new Error('无效的图片路径')
    const key = cacheKey(inputPath)
    const hit = dataCache.get(key)
    if (hit) return hit

    const meta = await sharp(inputPath).metadata()
    const W = meta.width, H = meta.height
    if (!W || !H) throw new Error('无法获取图片尺寸')
    if (!(await hasUsableAlpha(inputPath, meta))) {
        throw new Error('图源缺少可用透明通道')
    }

    const { data: rgba } = await sharp(inputPath).ensureAlpha().raw()
        .toBuffer({ resolveWithObject: true })
    let maskBuf = Buffer.alloc(W * H)
    for (let i = 0; i < W * H; i++) maskBuf[i] = rgba[i * 4 + 3] >= 128 ? 255 : 0
    maskBuf = fillHoles(maskBuf, W, H)
    maskBuf = keepSignificantComponents(maskBuf, W, H)

    const bounds = computeTrimBounds(maskBuf, W, H)
    if (!bounds) throw new Error('图片中没有检测到前景内容')
    const { minX, minY, maxX, maxY } = bounds
    const contentW = maxX - minX + 1, contentH = maxY - minY + 1
    const pad = Math.round(Math.max(contentW, contentH) * TRIM_PADDING_RATIO)
    const cropX = Math.max(0, minX - pad), cropY = Math.max(0, minY - pad)
    const cropW = Math.min(W - cropX, contentW + pad * 2)
    const cropH = Math.min(H - cropY, contentH + pad * 2)

    const croppedMask = Buffer.alloc(cropW * cropH)
    const croppedColor = Buffer.alloc(cropW * cropH * 3)
    const croppedGray = Buffer.alloc(cropW * cropH)
    let grayMin = 255, grayMax = 0
    for (let y = 0; y < cropH; y++) {
        for (let x = 0; x < cropW; x++) {
            const si = (cropY + y) * W + (cropX + x)
            const di = y * cropW + x
            croppedMask[di] = maskBuf[si]
            const r = rgba[si * 4], g = rgba[si * 4 + 1], b = rgba[si * 4 + 2]
            croppedColor[di * 3] = r; croppedColor[di * 3 + 1] = g; croppedColor[di * 3 + 2] = b
            const gray = Math.round(0.299 * r + 0.587 * g + 0.114 * b)
            croppedGray[di] = gray
            if (croppedMask[di] > 128) {
                if (gray < grayMin) grayMin = gray
                if (gray > grayMax) grayMax = gray
            }
        }
    }
    if (grayMax <= grayMin) grayMax = grayMin + 1

    const data = { cropW, cropH, croppedMask, croppedColor, croppedGray, grayMin, grayMax }
    dataCache.set(key, data)
    return data
}

// ---------- 排名渗墨提示计划 ----------
function makeRng(seed) {
    let s = (seed >>> 0) || 1
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 }
}

export function buildShadowInkPlan(data, seed = Date.now()) {
    if (!data || !data.croppedMask) throw new Error('无效的剪影数据')
    const empty = new Array(GRID_SIZE * GRID_SIZE).fill(false)
    const all = computeInnerCells(data, GRID_SIZE, empty)
    const total = all.length
    if (total === 0) throw new Error('没有可揭示的前景格')

    const rand = makeRng(seed)
    const start = all[Math.floor(rand() * total)]
    const dist = new Float32Array(GRID_SIZE * GRID_SIZE).fill(999)
    const queue = [start]
    dist[start] = 0
    for (let head = 0; head < queue.length; head++) {
        const idx = queue[head]
        const gx = idx % GRID_SIZE, gy = (idx - gx) / GRID_SIZE
        const nb = []
        if (gy > 0) nb.push(idx - GRID_SIZE)
        if (gy < GRID_SIZE - 1) nb.push(idx + GRID_SIZE)
        if (gx > 0) nb.push(idx - 1)
        if (gx < GRID_SIZE - 1) nb.push(idx + 1)
        for (const j of nb) {
            if (dist[j] > dist[idx] + 1) { dist[j] = dist[idx] + 1; queue.push(j) }
        }
    }
    const maxD = Math.max(1, ...all.map(i => dist[i]))
    const noise = new Float32Array(GRID_SIZE * GRID_SIZE)
    for (let i = 0; i < noise.length; i++) noise[i] = (rand() - 0.5) * INK_NOISE_RANGE
    const ranked = all.map(i => ({ i, d: dist[i] / maxD + noise[i] })).sort((a, b) => a.d - b.d)
    const rankOfCell = new Int16Array(GRID_SIZE * GRID_SIZE).fill(-1)
    ranked.forEach((item, rank) => { rankOfCell[item.i] = rank })

    return {
        seed: seed >>> 0,
        total,
        order: ranked.map(item => item.i),
        rankOfCell,
        band: Math.max(2, total * 0.08),
        F: INK_F,
        A: INK_A,
    }
}

function smoothstep(a, b, x) {
    const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)
}

export function getInkCellStrengths(plan, round) {
    const k = Math.max(0, Math.min(5, Math.round(round || 0)))
    const F = plan.F[k], A = plan.A[k]
    const out = new Float32Array(GRID_SIZE * GRID_SIZE)
    for (let cell = 0; cell < out.length; cell++) {
        const rank = plan.rankOfCell[cell]
        if (rank < 0) continue
        out[cell] = A * smoothstep(0, 1, (F * plan.total - rank) / plan.band)
    }
    return out
}

export function countInkRevealedCells(plan, round) {
    const strengths = getInkCellStrengths(plan, round)
    let count = 0
    for (let cell = 0; cell < strengths.length; cell++) {
        if (plan.rankOfCell[cell] >= 0 && strengths[cell] >= 0.5) count++
    }
    return count
}

// ---------- 膨胀（外描边，保持旧视觉） ----------
async function dilateMask(maskBuf, width, height, radius) {
    const blurred = await sharp(maskBuf, { raw: { width, height, channels: 1 } })
        .blur(radius).raw().toBuffer()
    const dilated = Buffer.alloc(width * height)
    for (let i = 0; i < width * height; i++) dilated[i] = blurred[i] > 8 ? 255 : 0
    return dilated
}

// ---------- 渲染剪影 ----------
export async function renderShadowImage(data, revealState) {
    if (!data || !data.croppedMask) throw new Error('无效的剪影数据')
    const { cropW, cropH, croppedMask, croppedGray, grayMin, grayMax } = data
    const grayRange = grayMax - grayMin || 1

    let cellStrengths = null
    let revealMask = null
    if (revealState && revealState.inkPlan) {
        cellStrengths = getInkCellStrengths(revealState.inkPlan, revealState.inkRound || 0)
    } else if (revealState && revealState.gridSize) {
        revealMask = new Uint8Array(cropW * cropH)
        const { gridSize, cellRevealed } = revealState
        const cellW = cropW / gridSize, cellH = cropH / gridSize
        for (let gy = 0; gy < gridSize; gy++) for (let gx = 0; gx < gridSize; gx++) {
            if (!cellRevealed[gy * gridSize + gx]) continue
            const x0 = Math.floor(gx * cellW), x1 = Math.floor((gx + 1) * cellW)
            const y0 = Math.floor(gy * cellH), y1 = Math.floor((gy + 1) * cellH)
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) revealMask[y * cropW + x] = 1
        }
    }

    const silRGBA = Buffer.alloc(cropW * cropH * 4)
    const cellW = cropW / GRID_SIZE, cellH = cropH / GRID_SIZE
    for (let y = 0; y < cropH; y++) {
        const fy = (y + 0.5) / cellH - 0.5
        const y0 = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(fy)))
        const y1 = Math.max(0, Math.min(GRID_SIZE - 1, y0 + 1))
        const ty = Math.max(0, Math.min(1, fy - y0))
        for (let x = 0; x < cropW; x++) {
            const i = y * cropW + x
            if (croppedMask[i] <= 128) continue
            let w
            if (cellStrengths) {
                const fx = (x + 0.5) / cellW - 0.5
                const x0 = Math.max(0, Math.min(GRID_SIZE - 1, Math.floor(fx)))
                const x1 = Math.max(0, Math.min(GRID_SIZE - 1, x0 + 1))
                const tx = Math.max(0, Math.min(1, fx - x0))
                const a = cellStrengths[y0 * GRID_SIZE + x0] * (1 - tx) + cellStrengths[y0 * GRID_SIZE + x1] * tx
                const b = cellStrengths[y1 * GRID_SIZE + x0] * (1 - tx) + cellStrengths[y1 * GRID_SIZE + x1] * tx
                w = a * (1 - ty) + b * ty
            } else {
                w = revealMask && revealMask[i] ? 1 : 0
            }
            const t = Math.pow(Math.max(0, Math.min(1, (croppedGray[i] - grayMin) / grayRange)), GAMMA)
            const top = cellStrengths ? INK_MID_COLOR : LIGHT_COLOR
            const br = DARK_COLOR.r + (top.r - DARK_COLOR.r) * t
            const bg = DARK_COLOR.g + (top.g - DARK_COLOR.g) * t
            const bb = DARK_COLOR.b + (top.b - DARK_COLOR.b) * t
            silRGBA[i * 4] = Math.round(DARK_COLOR.r + (br - DARK_COLOR.r) * w)
            silRGBA[i * 4 + 1] = Math.round(DARK_COLOR.g + (bg - DARK_COLOR.g) * w)
            silRGBA[i * 4 + 2] = Math.round(DARK_COLOR.b + (bb - DARK_COLOR.b) * w)
            silRGBA[i * 4 + 3] = Math.round(255 * SILHOUETTE_OPACITY)
        }
    }
    const silPNG = await sharp(silRGBA, { raw: { width: cropW, height: cropH, channels: 4 } })
        .png().toBuffer()

    const dilated = await dilateMask(croppedMask, cropW, cropH, OUTLINE_WIDTH)
    const outlineRGBA = Buffer.alloc(cropW * cropH * 4)
    for (let i = 0; i < cropW * cropH; i++) {
        if (dilated[i] > 128 && croppedMask[i] < 128) {
            outlineRGBA[i * 4] = OUTLINE_COLOR.r
            outlineRGBA[i * 4 + 1] = OUTLINE_COLOR.g
            outlineRGBA[i * 4 + 2] = OUTLINE_COLOR.b
            outlineRGBA[i * 4 + 3] = 255
        }
    }
    const outlinePNG = await sharp(outlineRGBA, { raw: { width: cropW, height: cropH, channels: 4 } })
        .png().toBuffer()

    const glowAlpha = await sharp(croppedMask, { raw: { width: cropW, height: cropH, channels: 1 } })
        .blur(GLOW_BLUR).raw().toBuffer()
    const glowRGBA = Buffer.alloc(cropW * cropH * 4)
    for (let i = 0; i < cropW * cropH; i++) {
        glowRGBA[i * 4] = 255
        glowRGBA[i * 4 + 1] = 230
        glowRGBA[i * 4 + 2] = 190
        glowRGBA[i * 4 + 3] = Math.min(255, Math.round(glowAlpha[i] * GLOW_ALPHA))
    }
    const glowPNG = await sharp(glowRGBA, { raw: { width: cropW, height: cropH, channels: 4 } })
        .png().toBuffer()

    return await sharp({
        create: { width: cropW, height: cropH, channels: 4, background: { ...BG_COLOR, alpha: 1 } }
    })
        .composite([
            { input: glowPNG, blend: 'over' },
            { input: outlinePNG, blend: 'over' },
            { input: silPNG, blend: 'over' },
        ])
        .webp({ quality: 92 })
        .toBuffer()
}

// ---------- 统计 ----------
export function computeInnerCells(data, gridSize, cellRevealed) {
    if (!data || !data.croppedMask || !gridSize || !cellRevealed) return []
    const { cropW, cropH, croppedMask } = data
    const cellW = cropW / gridSize
    const cellH = cropH / gridSize
    const innerCells = []
    for (let gy = 0; gy < gridSize; gy++) {
        for (let gx = 0; gx < gridSize; gx++) {
            const idx = gy * gridSize + gx
            if (cellRevealed[idx]) continue
            const x0 = Math.floor(gx * cellW), x1 = Math.floor((gx + 1) * cellW)
            const y0 = Math.floor(gy * cellH), y1 = Math.floor((gy + 1) * cellH)
            let count = 0
            for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
                if (croppedMask[y * cropW + x] > 128) count++
            }
            const cellArea = (x1 - x0) * (y1 - y0)
            if (cellArea > 0 && count / cellArea > CELL_FG_THRESHOLD) innerCells.push(idx)
        }
    }
    return innerCells
}

export function countAllInnerCells(data, gridSize) {
    if (!data || !data.croppedMask || !gridSize) return 0
    return computeInnerCells(data, gridSize, new Array(gridSize * gridSize).fill(false)).length
}
