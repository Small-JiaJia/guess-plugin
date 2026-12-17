// ============================================================
// 模块：谜面选区核心 (crop-selector)
// 职责：为「猜头像 / 猜头像侧脸 / 猜角色 / 猜角色困难 / 猜角色地狱 / 猜立绘」
//       挑选一个有信息量、且视觉上不与历史区域重复的裁剪位置。
//
// 算法：N2 复杂度 + N1 颜色稀有度 + N6 感知哈希去重
//       避脸策略：优先使用调用方传入的 ONNX 脸框精确避脸（faceBoxes）；
//       无脸框时退回「中等复杂度」启发式——脸/眼睛是最高复杂度区，躲开该带。
// 约束：纯 JS / sharp，零新依赖，不联网、不碰目录布局。
//       全部特征计算在 256×256 缩略图上进行，避免对大立绘逐像素扫描。
//
// 性能：方差与稀有度均用「积分图」一次扫描预计算，之后每个候选窗口 O(1) 查询。
//       dHash 只对最终候选（≤ MAX_HASH_CANDIDATES）计算，避免数百次 JPEG 编码。
// ============================================================

import sharp from 'sharp'

const ANALYSIS_SIZE = 256
const HIST_BITS = 4                    // 每通道 4bit → 4096 bin
const MAX_CANDIDATES = 160              // 候选窗口上限（积分图下 O(1) 查询，可多取）
const MAX_DETAIL_CANDIDATES = 24        // 只对 top-N 候选做真实 JPEG 编码 + dHash，控制耗时
const MIN_DUP_HAMMING = 10              // dHash 汉明距离小于此值视为重复
// 随机候选子集：每局从全图网格点中随机抽一部分打分，
// 避免同一角色每次开局谜面完全相同；比例越低随机性越强、质量略降。
const CANDIDATE_SUBSET_RATIO = 0.6
const CANDIDATE_SUBSET_MIN = 40

// ---------- 打分权重（集中管理，避免散落魔数） ----------
const COMPLEX_TARGET = 0.45             // 目标复杂度分位（中等偏上，躲开脸/背景两极）
const COMPLEX_BAND = 0.55                // 倒U型宽度：|complexity - target| / band
const COMPLEX_WEIGHTS = { variance: 0.6, rarity: 0.4 }
const FINAL_WEIGHTS = {
    info: 0.75,        // avoidFace 时 ; 否则用 0.55
    infoNoAvoid: 0.55,
    rarity: 0.15,
    detailAvoid: 0.25, // avoidFace 时的倒U细节项
    detailPlain: 0.45, // 不避脸时的线性细节项
    novelty: 0.20,
}
const FACE_PENALTY = 3.0                 // 脸框重叠罚分（预筛与终选共用）
const DUP_PENALTY = 0.5                  // 视觉重复罚分

// ---------- 工具：夹紧 ----------
function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v
}

// ---------- min-max 归一化，返回归一化后的数组 ----------
function normalize(values) {
    if (!values.length) return values
    let min = Infinity, max = -Infinity
    for (const v of values) {
        if (v < min) min = v
        if (v > max) max = v
    }
    const range = max - min
    if (range === 0) return values.map(() => 0.5)
    return values.map(v => (v - min) / range)
}

// ---------- 构建二维积分图（尺寸 (w+1)×(h+1)，Float64Array） ----------
function buildIntegral(w, h, valueAt) {
    const W = w + 1
    const sum = new Float64Array(W * (h + 1))
    for (let y = 1; y <= h; y++) {
        let rowSum = 0
        for (let x = 1; x <= w; x++) {
            rowSum += valueAt(x - 1, y - 1)
            sum[y * W + x] = sum[(y - 1) * W + x] + rowSum
        }
    }
    return { sum, W }
}

// ---------- 查询积分图矩形区域和 O(1) ----------
function rectSum(integral, x, y, w, h) {
    const { sum, W } = integral
    const x2 = x + w, y2 = y + h
    return sum[y2 * W + x2] - sum[y * W + x2] - sum[y2 * W + x] + sum[y * W + x]
}

// ---------- N6：64bit dHash ----------
export async function perceptualHash(buffer, rawMeta = null) {
    const input = rawMeta ? sharp(buffer, { raw: rawMeta }) : sharp(buffer)
    const { data } = await input
        .resize(9, 8, { fit: 'fill' })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true })
    let hash = 0n
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            const left = data[y * 9 + x]
            const right = data[y * 9 + x + 1]
            hash = (hash << 1n) | (left > right ? 1n : 0n)
        }
    }
    return hash
}

function hammingDistance(a, b) {
    let x = a ^ b, n = 0
    while (x) { n++; x &= x - 1n }
    return n
}

