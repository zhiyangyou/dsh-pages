/**
 * M88 独立隔离端到端浏览器验证（e2e-runner 编写并实际运行）。
 *
 * 隔离保证：
 *   - 所有临时 HOME / USERPROFILE / DSH_HOME / TMP / npm cache / pnpm store / Chrome profile 均落在 mkdtemp 目录内；
 *   - 复用本机已装 DSH CLI（只读调用，不往其目录写任何文件）；npm pack 当前仓库 tgz 后用 dsh plugin add 安装进临时 web profile；
 *   - 使用独立非 3080 端口与 Anthropic Messages 假模型 SSE（原生 tool_use 调 show_page，PTC 模式下调 run_code 子调用 show_page），绝不请求或触碰 127.0.0.1:3080 与真实 ~/.dsh；
 *   - 结束（含异常 finally）taskkill 子进程树（DSH、无头 Chrome、体检浏览器）并清理临时目录（--keep 可保留排查）。
 *
 * 用法：node e2e/e2e-m88.mjs [--port <端口>] [--keep]
 * 退出码：6 组场景与隔离红线全部通过为 0，任一 [FAIL] 为 1。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { spawn, spawnSync, execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const arg = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d)
const KEEP = argv.includes('--keep')
const WIN = process.platform === 'win32'
const REGISTRY = 'https://registry.npmjs.org/'
const FORBIDDEN_PORT = 3080
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
const check = (name, cond, extra = '') => {
  const ok = !!cond
  results.push({ name, ok })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${ok && extra ? ' | ' + String(extra).slice(0, 400) : !ok && extra ? ' -> ' + String(extra).slice(0, 1500) : ''}`)
  return ok
}
const failed = () => results.filter((r) => !r.ok)
const redact = (s) => String(s || '').replace(/([?&]token=)[^\s&]+/g, '$1[redacted]')
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

// ── 隔离临时目录 ──
const OS_TMPDIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp') : fs.realpathSync(os.tmpdir())
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(OS_TMPDIR, 'dsh-m88-e2e-'))).replace(/^\\\\\?\\/, '')
const HOME = path.join(tmp, 'home')
const DSH_HOME = path.join(tmp, 'dsh-home')
const TMP_DIR = path.join(tmp, 'tmp')
for (const d of [HOME, DSH_HOME, TMP_DIR, path.join(tmp, 'npm-cache'), path.join(tmp, 'pnpm-store')]) fs.mkdirSync(d, { recursive: true })
const SHOTS = path.join(tmp, 'shots')
fs.mkdirSync(SHOTS, { recursive: true })
const REAL_USER_HOME = os.homedir()

function snapshotRealState() {
  const snap = { files: {}, pages: {} }
  for (const rel of ['profiles/web/package.json', 'profiles/web/cordis.patch.yml']) {
    const p = path.join(REAL_USER_HOME, '.dsh', rel)
    try { snap.files[rel] = sha256(fs.readFileSync(p)) } catch { snap.files[rel] = 'missing' }
  }
  const pagesDir = path.join(REAL_USER_HOME, '.dsh', 'dsh-pages', 'pages')
  try {
    for (const ent of fs.readdirSync(pagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory() || !/^[a-z0-9]{6,16}-[a-f0-9]{8}$/.test(ent.name)) continue // 只统计真实页面目录（排除运行时 .locks 锁目录）
      const full = path.join(pagesDir, ent.name)
      if (ent.isDirectory()) {
        const items = {}
        for (const f of fs.readdirSync(full).sort()) {
          try { const st = fs.statSync(path.join(full, f)); items[f] = `${st.size}:${Math.round(st.mtimeMs)}` } catch { items[f] = 'gone' }
        }
        snap.pages[ent.name] = JSON.stringify(items)
      } else {
        try { const st = fs.statSync(full); snap.pages[ent.name] = `${st.size}:${Math.round(st.mtimeMs)}` } catch { snap.pages[ent.name] = 'gone' }
      }
    }
  } catch { /* 目录不存在 */ }
  return snap
}
const realBefore = snapshotRealState()
const realPageIdsBefore = Object.keys(realBefore.pages)
console.log('[ISOLATION] 真实 ~/.dsh/profiles/web/package.json sha256 =', realBefore.files['profiles/web/package.json'])
console.log('[ISOLATION] 真实 ~/.dsh/profiles/web/cordis.patch.yml sha256 =', realBefore.files['profiles/web/cordis.patch.yml'])
console.log('[ISOLATION] 真实 ~/.dsh/dsh-pages/pages 目录数 =', realPageIdsBefore.length, realPageIdsBefore.join(','))
console.log('[ISOLATION] 临时目录 tmp =', tmp, 'HOME =', HOME, 'DSH_HOME =', DSH_HOME)

const env = {
  ...process.env,
  HOME,
  USERPROFILE: HOME,
  DSH_HOME,
  TMP: TMP_DIR,
  TEMP: TMP_DIR,
  TMPDIR: TMP_DIR,
  XDG_CACHE_HOME: path.join(tmp, 'xdg-cache'),
  XDG_CONFIG_HOME: path.join(tmp, 'xdg-config'),
  npm_config_registry: REGISTRY,
  npm_config_cache: path.join(tmp, 'npm-cache'),
  npm_config_store_dir: path.join(tmp, 'pnpm-store'),
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  npm_config_update_notifier: 'false',
  NPM_CONFIG_USERCONFIG: path.join(tmp, 'npmrc'),
  DEEPSEEK_API_KEY: 'sk-e2e-m88-fake',
  DSH_TELEMETRY_DISABLED: '1',
}
fs.writeFileSync(path.join(tmp, 'npmrc'), `registry=${REGISTRY}\n`)
delete env.DSH_PAGES_CHECK
delete env.DSH_PAGES_BROWSER

function findNpmCli() {
  const execDir = path.dirname(process.execPath)
  const candidates = [
    path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
  ]
  const hit = candidates.find((p) => fs.existsSync(p))
  if (!hit) throw new Error('找不到 npm-cli.js：' + candidates.join(', '))
  return hit
}
const run = (cmd, args, opts = {}) => {
  const r = cmd === 'npm'
    ? spawnSync(process.execPath, [findNpmCli(), ...args], { env, encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true, ...opts })
    : spawnSync(cmd, args, { env, encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true, ...opts })
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() }
}

async function pickFreePort(preferred) {
  const candidates = preferred ? [Number(preferred)] : []
  if (candidates.length && (candidates[0] === FORBIDDEN_PORT || candidates[0] < 1024 || candidates[0] > 65535)) {
    throw new Error(`--port 非法或指向禁用端口 ${FORBIDDEN_PORT}`)
  }
  for (let i = 0; i < 50; i++) if (!preferred) candidates.push(3220 + i)
  for (const p of candidates) {
    if (p === FORBIDDEN_PORT) continue
    const ok = await new Promise((resolve) => {
      const srv = net.createServer()
      srv.once('error', () => resolve(false))
      srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(true)))
    })
    if (ok) return p
  }
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => (p === FORBIDDEN_PORT ? reject(new Error('分到禁用端口 3080')) : resolve(p)))
    })
  })
}

// ── 测试页面素材 ──
const TITLE_A = 'ALPHA旗舰手机对比'
const TITLE_B = 'BETA搬家采购清单'
const TITLE_PTC = 'PTC模式回合报告'
const pageHtml = (title, body) => `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>:root{--bg:#f7f8fa;--card:#fff;--fg:#1f2329}:root[data-theme="dark"]{--bg:#17181b;--card:#24262b;--fg:#ececec}body{font-family:system-ui,"Microsoft YaHei",sans-serif;margin:0;padding:24px;color:var(--fg);background:var(--bg)}h1{font-size:24px;margin:0 0 12px}section{background:var(--card);border-radius:12px;padding:16px 20px;margin:12px 0;line-height:1.7}ul{margin:8px 0;padding-left:22px}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`
const HTML_A_V1 = pageHtml(TITLE_A, '<section><p>第一版：三款旗舰手机核心参数一览，覆盖屏幕、续航与影像表现。</p><ul><li>屏幕：6.3 英寸 OLED 120Hz</li><li>续航：典型使用一天半</li><li>影像：主摄 5000 万像素</li></ul></section>')
const HTML_A_V2 = pageHtml(TITLE_A, '<section><p>第二版更新：按性价比重新排序后的对比结论，补充价格与重量维度。</p><ul><li>性价比首选：标准版旗舰，重量 198g</li><li>长续航首选：Pro Max 款，电池 5000mAh</li></ul></section><section><p>第二版新增总结段落：日常均衡使用推荐标准版。</p></section>')
const HTML_B = pageHtml(TITLE_B, '<section><p>搬家前两周准备事项清单：</p><ul><li>预约搬家公司并确认报价</li><li>办理宽带移机与水电燃气过户</li><li>打包季节性衣物并标注箱号</li></ul></section>')
const HTML_PTC = pageHtml(TITLE_PTC, '<section><p>PTC 模式经 run_code 子调用 show_page 生成：验证侧边自动弹出与对话末尾紧凑卡片同时出现。</p></section>')

