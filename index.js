// ============================================================
// 插件入口
// 只导出 Guess 主插件类，避免把 apps 中的工具函数误当成插件实例化。
// ============================================================

import Guess from './apps/guess.js'
import { startCharacterDataAutoUpdate } from './apps/data/character-data.js'
import { startRoleDataAutoUpdate } from './apps/data/role-data-auto.js'
import { startBirthdayAutoTask } from './apps/data/birthday-auto.js'

const apps = { guess: Guess }

logger?.info('------(ˊ·ω·ˋ)------');
logger?.info('guess-plugin载入成功!');
logger?.info('仓库地址 https://github.com/Small-JiaJia/guess-plugin.git');
logger?.info('Created By 小佳佳');
logger?.info('-------------------');

/**
 * 启动流程只做**纯本地**的数据生成，不发起任何网络请求。
 *
 * 这两项都只读 genshin-db（随 npm 包安装的本地数据）：
 *   character-data  -> cache/characterData.json（角色基础字段）
 *   role-data-auto  -> cache/role-data-auto.js（官方词别名层）
 *
 * 素材下载（特色料理图标、生日贺图、米游社补位、缺图回填）
 * 全部移到 `#安装猜角色资源` 指令里，由用户主动触发。
 *
 * 原因：首次安装时如果后台静默下载数百张图，用户会看到大量未知网络请求
 * 和磁盘写入，容易误以为插件在做什么别的事。改成显式指令后，
 * 用户清楚知道「我现在要下载什么、大概多大」。
 *
 * ------------------------------------------------------------
 * 为什么这里必须 await（而不是 fire-and-forget）
 *
 * cache/ 已被 .gitignore 排除，全新克隆时**根本不存在**，
 * 上面两项生成物只能靠本次启动现算出来。
 *
 * 云崽的 loader（lib/plugins/loader.js）是：
 *     let app = await import(file.path)   // 执行本文件
 *     ... new P()                          // 紧接着实例化插件类
 * 而 Guess 构造函数里会立即跑 loadData() -> loadRoleData()，
 * 后者把结果写进 game-data.js 的模块级变量 roleNames / aliasMap，
 * 命中 `if (roleNames && aliasMap) return` 后**永久不再重读**。
 *
 * 若此处不 await，自动层写盘与插件实例化就是一场竞态：
 *   实测 loadRoleData() 读人工层只需 ~8ms，
 *   而自动层写盘要 ~50ms（冷启动更久）。
 * 一旦人工层先读完，本次进程就锁死在 1137 个别名，
 * 自动层补充的 418 个官方词（英文名 / 称号 / 命之座 / CV）全部缺失，
 * 且模块级缓存不会自愈，只能重启云崽才恢复。
 *
 * 代价（实测）：热启动约 +100ms，冷启动约 +370ms。
 * 冷启动的 5.3s 大头是 import genshin-db 的固有开销，与是否 await 无关。
 * 用这点延迟换「数据一定完整」，明显划算。
 *
 * 两个函数内部都有 try/catch 兜底，失败时只降级不抛出，
 * 不会因为 genshin-db 异常而卡死插件加载。
 * ------------------------------------------------------------
 */
await startCharacterDataAutoUpdate()
// 排在 character-data 之后：它复用 buildFromGenshinDb 的产物（见 role-data-auto.js 注释）
await startRoleDataAutoUpdate()

// 注册每日生日贺图自动补图定时任务（只挂定时器，不立即联网）
startBirthdayAutoTask()

export { apps };
