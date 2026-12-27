// ============================================================
// 模块：#芙一把 · 表格 WebP 渲染
// 用已装 sharp 把 SVG 合成 WebP（quality 85），不调用 Chromium 渲染器，
// 不落盘，直接返回 Buffer 交给 segment.image()
// ============================================================

import sharp from 'sharp'
import {
    INTEL_COLUMNS,
    INTEL_MAX_ATTEMPTS,
    formatVersionLabel,
    formatBirthdayLabel,
} from './engine/intel-feedback.js'

const PAD = 12
const HEADER_H = 46
const ROW_H = 44
const GAP = 6
const NAME_W = 168
const COL_WIDTHS = {
    gender: 96,
    region: 104,
    allegiance: 176,
    element: 104,
    weapon: 120,
    version: 104,
    birthday: 120,
    star: 88,
}
const WIDTH = PAD * 2 + NAME_W
    + INTEL_COLUMNS.reduce((sum, c) => sum + COL_WIDTHS[c.key] + GAP, 0) - GAP
function tableHeight(totalRows) {
    return PAD * 2 + HEADER_H + totalRows * (ROW_H + GAP) - GAP
}

// 温暖阳光色调：奶油杏底 + 蜂蜜表头 + 暖绿/琥珀/暖灰反馈格
const COLOR_BG_TOP = '#fffbf2'
const COLOR_BG_BOTTOM = '#ffeed4'
const COLOR_HEADER = '#ffd28a'
const COLOR_HEADER_TEXT = '#6d4321'
const COLOR_EMPTY = '#ffdfb0'
const COLOR_NAME = '#8d7060'
const COLOR_MATCH = '#2fa84f'
const COLOR_NEAR = '#ef8a17'
const COLOR_MISS = '#9e8a7e'
const FONT = 'Microsoft YaHei, PingFang SC, Noto Sans CJK SC, sans-serif'

function escapeXml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;')
}

function cellFill(status) {
    if (status === 'match') return COLOR_MATCH
    if (status === 'near') return COLOR_NEAR
    return COLOR_MISS
}

function cellText(cell) {
    if (!cell) return ''
    const arrow = cell.direction === 'up' ? ' ↑' : cell.direction === 'down' ? ' ↓' : ''
    return `${cell.value ?? ''}${arrow}`
}

/**
 * 渲染 8 行累积表格。
 * @param {Array<{ name: string, columns: Object }>} rows 已猜测行（最多 8 行）
 * @returns {Promise<Buffer>} WebP Buffer
 */
export async function renderIntelTable(rows = [], totalRows = INTEL_MAX_ATTEMPTS) {
    const height = tableHeight(totalRows)
    const parts = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}">`,
        `<defs><linearGradient id="warmBg" x1="0" y1="0" x2="0" y2="1">`,
        `<stop offset="0%" stop-color="${COLOR_BG_TOP}"/>`,
        `<stop offset="100%" stop-color="${COLOR_BG_BOTTOM}"/>`,
        `</linearGradient></defs>`,
        `<rect width="${WIDTH}" height="${height}" rx="10" fill="url(#warmBg)"/>`,
    ]

    // 表头：名称 + 7 列
    parts.push(
        `<rect x="${PAD}" y="${PAD}" width="${NAME_W}" height="${HEADER_H}" rx="8" fill="${COLOR_HEADER}"/>`,
        `<text x="${PAD + NAME_W / 2}" y="${PAD + HEADER_H / 2 + 7}" text-anchor="middle" ` +
        `font-family="${FONT}" font-size="20" font-weight="700" fill="${COLOR_HEADER_TEXT}">名称</text>`
    )
    let colX = PAD + NAME_W + GAP
    for (const { key, label } of INTEL_COLUMNS) {
        const w = COL_WIDTHS[key]
        parts.push(
            `<rect x="${colX}" y="${PAD}" width="${w}" height="${HEADER_H}" rx="8" fill="${COLOR_HEADER}"/>`,
            `<text x="${colX + w / 2}" y="${PAD + HEADER_H / 2 + 7}" text-anchor="middle" ` +
            `font-family="${FONT}" font-size="19" font-weight="700" fill="${COLOR_HEADER_TEXT}">${escapeXml(label)}</text>`
        )
        colX += w + GAP
    }

    // 数据行（含空行）
    for (let rowIndex = 0; rowIndex < totalRows; rowIndex++) {
        const row = rows[rowIndex]
        const y = PAD + HEADER_H + GAP + rowIndex * (ROW_H + GAP)

        // 名称列
        parts.push(
            `<rect x="${PAD}" y="${y}" width="${NAME_W}" height="${ROW_H}" rx="8" fill="${row ? COLOR_NAME : COLOR_EMPTY}"/>`
        )
        if (row) {
            parts.push(
                `<text x="${PAD + NAME_W / 2}" y="${y + ROW_H / 2 + 7}" text-anchor="middle" ` +
                `font-family="${FONT}" font-size="19" font-weight="700" fill="#ffffff">${escapeXml(row.name)}</text>`
            )
        }

        // 7 个属性列
        let x = PAD + NAME_W + GAP
        for (const { key } of INTEL_COLUMNS) {
            const w = COL_WIDTHS[key]
            const cell = row?.columns?.[key] || null
            parts.push(
                `<rect x="${x}" y="${y}" width="${w}" height="${ROW_H}" rx="8" fill="${cell ? cellFill(cell.status) : COLOR_EMPTY}"/>`
            )
            if (cell) {
                parts.push(
                    `<text x="${x + w / 2}" y="${y + ROW_H / 2 + 7}" text-anchor="middle" ` +
                    `font-family="${FONT}" font-size="18" font-weight="700" fill="#ffffff">` +
                    `${escapeXml(cellText(cell))}</text>`
                )
            }
            x += w + GAP
        }
    }

    parts.push('</svg>')
    return sharp(Buffer.from(parts.join(''))).webp({ quality: 85 }).toBuffer()
}

/** 答案全绿行：单行 WebP，供猜对时放在 face.webp 下方 */
export async function renderIntelAnswerRow(answerProfile) {
    const values = {
        ...answerProfile,
        version: formatVersionLabel(answerProfile.version),
        birthday: formatBirthdayLabel(answerProfile.birthday),
    }
    const allMatch = Object.fromEntries(
        INTEL_COLUMNS.map(({ key }) => [key, { value: values[key], status: 'match', direction: null }])
    )
    return renderIntelTable([{ name: answerProfile.name, columns: allMatch }], 1)
}
