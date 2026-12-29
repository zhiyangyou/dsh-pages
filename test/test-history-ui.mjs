/**
 * M3 UI（历史网页浏览增强）独立测试：node --test test/test-history-ui.mjs
 *
 * 独立加载 lib/client.js（独立 window + 手动 stateSlots/effects 驱动的 react mock），
 * 不依赖也不污染 test/test-client.mjs 的全局状态。
 * 覆盖：
 *   1. 搜索框常显（少于 8 个页面也显示）与本地标题过滤；
 *   2. 刷新按钮 .dsp-grefresh 重新拉取列表；
 *   3. 已有列表时刷新失败不清空成空态、显示错误提示（首次失败显示错误 + 重试）；
 *   4. 多版本 v1/v2/v3 小按钮快捷选择（stopPropagation、pick(p, vn)、PageTab -> Viewer v=2）；
 *   5. 旧行为兼容（卡片主体 pick(p) 单参数、无 versions 字段副标题、删除两次确认）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

/** 每次测试创建一套独立的 react hooks / window / 模块实例，互不影响 */
function createEnv() {
  let stateSlots = []
  let stateIdx = 0
  let pendingEffects = []
  let effectCleanups = []
  let collecting = false
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: (init) => {
      const i = stateIdx++
      if (!(i in stateSlots)) stateSlots[i] = typeof init === 'function' ? init() : init
      return [stateSlots[i], (v) => { stateSlots[i] = typeof v === 'function' ? v(stateSlots[i]) : v }]
    },
    useEffect: (fn) => { if (collecting) pendingEffects.push(fn) },
    useRef: (v = null) => ({ current: v }),
  }
  let client = null
  const win = {
    __ModuleLoader__: { load: ({ factory }) => { client = factory((name) => (name === 'react' ? react : null)) } },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  new Function('window', src)(win)

  function flushEffects() {
    const batch = pendingEffects
    pendingEffects = []
    for (const fn of batch) {
      const c = fn()
      if (typeof c === 'function') effectCleanups.push(c)
    }
  }
  return {
    client,
    makeT: client._test.makeT,
    Gallery: client._test.Gallery,
    PageTab: client._test.PageTab,
    Viewer: client._test.Viewer,
    render(Component, props) {
      stateIdx = 0
      pendingEffects = []
      collecting = true
      try {
        return Component(props)
      } finally {
        collecting = false
      }
    },
    mount(Component, props) {
      const tree = this.render(Component, props)
      flushEffects()
      return tree
    },
    flushEffects,
    reset() {
      for (const c of effectCleanups.splice(0)) { try { c() } catch (_) {} }
      stateSlots = []
      stateIdx = 0
      pendingEffects = []
    },
  }
}

/** 不展开函数组件的节点查找：保留 Gallery / Viewer 组件节点上的 props */
function findRaw(node, pred) {
  if (node == null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const f = findRaw(n, pred); if (f) return f }
    return null
  }
  if (pred(node)) return node
  return findRaw(node.children, pred)
}
function findAllRaw(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const n of node) findAllRaw(n, pred, out); return out }
  if (pred(node)) out.push(node)
  findAllRaw(node.children, pred, out)
  return out
}
/** 把函数组件就地展开（Gallery 内部若有 GuideIcon 等子组件也能展开，不连带调用子组件 hooks 时另用 findRaw） */
function expandTree(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expandTree)
  if (typeof node.type === 'function') {
    return expandTree(node.type({ ...node.props, children: node.children }))
  }
  return { ...node, children: (node.children || []).map(expandTree) }
}
function texts(node, out = []) {
  if (node == null) return out
  if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
  else if (Array.isArray(node)) node.forEach((n) => texts(n, out))
  else if (typeof node === 'object' && node.children) node.children.forEach((n) => texts(n, out))
  return out
}

const hasClass = (n, cls) => !!(n.props && typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes(cls))
const isGcell = (n) => hasClass(n, 'dsp-gcell')
const isGdel = (n) => n.type === 'button' && hasClass(n, 'dsp-gdel')
const isRefresh = (n) => n.type === 'button' && hasClass(n, 'dsp-grefresh')
const isSearch = (n) => n.type === 'input' && n.props && n.props.type === 'search'

