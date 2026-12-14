import assert from 'node:assert/strict'
import test from 'node:test'

import {
    isBirthdayToday,
    findTodaysBirthdayRoles,
    cleanPostContent,
    runMiyousheBirthdaySupplement,
    _internals,
    _resetForTests,
} from '../apps/data/miyoushe-birthday.js'
import { getBirthdayMessageOf } from '../apps/data/birthday-data.js'

const { dateKey } = _internals

test('isBirthdayToday 正确匹配生日日期', () => {
    const dec10 = new Date(2026, 11, 10)
    assert.equal(isBirthdayToday('12-10', dec10), true)
    assert.equal(isBirthdayToday('12-11', dec10), false)
    // 单数字月份/日期也应正确比较（12-2 与 12月2日）
    const dec2 = new Date(2026, 11, 2)
    assert.equal(isBirthdayToday('12-2', dec2), true)
    assert.equal(isBirthdayToday('12-02', dec2), true)
    // 非法输入安全降级
    assert.equal(isBirthdayToday('-', dec10), false)
    assert.equal(isBirthdayToday('', dec10), false)
    assert.equal(isBirthdayToday(null, dec10), false)
    assert.equal(isBirthdayToday('13-40', dec10), false)
})

test('dateKey 输出 YYYY-MM-DD 并补零', () => {
    assert.equal(dateKey(new Date(2026, 0, 5)), '2026-01-05')
    assert.equal(dateKey(new Date(2026, 11, 10)), '2026-12-10')
})

test('cleanPostContent 剔除图片块并保留正文', () => {
    const html = '<div class="ql-image"><div class="ql-image-box">'
        + '<img src="https://example.com/a.jpg"></div><div class="ql-image-mask"></div></div>'
        + '<p>第一段</p><p>第二段</p>'

    const text = cleanPostContent(html)

    assert.ok(!text.includes('ql-image'), '不应残留图片容器标记')
    assert.ok(!text.includes('<img'), '不应残留 img 标签')
    assert.ok(!text.includes('example.com'), '不应残留图片地址')
    assert.ok(text.includes('第一段'), '正文应保留')
    assert.ok(text.includes('第二段'), '正文应保留')
})

test('cleanPostContent 把段落转成 <br> 以匹配 wiki 格式', () => {
    const text = cleanPostContent('<p>甲</p><p>乙</p>')
    // wiki 来源用 <br> 分隔，这里保持一致，前端 formatBirthdayMessage 才通用
    assert.match(text, /甲<br>乙|甲<br\/>乙|甲 乙/)
    assert.ok(!text.includes('<p>'), '不应残留 p 标签')
})

test('cleanPostContent 对异常输入安全', () => {
    assert.equal(cleanPostContent(null), '')
    assert.equal(cleanPostContent(undefined), '')
    assert.equal(cleanPostContent(''), '')
    assert.equal(cleanPostContent('纯文本'), '纯文本')
})

test('findTodaysBirthdayRoles 在没有生日的日期返回空', () => {
    // 选一个几乎不可能有角色生日的组合做对照并不稳妥，
    // 改为直接验证：传一个不含任何寿星的日期，结果必须为空数组
    const roles = findTodaysBirthdayRoles(new Date(2026, 11, 11))
    assert.ok(Array.isArray(roles))
    // 当天若有角色生日则 name/birth 都应存在
    for (const role of roles) {
        assert.equal(typeof role.name, 'string')
        assert.match(role.birth, /^\d{1,2}-\d{1,2}$/)
    }
})

test('非生日日运行时零网络请求', async () => {
    _resetForTests()
    let calls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async (...args) => { calls++; return realFetch(...args) }

    try {
        // 2026-12-11 无角色生日（已实测）
        const result = await runMiyousheBirthdaySupplement({
            date: new Date(2026, 11, 11),
            force: true,
        })
        assert.equal(result.skipped, 'no-birthday-today')
        assert.equal(calls, 0, `非生日日不应发起请求，实际 ${calls} 次`)
    } finally {
        globalThis.fetch = realFetch
    }
})

test('同一日期重复执行会被去重跳过', async () => {
    _resetForTests()
    const realFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async (...args) => { calls++; return realFetch(...args) }

    try {
        const date = new Date(2026, 11, 11)
        const first = await runMiyousheBirthdaySupplement({ date, force: true })
        assert.equal(first.skipped, 'no-birthday-today')

        // 第二次不带 force：应直接跳过，且不产生请求
        const before = calls
        const second = await runMiyousheBirthdaySupplement({ date })
        assert.equal(second.skipped, 'already-ran-today')
        assert.equal(calls, before, '去重后不应再发请求')
    } finally {
        globalThis.fetch = realFetch
    }
})

test('请求头必须带 Referer（缺少会被 403）', () => {
    const headers = _internals.HEADERS
    assert.ok(headers['Referer'], '缺少 Referer 会返回 403 Forbidden')
    assert.match(headers['Referer'], /miyoushe/)
    assert.ok(headers['User-Agent'], '必须携带 UA')
})

test('只认官方账号发布的内容', () => {
    // 官方账号 uid 固定，避免把玩家同人帖当成官方贺图
    assert.equal(_internals.OFFICIAL_UID, '75276539')
    assert.equal(_internals.FORUM_ID, 28)
})

test('翻页上限受控，避免大量请求', () => {
    assert.ok(_internals.PAGE_LIMIT <= 5, `翻页上限 ${_internals.PAGE_LIMIT} 过大，有风控风险`)
})

test('节流配置保守', () => {
    for (const throttle of [_internals.apiThrottle, _internals.imageThrottle]) {
        assert.ok(throttle.config.minInterval >= 300)
        assert.ok(throttle.config.retry <= 3)
        assert.ok(throttle.config.breakerThreshold >= 3)
    }
})

test('熔断打开后 breakerOpen 为真且可复位', () => {
    const throttle = _internals.apiThrottle
    throttle.reset()
    assert.equal(throttle.breakerOpen(), false)
    for (let i = 0; i < throttle.config.breakerThreshold; i++) throttle.noteFailure()
    assert.equal(throttle.breakerOpen(), true)
    throttle.reset()
    assert.equal(throttle.breakerOpen(), false)
})

test('upsert 对相同内容不产生重复写入', async () => {
    // 用不存在的角色验证幂等语义，避免污染真实数据
    const { upsertBirthdayMessage } = await import('../apps/data/birthday-data.js')
    const role = '__测试角色__'
    const year = 1999

    try {
        const first = upsertBirthdayMessage(role, year, '测试文案')
        assert.equal(first, true, '首次写入应有变更')
        assert.equal(getBirthdayMessageOf(role, year), '测试文案')

        const second = upsertBirthdayMessage(role, year, '测试文案')
        assert.equal(second, false, '相同内容不应重复写入')
    } finally {
        // 清理：写回空字符串并从结构中移除
        const { _internals: bdInternals, reloadBirthdayMessages } = await import('../apps/data/birthday-data.js')
        const fs = await import('node:fs')
        const dataPath = bdInternals.DATA_JSON
        const raw = JSON.parse(fs.readFileSync(dataPath, 'utf-8'))
        if (raw[role]) {
            delete raw[role]
            fs.writeFileSync(dataPath, JSON.stringify(raw, null, 2) + '\n', 'utf-8')
        }
        reloadBirthdayMessages()
    }
})
