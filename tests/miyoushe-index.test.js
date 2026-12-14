import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'

import {
    parseBirthdaySubject,
    parseEarlySubject,
    disambiguateByText,
    looksLikeBirthdayArt,
    buildBirthdayMap,
    findMissingImages,
    backfillMissingImages,
    buildPostIndex,
    _internals,
    _resetForTests,
} from '../apps/data/miyoushe-index.js'

test('parseBirthdaySubject 能解析官方生日帖标题', () => {
    assert.deepEqual(
        parseBirthdaySubject('菲林斯生日快乐｜很荣幸能在这里遇到你，你该不会又在散步吧？'),
        { role: '菲林斯' }
    )
    // 竖线分隔符有全角/半角两种写法，都应能解析
    assert.deepEqual(
        parseBirthdaySubject('恰斯卡生日快乐 | 你们两个要不要来比拼一下？我来当裁判。'),
        { role: '恰斯卡' }
    )
    assert.deepEqual(
        parseBirthdaySubject('妮露生日快乐 | 没想到你一直记得我的喜好。'),
        { role: '妮露' }
    )
    // 无副标题的简短标题
    assert.deepEqual(parseBirthdaySubject('甘雨生日快乐'), { role: '甘雨' })
})

test('parseBirthdaySubject 能处理「生日」被引号括起来的标题', () => {
    // 班尼特的实际标题：「生日」中间插了引号，不含连续的「生日快乐」
    assert.deepEqual(
        parseBirthdaySubject('班尼特“生日”快乐｜我今天确实找到了不错的宝藏呢！'),
        { role: '班尼特' }
    )
    // 其他引号形式
    assert.deepEqual(parseBirthdaySubject('班尼特「生日」快乐'), { role: '班尼特' })
    assert.deepEqual(parseBirthdaySubject('班尼特\'生日\'快乐'), { role: '班尼特' })
})

test('parseBirthdaySubject 拒绝非生日帖', () => {
    assert.equal(parseBirthdaySubject('小米手环11原神定制版现已开售'), null)
    assert.equal(parseBirthdaySubject('「荣花竞捷之争」活动即将开启'), null)
    assert.equal(parseBirthdaySubject(''), null)
    assert.equal(parseBirthdaySubject(null), null)
    assert.equal(parseBirthdaySubject(undefined), null)
    assert.equal(parseBirthdaySubject(123), null)
})

test('parseBirthdaySubject 拒绝过长或含标点的「角色名」', () => {
    // 角色名不该包含标点
    assert.equal(parseBirthdaySubject('这是个很长的句子，不是角色名生日快乐'), null)
    // 角色名长度上限
    assert.equal(parseBirthdaySubject('一二三四五六七八九十十一十二十三生日快乐'), null)
})

test('索引只认官方账号 uid', () => {
    assert.equal(_internals.OFFICIAL_UID, '75276539')
    assert.equal(_internals.FORUM_ID, 28)
})

test('深翻页数有上限，且足以覆盖完整历史', () => {
    // 实测公告区完整历史到 2019-04-29（原神开服前），需 381 页
    assert.ok(_internals.MAX_PAGES >= 400, `上限 ${_internals.MAX_PAGES} 不足以覆盖完整历史（实测需 381 页）`)
    // 仍要有硬上限，避免参数异常时无限翻页
    assert.ok(_internals.MAX_PAGES <= 1000, `上限 ${_internals.MAX_PAGES} 过大`)
})

test('节流配置保守', () => {
    for (const throttle of [_internals.apiThrottle, _internals.imageThrottle]) {
        assert.ok(throttle.config.minInterval >= 300)
        assert.ok(throttle.config.retry <= 3)
        assert.ok(throttle.config.breakerThreshold >= 3)
    }
})

test('请求头必须带 Referer（缺少会被 403）', () => {
    assert.ok(_internals.HEADERS['Referer'])
    assert.match(_internals.HEADERS['Referer'], /miyoushe/)
})

test('findMissingImages 只返回缺图/损坏条目', async () => {
    const missing = await findMissingImages()
    assert.ok(Array.isArray(missing))
    for (const item of missing) {
        assert.equal(typeof item.role, 'string')
        assert.match(item.year, /^\d{4}$/)
        assert.equal(item.key, `${item.role}-${item.year}`)
        // 已补全的情况下不该出现 valid 条目
        assert.notEqual(item.reason, undefined)
    }
})