// ---------- 主函数：挑选裁剪区域 ----------
/**
 * @param {object} opts
 * @param {string} opts.filePath            原图路径
 * @param {number} opts.side                裁剪边长（原图像素）
 * @param {number} opts.imageWidth          原图宽
 * @param {number} opts.imageHeight         原图高
 * @param {Array<{left,top,width,height}>} [opts.shownBounds] 已展示区域
 * @param {boolean} [opts.edgeInset]        是否避开四角（立绘用）
 * @param {number} [opts.avoidFace=0]       避脸强度 0~1（0=不避，1=强力避开脸部）
 * @param {number} [opts.avoidCenter=0]      避中心强度 0~1（头像特写用：脸居中，强制选边缘）
 * @param {Array<{cx,cy,w,h,conf}>} [opts.faceBoxes] ONNX 检出的归一化脸框；提供时精确避脸
 * @returns {Promise<{x:number,y:number,score:number,detail:object}|null>}
 *          异常或无可时候选返回 null，由调用方回退随机策略。
 */
export async function selectCropRegion(opts) {
    const {
        filePath, side, imageWidth: w, imageHeight: h,
        shownBounds = [], edgeInset = false,
        avoidFace = 0, avoidCenter = 0,
        faceBoxes = [],
    } = opts
    if (!filePath || !w || !h || !side) return null

    try {
        // ---------- 1) 降采样缩略图 ----------
        const small = await sharp(filePath)
            .resize(ANALYSIS_SIZE, ANALYSIS_SIZE, { fit: 'fill' })
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true })
        const raw = small.data
        const sw = small.info.width
        const sh = small.info.height
        const ch = small.info.channels
        if (!sw || !sh || !ch) return null

        const scaleX = w / sw
        const scaleY = h / sh
        const winW = Math.max(4, Math.round(side / scaleX))
        const winH = Math.max(4, Math.round(side / scaleY))

        if (winW >= sw || winH >= sh) {
            return {
                x: Math.floor(Math.random() * Math.max(1, w - side)),
                y: Math.floor(Math.random() * Math.max(1, h - side)),
                score: 0, detail: { fallback: 'whole-image' },
            }
        }

        // ---------- 2) 一次性扫描：构建方差图与稀有度的积分图 ----------
        // N1 全局直方图
        const hist = new Float64Array(1 << (HIST_BITS * 3))
        const shift = 8 - HIST_BITS
        const pixels = sw * sh
        for (let p = 0; p < pixels; p++) {
            const i = p * ch
            const a = ch >= 4 ? raw[i + 3] : 255
            if (a < 128) continue
            const r = raw[i] >> shift, g = raw[i + 1] >> shift, b = raw[i + 2] >> shift
            hist[(r << (HIST_BITS * 2)) | (g << HIST_BITS) | b]++
        }
        let total = 0
        for (let i = 0; i < hist.length; i++) total += hist[i]
        if (total === 0) return null

        // 局部方差（3×3 邻域亮度方差）近似 N2 复杂度；同时算稀有度自信息
        const lum = new Float64Array(pixels)
        const rareMap = new Float64Array(pixels)
        for (let p = 0; p < pixels; p++) {
            const i = p * ch
            const a = ch >= 4 ? raw[i + 3] : 255
            const r = raw[i], g = raw[i + 1], b = raw[i + 2]
            lum[p] = (0.299 * r + 0.587 * g + 0.114 * b) / 255
            if (a >= 128) {
                const bin = ((r >> shift) << (HIST_BITS * 2)) | ((g >> shift) << HIST_BITS) | (b >> shift)
                const freq = (hist[bin] || 0) / total || 1 / total
                rareMap[p] = -Math.log(freq)
            } else {
                rareMap[p] = 0
            }
        }
        // 亮度平方图（用于窗口方差 = E[x²] - E[x]²）
        const lumSq = new Float64Array(pixels)
        for (let p = 0; p < pixels; p++) lumSq[p] = lum[p] * lum[p]

        const integralLum = buildIntegral(sw, sh, (x, y) => lum[y * sw + x])
        const integralLumSq = buildIntegral(sw, sh, (x, y) => lumSq[y * sw + x])
        const integralRare = buildIntegral(sw, sh, (x, y) => rareMap[y * sw + x])

        // ---------- 3) 历史区域 dHash（N6） ----------
        const shownHashes = []
        for (const b of shownBounds) {
            try {
                const buf = await sharp(filePath)
                    .extract({
                        left: clamp(Math.round(b.left), 0, w - 1),
                        top: clamp(Math.round(b.top), 0, h - 1),
                        width: clamp(Math.round(b.width), 1, w),
                        height: clamp(Math.round(b.height), 1, h),
                    })
                    .resize(ANALYSIS_SIZE, ANALYSIS_SIZE, { fit: 'fill' })
                    .png().toBuffer()
                shownHashes.push(await perceptualHash(buf))
            } catch { /* 单块失败忽略 */ }
        }

        // ---------- 4) 候选窗口生成 + O(1) 评分 ----------
        const maxX = sw - winW
        const maxY = sh - winH
        const stepX = Math.max(4, Math.round(maxX / 14))
        const stepY = Math.max(4, Math.round(maxY / 14))
        const xs = [], ys = []
        for (let x = 0; x <= maxX; x += stepX) xs.push(x)
        if (xs[xs.length - 1] !== maxX) xs.push(maxX)
        for (let y = 0; y <= maxY; y += stepY) ys.push(y)
        if (ys[ys.length - 1] !== maxY) ys.push(maxY)

        const rawCandidates = []
        for (const sx of xs) {
            for (const sy of ys) {
                if (edgeInset) {
                    const cx = sx + winW / 2, cy = sy + winH / 2
                    const margin = 0.15
                    const inCorner =
                        (cx < sw * margin && cy < sh * margin) ||
                        (cx > sw * (1 - margin) && cy < sh * margin) ||
                        (cx < sw * margin && cy > sh * (1 - margin)) ||
                        (cx > sw * (1 - margin) && cy > sh * (1 - margin))
                    if (inCorner) continue
                }
                const left = sx * scaleX, top = sy * scaleY
                let overlap = false
                for (const b of shownBounds) {
                    if (left < b.left + b.width && left + side > b.left &&
                        top < b.top + b.height && top + side > b.top) {
                        overlap = true; break
                    }
                }
                if (overlap) continue

                const area = winW * winH
                const meanL = rectSum(integralLum, sx, sy, winW, winH) / area
                const meanL2 = rectSum(integralLumSq, sx, sy, winW, winH) / area
                const variance = Math.max(0, meanL2 - meanL * meanL) // N2 复杂度代理
                const rarity = rectSum(integralRare, sx, sy, winW, winH) / area // N1
                rawCandidates.push({ sx, sy, variance, rarity })
            }
        }
        if (!rawCandidates.length) return null

        // 随机候选子集：先随机抽一部分网格点（每局不同），再从中取 top-N。
        // 这样同一张图的初始谜面不再固定，但仍在高质量候选里选最优。
        let candidates = rawCandidates
        const subsetSize = Math.max(CANDIDATE_SUBSET_MIN,
            Math.round(rawCandidates.length * CANDIDATE_SUBSET_RATIO))
        if (rawCandidates.length > subsetSize) {
            // Fisher-Yates 洗牌后取前 subsetSize 个
            const pool = [...rawCandidates]
            for (let i = pool.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1))
                ;[pool[i], pool[j]] = [pool[j], pool[i]]
            }
            candidates = pool.slice(0, subsetSize)
        }
        if (candidates.length > MAX_CANDIDATES) {
            const stride = candidates.length / MAX_CANDIDATES
            candidates = Array.from({ length: MAX_CANDIDATES }, (_, i) => candidates[Math.floor(i * stride)])
        }

        // ---------- 5) 归一化方差与稀有度，预打分 ----------
        const varN = normalize(candidates.map(c => c.variance))
        const rareN = normalize(candidates.map(c => c.rarity))
        // 核心洞察：脸/眼睛是整图「细节复杂度」最高的地方。若继续最大化信息量，
        // 算法必然每次都挑脸。改为追求「中等复杂度」：偏离最高复杂度带（躲脸），
        // 同时偏离最低复杂度带（躲纯背景）。用倒U型函数：|x - target| 越小分越高。
        // ★ ONNX 精确避脸：把归一化脸框换算到分析空间(sw×sh)，预算每个候选的重叠度。
        //   有脸框时，这是最强约束——直接压低重叠候选分数，绝不裁到脸。
        const faceRects = faceBoxes.map(f => ({
            x: f.cx * sw - (f.w * sw) / 2,
            y: f.cy * sh - (f.h * sh) / 2,
            w: f.w * sw, h: f.h * sh,
        }))
        const faceOverlapOf = c => {
            if (!faceRects.length) return 0
            let max = 0
            for (const f of faceRects) {
                const ix = Math.max(0, Math.min(c.sx + winW, f.x + f.w) - Math.max(c.sx, f.x))
                const iy = Math.max(0, Math.min(c.sy + winH, f.y + f.h) - Math.max(c.sy, f.y))
                const inter = ix * iy
                const union = winW * winH + f.w * f.h - inter
                if (union > 0) max = Math.max(max, inter / union)
            }
            return max
        }

        const prelim = candidates.map((c, i) => {
            const complexity = varN[i] * COMPLEX_WEIGHTS.variance + rareN[i] * COMPLEX_WEIGHTS.rarity
            // avoidFace=1 时用倒U型（躲最高复杂度=躲脸）；=0 时保持单调递增
            const infoScore = avoidFace > 0
                ? 1 - Math.abs(complexity - COMPLEX_TARGET) / COMPLEX_BAND
                : complexity
            // 避中心：脸居中时，候选越靠近图中心惩罚越重，强制选边缘（头发/装饰/衣领）
            const ccx = (c.sx + winW / 2) / sw, ccy = (c.sy + winH / 2) / sh
            const distToCenter = Math.sqrt((ccx - 0.5) ** 2 + (ccy - 0.5) ** 2) / 0.707
            const centerPenalty = avoidCenter * Math.max(0, 1 - distToCenter / 0.75)
            const faceOverlap = faceOverlapOf(c)
            // 脸框重叠硬惩罚：只算一次，预筛与终选共用（避免两处系数漂移）
            const facePenalty = faceRects.length ? faceOverlap * FACE_PENALTY : 0
            return {
                ...c,
                preScore: infoScore - centerPenalty - facePenalty,
                varNorm: varN[i], rarityNorm: rareN[i],
                complexity, infoScore, centerPenalty, faceOverlap, facePenalty,
            }
        })
        prelim.sort((a, b) => b.preScore - a.preScore)

        // ---------- 6) 只对 top-N 做真实 JPEG 编码（N2）+ dHash 去重（N6）并定最终分 ----------
        const top = prelim.slice(0, MAX_DETAIL_CANDIDATES)
        const detailValues = []
        for (const c of top) {
            const sub = Buffer.allocUnsafe(winW * winH * ch)
            for (let dy = 0; dy < winH; dy++) {
                const src = ((c.sy + dy) * sw + c.sx) * ch
                sub.set(raw.subarray(src, src + winW * ch), dy * winW * ch)
            }
            let detail = 0
            try {
                const jpeg = await sharp(sub, { raw: { width: winW, height: winH, channels: ch } })
                    .jpeg({ quality: 80 })
                    .toBuffer({ resolveWithObject: true })
                detail = jpeg.info.size / (winW * winH) // N2 压缩率复杂度
            } catch { /* ignore */ }
            c.detailBuffer = sub
            c.detail = detail
            detailValues.push(detail)
        }
        const detailN = normalize(detailValues)
        top.forEach((c, i) => { c.detailNorm = detailN[i] })

        let best = null, bestScore = -Infinity
        for (let i = 0; i < top.length; i++) {
            const c = top[i]
            let novelty = 1
            if (shownHashes.length) {
                let hash = 0n
                try { hash = await perceptualHash(c.detailBuffer, { width: winW, height: winH, channels: ch }) } catch { /* ignore */ }
                if (hash) {
                    let minDist = 64
                    for (const h of shownHashes) {
                        const d = hammingDistance(hash, h)
                        if (d < minDist) minDist = d
                    }
                    novelty = minDist / 64
                }
            }
            const dupPenalty = shownHashes.length && novelty * 64 < MIN_DUP_HAMMING ? DUP_PENALTY : 0
            // 最终分：信息分 + 稀有度 + 细节 + 去重，减去中心/脸框惩罚（脸惩罚复用候选上的值）
            // avoidFace>0 时不再奖励高 detailNorm（否则又把脸选回来）
            const detailTerm = avoidFace > 0
                ? (1 - Math.abs(c.detailNorm - COMPLEX_TARGET) / COMPLEX_BAND) * FINAL_WEIGHTS.detailAvoid
                : c.detailNorm * FINAL_WEIGHTS.detailPlain
            const score = c.infoScore * (avoidFace > 0 ? FINAL_WEIGHTS.info : FINAL_WEIGHTS.infoNoAvoid)
                + c.rarityNorm * FINAL_WEIGHTS.rarity + detailTerm + novelty * FINAL_WEIGHTS.novelty
                - dupPenalty - (c.centerPenalty || 0) - (c.facePenalty || 0)
            if (score > bestScore) { bestScore = score; best = { ...c, novelty } }
        }

        return {
            x: clamp(Math.round(best.sx * scaleX), 0, Math.max(0, w - side)),
            y: clamp(Math.round(best.sy * scaleY), 0, Math.max(0, h - side)),
            score: bestScore,
            detail: {
                variance: best.variance,
                rarity: best.rarity,
                jpegDetail: best.detail,
                novelty: best.novelty,
                candidates: candidates.length,
            },
        }
    } catch (err) {
        globalThis.logger?.warn?.('[crop-selector] 选区失败，回退随机', err?.message)
        return null
    }
}

export default { selectCropRegion, perceptualHash }
