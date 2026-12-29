/**
 * M2 独立测试：生效开关、收起侧栏联动、实时自动弹出防回放、紧凑卡片与工具栏按钮。
 * 运行：node --test test/test-toggle.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const ID = 'mh8x2k1a-0a1b2c3d'
const TOGGLE_KEY = 'dsh-pages:auto-open'

function createLocalStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem(k) { return map.has(String(k)) ? map.get(String(k)) : null },
    setItem(k, v) { map.set(String(k), String(v)) },
    removeItem(k) { map.delete(String(k)) },
    clear() { map.clear() },
  }
}

function createBroadcastChannelClass() {
  const channels = []
  class FakeBC {
    constructor(name) {
      this.name = name
      this.onmessage = null
      this.closed = false
      this.listeners = new Set()
      this.posted = []
      channels.push(this)
    }
    postMessage(data) {
      if (this.closed) return
      this.posted.push(data)
      for (const other of channels) {
        if (other !== this && other.name === this.name && !other.closed) {
          if (typeof other.onmessage === 'function') other.onmessage({ data })
          for (const fn of other.listeners) fn({ data })
        }
      }
    }
    addEventListener(type, fn) { if (type === 'message') this.listeners.add(fn) }
    removeEventListener(type, fn) { if (type === 'message') this.listeners.delete(fn) }
    close() { this.closed = true; this.listeners.clear() }
  }
  return { FakeBC, channels }
}

/** 每个 harness 拥有独立的 localStorage、window、BroadcastChannel 与假 react hook 槽位 */
function loadHarness(opts = {}) {
  const storage = opts.storage || createLocalStorage()
  const winListeners = new Map()
  const stateSlots = []
  let stateIdx = 0
  let effects = []
  const cleanups = new Set()
  let onEffect = (fn) => { effects.push(fn) }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
    useState: (init) => {
      const i = stateIdx++
      if (!(i in stateSlots)) stateSlots[i] = typeof init === 'function' ? init() : init
      return [stateSlots[i], (v) => { stateSlots[i] = typeof v === 'function' ? v(stateSlots[i]) : v }]
    },
    useEffect: (fn, deps) => onEffect(fn, deps),
    useRef: (v = null) => ({ current: v }),
  }
  const bc = createBroadcastChannelClass()
  const win = {
    localStorage: storage,
    location: { href: opts.href || 'http://127.0.0.1:3080/' },
    openedUrls: [],
    open(...args) { win.openedUrls.push(args); return null },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (winListeners.has(type)) winListeners.get(type).delete(fn)
    },
  }
  win.__ModuleLoader__ = { load: ({ factory }) => { win.mod = factory((name) => (name === 'react' ? react : null)) } }
  const fakeDoc = {
    baseURI: win.location.href,
    body: { hasAttribute: () => false },
    documentElement: { hasAttribute: () => false },
    getElementById: () => ({ id: 'dsh-pages-style' }),
    createElement: () => ({}),
    head: { appendChild: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  const prev = {
    hasWindow: Object.prototype.hasOwnProperty.call(globalThis, 'window'),
    window: globalThis.window,
    hasDocument: Object.prototype.hasOwnProperty.call(globalThis, 'document'),
    document: globalThis.document,
    hasLS: Object.prototype.hasOwnProperty.call(globalThis, 'localStorage'),
    localStorage: globalThis.localStorage,
    hasBC: Object.prototype.hasOwnProperty.call(globalThis, 'BroadcastChannel'),
    BroadcastChannel: globalThis.BroadcastChannel,
  }
  const restoreGlobals = () => {
    if (prev.hasWindow) globalThis.window = prev.window; else delete globalThis.window
    if (prev.hasDocument) globalThis.document = prev.document; else delete globalThis.document
    if (prev.hasLS) globalThis.localStorage = prev.localStorage; else delete globalThis.localStorage
    if (prev.hasBC) globalThis.BroadcastChannel = prev.BroadcastChannel; else delete globalThis.BroadcastChannel
  }

  globalThis.window = win
  globalThis.document = fakeDoc
  globalThis.localStorage = storage
  globalThis.BroadcastChannel = bc.FakeBC
  try {
    new Function('window', 'document', 'localStorage', 'BroadcastChannel', src)(win, fakeDoc, storage, bc.FakeBC)
  } finally {
    restoreGlobals()
  }

  const api = {
    win,
    fakeDoc,
    storage,
    bc,
    mod: win.mod,
    _t: win.mod._test,
    winListeners,
    withGlobals(fn) {
      globalThis.window = win
      globalThis.document = fakeDoc
      globalThis.localStorage = storage
      globalThis.BroadcastChannel = bc.FakeBC
      try { return fn() } finally { restoreGlobals() }
    },
    async withGlobalsAsync(fn) {
      globalThis.window = win
      globalThis.document = fakeDoc
      globalThis.localStorage = storage
      globalThis.BroadcastChannel = bc.FakeBC
      try { return await fn() } finally { restoreGlobals() }
    },
    renderComponent(Component, props) {
      return api.withGlobals(() => {
        const runEffects = (list) => {
          for (const fn of list) {
            const c = fn()
            if (typeof c === 'function') cleanups.add(c)
          }
        }
        effects = []
        onEffect = (fn) => { effects.push(fn) }
        let tree = expand(Component(props))
        runEffects(effects)
        effects = []
        return {
          get tree() { return tree },
          rerender() {
            return api.withGlobals(() => {
              effects = []
              stateIdx = 0
              tree = expand(Component(props))
              const pending = effects
              effects = []
              onEffect = (fn) => { effects.push(fn) }
              runEffects(pending)
              return tree
            })
          },
          unmount() {
            for (const c of [...cleanups]) {
              cleanups.delete(c)
              try { c() } catch (_) {}
            }
          },
        }
      })
    },
    dispose() {
      for (const c of [...cleanups]) {
        cleanups.delete(c)
        try { api.withGlobals(() => c()) } catch (_) {}
      }
      for (const ch of bc.channels) { try { ch.close() } catch (_) {} }
      restoreGlobals()
    },
  }
  return api
}

function bcChannelsCount(channels, name, onlyOpen = true) {
  return channels.filter((c) => c.name === name && (!onlyOpen || !c.closed)).length
}

function expand(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
  return { ...node, children: (node.children || []).map(expand) }
}
function texts(node, out = []) {
  if (node == null) return out
  if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
  else if (Array.isArray(node)) node.forEach((n) => texts(n, out))
  else if (typeof node === 'object') (node.children || []).forEach((n) => texts(n, out))
  return out
}
function find(node, pred) {
  if (node == null || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const f = find(n, pred); if (f) return f } return null }
  if (pred(node)) return node
  return find(node.children, pred)
}
function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach((n) => findAll(n, pred, out)); return out }
  if (pred(node)) out.push(node)
  ;(node.children || []).forEach((n) => findAll(n, pred, out))
  return out
}

/** 可控的会话 eventSource：支持播种初始 entries 与触发各类 change kind */
test('ToolbarToggleChip：外部 setToggle 通过 onToggleChange 订阅同步刷新按钮状态', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { ToolbarToggleChip, setToggle } = h._t
      setToggle(true)
      const comp = h.renderComponent(ToolbarToggleChip, { t: (k) => k })
      try {
        assert.equal(comp.tree.props['data-state'], 'on')
        setToggle(false)
        assert.equal(comp.rerender().props['data-state'], 'off', '外部 setToggle 应通过订阅通知组件更新')
        setToggle(true)
        assert.equal(comp.rerender().props['data-state'], 'on')
      } finally { comp.unmount() }
    })
  } finally { h.dispose() }
})

