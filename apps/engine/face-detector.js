// ============================================================
// 模块：动漫脸检测 (face-detector)
// 职责：用 ONNX 模型精确定位图片中的脸，供选区算法避开。
//
// 设计要点：
//   1. 懒加载 —— 模型 12MB + native runtime，只有第一次检脸时才加载，
//      不影响插件启动与其它玩法。
//   2. 优雅降级 —— onnxruntime-node 未安装 / 模型文件缺失 / 推理异常时，
//      一律返回空数组，选区算法自动退回启发式（中等复杂度 + 避中心），
//      游戏绝不因此中断。
//   3. 结果缓存 —— 同一张图只检一次（图片路径 + mtime 为 key），
//      避免开局和多次提示反复推理。
//
// 模型：deepghs/anime_face_detection face_detect_v1.4_n（MIT），12MB。
// 输入 [1,3,640,640] RGB float32（0~1），输出 YOLOv8 [1,5,8400]。
// ============================================================

import fs from 'fs'
import sharp from 'sharp'
import { FACE_MODEL_FILE } from '../shared/paths.js'
import { createRequire } from 'node:module'

const SIZE = 640
const CONF_THRESHOLD = 0.278   // 该模型 README 给出的 v1.4_n 阈值

let session = null             // 懒加载的 InferenceSession
let loadFailed = false         // 加载失败后不再重试（避免每局都卡 500ms）
const cache = new Map()        // filePath -> { mtime, boxes }

const require = createRequire(import.meta.url)

/** 模型或 runtime 是否可用（供状态查询，不触发加载） */
export function isFaceDetectorAvailable() {
    if (loadFailed) return false
    if (!fs.existsSync(FACE_MODEL_FILE)) return false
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
        if (!fs.existsSync(FACE_MODEL_FILE)) {
            loadFailed = true
            return null
        }
        const ort = require('onnxruntime-node')
        const t0 = Date.now()
        session = await ort.InferenceSession.create(FACE_MODEL_FILE)
        session._ort = ort
        globalThis.logger?.info?.(`[脸检测] 模型加载完成 ${Date.now() - t0}ms`)
        return session
    } catch (err) {
        loadFailed = true
        globalThis.logger?.warn?.(`[脸检测] 加载失败，退回启发式避脸：${err.message}`)
        return null
    }
}

/**
 * 检测图片中的脸。
 * @param {string} filePath 图片路径
 * @returns {Promise<Array<{cx,cy,w,h,conf}>>} 归一化到 0~1 的脸框中心与宽高；失败返回 []
 */
export async function detectFaces(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return []

    // 缓存命中（按 mtime 判断文件是否变化）
    try {
        const mtime = fs.statSync(filePath).mtimeMs
        const hit = cache.get(filePath)
        if (hit && hit.mtime === mtime) return hit.boxes
    } catch { /* 忽略，继续检测 */ }

    const sess = await getSession()
    if (!sess) return []

    try {
        const ort = sess._ort
        const { data } = await sharp(filePath)
            .resize(SIZE, SIZE, { fit: 'fill' })
            .removeAlpha().raw().toBuffer({ resolveWithObject: true })

        // HWC uint8 -> CHW float32(0~1)
        const input = new Float32Array(3 * SIZE * SIZE)
        for (let i = 0; i < SIZE * SIZE; i++) {
            input[i] = data[i * 3] / 255
            input[SIZE * SIZE + i] = data[i * 3 + 1] / 255
            input[2 * SIZE * SIZE + i] = data[i * 3 + 2] / 255
        }

        const out = await sess.run({ images: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) })
        const raw = out.output0
        const N = raw.dims[2]

        // YOLOv8: [1, 5, N]，每行 stride 为 N
        const dets = []
        for (let i = 0; i < N; i++) {
            const conf = raw.data[4 * N + i]
            if (conf < CONF_THRESHOLD) continue
            dets.push({
                cx: raw.data[i] / SIZE,
                cy: raw.data[N + i] / SIZE,
                w: raw.data[2 * N + i] / SIZE,
                h: raw.data[3 * N + i] / SIZE,
                conf,
            })
        }
        dets.sort((a, b) => b.conf - a.conf)

        // NMS：去掉重叠的重复框（同一张脸常有多个高置信框）
        const boxes = []
        for (const d of dets) {
            if (boxes.some(b =>
                Math.abs(b.cx - d.cx) < b.w * 0.4 &&
                Math.abs(b.cy - d.cy) < b.h * 0.4)) continue
            boxes.push(d)
            if (boxes.length >= 2) break   // 一张图通常 1 张脸，留 2 个余量
        }

        // 写缓存
        try {
            const mtime = fs.statSync(filePath).mtimeMs
            cache.set(filePath, { mtime, boxes })
        } catch { /* 忽略 */ }

        return boxes
    } catch (err) {
        globalThis.logger?.warn?.(`[脸检测] 推理失败，退回启发式：${err.message}`)
        return []
    }
}

/** 清空缓存（模型更新后可手动调用） */
export function clearFaceCache() {
    cache.clear()
}

export default { detectFaces, isFaceDetectorAvailable, clearFaceCache }
