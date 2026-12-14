import assert from 'node:assert/strict'
import test from 'node:test'
import roleData from '../data/roleId.js'

/**
 * 别名表的健康性约束。
 *
 * 别名是「玩家输入 -> 角色」的匹配表，不是展示文案：
 *   aliasMap["骚狐狸"] = "八重神子"
 * 一旦收录，就等于插件认可了这个说法。因此别名必须健康阳光，
 * 不带性暗示、侮辱性、真人姓名或死亡疾病梗。
 *
 * 这些别名没有稳定的自动来源（genshin-db 只给 id/name/star 等，
 * 给不出「团长」「男爷」这类社区称呼），只能人工维护 + 测试守护。
 */

/** 明确禁止的别名（已清理，防止回潮） */
const FORBIDDEN = [
    // 性暗示 / 低俗
    '肉身解咒', '肉身解咒真君', '打桩机', '屁斜剑法',
    '白色史莱姆', '白史莱姆', '奶香一刀',
    '牛子哥', '牛子', '骚狐狸', '腋兰', '小姨子',
    '梦魔', '魅魔', '牛头人',
    // 真人姓名（与角色无关，易引争议）
    '卢本伟', '罗翔',
    // 死亡 / 疾病梗
    '火化', '抬棺的', '牢大',
    // 脏话谐音
    '伞兵',
]

test('别名表不含已清理的不健康别名', () => {
    const present = []
    for (const [id, names] of Object.entries(roleData)) {
        if (!Array.isArray(names)) continue
        for (const alias of names) {
            if (FORBIDDEN.includes(alias)) present.push(`${names[0]}(${id}) -> ${alias}`)
        }
    }
    assert.deepEqual(present, [], `发现不健康别名：\n  ${present.join('\n  ')}`)
})

test('每个角色条目都有非空主名', () => {
    const broken = []
    for (const [id, names] of Object.entries(roleData)) {
        if (!Array.isArray(names) || !names.length || !names[0]) {
            broken.push(`${id}: ${JSON.stringify(names)}`)
        }
    }
    assert.deepEqual(broken, [], `存在空主名条目：\n  ${broken.join('\n  ')}`)
})

test('游戏 ID 唯一，不因重复 key 静默覆盖', async () => {
    // 历史上 10000000 被 7 个角色复用，导致前面的别名全部丢失。
    // 这里从源码层面检查，因为对象字面量重复 key 在运行时已看不到。
    const fs = await import('node:fs')
    const src = fs.readFileSync(
        new URL('../data/roleId.js', import.meta.url),
        'utf-8'
    )

    // 只检查注释块外的生效条目
    let inComment = false
    const ids = []
    for (const line of src.split('\n')) {
        if (/^\s*\/\*/.test(line)) { inComment = true; continue }
        if (/^\s*\*\//.test(line)) { inComment = false; continue }
        if (inComment) continue
        const m = line.match(/^\s*"?(-?\d+)"?:\s*\[/)
        if (m) ids.push(m[1])
    }

    const seen = new Map()
    for (const id of ids) seen.set(id, (seen.get(id) || 0) + 1)
    const dups = [...seen.entries()].filter(([, c]) => c > 1).map(([id, c]) => `${id} x${c}`)
    assert.deepEqual(dups, [], `ID 重复（后者会覆盖前者）：${dups.join(', ')}`)
})

test('主角的常用别名可用', () => {
    const zj = roleData['10000000']
    assert.ok(zj, '主角条目应存在')
    for (const alias of ['旅行者', '爷', '风主', '岩主', '荣誉骑士']) {
        assert.ok(zj.includes(alias), `主角应包含别名「${alias}」`)
    }
})

test('角色本名与常见官方称呼保留', () => {
    // 清理时不能误删正常称呼
    const expect = {
        '10000003': ['琴', '团长', '代理团长', '蒲公英骑士'],
        '10000014': ['芭芭拉', '闪耀偶像'],
        '10000031': ['菲谢尔', '皇女', '奥兹'],
        '10000046': ['胡桃', '往生堂堂主', '堂主'],
        '10000073': ['纳西妲', '草神', '小吉祥草王'],
    }
    for (const [id, aliases] of Object.entries(expect)) {
        const names = roleData[id]
        assert.ok(names, `角色 ${id} 应存在`)
        for (const a of aliases) {
            assert.ok(names.includes(a), `${names[0]} 应保留「${a}」`)
        }
    }
})
