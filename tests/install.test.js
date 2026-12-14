import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

/**
 * 资源安装模块测试。
 *
 * 重点验证两类风险：
 *   1. 并发：多群同时触发时不能重复下载
 *   2. 未安装时的降级：不能让用户看到报错，要给出明确引导
 */

const install = await import('../apps/install.js')
const { CHARACTER_DIR } = await import('../apps/shared/paths.js')

test('启动不再触发任何下载（index.js 只做本地生成）', () => {
    const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')

    // 启动链路里不应出现下载类调用
    assert.ok(!source.includes('startFoodDataAutoUpdate'), '料理下载不应在启动时执行')
    assert.ok(!source.includes('startBirthdayDataAutoUpdate'), '生日图下载不应在启动时执行')
    assert.ok(!source.includes('startMiyousheBirthdaySupplement'), '米游社补位不应在启动时执行')
    assert.ok(!source.includes('backfillMissingImages'), '缺图回填不应在启动时执行')

    // 纯本地生成应保留
    assert.ok(source.includes('startCharacterDataAutoUpdate'), '角色数据应仍在启动时生成')
    assert.ok(source.includes('startRoleDataAutoUpdate'), '角色名自动层应仍在启动时生成')
})

test('非主人不能触发安装', async () => {
    const replies = []
    const e = { isMaster: false, reply: async m => { replies.push(m); return { message_id: 1 } } }

    await install.installHint(e)
    assert.equal(replies.length, 1)
    assert.ok(replies[0].includes('仅限主人'), '应拒绝非主人')

    replies.length = 0
    await install.installConfirm(e)
    assert.equal(replies.length, 1)
    assert.ok(replies[0].includes('仅限主人'), '确认指令也应拒绝非主人')

    // 被拒绝后不应占用安装锁
    assert.equal(install.isInstalling(), false, '拒绝后不应占用锁')
})

test('主人可以正常触发安装说明', async () => {
    const replies = []
    await install.installHint({
        isMaster: true,
        reply: async m => { replies.push(m); return { message_id: 1 } },
    })
    assert.equal(replies.length, 1)
    assert.ok(!replies[0].includes('仅限主人'), '主人不应被拒绝')
})

test('checkAssetsInstalled 能正确判断安装状态', () => {
    const status = install.checkAssetsInstalled()

    assert.equal(typeof status.installed, 'boolean')
    assert.equal(typeof status.birthdayRoles, 'number')
    assert.equal(typeof status.foodRoles, 'number')
    assert.ok(status.birthdayRoles >= 0)
    assert.ok(status.foodRoles >= 0)

    // installed 与 birthdayRoles 的判定保持一致
    assert.equal(status.installed, status.birthdayRoles >= 10)
})

test('notInstalledMessage 引导用户去安装而不是报错', () => {
    const msg = install.notInstalledMessage('生日贺图')

    assert.ok(msg.includes('#安装猜角色资源'), '必须指向安装指令')
    assert.ok(!/错误|失败|异常|不存在/.test(msg), '不应出现报错字样')
    assert.ok(msg.includes('生日贺图'), '应说明是哪个模式')
})

test('安装说明包含体积与时长预期', () => {
    const intro = install.INSTALL_INTRO

    assert.ok(intro.includes('220 MB'), '应告知总体积')
    assert.ok(intro.includes('#确认安装猜角色资源'), '应告知确认指令')
    // 让用户知道不会静默进行
    assert.ok(/不会自动下载|需要手动安装/.test(intro), '应说明不会自动下载')
})

test('isInstalling 在无任务时为 false', () => {
    assert.equal(install.isInstalling(), false)
    const progress = install.getInstallProgress()
    assert.equal(progress.running, false)
})

test('installHint 在已安装时给出状态而非重复说明', async () => {
    const status = install.checkAssetsInstalled()
    const replies = []
    const e = { isMaster: true, reply: async msg => { replies.push(msg); return { message_id: 1 } } }

    await install.installHint(e)

    assert.equal(replies.length, 1)
    if (status.installed) {
        assert.ok(replies[0].includes('已安装'), '已安装时应报告状态')
        assert.ok(replies[0].includes('#确认安装猜角色资源'), '应提供强制重装入口')
    } else {
        assert.ok(replies[0].includes('安装'), '未安装时应给出安装说明')
    }
})