// ── 假模型：Anthropic Messages SSE（原生 tool_use 调 show_page；收到 tool_result 后把完整 URL 拼成 Markdown [页面](URL) 输出） ──
const llmLog = []
const toolResults = []
let pageIdA = ''
let toolSeq = 0
const textOf = (m) => (typeof m.content === 'string' ? m.content : (m.content || []).map((c) => c.text || (c.type === 'tool_result' ? '[tool_result]' : '')).join(' '))
const allToolResultsText = (msgs) => msgs.filter((m) => m.role === 'user' && Array.isArray(m.content)).flatMap((m) => m.content.filter((c) => c.type === 'tool_result')).map((c) => (typeof c.content === 'string' ? c.content : (c.content || []).map((x) => x.text || '').join(''))).join('\n')
const extractUrl = (txt) => (/https?:\/\/[^\s）)\]"'<>]*\/dsh-pages\/page\?id=[a-z0-9-]+&v=\d+/.exec(txt) || [''])[0]
let dshWebOrigin = ''

async function sse(res, blocks, stop) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  ev('message_start', { message: { id: `msg_${Date.now()}_${toolSeq}`, type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
  for (const [i, b] of blocks.entries()) {
    if (b.type === 'text') {
      ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: b.text } })
    } else {
      ev('content_block_start', { index: i, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } })
      const json = JSON.stringify(b.input)
      const step = Math.ceil(json.length / 20)
      for (let at = 0; at < json.length; at += step) ev('content_block_delta', { index: i, delta: { type: 'input_json_delta', partial_json: json.slice(at, at + step) } })
    }
    ev('content_block_stop', { index: i })
  }
  ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } })
  ev('message_stop', {})
  res.end()
}

const llm = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
  if (req.method === 'GET' && !req.url.includes('/messages')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'deepseek-flash', object: 'model' }] }))
    return
  }
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', async () => {
    if (!req.url.includes('/messages')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return }
    let body = {}
    try { body = JSON.parse(raw) } catch { /* ignore */ }
    const msgs = body.messages || []
    const last = msgs[msgs.length - 1] || {}
    const hasShowPage = Array.isArray(body.tools) && body.tools.some((t) => t.name === 'show_page')
    const hasRunCode = Array.isArray(body.tools) && body.tools.some((t) => t.name === 'run_code')
    const lastText = textOf(last)
    const lastUserMsg = [...msgs].reverse().find((m) => m.role === 'user' && !(Array.isArray(m.content) && m.content.some((c) => c && c.type === 'tool_result')))
    const lastPromptText = lastUserMsg ? textOf(lastUserMsg) : ''
    llmLog.push({ toolsCount: (body.tools || []).length, hasShowPage, hasRunCode, last: lastText.slice(0, 140) })

    if (!Array.isArray(body.tools) || body.tools.length === 0) {
      return sse(res, [{ type: 'text', text: 'M88页面测试' }], 'end_turn')
    }
    const isToolResult = lastText.includes('[tool_result]') || (Array.isArray(last.content) && last.content.some((c) => c && c.type === 'tool_result'))
    const id = () => `toolu_m88_${Date.now()}_${++toolSeq}`
    if (isToolResult) {
      const trBlocks = (last.content || []).filter((c) => c && c.type === 'tool_result')
      const trText = trBlocks.map((c) => (typeof c.content === 'string' ? c.content : (c.content || []).map((x) => x.text || '').join(''))).join('\n')
      const callId = trBlocks[0]?.tool_use_id || ''
      let url = extractUrl(trText)
      if (!url) {
        const rel = (/\/dsh-pages\/page\?id=[a-z0-9-]+&v=\d+/.exec(trText) || [''])[0]
        if (rel && dshWebOrigin) url = `${dshWebOrigin}${rel}`
      }
      let title = ''
      let toolName = ''
      for (const m of msgs) for (const c of (Array.isArray(m.content) ? m.content : [])) if (c && c.type === 'tool_use' && c.id === callId) { title = c.input?.title || ''; toolName = c.name || '' }
      if (!title && lastPromptText.includes('MAKE-PTC')) title = TITLE_PTC
      if (!pageIdA && title === TITLE_A && url) pageIdA = (/[?&]id=([^&]+)/.exec(url) || [])[1] || ''
      toolResults.push({ text: trText, url, title, callId, toolName })
      const text = url ? `已为你做好网页：[${title || '点击查看网页'}](${url})\n\n页面已生成，点击上面的完整链接或右侧预览即可查看。` : `生成页面时遇到问题：${trText.slice(0, 300)}`
      return sse(res, [{ type: 'text', text }], 'end_turn')
    }

    if (hasRunCode && lastPromptText.includes('MAKE-PTC')) {
      const ptcHtmlJson = JSON.stringify(HTML_PTC)
      const code = `const r = await tools.show_page({ title: ${JSON.stringify(TITLE_PTC)}, html: ${ptcHtmlJson}, display: 'card' });\ninspect(r.text);`
      return sse(res, [{ type: 'tool_use', id: id(), name: 'run_code', input: { code, description: 'PTC 调用 show_page 生成测试网页' } }], 'tool_use')
    }
    if (!hasShowPage) return sse(res, [{ type: 'text', text: 'ERROR_NO_SHOW_PAGE_TOOL：模型工具列表里没有 show_page' }], 'end_turn')
    if (lastText.includes('MAKE-B')) {
      return sse(res, [{ type: 'tool_use', id: id(), name: 'show_page', input: { title: TITLE_B, html: HTML_B } }], 'tool_use')
    }
    if (lastText.includes('MAKE-V2')) {
      const explicit = (/page_id=([a-z0-9-]+)/.exec(lastText) || [])[1]
      const ids = [...allToolResultsText(msgs).matchAll(/page_id:\s*([a-z0-9]{6,16}-[a-f0-9]{8})/g)].map((m) => m[1])
      const targetId = explicit || pageIdA || ids[0] || ''
      return sse(res, [{ type: 'tool_use', id: id(), name: 'show_page', input: { title: TITLE_A, html: HTML_A_V2, ...(targetId ? { page_id: targetId } : {}) } }], 'tool_use')
    }
    if (lastText.includes('MAKE-A')) {
      return sse(res, [{ type: 'tool_use', id: id(), name: 'show_page', input: { title: TITLE_A, html: HTML_A_V1 } }], 'tool_use')
    }
    return sse(res, [{ type: 'text', text: '好的，我可以把内容做成网页。' }], 'end_turn')
  })
})

