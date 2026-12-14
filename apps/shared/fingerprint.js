// ============================================================
// 模块：图源指纹 (fingerprint)
// 职责：为所有图片资源提供统一的「内容指纹 + 来源指纹」记录与校验。
//
// 为什么需要两层指纹：
//   内容指纹（本文件的 hash）
//     —— 校验「磁盘上的图是否完好」，能发现截断、损坏、被误覆盖。
//        这是本地唯一的可信依据，与图片来源无关。
//   来源指纹（remoteHash / etag）
//     —— 校验「远端是否更新过」，用来避免重复下载。
//        各图源的可得性不同：
//          · biligame wiki —— imageinfo API 直接给 sha1，最省
//          · yatta/enka CDN —— 只有 ETag，需 304 条件请求
//          · 米游社 —— 不提供任何哈希，只能靠「当天已补过」的元数据去重
//
// 因此本模块把两类指纹分开存，缺哪层就退化成哪层，不会因某个源不支持而失效。
// ============================================================

import fs from 'fs'
import path from 'path'
import { createHash } from 'node:crypto'

/** 文件的 MD5（用于内容校验；md5 足够快，碰撞风险在此场景可忽略） */
export async function fileMd5(filePath) {
    try {
        const buffer = await fs.promises.readFile(filePath)
        return createHash('md5').update(buffer).digest('hex')
    } catch {
        return null
    }
}

/** 文件 SHA1（wiki 的 sha1 是原图指纹，转换后仍需另算） */
export async function fileSha1(filePath) {
    try {
        const buffer = await fs.promises.readFile(filePath)
        return createHash('sha1').update(buffer).digest('hex')
    } catch {
        return null
    }
}

/** 内存 Buffer 的 MD5 */
export function bufferMd5(buffer) {
    return createHash('md5').update(buffer).digest('hex')
}

/** 内存 Buffer 的 SHA1 */
export function bufferSha1(buffer) {
    return createHash('sha1').update(buffer).digest('hex')
}

function readJson(file) {
    try {
        if (!fs.existsSync(file)) return {}
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
        return {}
    }
}

function writeJson(file, data) {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8')
        return true
    } catch {
        return false
    }
}

/**
 * 创建一个指纹仓库，绑定到某个 json 文件。
 *
 * 记录结构：
 * {
 *   "<key>": {
 *     hash:       "md5 of local file",   // 内容指纹
 *     size:       12345,                 // 字节数，快速判断异常
 *     remoteHash: "sha1 from source",    // 来源指纹（可得时）
 *     etag:       "\"abc\"",             // 条件请求用
 *     source:     "wiki|yatta|miyoushe",
 *     checkedAt:  1700000000000
 *   }
 * }
 */
export function createFingerprintStore(file) {
    let cache = readJson(file)

    return {
        file,

        get(key) {
            return cache[key] || null
        },

        all() {
            return cache
        },

        set(key, record) {
            cache[key] = { ...(cache[key] || {}), ...record }
            return cache[key]
        },

        remove(key) {
            if (cache[key]) delete cache[key]
        },

        /** 全量重载（外部改动后使用） */
        reload() {
            cache = readJson(file)
            return cache
        },

        save() {
            return writeJson(file, cache)
        },

        /**
         * 校验本地文件是否完好。
         * 只做「内容指纹」比对，与远端无关。
         *
         * @returns {{ valid: boolean, reason?: string, hash?: string, size?: number }}
         */
        async verify(key, filePath, options = {}) {
            const { minBytes = 1024 } = options

            let stat
            try {
                stat = fs.statSync(filePath)
            } catch {
                return { valid: false, reason: 'missing' }
            }
            if (stat.size < minBytes) return { valid: false, reason: 'too-small', size: stat.size }

            const record = cache[key]
            // 没有指纹记录：无法判定完整性，交由上层决定是否重建
            if (!record?.hash) return { valid: false, reason: 'no-fingerprint', size: stat.size }

            // 先比大小，能极快排除大部分异常
            if (record.size && record.size !== stat.size) {
                return { valid: false, reason: 'size-mismatch', size: stat.size }
            }

            const hash = await fileMd5(filePath)
            if (!hash) return { valid: false, reason: 'unreadable' }
            if (hash !== record.hash) return { valid: false, reason: 'hash-mismatch', hash }

            return { valid: true, hash, size: stat.size }
        },

        /** 为一个已落盘的文件登记指纹 */
        async record(key, filePath, extra = {}) {
            let stat
            try {
                stat = fs.statSync(filePath)
            } catch {
                return null
            }
            const hash = await fileMd5(filePath)
            if (!hash) return null

            return this.set(key, {
                hash,
                size: stat.size,
                checkedAt: Date.now(),
                ...extra,
            })
        },
    }
}

export const _internals = { readJson, writeJson }