test('apply 注册的 history 按钮点击调 openTab(dsh-pages-view, { params: {} }) 打开 Gallery', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const opened = []
      const regs = []
      const ctx = {
        uiConversation: { events: { register: () => () => {} } },
        slots: {
          inject: (_name, fn) => fn(),
          register: (opts, render) => { regs.push({ opts, render }); return () => {} },
        },
        locale: { register: () => () => {}, t: (k) => k },
        sidebarRight: { openTab: (kind, opts) => opened.push({ kind, opts }), isExpanded: () => false, toggleExpanded: () => {} },
        sidebarRightTabs: { register: () => () => {} },
        effect: (fn) => fn(),
      }
      h.mod.apply(ctx)
      const history = regs.find((r) => r.opts.id === 'dsh-pages-history')
      const node = expand(history.render({ t: (k) => k }))
      node.props.onClick()
      assert.equal(opened.length, 1)
      assert.equal(opened[0].kind, 'dsh-pages-view')
      assert.deepEqual(opened[0].opts, { params: {} })
    })
  } finally { h.dispose() }
})

function createFakeEventSource(initialEvents = []) {
  const entries = initialEvents.map((ev) => (ev && ev.type === 'event' ? ev : { type: 'event', event: ev }))
  let change = { kind: 'replace', entries: [...entries] }
  const listeners = new Set()
  const unsubscribed = []
  const es = {
    entries,
    get listenerCount() { return listeners.size },
    get unsubscribed() { return unsubscribed },
    getSnapshot() { return { entries, change } },
    subscribe(cb) {
      listeners.add(cb)
      return () => { listeners.delete(cb); unsubscribed.push(cb) }
    },
    emitKind(kind, evs) {
      const list = evs.map((ev) => (ev && ev.type === 'event' ? ev : { type: 'event', event: ev }))
      if (kind === 'replace') entries.splice(0, entries.length, ...list)
      else if (kind === 'prepend') entries.unshift(...list)
      else entries.push(...list)
      change = { kind, entries: list }
      for (const cb of [...listeners]) cb()
    },
    emitAppend(evs) { es.emitKind('append', evs) },
  }
  return es
}

const toolCall = (seq, callId, title = '测试页', name = 'show_page') => ({
  type: 'tool/call', seq,
  data: { turn: 1, callId, name, arguments: typeof title === 'string' ? JSON.stringify({ title }) : JSON.stringify(title) },
})
const toolResult = (seq, callId, v = 1, extra = {}) => ({
  type: 'tool/result', seq, surfaceOp: 'append',
  data: { turn: 1, message: { source: { callId }, content: [{ type: 'text', text: `已显示页面\n/dsh-pages/page?id=${ID}&v=${v}` }], isError: false, ...extra } },
})

function createSidebarCtx(overrides = {}) {
  const opened = []
  let mounted = 's1'
  const mListeners = new Set()
  const sidebarRight = {
    openTab(kind, opts) { opened.push({ kind, opts }) },
    mounted: {
      getSnapshot: () => mounted,
      subscribe: (fn) => { mListeners.add(fn); return () => mListeners.delete(fn) },
    },
  }
  const ctx = {
    sidebarRight,
    get: () => undefined,
    effect: (fn) => { fn() },
    setMounted(sid) {
      mounted = sid
      for (const fn of [...mListeners]) fn(sid)
    },
    setMountedSilent(sid) { mounted = sid },
    opened,
    mListeners,
  }
  return Object.assign(ctx, overrides)
}

// 1. 开关默认值与持久化
test('开关默认值与持久化：默认 true、写 0/1、localStorage 抛错安全降级', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(async () => {
      const { getToggle, setToggle } = h._t
      assert.equal(getToggle(), true)
      assert.equal(setToggle(false), false)
      assert.equal(getToggle(), false)
      assert.equal(h.storage.getItem(TOGGLE_KEY), '0')
      assert.equal(setToggle(true), true)
      assert.equal(getToggle(), true)
      assert.equal(h.storage.getItem(TOGGLE_KEY), '1')
      // 预置 '0'/'false' 视为关，'true' 视为开（用新 harness 避免 toggleOn 缓存）
    })
    const hOff = loadHarness({ storage: createLocalStorage({ [TOGGLE_KEY]: '0' }) })
    const hFalse = loadHarness({ storage: createLocalStorage({ [TOGGLE_KEY]: 'false' }) })
    const hTrue = loadHarness({ storage: createLocalStorage({ [TOGGLE_KEY]: 'true' }) })
    try {
      assert.equal(hOff.withGlobals(() => hOff._t.getToggle()), false)
      assert.equal(hFalse.withGlobals(() => hFalse._t.getToggle()), false)
      assert.equal(hTrue.withGlobals(() => hTrue._t.getToggle()), true)
    } finally { hOff.dispose(); hFalse.dispose(); hTrue.dispose() }
    const badStorage = {
      getItem() { throw new Error('denied') },
      setItem() { throw new Error('denied') },
    }
    const hBad = loadHarness({ storage: badStorage })
    try {
      hBad.withGlobals(() => {
        assert.doesNotThrow(() => hBad._t.getToggle())
        assert.equal(hBad._t.getToggle(), true)
        assert.doesNotThrow(() => hBad._t.setToggle(false))
        assert.equal(hBad._t.getToggle(), false)
      })
    } finally { hBad.dispose() }
  } finally { h.dispose() }
})

