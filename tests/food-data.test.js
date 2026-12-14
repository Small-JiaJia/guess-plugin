import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import {
    getRoleInfo,
    getAllRoleInfo,
    _internals,
    _resetForTests,
} from '../apps/data/food-data.js'

const { mergeData, renderJsModule, normalizeInfo, buildFromGenshinDb } = _internals

test('normalizeInfo 补齐缺省字段并剔除空白', () => {
    assert.deepEqual(
        normalizeInfo({ region: ' 蒙德 ', specialDish: ' 魔法肉酱面 ', icon: 'UI_ItemIcon_1' }),
        { region: '蒙德', specialDish: '魔法肉酱面', icon: 'UI_ItemIcon_1' }
    )
    // 空字符串、纯空白都应归一为 null
    assert.deepEqual(
        normalizeInfo({ region: '', specialDish: '   ', icon: '' }),
        { region: '其他', specialDish: null, icon: null }
    )
    // 非对象输入不应抛错
    assert.deepEqual(normalizeInfo(null), { region: '其他', specialDish: null, icon: null })
})

test('mergeData 以自动源为准，同时保留本地独有条目', () => {
    const existing = {
        '刻晴': { region: '璃月', specialDish: '绝地求生烤鱼', icon: null },
        '雷电将军': { region: '稻妻', specialDish: null, icon: null },
    }
    const generated = {
        '刻晴': { region: '璃月', specialDish: '绝境求生烤鱼', icon: 'UI_ItemIcon_108145' },
        '重云': { region: '璃月', specialDish: '山珍凉卤面', icon: 'UI_ItemIcon_108144' },
    }

    const merged = mergeData(generated, existing)

    // 自动源纠正错字
    assert.equal(merged['刻晴'].specialDish, '绝境求生烤鱼')
    assert.equal(merged['刻晴'].icon, 'UI_ItemIcon_108145')
    // 新增角色被纳入
    assert.equal(merged['重云'].specialDish, '山珍凉卤面')
    // 本地独有条目保留
    assert.equal(merged['雷电将军'].region, '稻妻')
    assert.equal(merged['雷电将军'].specialDish, null)
})

test('mergeData 在自动源缺地区时沿用本地地区', () => {
    const merged = mergeData(
        { '丝柯克': { region: null, specialDish: '「暗渊之获」', icon: 'UI_ItemIcon_108814' } },
        { '丝柯克': { region: '其他', specialDish: null, icon: null } }
    )
    assert.equal(merged['丝柯克'].region, '其他')
    assert.equal(merged['丝柯克'].specialDish, '「暗渊之获」')
})

test('mergeData 在自动源为空时完整保留本地数据', () => {
    const existing = { '芭芭拉': { region: '蒙德', specialDish: '辣味时蔬烩肉', icon: 'X' } }
    const merged = mergeData({}, existing)
    assert.deepEqual(merged['芭芭拉'], { region: '蒙德', specialDish: '辣味时蔬烩肉', icon: 'X' })
})

test('mergeData 保证 genshin-db 未收录的角色仍然存在', () => {
    const merged = mergeData({ '芭芭拉': { region: '蒙德', specialDish: '辣味时蔬烩肉', icon: 'I' } }, {})
    // 这些角色游戏内确实没有特色料理，但不应从数据中消失
    for (const name of ['旅行者', '空', '荧', '雷电将军']) {
        assert.ok(merged[name], `${name} 应存在`)
        assert.equal(merged[name].specialDish, null)
    }
})

test('renderJsModule 生成合法且可解析的 JS 模块', async () => {
    const source = renderJsModule({
        '芭芭拉': { region: '蒙德', specialDish: '辣味时蔬烩肉', icon: 'I' },
        '迪卢克': { region: '蒙德', specialDish: '「蒙德往事」', icon: 'I' },
        '旅行者': { region: '其他', specialDish: null, icon: null },
    })

    assert.match(source, /export default \{/)
    assert.match(source, /'芭芭拉': \{ region: '蒙德', specialDish: '辣味时蔬烩肉' \},/)
    assert.match(source, /'迪卢克': \{ region: '蒙德', specialDish: '「蒙德往事」' \},/)
    // null 原样输出
    assert.match(source, /'旅行者': \{ region: '其他', specialDish: null \},/)

    // 真正落地为 .mjs 再 import，确认语法合法且能回读出数据
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'guess-food-'))
    const tempFile = path.join(tempDir, 'sample.mjs')
    try {
        fs.writeFileSync(tempFile, source + '\n', 'utf-8')
        const mod = await import(pathToFileURL(tempFile).href)
        assert.deepEqual(Object.keys(mod.default).sort(), ['旅行者', '迪卢克', '芭芭拉'].sort())
        assert.equal(mod.default['芭芭拉'].specialDish, '辣味时蔬烩肉')
        assert.equal(mod.default['旅行者'].specialDish, null)
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true })
    }
})

