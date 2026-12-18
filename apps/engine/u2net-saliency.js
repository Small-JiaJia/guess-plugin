// ============================================================
// 模块：u2netp 显著性图 (u2net-saliency)
// 职责：用 u2netp.onnx 为生日贺图生成「主体前景概率图」，供 G1 前景分离与 G6 logo 识别使用。
//
// 设计要点（对齐 face-detector）：
//   1. 懒加载 —— 模型 4.4MB + native runtime，只有第一次推理时才加载，不影响插件启动。
//   2. 优雅降级 —— runtime/模型/推理任一失败 → 返回 null，选区自动退回一期纯 JS 算法，游戏不中断。
//   3. 结果缓存 —— 同图只推理一次（filePath + mtime 为 key）。
//
// ★ 等比适配（不做 320×320 方形拉伸归一化）：
//   原图按比例缩放到能塞进 320×320，短板居中 padding（灰边）；
//   推理后去掉 padding，再双线性采样回「分析图 256×256」坐标，
//   与 birthday-crop.js 的 fit:'fill' 分析图对齐（注意 x/y 独立缩放）。
//
// 模型：tomjackson2023/rembg · u2netp.onnx（Apache-2.0，4.4MB）
//   输入 input.1 [1,3,320,320] float32 RGB(0~1)
//   输出 7 张 [1,1,320,320]，最后一张为最终显著图（已 sigmoid，0~1）
// ============================================================

import fs from 'fs'
import sharp from 'sharp'
import { createRequire } from 'node:module'
import { U2NETP_MODEL_FILE } from '../shared/paths.js'

const SIZE = 320
const INPUT_NAME = 'input.1'
const OUTPUT_COUNT = 7              // 最后一张输出是最终显著图

let session = null                  // 懒加载的 InferenceSession
let loadFailed = false              // 加载失败后不再重试
const cache = new Map()             // filePath -> { mtime, saliency: Float32Array }

const require = createRequire(import.meta.url)

/** 模型/runtime 是否可用（不触发加载） */
export function isSaliencyAvailable() {
    if (loadFailed) return false
    if (!fs.existsSync(U2NETP_MODEL_FILE)) return false
    try {
        require.resolve('onnxruntime-node')
        return true
    } catch {
        return false
    }
}

async function getSession() {
    if (session) return session
    if (loadFailed) return null
    try {
        if (!fs.existsSync(U2NETP_MODEL_FILE)) { loadFailed = true; return null }
        const ort = require('onnxruntime-node')
        const t0 = Date.now()
        session = await ort.InferenceSession.create(U2NETP_MODEL_FILE)
        session._ort = ort
        globalThis.logger?.info?.(`[u2netp] 模型加载完成 ${Date.now() - t0}ms`)
        return session
    } catch (err) {
        loadFailed = true
        globalThis.logger?.warn?.(`[u2netp] 加载失败，生日选区回退纯 JS：${err.message}`)
        return null
    }
}

/**
 * 等比缩放 + padding，返回原图→320 画布的映射信息。
 * 不拉伸：宽高按同一 scale 缩小，短板居中补灰边（0.5）。
 */
function fitLetterbox(w, h) {
    const scale = Math.min(SIZE / w, SIZE / h)
    const nw = Math.max(1, Math.round(w * scale))
    const nh = Math.max(1, Math.round(h * scale))
    const offX = Math.floor((SIZE - nw) / 2)
    const offY = Math.floor((SIZE - nh) / 2)
    return { scale, nw, nh, offX, offY }
}

/**
 * 生成显著性图（前景概率 0~1），对齐到 analysisSize×analysisSize 的分析图坐标。
 * @param {string} filePath 贺图路径
 * @param {number} analysisSize 输出边长（与 birthday-crop 的 ANALYSIS 一致，通常 256）
 * @param {{width:number,height:number}} [dims] 可选：原图宽高（避免重复读 metadata）
 * @returns {Promise<{data:Float32Array,size:number,model:boolean}|null>}
 *          模型不可用/推理失败返回 null，调用方据此降级。
 */
export async function generateSaliency(filePath, analysisSize = 256, dims = null) {
    if (!filePath || !fs.existsSync(filePath)) return null
    const sess = await getSession()
    if (!sess) return null

    try {
        const mtime = fs.statSync(filePath).mtimeMs
        const cacheKey = `${filePath}#${analysisSize}`
        const hit = cache.get(cacheKey)
        if (hit && hit.mtime === mtime) return hit.result

        const meta = dims || await sharp(filePath).metadata()
        const w = meta.width, h = meta.height
        if (!w || !h) return null
        const { nw, nh, offX, offY } = fitLetterbox(w, h)

        // 等比缩放（不变形），转 CHW float32，padding 区填 0.5
        const { data: rgb } = await sharp(filePath)
            .resize(nw, nh, { fit: 'fill' })
            .removeAlpha().raw().toBuffer({ resolveWithObject: true })
        const plane = SIZE * SIZE
        const input = new Float32Array(3 * plane).fill(0.5)
        for (let y = 0; y < nh; y++) {
            for (let x = 0; x < nw; x++) {
                const si = (y * nw + x) * 3
                const di = (offY + y) * SIZE + (offX + x)
                input[di] = rgb[si] / 255
                input[plane + di] = rgb[si + 1] / 255
                input[2 * plane + di] = rgb[si + 2] / 255
            }
        }

        const ort = sess._ort
        const tensor = new ort.Tensor('float32', input, [1, 3, SIZE, SIZE])
        const out = await sess.run({ [INPUT_NAME]: tensor })
        // 最后一张输出是最终显著图；若输出不足则取第一张
        const outNames = sess.outputNames
        const finalName = outNames[Math.min(OUTPUT_COUNT - 1, outNames.length - 1)]
        const mask320 = out[finalName].data   // Float32Array 320×320

        // 去掉 padding + 双线性采样到 analysisSize×analysisSize（对齐 fit:'fill' 分析图）
        const result = { data: new Float32Array(analysisSize * analysisSize), size: analysisSize, model: true }
        const sx = nw / analysisSize, sy = nh / analysisSize
        for (let y = 0; y < analysisSize; y++) {
            const syi = Math.min(nh - 1, Math.max(0, Math.round(y * sy)))
            for (let x = 0; x < analysisSize; x++) {
                const sxi = Math.min(nw - 1, Math.max(0, Math.round(x * sx)))
                result.data[y * analysisSize + x] = mask320[(offY + syi) * SIZE + (offX + sxi)]
            }
        }

        cache.set(cacheKey, { mtime, result })
        return result
    } catch (err) {
        globalThis.logger?.warn?.(`[u2netp] 推理失败，回退纯 JS：${err.message}`)
        return null
    }
}

/** 清空缓存（测试/资源更新用） */
export function clearSaliencyCache() {
    cache.clear()
}

/** 测试用：重置加载失败标志（模型装好后可重试） */
export function resetSaliencyForTests() {
    loadFailed = false
    session = null
    cache.clear()
}

export default {
    isSaliencyAvailable, generateSaliency, clearSaliencyCache, resetSaliencyForTests,
}