function pageItem(id, title, extra = {}) {
  return { id, title, updated: '2026-05-01T10:00:00.000Z', v: 1, count: 1, thumb: false, ...extra }
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

/** mock globalThis.fetch，测试结束恢复现场 */
async function withMockFetch(handler, fn) {
  const hasFetch = Object.prototype.hasOwnProperty.call(globalThis, 'fetch')
  const prevFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    calls.push({ url: u, method: opts.method || 'GET' })
    return handler(u, opts)
  }
  try {
    return await fn(calls)
  } finally {
    if (hasFetch) globalThis.fetch = prevFetch
    else delete globalThis.fetch
  }
}

test('M3 UI 1: 搜索框常显（仅 2 个页面也渲染 type=search）并按标题本地过滤', async () => {
  const env = createEnv()
  const t = env.makeT({})
  const pages = [pageItem('p-alpha-0001', '粒子特效演示'), pageItem('p-beta-0002', '季度报表')]
  try {
    await withMockFetch(async (u) => {
      if (u.endsWith('/list')) return { ok: true, status: 200, json: async () => ({ pages }) }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }, async () => {
      env.mount(env.Gallery, { t, pick: () => {} })
      await tick()
      env.flushEffects()
      const tree = env.render(env.Gallery, { t, pick: () => {} })
      const search = findRaw(tree, isSearch)
      assert.ok(search, '2 个页面时也必须存在 type=search 的搜索输入框')
      assert.equal(typeof search.props.onChange, 'function')
      assert.equal(findAllRaw(tree, isGcell).length, 2)

      search.props.onChange({ target: { value: '粒子' } })
      const filtered = env.render(env.Gallery, { t, pick: () => {} })
      const cells = findAllRaw(filtered, isGcell)
      assert.equal(cells.length, 1, '过滤后应只剩 1 个卡片')
      const joined = texts(filtered).join(' ')
      assert.ok(joined.includes('粒子特效演示'), '应保留标题含「粒子」的卡片')
      assert.ok(!joined.includes('季度报表'), '不应再显示不匹配的「季度报表」卡片')
      assert.ok(findRaw(filtered, isSearch), '过滤后搜索框仍常显')
    })
  } finally {
    env.reset()
  }
})

test('M3 UI 2: 工具栏刷新按钮 .dsp-grefresh 重新拉取列表并更新数据', async () => {
  const env = createEnv()
  const t = env.makeT({})
  let pages = [pageItem('p-one-000001', '第一版页面')]
  try {
    await withMockFetch(async (u) => {
      if (u.endsWith('/list')) return { ok: true, status: 200, json: async () => ({ pages }) }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }, async (calls) => {
      env.mount(env.Gallery, { t, pick: () => {} })
      await tick()
      env.flushEffects()
      let tree = env.render(env.Gallery, { t, pick: () => {} })
      assert.ok(texts(tree).join(' ').includes('第一版页面'))
      const listCallsBefore = calls.filter((c) => c.url.endsWith('/list')).length
      assert.equal(listCallsBefore, 1)

      const refreshBtn = findRaw(tree, isRefresh)
      assert.ok(refreshBtn, '工具栏里必须存在 className 含 dsp-grefresh 的刷新按钮')
      assert.equal(refreshBtn.props.type, 'button')
      pages = [pageItem('p-one-000001', '第一版页面'), pageItem('p-two-000002', '新刷出来的页面')]
      await refreshBtn.props.onClick({ stopPropagation() {} })
      await tick()
      env.flushEffects()
      tree = env.render(env.Gallery, { t, pick: () => {} })
      const listCallsAfter = calls.filter((c) => c.url.endsWith('/list')).length
      assert.ok(listCallsAfter >= 2, '点击刷新按钮必须额外请求 API + list')
      const allText = texts(tree).join(' ')
      assert.ok(allText.includes('新刷出来的页面'), '刷新后应显示新拉到的页面')
      assert.equal(findAllRaw(tree, isGcell).length, 2)
    })
  } finally {
    env.reset()
  }
})

