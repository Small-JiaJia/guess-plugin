import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * 角色名自动生成层（第一层）测试。
 *
 * 这一层从 genshin-db 生成官方词（英文名/称号/命之座），
 * 与人工层 data/roleId.js 合并使用，人工层优先。
 */

async function load() {
    const mod = await import('../apps/data/role-data-auto.js')
    const genshindb = (await import('genshin-db')).default
    return { mod, genshindb }
}

test('majorVersion 把版本号归入大版本', async () => {
    const { mod } = await load()
    assert.equal(mod.majorVersion('1.3'), '1.0')
    assert.equal(mod.majorVersion('6.0'), '6.0')
    assert.equal(mod.majorVersion(6), '6.0')
    assert.equal(mod.majorVersion(1.2), '1.0')
    assert.equal(mod.majorVersion(undefined), null)
    assert.equal(mod.majorVersion(''), null)
})

test('buildOfficialAliases 产出主名 + 英文名 + 专属设定词', async () => {
    const { mod } = await load()
    const names = mod.buildOfficialAliases(
        '胡桃',
        { title: '雪霁梅香', astro: '引蝶座', cncv: '陶典' },
        { en: 'Hu Tao' }
    )
    assert.equal(names[0], '胡桃', '主名必须排第一')
    assert.ok(names.includes('Hu Tao'))
    assert.ok(names.includes('hu tao'), '应含小写变体')
    assert.ok(names.includes('HuTao'), '应含去空格变体')
    assert.ok(names.includes('雪霁梅香'))
    assert.ok(names.includes('引蝶座'))
})

test('buildOfficialAliases 过滤占位符', async () => {
    const { mod } = await load()
    const names = mod.buildOfficialAliases('测试', {
        title: '——',
        astro: '',
        cncv: '?',
    })
    assert.deepEqual(names, ['测试'], '占位符不应进别名表')
})

test('地区与所属一律不进别名（都是地点/组织语义）', async () => {
    const { mod, genshindb } = await load()
    const r = mod.buildAutoRoleData(genshindb)

    const cd = await import('../apps/data/character-data.js')
    const generated = cd.buildFromGenshinDb()

    // 收集全部地点/组织词
    const placeWords = new Set()
    for (const d of Object.values(generated)) {
        if (d?.region && d.region !== '——') placeWords.add(d.region.trim())
        if (d?.allegiance && d.allegiance !== '——') placeWords.add(d.allegiance.trim())
    }
    assert.ok(placeWords.size > 50, '应能取到大量地点/组织词')

    const leaked = []
    for (const [role, names] of Object.entries(r.all)) {
        for (const n of names) {
            if (placeWords.has(n)) leaked.push(`${n} -> ${role}`)
        }
    }
    assert.deepEqual(leaked, [], `地点/组织词不应进别名：\n  ${leaked.join('\n  ')}`)
})

test('即使某所属只对应一个角色，也不收录（唯一性不等于归属）', async () => {
    const { mod, genshindb } = await load()
    const r = mod.buildAutoRoleData(genshindb)

    const cd = await import('../apps/data/character-data.js')
    const generated = cd.buildFromGenshinDb()

    // 往生堂在数据里只挂胡桃，但玩家输入「往生堂」可能想的是钟离
    const hutao = generated['胡桃']
    assert.equal(hutao?.allegiance, '往生堂')
    assert.ok(!r.all['胡桃'].includes('往生堂'), '「往生堂」是组织名，不应进胡桃别名')

    // 同理：须弥教令院只挂艾尔海森，但该机构角色众多
    assert.ok(!r.all['艾尔海森'].includes('须弥教令院'), '「须弥教令院」不应进别名')
    // 闲云的奥藏山是地名
    assert.ok(!r.all['闲云'].includes('奥藏山'), '「奥藏山」是地名，不应进别名')
})

test('自动层不再输出 shared（#提示 直读 characterData）', async () => {
    const { mod, genshindb } = await load()
    const r = mod.buildAutoRoleData(genshindb)

    assert.equal(r.shared, undefined, 'shared 层已移除')
    assert.ok(r.all, 'all 应存在')
    assert.ok(r.multiValue, 'multiValue 应存在')

    // 导出的函数也应一并移除
    assert.equal(typeof mod.buildSharedHints, 'undefined', 'buildSharedHints 已删除')
})