test('索引读写可持久化', () => {
    const { loadIndex, saveIndex, MIYOUSHE_POST_INDEX_FILE } = _internals
    const backup = fs.existsSync(MIYOUSHE_POST_INDEX_FILE)
        ? fs.readFileSync(MIYOUSHE_POST_INDEX_FILE, 'utf-8')
        : null

    try {
        saveIndex({
            posts: { '测试角色-2099': { postId: '1', createdAt: 1, subject: '测试角色生日快乐' } },
            updatedAt: 123,
            oldestReached: '2099-01-01',
        })
        const loaded = loadIndex()
        assert.equal(loaded.posts['测试角色-2099'].postId, '1')
        assert.equal(loaded.updatedAt, 123)
        assert.equal(loaded.oldestReached, '2099-01-01')
    } finally {
        if (backup === null) fs.rmSync(MIYOUSHE_POST_INDEX_FILE, { force: true })
        else fs.writeFileSync(MIYOUSHE_POST_INDEX_FILE, backup, 'utf-8')
    }
})

test('索引文件损坏时安全降级', () => {
    const { loadIndex, MIYOUSHE_POST_INDEX_FILE } = _internals
    const backup = fs.existsSync(MIYOUSHE_POST_INDEX_FILE)
        ? fs.readFileSync(MIYOUSHE_POST_INDEX_FILE, 'utf-8')
        : null

    try {
        fs.writeFileSync(MIYOUSHE_POST_INDEX_FILE, '{ 非法 JSON')
        const loaded = loadIndex()
        assert.deepEqual(loaded.posts, {})
        assert.equal(loaded.updatedAt, 0)
    } finally {
        if (backup === null) fs.rmSync(MIYOUSHE_POST_INDEX_FILE, { force: true })
        else fs.writeFileSync(MIYOUSHE_POST_INDEX_FILE, backup, 'utf-8')
    }
})

test('无缺图时不发起任何请求', async () => {
    _resetForTests()
    const missing = await findMissingImages()
    if (missing.length) {
        // 当前有缺图则跳过此断言（避免环境依赖）
        return
    }

    let calls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async (...args) => { calls++; return realFetch(...args) }
    try {
        const result = await backfillMissingImages()
        assert.equal(result.missing, 0)
        assert.equal(calls, 0, `无缺图时不应请求，实际 ${calls} 次`)
    } finally {
        globalThis.fetch = realFetch
    }
})

test('buildPostIndex 在熔断时不继续翻页', async () => {
    _resetForTests()
    const throttle = _internals.apiThrottle
    // 打开熔断
    for (let i = 0; i < throttle.config.breakerThreshold; i++) throttle.noteFailure()
    assert.equal(throttle.breakerOpen(), true)

    let calls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async (...args) => { calls++; return realFetch(...args) }
    try {
        const result = await buildPostIndex({ maxPages: 5 })
        assert.equal(calls, 0, '熔断状态下不应发请求')
        assert.equal(result.pages, 0)
    } finally {
        globalThis.fetch = realFetch
        throttle.reset()
    }
})

test('createdAt 以「秒」存储，增量比较不能用毫秒', () => {
    // 这是一个真实踩过的 bug：曾把 last.created_at * 1000 与「秒」比较，
    // 导致条件恒为 false，增量模式退化成每次都翻满 10 页。
    const { loadIndex } = _internals
    const index = loadIndex()
    const records = Object.values(index.posts)

    if (!records.length) return

    for (const record of records.slice(0, 20)) {
        const ts = record.createdAt
        assert.equal(typeof ts, 'number')
        // 2020-2030 年的「秒」时间戳应落在 1.5e9 ~ 2e9
        // 若误存成毫秒会到 1.5e12 量级
        assert.ok(ts > 1.5e9 && ts < 2.5e9,
            `createdAt=${ts} 不在「秒」量级，增量比较会失效`)
    }
})

test('增量模式在已知最新帖处停止，不翻满 maxPages', async () => {
    _resetForTests()
    const { loadIndex } = _internals
    const index = loadIndex()

    // 索引为空时无法测增量，跳过
    if (!Object.keys(index.posts).length) return

    const realFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async (...args) => { calls++; return realFetch(...args) }
    try {
        const result = await buildPostIndex({ maxPages: 10, incremental: true })
        // 正常情况 1~2 页就该接上已知最新帖
        assert.ok(result.pages <= 3,
            `增量模式翻了 ${result.pages} 页，应 ≤3（停止条件可能失效）`)
        assert.ok(calls <= 3, `增量模式请求 ${calls} 次，应 ≤3`)
    } finally {
        globalThis.fetch = realFetch
    }
})

// ---------- 早期（2020）生日帖识别 ----------

/** 构造一个 UTC+8 当天 04:00 的时间戳 */
function tsOf(dateStr) {
    return Math.floor(new Date(`${dateStr}T04:00:00Z`).getTime() / 1000)
}