// 2. 开关收起侧栏联动与订阅
test('开关收起侧栏联动与订阅：只在 true->false 边沿收起展开侧栏、订阅即时回调与清理', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { getToggle, setToggle, installToggleSync, collapsePagesSidebar, onToggleChange } = h._t
      let expanded = true
      let toggleCalls = 0
      const effectCleanups = []
      const ctx = {
        sidebarRight: {
          isExpanded: () => expanded,
          toggleExpanded: () => { toggleCalls++; expanded = !expanded },
        },
        effect: (fn) => { const c = fn(); effectCleanups.push(c); return c },
      }
      installToggleSync(ctx)
      assert.ok(effectCleanups.length >= 1, 'installToggleSync 应通过 ctx.effect 注册清理')
      const seen = []
      const off = onToggleChange((v) => seen.push(v))
      assert.deepEqual(seen, [true], 'onToggleChange 注册后立即回调当前值')
      setToggle(true)
      assert.equal(toggleCalls, 0, 'true -> true 不收起')
      setToggle(false)
      assert.equal(toggleCalls, 1, 'true -> false 且侧栏展开时收起 1 次')
      assert.equal(seen[seen.length - 1], false, 'setToggle(false) 通知 listener 布尔值')
      setToggle(false)
      assert.equal(toggleCalls, 1, '本来就是 false 不重复收起')
      // 侧栏本来就是关着的：再切 true -> false 不得把它拉开
      expanded = false
      setToggle(true)
      setToggle(false)
      assert.equal(toggleCalls, 1, '侧栏已关闭时绝不拉开')
      // 直接调 collapsePagesSidebar 也是幂等安全、不抛异常
      assert.doesNotThrow(() => collapsePagesSidebar(null))
      assert.doesNotThrow(() => collapsePagesSidebar({ sidebarRight: { isExpanded: () => { throw new Error('boom') } } }))
      assert.equal(getToggle(), false)
      off()
      const countAfterOff = seen.length
      setToggle(true)
      assert.equal(seen.length, countAfterOff, '退订后不再收到通知')
      // storage 事件同步：其它标签页把开关改为 false 时，同步状态并一致收起展开的侧栏
      h.storage.setItem(TOGGLE_KEY, '1')
      for (const fn of h.winListeners.get('storage') || []) fn({ key: TOGGLE_KEY, newValue: '1' })
      assert.equal(getToggle(), true, 'storage 事件同步为 true')
      expanded = true
      const toggleCallsBeforeRemote = toggleCalls
      h.storage.setItem(TOGGLE_KEY, '0')
      for (const fn of h.winListeners.get('storage') || []) fn({ key: TOGGLE_KEY, newValue: '0' })
      assert.equal(getToggle(), false, 'storage 事件重新读取 localStorage 更新开关为 false')
      assert.equal(toggleCalls, toggleCallsBeforeRemote + 1, '远端 storage 关闭开关时收起展开的侧栏 1 次')
      // 同值短路：localStorage 已是 '0'，再次收到相同值的 storage 事件不重复收起
      expanded = true
      for (const fn of h.winListeners.get('storage') || []) fn({ key: TOGGLE_KEY, newValue: '0' })
      assert.equal(toggleCalls, toggleCallsBeforeRemote + 1, '相同值的 storage 事件短路，不重复收起')
      // BroadcastChannel 同值短路：再发一次 { value: false } 也不重复收起、不向外广播
      const extBC = new h.bc.FakeBC('dsh-pages:toggle')
      const bcListenersBefore = bcChannelsCount(h.bc.channels, 'dsh-pages:toggle', false)
      const bcPostedCount = () => h.bc.channels.filter((c) => c !== extBC && c.name === 'dsh-pages:toggle').reduce((n, c) => n + c.posted.length, 0)
      const bcPostedBefore = bcPostedCount()
      extBC.postMessage({ value: false })
      assert.equal(toggleCalls, toggleCallsBeforeRemote + 1, '相同值的 BC 广播短路，不重复收起')
      assert.equal(bcPostedCount(), bcPostedBefore, '同值 BC 短路不再向外广播')
      // BC 收到 { value: true } 恢复开启（不收起），再收到 { value: false } 收起 1 次且不再向外广播
      extBC.postMessage({ value: true })
      assert.equal(getToggle(), true, '收到 BC true 恢复开关')
      expanded = true
      const callsBeforeBcFalse = toggleCalls
      extBC.postMessage({ value: false })
      assert.equal(getToggle(), false, '收到 BC { value: false } 更新开关为 false')
      assert.equal(toggleCalls, callsBeforeBcFalse + 1, 'BC 关闭开关时收起展开的侧栏 1 次')
      assert.equal(bcChannelsCount(h.bc.channels, 'dsh-pages:toggle', false), bcListenersBefore, 'BC 接收后不新建广播通道')
      assert.equal(bcPostedCount(), bcPostedBefore, 'BC 接收后不再向外广播')
      // 无关 key 的 storage 事件忽略
      h.storage.setItem(TOGGLE_KEY, '1')
      for (const fn of h.winListeners.get('storage') || []) fn({ key: 'other-key', newValue: 'x' })
      assert.equal(getToggle(), false, '无关 key 的 storage 事件忽略')
      extBC.close()
      // 清理后 window storage 监听与 BC 关闭、不再响应
      for (const c of effectCleanups) if (typeof c === 'function') c()
      assert.equal((h.winListeners.get('storage') || new Set()).size, 0, 'effect 清理后移除 window storage 监听')
      h.storage.setItem(TOGGLE_KEY, '1')
      for (const fn of h.winListeners.get('storage') || []) fn({ key: TOGGLE_KEY })
      assert.equal(getToggle(), false, '清理后 storage 事件不再改变状态')
    })
  } finally { h.dispose() }
})

// 3. ToolbarToggleChip DOM
test('ToolbarToggleChip：属性与开关一致、onMouseDown 阻止默认行为、onClick 翻转状态', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { ToolbarToggleChip, getToggle, installToggleSync } = h._t
      const ctx = {
        sidebarRight: { isExpanded: () => false, toggleExpanded: () => {} },
        effect: (fn) => fn(),
      }
      installToggleSync(ctx)
      const comp = h.renderComponent(ToolbarToggleChip, { t: (k) => k, toggleCtx: ctx })
      try {
        assert.equal(getToggle(), true)
        assert.equal(comp.tree.type, 'button')
        assert.equal(comp.tree.props.type, 'button')
        assert.equal(comp.tree.props['data-dsh-pages-toggle'], '1')
        assert.match(String(comp.tree.props.className), /dsp-chip-toggle/)
        assert.equal(comp.tree.props.className, 'dsp-chip-toggle')
        assert.equal(comp.tree.props['aria-pressed'], true)
        assert.equal(comp.tree.props['data-state'], 'on')
        let prevented = false
        comp.tree.props.onMouseDown({ preventDefault: () => { prevented = true } })
        assert.equal(prevented, true)
        comp.tree.props.onClick()
        assert.equal(getToggle(), false)
        const tree2 = comp.rerender()
        assert.equal(tree2.props['aria-pressed'], false)
        assert.equal(tree2.props['data-state'], 'off')
        assert.match(String(tree2.props.className), /dsp-chip-toggle/)
        assert.equal(tree2.props.className, 'dsp-chip-toggle')
        tree2.props.onClick()
        assert.equal(getToggle(), true)
        const tree3 = comp.rerender()
        assert.equal(tree3.props['aria-pressed'], true)
        assert.equal(tree3.props['data-state'], 'on')
        assert.equal(tree3.props.className, 'dsp-chip-toggle')
      } finally { comp.unmount() }
    })
  } finally { h.dispose() }
})

// 4. ToolbarHistoryButton DOM
test('ToolbarHistoryButton：onClick 调 onOpenHistory 恰好 1 次，onMouseDown 调 preventDefault', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { ToolbarHistoryButton } = h._t
      let called = 0
      const node = ToolbarHistoryButton({ t: (k) => k, onOpenHistory: () => { called++ } })
      assert.equal(node.type, 'button')
      assert.equal(node.props.type, 'button')
      assert.equal(node.props['data-dsh-pages-history'], '1')
      let prevented = false
      node.props.onMouseDown({ preventDefault: () => { prevented = true } })
      assert.equal(prevented, true)
      node.props.onClick()
      assert.equal(called, 1)
    })
  } finally { h.dispose() }
})

// 5. apply(ctx) 插槽注册
test('apply(ctx) 在 conversation.input.right 注册 history(order 5) 与 toggle(order 10)', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const regs = []
      const ctx = {
        uiConversation: { events: { register: () => () => {} } },
        slots: {
          inject: (_name, fn) => fn(),
          register: (opts, render) => { regs.push({ opts, render }); return () => {} },
        },
        locale: { register: () => () => {}, t: (k) => k },
        sidebarRight: { openTab: () => {}, isExpanded: () => false, toggleExpanded: () => {} },
        sidebarRightTabs: { register: () => () => {} },
        effect: (fn) => fn(),
      }
      assert.doesNotThrow(() => h.mod.apply(ctx))
      const inputRegs = regs.filter((r) => r.opts.name === 'conversation.input.right')
      const history = inputRegs.find((r) => r.opts.id === 'dsh-pages-history')
      const toggle = inputRegs.find((r) => r.opts.id === 'dsh-pages-toggle')
      assert.ok(history, '必须注册 dsh-pages-history')
      assert.ok(toggle, '必须注册 dsh-pages-toggle')
      assert.equal(history.opts.order, 5)
      assert.equal(toggle.opts.order, 10)
      assert.ok(history.opts.order < 20 && toggle.opts.order < 20)
      assert.ok(!h.mod.inject.includes('sessions'), 'exports.inject 不得包含 sessions')
    })
  } finally { h.dispose() }
})

