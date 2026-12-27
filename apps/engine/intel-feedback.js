// ============================================================
// 模块：#芙一把 · 反馈算法（纯计算）
// 规则来源：千星奇域「单人模式」实机界面与玩法介绍
//   绿色正确、橙色接近、灰色错误、箭头指示目标数值方向
//   橙色接近：上线版本（同一/相邻大版本）、生日（同月或相邻月份）
//   国家、所属地区为离散类别，只判同/不同，不设橙色
//
// 约束：不读盘、不联网、不关心目录布局，便于单测
// ============================================================

export const INTEL_MAX_ATTEMPTS = 8

export const INTEL_COLUMNS = [
    { key: 'gender', label: '性别' },
    { key: 'region', label: '国家' },
    { key: 'allegiance', label: '所属地区' },
    { key: 'element', label: '元素属性' },
    { key: 'weapon', label: '武器类型' },
    { key: 'version', label: '上线版本' },
    { key: 'birthday', label: '生日' },
    { key: 'star', label: '星级' },
]

/** 解析版本："1.3" / 1.3 -> { major: 1, minor: 3, value: 1.3 } */
export function parseVersion(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        const text = value.toFixed(1)
        const [major, minor] = text.split('.').map(Number)
        return { major, minor, value }
    }
    if (typeof value !== 'string') return null
    const match = value.trim().match(/^(\d+)(?:\.(\d+))?$/)
    if (!match) return null
    const major = Number(match[1])
    const minor = match[2] === undefined ? 0 : Number(match[2])
    return { major, minor, value: Number(`${major}.${minor}`) }
}

/** 解析生日："7-15" / "7月15日" -> { month: 7, day: 15 } */
export function parseBirthday(value) {
    if (typeof value !== 'string') return null
    const match = value.trim().match(/^(\d{1,2})(?:-|\/|月)(\d{1,2})日?$/)
    if (!match) return null
    const month = Number(match[1])
    const day = Number(match[2])
    if (month < 1 || month > 12 || day < 1 || day > 31) return null
    return { month, day }
}

export function formatVersionLabel(value) {
    const parsed = parseVersion(value)
    if (!parsed) return '未知'
    return `${parsed.major}.${parsed.minor}`
}

export function formatBirthdayLabel(value) {
    const parsed = parseBirthday(value)
    if (!parsed) return '未知'
    return `${parsed.month}月${parsed.day}日`
}

function compareSimple(guessValue, answerValue, formatter = value => String(value ?? '未知')) {
    return {
        value: formatter(guessValue),
        status: guessValue === answerValue ? 'match' : 'miss',
        direction: null,
    }
}

/**
 * 上线版本：
 *   完全相同 -> 🟩；|major 差| <= 1（含同大版本不同小版本）-> 🟨；否则 ⬜
 *   非 🟩 时按 (major, minor) 字典序给 ↑↓
 */
export function compareVersion(guessValue, answerValue) {
    const guess = parseVersion(guessValue)
    const answer = parseVersion(answerValue)
    if (!guess || !answer) {
        return { value: formatVersionLabel(guessValue), status: 'miss', direction: null }
    }

    let status = 'miss'
    if (guess.major === answer.major && guess.minor === answer.minor) status = 'match'
    else if (Math.abs(guess.major - answer.major) <= 1) status = 'near'

    let direction = null
    if (status !== 'match') {
        const higher = answer.major > guess.major
            || (answer.major === guess.major && answer.minor > guess.minor)
        direction = higher ? 'up' : 'down'
    }
    return { value: formatVersionLabel(guessValue), status, direction }
}

/**
 * 生日：
 *   月日全同 -> 🟩；同月不同日或月差 1（12↔1 环形）-> 🟨；否则 ⬜
 *   非 🟩 时按 (月, 日) 字典序给 ↑↓
 */
export function compareBirthday(guessValue, answerValue) {
    const guess = parseBirthday(guessValue)
    const answer = parseBirthday(answerValue)
    if (!guess || !answer) {
        return { value: formatBirthdayLabel(guessValue), status: 'miss', direction: null }
    }

    const monthGap = Math.abs(guess.month - answer.month)
    const cyclicMonthGap = Math.min(monthGap, 12 - monthGap)
    let status = 'miss'
    if (guess.month === answer.month && guess.day === answer.day) status = 'match'
    else if (cyclicMonthGap <= 1) status = 'near'

    let direction = null
    if (status !== 'match') {
        const higher = answer.month > guess.month
            || (answer.month === guess.month && answer.day > guess.day)
        direction = higher ? 'up' : 'down'
    }
    return { value: formatBirthdayLabel(guessValue), status, direction }
}

/**
 * 对一次猜测做 7 列反馈。
 * profile: { name, gender, region, allegiance, element, weapon, version, birthday, star }
 * 返回：{ columns: { [key]: { value, status, direction } }, isWin }
 */
export function evaluateGuess(guess, answer) {
    return {
        columns: {
            gender: compareSimple(guess.gender, answer.gender),
            region: compareSimple(guess.region, answer.region),
            allegiance: compareSimple(guess.allegiance, answer.allegiance),
            element: compareSimple(guess.element, answer.element),
            weapon: compareSimple(guess.weapon, answer.weapon),
            version: compareVersion(guess.version, answer.version),
            birthday: compareBirthday(guess.birthday, answer.birthday),
            star: compareSimple(guess.star, answer.star, value => String(value ?? '未知')),
        },
        isWin: guess.name === answer.name,
    }
}
