import sharp from 'sharp'
import { Delaunay } from 'd3-delaunay'

// ============================================================
// 碎碎冰拼图 · 引擎层（纯计算）
// 保留随机撒点 + 全域随机揭示（老版本的"惊喜感"不变式），
// 只做地基修复与 d3-delaunay 视觉增强：
//   V1 冰棱描边（voronoi.renderCell）
//   V4 裂纹网络揭晓（voronoi.render）
// 不变式：图源/块数/次数规则/60s 超时由调用方保持，本模块只做几何与渲染。
// ============================================================

export const FRAGMENT_MIN_SCORE = 0.15

// ---------- 碎片有效评分（一遍遍历，行为等价旧两段式） ----------
// 入参二选一：
//   1) calculateFragmentScore(pngBuffer)              —— 编码后的图片（sharp 可解析）
//   2) calculateFragmentScore(rawData, { width, height, channels }) —— 裸 raw 像素
// 注意：裸 raw 必须带元信息，否则 sharp 无法识别格式（会抛 "unsupported image format"）。
export async function calculateFragmentScore(input, rawInfo = null) {
    try {
        let data, channels, width, height
        if (rawInfo) {
            // 直接使用调用方给的裸 raw，跳过解码
            data = input
            channels = rawInfo.channels
            width = rawInfo.width
            height = rawInfo.height
        } else {
            const res = await sharp(input)
                .toColorspace('srgb')
                .ensureAlpha()
                .raw()
                .toBuffer({ resolveWithObject: true })
            data = res.data
            channels = res.info.channels
            width = res.info.width
            height = res.info.height
        }
        if (!data || !width || !height || !channels) return 0

        let sumR = 0, sumG = 0, sumB = 0
        let sumR2 = 0, sumG2 = 0, sumB2 = 0
        let count = 0
        for (let i = 0; i < data.length; i += channels) {
            if (data[i + 3] < 30) continue
            const r = data[i], g = data[i + 1], b = data[i + 2]
            sumR += r; sumG += g; sumB += b
            sumR2 += r * r; sumG2 += g * g; sumB2 += b * b
            count++
        }
        if (count === 0) return 0
        const avgR = sumR / count, avgG = sumG / count, avgB = sumB / count
        const varR = Math.max(0, sumR2 / count - avgR * avgR)
        const varG = Math.max(0, sumG2 / count - avgG * avgG)
        const varB = Math.max(0, sumB2 / count - avgB * avgB)
        const variance = (varR + varG + varB) / (255 * 255)
        const avgLum = (sumR + sumG + sumB) / (count * 3)
        return (avgLum / 255) * 0.6 + Math.min(variance * 10, 1) * 0.4
    } catch (err) {
        // 不再静默吞掉：score 全 0 会让透明碎片无法过滤，必须能看见原因
        globalThis.logger?.warn?.(`[碎碎冰] 碎片评分失败：${err.message}`)
        return 0
    }
}

// ---------- 多边形边界框 ----------
function getPolygonBounds(polygon) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const [x, y] of polygon) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
}