// 6. createLiveAutoOpen 实时自动弹出
test('createLiveAutoOpen：初始历史播种与 replace/prepend 回放绝不弹窗，无依赖时返回空函数', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { createLiveAutoOpen, setToggle } = h._t
      setToggle(true)
      const ctx = createSidebarCtx()
      const es = createFakeEventSource([toolCall(1, 'old1', '历史页'), toolResult(2, 'old1', 1)])
      const sessions = { binding: (sid) => (sid === 's1' ? { eventSource: es } : null) }
      // 无 sessions / 无 sidebarRight 时安全返回空函数
      const noop1 = createLiveAutoOpen({ get: () => { throw new Error('no') } }, {})
      assert.doesNotThrow(() => noop1())
      const noop2 = createLiveAutoOpen({ sidebarRight: ctx.sidebarRight }, {})
      assert.doesNotThrow(() => noop2())
      const stop = createLiveAutoOpen(ctx, { sessions })
      assert.equal(typeof stop, 'function')
      assert.equal(es.listenerCount, 1, '应订阅当前前台会话的 eventSource')
      assert.equal(ctx.opened.length, 0, '初始历史中的 show_page 不得弹出')
      es.emitKind('replace', [toolCall(1, 'old1', '历史页'), toolResult(2, 'old1', 1)])
      assert.equal(ctx.opened.length, 0, 'replace 回放绝不弹')
      es.emitKind('prepend', [toolCall(0, 'old0', '更早页'), toolResult(0.5, 'old0', 1)])
      assert.equal(ctx.opened.length, 0, 'prepend 回放绝不弹')
      stop()
      assert.equal(es.listenerCount, 0, '清理后取消 eventSource 订阅')
    })
  } finally { h.dispose() }
})

test('createLiveAutoOpen：实时普通 tool/result 弹 1 次、参数正确、去重且不调用 window.open', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { createLiveAutoOpen, setToggle } = h._t
      setToggle(true)
      const ctx = createSidebarCtx()
      const es = createFakeEventSource()
      const sessions = { binding: (sid) => (sid === 's1' ? { eventSource: es } : null) }
      const stop = createLiveAutoOpen(ctx, { sessions })
      try {
        es.emitAppend([
          toolCall(10, 'c-live', '实时页'),
          toolResult(11, 'c-live', 1),
        ])
        assert.equal(ctx.opened.length, 1)
        assert.equal(ctx.opened[0].kind, 'dsh-pages-view')
        assert.equal(ctx.opened[0].opts.params.id, ID)
        assert.equal(ctx.opened[0].opts.params.v, 1)
        assert.equal(ctx.opened[0].opts.params.title, '实时页')
        assert.equal(h.win.openedUrls.length, 0, '绝不调用 window.open')
        // 相同 seq / callId 重复 append 不再弹
        es.emitAppend([
          toolCall(10, 'c-live', '实时页'),
          toolResult(11, 'c-live', 1),
        ])
        assert.equal(ctx.opened.length, 1, '重复 seq/callId 必须去重')
      } finally { stop() }
    })
  } finally { h.dispose() }
})

test('createLiveAutoOpen：PTC tool/ptc-dispatch 弹出，isError 与其它工具不弹', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { createLiveAutoOpen, setToggle } = h._t
      setToggle(true)
      const ctx = createSidebarCtx()
      const es = createFakeEventSource()
      const sessions = { binding: () => ({ eventSource: es }) }
      const stop = createLiveAutoOpen(ctx, { sessions })
      try {
        es.emitAppend([{
          type: 'tool/ptc-dispatch', seq: 20,
          data: { subCallId: 'p1', name: 'show_page', arguments: { title: 'PTC页' }, content: [{ type: 'text', text: `已生成\n/dsh-pages/page?id=${ID}&v=2` }], isError: false },
        }])
        assert.equal(ctx.opened.length, 1)
        assert.equal(ctx.opened[0].opts.params.v, 2)
        assert.equal(ctx.opened[0].opts.params.title, 'PTC页')
        assert.equal(ctx.opened[0].opts.params.id, ID)
        // isError: true 不弹
        es.emitAppend([{
          type: 'tool/ptc-dispatch', seq: 21,
          data: { subCallId: 'p2', name: 'show_page', arguments: { title: '失败页' }, content: [{ type: 'text', text: `/dsh-pages/page?id=${ID}&v=3` }], isError: true },
        }])
        // 别的工具名不弹
        es.emitAppend([{
          type: 'tool/ptc-dispatch', seq: 22,
          data: { subCallId: 'p3', name: 'bash', arguments: { title: '别的' }, content: [{ type: 'text', text: `/dsh-pages/page?id=${ID}&v=3` }], isError: false },
        }])
        assert.equal(ctx.opened.length, 1)
      } finally { stop() }
    })
  } finally { h.dispose() }
})

test('createLiveAutoOpen：非 show_page 的 bash 结果与 message.isError 结果不弹', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { createLiveAutoOpen, setToggle } = h._t
      setToggle(true)
      const ctx = createSidebarCtx()
      const es = createFakeEventSource()
      const sessions = { binding: () => ({ eventSource: es }) }
      const stop = createLiveAutoOpen(ctx, { sessions })
      try {
        es.emitAppend([
          toolCall(30, 'b1', 'echo', 'bash'),
          { type: 'tool/result', seq: 31, surfaceOp: 'append', data: { message: { source: { callId: 'b1' }, content: [{ type: 'text', text: `/dsh-pages/page?id=${ID}&v=1` }], isError: false } } },
          // 孤立 result（没有对应的 show_page tool/call）也不弹
          toolResult(32, 'orphan', 2),
          // show_page 但 isError 为 true 不弹
          toolCall(33, 'err1', '失败'),
          { ...toolResult(34, 'err1', 1), data: { message: { source: { callId: 'err1' }, content: [{ type: 'text', text: `/dsh-pages/page?id=${ID}&v=1` }], isError: true } } },
          // surfaceOp 为对象（replace）不弹
          toolCall(35, 'rep1', '替换'),
          { ...toolResult(36, 'rep1', 1), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 } },
        ])
        assert.equal(ctx.opened.length, 0)
      } finally { stop() }
    })
  } finally { h.dispose() }
})

test('createLiveAutoOpen：开关关闭时不弹；前台切到非当前订阅会话时不误弹', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { createLiveAutoOpen, setToggle } = h._t
      setToggle(true)
      const ctx = createSidebarCtx()
      const es1 = createFakeEventSource()
      const es2 = createFakeEventSource()
      const sessions = { binding: (sid) => ({ eventSource: sid === 's1' ? es1 : es2 }) }
      const stop = createLiveAutoOpen(ctx, { sessions })
      try {
        setToggle(false)
        es1.emitAppend([toolCall(40, 'off1', '关时页'), toolResult(41, 'off1', 1)])
        assert.equal(ctx.opened.length, 0, '开关关闭时不弹')
        setToggle(true)
        // 切到 s2（触发 mounted 订阅切换绑定到 es2），随后向旧 es1 发 append（残留 dispatch）也不弹
        ctx.setMounted('s2')
        assert.equal(es1.listenerCount, 0, '切到 s2 后退订 s1 的 eventSource')
        es1.emitAppend([toolCall(42, 's1-late', '旧会话页'), toolResult(43, 's1-late', 1)])
        assert.equal(ctx.opened.length, 0, '退订后旧 es 残留事件不弹')
        // 模拟 mNow 与绑定的 sid 不一致（例如 mounted 已切到 s2 但尚未 sync 或伪造 mNow）
        ctx.setMounted('s1')
        ctx.setMountedSilent('s2')
        es1.emitAppend([toolCall(44, 'mismatch', '错位页'), toolResult(45, 'mismatch', 1)])
        assert.equal(ctx.opened.length, 0, 'mNow !== sid 时不弹')
        ctx.setMounted('s2')
        es2.emitAppend([toolCall(46, 's2-ok', '新会话页'), toolResult(47, 's2-ok', 3)])
        assert.equal(ctx.opened.length, 1)
        assert.equal(ctx.opened[0].opts.params.title, '新会话页')
        assert.equal(ctx.opened[0].opts.params.sid, 's2')
      } finally { stop() }
    })
  } finally { h.dispose() }
})

