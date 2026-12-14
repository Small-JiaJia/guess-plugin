import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'

import {
    getCharacterData,
    _internals,
    _resetForTests,
} from '../apps/data/character-data.js'

const {
    toDataJsonShape,
    buildFromGenshinDb,
    mergeData,
    normalizeBirthday,
    isPlaceholder,
} = _internals

test('normalizeBirthday 把 "7/5" 转成 "7-5" 并去掉前导零', () => {
    assert.equal(normalizeBirthday('7/5'), '7-5')
    assert.equal(normalizeBirthday('12/31'), '12-31')
    assert.equal(normalizeBirthday('07/05'), '7-5')
    // 已是短横线格式也应接受
    assert.equal(normalizeBirthday('9-26'), '9-26')
    // 非法输入返回 null
    assert.equal(normalizeBirthday('-'), null)
    assert.equal(normalizeBirthday(''), null)
    assert.equal(normalizeBirthday(null), null)
    assert.equal(normalizeBirthday('7月5日'), null)
})

test('isPlaceholder 识别 genshin-db 的占位值', () => {
    assert.equal(isPlaceholder('？？？'), true)
    assert.equal(isPlaceholder('???'), true)
    assert.equal(isPlaceholder('?'), true)
    assert.equal(isPlaceholder(''), true)
    assert.equal(isPlaceholder('   '), true)
    assert.equal(isPlaceholder('金杯座'), false)
    assert.equal(isPlaceholder('？？？座'), false)
    assert.equal(isPlaceholder(null), false)
})

test('toDataJsonShape 完成字段映射与枚举转换', () => {
    const shaped = toDataJsonShape({
        id: 10000014,
        name: '芭芭拉',
        title: '闪耀偶像',
        rarity: 4,
        elementType: 'ELEMENT_HYDRO',
        weaponType: 'WEAPON_CATALYST',
        affiliation: '西风教会',
        birthdaymmdd: '7/5',
        constellation: '金杯座',
        description: '描述',
        cv: { chinese: '宋媛媛', japanese: '鬼头明里' },
        region: '蒙德',
        version: '1.0',
    })

    assert.equal(shaped.id, 10000014)
    assert.equal(shaped.name, '芭芭拉')
    assert.equal(shaped.star, 4)
    // 枚举转小写短名，供 getExtraData 的映射表使用
    assert.equal(shaped.elem, 'hydro')
    assert.equal(shaped.weapon, 'catalyst')
    assert.equal(shaped.birth, '7-5')
    assert.equal(shaped.astro, '金杯座')
    assert.equal(shaped.cncv, '宋媛媛')
    assert.equal(shaped.jpcv, '鬼头明里')
    assert.equal(shaped.ver, 1)
})

test('toDataJsonShape 剔除占位符字段而非写入无效值', () => {
    const shaped = toDataJsonShape({
        name: '哥伦比娅',
        constellation: '？？？',
        title: '真实称号',
    })
    // 占位符必须被剔除，交由本地数据回填
    assert.equal('astro' in shaped, false)
    assert.equal(shaped.title, '真实称号')
})

test('toDataJsonShape 对缺失字段安全', () => {
    assert.equal(toDataJsonShape(null), null)
    assert.equal(toDataJsonShape({}), null)
    const minimal = toDataJsonShape({ name: '测试角色' })
    assert.equal(minimal.name, '测试角色')
    // 未提供的字段不应出现，避免覆盖本地值
    assert.equal('elem' in minimal, false)
    assert.equal('birth' in minimal, false)
})

test('buildFromGenshinDb 能构建足量角色且字段正确', () => {
    const result = buildFromGenshinDb()
    const names = Object.keys(result)
    assert.ok(names.length > 100, `角色数应充足，实际 ${names.length}`)

    const barbara = result['芭芭拉']
    assert.ok(barbara, '芭芭拉 应存在')
    assert.equal(barbara.star, 4)
    assert.equal(barbara.elem, 'hydro')
    assert.equal(barbara.birth, '7-5')
    assert.equal(barbara.astro, '金杯座')

    // 每个条目都必须有 name 与 star
    for (const [name, info] of Object.entries(result)) {
        assert.ok(name, '角色名不应为空')
        assert.ok(info.star === 4 || info.star === 5, `${name} 星级异常: ${info.star}`)
    }
})