// ---------- 生成多边形蒙版（含 V1 冰棱描边） ----------
async function generatePolygonMask(points, width, height, offset = { offsetX: 0, offsetY: 0 }, edge = false) {
    let pathD = 'M'
    for (let i = 0; i < points.length; i += 2) {
        const x = points[i] - offset.offsetX
        const y = points[i + 1] - offset.offsetY
        pathD += (i === 0 ? `${x},${y}` : ` L${x},${y}`)
    }
    pathD += ' Z'

    const stroke = edge
        ? ' fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1.2"'
        : ''
    const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
        <path d="${pathD}" fill="white" />
        ${edge ? `<path d="${pathD}" ${stroke} />` : ''}
    </svg>`
    return await sharp(Buffer.from(svg)).png().toBuffer()
}

// ---------- 揭示选片：全域随机 + 高价值偏好 ----------
// 位置仍全图随机（不可预测），只在"看不看得懂"上做偏好：
// score >= 中位数的算高价值档，70% 概率从高档抽，30% 从低档抽。
// 这不是邻接选片——不按位置、不按邻居，纯随机位置 + 价值加权。
export function pickRevealFragment(fragments, minScore = FRAGMENT_MIN_SCORE, highBias = 0.7) {
    let pool = fragments.filter(f => !f.isRevealed && f.score >= minScore)
    if (!pool.length) pool = fragments.filter(f => !f.isRevealed)  // 回退：全部未揭示
    if (!pool.length) return null

    const sorted = [...pool].sort((a, b) => b.score - a.score)
    const mid = Math.max(1, Math.ceil(sorted.length / 2))
    const high = sorted.slice(0, mid)
    const low = sorted.slice(mid)
    const useHigh = low.length === 0 || (high.length > 0 && Math.random() < highBias)
    const tier = useHigh ? high : low
    return tier[Math.floor(Math.random() * tier.length)]
}

// ---------- 散落位置防重叠 ----------
// 碎片仍散落各处（随机），但避免叠成一坨看不清。
// 最多尝试 12 次找不重叠位置；失败则用重叠最少的候选，保证不死循环。
export function pickScatterPosition(extractW, extractH, width, height, placed, margin = 30) {
    const maxX = Math.max(0, width - extractW - margin)
    const maxY = Math.max(0, height - extractH - margin)
    let best = null, bestOverlap = Infinity
    for (let attempt = 0; attempt < 12; attempt++) {
        const x = Math.random() * maxX + margin / 2
        const y = Math.random() * maxY + margin / 2
        let overlap = 0
        for (const p of placed) {
            const ix = Math.max(0, Math.min(x + extractW, p.x + p.w) - Math.max(x, p.x))
            const iy = Math.max(0, Math.min(y + extractH, p.y + p.h) - Math.max(y, p.y))
            overlap += ix * iy
        }
        if (overlap === 0) return { x, y }
        if (overlap < bestOverlap) { bestOverlap = overlap; best = { x, y } }
    }
    return best || { x: margin / 2, y: margin / 2 }
}

// ---------- 揭示新块时重定位（避让已揭示块，保证"看得出新的一块"） ----------
// 散落位置在生成时固定，无法感知揭示顺序；揭示时若新块恰好落在已揭示块附近，
// 视觉上就分不清"揭示了一块新的"。这里给新块重算一个远离所有已揭示块的位置。
// 位置仍是随机的（不可预测），只是保证不与已揭示块挤在一起——增强而非削弱惊喜感。
export function placeRevealedFragment(frag, revealedFragments, width, height, minDist = 140) {
    if (!frag || revealedFragments.length === 0) return   // 第一块沿用生成时的随机位置
    const m = 20
    const maxX = Math.max(0, width - frag.rect.w - m)
    const maxY = Math.max(0, height - frag.rect.h - m)
    let best = null, bestDist = -1
    for (let attempt = 0; attempt < 40; attempt++) {
        const x = Math.random() * maxX + m / 2
        const y = Math.random() * maxY + m / 2
        const cx = x + frag.rect.w / 2, cy = y + frag.rect.h / 2
        let d = Infinity
        for (const r of revealedFragments) {
            const rcx = r.randomX + r.rect.w / 2, rcy = r.randomY + r.rect.h / 2
            d = Math.min(d, Math.hypot(cx - rcx, cy - rcy))
        }
        if (d >= minDist) { frag.randomX = x; frag.randomY = y; return }
        if (d > bestDist) { bestDist = d; best = { x, y } }
    }
    // 40 次都找不到理想位置（已揭示块太多）→ 取最远的一个
    if (best) { frag.randomX = best.x; frag.randomY = best.y }
}

// ---------- 随机撒点（保留老版本的"大小不一、奇形怪状"惊喜感） ----------
// 注意：刻意不做抖动网格 / Lloyd 松弛——那会把碎片均匀化成规整蜂窝，
// 恰恰消灭碎碎冰的不规则感。这里用全域随机 + 少量边界点，让碎片大小差异自然存在。
// 只加一个最小间距约束：去掉真正抱团产生的"针尖块"，但绝不追求均匀。
export function generateRandomPoints(width, height, count) {
    const margin = 0.05
    const boundaryPoints = [
        [width * margin, height * margin],
        [width * (1 - margin), height * margin],
        [width * margin, height * (1 - margin)],
        [width * (1 - margin), height * (1 - margin)],
        [width / 2, height * margin],
        [width / 2, height * (1 - margin)],
        [width * margin, height / 2],
        [width * (1 - margin), height / 2],
    ]
    const points = [...boundaryPoints]

    // 最小间距 = 平均格距 × 0.35；只淘汰过度抱团，不淘汰正常的大小差异
    const cell = Math.sqrt((width * height) / Math.max(1, count))
    const minDist = cell * 0.35
    const minDist2 = minDist * minDist
    const maxAttempts = 12

    for (let i = 0; i < count - boundaryPoints.length; i++) {
        let x, y, ok = false
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            x = Math.random() * width * 0.9 + width * 0.05
            y = Math.random() * height * 0.9 + height * 0.05
            ok = points.every(([px, py]) => (px - x) ** 2 + (py - y) ** 2 >= minDist2)
            if (ok) break
        }
        // 尝试上限后仍抱团则接受该点（保底，不死循环；碎片仍不规则）
        points.push([x, y])
    }
    return points
}

// ---------- ★ Voronoi 碎片生成核心 ----------
export async function generateVoronoiFragments(imagePath, fragmentCount = 100) {
    const image = sharp(imagePath)
    const metadata = await image.metadata()
    const { width, height } = metadata

    // 随机撒点（不规则碎片，保留老版本惊喜感）
    const points = generateRandomPoints(width, height, fragmentCount)
    const delaunay = Delaunay.from(points)
    const voronoi = delaunay.voronoi([0, 0, width, height])

    // 提取每个 cell 的碎片
    const fragments = []
    const placedScatter = []   // 散落位置防重叠用
    for (let i = 0; i < points.length; i++) {
        const cell = voronoi.cellPolygon(i)
        if (!cell || cell.length < 3) continue
        const bounds = getPolygonBounds(cell)
        if (bounds.w <= 0 || bounds.h <= 0) continue
        const extractW = Math.max(1, Math.ceil(bounds.w))
        const extractH = Math.max(1, Math.ceil(bounds.h))
        const left = Math.floor(bounds.x), top = Math.floor(bounds.y)
        try {
            const raw = await sharp(imagePath).extract({
                left, top, width: extractW, height: extractH,
            }).ensureAlpha().raw().toBuffer({ resolveWithObject: true })

            const mask = await generatePolygonMask(
                cell.flat(), extractW, extractH,
                { offsetX: left, offsetY: top }, true   // V1 冰棱描边
            )
            const fragRaw = await sharp(raw.data, {
                raw: { width: extractW, height: extractH, channels: raw.info.channels },
            }).composite([{ input: mask, blend: 'dest-in' }]).raw().toBuffer()

            // 评分必须传 raw 的元信息，否则 sharp 无法识别裸 raw 格式
            const score = await calculateFragmentScore(fragRaw, {
                width: extractW, height: extractH, channels: raw.info.channels,
            })
            const buf = await sharp(fragRaw, {
                raw: { width: extractW, height: extractH, channels: raw.info.channels },
            }).png().toBuffer()

            const scatter = pickScatterPosition(extractW, extractH, width, height, placedScatter)
            placedScatter.push({ x: scatter.x, y: scatter.y, w: extractW, h: extractH })
            fragments.push({
                id: fragments.length,
                rect: { x: left, y: top, w: extractW, h: extractH },
                polygon: cell.flat(),
                buffer: buf,
                score,
                isRevealed: false,
                isPlaced: false,
                randomX: scatter.x,
                randomY: scatter.y,
            })
        } catch { /* 跳过提取失败的碎片 */ }
    }

    if (fragments.length === 0) {
        // 极端兜底：整图一块
        const buf = await sharp(imagePath).png().toBuffer()
        fragments.push({
            id: 0,
            rect: { x: 0, y: 0, w: width, h: height },
            polygon: [0, 0, width, 0, width, height, 0, height],
            buffer: buf, score: 1,
            isRevealed: false, isPlaced: false,
            randomX: 0, randomY: 0,
        })
    }

    // 按分数降序取前 fragmentCount（不再递归、不补矩形）
    fragments.sort((a, b) => b.score - a.score)
    return fragments.slice(0, fragmentCount)
}

// ---------- ★ 渲染碎碎冰当前状态 ----------
export async function renderPuzzleState(fragments, originalWidth, originalHeight) {
    const revealed = fragments.filter(f => f.isRevealed)
    const base = await sharp({
        create: {
            width: originalWidth, height: originalHeight, channels: 4,
            background: { r: 0, g: 0, b: 0, alpha: 1 },
        },
    })
    if (revealed.length === 0) return base.webp({ quality: 85 }).toBuffer()

    const layers = revealed.map(frag => ({
        input: frag.buffer,
        left: Math.round(frag.isPlaced ? frag.rect.x : frag.randomX),
        top: Math.round(frag.isPlaced ? frag.rect.y : frag.randomY),
    }))
    return base.composite(layers).webp({ quality: 85 }).toBuffer()
}

// ---------- V4 裂纹网络 SVG ----------
// 只画游戏碎片边界——这就是碎碎冰真实的裂开结构，与玩法一一对应。
//
// 曾经加过"子裂纹"（每块碎片内部再撒点做局部 Voronoi 细分），最终删除，原因：
//   1. 对玩法零贡献：揭示/归位/计数/判定全部只看主碎片，子裂纹只在 #看答案 时渲染
//   2. 出现时机错：只在游戏已结束的揭晓图出现，玩家此时已不需要任何信息
//   3. 有干扰成本：暗线盖在角色立绘上，反而影响辨认答案
//   4. 随机不稳定：子点用 Math.random()，同一局两次看答案裂纹不一样
// 一个对玩法无职责、还有干扰成本的部件，不该保留。
export function buildCrackSvg(fragments, width, height) {
    let paths = ''
    for (const frag of fragments) {
        const pts = frag.polygon
        if (!pts || pts.length < 6) continue   // 至少 3 个顶点（6 个数字）
        let d = 'M'
        for (let i = 0; i < pts.length; i += 2) {
            d += (i === 0 ? `${pts[i]},${pts[i + 1]}` : ` L${pts[i]},${pts[i + 1]}`)
        }
        paths += `<path d="${d} Z" fill="none" stroke="rgba(255,255,255,0.5)" stroke-width="1.2"/>`
    }
    return `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${paths}</svg>`
}

// ---------- ★ 碎碎冰揭晓合成图（保留不规则形状 + V4 裂纹网络） ----------
export async function renderPuzzleReveal(puzzleState) {
    const { imgPath, fragments, originalWidth, originalHeight } = puzzleState
    const revealed = fragments.filter(f => f.isRevealed)

    // 1) 暗化原图（sharp.modulate 替代逐像素循环）
    let base = await sharp(imgPath)
        .ensureAlpha()
        .modulate({ brightness: 0.3 })
        .webp({ quality: 85 })
        .toBuffer()

    // 2) 叠已揭示碎片（归位到正确位置）
    if (revealed.length > 0) {
        const layers = revealed.map(frag => ({
            input: frag.buffer,
            left: frag.rect.x,
            top: frag.rect.y,
            blend: 'over',
        }))
        base = await sharp(base).composite(layers).webp({ quality: 85 }).toBuffer()
    }

    // 3) V4：递归细分裂纹画在最上层（大块多切、小块少切，与碎片对齐）
    try {
        const crackSvg = buildCrackSvg(fragments, originalWidth, originalHeight)
        base = await sharp(base)
            .composite([{ input: Buffer.from(crackSvg) }])
            .webp({ quality: 85 })
            .toBuffer()
    } catch { /* 裂纹网络失败不影响揭晓 */ }

    return base
}