// 7. pageUrlOf 与 TurnTail 紧凑卡片
test('pageUrlOf：优先 meta.url，其次从文本提取 http(s) 链接且不含右括号', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pageUrlOf } = h._t
      const u2 = `http://127.0.0.1:3080/dsh-pages/page?id=${ID}&v=2`
      assert.equal(pageUrlOf({ meta: { url: u2 } }), u2)
      assert.equal(pageUrlOf({ meta: { url: 'javascript:alert(1)' }, content: [] }), '')
      const text = `完整网页链接（例如 [页](http://127.0.0.1:3080/dsh-pages/page?id=${ID}&v=3)）：http://127.0.0.1:3080/dsh-pages/page?id=${ID}&v=3\n/dsh-pages/page?id=${ID}&v=3`
      const got = pageUrlOf({ content: [{ type: 'text', text }] })
      assert.ok(got.startsWith('http://'))
      assert.ok(!got.includes(')'), '提取出的 URL 不得包含右括号')
      assert.ok(got.includes('&v=3'))
      assert.equal(pageUrlOf(null), '')
      assert.equal(pageUrlOf({ content: [] }), '')
    })
  } finally { h.dispose() }
})

test('TurnTail：display:inline 也统一渲染紧凑卡片（含 img 和 a[target=_blank]，无 iframe）', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { TurnTail, pagesTurnDefinition, InlinePage } = h._t
      assert.equal(typeof InlinePage, 'function', 'InlinePage 必须保留供旧测试直接测试')
      const def = pagesTurnDefinition
      let st
      for (const ev of [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        toolCall(2, 't1', '内嵌页'),
        toolResult(3, 't1', 1),
      ]) {
        const m = def.match(ev)
        if (m) st = m.role === 'start' ? def.start({}, { event: ev }) : def.update({ state: st }, { event: ev })
      }
      const loc = def.buildLocationData({ state: st }, 'turn', undefined)
      assert.equal(loc.value.pages[0].display, 'inline')
      const opened = []
      const tree = expand(TurnTail({
        turn: { data: new Map([[loc.key, loc.value]]), end: { seq: 9 } },
        seq: 9, t: (k) => k, open: (id, v, title) => opened.push({ id, v, title }),
      }))
      assert.equal(find(tree, (n) => n.type === 'iframe'), null)
      const img = find(tree, (n) => n.type === 'img')
      assert.ok(img, '紧凑卡片必须含 img 缩略图')
      assert.equal(img.props.src, `/dsh-pages/api/thumb?id=${ID}&v=1&theme=light`)
      assert.equal(findAll(tree, (n) => n.type === 'img').length, 1, '卡片里 img 唯一')
      const link = find(tree, (n) => n.type === 'a' && n.props.target === '_blank')
      assert.ok(link, '紧凑卡片必须含 target=_blank 链接')
      assert.match(String(link.props.className), /dsp-url/)
      assert.match(link.props.href, new RegExp(`^https?://.*dsh-pages/page\\?id=${ID}&v=1`))
      assert.equal(texts(link).join(''), link.props.href, '链接文本与 href 一致显示完整 URL')
      assert.equal(link.props.rel, 'noopener noreferrer')
      // 点链接 stopPropagation 不冒泡，点按钮 stopPropagation + go()
      let stopped = false
      link.props.onClick({ stopPropagation: () => { stopped = true } })
      assert.equal(stopped, true)
      assert.equal(opened.length, 0, '点链接不得触发卡片 go()')
      const btn = find(tree, (n) => n.type === 'button' && texts(n).join('') === 'openRight')
      assert.ok(btn)
      btn.props.onClick({ stopPropagation: () => {} })
      assert.deepEqual(opened.pop(), { id: ID, v: 1, title: '内嵌页' })
    })
  } finally { h.dispose() }
})

test('R1 键盘冒泡防护：内部 <a> 按 Enter 不触发卡片 open，外层自身按 Enter 触发 1 次', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { ReadyCard } = h._t
      const opened = []
      const comp = h.renderComponent(ReadyCard, {
        id: ID, v: 2, title: '键盘测试页', t: (k) => k,
        open: (id, v, title) => { opened.push({ id, v, title }) },
      })
      try {
        const tree = comp.tree
        const outer = find(tree, (n) => typeof n.props.className === 'string' && n.props.className.includes('dsp-card'))
        const innerA = find(tree, (n) => n.type === 'a')
        assert.ok(outer, '必须渲染外层 dsp-card')
        assert.ok(innerA, '内部必须有 <a> 完整链接')
        // 内部 <a> 的 onClick 只 stopPropagation，不触发 open
        let linkStopped = false
        innerA.props.onClick({ stopPropagation: () => { linkStopped = true } })
        assert.equal(linkStopped, true)
        assert.equal(opened.length, 0, '内部 <a> 点击不得触发 open')
        // 键盘事件从内部 <a> 冒泡到外层卡片：外层 onKeyDown 应忽略
        let preventedInner = 0
        outer.props.onKeyDown({ target: innerA, currentTarget: outer, key: 'Enter', preventDefault: () => { preventedInner++ } })
        assert.equal(preventedInner, 0, '内部 <a> 冒泡的 Enter 不得被外层 preventDefault')
        assert.equal(opened.length, 0, '内部 <a> 冒泡的 Enter 不得触发 open')
        // 焦点在外层卡片自身（target === currentTarget）按 Enter：正常打开
        let preventedOuter = 0
        outer.props.onKeyDown({ target: outer, currentTarget: outer, key: 'Enter', preventDefault: () => { preventedOuter++ } })
        assert.equal(preventedOuter, 1, '外层自身按 Enter 应 preventDefault')
        assert.equal(opened.length, 1, '外层自身按 Enter 应触发 open 1 次')
        assert.deepEqual(opened[0], { id: ID, v: 2, title: '键盘测试页' })
      } finally { comp.unmount() }
    })
  } finally { h.dispose() }
})

test('R2 原生 tool/result 从 ev.data.meta 读 url，且末行截断时用 meta.id/v 兜底弹出', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const { pagesTurnDefinition, createLiveAutoOpen, setToggle, pageRefOf } = h._t
      const customUrl = 'http://custom.example/dsh-pages/page?id=' + ID + '&v=2'
      const def = pagesTurnDefinition
      const resultEv = {
        type: 'tool/result', seq: 3, surfaceOp: 'append',
        data: {
          turn: 1,
          meta: { url: customUrl, id: ID, v: 2 },
          message: { source: { callId: 'a' }, content: [{ type: 'text', text: `已显示页面\n/dsh-pages/page?id=${ID}&v=1` }], isError: false },
        },
      }
      let st
      for (const ev of [{ type: 'turn/start', seq: 1, data: { turn: 1 } }, toolCall(2, 'a', 'meta链接页'), resultEv]) {
        const m = def.match(ev)
        if (m) st = m.role === 'start' ? def.start({}, { event: ev }) : def.update({ state: st }, { event: ev })
      }
      const loc = def.buildLocationData({ state: st }, 'turn', undefined)
      assert.ok(loc && loc.value.pages.length === 1, 'TurnTail 应收集到 1 个页面')
      assert.equal(loc.value.pages[0].url, customUrl, 'pages[0].url 必须读 ev.data.meta.url 而不是 message.meta / 正文')

      // createLiveAutoOpen：content 末行被截断污染导致 pageRefOf 返回 null 时，用 ev.data.meta.id/v 兜底
      setToggle(true)
      const ctx = createSidebarCtx()
      const es = createFakeEventSource()
      const sessions = { binding: () => ({ eventSource: es }) }
      const truncatedContent = [{ type: 'text', text: `已显示页面\n/dsh-pages/page?id=${ID}&v=1\n(Omitted...)` }]
      assert.equal(pageRefOf({ content: truncatedContent }), null, '前提：末行被污染后 pageRefOf 确实解析不到 ref')
      const stop = createLiveAutoOpen(ctx, { sessions })
      try {
        es.emitAppend([
          toolCall(50, 'c-spill', '截断兜底页'),
          {
            type: 'tool/result', seq: 51, surfaceOp: 'append',
            data: {
              turn: 1,
              meta: { id: ID, v: 5 },
              message: { source: { callId: 'c-spill' }, content: truncatedContent, isError: false },
            },
          },
        ])
        assert.equal(ctx.opened.length, 1, 'pageRefOf 解析不到但 ev.data.meta 合法时应兜底弹出')
        assert.equal(ctx.opened[0].kind, 'dsh-pages-view')
        assert.equal(ctx.opened[0].opts.params.id, ID)
        assert.equal(ctx.opened[0].opts.params.v, 5, '兜底弹出必须使用 meta.v = 5')
      } finally { stop() }
    })
  } finally { h.dispose() }
})

