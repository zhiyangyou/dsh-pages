#!/usr/bin/env node
/**
 * dsh-pages 本机免重启热部署脚本。
 *
 * 用法：
 *   node scripts/deploy-local.mjs [--dry-run] [--skip-reload]
 *     [--repo <dir>] [--target-dir <dir>] [--profile-dir <dir>] [--port <port>]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REQUIRED_LIB_FILES = [
  'browser.js',
  'check.js',
  'client.js',
  'design.js',
  'index.js',
  'runtime.js',
  'store.js',
  'templates.js',
]
const MARKER_PREFIX = '# dsh-pages m88 hot-reload:'
const HEALTH_PATH = '/dsh-pages/api/list'
const HEALTH_TIMEOUT_MS = 15_000
const HEALTH_INTERVAL_MS = 500
const HEALTH_OK_CODES = new Set([200, 401, 403])

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    skipReload: false,
    repo: path.resolve(SCRIPT_DIR, '..'),
    targetDir: path.join(os.homedir(), '.dsh', 'profiles', 'web', 'node_modules', '@orderg-x', 'dsh-pages'),
    profileDir: path.join(os.homedir(), '.dsh', 'profiles', 'web'),
    port: 3080,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run')
      opts.dryRun = true
    else if (arg === '--skip-reload')
      opts.skipReload = true
    else if (arg === '--repo' || arg === '--target-dir' || arg === '--profile-dir' || arg === '--port') {
      const val = argv[++i]
      if (val === undefined)
        throw new Error(`参数 ${arg} 缺少取值`)
      if (arg === '--repo')
        opts.repo = path.resolve(val)
      else if (arg === '--target-dir')
        opts.targetDir = path.resolve(val)
      else if (arg === '--profile-dir')
        opts.profileDir = path.resolve(val)
      else {
        const port = Number(val)
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          throw new Error(`无效端口号：${val}`)
        opts.port = port
      }
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return opts
}

function readVersion(pkgFile) {
  try {
    return JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function getBackupRoot(profileDir) {
  const defaultProfileDir = path.resolve(path.join(os.homedir(), '.dsh', 'profiles', 'web'))
  if (path.resolve(profileDir) === defaultProfileDir)
    return path.join(os.homedir(), '.dsh', 'dsh-pages', 'backups')
  return path.join(path.resolve(profileDir), '.dsh-pages-backups')
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function applyPatchMarker(patchFile, now = new Date()) {
  const original = fs.readFileSync(patchFile, 'utf8')
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const kept = original.split(/\r?\n/).filter((line) => !line.trimStart().startsWith(MARKER_PREFIX))
  while (kept.length && kept[kept.length - 1] === '')
    kept.pop()
  const base = kept.length ? kept.join(eol) + eol : ''
  const next = base + MARKER_PREFIX + ' ' + now.toISOString() + '\n'
  const tmpFile = path.join(path.dirname(patchFile), `.${path.basename(patchFile)}.m88-${process.pid}.tmp`)
  try {
    fs.writeFileSync(tmpFile, next, 'utf8')
    fs.renameSync(tmpFile, patchFile)
  } finally {
    if (fs.existsSync(tmpFile))
      fs.rmSync(tmpFile, { force: true })
  }
  return next
}

function checkJsSyntax(files) {
  for (const file of files) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    if (res.error || res.status !== 0) {
      const detail = (res.stderr || res.stdout || (res.error && res.error.message) || '').trim()
      throw new Error(`语法检查未通过：${file}\n${detail}`)
    }
  }
}

function validateSourceRepo(repoDir) {
  const libDir = path.join(repoDir, 'lib')
  const pkgFile = path.join(repoDir, 'package.json')
  if (!fs.existsSync(libDir) || !fs.statSync(libDir).isDirectory())
    throw new Error(`源码目录缺少 lib/：${libDir}`)
  if (!fs.existsSync(pkgFile))
    throw new Error(`源码目录缺少 package.json：${pkgFile}`)
  for (const name of REQUIRED_LIB_FILES) {
    const f = path.join(libDir, name)
    if (!fs.existsSync(f))
      throw new Error(`源码缺少必需文件：${f}`)
  }
  const jsFiles = fs.readdirSync(libDir).filter((f) => f.endsWith('.js')).map((f) => path.join(libDir, f))
  checkJsSyntax(jsFiles)
  return jsFiles
}

function copyFileFresh(src, dst, stamp) {
  fs.copyFileSync(src, dst)
  fs.utimesSync(dst, stamp, stamp)
}

function findLocaleChanges(repoDir, targetDir) {
  const repoLocale = path.join(repoDir, 'locale')
  if (!fs.existsSync(repoLocale) || !fs.statSync(repoLocale).isDirectory())
    return []
  const targetLocale = path.join(targetDir, 'locale')
  const changes = []
  for (const name of fs.readdirSync(repoLocale).filter((f) => f.endsWith('.json'))) {
    const src = path.join(repoLocale, name)
    const dst = path.join(targetLocale, name)
    if (!fs.existsSync(dst) || !fs.readFileSync(src).equals(fs.readFileSync(dst)))
      changes.push({ src, dst, name })
  }
  return changes
}

async function waitForHealthy(port, label = '路由存活检查') {
  const url = `http://127.0.0.1:${port}${HEALTH_PATH}`
  const deadline = Date.now() + HEALTH_TIMEOUT_MS
  let lastInfo = '尚未收到响应'
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(2000) })
      const status = res.status
      try {
        await res.arrayBuffer()
      } catch {}
      if (HEALTH_OK_CODES.has(status)) {
        console.log(`[健康检查] 通过：GET ${url} 返回 ${status}（${label}）`)
        return true
      }
      lastInfo = `HTTP ${status}`
    } catch (err) {
      lastInfo = err && err.message ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, HEALTH_INTERVAL_MS))
  }
  console.error(`[警告] ${HEALTH_TIMEOUT_MS / 1000} 秒内未等到 ${url} 恢复（最后结果：${lastInfo}）。`)
  const rollbackScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rollback-local.mjs')
  console.error(`[警告] 请立即执行回滚：node "${rollbackScript}" --port ${port}`)
  return false
}

function createBackup(opts) {
  const backupRoot = getBackupRoot(opts.profileDir)
  const now = new Date()
  let backupDir = path.join(backupRoot, `pre-m88-${formatTimestamp(now)}`)
  for (let n = 1; fs.existsSync(backupDir); n++)
    backupDir = path.join(backupRoot, `pre-m88-${formatTimestamp(now)}-${n}`)
  const latestFile = path.join(backupRoot, 'latest.json')
  const previousLatestFile = path.join(backupRoot, 'previous-latest.json')
  const fromVersion = readVersion(path.join(opts.targetDir, 'package.json'))
  const meta = { dir: path.resolve(backupDir), createdAt: now.toISOString(), fromVersion }

  console.log(`${opts.dryRun ? '[dry-run] ' : ''}备份目标插件 -> ${backupDir}（版本 ${fromVersion}）`)
  if (opts.dryRun) {
    if (fs.existsSync(latestFile))
      console.log(`[dry-run] 将现有 latest.json 另存为 ${previousLatestFile}`)
    console.log(`[dry-run] 将写入 ${latestFile}: ${JSON.stringify(meta)}`)
    return { backupDir, fromVersion }
  }

  fs.mkdirSync(backupDir, { recursive: true })
  fs.cpSync(path.join(opts.targetDir, 'lib') + path.sep + '.', path.join(backupDir, 'lib'), { recursive: true })
  fs.copyFileSync(path.join(opts.targetDir, 'package.json'), path.join(backupDir, 'package.json'))
  if (fs.existsSync(latestFile))
    fs.copyFileSync(latestFile, previousLatestFile)
  fs.writeFileSync(latestFile, JSON.stringify(meta, null, 2) + '\n', 'utf8')
  return { backupDir, fromVersion }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('用法：node scripts/deploy-local.mjs [--dry-run] [--skip-reload] [--repo <dir>] [--target-dir <dir>] [--profile-dir <dir>] [--port <port>]')
    return
  }
  const tag = opts.dryRun ? '[dry-run] ' : ''
  console.log(`${tag}=== dsh-pages 本机热部署 ===`)
  console.log(`仓库目录：${opts.repo}`)
  console.log(`目标插件：${opts.targetDir}`)
  console.log(`Profile 目录：${opts.profileDir}`)
  console.log(`模式：${opts.dryRun ? 'dry-run（只打印计划，不写文件）' : '真实执行'}；重挂：${opts.skipReload ? '跳过（--skip-reload）' : '触发'}`)

  // 1. 先校验源码与全部 js 语法，任何失败都在写文件之前中止
  const jsFiles = validateSourceRepo(opts.repo)
  console.log(`源码校验通过（${jsFiles.length} 个 lib/*.js 均通过 node --check）`)

  const targetPkgFile = path.join(opts.targetDir, 'package.json')
  if (!opts.dryRun && !fs.existsSync(path.join(opts.targetDir, 'lib')))
    throw new Error(`目标插件目录无效（缺少 lib/）：${opts.targetDir}`)
  const oldVersion = fs.existsSync(targetPkgFile) ? readVersion(targetPkgFile) : '(不存在)'
  const newVersion = readVersion(path.join(opts.repo, 'package.json'))
  const localeChanges = fs.existsSync(opts.targetDir) ? findLocaleChanges(opts.repo, opts.targetDir) : []
  const patchFile = path.join(opts.profileDir, 'cordis.patch.yml')
  if (!opts.skipReload && !fs.existsSync(patchFile) && !opts.dryRun)
    throw new Error(`找不到 profile patch 文件：${patchFile}`)

  // 2. 备份
  const { backupDir } = createBackup(opts)

  // 3. 复制新文件
  const targetClient = path.join(opts.targetDir, 'lib', 'client.js')
  const clientMtimeBefore = fs.existsSync(targetClient) ? fs.statSync(targetClient).mtimeMs : 0
  console.log(`${tag}复制 ${jsFiles.length} 个 lib/*.js 与 package.json 到 ${opts.targetDir}，版本 ${oldVersion} -> ${newVersion}`)
  for (const lc of localeChanges)
    console.log(`${tag}同步变更的 locale 文件：${lc.name}`)
  if (!opts.skipReload)
    console.log(`${tag}更新 ${patchFile} 的标记行（前缀 ${MARKER_PREFIX}）`)
  else
    console.log('已指定 --skip-reload：不修改 cordis.patch.yml')

  if (!opts.dryRun) {
    fs.mkdirSync(path.join(opts.targetDir, 'lib'), { recursive: true })
    const nowStamp = new Date()
    const ordered = [...jsFiles].sort((a, b) => (path.basename(a) === 'index.js' ? 1 : path.basename(b) === 'index.js' ? -1 : 0))
    for (const src of ordered)
      copyFileFresh(src, path.join(opts.targetDir, 'lib', path.basename(src)), nowStamp)
    copyFileFresh(path.join(opts.repo, 'package.json'), targetPkgFile, nowStamp)
    for (const lc of localeChanges) {
      fs.mkdirSync(path.dirname(lc.dst), { recursive: true })
      fs.copyFileSync(lc.src, lc.dst)
    }
    if (!opts.skipReload) {
      applyPatchMarker(patchFile)
      console.log(`已原子更新 cordis.patch.yml 标记行，触发 HMR 重挂（备份位于 ${backupDir}）`)
    }
    const clientMtimeAfter = fs.existsSync(targetClient) ? fs.statSync(targetClient).mtimeMs : 0
    console.log(`client.js mtime：${new Date(clientMtimeBefore).toISOString()} -> ${new Date(clientMtimeAfter).toISOString()}`)
    if (clientMtimeAfter > clientMtimeBefore)
      console.log('client.js mtime 已更新（前端 dsh-client-hmr 将自动推送，浏览器若未热更可按 F5）')
    else
      console.log('[提示] client.js mtime 未增大（本次未改动 client.js 或文件系统时间精度限制）')
  }

  // 4. 健康验证
  if (opts.dryRun) {
    if (!opts.skipReload)
      console.log(`[dry-run] 将轮询 http://127.0.0.1:${opts.port}${HEALTH_PATH} 最多 15 秒直到返回 200/401/403`)
    console.log('[dry-run] 计划打印完毕，未写入任何文件、未发送健康检查请求')
    return
  }
  if (!opts.skipReload) {
    const ok = await waitForHealthy(opts.port, '部署后重挂')
    if (!ok)
      process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[错误] ${err && err.message ? err.message : String(err)}`)
    process.exitCode = 1
  })
}
