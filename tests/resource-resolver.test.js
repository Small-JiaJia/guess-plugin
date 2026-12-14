import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

/**
 * 资源解析层测试。
 *
 * 核心约定：本地优先，回落 miao-plugin。
 * 这样删掉与 miao 重复的本地副本后，玩法仍能正常取图；
 * 而生日贺图、特色料理、立绘等 miao 没有的人工素材仍从本地读。
 */

const { resolveCharacterFile, resolveCharacterDir, listCharacterFiles, isMiaoAvailable } =
    await import('../apps/shared/resource-resolver.js')
const { CHARACTER_DIR, PLUGIN_ROOT } = await import('../apps/shared/paths.js')
const MIAO_DIR = path.join(PLUGIN_ROOT, '..', 'miao-plugin', 'resources', 'meta-gs', 'character')

/** 找一个本地与 miao 都存在的角色，用于回落测试 */
function findSharedRole() {
    if (!isMiaoAvailable()) return null
    for (const d of fs.readdirSync(CHARACTER_DIR, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const localFace = path.join(CHARACTER_DIR, d.name, 'imgs', 'face.webp')
        const miaoFace = path.join(MIAO_DIR, d.name, 'imgs', 'face.webp')
        if (fs.existsSync(localFace) && fs.existsSync(miaoFace)) return d.name
    }
    return null
}

test('本地文件优先于 miao', async () => {
    const role = findSharedRole()
    if (!role) return // 没有 miao 环境时跳过

    const p = resolveCharacterFile(role, 'imgs', 'face.webp')
    assert.ok(p, '应能解析到 face.webp')
    assert.ok(p.startsWith(CHARACTER_DIR), `本地存在时应返回本地路径，实际：${p}`)
})

test('本地缺失时回落到 miao', async () => {
    if (!isMiaoAvailable()) return

    // 找一个本地已删、miao 仍有的文件
    let found = null
    for (const d of fs.readdirSync(CHARACTER_DIR, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        for (const sub of ['imgs', 'icons']) {
            const miaoSub = path.join(MIAO_DIR, d.name, sub)
            if (!fs.existsSync(miaoSub)) continue
            for (const f of fs.readdirSync(miaoSub)) {
                const localFile = path.join(CHARACTER_DIR, d.name, sub, f)
                if (!fs.existsSync(localFile)) {
                    found = { role: d.name, sub, f }
                    break
                }
            }
            if (found) break
        }
        if (found) break
    }
    assert.ok(found, '应能找到本地缺失、miao 存在的文件')

    const p = resolveCharacterFile(found.role, found.sub, found.f)
    assert.ok(p, `${found.role}/${found.sub}/${found.f} 应回落到 miao`)
    assert.ok(p.includes('miao-plugin'), `应返回 miao 路径，实际：${p}`)
})

test('两边都没有时返回 null', async () => {
    assert.equal(resolveCharacterFile('不存在的角色XYZ', 'imgs', 'face.webp'), null)
    assert.equal(resolveCharacterFile('胡桃', 'imgs', '不存在的文件.webp'), null)
    assert.equal(resolveCharacterFile('', 'imgs', 'face.webp'), null)
})

test('listCharacterFiles 合并两个源且本地优先', async () => {
    const role = findSharedRole()
    if (!role) return

    const list = listCharacterFiles(role, 'imgs')
    assert.ok(list.length > 0, '应列出文件')

    // 文件名不重复
    const names = list.map(x => x.file)
    assert.equal(new Set(names).size, names.length, '合并后不应有重名')

    // 本地存在的文件，路径必须是本地
    for (const { file, path: p } of list) {
        const localPath = path.join(CHARACTER_DIR, role, 'imgs', file)
        if (fs.existsSync(localPath)) {
            assert.equal(p, localPath, `${file} 本地存在时应返回本地路径`)
        }
    }
})

test('生日贺图等本地独有素材不受 miao 影响', async () => {
    const { hasBirthdayImages, getBirthdayImagePath } = await import('../apps/image.js')

    // 生日贺图默认不随插件分发（需 #安装猜角色资源 下载），
    // 因此这里只验证「若有本地文件则能正确取到」，不强制要求存在。
    let role = null
    for (const d of fs.readdirSync(CHARACTER_DIR, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const imgs = path.join(CHARACTER_DIR, d.name, 'imgs')
        if (!fs.existsSync(imgs)) continue
        if (fs.readdirSync(imgs).some(f => /^Birthday-\d+\.webp$/i.test(f))) { role = d.name; break }
    }

    if (!role) {
        // 未安装素材时应安全返回 false/null，而不是抛错
        assert.equal(hasBirthdayImages('胡桃'), false)
        assert.equal(getBirthdayImagePath('胡桃', 2024), null)
        return
    }

    assert.equal(hasBirthdayImages(role), true)
    const p = getBirthdayImagePath(role, 2024)
    assert.ok(p, '应能取到生日贺图路径')
    assert.ok(p.startsWith(CHARACTER_DIR), '生日贺图应来自本地')
})

test('checkImageExists 对 birthday 模式安全（未安装时返回 false）', async () => {
    const { checkImageExists, hasBirthdayImages } = await import('../apps/image.js')

    // 找有生日贺图的角色；没有（未安装）时验证安全返回
    let role = null
    for (const d of fs.readdirSync(CHARACTER_DIR, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        const imgs = path.join(CHARACTER_DIR, d.name, 'imgs')
        if (!fs.existsSync(imgs)) continue
        if (fs.readdirSync(imgs).some(f => /^Birthday-\d+\.webp$/i.test(f))) { role = d.name; break }
    }

    if (role) {
        assert.equal(checkImageExists('birthday', role), true, 'birthday 模式应返回 true')
    } else {
        // 素材未安装：必须返回 false 而不是落入其它分支误判
        assert.equal(checkImageExists('birthday', '胡桃'), false, '未安装时应返回 false')
        assert.equal(hasBirthdayImages('胡桃'), false)
    }
})