test('buildBirthdayMap 建立 M-D -> 角色 反查表', () => {
    const map = buildBirthdayMap()
    assert.ok(map instanceof Map)
    assert.ok(map.size > 0, '反查表不应为空')
    // 3-21 是诺艾尔
    assert.ok(map.get('3-21')?.includes('诺艾尔'))
})

test('parseEarlySubject 识别台词式标题的早期生日帖', () => {
    const map = buildBirthdayMap()

    // 这些标题完全不含「XX生日快乐」，早期帖都是这种形态
    const cases = [
        ['欸？祝我…生日快乐？', '2020-03-21', '诺艾尔'],
        ['生日礼物？…嗯，确实是今天。没想到你会记得这种事。', '2020-04-30', '迪卢克'],
        ['这一场特别为你准备的生日演出，请一定要听到最后哦！', '2020-07-05', '芭芭拉'],
        ['今天的午休时间，要陪姐姐一起吃蛋糕吗？', '2020-06-09', '丽莎'],
        ['我弹奏的这段，是你刚才哼唱的旋律吗？', '2020-06-16', '温迪'],
        ['你说…通过「水占术」预知礼物吗？', '2020-08-31', '莫娜'],
        ['能够与你相识，是绫华我的幸运。', '2020-09-28', '神里绫华'],
        ['这本小说是我收到的最棒的礼物，我会好好珍藏的。', '2020-10-09', '行秋'],
    ]

    for (const [subject, date, expected] of cases) {
        const result = parseEarlySubject(subject, tsOf(date), map)
        assert.ok(result, `${date}「${subject}」应被识别为早期生日帖`)
        assert.ok(result.roles.includes(expected),
            `${date} 应识别出 ${expected}，实际 ${JSON.stringify(result.roles)}`)
    }
})

test('parseEarlySubject 不抢标准标题的活', () => {
    const map = buildBirthdayMap()
    // 标准格式交给 parseBirthdaySubject
    assert.equal(
        parseEarlySubject('菲林斯生日快乐｜很荣幸能在这里遇到你', tsOf('2026-10-31'), map),
        null
    )
})

test('parseEarlySubject 对无角色生日的日期返回 null', () => {
    const map = buildBirthdayMap()
    // 12-25 没有角色生日
    assert.equal(parseEarlySubject('随便一条官方公告', tsOf('2020-12-25'), map), null)
})

test('parseEarlySubject 派蒙特例（birth 为 "?"，靠正文点名）', () => {
    const map = buildBirthdayMap()
    const result = parseEarlySubject('有这么多好吃的点心，过生日真是太开心了。', tsOf('2020-06-01'), map)
    assert.ok(result)
    assert.ok(result.roles.includes('派蒙'), '派蒙没有正式生日，需特例并入候选')
})

test('disambiguateByText 用正文点名的角色消歧', () => {
    const known = new Set(['可莉', '久岐忍', '刻晴', '布伦妮'])

    // 标题写了「可莉」，正文也写了「可莉」
    assert.deepEqual(
        disambiguateByText('谢谢你送给可莉的生日礼物，可莉也有好东西要给你！', ['可莉', '久岐忍'], known),
        ['可莉']
    )

    // 派蒙帖正文点名
    assert.deepEqual(
        disambiguateByText('生日真是太好吃了…哦不，派蒙的意思是…', ['荒泷一斗', '派蒙'], known),
        ['派蒙']
    )

    // 单候选时原样返回
    assert.deepEqual(disambiguateByText('随便', ['可莉'], known), ['可莉'])
})

test('disambiguateByText 无点名称时退回有文案的候选', () => {
    // 刻晴有 2020 文案、布伦妮没有 => 应只留刻晴
    const known = new Set(['刻晴'])
    const result = disambiguateByText('生日快乐｜我还是第一次收到这样的礼物。', ['刻晴', '布伦妮'], known)
    assert.deepEqual(result, ['刻晴'])
})

test('looksLikeBirthdayArt 用画师署名识别贺图', () => {
    // 有画师署名 => 是贺图
    assert.equal(
        looksLikeBirthdayArt({ content: '今天是我生日。<br>感谢画师：@某人 绘制贺图' }, []),
        true
    )
    // 无署名但方图 + 短正文 => 是贺图（凝光 2020 实况：4800x4800，正文 52 字）
    assert.equal(
        looksLikeBirthdayArt({ content: '挑选礼物，花了不少心思吧？你的这份贺礼，能看出其中的分量。' }, [{ width: 4800, height: 4800 }]),
        true
    )
    // 小尺寸方图也算（行秋 2020 实况：800x800，正文 35 字）
    assert.equal(
        looksLikeBirthdayArt({ content: '这本小说是我收到的最棒的礼物，我会好好珍藏的。' }, [{ width: 800, height: 800 }]),
        true
    )
})