// ── 无头 Chrome（CDP 走 --remote-debugging-pipe，与 e2e-pages.mjs 一致） ──
function chromeBin() {
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean)
  const c = {
    darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    win32: [...roots.map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')), ...roots.map((d) => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))],
    linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium'],
  }
  return [process.env.CHROME_BIN, ...(c[process.platform] || [])].filter(Boolean).find((p) => fs.existsSync(p)) || null
}
function launchChrome(bin) {
  const udd = path.join(tmp, 'chrome-profile')
  fs.mkdirSync(udd, { recursive: true })
  // 同 lib/browser.js:240：Windows 上 USERPROFILE 指向临时目录会让 Chrome 静默卡死；Chrome 的所有配置/缓存由 --user-data-dir 收进 tmp 内
  const chromeEnv = WIN ? { ...env, USERPROFILE: os.userInfo().homedir } : env
  const proc = spawn(bin, ['--remote-debugging-pipe', `--user-data-dir=${udd}`, '--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-crash-reporter', '--disable-breakpad', '--disable-extensions', '--disable-background-networking',
    '--window-size=1440,900', '--force-device-scale-factor=1', '--lang=zh-CN', '--no-proxy-server', ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []), ...(process.platform === 'linux' && process.getuid?.() === 0 ? ['--no-sandbox'] : []), 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true, env: chromeEnv })
  let chromeStderr = ''
  proc.stderr?.on('data', (d) => { chromeStderr = (chromeStderr + d.toString()).slice(-8000) })
  proc.on('exit', (code) => { for (const [, p] of pending) p.reject(new Error(`Chrome 提前退出 code=${code}: ${chromeStderr.slice(-500)}`)); pending.clear() })
  const pending = new Map()
  let seq = 0
  let buf = Buffer.alloc(0)
  const consoleLogs = []
  proc.stdio[4].on('data', (d) => {
    buf = Buffer.concat([buf, d])
    let i
    while ((i = buf.indexOf(0)) >= 0) {
      const msg = JSON.parse(buf.subarray(0, i).toString('utf8'))
      buf = buf.subarray(i + 1)
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || a.type)).join(' ')
        if (/error|warn|dsh-pages/i.test(msg.params.type + ' ' + text)) consoleLogs.push(`[${msg.params.type}] ${text}`.slice(0, 500))
      } else if (msg.method === 'Runtime.exceptionThrown') {
        consoleLogs.push('[exception] ' + JSON.stringify(msg.params.exceptionDetails).slice(0, 500))
      }
      const p = msg.id && pending.get(msg.id)
      if (!p) continue
      pending.delete(msg.id)
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result)
    }
  })
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    proc.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`)
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} 超时`)) }, 30000)
  })
  const close = () => new Promise((r) => {
    if (proc.exitCode !== null) return r()
    if (WIN) execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => r())
    else { proc.kill('SIGKILL'); setTimeout(r, 500) }
  })
  return { cdp, close, proc, consoleLogs }
}

function findLocalCliDir() {
  const cliDirArg = arg('--cli-dir', '')
  const appData = process.env.APPDATA || path.join(REAL_USER_HOME, 'AppData', 'Roaming')
  const candidates = [
    ...(cliDirArg ? [path.resolve(cliDirArg), path.join(path.resolve(cliDirArg), 'node_modules', '@deepseek-ai', 'dsh')] : []),
    path.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh'),
    'C:\\Users\\youzy2\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh',
  ]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'lib', 'bin.js')) && fs.existsSync(path.join(dir, 'package.json'))) return path.resolve(dir)
  }
  return null
}

// 在页面上下文判断右侧栏状态（字符串供 Runtime.evaluate 反复求值）
const SIDE_PROBE_JS = `(() => {
  const isShown = (el) => {
    if (!el || !el.isConnected) return false
    if (el.closest('[hidden], [aria-hidden="true"]')) return false
    const r = el.getBoundingClientRect()
    if (r.width < 20 || r.height < 20 || r.left >= window.innerWidth || r.right <= 0) return false
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n)
      if (cs.display === 'none' || cs.visibility === 'hidden') return false
    }
    return true
  }
  const panels = [...document.querySelectorAll('[data-sidebar-right-panel]')].filter((p) => !p.closest('[hidden]'))
  const openPanels = panels.filter((p) => p.hasAttribute('data-sidebar-right-open') && p.getAttribute('aria-hidden') !== 'true')
  const sideFrames = [...document.querySelectorAll('iframe')].filter((f) => !f.closest('.dsp-tail') && (f.getAttribute('src') || '').includes('/dsh-pages/page') && isShown(f)).map((f) => f.getAttribute('src'))
  const fullFrames = [...document.querySelectorAll('iframe.dsp-full')].filter(isShown).map((f) => f.getAttribute('src'))
  const galleryEl = [...document.querySelectorAll('.dsp-gallery')].find(isShown)
  const galleryCells = galleryEl ? [...galleryEl.querySelectorAll('div.dsp-gcell')].filter(isShown) : []
  const galleryItems = galleryEl ? [...galleryEl.querySelectorAll('button.dsp-gitem')].filter(isShown) : []
  return { open: openPanels.length > 0, sideFrames, fullFrames, galleryShown: !!galleryEl, galleryCount: galleryCells.length, galleryItemCount: galleryItems.length, galleryTitles: galleryItems.map((b) => b.getAttribute('title') || b.textContent.trim()) }
})()`

const GALLERY_PROBE_JS = `(() => {
  const g = [...document.querySelectorAll('.dsp-gallery')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 50 && r.height > 50 })
  if (!g) return false
  const cells = [...g.querySelectorAll('div.dsp-gcell')].filter((c) => c.getBoundingClientRect().width > 0)
  const items = [...g.querySelectorAll('button.dsp-gitem')].filter((b) => b.getBoundingClientRect().width > 0)
  const titles = items.map((b) => b.getAttribute('title') || b.textContent.trim())
  const openPanel = [...document.querySelectorAll('[data-sidebar-right-panel]')].find((p) => p.hasAttribute('data-sidebar-right-open') && p.getAttribute('aria-hidden') !== 'true')
  return { openPanel: !!openPanel, count: cells.length, itemCount: items.length, titles }
})()`

let web = null
let webLog = ''
let chrome = null
let webUrl = ''
let webPort = 0
let cleanupDone = false

async function cleanup() {
  if (cleanupDone) return
  cleanupDone = true
  try { if (chrome) await chrome.close() } catch { /* ignore */ }
  const killProc = (proc) => new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve()
    const timer = setTimeout(resolve, 8000)
    proc.once('exit', () => { clearTimeout(timer); resolve() })
    try {
      if (WIN) execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {})
      else proc.kill('SIGTERM')
    } catch { resolve() }
  })
  await killProc(web)
  try { llm.closeAllConnections?.(); llm.close() } catch { /* ignore */ }
}
process.on('SIGINT', () => { cleanup().finally(() => process.exit(130)) })
process.on('SIGTERM', () => { cleanup().finally(() => process.exit(143)) })

