// ============================================================
// 模块：生日贺图选区核心 (birthday-crop)
// 职责：为 #猜生日贺图 挑选「有辨识度、避开 logo、彼此不重复」的裁剪区域。
//
// 一期算法（纯 JS / sharp，零新依赖、零下载）：
//   G1 前景-背景分离    —— 高频色簇=背景，排除画框/纯背景
//   G4 代表色锚点       —— 高频高饱和色簇=角色标志色
//   G6 logo 规避        —— 路径 A 模板匹配（原神 logo）+ 路径 C 启发式（角落小块）
//   G5 组合线索指纹     —— 结构 dHash + 配色直方图 + 前景占比，提示时贪心最大化差异
//
// 与 tests/birthday-bench.test.js 的裁判同构：指纹与距离定义保持一致，
// 这样「选择的多样性」与「评测的多样性」是同一把尺子。
//
// 隔离：本模块只被 birthday 分支调用；不 import crop-selector / face-detector /
//       image-puzzle / shadow 等其它玩法模块，不碰目录布局，不联网。
// 降级：任何异常都回退随机位置，绝不中断游戏。
// ============================================================

import fs from 'fs'
import path from 'path'
import sharp from 'sharp'
import { PLUGIN_ROOT } from '../shared/paths.js'
import { generateSaliency, isSaliencyAvailable, clearSaliencyCache } from './u2net-saliency.js'

const ANALYSIS = 256              // 分析图边长
const QBITS = 4                   // 每通道 4bit → 4096 bin
const SHIFT = 8 - QBITS
const GRID_DIV = 16               // 候选网格：短边方向约 16 格（更密，保证去重后仍有足够候选）
const JITTER = 2                  // 每格抖动像素（分析图空间）
const DUP_MIN = 10                // dHash 汉明 < 10 视为重复（仅用于日志/兜底）

// logo 模板默认路径（资源缺失时自动降级到路径 C 启发式）
const LOGO_TEMPLATE = path.join(PLUGIN_ROOT, 'resources', 'birthday', 'logo-template.png')

// ------------------------------------------------------------
// 通用工具
// ------------------------------------------------------------
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const qbin = v => v >> SHIFT
const packBin = (r, g, b) => (qbin(r) << (QBITS * 2)) | (qbin(g) << QBITS) | qbin(b)

function iou(a, b) {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
    const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
    const inter = ix * iy
    const union = a.w * a.h + b.w * b.h - inter
    return union > 0 ? inter / union : 0
}

function hamming(a, b) {
    let x = a ^ b, n = 0
    while (x) { n++; x &= x - 1n }
    return n
}

/** 前景判定：有 u2netp 掩膜用它，否则退回「不在背景色簇」的一期启发式 */
function isForeground(analysis, p) {
    if (analysis.fgMask) return analysis.fgMask[p] === 1
    return !analysis.bgBins.has(analysis.cellKey[p])
}

// ------------------------------------------------------------
// dHash（与评测脚本同构）：rect 为分析图坐标
// ------------------------------------------------------------
function dHash(rect, analysis) {
    const { data, ch } = analysis
    let hash = 0n
    for (let gy = 0; gy < 8; gy++) {
        for (let gx = 0; gx < 8; gx++) {
            const sample = (sx, sy) => {
                const px = clamp(Math.round(rect.x + (sx / 8) * rect.w), 0, ANALYSIS - 1)
                const py = clamp(Math.round(rect.y + (sy / 8) * rect.h), 0, ANALYSIS - 1)
                const idx = (py * ANALYSIS + px) * ch
                return data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114
            }
            hash = (hash << 1n) | (sample(gx, gy) > sample(gx + 1, gy) ? 1n : 0n)
        }
    }
    return hash
}

