// ============================================================
// 模块：图源完整性巡检 (integrity-check)
// 职责：一次性校验全部本地图片资源的完整性，报告被篡改/截断/缺失的文件。
//
// 使用场景：
//   - 排查「某张图显示异常」时，确认是不是文件损坏
//   - 手动体检，确认存量素材没有被误覆盖
//   - CI 中作为素材健康度检查
//
// 只读不写：巡检不修改任何文件，也不联网。
// ============================================================

import fs from 'fs'
import path from 'path'
import { CHARACTER_DIR } from '../shared/paths.js'
import {
    getAllRoleInfo,
    foodFingerprints,
} from './food-data.js'
import {
    getBirthdayMessages,
    birthdayFingerprints,
} from './birthday-data.js'

const FOOD_MIN_BYTES = 1024
const BIRTHDAY_MIN_BYTES = 4096

/** 巡检料理图 */
export async function checkFoodImages() {
    const report = { total: 0, ok: 0, missing: 0, broken: 0, noFingerprint: 0, details: [] }

    for (const [role, info] of Object.entries(getAllRoleInfo())) {
        if (!info.specialDish || !info.icon) continue
        if (!fs.existsSync(path.join(CHARACTER_DIR, role))) continue

        const filePath = path.join(CHARACTER_DIR, role, 'imgs', 'food.webp')
        report.total++

        const check = await foodFingerprints.verify(role, filePath, { minBytes: FOOD_MIN_BYTES })
        if (check.valid) { report.ok++; continue }

        if (check.reason === 'missing') report.missing++
        else if (check.reason === 'no-fingerprint') report.noFingerprint++
        else report.broken++

        report.details.push({ key: role, file: 'food.webp', reason: check.reason })
    }
    return report
}

/** 巡检生日贺图 */
export async function checkBirthdayImages() {
    const report = { total: 0, ok: 0, missing: 0, broken: 0, noFingerprint: 0, details: [] }
    const messages = getBirthdayMessages()

    for (const [role, byYear] of Object.entries(messages)) {
        for (const year of Object.keys(byYear)) {
            const key = `${role}-${year}`
            const filePath = path.join(CHARACTER_DIR, role, 'imgs', `Birthday-${year}.webp`)
            report.total++

            const check = await birthdayFingerprints.verify(key, filePath, { minBytes: BIRTHDAY_MIN_BYTES })
            if (check.valid) { report.ok++; continue }

            if (check.reason === 'missing') report.missing++
            else if (check.reason === 'no-fingerprint') report.noFingerprint++
            else report.broken++

            report.details.push({ key, file: `Birthday-${year}.webp`, reason: check.reason })
        }
    }
    return report
}

/** 汇总巡检 */
export async function checkAllImages() {
    const food = await checkFoodImages()
    const birthday = await checkBirthdayImages()

    return {
        food,
        birthday,
        summary: {
            total: food.total + birthday.total,
            ok: food.ok + birthday.ok,
            missing: food.missing + birthday.missing,
            broken: food.broken + birthday.broken,
            noFingerprint: food.noFingerprint + birthday.noFingerprint,
        },
    }
}

// 延迟取用，避免与 food-data 的循环依赖问题
export const _internals = { FOOD_MIN_BYTES, BIRTHDAY_MIN_BYTES }