test('R3 ensureStyle HMR 更新：已存在 style 标签时原地刷新 CSS 且不重复 appendChild', async () => {
  const h = loadHarness()
  try {
    await h.withGlobalsAsync(() => {
      const existingEl = { id: 'dsh-pages-style', textContent: 'OLD_CSS' }
      let appendCalls = 0
      h.fakeDoc.getElementById = (id) => (id === 'dsh-pages-style' ? existingEl : null)
      h.fakeDoc.createElement = (tag) => ({ tagName: String(tag).toUpperCase(), id: '', textContent: '' })
      h.fakeDoc.head = { appendChild() { appendCalls++ } }
      const ctx = {
        uiConversation: { events: { register: () => () => {} } },
        slots: {
          inject: (_name, fn) => fn(),
          register: () => () => {},
        },
        locale: { register: () => () => {}, t: (k) => k },
        sidebarRight: { openTab: () => {}, isExpanded: () => false, toggleExpanded: () => {} },
        sidebarRightTabs: { register: () => () => {} },
        effect: (fn) => fn(),
      }
      h.mod.apply(ctx)
      assert.notEqual(existingEl.textContent, 'OLD_CSS', 'HMR 重新 apply 后旧 CSS 必须被替换')
      assert.ok(existingEl.textContent.includes('.dsp-chip-toggle'), '更新后的 textContent 必须包含新 CSS (.dsp-chip-toggle)')
      assert.equal(appendCalls, 0, '已存在 style 标签时不得重复 appendChild')
    })
  } finally { h.dispose() }
})

// 8. PTC run_code 子调用（tool/ptc-dispatch）汇入 pagesTurnDefinition 与 TurnTail

/** 模拟 DSH locationIndex + ConversationNodeAssembler 的最小引擎模型：先更新 location，再执行 match 与 start/update */
function createTurnEngine(def) {
  let currentTurn = undefined
  let currentStep = undefined
  const contexts = new Map()
  const indexEvent = (event) => {
    const d = event.data || {}
    if (event.type === 'turn/start') {
      currentTurn = d.turn
      currentStep = undefined
      return { kind: 'turn', turn: { turn: d.turn } }
    }
    if (event.type === 'turn/end') {
      const loc = currentTurn === d.turn ? { kind: 'turn', turn: { turn: d.turn } } : { kind: 'session' }
      if (currentTurn === d.turn) { currentTurn = undefined; currentStep = undefined }
      return loc
    }
    if (event.type === 'step/start') {
      currentTurn = d.turn
      currentStep = d.step
    } else if (event.type === 'step/end' && currentTurn === d.turn && currentStep === d.step) {
      currentStep = undefined
    }
    const turn = d.turn !== undefined ? d.turn : currentTurn
    if (turn === undefined) return { kind: 'session' }
    const step = d.step !== undefined ? d.step : currentStep
    return { kind: 'step', turn: { turn }, ...(step !== undefined ? { step: { turn, step } } : {}) }
  }
  const feed = (events) => {
    const matched = []
    for (const event of events) {
      const location = indexEvent(event)
      const m = def.match(event)
      matched.push({ event, m, location })
      if (!m) continue
      let ctx = contexts.get(m.id)
      if (!ctx) {
        ctx = { id: m.id, matches: [], state: undefined }
        contexts.set(m.id, ctx)
      }
      const matchArg = { event, role: m.role, location }
      const starting = m.role === 'start' && ctx.state === undefined
      ctx.matches.push(m)
      if (starting) ctx.state = def.start({ state: undefined }, matchArg)
      else if (ctx.state !== undefined) ctx.state = def.update({ state: ctx.state }, matchArg)
    }
    return matched
  }
  return {
    feed,
    replaceWindow(events) {
      currentTurn = undefined
      currentStep = undefined
      contexts.clear()
      return feed([...events].sort((a, b) => a.seq - b.seq))
    },
    buildAll() {
      return [...contexts.values()].map((ctx) => ({ id: ctx.id, ctx, loc: def.buildLocationData({ state: ctx.state }, 'turn', undefined) }))
    },
  }
}

const ptcDispatch = (seq, opts = {}) => ({
  type: 'tool/ptc-dispatch', seq,
  data: {
    rootCallId: opts.rootCallId || 'rc-1',
    parentCallId: opts.parentCallId || 'rc-1',
    subCallId: opts.subCallId || 'rc-1:ptc:1',
    name: opts.name || 'show_page',
    arguments: opts.arguments !== undefined ? opts.arguments : { title: opts.title || 'PTC页', display: opts.display || 'card' },
    isError: opts.isError === true,
    content: opts.content || [{ type: 'text', text: opts.text || `已生成页面\n/dsh-pages/page?id=${opts.id || ID}&v=${opts.v || 1}&h=300` }],
    ...(opts.meta !== undefined ? { meta: opts.meta } : { meta: { id: opts.id || ID, v: opts.v || 1, title: opts.title || 'PTC页', display: opts.display || 'card', url: opts.url || `http://127.0.0.1:3080/dsh-pages/page?id=${opts.id || ID}&v=${opts.v || 1}` } }),
  },
})

const ptcTurnEvents = () => [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'step/start', seq: 2, data: { turn: 1, step: 1 } },
  { type: 'tool/call', seq: 3, data: { turn: 1, step: 1, callId: 'rc-1', name: 'run_code', arguments: JSON.stringify({ code: 'inspect(await tools.show_page({ title: "PTC页" }))', description: 'PTC 生成网页' }) } },
]