// ------------------------------------------------------------
// 公开：线索指纹与距离（G5，与评测同构）
// ------------------------------------------------------------
export async function clueFingerprint(rect, analysis) {
    const hash = dHash(rect, analysis)
    const color = new Array(12).fill(0)
    const { data, ch } = analysis
    let total = 0
    let rep = 0
    const x0 = clamp(Math.floor(rect.x), 0, ANALYSIS)
    const x1 = clamp(Math.ceil(rect.x + rect.w), 0, ANALYSIS)
    const y0 = clamp(Math.floor(rect.y), 0, ANALYSIS)
    const y1 = clamp(Math.ceil(rect.y + rect.h), 0, ANALYSIS)
    for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
            const p = y * ANALYSIS + x
            const i = p * ch
            total++
            if (isForeground(analysis, p)) rep++
            // 配色直方图：4bit/通道压到 12 bin（色相近似用 R/G/B 主通道索引）
            const r = data[i] >> 6, g = data[i + 1] >> 6, b = data[i + 2] >> 6
            const mx = Math.max(r, g, b)
            let bin
            if (mx === 0) bin = 0
            else if (mx === r) bin = 1 + g
            else if (mx === g) bin = 5 + b
            else bin = 9 + r
            color[clamp(bin, 0, 11)]++
        }
    }
    if (total > 0) for (let i = 0; i < color.length; i++) color[i] /= total
    return { hash, color, fgRatio: total ? rep / total : 0 }
}

export function clueDistance(a, b) {
    const h = Number(hamming(a.hash, b.hash)) / 64
    let c = 0
    for (let i = 0; i < 12; i++) c += Math.abs((a.color?.[i] || 0) - (b.color?.[i] || 0))
    c = Math.min(1, c / 2)          // L1 距离 0~2 → 0~1
    const f = Math.abs((a.fgRatio || 0) - (b.fgRatio || 0))
    return 0.4 * h + 0.4 * c + 0.2 * f
}

// ------------------------------------------------------------
// G6：logo / 印章规避
//   路径 A：模板匹配（原神 logo，位置固定在四角）
//   路径 C：启发式（高对比 + 小面积 + 位于角落 + 与背景不同）
// ------------------------------------------------------------
let _logoTemplate = undefined    // undefined=未加载, null=不存在

async function getLogoTemplates() {
    if (_logoTemplate !== undefined) return _logoTemplate
    try {
        if (!fs.existsSync(LOGO_TEMPLATE)) { _logoTemplate = null; return null }
        const { data, info } = await sharp(LOGO_TEMPLATE)
            .resize(48, 32, { fit: 'fill' }).greyscale().raw()
            .toBuffer({ resolveWithObject: true })
        _logoTemplate = { data, w: info.width, h: info.height }
    } catch {
        _logoTemplate = null
    }
    return _logoTemplate
}

/** 归一化互相关（灰度），返回 0~1，越高越像 */
function ncc(a, aw, ah, b, bw, bh) {
    if (!a || !b || a.length !== aw * ah || b.length !== bw * bh) return 0
    const n = Math.min(a.length, b.length)
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0
    for (let i = 0; i < n; i++) {
        sa += a[i]; sb += b[i]; saa += a[i] * a[i]; sbb += b[i] * b[i]; sab += a[i] * b[i]
    }
    const va = saa - sa * sa / n, vb = sbb - sb * sb / n
    if (va <= 0 || vb <= 0) return 0
    return (sab - sa * sb / n) / Math.sqrt(va * vb)
}

