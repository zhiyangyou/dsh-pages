import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dataDir, newId, saveVersion, noteCheck, readMeta, listPages } from '../lib/store.js'

const rootHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsp-history-root-'))
process.env.HOME = process.env.USERPROFILE = rootHome
test.after(() => fs.rmSync(rootHome, { recursive: true, force: true }))

function isolateHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsp-history-'))
  process.env.HOME = process.env.USERPROFILE = home
  t.after(() => {
    process.env.HOME = process.env.USERPROFILE = rootHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  return home
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function writeRawMeta(id, meta) {
  const dir = path.join(dataDir(), id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'meta.json'), typeof meta === 'string' ? meta : JSON.stringify(meta), 'utf8')
}

test('listPages 保留原有 7 个字段且取值正确，并新增 display、template、versions', async (t) => {
  isolateHome(t)
  const p1 = await saveVersion({ title: '初版标题', html: '<p>one</p>', display: 'inline', template: 'report' })
  const p2 = await saveVersion({ pageId: p1.id, title: '二版标题', html: '<p>two</p>', display: 'card', template: 'compare' })
  const p3 = await saveVersion({ pageId: p1.id, title: '三版标题', html: '<p>three</p>', display: 'card', template: 'dashboard' })
  assert.deepEqual([p1.v, p2.v, p3.v], [1, 2, 3])
  await noteCheck(p1.id, 3, { ok: true, detail: 'x'.repeat(2000) }, Buffer.from('jpg'))
  const meta = await readMeta(p1.id)
  const pages = await listPages()
  assert.equal(pages.length, 1)
  const item = pages[0]
  assert.equal(item.id, p1.id)
  assert.equal(typeof item.id, 'string')
  assert.equal(item.title, '三版标题')
  assert.equal(typeof item.title, 'string')
  assert.equal(item.updated, meta.updated)
  assert.equal(typeof item.updated, 'string')
  assert.equal(item.created, meta.created)
  assert.equal(typeof item.created, 'string')
  assert.equal(item.v, 3)
  assert.equal(typeof item.v, 'number')
  assert.equal(item.count, 3)
  assert.equal(typeof item.count, 'number')
  assert.equal(item.thumb, true)
  assert.equal(typeof item.thumb, 'boolean')
  assert.equal(item.display, 'card')
  assert.equal(typeof item.display, 'string')
  assert.equal(item.template, 'dashboard')
  assert.equal(typeof item.template, 'string')
  assert.ok(Array.isArray(item.versions))
})

test('versions 长度等于 count、按 v 升序且每项仅含精简五字段', async (t) => {
  isolateHome(t)
  const p = await saveVersion({ title: '版本一', html: '<p>1</p>', display: 'inline', template: 'report' })
  await saveVersion({ pageId: p.id, title: '版本二', html: '<p>2</p>', display: 'card', template: 'compare' })
  await saveVersion({ pageId: p.id, title: '版本三', html: '<p>3</p>', display: 'inline', template: 'timeline' })
  await noteCheck(p.id, 2, { ok: true, html: 'should-not-leak' }, Buffer.from('thumb2'))
  const plain = await saveVersion({ title: '无模板页', html: '<p>x</p>' })
  const meta = await readMeta(p.id)
  const pages = await listPages()
  const item = pages.find((x) => x.id === p.id)
  assert.ok(item)
  assert.equal(item.count, 3)
  assert.equal(item.versions.length, item.count)
  assert.deepEqual(item.versions.map((x) => x.v), [1, 2, 3])
  assert.deepEqual(item.versions, [
    { v: 1, title: '版本一', created: meta.versions[0].created, thumb: false, template: 'report' },
    { v: 2, title: '版本二', created: meta.versions[1].created, thumb: true, template: 'compare' },
    { v: 3, title: '版本三', created: meta.versions[2].created, thumb: false, template: 'timeline' },
  ])
  for (const v of item.versions) {
    assert.deepEqual(Object.keys(v).sort(), ['created', 'template', 'thumb', 'title', 'v'])
  }
  const plainItem = pages.find((x) => x.id === plain.id)
  assert.ok(plainItem)
  assert.equal(plainItem.template, '')
  assert.equal(plainItem.versions[0].template, '')
})

test('display 为 card/inline 时原样返回，非法或缺失 display 回退为 inline', async (t) => {
  isolateHome(t)
  const pCard = await saveVersion({ title: '卡片页', html: '<p>a</p>', display: 'card' })
  const pInline = await saveVersion({ title: '内联页', html: '<p>b</p>', display: 'inline' })
  const pBad = await saveVersion({ title: '非法 display 页', html: '<p>c</p>', display: 'popup' })
  const rawId = newId()
  writeRawMeta(rawId, {
    id: rawId,
    title: '无 display 字段页',
    display: 'weird-mode',
    created: '2026-01-01T00:00:00.000Z',
    updated: '2026-01-01T00:00:00.000Z',
    versions: [{ v: 1, title: '无 display 字段页', created: '2026-01-01T00:00:00.000Z' }],
  })
  const pages = await listPages()
  const byId = new Map(pages.map((x) => [x.id, x]))
  assert.equal(byId.get(pCard.id).display, 'card')
  assert.equal(byId.get(pInline.id).display, 'inline')
  assert.equal(byId.get(pBad.id).display, 'inline')
  assert.equal(byId.get(rawId).display, 'inline')
  for (const item of pages) {
    assert.equal(typeof item.display, 'string')
    assert.ok(item.display === 'card' || item.display === 'inline')
  }
})

test('listPages 按 updated 降序排列且 listPages(limit) 遵守上限', async (t) => {
  isolateHome(t)
  const p1 = await saveVersion({ title: '最先创建', html: '<p>1</p>' })
  await sleep(30)
  const p2 = await saveVersion({ title: '第二个', html: '<p>2</p>' })
  await sleep(30)
  const p3 = await saveVersion({ title: '第三个', html: '<p>3</p>' })
  const initial = await listPages()
  assert.deepEqual(initial.map((x) => x.id), [p3.id, p2.id, p1.id])
  await sleep(30)
  await saveVersion({ pageId: p1.id, title: '最先创建（已更新）', html: '<p>1b</p>' })
  const pages = await listPages()
  assert.equal(pages.length, 3)
  assert.deepEqual(pages.map((x) => x.id), [p1.id, p3.id, p2.id])
  assert.ok(pages[0].updated > pages[1].updated)
  assert.ok(pages[1].updated > pages[2].updated)
  const top2 = await listPages(2)
  assert.equal(top2.length, 2)
  assert.deepEqual(top2.map((x) => x.id), [p1.id, p3.id])
  assert.equal((await listPages(1)).length, 1)
})

test('listPages 跳过非合法 ID 目录、损坏 meta.json 与空 versions 目录且不报错', async (t) => {
  isolateHome(t)
  const good = await saveVersion({ title: '正常页面', html: '<p>ok</p>' })
  fs.mkdirSync(dataDir(), { recursive: true })
  const stamp = {
    created: '2026-01-01T00:00:00.000Z',
    updated: '2999-01-01T00:00:00.000Z',
    versions: [{ v: 1, title: '不应出现', created: '2026-01-01T00:00:00.000Z' }],
  }
  writeRawMeta('random-dir', { ...stamp, id: 'random-dir', title: '非法目录名页面' })
  writeRawMeta('abcdef-01234567', '{broken-json:::')
  writeRawMeta('abcdef-89abcdef', { ...stamp, id: 'abcdef-89abcdef', title: '空版本目录', updated: '2999-01-02T00:00:00.000Z', versions: [] })
  writeRawMeta('abcdef-00000000', { ...stamp, id: 'abcdef-00000000', versions: [{ v: 0, title: '非法版本号' }] })
  const pages = await listPages()
  assert.deepEqual(pages.map((x) => x.id), [good.id])
  assert.equal(pages[0].title, '正常页面')
})

test('listPages 返回值可安全 JSON 序列化与解析', async (t) => {
  isolateHome(t)
  const p = await saveVersion({ title: '序列化测试', html: '<p>html 不应出现在列表里</p>', display: 'card', template: 'report' })
  await saveVersion({ pageId: p.id, title: '序列化测试 v2', html: '<p>v2</p>', display: 'inline', template: 'compare' })
  await noteCheck(p.id, 2, { ok: true, issues: [{ msg: '提示' }] }, Buffer.from('jpg'))
  await saveVersion({ title: '另一页', html: '<p>other</p>', display: 'inline' })
  const pages = await listPages()
  assert.equal(pages.length, 2)
  const text = JSON.stringify(pages)
  assert.equal(typeof text, 'string')
  const parsed = JSON.parse(text)
  assert.deepEqual(parsed, pages)
})
