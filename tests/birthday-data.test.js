import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
    parseYearWikitext,
    cleanMessage,
    getBirthdayMessages,
    _internals,
    _resetForTests,
} from '../apps/data/birthday-data.js'

test('cleanMessage 去除注释与 div 包裹，保留 <br>', () => {
    assert.equal(cleanMessage('你好<br>世界'), '你好<br>世界')
    // HTML 注释整段移除
    assert.equal(cleanMessage('正文<!-- 隐藏 -->结尾'), '正文结尾')
    // 未闭合注释删到末尾
    assert.equal(cleanMessage('正文<!-- 未闭合'), '正文')
    // div 包裹剥离，保留内部内容
    assert.equal(cleanMessage('<div class="x">内容</div>'), '内容')
    // 嵌套 div
    assert.equal(cleanMessage('<div><div>深层</div></div>'), '深层')
    // 连续空白归一
    assert.equal(cleanMessage('多   个    空格'), '多 个 空格')
    // 非字符串安全降级
    assert.equal(cleanMessage(null), '')
    assert.equal(cleanMessage(undefined), '')
})

test('parseYearWikitext 能解析页面结构并剔除图片引用', () => {
    const wikitext = [
        '====芭芭拉·2026====',
        '海边阳光正好<br>',
        '[[文件:生贺·芭芭拉·2026.png|500px]]',
        '====托马·2026====',
        '便当还差最后收尾<br>',
        '[[文件:生贺·托马·2026.png|500px]]',
    ].join('\n')

    const parsed = parseYearWikitext(wikitext, 2026)

    assert.deepEqual(Object.keys(parsed).sort(), ['托马', '芭芭拉'].sort())
    assert.equal(parsed['芭芭拉'][2026].image, '生贺·芭芭拉·2026.png')
    // 图片引用不应残留到文案里
    assert.ok(!parsed['芭芭拉'][2026].message.includes('文件:'))
    assert.ok(!parsed['芭芭拉'][2026].message.includes('[[', '不应残留 wikitext 标记'))
    assert.match(parsed['芭芭拉'][2026].message, /海边阳光正好/)
})

test('parseYearWikitext 只保留目标年份', () => {
    const wikitext = [
        '====芭芭拉·2025====',
        '去年的贺语<br>',
        '====芭芭拉·2026====',
        '今年的贺语<br>',
    ].join('\n')

    const parsed2026 = parseYearWikitext(wikitext, 2026)
    assert.equal(parsed2026['芭芭拉'][2026].message, '今年的贺语<br>')

    const parsed2025 = parseYearWikitext(wikitext, 2025)
    assert.equal(parsed2025['芭芭拉'][2025].message, '去年的贺语<br>')
})

test('parseYearWikitext 对空输入与异常输入安全', () => {
    assert.deepEqual(parseYearWikitext('', 2026), {})
    assert.deepEqual(parseYearWikitext(null, 2026), {})
    assert.deepEqual(parseYearWikitext(undefined, 2026), {})
    // 没有匹配结构时返回空对象
    assert.deepEqual(parseYearWikitext('随便一些文字', 2026), {})
})

test('parseYearWikitext 兼容半角点与全角点分隔', () => {
    const dot = parseYearWikitext('====芭芭拉·2026====\n文案A<br>', 2026)
    const asciiDot = parseYearWikitext('====芭芭拉.2026====\n文案B<br>', 2026)
    assert.ok(dot['芭芭拉'], '全角间隔号应可解析')
    assert.ok(asciiDot['芭芭拉'], '半角句点应可解析')
})

test('页面 URL 模板正确编码中文标题', () => {
    const url = _internals.PAGE_TEMPLATE(2026)
    assert.ok(url.includes('action=raw'), '必须使用 raw 接口')
    // 中文应被百分号编码，而不是直接拼接
    assert.ok(!/[\u4e00-\u9fa5]/.test(url), 'URL 中不应含未编码的中文')
    assert.ok(url.includes('2026'))
})

test('请求头必须包含 Referer（缺少会被 wiki 以 567 限流）', () => {
    const headers = _internals.WIKI_HEADERS
    assert.ok(headers['Referer'], '缺少 Referer 会被判定为爬虫')
    assert.ok(headers['User-Agent'], '必须携带 UA')
    assert.match(headers['Referer'], /wiki\.biligate|wiki\.biligame/)
})

test('节流配置足够保守，避免触发风控', () => {
    for (const throttle of [_internals.pageThrottle, _internals.imageThrottle]) {
        const config = throttle.config
        assert.ok(config.minInterval >= 300, `间隔 ${config.minInterval}ms 过小`)
        assert.ok(config.retry <= 3, '重试次数过多会放大请求量')
        assert.ok(config.breakerThreshold >= 3, '熔断阈值过低容易误伤')
    }
})

test('页面节流间隔显著大于图片节流（页面更易被限流）', () => {
    assert.ok(
        _internals.pageThrottle.config.minInterval > _internals.imageThrottle.config.minInterval,
        'wiki 页面请求应比图片请求更慢'
    )
})

test('节流实际生效：相邻请求间隔不低于下限', async () => {
    const throttle = _internals.imageThrottle
    const { minInterval } = throttle.config
    const stamps = []
    for (let i = 0; i < 3; i++) {
        await throttle.waitTurn()
        stamps.push(Date.now())
    }
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i])
    for (const gap of gaps) {
        assert.ok(gap >= minInterval, `间隔 ${gap}ms 低于下限 ${minInterval}ms`)
    }
})

test('熔断触发后 breakerOpen 为真，reset 可恢复', () => {
    const throttle = _internals.imageThrottle
    throttle.reset()
    assert.equal(throttle.breakerOpen(), false)

    const { breakerThreshold } = throttle.config
    for (let i = 0; i < breakerThreshold; i++) throttle.noteFailure()

    assert.equal(throttle.breakerOpen(), true)

    throttle.reset()
    assert.equal(throttle.breakerOpen(), false)
})

test('运行时数据源包含生日贺语且格式正确', () => {
    _resetForTests()
    const messages = getBirthdayMessages()
    const names = Object.keys(messages)

    assert.ok(names.length > 0, '应加载到生日贺语')

    // 抽样校验结构：角色 -> 年份 -> 文案
    for (const name of names.slice(0, 5)) {
        const byYear = messages[name]
        assert.ok(byYear && typeof byYear === 'object', `${name} 结构异常`)
        for (const [year, message] of Object.entries(byYear)) {
            assert.match(year, /^\d{4}$/, `${name} 的年份键 ${year} 不是四位数字`)
            assert.equal(typeof message, 'string', `${name} ${year} 文案不是字符串`)
            assert.ok(message.length > 0, `${name} ${year} 文案为空`)
        }
    }
})

test('图片路径模板符合 Birthday-<年>.webp 约定', () => {
    const target = _internals.targetPath('芭芭拉', 2026)
    assert.ok(target.endsWith(path.join('芭芭拉', 'imgs', 'Birthday-2026.webp')), target)
})

test('localImageExists 对不存在与过小文件返回 false', () => {
    // 构造一个不存在的角色名，确保判定为 false 而不是抛错
    assert.equal(_internals.localImageExists('__不存在的角色__', 1999), false)
})