export async function detectWatermarkRects(analysis) {
    const rects = []
    const { data, ch } = analysis

    // ---- 路径 A：模板匹配，在四个角落"区域"内滑窗（logo 位置不固定在角点） ----
    const tpl = await getLogoTemplates()
    if (tpl) {
        const tw = tpl.w, th = tpl.h
        // 每个角落搜索区：约 1/4 画面，步长 2 加速
        const zones = [
            { x0: 0, y0: 0, x1: ANALYSIS >> 1, y1: ANALYSIS >> 1 },             // 左上
            { x0: ANALYSIS >> 1, y0: 0, x1: ANALYSIS, y1: ANALYSIS >> 1 },     // 右上
            { x0: 0, y0: ANALYSIS >> 1, x1: ANALYSIS >> 1, y1: ANALYSIS },     // 左下
            { x0: ANALYSIS >> 1, y0: ANALYSIS >> 1, x1: ANALYSIS, y1: ANALYSIS }, // 右下
        ]
        for (const zone of zones) {
            let best = -1, bx = 0, by = 0
            const maxX = zone.x1 - tw, maxY = zone.y1 - th
            for (let y = zone.y0; y <= maxY; y += 2) {
                for (let x = zone.x0; x <= maxX; x += 2) {
                    const patch = new Uint8Array(tw * th)
                    for (let j = 0; j < th; j++) {
                        for (let i = 0; i < tw; i++) {
                            const idx = ((y + j) * ANALYSIS + (x + i)) * ch
                            patch[j * tw + i] = data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114
                        }
                    }
                    const score = ncc(tpl.data, tw, th, patch, tw, th)
                    if (score > best) { best = score; bx = x; by = y }
                }
            }
            if (best > 0.80) {
                // 稍作外扩，覆盖整个 logo
                rects.push({ x: clamp(bx - 2, 0, ANALYSIS), y: clamp(by - 2, 0, ANALYSIS),
                    w: tw + 4, h: th + 4, kind: 'logo', conf: best })
            }
        }
    }

    // ---- 路径 C：启发式找角落印章/装饰字 ----
    // 只用"亮度方差"判结构，不再用前景占比（深色字会让背景反被判前景，fg 高不代表主体）
    const block = 24
    const cornerBlocks = [
        { x: 0, y: 0 }, { x: ANALYSIS - block, y: 0 },
        { x: 0, y: ANALYSIS - block }, { x: ANALYSIS - block, y: ANALYSIS - block },
    ]
    for (const c of cornerBlocks) {
        // 已被路径 A 命中的角落跳过，避免重复
        if (rects.some(r => iou(r, { x: c.x, y: c.y, w: block, h: block }) > 0.3)) continue
        let sum = 0, sum2 = 0, cnt = 0, repHit = 0
        for (let y = c.y; y < c.y + block; y++) {
            for (let x = c.x; x < c.x + block; x++) {
                const i = (y * ANALYSIS + x) * ch
                const lum = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) / 255
                sum += lum; sum2 += lum * lum; cnt++
                if (analysis.repBins.includes(analysis.cellKey[y * ANALYSIS + x])) repHit++
            }
        }
        const mean = sum / cnt
        const std = Math.sqrt(Math.max(0, sum2 / cnt - mean * mean))
        // 是否"非主体角落"：一期用低代表色占比；二期有 saliency 时改用低显著值（更准）。
        const nonSubject = analysis.saliency
            ? (() => {
                let s = 0
                for (let y = c.y; y < c.y + block; y++) {
                    for (let x = c.x; x < c.x + block; x++) s += analysis.saliency[y * ANALYSIS + x]
                }
                return s / cnt < 0.35     // 角落平均显著值低 → 不是主体 → 可能是印章/水印
            })()
            : repHit / cnt < 0.08
        // 高对比(std) + 非主体 → 判印章/装饰字；缺模型时行为与一期完全一致。
        if (std > 0.22 && nonSubject) {
            rects.push({ x: c.x, y: c.y, w: block, h: block, kind: 'stamp' })
        }
    }
    return rects
}

// ------------------------------------------------------------
// G1 + G4：分析图构建（每图一次，mtime 缓存）
// ------------------------------------------------------------
const _cache = new Map()   // filePath -> { mtime, side, analysis }

export async function analyzeBirthdayImage(filePath, side) {
    if (!filePath || !fs.existsSync(filePath)) throw new Error(`贺图不存在: ${filePath}`)
    const mtime = fs.statSync(filePath).mtimeMs
    const key = filePath
    const hit = _cache.get(key)
    if (hit && hit.mtime === mtime && hit.side === side) return hit.analysis

    const { data, info } = await sharp(filePath)
        .resize(ANALYSIS, ANALYSIS, { fit: 'fill' })
        .ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const ch = info.channels
    const pixels = ANALYSIS * ANALYSIS
    const cellKey = new Int32Array(pixels)
    const hist = new Map()

    for (let p = 0; p < pixels; p++) {
        const i = p * ch
        if (data[i + 3] < 128) { cellKey[p] = -1; continue }
        const bin = packBin(data[i], data[i + 1], data[i + 2])
        cellKey[p] = bin
        hist.set(bin, (hist.get(bin) || 0) + 1)
    }

    // G1：背景色簇 = 频率 top-4；前景 = 不落在背景簇的像素
    const bgBins = new Set([...hist.entries()]
        .sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k]) => k))
    // G4：代表色簇 = 高频且高饱和 top-3
    const repBins = [...hist.entries()]
        .filter(([k]) => {
            const r = (k >> (QBITS * 2)) & 15, g = (k >> QBITS) & 15, b = k & 15
            const mx = Math.max(r, g, b), mn = Math.min(r, g, b)
            return mx >= 6 && (mx - mn) / mx >= 0.35
        })
        .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => k)

    const analysis = { size: ANALYSIS, data, ch, cellKey, bgBins, repBins, side }

    // 二期 G1b：尝试 u2netp 显著图增强主体分离；模型不可用/失败自动降级到一期纯 JS。
    // saliency 与 analysis 同为 256×256，坐标天然对齐（generateSaliency 已做等比 padding 适配）。
    analysis.saliency = null
    analysis.fgMask = null
    if (isSaliencyAvailable()) {
        // ★ 必须传原图尺寸（不能用 info —— 那是 resize 后的 256×256），
        //   否则非方图的 letterbox padding 会算错，显著图与原图错位。
        const origMeta = await sharp(filePath).metadata()
        const sal = await generateSaliency(filePath, ANALYSIS, { width: origMeta.width, height: origMeta.height })
        if (sal && sal.size === ANALYSIS) {
            analysis.saliency = sal.data
            // 前景掩膜：显著概率 > 0.5 视为前景（模型版），供 G1/G6 复用
            const mask = new Uint8Array(pixels)
            for (let p = 0; p < pixels; p++) mask[p] = sal.data[p] > 0.5 ? 1 : 0
            analysis.fgMask = mask
        }
    }

    analysis.logoRects = await detectWatermarkRects(analysis)

    _cache.set(key, { mtime, side, analysis })
    return analysis
}

