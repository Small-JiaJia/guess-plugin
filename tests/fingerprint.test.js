import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
    createFingerprintStore,
    fileMd5,
    fileSha1,
    bufferMd5,
    bufferSha1,
} from '../apps/shared/fingerprint.js'

/** 建一个临时仓库，避免污染真实 cache */
function tempStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-test-'))
    const file = path.join(dir, 'fp.json')
    return { store: createFingerprintStore(file), dir, file }
}

test('fileMd5 / fileSha1 对同一内容稳定，对不同内容有别', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-hash-'))
    const a = path.join(dir, 'a.bin')
    const b = path.join(dir, 'b.bin')
    try {
        fs.writeFileSync(a, 'hello')
        fs.writeFileSync(b, 'hello')
        assert.equal(await fileMd5(a), await fileMd5(b))
        assert.equal(await fileSha1(a), await fileSha1(b))

        fs.writeFileSync(b, 'world')
        assert.notEqual(await fileMd5(a), await fileMd5(b))

        // 不存在的文件安全返回 null
        assert.equal(await fileMd5(path.join(dir, 'nope.bin')), null)
        assert.equal(await fileSha1(path.join(dir, 'nope.bin')), null)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('buffer 哈希与文件哈希一致', async () => {
    const buffer = Buffer.from('content-for-hash')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-buf-'))
    const file = path.join(dir, 'x.bin')
    try {
        fs.writeFileSync(file, buffer)
        assert.equal(bufferMd5(buffer), await fileMd5(file))
        assert.equal(bufferSha1(buffer), await fileSha1(file))
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('verify 对缺失文件返回 missing', async () => {
    const { store, dir } = tempStore()
    try {
        const result = await store.verify('k', path.join(dir, 'nope.webp'))
        assert.equal(result.valid, false)
        assert.equal(result.reason, 'missing')
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('verify 对过小文件返回 too-small', async () => {
    const { store, dir } = tempStore()
    const file = path.join(dir, 'tiny.webp')
    try {
        fs.writeFileSync(file, Buffer.alloc(10))
        const result = await store.verify('k', file, { minBytes: 1024 })
        assert.equal(result.valid, false)
        assert.equal(result.reason, 'too-small')
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('无指纹记录时返回 no-fingerprint（而非静默通过）', async () => {
    const { store, dir } = tempStore()
    const file = path.join(dir, 'x.webp')
    try {
        fs.writeFileSync(file, Buffer.alloc(2048, 1))
        const result = await store.verify('k', file, { minBytes: 1024 })
        assert.equal(result.valid, false)
        assert.equal(result.reason, 'no-fingerprint')
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('record 后 verify 通过；内容改变则报 hash-mismatch', async () => {
    const { store, dir } = tempStore()
    const file = path.join(dir, 'x.webp')
    try {
        const content = Buffer.alloc(2048, 7)
        fs.writeFileSync(file, content)
        const recorded = await store.record('k', file, { source: 'test' })
        assert.ok(recorded)
        assert.equal(recorded.size, 2048)
        assert.ok(recorded.hash)

        assert.equal((await store.verify('k', file, { minBytes: 1024 })).valid, true)

        // 等大小但内容不同 —— 只有内容指纹能发现
        const tampered = Buffer.from(content)
        tampered[10] = 99
        fs.writeFileSync(file, tampered)
        const bad = await store.verify('k', file, { minBytes: 1024 })
        assert.equal(bad.valid, false)
        assert.equal(bad.reason, 'hash-mismatch')
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('大小变化能快速判定为异常', async () => {
    const { store, dir } = tempStore()
    const file = path.join(dir, 'x.webp')
    try {
        fs.writeFileSync(file, Buffer.alloc(4096, 3))
        await store.record('k', file)
        fs.writeFileSync(file, Buffer.alloc(2048, 3))
        const result = await store.verify('k', file, { minBytes: 1024 })
        assert.equal(result.valid, false)
        assert.equal(result.reason, 'size-mismatch')
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('set 为增量合并，不会丢掉已有字段', async () => {
    const { store, dir } = tempStore()
    try {
        store.set('k', { hash: 'aaa', icon: 'UI_1' })
        store.set('k', { etag: '"x"' })
        const record = store.get('k')
        assert.equal(record.hash, 'aaa', 'hash 不应被覆盖丢失')
        assert.equal(record.icon, 'UI_1')
        assert.equal(record.etag, '"x"')
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('save 后可由新实例读回（持久化）', async () => {
    const { store, file, dir } = tempStore()
    try {
        store.set('k', { hash: 'abc', size: 123 })
        assert.equal(store.save(), true)

        const reopened = createFingerprintStore(file)
        assert.deepEqual(reopened.get('k'), { hash: 'abc', size: 123 })
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('指纹文件损坏时安全降级为空仓库', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bad-'))
    const file = path.join(dir, 'fp.json')
    try {
        fs.writeFileSync(file, '{ 这不是合法 JSON')
        const store = createFingerprintStore(file)
        assert.deepEqual(store.all(), {})
        // 仍然可以正常使用
        store.set('k', { hash: 'x' })
        assert.equal(store.get('k').hash, 'x')
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test('remove 能删除记录', async () => {
    const { store, dir } = tempStore()
    try {
        store.set('k', { hash: 'x' })
        store.remove('k')
        assert.equal(store.get('k'), null)
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})