test('自动层按大版本分组且版本有序', async () => {
    const { mod, genshindb } = await load()
    const r = mod.buildAutoRoleData(genshindb)

    assert.ok(r.meta.characters > 100, `角色数异常：${r.meta.characters}`)
    const versions = Object.keys(r.byVersion)
    assert.ok(versions.includes('1.0'))
    assert.ok(versions.length >= 6, `版本数异常：${versions.length}`)

    // 数值升序
    const nums = versions.filter(v => v !== '未知').map(Number.parseFloat)
    const sorted = [...nums].sort((a, b) => a - b)
    assert.deepEqual(nums, sorted, '版本应按数值升序')

    // 每个角色都有名称列表且主名非空
    for (const [ver, roles] of Object.entries(r.byVersion)) {
        for (const [name, names] of Object.entries(roles)) {
            assert.ok(Array.isArray(names) && names.length > 0, `${ver}/${name} 名称为空`)
            assert.equal(names[0], name, `${ver}/${name} 主名应排第一`)
        }
    }
})

test('一个名称对应多个角色时记为 multiValue，不进唯一别名', async () => {
    const { mod, genshindb } = await load()
    const r = mod.buildAutoRoleData(genshindb)

    // 同一名称不能指向两个角色（否则 aliasMap 会随机命中）
    const nameToRoles = {}
    for (const [role, names] of Object.entries(r.all)) {
        for (const n of names) (nameToRoles[n] ||= []).push(role)
    }
    const dups = Object.entries(nameToRoles).filter(([, roles]) => roles.length > 1)
    assert.deepEqual(dups.map(([n]) => n), [], '唯一别名层不应有跨角色重复')

    // CV 配音多角色属正常，应保留在 multiValue 而非被丢弃
    assert.ok(r.multiValue['陶典'], '陶典应记录为多值名称')
    assert.ok(r.multiValue['陶典'].includes('胡桃'))
    assert.ok(r.multiValue['陶典'].includes('杜林'))
    assert.ok(!r.all['胡桃'].includes('陶典'), '多值名称不进胡桃的唯一别名')

    // 多值名称不应出现在任何角色的唯一别名里
    for (const [n] of Object.entries(r.multiValue)) {
        assert.equal(nameToRoles[n], undefined, `多值名称「${n}」不该出现在唯一别名层`)
    }
})

test('英文名通过 id 桥接取得（不受语言切换影响）', async () => {
    const { mod, genshindb } = await load()
    const r = mod.buildAutoRoleData(genshindb)

    // 胡桃的英文名必须是 Hu Tao，而不是中文「胡桃」
    assert.ok(r.all['胡桃'].includes('Hu Tao'), `胡桃英文名缺失：${JSON.stringify(r.all['胡桃'])}`)
    assert.ok(r.all['甘雨'].includes('Ganyu'), `甘雨英文名缺失：${JSON.stringify(r.all['甘雨'])}`)
    assert.ok(r.all['钟离'].includes('Zhongli'), `钟离英文名缺失：${JSON.stringify(r.all['钟离'])}`)
})

test('toAliasMap 产出可直接用于匹配的映射', async () => {
    const { mod, genshindb } = await load()
    const r = mod.buildAutoRoleData(genshindb)
    const { roleNames, aliasMap } = mod.toAliasMap(r.all)

    assert.equal(roleNames.length, Object.keys(r.all).length)
    assert.equal(aliasMap['胡桃'], '胡桃')
    assert.equal(aliasMap['Hu Tao'], '胡桃')
    assert.equal(aliasMap['雪霁梅香'], '胡桃')
})

test('mergeWithManual 保证人工层优先', async () => {
    const { mod } = await load()

    const auto = { '胡桃': ['胡桃', 'Hu Tao', '雪霁梅香'] }
    const manual = { '10000046': ['胡桃', '桃', '核桃', '蝴蝶'] }

    const merged = mod.mergeWithManual(manual, auto)
    const names = merged['胡桃']

    // 人工层词保留
    assert.ok(names.includes('桃'))
    assert.ok(names.includes('核桃'))
    assert.ok(names.includes('蝴蝶'))
    // 自动层词补充进来
    assert.ok(names.includes('Hu Tao'))
    assert.ok(names.includes('雪霁梅香'))
    // 无重复
    assert.equal(new Set(names).size, names.length)
})