try {
  if (path.resolve(HOME) === path.resolve(REAL_USER_HOME) || path.resolve(DSH_HOME).startsWith(path.join(REAL_USER_HOME, '.dsh'))) throw new Error('临时 HOME 隔离失败')
  await new Promise((r) => llm.listen(0, '127.0.0.1', r))
  const llmBase = `http://127.0.0.1:${llm.address().port}`
  env.DEEPSEEK_BASE_URL = llmBase
  console.log('[SETUP] 假模型监听于', llmBase, '（隔离临时目录内不触网模型 API）')

  // ① 本机已装 DSH CLI（只读复用，不 npm i 宿主）
  const cliDir = findLocalCliDir()
  if (!cliDir) throw new Error('未找到本机已装 DSH CLI')
  const cliBinJs = path.join(cliDir, 'lib', 'bin.js')
  const cliVersion = JSON.parse(fs.readFileSync(path.join(cliDir, 'package.json'), 'utf8')).version
  const cliParentNm = path.dirname(path.dirname(cliDir))
  env.PATH = [path.join(cliParentNm, '.bin'), path.dirname(process.execPath), path.join(REAL_USER_HOME, 'AppData', 'Roaming', 'npm'), env.PATH || ''].filter(Boolean).join(path.delimiter)
  check('环境：复用本机已装 DSH CLI（不联网下载宿主）', fs.existsSync(cliBinJs), `version=${cliVersion} dir=${cliDir}`)

  // ② npm pack 当前仓库 → dsh plugin add 装进隔离临时 web profile
  const pack = run('npm', ['pack', '--pack-destination', tmp, '--registry=' + REGISTRY], { cwd: ROOT })
  const tgzName = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'))
  if (!check('环境：npm pack 打包本地插件成功', pack.code === 0 && tgzName, pack.out.slice(-1000))) throw new Error('打包失败')

  env.PNPM_HOME = path.join(tmp, 'pnpm-home')
  const add = run(process.execPath, [cliBinJs, 'plugin', '--profile', 'web', 'add', path.join(tmp, tgzName), '--store-dir=' + path.join(tmp, 'pnpm-store'), '--registry=' + REGISTRY], { cwd: tmp })
  if (!check('环境：dsh plugin --profile web add 安装进隔离临时 profile', add.code === 0, add.out.slice(-2000))) throw new Error('插件安装失败')
  const profileDir = path.join(DSH_HOME, 'profiles', 'web')
  const profPkgPath = path.join(profileDir, 'package.json')
  const profPkg = JSON.parse(fs.readFileSync(profPkgPath, 'utf8'))
  const inBundles = (profPkg.dsh?.profile?.bundles || []).includes('@orderg-x/dsh-pages')
  check('环境：临时 profile package.json 位于 DSH_HOME 下且声明 @orderg-x/dsh-pages', profileDir.startsWith(tmp) && (inBundles || Object.hasOwn(profPkg.dependencies || {}, '@orderg-x/dsh-pages')), `bundles=${JSON.stringify(profPkg.dsh?.profile?.bundles)}`)

  const patchFile = path.join(profileDir, 'cordis.patch.yml')
  let patchText = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : '[]\n'
  patchText = patchText.replace(/^\[\]\s*$/gm, '').trim()
  patchText = patchText ? patchText + '\n' : ''
  if (false) patchText = ''
  if (patchText && !patchText.endsWith('\n')) patchText += '\n'
  if (!inBundles) patchText += "- insert:\n    - id: orderg-x-pages\n      name: '@orderg-x/dsh-pages'\n"
  patchText += [
    '- id: locale',
    '  config:',
    '    preference: zh',
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-flash',
    '- id: ui-settings-general',
    '  config:',
    '    welcomeNoticeVersion: "2026-09-28.1"',
  ].join('\n') + '\n'
  fs.writeFileSync(patchFile, patchText)

  const work = path.join(tmp, 'work')
  fs.mkdirSync(work, { recursive: true })
  const workspaceFixture = path.join(tmp, 'm88-workspace.cjs')
  fs.writeFileSync(workspaceFixture, `exports.name='m88-qa-workspace';exports.inject=['workspaceRegistry'];exports.apply=async(ctx)=>{await ctx.workspaceRegistry.create(${JSON.stringify(work)},'M88 QA Workspace')};`)
  const workspacePatch = path.join(tmp, 'm88-workspace.yml')
  fs.writeFileSync(workspacePatch, `- insert:\n    - id: m88-qa-workspace\n      name: ${JSON.stringify(workspaceFixture)}\n`)

  webPort = await pickFreePort(arg('--port', ''))
  if (webPort === FORBIDDEN_PORT) throw new Error('端口绝不能为 3080')
  dshWebOrigin = `http://127.0.0.1:${webPort}`
  const chromeExecutable = chromeBin()
  if (chromeExecutable) env.CHROME_BIN = chromeExecutable
  web = spawn(process.execPath, [cliBinJs, 'web', '--patch', workspacePatch, '--no-open', '--port', String(webPort), '--host', '127.0.0.1'], { env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const url = await new Promise((resolve) => {
    const on = (d) => {
      webLog = (webLog + d.toString()).slice(-80000)
      const m = /dsh web: (http:\/\/\S+)/.exec(webLog)
      if (m && m[1].includes(`:${webPort}`)) resolve(m[1])
    }
    web.stdout.on('data', on)
    web.stderr.on('data', on)
    web.on('exit', () => resolve(null))
    setTimeout(() => resolve(null), 180_000)
  })
  if (!check(`环境：隔离 DSH web 在非 3080 端口（${webPort}）启动成功`, !!url && webPort !== FORBIDDEN_PORT, redact(webLog.slice(-1500)))) throw new Error('DSH 网页版未启动')
  webUrl = url
  if (!webUrl.includes(`127.0.0.1:${webPort}`) || webUrl.includes(':3080')) throw new Error('入口 URL 端口异常：' + webUrl)

  // ③ 启动无头 Chrome 并登录
  if (!chromeExecutable) throw new Error('找不到 Chrome / Edge')
  chrome = launchChrome(chromeExecutable)
  const { targetId } = await chrome.cdp('Target.createTarget', { url: webUrl })
  const { sessionId } = await chrome.cdp('Target.attachToTarget', { targetId, flatten: true })
  await chrome.cdp('Runtime.enable', {}, sessionId).catch(() => {})
  await chrome.cdp('Page.enable', {}, sessionId).catch(() => {})
  const page = async (expression) => {
    const r = await chrome.cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  const until = async (expression, ms = 60000, every = 400) => {
    const end = Date.now() + ms
    let v = null
    while (Date.now() < end) {
      try { v = await page(expression) } catch { v = null }
      if (v) return v
      await sleep(every)
    }
    return v
  }
  const shot = async (name) => {
    try {
      const { data } = await chrome.cdp('Page.captureScreenshot', { format: 'png' }, sessionId)
      const p = path.join(SHOTS, name + '.png')
      fs.writeFileSync(p, Buffer.from(data, 'base64'))
      console.log('  [截图]', p)
      return p
    } catch { return '' }
  }

  const composer = '[contenteditable="true"], textarea'
  const pick = `[...document.querySelectorAll('button,[role="button"]')].find(b => /^(Choose workspace|选择工作区)$/.test((b.textContent || '').trim()))`
  const first = await until(`!!document.querySelector('${composer}')`, 10000) ? 'input' : await until(`document.querySelector('${composer}') ? 'input' : (${pick}) ? 'picker' : ''`, 110000)
  if (first === 'picker') {
    await page(`(${pick}).click()`)
    const row = `[...document.querySelectorAll('[role="menuitem"], [role="option"], [role="menu"] button')].find(b => b.textContent.trim().includes('M88 QA Workspace'))`
    if (await until(`!!(${row})`, 15000)) await page(`(${row}).click()`)
  }
  if (!check('环境：DSH 界面完成鉴权并加载出输入框', await until(`!!document.querySelector('${composer}')`, 120000), (await page('document.body.innerText.slice(0, 400)').catch((e) => e.message)))) {
    await shot('00-no-composer')
    throw new Error('没有输入框')
  }
  const dismissModals = async () => {
    for (let i = 0; i < 6; i++) {
      await page(`(() => {
        const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => b.getBoundingClientRect().width > 0)
        const hit = btns.find((b) => /^\s*(继续|稍后配置|跳过|知道了|Continue|Configure later)\\s*$/i.test(b.textContent || ''))
        if (hit) { hit.click(); return true }
        return false
      })()`).catch(() => false)
      await sleep(700)
    }
  }
  await dismissModals()
  await sleep(1200)

  const say = async (text) => {
    await page(`(() => { const el = document.querySelector('${composer}'); el.focus(); return true })()`)
    await chrome.cdp('Input.insertText', { text }, sessionId)
    await sleep(250)
    for (const type of ['keyDown', 'keyUp']) await chrome.cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}) }, sessionId)
  }
  const waitToolResult = async (before, ms = 90000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (toolResults.length > before) return toolResults[toolResults.length - 1]
      await sleep(300)
    }
    return null
  }

  // 预热建立会话（触发 conversation.input.right 工具行挂载）
  const llmBeforeWarm = llmLog.length
  await say('HELLO 预热会话')
  await until(`document.body.innerText.includes('好的，我可以把内容做成网页。')`, 60000)
  await dismissModals()
  await sleep(1500)

  // ═══ 场景 1：输入框工具栏 ═══
  console.log('\n========== 场景 1：输入框工具栏 ==========')
  const s1Start = results.length
  const toolbarState = await until(`(() => {
    const b = document.querySelector('[data-dsh-pages-toggle]')
    const h = document.querySelector('[data-dsh-pages-history]')
    const vis = (el) => { if (!el || el.closest('[hidden]')) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
    return (vis(b) && vis(h)) ? { toggleVisible: true, historyVisible: true, state: b.getAttribute('data-state'), pressed: b.getAttribute('aria-pressed'), stored: localStorage.getItem('dsh-pages:auto-open') } : false
  })()`, 30000)
  check('1.1 [data-dsh-pages-toggle] 在工具行存在且可见', !!(toolbarState && toolbarState.toggleVisible), JSON.stringify(toolbarState))
  check('1.2 开关初始 data-state="on" 且 aria-pressed="true"', !!(toolbarState && toolbarState.state === 'on' && toolbarState.pressed === 'true'), JSON.stringify(toolbarState))
  check('1.3 [data-dsh-pages-history] 存在且可见', !!(toolbarState && toolbarState.historyVisible), JSON.stringify(toolbarState))
  console.log(`[场景1结果] ${results.slice(s1Start).every((r) => r.ok) ? '[PASS]' : '[FAIL]'}`)

  // ═══ 场景 2：首次生成页面 ═══
  console.log('\n========== 场景 2：首次生成页面（自动侧边弹出 + 对话紧凑卡片 + 链接） ==========')
  const s2Start = results.length
  const trBeforeA = toolResults.length
  await say('MAKE-A 帮我做一页旗舰手机对比')
  const aResult = await waitToolResult(trBeforeA, 90000)
  const urlA = aResult?.url || ''
  const pageId = (/[?&]id=([^&]+)/.exec(urlA) || [])[1] || ''
  check('2.0 假模型成功调用 show_page，工具结果 text 含完整 http:// 页面 URL（且为本测试端口，非 3080）', !!urlA && urlA.startsWith(`http://127.0.0.1:${webPort}/dsh-pages/page?id=`) && !urlA.includes(':3080') && !!pageId, `pageId=${pageId} text=${(aResult?.text || '无工具结果').slice(0, 320)}`)

  const autoOpen = await until(`(() => {
    const f = [...document.querySelectorAll('iframe.dsp-full')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 100 && r.height > 100 && (el.getAttribute('src') || '').includes('/dsh-pages/page?id=') })
    if (!f) return false
    const src = f.getAttribute('src')
    const openPanel = [...document.querySelectorAll('[data-sidebar-right-panel]')].find((p) => p.hasAttribute('data-sidebar-right-open') && p.getAttribute('aria-hidden') !== 'true')
    return { src, panelOpen: !!openPanel, width: Math.round(f.getBoundingClientRect().width), height: Math.round(f.getBoundingClientRect().height) }
  })()`, 60000)
  check('2.1 【自动侧边弹出】不点任何按钮，60 秒内右侧栏自动展开并出现 iframe.dsp-full（src 含 /dsh-pages/page?id=）', !!(autoOpen && pageId && autoOpen.src.includes('/dsh-pages/page?id=') && autoOpen.src.includes('id=' + pageId)), JSON.stringify(autoOpen))

  const tailAInfo = await until(`(() => {
    const card = [...document.querySelectorAll('.dsp-tail .dsp-card[data-dsh-page-id]')].find((c) => c.getAttribute('data-dsh-page-id') === '${pageId}')
    if (!card) return false
    const tail = card.closest('.dsp-tail')
    const img = card.querySelector('img')
    const link = card.querySelector('a.dsp-url')
    const href = link ? (link.getAttribute('href') || '') : ''
    const iframeCount = tail ? tail.querySelectorAll('iframe').length : -1
    if (!img || !href || iframeCount !== 0) return false
    return { card: true, imgSrc: img.getAttribute('src') || '', imgNaturalWidth: img.naturalWidth, imgComplete: img.complete, linkHref: href, iframeCount }
  })()`, 30000)
  check('2.2 【对话紧凑卡片+链接】.dsp-tail 内有 .dsp-card[data-dsh-page-id]、<img> 缩略图、a.dsp-url（href 为 http://.../dsh-pages/page?id=）', !!(tailAInfo && tailAInfo.card && tailAInfo.imgSrc && tailAInfo.linkHref.startsWith('http://') && tailAInfo.linkHref.includes('/dsh-pages/page?id=')), JSON.stringify(tailAInfo))
  check('2.3 【无内嵌大 iframe】.dsp-tail 内 iframe 数量为 0', !!tailAInfo && tailAInfo.iframeCount === 0, JSON.stringify(tailAInfo))

  const replyLinkA = await until(`(() => {
    const links = [...document.querySelectorAll('a[href]')].filter((a) => !a.closest('.dsp-tail, .dsp-tab, [data-sidebar-right-panel]') && (a.getAttribute('href') || '').startsWith('http://') && (a.getAttribute('href') || '').includes('/dsh-pages/page?id=') && (a.getAttribute('href') || '').includes('id=${pageId}'))
    return links.length ? links.map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() })) : false
  })()`, 30000)
  check('2.4 【模型回复带链接链路】助手最终回复正文 DOM 含 http://.../dsh-pages/page?id= 的 <a> 链接（假模型由工具结果 URL 拼成 Markdown）', !!replyLinkA, JSON.stringify(replyLinkA))
  console.log(`[记录] 首个页面 pageId = ${pageId}，完整 URL = ${urlA}`)
  await shot('g2-page-a-auto-open')
  console.log(`[场景2结果] ${results.slice(s2Start).every((r) => r.ok) ? '[PASS]' : '[FAIL]'}`)

  // ═══ 场景 3：开关关闭行为 ═══
  console.log('\n========== 场景 3：开关关闭行为 ==========')
  const s3Start = results.length
  await page(`document.querySelector('[data-dsh-pages-toggle]').click()`)
  const toggleOff = await until(`(() => {
    const b = document.querySelector('[data-dsh-pages-toggle]')
    return (b && b.getAttribute('data-state') === 'off' && b.getAttribute('aria-pressed') === 'false') ? { state: b.getAttribute('data-state'), pressed: b.getAttribute('aria-pressed') } : false
  })()`, 10000)
  check('3.1 点击 [data-dsh-pages-toggle] 后变为 data-state="off" / aria-pressed="false"', !!toggleOff, JSON.stringify(toggleOff))

  const sideCollapsed = await until(`(() => {
    const s = ${SIDE_PROBE_JS}
    const stored = localStorage.getItem('dsh-pages:auto-open')
    return (!s.open && s.fullFrames.length === 0 && stored === '0') ? { collapsed: true, open: s.open, visibleFullFrames: s.fullFrames.length, stored } : false
  })()`, 15000)
  check('3.2 右侧栏收起且 localStorage.getItem("dsh-pages:auto-open") === "0"', !!sideCollapsed, JSON.stringify(sideCollapsed || await page(SIDE_PROBE_JS)))

  await page(`(() => {
    window.__m88SidebarOpenEvents = []
    if (window.__m88Obs) window.__m88Obs.disconnect()
    const observer = new MutationObserver(() => {
      const open = document.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]')
      if (open && open.getAttribute('aria-hidden') !== 'true') window.__m88SidebarOpenEvents.push(Date.now())
    })
    observer.observe(document.body, { attributes: true, childList: true, subtree: true, attributeFilter: ['data-sidebar-right-open', 'aria-hidden', 'hidden'] })
    window.__m88Obs = observer
    return true
  })()`)
  const trBeforeB = toolResults.length
  await say('MAKE-B 帮我做一页搬家采购清单')
  const bResult = await waitToolResult(trBeforeB, 90000)
  const urlB = bResult?.url || ''
  const idB = (/[?&]id=([^&]+)/.exec(urlB) || [])[1] || ''
  check('3.3 【保留生成能力】开关关闭下仍生成新页面 B（pageId 不同且工具结果含完整 URL）', !!urlB && !!idB && idB !== pageId, `idB=${idB} urlB=${urlB}`)

  const tailBInfo = await until(`(() => {
    const card = [...document.querySelectorAll('.dsp-tail .dsp-card[data-dsh-page-id]')].find((c) => c.getAttribute('data-dsh-page-id') === '${idB}')
    if (!card) return false
    const tail = card.closest('.dsp-tail')
    const link = card.querySelector('a.dsp-url')
    const img = card.querySelector('img')
    const href = link ? (link.getAttribute('href') || '') : ''
    const iframeCount = tail ? tail.querySelectorAll('iframe').length : -1
    return (href.startsWith('http://') && href.includes('/dsh-pages/page?id=') && !!img && iframeCount === 0) ? { href, hasImg: true, iframeCount } : false
  })()`, 45000)
  check('3.4 开关关闭时对话里仍生成新的紧凑卡片、<img> 缩略图与 a.dsp-url 链接', !!tailBInfo, JSON.stringify(tailBInfo))

  const replyLinkB = await until(`(() => {
    const links = [...document.querySelectorAll('a[href]')].filter((a) => !a.closest('.dsp-tail, .dsp-tab, [data-sidebar-right-panel]') && (a.getAttribute('href') || '').startsWith('http://') && (a.getAttribute('href') || '').includes('/dsh-pages/page?id=') && (a.getAttribute('href') || '').includes('id=${idB}'))
    return links.length ? links.map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim() })) : false
  })()`, 30000)
  check('3.5 开关关闭时助手回复正文仍带完整 URL 链接', !!replyLinkB, JSON.stringify(replyLinkB))

  await sleep(3000)
  const sideDuringB = await page(`(() => {
    const s = ${SIDE_PROBE_JS}
    return { open: s.open, sideFrames: s.sideFrames.length, autoOpenEvents: (window.__m88SidebarOpenEvents || []).length, toggleState: document.querySelector('[data-dsh-pages-toggle]')?.getAttribute('data-state'), stored: localStorage.getItem('dsh-pages:auto-open') }
  })()`)
  await page(`window.__m88Obs && window.__m88Obs.disconnect(), true`).catch(() => {})
  check('3.6 【不自动弹】生成 B 全过程中右侧栏未被自动拉开（开关保持 off、localStorage 为 "0"、无 open 事件）', !!(sideDuringB && !sideDuringB.open && sideDuringB.autoOpenEvents === 0 && sideDuringB.toggleState === 'off' && sideDuringB.stored === '0'), JSON.stringify(sideDuringB))
  await shot('g3-toggle-off-no-popup')
  console.log(`[场景3结果] ${results.slice(s3Start).every((r) => r.ok) ? '[PASS]' : '[FAIL]'}`)

  // ═══ 场景 4：开关重新开启 + 历史列表浏览 ═══
  console.log('\n========== 场景 4：开关重新开启 + 历史列表浏览 ==========')
  const s4Start = results.length
  await page(`document.querySelector('[data-dsh-pages-toggle]').click()`)
  const toggleOnAgain = await until(`(() => {
    const b = document.querySelector('[data-dsh-pages-toggle]')
    return (b && b.getAttribute('data-state') === 'on' && b.getAttribute('aria-pressed') === 'true') ? { state: b.getAttribute('data-state'), pressed: b.getAttribute('aria-pressed'), stored: localStorage.getItem('dsh-pages:auto-open') } : false
  })()`, 10000)
  check('4.1 再次点击开关恢复 data-state="on" / aria-pressed="true"', !!toggleOnAgain, JSON.stringify(toggleOnAgain))

  await page(`document.querySelector('[data-dsh-pages-history]').click()`)
  const galleryInit = await until(`(() => { const s = ${GALLERY_PROBE_JS}; return (s && s.openPanel && (s.count >= 2 || s.itemCount >= 2)) ? s : false })()`, 20000)
  check('4.2 点击 [data-dsh-pages-history] 后右侧栏打开并显示 .dsp-gallery，里面有 >= 2 个 .dsp-gcell（或 button.dsp-gitem）', !!(galleryInit && galleryInit.titles.some((t) => t.includes(TITLE_A)) && galleryInit.titles.some((t) => t.includes(TITLE_B))), JSON.stringify(galleryInit))

  const searchInfo = await until(`(() => {
    const g = document.querySelector('.dsp-gallery')
    const inp = g && g.querySelector('input[type="search"]')
    if (!inp) return false
    const r = inp.getBoundingClientRect()
    const total = g.querySelectorAll('.dsp-gcell').length
    return (r.width > 0 && r.height > 0 && total < 8) ? { exists: true, visible: true, width: Math.round(r.width), totalCells: total } : false
  })()`, 10000)
  check('4.3 页面数 < 8（当前 2 个）时搜索框 .dsp-gallery input[type="search"] 也存在且可见', !!searchInfo, JSON.stringify(searchInfo))

  const setSearch = async (kw) => {
    await page(`(() => {
      const inp = document.querySelector('.dsp-gallery input[type="search"]')
      if (!inp) return false
      inp.focus()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, ${JSON.stringify(kw)})
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
  }
  await setSearch('ALPHA')
  const filterA = await until(`(() => {
    const g = document.querySelector('.dsp-gallery')
    if (!g) return false
    const cells = [...g.querySelectorAll('.dsp-gcell')].filter((c) => c.getBoundingClientRect().width > 0)
    const titles = cells.map((c) => c.textContent || '')
    return (cells.length < 2 && cells.length >= 1 && titles.some((t) => t.includes('ALPHA')) && !titles.some((t) => t.includes('BETA'))) ? { filteredCount: cells.length, titles } : false
  })()`, 10000)
  check('4.4 输入标题关键字 ALPHA 后格子变少且目标页面格子仍在（非目标页被过滤）', !!filterA, JSON.stringify(filterA))
  await setSearch('')
  const clearSearch = await until(`(() => {
    const cells = [...document.querySelectorAll('.dsp-gallery .dsp-gcell')].filter((c) => c.getBoundingClientRect().width > 0)
    return cells.length >= 2 ? { restoredCount: cells.length } : false
  })()`, 8000)
  check('4.5 清空搜索框后恢复完整列表', !!clearSearch, JSON.stringify(clearSearch))
  await shot('g4-gallery-filter')
  console.log(`[场景4结果] ${results.slice(s4Start).every((r) => r.ok) ? '[PASS]' : '[FAIL]'}`)

  // ═══ 场景 5：多版本与历史版本直达 ═══
  console.log('\n========== 场景 5：多版本与历史版本直达 ==========')
  const s5Start = results.length
  const trBeforeV2 = toolResults.length
  await say(`MAKE-V2 把旗舰手机对比更新到第二版 page_id=${pageId}`)
  const v2Result = await waitToolResult(trBeforeV2, 90000)
  const urlA2 = v2Result?.url || ''
  const idA2 = (/[?&]id=([^&]+)/.exec(urlA2) || [])[1] || ''
  const v2Viewer = await until(`(() => {
    const f = [...document.querySelectorAll('iframe.dsp-full')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 100 && r.height > 100 })
    if (!f) return false
    const src = f.getAttribute('src') || ''
    return (src.includes('id=${pageId}') && /[?&]v=2(&|$)/.test(src)) ? src : false
  })()`, 30000)
  check('5.1 带 page_id 把页面 A 更新到 v2（page_id 不变、URL 含 v=2，右侧 Viewer 出现 v2）', !!(idA2 === pageId && /[?&]v=2(&|$)/.test(urlA2) && v2Viewer), JSON.stringify({ idA: pageId, idA2, urlA2, v2Viewer }))

  await page(`document.querySelector('[data-dsh-pages-history]')?.click()`)
  let backGallery = await until(`(() => !!(${GALLERY_PROBE_JS}))()`, 6000)
  if (!backGallery) {
    await page(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.getBoundingClientRect().width > 0 && (x.getAttribute('aria-label') === '全部页面' || x.getAttribute('title') === '全部页面'))
      if (b) b.click()
      return !!b
    })()`)
    backGallery = await until(`(() => !!(${GALLERY_PROBE_JS}))()`, 10000)
  }
  check('5.2 回到历史列表（.dsp-gallery）', !!backGallery, JSON.stringify(await page(`({ gallery: !!document.querySelector('.dsp-gallery'), tabbar: document.querySelector('.dsp-tabbar')?.textContent || '' })`)))

  const cellAVersionBtns = await until(`(() => {
    const cells = [...document.querySelectorAll('.dsp-gcell')]
    const cell = cells.find((c) => (c.textContent || '').includes('${TITLE_A}'))
    if (!cell) return false
    const vers = [...cell.querySelectorAll('button.dsp-gver')].map((b) => b.textContent.trim())
    return (vers.includes('v1') && vers.includes('v2')) ? { vers, cellText: cell.textContent.replace(/\s+/g, ' ').slice(0, 120) } : false
  })()`, 15000)
  check('5.3 多版本格子含 .dsp-gver 版本小按钮（v1、v2）', !!cellAVersionBtns, JSON.stringify(cellAVersionBtns))

  const clickedV1 = await page(`(() => {
    const cells = [...document.querySelectorAll('.dsp-gcell')]
    const cell = cells.find((c) => (c.textContent || '').includes('${TITLE_A}'))
    if (!cell) return false
    const v1 = [...cell.querySelectorAll('button.dsp-gver')].find((b) => b.textContent.trim() === 'v1')
    if (v1) v1.click()
    return !!v1
  })()`)
  const viewerV1 = await until(`(() => {
    const f = [...document.querySelectorAll('iframe.dsp-full')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 100 && r.height > 100 })
    if (!f) return false
    const src = f.getAttribute('src') || ''
    return (src.includes('id=${pageId}') && /[?&]v=1(&|$)/.test(src)) ? { src } : false
  })()`, 15000)
  check('5.4 点击版本小按钮 v1 后 Viewer iframe.dsp-full 的 src 含该 pageId 且匹配 [?&]v=1', !!(clickedV1 && viewerV1), JSON.stringify({ clickedV1, viewerV1 }))
  await shot('g5-viewer-v1')

  const versIndicator = await page(`(() => {
    const v = [...document.querySelectorAll('span.dsp-vers')].find((el) => el.getBoundingClientRect().width > 0)
    return v ? v.textContent.replace(/\s+/g, '') : false
  })()`)
  const backToGallery = await page(`(() => {
    const btns = [...document.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().width > 0)
    const back = btns.find((b) => b.getAttribute('aria-label') === '全部页面' || b.getAttribute('title') === '全部页面' || b.getAttribute('aria-label') === 'All pages' || b.getAttribute('title') === 'All pages') || btns.find((b) => b.closest('.dsp-tabbar') && /全部页面|All pages/.test(b.textContent))
    if (back) back.click()
    return !!back
  })()`)
  const backGalleryFinal = await until(`(() => { const s = ${GALLERY_PROBE_JS}; return (s && s.count >= 2) ? s : false })()`, 10000)
  check('5.5 Viewer 顶栏存在 span.dsp-vers 版本指示，且点返回按钮能回到 .dsp-gallery 列表', !!(versIndicator && backToGallery && backGalleryFinal), JSON.stringify({ versIndicator, backToGallery, backGalleryFinal }))
  await shot('g5-back-to-gallery')
  console.log(`[场景5结果] ${results.slice(s5Start).every((r) => r.ok) ? '[PASS]' : '[FAIL]'}`)

  const tmpPagesDir = path.join(HOME, '.dsh', 'dsh-pages', 'pages')
  const tmpDirs = fs.existsSync(tmpPagesDir) ? fs.readdirSync(tmpPagesDir).filter((n) => !n.startsWith('.')) : []
  const metaAPath = path.join(tmpPagesDir, pageId, 'meta.json')
  const metaA = fs.existsSync(metaAPath) ? JSON.parse(fs.readFileSync(metaAPath, 'utf8')) : null
  check('5.6 隔离交叉验证：临时 HOME 内恰好 2 个页面目录且页面 A 有 2 个版本', tmpDirs.length === 2 && metaA?.versions?.length === 2, JSON.stringify({ tmpDirs: tmpDirs.length, versionsA: metaA?.versions?.map((v) => v.v) }))

  // ═══ 场景 6：PTC 模式（run_code 子调用 show_page）+ 刷新重放 + 标准模式原生回归 ═══
  console.log('\n========== 场景 6：PTC 模式 TurnTail 紧凑卡片与标准模式回归 ==========')
  const s6Start = results.length
  const clickCenter = async (selectorExpr) => {
    const box = await page(`(() => { const el = ${selectorExpr}; if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null })()`)
    if (!box) return false
    await chrome.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 }, sessionId)
    await chrome.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 }, sessionId)
    return true
  }
  const newSessionWithPreset = async (presetRe, presetKey) => {
    await dismissModals()
    const clickedNew = await clickCenter(`([...document.querySelectorAll('button')].find((b) => b.getBoundingClientRect().width > 0 && (b.getAttribute('aria-label') === '新建会话' || b.getAttribute('aria-label') === 'New session' || /(^|\\s)\\w*newSession\\w*(\\s|$)/.test(b.className))))`)
    if (!clickedNew) {
      await page(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.getBoundingClientRect().width > 0 && /^(新会话|New session)$/.test((x.textContent || '').trim())); if (b) b.click(); return !!b })()`)
    }
    const seatExpr = `([...document.querySelectorAll('button[aria-haspopup="menu"]')].find((b) => b.getBoundingClientRect().width > 0 && (b.getAttribute('title') === '选择新任务使用的 Agent 预设' || b.getAttribute('title') === 'Choose the agent preset for your new task')))`
    const hasSeat = await until(`!!(${seatExpr})`, 30000)
    if (!hasSeat) return { ok: false, step: 'no-hero-seat' }
    await clickCenter(seatExpr)
    const optExpr = `([...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [role="menu"] [class*="item"]')].find((el) => el.getBoundingClientRect().width > 0 && ${presetRe}.test((el.textContent || '').trim()) && (el.getAttribute('role') === 'menuitem' || (el.textContent || '').length < 120)))`
    let clickedOpt = await until(`!!(${optExpr})`, 8000)
    if (clickedOpt) clickedOpt = await clickCenter(optExpr)
    if (!clickedOpt) {
      clickedOpt = await page(`(() => { const els = [...document.querySelectorAll('button, [role="menuitem"], li, div')].filter((el) => el.getBoundingClientRect().width > 0 && ${presetRe}.test((el.textContent || '').trim()) && (el.textContent || '').length < 120); const el = els.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0]; if (el) el.click(); return !!el })()`)
    }
    await sleep(1200)
    const seatText = await page(`(${seatExpr})?.textContent?.trim() || ''`).catch(() => '')
    return { ok: !!clickedOpt && (presetKey === 'ptc' ? /PTC/i.test(seatText) : /标准|Standard/i.test(seatText)), seatText, clickedOpt }
  }

  const ptcPresetInfo = await newSessionWithPreset('/^(PTC 模式|PTC mode)/i', 'ptc')
  check('6.1 新建会话并选择 PTC 预设（选择器显示 PTC）', !!(ptcPresetInfo && ptcPresetInfo.ok), JSON.stringify(ptcPresetInfo))
  const llmBeforePtc = llmLog.length
  const trBeforePtc = toolResults.length
  await say('MAKE-PTC 请在 PTC 模式下通过 run_code 调用 show_page 生成测试页面')
  const ptcResult = await waitToolResult(trBeforePtc, 90000)
  const urlPtc = ptcResult?.url || ''
  const pageIdPtc = (/[?&]id=([^&]+)/.exec(urlPtc) || [])[1] || ''
  const ptcLlmReq = llmLog.slice(llmBeforePtc).find((x) => x.hasRunCode && x.toolsCount > 0)
  check('6.2 【真 PTC 路径】模型请求 tools 含 run_code，且假模型顶层调用 run_code 触发 show_page 子调用生成新页面',
    !!(ptcLlmReq && !ptcLlmReq.hasShowPage && ptcResult?.toolName === 'run_code' && pageIdPtc && pageIdPtc !== pageId && urlPtc.includes('/dsh-pages/page?id=')),
    JSON.stringify({ ptcLlmReq, toolName: ptcResult?.toolName, pageIdPtc, urlPtc, textHead: (ptcResult?.text || '').slice(0, 200) }))

  const autoOpenPtc = await until(`(() => {
    const f = [...document.querySelectorAll('iframe.dsp-full')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 100 && r.height > 100 && (el.getAttribute('src') || '').includes('id=${pageIdPtc}') })
    return f ? { src: f.getAttribute('src') } : false
  })()`, 60000)
  check('6.3 【PTC 自动弹出】右侧栏自动弹出 iframe.dsp-full 且 src 指向新 pageIdPtc', !!(autoOpenPtc && pageIdPtc), JSON.stringify(autoOpenPtc))

  // 只检查该 PTC 回合自己的 turn-tail 容器（不能串到别的回合）
  const tailPtcInfo = await until(`(() => {
    const tailRoot = [...document.querySelectorAll('[data-turn-tail]')].find((el) => el.querySelector('.dsp-tail .dsp-card[data-dsh-page-id="${pageIdPtc}"]'))
    if (!tailRoot) return false
    const card = tailRoot.querySelector('.dsp-tail .dsp-card[data-dsh-page-id="${pageIdPtc}"]')
    const tail = card.closest('.dsp-tail')
    const img = card.querySelector('img')
    const link = card.querySelector('a.dsp-url')
    const btn = [...card.querySelectorAll('button')].find((b) => /右侧|right/i.test((b.textContent || '') + (b.getAttribute('aria-label') || '')))
    const href = link ? (link.getAttribute('href') || '') : ''
    const iframeCount = tail ? tail.querySelectorAll('iframe').length : -1
    return (href.includes('id=${pageIdPtc}') && !!img && !!btn && iframeCount === 0) ? { turn: tailRoot.getAttribute('data-turn-tail'), href, hasImg: true, hasBtn: true, iframeCount } : false
  })()`, 30000)
  check('6.4 【PTC TurnTail 紧凑卡片】该回合 [data-turn-tail] 下出现 .dsp-tail .dsp-card（缩略图 + a.dsp-url 完整链接 + 打开按钮），iframe 数为 0', !!tailPtcInfo, JSON.stringify(tailPtcInfo))

  const replyLinkPtc = await until(`(() => {
    const links = [...document.querySelectorAll('a[href]')].filter((a) => !a.closest('.dsp-tail, .dsp-tab, [data-sidebar-right-panel]') && (a.getAttribute('href') || '').startsWith('http://') && (a.getAttribute('href') || '').includes('/dsh-pages/page?id=${pageIdPtc}'))
    return links.length ? links.map((a) => a.getAttribute('href')) : false
  })()`, 30000)
  check('6.5 【PTC 正文完整链接】助手最终回复正文含该 pageIdPtc 的 http:// <a> 链接', !!replyLinkPtc, JSON.stringify(replyLinkPtc))
  await shot('g6-ptc-auto-open-and-tail-card')

  // 6.6 同会话再发一个不生成网页的回合：页面卡片不应串到新回合尾巴
  const bodyTextBeforeIdle = await page(`document.body.innerText.split('好的，我可以把内容做成网页。').length`).catch(() => 0)
  await say('HELLO 再来一句普通回复，不要生成网页')
  await until(`document.body.innerText.split('好的，我可以把内容做成网页。').length > ${bodyTextBeforeIdle}`, 60000)
  await sleep(1500)
  const cardTotalAfterSecondTurn = await page(`document.querySelectorAll('.dsp-tail .dsp-card[data-dsh-page-id="${pageIdPtc}"]').length`)
  check('6.6 【不串回合】同会话后续普通回合不会重复挂出上一回合的 PTC 紧凑卡片（DOM 中该卡片仍恰好 1 张）', cardTotalAfterSecondTurn === 1, String(cardTotalAfterSecondTurn))

  // 6.7 重放回归：先把右侧栏切到历史列表，再刷新页面；卡片应在、右侧栏不应自动重弹 PTC 历史网页
  await page(`document.querySelector('[data-dsh-pages-history]')?.click()`)
  await until(`(() => { const s = ${GALLERY_PROBE_JS}; return !!(s && s.openPanel) })()`, 10000).catch(() => null)
  await chrome.cdp('Page.reload', {}, sessionId)
  const replayTail = await until(`(() => {
    const card = document.querySelector('.dsp-tail .dsp-card[data-dsh-page-id="${pageIdPtc}"]')
    if (!card) return false
    const link = card.querySelector('a.dsp-url')
    const href = link ? (link.getAttribute('href') || '') : ''
    return href.includes('id=${pageIdPtc}') ? { href } : false
  })()`, 90000)
  await sleep(3500)
  const replaySide = await page(`(() => {
    const s = ${SIDE_PROBE_JS}
    return { open: s.open, galleryShown: s.galleryShown, ptcFullFrames: s.fullFrames.filter((src) => src.includes('id=${pageIdPtc}')).length, sideFramesWithPtc: s.sideFrames.filter((src) => src.includes('id=${pageIdPtc}')).length }
  })()`).catch((e) => ({ error: e.message }))
  check('6.7 【刷新重放】F5 后 PTC 紧凑卡片依然存在，且右侧栏不会自动重弹历史 PTC 网页', !!(replayTail && replaySide && replaySide.ptcFullFrames === 0 && replaySide.sideFramesWithPtc === 0), JSON.stringify({ replayTail, replaySide }))
  await shot('g6-ptc-after-reload')

  // 6.8 标准模式（原生 tool/call）回归
  const stdPresetInfo = await newSessionWithPreset('/^(标准模式|Standard mode)/i', 'standard')
  check('6.8 另建会话切换到标准模式（选择器显示标准模式 / Standard mode）', !!(stdPresetInfo && stdPresetInfo.ok), JSON.stringify(stdPresetInfo))
  const llmBeforeStd = llmLog.length
  const trBeforeStd = toolResults.length
  await say('MAKE-B 标准模式生成搬家清单回归')
  const stdResult = await waitToolResult(trBeforeStd, 90000)
  const urlStd = stdResult?.url || ''
  const pageIdStd = (/[?&]id=([^&]+)/.exec(urlStd) || [])[1] || ''
  const stdLlmReq = llmLog.slice(llmBeforeStd).find((x) => x.hasShowPage && x.toolsCount > 0)
  check('6.9 【标准模式原生回归】模型工具列表含 show_page、顶层 tool_use 为 show_page 并生成新页面', !!(stdLlmReq && stdResult?.toolName === 'show_page' && pageIdStd), JSON.stringify({ stdLlmReq, toolName: stdResult?.toolName, pageIdStd }))
  const stdBoth = await until(`(() => {
    const f = [...document.querySelectorAll('iframe.dsp-full')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 100 && r.height > 100 && (el.getAttribute('src') || '').includes('id=${pageIdStd}') })
    const card = document.querySelector('.dsp-tail .dsp-card[data-dsh-page-id="${pageIdStd}"]')
    const link = card && card.querySelector('a.dsp-url')
    const tail = card && card.closest('.dsp-tail')
    if (!f || !card || !link || !tail || tail.querySelectorAll('iframe').length !== 0) return false
    return { src: f.getAttribute('src'), href: link.getAttribute('href') }
  })()`, 45000)
  check('6.10 【标准模式原生回归】自动弹出 iframe.dsp-full + TurnTail 紧凑卡片同时正常', !!stdBoth, JSON.stringify(stdBoth))
  console.log(`[场景6结果] ${results.slice(s6Start).every((r) => r.ok) ? '[PASS]' : '[FAIL]'}`)
} catch (e) {
  check('脚本执行未发生未捕获异常', false, (e && e.stack) || String(e))
} finally {
  await cleanup()
  await sleep(1000)
  const realAfter = snapshotRealState()
  const hashPkgSame = realBefore.files['profiles/web/package.json'] === realAfter.files['profiles/web/package.json']
  const hashPatchSame = realBefore.files['profiles/web/cordis.patch.yml'] === realAfter.files['profiles/web/cordis.patch.yml']
  const realPagesSame = JSON.stringify(realBefore.pages) === JSON.stringify(realAfter.pages)
  check('红线核验：真实 ~/.dsh/profiles/web/package.json 与 cordis.patch.yml 的 sha256 测试前后不变', hashPkgSame && hashPatchSame, JSON.stringify({ before: realBefore.files, after: realAfter.files }))
  check(`红线核验：真实 ~/.dsh/dsh-pages/pages 仍为原来的 ${realPageIdsBefore.length} 个目录且内容未改动`, realPagesSame && Object.keys(realAfter.pages).length === realPageIdsBefore.length, `count=${Object.keys(realAfter.pages).length} dirs=${Object.keys(realAfter.pages).join(',')}`)

  if (chrome && chrome.consoleLogs.length) {
    console.log('\n—— 浏览器控制台错误/警告摘录 ——')
    for (const l of chrome.consoleLogs.slice(0, 25)) console.log('  ', l)
  }
  const passCount = results.length - failed().length
  console.log(`\n========== M88 E2E 汇总：${passCount}/${results.length} 通过 ==========`)
  if (failed().length) {
    console.log('失败项：\n' + failed().map((f) => '  - [FAIL] ' + f.name).join('\n'))
    console.log('\n—— DSH 日志尾部（已脱敏 token）——\n' + redact(webLog.slice(-4000)))
    console.log('\n—— 假模型最近请求 ——\n' + JSON.stringify(llmLog.slice(-10), null, 2))
    console.log('\n—— 工具结果记录 ——\n' + JSON.stringify(toolResults.map((t) => ({ title: t.title, url: t.url, text: t.text.slice(0, 200) })), null, 2))
  }
  if (KEEP) {
    console.log(`--keep 已指定，保留临时目录：${tmp}\n截图目录：${SHOTS}`)
  } else {
    if (failed().length && fs.existsSync(SHOTS) && fs.readdirSync(SHOTS).length > 0) {
      const rescue = fs.mkdtempSync(path.join(OS_TMPDIR, 'm88-e2e-failure-shots-'))
      try { fs.cpSync(SHOTS, rescue, { recursive: true }); console.log(`失败现场截图已另存至（供排查）：${rescue}`) } catch {}
    }
    for (let i = 0; i < 6; i++) {
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); break } catch { await sleep(700) }
    }
    console.log(fs.existsSync(tmp) ? `警告：临时目录未能完全清理：${tmp}` : `临时目录已彻底清理：${tmp}`)
  }
  process.exit(failed().length ? 1 : 0)
}