/** 清空分析缓存（测试/资源更新用） */
export function clearBirthdayCache() {
    _cache.clear()
    _logoTemplate = undefined
    clearSaliencyCache()
}

// ------------------------------------------------------------
// 主函数：选一块谜面区域
// ------------------------------------------------------------
export async function selectBirthdayRegion(ctx) {
    const { filePath, width: w, height: h, side, shownBounds = [] } = ctx
    try {
        const analysis = await analyzeBirthdayImage(filePath, side)
        // 分析图是 fit:'fill' 拉伸到 256×256 的方形，x/y 各自独立缩放。
        // 非正方形贺图（如可莉 4320×3600）必须分别换算，否则裁剪位置会整体错位。
        const scaleX = ANALYSIS / w, scaleY = ANALYSIS / h
        const winX = Math.max(4, Math.round(side * scaleX))
        const winY = Math.max(4, Math.round(side * scaleY))
        const maxX = ANALYSIS - winX, maxY = ANALYSIS - winY
        if (maxX < 0 || maxY < 0) throw new Error('裁剪边长超过分析图')

        // 历史指纹（G5）：换算到分析图坐标（矩形）
        const historyFP = []
        for (const b of shownBounds) {
            historyFP.push(await clueFingerprint({
                x: b.left * scaleX, y: b.top * scaleY,
                w: (b.width ?? b.side) * scaleX, h: (b.height ?? b.side) * scaleY,
            }, analysis))
        }

        // 候选：全图抖动网格
        const step = Math.max(4, Math.round(maxX / GRID_DIV))
        const stepY = Math.max(4, Math.round(maxY / GRID_DIV))
        let best = null, bestScore = -Infinity, bestDetail = null
        // 兜底：即使所有候选都过不了去重阈值，也记住 minDist 最大的那个，绝不退回随机（随机会重复）
        let relaxedBest = null, relaxedMinDist = -1, relaxedDetail = null

        for (let gx = 0; gx <= maxX; gx += step) {
            for (let gy = 0; gy <= maxY; gy += stepY) {
                const x = clamp(gx + Math.round((Math.random() - 0.5) * JITTER * 2), 0, maxX)
                const y = clamp(gy + Math.round((Math.random() - 0.5) * JITTER * 2), 0, maxY)
                const rect = { x, y, w: winX, h: winY }

                // G6 硬约束：与 logo/印章重叠直接淘汰
                let blocked = false
                for (const lr of analysis.logoRects) {
                    if (iou(rect, lr) > 0.1) { blocked = true; break }
                }
                if (blocked) continue
                // 与已展示区重叠：几何 IoU > 0.85 硬淘汰（只挡几乎完全重合），其余软惩罚
                const rx = x / scaleX, ry = y / scaleY   // 反算回原图坐标
                let overlapPenalty = 0
                let tooOverlap = false
                for (const b of shownBounds) {
                    if (rx < b.left + b.width && rx + side > b.left &&
                        ry < b.top + b.height && ry + side > b.top) {
                        const ix = Math.max(0, Math.min(rx + side, b.left + b.width) - Math.max(rx, b.left))
                        const iy = Math.max(0, Math.min(ry + side, b.top + b.height) - Math.max(ry, b.top))
                        const ratio = (ix * iy) / (side * side)   // 0~1，重叠比例
                        if (ratio > 0.85) { tooOverlap = true; break }
                        overlapPenalty += ratio * 0.5
                    }
                }

                // G1 前景占比 + G4 代表色占比
                let fg = 0, rep = 0, total = 0
                const x1 = x + winX, y1 = y + winY
                for (let py = y; py < y1; py++) {
                    for (let px = x; px < x1; px++) {
                        const p = py * ANALYSIS + px
                        total++
                        if (isForeground(analysis, p)) fg++
                        if (analysis.repBins.includes(analysis.cellKey[p])) rep++
                    }
                }
                if (!total) continue
                const fgRatio = fg / total, repRatio = rep / total

                let score
                if (historyFP.length === 0) {
                    // 首块：主体 + 代表色 + 线索丰富度
                    const fp = await clueFingerprint(rect, analysis)
                    const richness = fp.color.filter(v => v > 0.02).length / 12
                    score = 0.45 * fgRatio + 0.35 * repRatio + 0.20 * richness - 0.5 * overlapPenalty
                    bestDetail = { phase: 'first', fgRatio, repRatio, richness }
                } else {
                    // 提示轮转：多样性优先（与评测同构）
                    const fp = await clueFingerprint(rect, analysis)
                    let minDist = 1
                    for (const hfp of historyFP) minDist = Math.min(minDist, clueDistance(fp, hfp))
                    // 几何重叠的块既不做主选、也不做兜底（避免选回同一位置）
                    if (tooOverlap) continue
                    // 兜底候选：记录 minDist 最大的，供去重阈值全失败时使用（已排除几何重叠）
                    if (minDist > relaxedMinDist) {
                        relaxedMinDist = minDist
                        relaxedBest = { x: clamp(Math.round(rx), 0, w - side), y: clamp(Math.round(ry), 0, h - side), side }
                        relaxedDetail = { phase: 'hint-relaxed', fgRatio, repRatio, minDist }
                    }
                    // 硬去重：与任一历史线索几乎相同的候选跳过主选择
                    if (minDist < 0.15) continue
                    score = 0.4 * (0.45 * fgRatio + 0.35 * repRatio) + 0.6 * minDist - 0.5 * overlapPenalty
                    bestDetail = { phase: 'hint', fgRatio, repRatio, minDist }
                }
                if (score > bestScore) {
                    bestScore = score
                    best = { x: clamp(Math.round(rx), 0, w - side), y: clamp(Math.round(ry), 0, h - side), side }
                }
            }
        }
        if (!best && relaxedBest) {
            // 所有候选都没过去重阈值：用差异最大的那个（仍可能重复但优于随机重抽）
            return { ...relaxedBest, score: relaxedMinDist, detail: relaxedDetail }
        }
        if (!best) {
            throw new Error(`无可时候选(w=${w},h=${h},side=${side},win=${winX}x${winY},max=${maxX},${maxY},logo=${analysis.logoRects.length},hist=${historyFP.length})`)
        }
        return { ...best, score: bestScore, detail: bestDetail }
    } catch (err) {
        globalThis.logger?.warn?.('[生日选区] 失败，回退随机位置：' + err.message)
        // 兜底也要避开 logo：在有限次尝试里找一块不与水印重叠的位置
        let fx = 0, fy = 0
        try {
            const analysis = await analyzeBirthdayImage(filePath, side)
            const sx = ANALYSIS / w, sy = ANALYSIS / h
            const wr = Math.max(4, Math.round(side * sx)), hr = Math.max(4, Math.round(side * sy))
            const iouFn = (a, b) => {
                const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
                const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
                const i = ix * iy
                return i / (a.w * a.h + b.w * b.h - i || 1)
            }
            for (let t = 0; t < 60; t++) {
                fx = Math.round(Math.random() * Math.max(0, w - side))
                fy = Math.round(Math.random() * Math.max(0, h - side))
                const r = { x: fx * sx, y: fy * sy, w: wr, h: hr }
                const hit = (analysis.logoRects || []).some(lr => iouFn(r, lr) > 0.1)
                if (!hit) break
            }
        } catch { /* 极端情况直接用随机 */ }
        return {
            x: fx, y: fy, side, score: 0, detail: { fallback: true },
        }
    }
}

export default {
    analyzeBirthdayImage, selectBirthdayRegion, clueFingerprint,
    clueDistance, detectWatermarkRects, clearBirthdayCache,
}
