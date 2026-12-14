// ============================================================
// 模块：下载节流器 (throttle)
// 职责：为所有外网抓取提供统一的限速、退避与熔断能力
//       避免瞬时连发触发 CDN / wiki 的风控与拉黑
// ============================================================

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 创建一个独立的节流器实例。
 * 每个数据源应有自己的实例，互不影响熔断状态。
 *
 * @param {object} options
 * @param {number} options.minInterval  相邻请求最小间隔（毫秒）
 * @param {number} options.jitter       额外随机抖动上限（毫秒）
 * @param {number} options.retry        失败重试次数
 * @param {number} options.backoffBase  指数退避基数（毫秒）
 * @param {number} options.breakerThreshold 连续失败多少次触发熔断
 * @param {number} options.cooldown     熔断冷却时间（毫秒）
 * @param {(msg: string) => void} [options.onWarn] 告警回调
 */
export function createThrottle(options = {}) {
    const {
        minInterval = 350,
        jitter = 250,
        retry = 2,
        backoffBase = 1200,
        breakerThreshold = 6,
        cooldown = 10 * 60 * 1000,
        onWarn = () => {},
    } = options

    let lastRequestAt = 0
    let consecutiveFailures = 0
    let breakerOpenedAt = 0

    /** 保证任意两次请求之间至少间隔 minInterval */
    async function waitTurn() {
        const now = Date.now()
        const wait = Math.max(0, lastRequestAt + minInterval - now)
        const extra = Math.floor(Math.random() * jitter)
        if (wait > 0 || extra > 0) await sleep(wait + extra)
        lastRequestAt = Date.now()
    }

    function breakerOpen() {
        return breakerOpenedAt > 0 && Date.now() - breakerOpenedAt < cooldown
    }

    /** 打开熔断，仅在实际状态迁移时记录一次日志 */
    function openBreaker(reason) {
        if (breakerOpen()) return false
        breakerOpenedAt = Date.now()
        onWarn(`${reason}，暂停本次下载 ${Math.round(cooldown / 60000)} 分钟`)
        return true
    }

    function noteSuccess() {
        consecutiveFailures = 0
    }

    function noteFailure() {
        consecutiveFailures++
        if (consecutiveFailures >= breakerThreshold) {
            openBreaker(`连续 ${consecutiveFailures} 次请求失败`)
        }
        return consecutiveFailures
    }

    function reset() {
        lastRequestAt = 0
        consecutiveFailures = 0
        breakerOpenedAt = 0
    }

    return {
        waitTurn,
        breakerOpen,
        openBreaker,
        noteSuccess,
        noteFailure,
        reset,
        config: { minInterval, jitter, retry, backoffBase, breakerThreshold, cooldown },
    }
}

export { sleep }
