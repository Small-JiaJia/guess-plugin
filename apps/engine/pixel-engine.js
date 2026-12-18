// ============================================================
// 模块：像素猜角色 · 图像引擎
// 路径：./plugins/guess-plugin/apps/engine/pixel-engine.js
// 职责：纯图像算法——按原图比例生成矩形像素帧、预计算各档、揭晓原图。
//
// 设计要点（2026-12 定稿）：
//   - 图源：固定 splash 全身立绘，不裁切、不换图源，任何构图稳定；
//   - 输出：保持原图宽高比的矩形，不压扁、不留白边、占满画面；
//   - 网格：按"短边块数"递进，长边按原图比例自动换算；
//   - 预计算：开局一次算好所有档位 buffer，#提示 只取不重算。
// ============================================================

import sharp from 'sharp'

// 分辨率阶梯：短边块数（局部 const，不导出给命令层直接依赖）
const PIXEL_STAGES = [4, 5, 6, 8, 12, 16, 24]

// 输出长边边长（短边按比例缩放）
const OUTPUT_LONG_SIDE = 400

// 背景色：与原版一致的白底（透明区填白）
const BG_COLOR = '#ffffff'

/**
 * 按原图宽高比，把"短边块数"换算成实际的网格 (宽块数 × 高块数)。
 * 例：短边 8 块，原图 2047×817（2.5:1）→ 20×8 网格。
 * @param {number} shortSide - 短边块数
 * @param {number} aspect - 原图宽高比 (width / height)
 * @returns {{gw: number, gh: number}}
 */
export function computeGrid(shortSide, aspect) {
    let gw, gh
    if (aspect >= 1) {
        gw = Math.round(shortSide * aspect)
        gh = shortSide
    } else {
        gw = shortSide
        gh = Math.round(shortSide / aspect)
    }
    return { gw: Math.max(1, gw), gh: Math.max(1, gh) }
}

/**
 * 生成单个分辨率档位的像素帧（保持原图比例、矩形输出）。
 * 原理：
 *   1. flatten 白底 → 按原图比例缩到 gw×gh（nearest）；
 *   2. 等比放大到"长边 = longSide"的矩形（nearest，方块边缘锐利）；
 *   始终不使用 lanczos，避免平滑过渡成"处理过的原图"。
 * @param {string} imagePath - 原图路径
 * @param {number} shortSide - 短边块数（阶梯中的一档）
 * @param {number} longSide - 输出长边边长，默认 400
 * @returns {Promise<Buffer>} WebP buffer
 */
export async function generatePixelFrame(imagePath, shortSide, longSide = OUTPUT_LONG_SIDE) {
    const meta = await sharp(imagePath).metadata()
    const aspect = meta.width / meta.height
    const { gw, gh } = computeGrid(shortSide, aspect)

    // 缩小到 gw×gh（nearest，保持色块锐利）
    const small = await sharp(imagePath)
        .flatten({ background: BG_COLOR })
        .resize(gw, gh, { kernel: 'nearest', fit: 'fill' })
        .png()
        .toBuffer()

    // 等比放大：长边贴到 longSide，短边按比例，输出矩形（不留白边）
    const scale = longSide / Math.max(gw, gh)
    const outW = Math.max(1, Math.round(gw * scale))
    const outH = Math.max(1, Math.round(gh * scale))

    return await sharp(small)
        .resize(outW, outH, { kernel: 'nearest', fit: 'fill' })
        .webp({ quality: 90 })
        .toBuffer()
}

/**
 * 开局预计算所有档位的像素帧。
 * 返回的数组下标与 PIXEL_STAGES 一一对应，#提示 时直接按下标取用。
 * @param {string} imagePath - 原图路径
 * @returns {Promise<Buffer[]>}
 */
export async function preparePixelFrames(imagePath) {
    const frames = []
    for (const stage of PIXEL_STAGES) {
        frames.push(await generatePixelFrame(imagePath, stage))
    }
    return frames
}

/**
 * 揭晓答案时的原图缩略（保持原图比例、矩形输出）。
 * @param {string} imagePath - 原图路径
 * @param {number} longSide - 输出长边边长，默认 400
 * @returns {Promise<Buffer>}
 */
export async function renderPixelOriginal(imagePath, longSide = OUTPUT_LONG_SIDE) {
    const meta = await sharp(imagePath).metadata()
    const aspect = meta.width / meta.height
    let outW, outH
    if (aspect >= 1) {
        outW = longSide
        outH = Math.max(1, Math.round(longSide / aspect))
    } else {
        outH = longSide
        outW = Math.max(1, Math.round(longSide * aspect))
    }
    return await sharp(imagePath)
        .flatten({ background: BG_COLOR })
        .resize(outW, outH, { fit: 'fill' })
        .webp({ quality: 90 })
        .toBuffer()
}

export { PIXEL_STAGES, OUTPUT_LONG_SIDE, BG_COLOR }