test('PTC 单次生成：tool/ptc-dispatch（无 data.turn、arguments 为对象）归入同一 Context 并渲染 TurnTail 紧凑卡片', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pagesTurnDefinition, TurnTail, setToggle } = h._t
      const ptcMeta = { id: ID, v: 1, title: 'PTC页', display: 'card', url: `http://127.0.0.1:3080/dsh-pages/page?id=${ID}&v=1` }
      const events = [
        ...ptcTurnEvents(),
        ptcDispatch(4, { meta: ptcMeta }),
        { type: 'tool/result', seq: 5, surfaceOp: 'append', data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'rc-1' }, content: [{ type: 'text', text: 'PTC 工具已完成' }], isError: false } } },
        { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      assert.equal(events[3].data.turn, undefined, '前提：PTC 事件 data 中故意不带 turn')
      assert.equal(typeof events[3].data.arguments, 'object', '前提：PTC arguments 是规范化对象')

      for (const mode of ['append', 'replaceWindow']) {
        const engine = createTurnEngine(pagesTurnDefinition)
        const matched = mode === 'append' ? engine.feed(events) : engine.replaceWindow(events)
        const ptcMatch = matched.find((x) => x.event.type === 'tool/ptc-dispatch').m
        assert.ok(ptcMatch, `${mode}: PTC show_page 事件必须被 match`)
        assert.equal(ptcMatch.id, '1', `${mode}: 必须归入 turn/start 的 Context id "1"`)
        assert.equal(ptcMatch.role, 'update', 'PTC 子调用只能是 update，不能另起 start')
        for (const ctx of engine.buildAll()) {
          assert.equal(ctx.ctx.matches[0].role, 'start', '引擎约束：Context matches[0] 必须是 start')
        }
        const all = engine.buildAll().filter((x) => x.loc !== null)
        assert.equal(all.length, 1, `${mode}: 只能有一个 Context 发布 TURN_KEY locationData`)
        const loc = all[0].loc
        assert.equal(loc.turn, 1)
        assert.equal(loc.key, 'dsh-pages-turn')
        assert.equal(loc.value.pages.length, 1, `${mode}: 应收集到 1 个 PTC 页面`)
        assert.deepEqual(
          (({ id, v, h: ph, title, display, url }) => ({ id, v, h: ph, title, display, url }))(loc.value.pages[0]),
          { id: ID, v: 1, h: 300, title: 'PTC页', display: 'card', url: ptcMeta.url },
        )

        for (const toggleOn of [true, false]) {
          setToggle(toggleOn)
          const tree = expand(TurnTail({
            turn: { data: new Map([[loc.key, loc.value]]), end: { seq: 6 } },
            seq: 6, t: (k) => k, open: () => {},
          }))
          assert.ok(tree, `${mode} toggle=${toggleOn}: TurnTail 不应为 null`)
          assert.ok(tree.props.className.includes('dsp-tail'))
          const cards = findAll(tree, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).includes('dsp-card'))
          assert.equal(cards.length, 1, 'TurnTail 必须渲染 1 张 .dsp-card')
          assert.equal(cards[0].props['data-dsh-page-id'], ID)
          const img = find(tree, (n) => n.type === 'img')
          assert.ok(img, '紧凑卡片必须含缩略图 <img>')
          const link = find(tree, (n) => n.type === 'a' && n.props.className === 'dsp-url')
          assert.ok(link, '紧凑卡片必须含 a.dsp-url')
          assert.ok(link.props.href.startsWith('http://'), 'a.dsp-url href 必须是完整 http 链接')
          assert.ok(link.props.href.includes(`id=${ID}`))
          const btn = find(tree, (n) => n.type === 'button' && texts(n).join('') === 'openRight')
          assert.ok(btn, '紧凑卡片必须含「在右侧打开」按钮')
          assert.equal(findAll(tree, (n) => n.type === 'iframe').length, 0, '紧凑卡片内 iframe 数必须为 0')
        }
        setToggle(true)
      }
    })
  } finally { h.dispose() }
})

test('PTC 父 run_code 结果不重复触发：父 tool/result 文本含 URL 甚至末行路径也不当成 show_page 收集', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pagesTurnDefinition } = h._t
      const fullUrl = `http://127.0.0.1:3080/dsh-pages/page?id=${ID}&v=1`
      const events = [
        ...ptcTurnEvents(),
        ptcDispatch(4, { subCallId: 'rc-1:ptc:1' }),
        {
          type: 'tool/result', seq: 5, surfaceOp: 'append',
          data: {
            turn: 1, step: 1,
            message: { source: { kind: 'tool', callId: 'rc-1' }, content: [{ type: 'text', text: `已生成页面\n${fullUrl}\n/dsh-pages/page?id=${ID}&v=1` }], isError: false },
          },
        },
        { type: 'turn/end', seq: 6, data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      const engine = createTurnEngine(pagesTurnDefinition)
      engine.feed(events)
      const loc = engine.buildAll()[0].loc
      assert.ok(loc, '应发布 locationData')
      assert.equal(loc.value.pages.length, 1, 'PTC 页面只收一次，父 run_code 的 tool/result 不得重复收集')
      assert.equal(loc.value.pages[0].callId, 'rc-1:ptc:1')
    })
  } finally { h.dispose() }
})

test('PTC 同回合改两次同一页只留更高版本；replaceWindow 重放不重复也不出两张卡片', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pagesTurnDefinition } = h._t
      const base = [
        { type: 'turn/start', seq: 10, data: { turn: 2 } },
        { type: 'tool/call', seq: 11, data: { turn: 2, step: 1, callId: 'rc-a', name: 'run_code', arguments: '{}' } },
        ptcDispatch(12, { parentCallId: 'rc-a', subCallId: 'rc-a:ptc:1', v: 1, title: '第一版' }),
        ptcDispatch(13, { parentCallId: 'rc-a', subCallId: 'rc-a:ptc:2', v: 2, title: '第二版（修好）' }),
        { type: 'tool/result', seq: 14, surfaceOp: 'append', data: { turn: 2, step: 1, message: { source: { callId: 'rc-a' }, content: [{ type: 'text', text: 'done' }], isError: false } } },
        { type: 'turn/end', seq: 15, data: { turn: 2, reason: { kind: 'completed' } } },
      ]
      const inc = createTurnEngine(pagesTurnDefinition)
      for (const ev of base) inc.feed([ev])
      // 迟到/重放的旧版本（seq 更大但 v 更旧）不得覆盖 v2
      inc.feed([ptcDispatch(16, { parentCallId: 'rc-a', subCallId: 'rc-a:ptc:3', v: 1, title: '迟到的旧版' })])
      const locInc = inc.buildAll().find((x) => x.loc)?.loc
      assert.ok(locInc)
      assert.deepEqual(locInc.value.pages.map((p) => [p.v, p.title]), [[2, '第二版（修好）']])

      const replay = createTurnEngine(pagesTurnDefinition)
      replay.replaceWindow(base)
      const locReplay = replay.buildAll().find((x) => x.loc)?.loc
      assert.ok(locReplay)
      assert.equal(locReplay.turn, 2)
      assert.deepEqual(locReplay.value.pages.map((p) => [p.v, p.title]), [[2, '第二版（修好）']])
      assert.equal(replay.buildAll().filter((x) => x.loc !== null).length, 1)
    })
  } finally { h.dispose() }
})

test('PTC 异常与噪音过滤：isError、其它工具、非法 meta、非 append 结果不收集；无 turn 归属时不瞎猜', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pagesTurnDefinition } = h._t
      const def = pagesTurnDefinition
      // turn/start 之前的孤立 PTC 事件：match 必须返回 null（没有 turn 号时不瞎猜）
      assert.equal(def.match(ptcDispatch(1, { subCallId: 'orphan' })), null, '没有 turn/start 且 location 未知时 match 不应返回 Context id')

      const noise = [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        ptcDispatch(2, { subCallId: 'p-err', isError: true, title: '失败页' }),
        ptcDispatch(3, { subCallId: 'p-bash', name: 'bash', title: 'Bash页' }),
        ptcDispatch(4, {
          subCallId: 'p-trunc-nometa',
          content: [{ type: 'text', text: `已显示\n/dsh-pages/page?id=${ID}&v=1\n(Omitted...)` }],
          meta: { id: 'bad_id', v: 1 },
        }),
        toolCall(5, 'native-rep', '原生替换'),
        { ...toolResult(6, 'native-rep', 1), surfaceOp: 'replace' },
        { type: 'turn/end', seq: 7, data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      const engine = createTurnEngine(def)
      engine.feed(noise)
      const loc = engine.buildAll()[0].loc
      assert.ok(loc)
      assert.equal(loc.value.pages.length, 0, '错误、非 show_page、非法引用与 replace 副本都不应被收集')
      assert.equal(def.match(ptcDispatch(8, { name: 'bash' })), null, '非 show_page 的 ptc-dispatch match 返回 null')
    })
  } finally { h.dispose() }
})