test('M3 UI 3: 接口失败不静默吞成空列表——保留旧列表并显示错误；首次失败给出错误与重试', async () => {
  const env = createEnv()
  const t = env.makeT({})
  let fail = false
  const pages = [pageItem('p-keep-0001', '保留页面甲'), pageItem('p-keep-0002', '保留页面乙')]
  try {
    await withMockFetch(async (u) => {
      if (u.endsWith('/list')) {
        if (fail) return { ok: false, status: 500, json: async () => ({ error: 'disk broken 500' }) }
        return { ok: true, status: 200, json: async () => ({ pages }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }, async (calls) => {
      env.mount(env.Gallery, { t, pick: () => {} })
      await tick()
      env.flushEffects()
      let tree = env.render(env.Gallery, { t, pick: () => {} })
      assert.equal(findAllRaw(tree, isGcell).length, 2)

      fail = true
      const refreshBtn = findRaw(tree, isRefresh)
      assert.ok(refreshBtn, '必须先有刷新按钮（依赖 M3 工具栏实现）')
      await refreshBtn.props.onClick({ stopPropagation() {} })
      await tick()
      env.flushEffects()
      tree = env.render(env.Gallery, { t, pick: () => {} })
      const bodyText = texts(tree).join(' ')
      assert.ok(bodyText.includes('保留页面甲') && bodyText.includes('保留页面乙'), '刷新失败后原 2 个页面必须仍保留')
      assert.ok(!bodyText.includes(t('galleryEmpty')), '刷新失败绝不能退化成「还没有页面」空态')
      assert.equal(findAllRaw(tree, isGcell).length, 2)
      const errNode = findRaw(tree, (n) => (n.props && (n.props.role === 'alert' || (typeof n.props.className === 'string' && /dsp-(note|err)/.test(n.props.className) && /err/.test(n.props.className)))))
      const hasErrText = /HTTP 500|disk broken 500|列表加载失败|Failed to load pages/.test(bodyText)
      assert.ok(errNode || hasErrText, '界面上必须出现错误提示元素或错误文本')

      // 首次加载失败（list 仍为 null）：显示错误提示 + 重试入口，而不是「还没有页面」空态
      env.reset()
      env.mount(env.Gallery, { t, pick: () => {} })
      await tick()
      env.flushEffects()
      const firstFailTree = env.render(env.Gallery, { t, pick: () => {} })
      const firstText = texts(firstFailTree).join(' ')
      assert.ok(!firstText.includes(t('galleryEmpty')), '首次加载失败也不能显示「还没有页面」')
      assert.ok(/HTTP 500|disk broken 500|列表加载失败|Failed to load pages/.test(firstText), '首次失败必须显示错误提示')
      const beforeRetry = calls.filter((c) => c.url.endsWith('/list')).length
      fail = false
      const retryBtn = findRaw(firstFailTree, (n) => n.type === 'button' && (
        (typeof n.props.className === 'string' && (n.props.className.includes('dsp-gretry') || n.props.className.includes('dsp-grefresh'))) ||
        texts(n).join('').trim() === '重试' || texts(n).join('').trim() === 'Retry' ||
        (typeof t('listRetry') === 'string' && t('listRetry') !== 'listRetry' && texts(n).join('').trim() === t('listRetry'))
      ))
      assert.ok(retryBtn, '首次加载失败时必须有重试按钮')
      await retryBtn.props.onClick({ stopPropagation() {} })
      await tick()
      env.flushEffects()
      const recoveredTree = env.render(env.Gallery, { t, pick: () => {} })
      assert.ok(calls.filter((c) => c.url.endsWith('/list')).length > beforeRetry)
      assert.ok(texts(recoveredTree).join(' ').includes('保留页面甲'), '重试成功后应恢复显示列表')
    })
  } finally {
    env.reset()
  }
})

test('M3 UI 4a: 多版本页面渲染 v1/v2/v3 小按钮，点 v1 阻止冒泡并调用 pick(p, 1)，点卡片主体仍 pick(p)', async () => {
  const env = createEnv()
  const t = env.makeT({})
  const item = pageItem('p-ver-000001', '多版本粒子页', {
    v: 3,
    count: 3,
    versions: [
      { v: 1, title: '多版本粒子页', created: '2026-05-01T09:00:00.000Z' },
      { v: 2, title: '多版本粒子页', created: '2026-05-01T09:30:00.000Z' },
      { v: 3, title: '多版本粒子页', created: '2026-05-01T10:00:00.000Z' },
    ],
  })
  try {
    await withMockFetch(async (u) => {
      if (u.endsWith('/list')) return { ok: true, status: 200, json: async () => ({ pages: [item] }) }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }, async () => {
      const picked = []
      env.mount(env.Gallery, { t, pick: (...args) => { picked.push(args) } })
      await tick()
      env.flushEffects()
      const tree = env.render(env.Gallery, { t, pick: (...args) => { picked.push(args) } })
      const verBtns = findAllRaw(tree, (n) => n.type === 'button' && hasClass(n, 'dsp-gver'))
      const v1 = verBtns.find((n) => texts(n).join('').trim() === 'v1')
      assert.ok(v1, '卡片内必须存在文本为 v1 且 className 含 dsp-gver 的版本按钮')
      assert.ok(verBtns.some((n) => texts(n).join('').trim() === 'v3'), '也应存在 v3 版本按钮')

      let stopped = false
      v1.props.onClick({ stopPropagation: () => { stopped = true }, preventDefault: () => {} })
      assert.ok(stopped, '点击版本小按钮必须调用 e.stopPropagation()')
      assert.equal(picked.length, 1, '点版本按钮只调用一次 pick')
      assert.equal(picked[0][0] && picked[0][0].id, 'p-ver-000001')
      assert.strictEqual(picked[0][1], 1, '第 2 个参数必须 === 1')

      // 卡片主体 onClick 保持原签名：只传 p（或第 2 参数非指定版本）
      picked.length = 0
      const mainBtn = findRaw(tree, (n) => n.type === 'button' && (hasClass(n, 'dsp-gitem') || n.props.title === item.title))
      assert.ok(mainBtn, '必须保留卡片主体按钮')
      mainBtn.props.onClick({ stopPropagation() {}, preventDefault() {} })
      assert.equal(picked.length, 1, '点卡片主体只触发一次 pick（未被版本按钮连带）')
      assert.equal(picked[0][0] && picked[0][0].id, 'p-ver-000001')
      assert.ok(picked[0].length === 1 || picked[0][1] === undefined || picked[0][1] === 0, '卡片主体 pick 未显式传版本号')
    })
  } finally {
    env.reset()
  }
})

test('M3 UI 4b: PageTab 的 Gallery pick(p, v) 透传版本给 Viewer，v 未传时为 0（看最新版）', async () => {
  const env = createEnv()
  const t = env.makeT({})
  const pageObj = pageItem('p-tab-000001', '页签版本测试', { v: 3, count: 3 })
  try {
    await withMockFetch(async (u) => {
      if (u.includes('/meta?')) return { ok: true, status: 200, json: async () => ({ id: pageObj.id, title: pageObj.title, versions: [{ v: 1 }, { v: 2 }, { v: 3 }] }) }
      if (u.endsWith('/list')) return { ok: true, status: 200, json: async () => ({ pages: [pageObj] }) }
      return { ok: false, status: 404, json: async () => ({}) }
    }, async () => {
      const useTabInfo = () => ({ tab: { navigation: {} } })
      const props = { t, useTabInfo, sid: 'sess-ui-test' }
      let tree = env.render(env.PageTab, props)
      assert.ok(texts(tree).join(' ').includes(t('gallery')), '无参数时先显示 Gallery')
      const galleryNode = findRaw(tree, (n) => n.type === env.Gallery || n.type === 'Gallery' || (n.props && typeof n.props.pick === 'function'))
      assert.ok(galleryNode, 'PageTab 返回树中必须能找到带 pick 的 Gallery 节点')
      galleryNode.props.pick(pageObj, 2)

      tree = env.render(env.PageTab, props)
      const viewerNode = findRaw(tree, (n) => n.type === env.Viewer || (n.type && n.type.name === 'Viewer'))
      assert.ok(viewerNode, '选择版本后 PageTab 必须渲染 Viewer 组件节点')
      assert.equal(viewerNode.props.id, pageObj.id)
      assert.equal(viewerNode.props.v, 2, 'Viewer 收到的 v 必须为 2')

      // 同时检查 Viewer 内部按 v=2 初始化/响应，iframe 带 &v=2
      env.reset()
      const vProps = { ...viewerNode.props }
      let vTree = env.render(env.Viewer, vProps)
      const frameNode = findRaw(vTree, (n) => (n.props && typeof n.props.className === 'string' && n.props.className.includes('dsp-full')) || n.type === 'iframe')
      assert.ok(frameNode, 'Viewer 必须渲染主内容 Frame/iframe')
      if (typeof frameNode.type === 'function') {
        assert.equal(frameNode.props.v, 2, 'Frame 收到的 v 必须为 2')
      } else {
        assert.ok(String(frameNode.props.src).includes('&v=2'), 'iframe src 必须含 &v=2：' + frameNode.props.src)
      }
      // 检查 Frame 最终生成的 iframe 地址
      const frameResult = env.client._test.Frame({ id: vProps.id, v: frameNode.props.v, theme: 'light', title: vProps.title })
      assert.ok(String(frameResult.props.src).includes('&v=2'), 'Frame 生成的 iframe src 应含 &v=2：' + frameResult.props.src)

      // 点「全部页面」回到 Gallery，再测试不传 v 的 pick(pageObj)
      env.reset()
      tree = env.render(env.PageTab, props)
      const backGallery = findRaw(tree, (n) => n.props && typeof n.props.pick === 'function')
      // 用 Gallery 主体按钮（不带版本）模拟 pick(p)
      backGallery.props.pick(pageObj, undefined)
      tree = env.render(env.PageTab, props)
      const viewerLatest = findRaw(tree, (n) => n.type === env.Viewer || (n.type && n.type.name === 'Viewer'))
      assert.ok(viewerLatest)
      assert.equal(viewerLatest.props.v, 0, '未传 v 时 Viewer 收到 v=0（看最新版）')
    })
  } finally {
    env.reset()
  }
})

test('M3 UI 5: 向后兼容——无 versions 字段仍显示 count 副标题；删除按钮两次确认逻辑不变', async () => {
  const env = createEnv()
  const t = env.makeT({})
  const legacy = pageItem('p-old-000001', '旧缓存页面', { v: 2, count: 2 })
  try {
    await withMockFetch(async (u) => {
      if (u.endsWith('/list')) return { ok: true, status: 200, json: async () => ({ pages: [legacy] }) }
      if (u.endsWith('/delete')) return { ok: true, status: 200, json: async () => ({ ok: true }) }
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }, async (calls) => {
      env.mount(env.Gallery, { t, pick: () => {} })
      await tick()
      env.flushEffects()
      let tree = env.render(env.Gallery, { t, pick: () => {} })
      const bodyText = texts(tree).join(' ')
      assert.ok(bodyText.includes('2 版') || bodyText.includes('2 versions') || bodyText.includes(t('count', { n: 2 })), '无 versions 字段时仍显示 count 副标题')
      assert.equal(findAllRaw(tree, (n) => hasClass(n, 'dsp-gver') && n.type === 'button').length, 0, '无 versions 时不渲染版本小按钮')

      const del1 = findRaw(tree, isGdel)
      assert.ok(del1)
      del1.props.onClick({ stopPropagation() {} })
      assert.equal(calls.filter((c) => c.url.endsWith('/delete')).length, 0, '第 1 次点删除不发请求')
      tree = env.render(env.Gallery, { t, pick: () => {} })
      const del2 = findRaw(tree, isGdel)
      assert.ok(texts(del2).join('').includes(t('deleteSure')) || hasClass(del2, 'arm'), '第 1 次点击后进入确认态')
      del2.props.onClick({ stopPropagation() {} })
      await tick()
      assert.equal(calls.filter((c) => c.url.endsWith('/delete')).length, 1, '第 2 次点击发送 delete POST')
      tree = env.render(env.Gallery, { t, pick: () => {} })
      assert.equal(findAllRaw(tree, isGcell).length, 0, '删除成功后卡片从列表移除')
    })
  } finally {
    env.reset()
  }
})
