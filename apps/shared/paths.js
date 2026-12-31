// ============================================================
// 模块：路径常量 (paths)
// 职责：集中管理插件内所有目录与关键文件路径。
//
// 引入原因：
//   历史上各模块各自用 `path.join(__dirname, '../..')` 推算插件根目录。
//   一旦某个模块在目录树里挪动位置，相对层级就会失效，且极难排查。
//   改为统一从这里取绝对路径后，模块可以自由移动而无需关心层级。
// ============================================================

import path from 'path'
import { fileURLToPath } from 'url'

// 本文件位于 apps/shared/paths.js，因此向上一级是 apps/，再上一级是插件根
const __dirname = path.dirname(fileURLToPath(import.meta.url))

/** 插件根目录 */
export const PLUGIN_ROOT = path.join(__dirname, '../..')

/** 人工维护的数据目录（roleId.js 等） */
export const DATA_DIR = path.join(PLUGIN_ROOT, 'data')

/** 自动生成的缓存目录（已被 .gitignore 忽略，启动时自动重建） */
export const CACHE_DIR = path.join(PLUGIN_ROOT, 'cache')

/** 角色素材根目录：resources/genshin/character/<角色名>/ */
export const CHARACTER_DIR = path.join(PLUGIN_ROOT, 'resources/genshin/character')

/** 主题配置与帮助文案 */
export const CONFIG_DIR = path.join(PLUGIN_ROOT, 'config')

/** 通用工具 */
export const UTILS_DIR = path.join(PLUGIN_ROOT, 'utils')

// ---------- 关键文件 ----------
export const ROLE_ID_FILE = path.join(DATA_DIR, 'roleId.js')
/**
 * 角色名自动生成层：按大版本分组的官方词。
 *
 * 放 cache/ 因为它是纯生成物（来源 genshin-db），可随时重建。
 * 人工维护的社区俗称仍在 data/roleId.js，两者加载时合并、人工优先。
 */
export const AUTO_ROLE_DATA_FILE = path.join(CACHE_DIR, 'role-data-auto.js')
export const FOOD_DATA_FILE = path.join(CACHE_DIR, 'roleinformation.json')
export const FOOD_DATA_MIRROR = path.join(CACHE_DIR, 'roleinformation.js')
export const FOOD_FINGERPRINT_FILE = path.join(CACHE_DIR, 'food-icon-fingerprints.json')
export const CHARACTER_DATA_FILE = path.join(CACHE_DIR, 'characterData.json')
export const BIRTHDAY_DATA_FILE = path.join(CACHE_DIR, 'birthdayMessages.json')
export const BIRTHDAY_FINGERPRINT_FILE = path.join(CACHE_DIR, 'birthday-fingerprints.json')
/**
 * 米游社官方生日帖索引：{ "角色-年份": { postId, createdAt, subject } }
 *
 * 属于自动生成物，与其它缓存一样放 cache/：
 *   它完全可由 buildPostIndex() 重建，不承载任何人工知识。
 *   （对比 data/roleId.js：那里的「团长」「男爷」等别名是人工整理的，
 *     genshin-db 给不出，一旦丢失无法恢复，所以必须提交。）
 *
 * 索引为空时 refreshIndex() 会自动跑完整重建（forum + userPost 双源）。
 */
export const MIYOUSHE_POST_INDEX_FILE = path.join(CACHE_DIR, 'miyoushe-post-index.json')

/**
 * 角色冷却记录：{ "<角色名>": <上次使用的时间戳 ms> }
 *
 * 为什么要落盘：
 *   冷却池原本是纯内存 Map，进程重启即清空——24 小时的冷却实际只活到下次重启。
 *   实测 124 个有素材的角色，要连开 124 局才会让池子全空，所以"全部冷却"的回退分支
 *   几乎不会触发；真正让同一角色重复出现的原因就是重启把记录抹掉了。
 *
 * 放 cache/ 而不是 data/：它是可重建的运行时状态，不是人工维护的知识。
 * 条目按 COOLDOWN_MS 自然过期，无需人工清理。
 */
export const ROLE_COOLDOWN_FILE = path.join(CACHE_DIR, 'role-cooldown.json')

/**
 * 图标猜角色（命座/料理）算法状态：
 *   icon-history.json —— 图标使用历史与提示 key 历史（30 天滚动清理）
 *   icon-bag.json      —— 按玩法分桶的洗牌袋
 *   icon-index.json    —— 图标 md5 指纹倒排索引缓存（可重建）
 */
export const ICON_HISTORY_FILE = path.join(CACHE_DIR, 'icon-history.json')
export const ICON_BAG_FILE = path.join(CACHE_DIR, 'icon-bag.json')
export const ICON_INDEX_FILE = path.join(CACHE_DIR, 'icon-index.json')

/**
 * 动漫脸检测模型（ONNX，约 12MB）。
 *
 * 来源：deepghs/anime_face_detection · face_detect_v1.4_n（MIT）。
 * 由 `#更新猜角色资源` 下载到 cache/，不进 git。
 * face-detector.js 加载它做精确避脸；缺失时静默降级为启发式避脸。
 */
export const FACE_MODEL_FILE = path.join(CACHE_DIR, 'anime-face-model.onnx')
/** 脸检测模型下载源（HF 镜像，大陆可达） */
export const FACE_MODEL_URL =
    'https://hf-mirror.com/deepghs/anime_face_detection/resolve/main/face_detect_v1.4_n/model.onnx'

/**
 * u2netp 显著性/抠图模型（ONNX，约 4.4MB，Apache-2.0）。
 * 用于生日贺图的主体前景分离与 logo 识别（二期 G1b）。
 * 输入 input.1 [1,3,320,320]；输出 7 张 [1,1,320,320]，最后一张(1965)为最终显著图。
 * 由 `#更新猜角色资源` 下载到 cache/，缺失时生日选区自动降级到一期纯 JS 算法。
 */
export const U2NETP_MODEL_FILE = path.join(CACHE_DIR, 'u2netp.onnx')
/** u2netp 下载源（HF 镜像，锁定 commit，大陆可达；sha256 前缀 309c8469258dda74） */
export const U2NETP_MODEL_URL =
    'https://hf-mirror.com/tomjackson2023/rembg/resolve/cd3a3d6767a7859efea31ef0f2f373582cf06d82/u2netp.onnx'

/** 某个角色的素材目录 */
export function characterDir(name) {
    return path.join(CHARACTER_DIR, name)
}

/** 某个角色的图片目录 */
export function characterImgsDir(name) {
    return path.join(CHARACTER_DIR, name, 'imgs')
}

/** 特色料理只使用本插件安装的图标。 */
export function foodImagePath(name) {
    return path.join(characterImgsDir(name), 'food.webp')
}

/** 某个角色的图标目录 */
export function characterIconsDir(name) {
    return path.join(CHARACTER_DIR, name, 'icons')
}

/** 某个角色的原始 data.json */
export function characterJsonFile(name) {
    return path.join(CHARACTER_DIR, name, 'data.json')
}