test('PTC 跨 Turn 隔离与混合调用：原生与 PTC 各自归回合，Context id 不同且 buildLocationData.turn 与 id 一致', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pagesTurnDefinition } = h._t
      const ID_A = 'aaaaaa1-11111111'
      const ID_B = 'bbbbbb2-22222222'
      const ID_C = 'cccccc3-33333333'
      const events = [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        { type: 'tool/call', seq: 2, data: { turn: 1, callId: 'na', name: 'show_page', arguments: JSON.stringify({ title: '原生A' }) } },
        { type: 'tool/result', seq: 3, surfaceOp: 'append', data: { turn: 1, message: { source: { callId: 'na' }, content: [{ type: 'text', text: `/dsh-pages/page?id=${ID_A}&v=1` }], isError: false } } },
        { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 10, data: { turn: 2 } },
        { type: 'tool/call', seq: 11, data: { turn: 2, callId: 'rc-b', name: 'run_code', arguments: '{}' } },
        ptcDispatch(12, { rootCallId: 'rc-b', parentCallId: 'rc-b', subCallId: 'rc-b:ptc:1', id: ID_B, title: 'PTC-B', text: `/dsh-pages/page?id=${ID_B}&v=3` }),
        { type: 'tool/result', seq: 13, surfaceOp: 'append', data: { turn: 2, message: { source: { callId: 'rc-b' }, content: [{ type: 'text', text: 'ok' }], isError: false } } },
        { type: 'turn/end', seq: 14, data: { turn: 2, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 20, data: { turn: 3 } },
        { type: 'tool/call', seq: 21, data: { turn: 3, callId: 'rc-c', name: 'run_code', arguments: '{}' } },
        ptcDispatch(22, { rootCallId: 'rc-c', parentCallId: 'rc-c', subCallId: 'rc-c:ptc:1', id: ID_C, title: '纯PTC-C', text: `/dsh-pages/page?id=${ID_C}&v=1` }),
        { type: 'turn/end', seq: 23, data: { turn: 3, reason: { kind: 'completed' } } },
      ]
      for (const mode of ['append', 'replaceWindow']) {
        const engine = createTurnEngine(pagesTurnDefinition)
        const matched = mode === 'append' ? engine.feed(events) : engine.replaceWindow(events)
        const pubs = engine.buildAll().filter((x) => x.loc !== null)
        assert.equal(pubs.length, 3, `${mode}: 3 个含页面的回合应各自发布一份 locationData`)
        assert.deepEqual(pubs.map((x) => x.id).sort(), ['1', '2', '3'], `${mode}: Context id 各不相同`)
        for (const p of pubs) {
          assert.equal(String(p.loc.turn), p.id, `${mode}: buildLocationData.turn 必须与 Context id 一致`)
          assert.equal(p.ctx.matches[0].role, 'start')
        }
        assert.deepEqual(pubs.find((p) => p.id === '1').loc.value.pages.map((p) => p.id), [ID_A])
        assert.deepEqual(pubs.find((p) => p.id === '2').loc.value.pages.map((p) => [p.id, p.v]), [[ID_B, 3]])
        assert.deepEqual(pubs.find((p) => p.id === '3').loc.value.pages.map((p) => p.id), [ID_C])

        // 防御：把 turn 1 的 location 塞给 turn 2 的 Context，update 不得收下跨 turn 的 PTC 子调用
        const ctx2 = engine.buildAll().find((p) => p.id === '2').ctx
        const before = ctx2.state.pages.length
        const mismatched = { ...ptcDispatch(30, { id: ID_A, v: 9 }), data: { ...ptcDispatch(30).data } }
        const stAfter = pagesTurnDefinition.update({ state: ctx2.state }, { event: mismatched, role: 'update', location: { kind: 'step', turn: { turn: 1 }, step: { turn: 1, step: 1 } } })
        assert.equal(stAfter.pages.length, before, 'location.turn 与 Context 不一致时必须忽略')
        // location 解析不到 turn（session / unresolved）时同样放弃收集
        const stNoLoc = pagesTurnDefinition.update({ state: ctx2.state }, { event: mismatched, role: 'update', location: { kind: 'unresolved' } })
        assert.equal(stNoLoc.pages.length, before, 'location 无法解析 turn 时不得瞎猜 turn 号')
        assert.ok(matched.length === events.length)
      }
    })
  } finally { h.dispose() }
})

test('PTC 末行截断兜底（spill）：pageRefOf 为 null 但 meta.id / meta.v 合法时靠 meta 兜底收集', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pagesTurnDefinition, TurnTail, pageRefOf } = h._t
      const truncated = [{ type: 'text', text: `已显示页面\n/dsh-pages/page?id=${ID}&v=1\n(Omitted...)` }]
      assert.equal(pageRefOf({ content: truncated }), null, '前提：末行截断后 pageRefOf 确实解析不到')
      const meta = { id: ID, v: 5, title: '截断兜底页', display: 'inline', url: `http://127.0.0.1:3080/dsh-pages/page?id=${ID}&v=5` }
      const events = [
        ...ptcTurnEvents(),
        ptcDispatch(4, { content: truncated, meta }),
        { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } },
      ]
      const engine = createTurnEngine(pagesTurnDefinition)
      engine.replaceWindow(events)
      const loc = engine.buildAll()[0].loc
      assert.ok(loc && loc.value.pages.length === 1, 'meta 兜底应收集到 1 个页面')
      assert.equal(loc.value.pages[0].id, ID)
      assert.equal(loc.value.pages[0].v, 5)
      assert.equal(loc.value.pages[0].title, 'PTC页')
      assert.equal(loc.value.pages[0].url, meta.url)
      const tree = expand(TurnTail({
        turn: { data: new Map([[loc.key, loc.value]]), end: { seq: 5 } },
        seq: 5, t: (k) => k, open: () => {},
      }))
      assert.ok(tree && tree.props.className.includes('dsp-tail'))
      assert.ok(find(tree, (n) => n.type === 'a' && n.props.className === 'dsp-url' && n.props.href === meta.url))
    })
  } finally { h.dispose() }
})

test('PTC 分页截断防御：窗口起点截掉 turn/start 时不抛引擎异常、不错误发布其他 turn 的 locationData', async () => {
  const h = loadHarness()
  try {
    h.withGlobals(() => {
      const { pagesTurnDefinition } = h._t
      // 窗口从 turn 5 的中间开始：locationIndex 在 rebuild 时若窗口内没有任何 turn 坐标，PTC 事件的 location 可能是 session/unresolved
      const windowTail = [
        ptcDispatch(102, { rootCallId: 'rc-5', parentCallId: 'rc-5', subCallId: 'rc-5:ptc:1' }),
      ]
      const engine = createTurnEngine(pagesTurnDefinition)
      assert.doesNotThrow(() => { engine.replaceWindow(windowTail) })
      for (const item of engine.buildAll()) {
        if (item.loc !== null) {
          assert.equal(Number.isSafeInteger(item.loc.turn), true, '一旦发布 locationData，turn 必须是安全整数')
          assert.equal(String(item.loc.turn), item.id)
        }
      }
      // 若引擎在窗口内给了明确的 turn location（如窗口内存在父 run_code 的 tool/call 但缺 turn/start），
      // 增量 match 仍可能因游标与 turn 不一致产生不同 Context id；引擎必须不抛错、不串数据。
      const partial = [
        { type: 'tool/call', seq: 101, data: { turn: 5, step: 2, callId: 'rc-5', name: 'run_code', arguments: '{}' } },
        ptcDispatch(102, { rootCallId: 'rc-5', parentCallId: 'rc-5', subCallId: 'rc-5:ptc:1' }),
      ]
      const e2 = createTurnEngine(pagesTurnDefinition)
      assert.doesNotThrow(() => { e2.replaceWindow(partial) })
    })
  } finally { h.dispose() }
})
