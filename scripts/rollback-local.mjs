#!/usr/bin/env node
/**
 * dsh-pages 本机一键回滚脚本。
 *
 * 用法：
 *   node scripts/rollback-local.mjs [--dry-run] [--skip-reload] [--list]
 *     [--backup <dir>] [--target-dir <dir>] [--profile-dir <dir>] [--port <port>]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MARKER_PREFIX = '# dsh-pages m88 hot-reload:'
const HEALTH_PATH = '/dsh-pages/api/list'
const HEALTH_TIMEOUT_MS = 15_000
const HEALTH_INTERVAL_MS = 500
const HEALTH_OK_CODES = new Set([200, 401, 403])

function getBackupRoot(profileDir) {
  const defaultProfileDir = path.resolve(path.join(os.homedir(), '.dsh', 'profiles', 'web'))
  if (path.resolve(profileDir) === defaultProfileDir)
    return path.join(os.homedir(), '.dsh', 'dsh-pages', 'backups')
  return path.join(path.resolve(profileDir), '.dsh-pages-backups')
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    skipReload: false,
    list: false,
    backup: null,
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
    else if (arg === '--list')
      opts.list = true
    else if (arg === '--backup' || arg === '--target-dir' || arg === '--profile-dir' || arg === '--port') {
      const val = argv[++i]
      if (val === undefined)
        throw new Error(`参数 ${arg} 缺少取值`)
      if (arg === '--backup')
        opts.backup = path.resolve(val)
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

function readBackupCreatedAt(backupDir) {
  const latestFile = path.join(path.dirname(path.resolve(backupDir)), 'latest.json')
  try {
    const info = JSON.parse(fs.readFileSync(latestFile, 'utf8'))
    if (info && path.resolve(info.dir) === path.resolve(backupDir) && info.createdAt)
      return info.createdAt
  } catch {}
  try {
    return fs.statSync(path.join(backupDir, 'package.json')).mtime.toISOString()
  } catch {
    return '未知时间'
  }
}

function checkJsSyntax(files) {
  for (const file of files) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    if (res.error || res.status !== 0) {
      const detail = (res.stderr || res.stdout || (res.error && res.error.message) || '').trim()
      throw new Error(`备份文件语法检查未通过：${file}\n${detail}`)
    }
  }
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

async function waitForHealthy(port) {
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
        console.log(`[健康检查] 通过：GET ${url} 返回 ${status}`)
        return true
      }
      lastInfo = `HTTP ${status}`
    } catch (err) {
      lastInfo = err && err.message ? err.message : String(err)
    }
    await new Promise((r) => setTimeout(r, HEALTH_INTERVAL_MS))
  }
  console.error(`[警告] ${HEALTH_TIMEOUT_MS / 1000} 秒内未等到 ${url} 恢复（最后结果：${lastInfo}），可运行 rollback-local.mjs --list 挑选其它历史备份再试。`)
  return false
}

function listBackups(opts) {
  const backupRoot = getBackupRoot(opts.profileDir)
  console.log(`备份根目录：${backupRoot}`)
  if (!fs.existsSync(backupRoot)) {
    console.log('（备份根目录尚不存在，暂无备份）')
    return
  }
  let latestDir = null
  try {
    const latest = JSON.parse(fs.readFileSync(path.join(backupRoot, 'latest.json'), 'utf8'))
    if (latest && latest.dir)
      latestDir = path.resolve(latest.dir)
  } catch {}
  const entries = fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('pre-m88-'))
    .map((e) => path.join(backupRoot, e.name))
    .sort((a, b) => path.basename(b).localeCompare(path.basename(a)))
  if (!entries.length) {
    console.log('（暂无备份目录）')
    return
  }
  for (const dir of entries) {
    const version = readVersion(path.join(dir, 'package.json'))
    const createdAt = readBackupCreatedAt(dir)
    const tag = latestDir && latestDir === path.resolve(dir) ? ' [latest]' : ''
    console.log(`${path.basename(dir)}  版本=${version}  时间=${createdAt}${tag}\n  ${dir}`)
  }
}

function resolveBackupDir(opts) {
  if (opts.backup)
    return path.resolve(opts.backup)
  const latestFile = path.join(getBackupRoot(opts.profileDir), 'latest.json')
  if (!fs.existsSync(latestFile)) {
    if (opts.dryRun) {
      console.log(`[dry-run] 提示：当前还没有备份记录（找不到 ${latestFile}）。正式回滚前请先部署生成备份，或用 --backup 指定备份目录。`)
      return null
    }
    throw new Error(`未指定 --backup，且找不到 latest.json：${latestFile}（可先运行 --list 查看）`)
  }
  const info = JSON.parse(fs.readFileSync(latestFile, 'utf8'))
  if (!info || !info.dir)
    throw new Error(`latest.json 中缺少 dir 字段：${latestFile}`)
  return path.resolve(info.dir)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('用法：node scripts/rollback-local.mjs [--dry-run] [--skip-reload] [--list] [--backup <dir>] [--target-dir <dir>] [--profile-dir <dir>] [--port <port>]')
    return
  }
  if (opts.list) {
    listBackups(opts)
    return
  }

  const tag = opts.dryRun ? '[dry-run] ' : ''
  const backupDir = resolveBackupDir(opts)
  if (!backupDir) {
    const patchFile = path.join(opts.profileDir, 'cordis.patch.yml')
    console.log(`${tag}=== dsh-pages 一键回滚（计划预览） ===`)
    console.log(`目标插件：${opts.targetDir}（当前版本 ${readVersion(path.join(opts.targetDir, 'package.json'))}）`)
    console.log('计划动作：从备份目录复制 lib/ 与 package.json 覆盖目标插件目录')
    if (opts.skipReload)
      console.log('重挂方式：--skip-reload（不修改 cordis.patch.yml）')
    else
      console.log(`计划动作：原子更新 ${patchFile} 标记行并轮询 http://127.0.0.1:${opts.port}${HEALTH_PATH} 最多 15 秒`)
    console.log('[dry-run] 计划打印完毕，未写入任何文件、未发送健康检查请求')
    return
  }
  const backupLib = path.join(backupDir, 'lib')
  const backupPkg = path.join(backupDir, 'package.json')
  if (!fs.existsSync(path.join(backupLib, 'index.js')))
    throw new Error(`备份缺少 lib/index.js：${backupDir}`)
  if (!fs.existsSync(backupPkg))
    throw new Error(`备份缺少 package.json：${backupDir}`)

  const jsFiles = fs.readdirSync(backupLib).filter((f) => f.endsWith('.js')).map((f) => path.join(backupLib, f))
  checkJsSyntax(jsFiles)

  const version = readVersion(backupPkg)
  const createdAt = readBackupCreatedAt(backupDir)
  const currentVersion = readVersion(path.join(opts.targetDir, 'package.json'))
  const patchFile = path.join(opts.profileDir, 'cordis.patch.yml')
  if (!opts.skipReload && !fs.existsSync(patchFile) && !opts.dryRun)
    throw new Error(`找不到 profile patch 文件：${patchFile}`)

  console.log(`${tag}=== dsh-pages 一键回滚 ===`)
  console.log(`备份目录：${backupDir}`)
  console.log(`目标插件：${opts.targetDir}`)
  console.log(`当前版本 ${currentVersion} -> 回滚版本 ${version}`)
  console.log(`${tag}复制备份的 lib/ 与 package.json 回目标插件目录`)
  if (opts.skipReload)
    console.log('已指定 --skip-reload：不修改 cordis.patch.yml')
  else
    console.log(`${tag}更新 ${patchFile} 的标记行（前缀 ${MARKER_PREFIX}）`)

  if (opts.dryRun) {
    if (!opts.skipReload)
      console.log(`[dry-run] 将轮询 http://127.0.0.1:${opts.port}${HEALTH_PATH} 最多 15 秒直到返回 200/401/403`)
    console.log('[dry-run] 计划打印完毕，未写入任何文件、未发送健康检查请求')
    return
  }

  fs.mkdirSync(path.join(opts.targetDir, 'lib'), { recursive: true })
  const nowStamp = new Date()
  const sorted = jsFiles.sort((a, b) => (path.basename(a) === 'index.js' ? 1 : path.basename(b) === 'index.js' ? -1 : 0))
  for (const src of sorted) {
    const dst = path.join(opts.targetDir, 'lib', path.basename(src))
    fs.copyFileSync(src, dst)
    fs.utimesSync(dst, nowStamp, nowStamp)
  }
  const targetPkg = path.join(opts.targetDir, 'package.json')
  fs.copyFileSync(backupPkg, targetPkg)
  fs.utimesSync(targetPkg, nowStamp, nowStamp)
  console.log(`已恢复 lib/（${sorted.length} 个 js）与 package.json`)

  if (!opts.skipReload) {
    applyPatchMarker(patchFile)
    console.log('已原子更新 cordis.patch.yml 标记行，触发 HMR 重挂')
    const ok = await waitForHealthy(opts.port)
    if (!ok) {
      process.exitCode = 1
      return
    }
  }
  console.log(`已回滚到版本 ${version}（备份自 ${createdAt}）`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[错误] ${err && err.message ? err.message : String(err)}`)
    process.exitCode = 1
  })
}