test('looksLikeBirthdayArt 处理列表接口的纯 URL 图片', () => {
    // 列表接口的 images 是字符串数组，没有宽高；不能因此全部判负
    const earlyPost = {
        subject: '咳…咳咳。原、原来不是毁灭，是本皇女的绝对诞生啊。',
        content: '（奥兹）小姐，今天收到了一封信。许可，尽管大声读出来吧。',
    }
    assert.equal(looksLikeBirthdayArt(earlyPost, ['https://example.com/a.jpg']), true,
        '无尺寸信息时应靠标题+正文判定，不能直接返回 false')

    // 无图片则一定不是贺图
    assert.equal(looksLikeBirthdayArt(earlyPost, []), false)
})

test('looksLikeBirthdayArt 排除列表接口中的公告（标题特征）', () => {
    // 列表摘要被截断，正文长度失去区分力，需靠标题排除公告
    const announcements = [
        { subject: '米游社原神区关注数突破70W！', content: '感谢大家一直以来的支持' },
        { subject: '「启程测试」前瞻直播即将开启！', content: '敬请期待' },
        { subject: '《原神》蒙德篇OST正式上线', content: '曲目详见公告' },
        { subject: '《原神》怪物预告条漫-第3期', content: '第3期' },
    ]
    for (const post of announcements) {
        assert.equal(looksLikeBirthdayArt(post, ['https://example.com/a.jpg']), false,
            `「${post.subject}」应被排除`)
    }
})

test('looksLikeBirthdayArt 用尺寸信息排除同日普通公告', () => {
    // 详情接口带尺寸时，可更严格地区分
    // 竖长图公告（关注数突破）
    assert.equal(
        looksLikeBirthdayArt(
            { content: '米游社原神区关注数突破70W！感谢大家一直以来的支持与陪伴，我们会继续努力。' },
            [{ width: 1380, height: 2118 }]
        ),
        false
    )
    // 横幅直播预告
    assert.equal(
        looksLikeBirthdayArt(
            { content: '「启程测试」前瞻直播即将开启！敬请期待。' },
            [{ width: 1000, height: 565 }]
        ),
        false
    )
    // 方图但正文很长（OST 封面说明）
    assert.equal(
        looksLikeBirthdayArt(
            { content: '《原神》蒙德篇OST正式上线。' + '详细曲目列表请见官方公告。'.repeat(30) },
            [{ width: 1500, height: 1500 }]
        ),
        false
    )
    // 超大竖图条漫
    assert.equal(
        looksLikeBirthdayArt(
            { content: '怪物预告条漫' },
            [{ width: 4000, height: 5665 }]
        ),
        false
    )
})

test('索引属于可重建缓存，放在 cache/ 而非 data/', () => {
    const { MIYOUSHE_POST_INDEX_FILE } = _internals
    // 索引完全可由 buildPostIndex 重建，不承载人工知识，应与其它缓存同目录
    assert.match(MIYOUSHE_POST_INDEX_FILE.replace(/\\/g, '/'), /\/cache\//,
        '索引应放在 cache/；放 data/ 会与人工维护的 roleId.js 混淆')
    // 反向确认没有误放 data/
    assert.ok(!/\/data\//.test(MIYOUSHE_POST_INDEX_FILE.replace(/\\/g, '/')))
})

test('索引中 2020 年条目应为台词式早期帖', () => {
    const { loadIndex } = _internals
    const index = loadIndex()
    const entries = Object.entries(index.posts).filter(([k]) => k.endsWith('-2020'))

    // 索引未建到 2020 时跳过（避免环境依赖）
    if (!entries.length) return

    for (const [key, record] of entries) {
        assert.equal(record.early, true, `${key} 应标记为早期帖`)
        assert.ok(record.postId, `${key} 应有 postId`)
    }
})

test('索引丢失时 refreshIndex 会跑双源重建，不丢 2020 早期帖', async () => {
    // 只跑 forum 源会丢掉 2020 年发在 forum 26 的那批，且不会报错。
    // 这里验证代码路径确实调用了两个源（不实际联网，只检查调用参数）。
    const { buildPostIndex } = await import('../apps/data/miyoushe-index.js')

    // 通过源码断言更稳妥：确认 refreshIndex 空索引分支里出现两个 source
    const fsMod = await import('node:fs')
    const src = fsMod.readFileSync(
        new URL('../apps/data/miyoushe-index.js', import.meta.url),
        'utf-8'
    )
    const start = src.indexOf('export async function refreshIndex')
    const branch = src.slice(start, start + 900)

    assert.ok(branch.includes("source: 'forum'"), '空索引重建应包含 forum 源')
    assert.ok(branch.includes("source: 'userPost'"), '空索引重建应包含 userPost 源（覆盖 2020 早期帖）')
})