test('并发保护：多群同时触发只有一个真正执行下载', async () => {
    // 拦掉网络，避免真的下载
    const originalFetch = globalThis.fetch
    globalThis.fetch = () => Promise.reject(new Error('测试环境禁止联网'))

    try {
        const replies = new Map()
        const makeEvent = id => ({
            isMaster: true,
            reply: async msg => {
                if (!replies.has(id)) replies.set(id, [])
                replies.get(id).push(msg)
                return { message_id: 1 }
            },
        })

        // 5 个群同时发 #确认安装
        await Promise.all([
            install.installConfirm(makeEvent('A')),
            install.installConfirm(makeEvent('B')),
            install.installConfirm(makeEvent('C')),
            install.installConfirm(makeEvent('D')),
            install.installConfirm(makeEvent('E')),
        ])

        const ids = ['A', 'B', 'C', 'D', 'E']
        const blocked = ids.filter(id =>
            (replies.get(id) || []).some(m => /正在安装/.test(m))
        )
        const started = ids.filter(id =>
            (replies.get(id) || []).some(m => m.includes('开始安装'))
        )

        assert.equal(started.length, 1, `只应有 1 个群真正开始下载，实际 ${started.length}`)
        assert.equal(blocked.length, 4, `其余 4 个群应被拦截，实际 ${blocked.length}`)
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('锁在任务结束后释放，可再次安装', async () => {
    assert.equal(install.isInstalling(), false, '任务结束后应释放锁')

    // 再次调用不应被永久锁死
    const originalFetch = globalThis.fetch
    globalThis.fetch = () => Promise.reject(new Error('测试环境禁止联网'))
    try {
        const replies = []
        await install.installConfirm({
            isMaster: true,
            reply: async msg => { replies.push(msg); return { message_id: 1 } },
        })
        assert.ok(replies.some(m => m.includes('开始安装')), '第二次应能正常执行')
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('所有玩法入口在缺素材时都引导安装，而不是报错', async () => {
    // 逐个检查各玩法模块的源码，确保没有遗留「请检查资源」这类无指引的报错
    const modules = ['normal', 'pixel', 'puzzle', 'shadow', 'language', 'icon', 'birthday']

    for (const name of modules) {
        const raw = fs.readFileSync(new URL(`../apps/${name}.js`, import.meta.url), 'utf8')

        // 只看实际代码行，跳过注释（注释里引用旧文案是允许的）
        const codeLines = raw.split('\n').filter(line => {
            const t = line.trim()
            return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
        })
        const code = codeLines.join('\n')

        const badPatterns = [
            /请检查图片目录/,
            /请检查角色资源目录/,
            /请检查资源['"`]/,
            /请检查['"`]\s*\)/,
        ]
        for (const re of badPatterns) {
            assert.ok(
                !re.test(code),
                `${name}.js 仍存在无指引的报错文案：${re}`
            )
        }
    }
})

test('各玩法模块都接入了 diagnoseMissingAssets', async () => {
    const modules = ['normal', 'pixel', 'puzzle', 'shadow', 'language', 'icon', 'birthday']

    for (const name of modules) {
        const source = fs.readFileSync(new URL(`../apps/${name}.js`, import.meta.url), 'utf8')
        assert.ok(
            /diagnoseMissingAssets|notInstalledMessage|needsInstallMessage/.test(source),
            `${name}.js 未接入缺素材引导`
        )
    }
})

test('diagnoseMissingAssets 在 miao 可用时给出安装指引', async () => {
    const msg = await install.diagnoseMissingAssets('猜头像')

    assert.ok(msg.includes('#安装猜角色资源'), '应指向安装指令')
    assert.ok(msg.includes('猜头像'), '应说明是哪个模式')
    assert.ok(!/错误|失败|异常/.test(msg), '不应出现报错字样')
})

test('#查看素材状态 对所有人开放且不触发下载', async () => {
    const replies = []
    // 非主人也应能查询状态
    await install.showAssetStatus({
        isMaster: false,
        reply: async m => { replies.push(m); return { message_id: 1 } },
    })

    assert.equal(replies.length, 1, '应回复一条状态')
    const msg = replies[0]
    assert.ok(msg.includes('素材状态'), '应有标题')
    assert.ok(/生日贺图|料理/.test(msg), '应报告素材项')

    // 只有在确实缺素材时才需要指引安装；
    // 素材齐全时状态页会直接说「可以开始游戏」，不该再劝人重装。
    const { birthdayRoles, foodRoles } = install.checkAssetsInstalled()
    const { birthdayMessages } = install.checkTextData()
    const needDownload = birthdayRoles === 0 || foodRoles === 0 || birthdayMessages === 0
    if (needDownload) {
        assert.ok(msg.includes('#安装猜角色资源'), '缺素材时应指引安装指令')
    } else {
        assert.ok(msg.includes('可以开始游戏'), '素材齐全时应报告就绪')
        assert.ok(!msg.includes('#安装猜角色资源'), '素材齐全时不应再指引安装')
    }

    // 查询不应占用安装锁
    assert.equal(install.isInstalling(), false, '查询状态不应占用安装锁')
})

test('素材状态能反映 miao 缺失与安装中两种情形', () => {
    const missing = install.renderAssetStatus({
        totalRoles: 128, birthdayRoles: 0, foodRoles: 0,
        birthdayMessages: 0, postIndex: 0,
        miaoAvailable: false, installing: false, stage: '',
    })
    assert.ok(missing.includes('未检测到'), '应提示 miao 缺失')
    assert.ok(missing.includes('miao-plugin'), '应点名依赖插件')

    const busy = install.renderAssetStatus({
        totalRoles: 128, birthdayRoles: 0, foodRoles: 0,
        birthdayMessages: 0, postIndex: 0,
        miaoAvailable: true, installing: true, stage: '生日贺图',
    })
    assert.ok(busy.includes('正在安装'), '应显示安装中')
    assert.ok(busy.includes('生日贺图'), '应显示当前阶段')

    const ready = install.renderAssetStatus({
        totalRoles: 128, birthdayRoles: 112, foodRoles: 121,
        birthdayMessages: 112, postIndex: 463,
        miaoAvailable: true, installing: false, stage: '',
    })
    assert.ok(ready.includes('素材完整'), '全部就绪时应报告完整')
    assert.ok(!ready.includes('尚未下载'), '就绪时不应再提示下载')
})

test('文字数据由安装流程统一管理', () => {
    // 文字数据检测应覆盖生日贺语与米游社索引
    const text = install.checkTextData()

    assert.equal(typeof text.birthdayMessages, 'number', '应报告生日贺语数量')
    assert.equal(typeof text.postIndex, 'number', '应报告帖子索引数量')
    assert.ok(text.birthdayMessages >= 0)
    assert.ok(text.postIndex >= 0)

    // 不应把多语言算进来：它由 genshin-db 内存生成，不落地文件
    assert.equal(text.languageNames, undefined, '多语言不应计入文字数据')
})

test('素材状态会展示文字数据', () => {
    const rendered = install.renderAssetStatus({
        totalRoles: 128, birthdayRoles: 0, foodRoles: 0,
        birthdayMessages: 112, postIndex: 463,
        miaoAvailable: true, installing: false, stage: '',
    })

    assert.ok(rendered.includes('生日贺语'), '应展示生日贺语')
    assert.ok(rendered.includes('112'), '应展示贺语数量')
    assert.ok(rendered.includes('帖子索引'), '应展示帖子索引')
    assert.ok(rendered.includes('463'), '应展示索引条数')
})

test('文字数据缺失时提示安装', () => {
    const rendered = install.renderAssetStatus({
        totalRoles: 128, birthdayRoles: 112, foodRoles: 121,
        birthdayMessages: 0, postIndex: 0,
        miaoAvailable: true, installing: false, stage: '',
    })

    // 图片齐全但文字缺失，仍应提示安装
    assert.ok(rendered.includes('尚未下载'), '文字缺失也应提示下载')
})

test('生日贺语与贺图在同一次抓取中完成，不重复请求', () => {
    const source = fs.readFileSync(new URL('../apps/install.js', import.meta.url), 'utf8')

    // updateBirthdayData 每次会抓 8 个年份页面（约 12 秒），
    // 若被调用两次，页面会被完整抓两遍。必须只调用一次。
    const calls = [...source.matchAll(/updateBirthdayData\(/g)]
    assert.equal(calls.length, 1, `updateBirthdayData 应只调用一次，实际 ${calls.length} 次`)

    // 且必须是 downloadImages: true —— 文案与图片共享同一次页面解析
    assert.ok(
        /updateBirthdayData\(\{\s*downloadImages:\s*true\s*\}\)/.test(source),
        '应以 downloadImages: true 一次完成文案与图片'
    )
})

test('安装说明把文字与图片合并为一项', () => {
    const intro = install.INSTALL_INTRO

    assert.ok(intro.includes('生日贺语与贺图'), '文案与图片应合并为一项')
    assert.ok(!intro.includes('文字数据：'), '不应再有独立的文字数据阶段')
})

test('素材目录结构未被破坏', () => {
    assert.ok(fs.existsSync(CHARACTER_DIR), '角色素材目录应存在')

    const dirs = fs.readdirSync(CHARACTER_DIR, { withFileTypes: true })
        .filter(d => d.isDirectory())
    assert.ok(dirs.length > 100, `角色目录数异常：${dirs.length}`)

    // data.json 已按需求删除
    const withJson = dirs.filter(d =>
        fs.existsSync(path.join(CHARACTER_DIR, d.name, 'data.json'))
    )
    assert.equal(withJson.length, 0, 'data.json 应已全部删除')
})