test('buildFromGenshinDb 能解析出特色料理与图标', () => {
    const { result } = buildFromGenshinDb()
    const names = Object.keys(result)

    assert.ok(names.length > 100, `应解析出足量特色料理，实际 ${names.length}`)

    // 抽样校验已知正确值
    assert.equal(result['芭芭拉'].specialDish, '辣味时蔬烩肉')
    assert.equal(result['芭芭拉'].icon, 'UI_ItemIcon_108040')
    assert.equal(result['刻晴'].specialDish, '绝境求生烤鱼')
    assert.equal(result['重云'].specialDish, '山珍凉卤面')

    // 所有条目都必须有料理名
    for (const [name, info] of Object.entries(result)) {
        assert.ok(info.specialDish, `${name} 缺少料理名`)
    }
})

test('运行时数据源可同步读取，且包含特色料理', () => {
    _resetForTests()
    const all = getAllRoleInfo()
    assert.ok(Object.keys(all).length > 0, '应加载到数据')

    const barbara = getRoleInfo('芭芭拉')
    assert.ok(barbara, '芭芭拉 应存在')
    assert.equal(barbara.specialDish, '辣味时蔬烩肉')

    // 未知角色返回 null 而不是抛错
    assert.equal(getRoleInfo('不存在的角色'), null)
})

// ---------- 下载风控 ----------

test('节流保证相邻请求间隔不低于下限', async () => {
    const { minInterval } = _internals.throttleConfig
    const stamps = []
    for (let i = 0; i < 4; i++) {
        await _internals.throttle()
        stamps.push(Date.now())
    }
    const gaps = stamps.slice(1).map((t, i) => t - stamps[i])
    for (const gap of gaps) {
        assert.ok(gap >= minInterval, `间隔 ${gap}ms 低于下限 ${minInterval}ms`)
    }
})

test('并发度被限制在安全范围内', () => {
    const config = _internals.throttleConfig
    assert.ok(config.concurrency <= 2, `并发 ${config.concurrency} 过高，易触发风控`)
    assert.ok(config.minInterval >= 300, '请求间隔过小，易触发风控')
    assert.ok(config.retry <= 3, '重试次数过多会放大请求量')
})

test('指纹校验能识别缺失、过小、篡改与图标变更', async () => {
    const { iconIsValid, fingerprints, CHARACTER_DIR } = _internals
    const role = '芭芭拉'
    const icon = 'UI_ItemIcon_108040'
    const target = path.join(CHARACTER_DIR, role, 'imgs', 'food.webp')

    // food.webp 不随插件分发（需 #安装猜角色资源 下载），
    // 因此这里自行创建一个足够大的临时文件来验证指纹逻辑。
    const imgsDir = path.join(CHARACTER_DIR, role, 'imgs')
    const createdDir = !fs.existsSync(imgsDir)
    const createdFile = !fs.existsSync(target)
    fs.mkdirSync(imgsDir, { recursive: true })
    // 用随机字节填充到 20KB，确保超过 minBytes 阈值
    if (createdFile) {
        fs.writeFileSync(target, Buffer.alloc(20 * 1024, 0x42))
    }

    // 确保该角色已登记指纹（存量数据可能尚未建立记录）
    const backup = fingerprints.get(role)
    try {
        if (!backup?.hash) await fingerprints.record(role, target, { icon, source: 'test' })

        // 指纹一致 => 有效，无需联网
        assert.equal((await iconIsValid(role, icon)).valid, true)

        // 图标名不一致（角色换了特色料理）=> 必须重下
        assert.equal((await iconIsValid(role, 'UI_ItemIcon_OTHER')).reason, 'icon-changed')

        // 内容被篡改（等大小改字节）=> 必须重下
        const original = fs.readFileSync(target)
        const tampered = Buffer.from(original)
        tampered[20] ^= 0xFF
        fs.writeFileSync(target, tampered)
        const result = await iconIsValid(role, icon)
        assert.equal(result.valid, false)
        assert.equal(result.reason, 'hash-mismatch')
        fs.writeFileSync(target, original)

        // 恢复后应重新有效
        assert.equal((await iconIsValid(role, icon)).valid, true)
    } finally {
        // 还原指纹记录，避免污染真实缓存
        if (backup) fingerprints.set(role, backup)
        else fingerprints.remove(role)
        fingerprints.save()

        // 清理测试创建的文件，保持仓库干净
        if (createdFile && fs.existsSync(target)) fs.unlinkSync(target)
        if (createdDir && fs.existsSync(imgsDir) && fs.readdirSync(imgsDir).length === 0) {
            fs.rmdirSync(imgsDir)
        }
    }
})

test('指纹记录可持久化并在新实例中读回', () => {
    const { fingerprints, FINGERPRINT_FILE } = _internals
    const backup = fs.existsSync(FINGERPRINT_FILE)
        ? fs.readFileSync(FINGERPRINT_FILE, 'utf-8')
        : null

    try {
        fingerprints.set('__test__', { hash: 'abc123', size: 1 })
        assert.equal(fingerprints.save(), true)

        const raw = JSON.parse(fs.readFileSync(FINGERPRINT_FILE, 'utf-8'))
        assert.deepEqual(raw['__test__'], { hash: 'abc123', size: 1 })
    } finally {
        fingerprints.remove('__test__')
        fingerprints.save()
        if (backup === null) fs.rmSync(FINGERPRINT_FILE, { force: true })
        else fs.writeFileSync(FINGERPRINT_FILE, backup, 'utf-8')
    }
})