test('buildFromGenshinDb 不产出占位符命之座', () => {
    const result = buildFromGenshinDb()
    for (const [name, info] of Object.entries(result)) {
        if (!info.astro) continue
        assert.equal(isPlaceholder(info.astro), false, `${name} 的命之座是占位符: ${info.astro}`)
    }
})

test('mergeData 以 genshin-db 为唯一数据源', () => {
    const generated = {
        '芭芭拉': { id: 10000014, name: '芭芭拉', star: 4, elem: 'hydro' },
    }
    const merged = mergeData(generated)

    assert.equal(merged['芭芭拉'].star, 4)
    assert.equal(merged['芭芭拉'].elem, 'hydro')
    assert.equal(merged['芭芭拉'].id, 10000014)
})

test('mergeData 不再合并本地 data.json（该文件已全部删除）', () => {
    // 即使传入 localReader，也不应再把本地复杂字段并入结果
    const generated = { '芭芭拉': { name: '芭芭拉', star: 4 } }
    const localReader = () => ({
        name: '芭芭拉',
        star: 4,
        talent: { a: {} },
        cons: {},
        materials: {},
    })
    const merged = mergeData(generated, localReader)

    assert.equal(merged['芭芭拉'].talent, undefined, 'talent 不应被合并')
    assert.equal(merged['芭芭拉'].materials, undefined, 'materials 不应被合并')
    assert.equal(merged['芭芭拉'].star, 4)
})

test('mergeData 对空输入安全', () => {
    assert.deepEqual(mergeData({}), {})
    assert.deepEqual(mergeData(null), {})
    assert.deepEqual(mergeData(undefined), {})
})

test('运行时数据源可同步读取，且基础字段可用', () => {
    _resetForTests()
    const barbara = getCharacterData('芭芭拉')
    assert.ok(barbara, '芭芭拉 应存在')
    assert.equal(barbara.star, 4)
    assert.equal(barbara.birth, '7-5')
    // 数据全部来自 cache，不再依赖角色目录下的 data.json
    assert.equal(barbara.talent, undefined, '不再合并本地复杂字段')

    // 未知角色返回 null 而不是抛错
    assert.equal(getCharacterData('不存在的角色'), null)
})

test('characterData.json 已生成且不含 genshin-db 占位符', () => {
    const dataPath = _internals.DATA_JSON
    if (!fs.existsSync(dataPath)) {
        // 未生成时跳过（首次运行由启动钩子负责生成）
        return
    }
    const parsed = JSON.parse(fs.readFileSync(dataPath, 'utf-8'))
    const names = Object.keys(parsed)
    assert.ok(names.length > 100, `生成文件角色数应充足，实际 ${names.length}`)

    // 只校验「？？」这类占位符；空字符串来自本地 data.json 的真实记录，属正常数据
    for (const [name, info] of Object.entries(parsed)) {
        for (const [key, value] of Object.entries(info)) {
            if (typeof value !== 'string') continue
            assert.equal(/^[?？]+$/.test(value.trim()), false, `${name}.${key} 含占位符: ${value}`)
        }
    }
})

test('生成的 birth 字段均符合 M-D 格式', () => {
    _resetForTests()
    const data = buildFromGenshinDb()
    for (const [name, info] of Object.entries(data)) {
        if (!info.birth) continue
        assert.match(info.birth, /^\d{1,2}-\d{1,2}$/, `${name} 的 birth 格式异常: ${info.birth}`)
        const [month, day] = info.birth.split('-').map(Number)
        assert.ok(month >= 1 && month <= 12, `${name} 月份越界: ${month}`)
        assert.ok(day >= 1 && day <= 31, `${name} 日期越界: ${day}`)
    }
})
