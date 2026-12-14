#!/usr/bin/env node
/**
 * dsh-desktop Host 子进程入口（参照官方 apps/desktop-host/src/index.ts 精简）。
 *
 * 启动序列（与官方 apps/desktop 同构）：
 *   1. 私有 IPC 接收主进程的 desktop-auth 凭据（随机 43 字符，主进程生成）
 *   2. runProfile 启动 dsh Host（desktop profile，127.0.0.1:随机端口）
 *   3. 以内存闭包挂载 host-authentication-desktop（凭据只走进程间 IPC，不落盘）
 *   4. ready {url} IPC 事件；Host ctx 事件转发给主进程（托盘/通知订阅）
 *   5. shutdown 消息 → 优雅关闭 → shutdown-complete
 *
 * 用法（主进程 spawn）：node host-launcher.mjs <dshRoot> <projectDir>
 * stdio: ['ignore', 'pipe', 'pipe', 'ipc']
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dshRoot = process.argv[2]
const projectDir = process.argv[3]
if (!dshRoot || !projectDir) {
  console.error('[host-launcher] 用法: node host-launcher.mjs <dshRoot> <projectDir>')
  process.exit(2)
}

/** dsh CLI lib 目录（profile-boot 薄入口扫描）。 */
const cliLib = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
/** Host 插件（authentication-desktop）lib。 */
const authPluginLib = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-host-authentication-desktop', 'lib', 'index.js')

function fail(message, diagnostic) {
  console.error(`[host-launcher] ${message}`)
  try { process.send?.({ type: 'fatal', message, diagnostic }) } catch { /* IPC 已断 */ }
  process.exit(1)
}

/** 定位 profile-boot 薄入口（2 行 re-export 的产物文件名带 hash，扫描定位）。 */
function findProfileBootEntry() {
  if (!existsSync(cliLib)) return null
  const candidates = []
  for (const file of readdirSync(cliLib)) {
    if (!/^profile-boot(-[\w]+)?\.js$/u.test(file)) continue
    candidates.push({ path: join(cliLib, file), mtime: 0 })
  }
  // 薄入口特征：内容仅 2 行且 re-export runProfile（产品验证过的启发式）。
  for (const candidate of candidates) {
    try {
      const content = readFileSync(candidate.path, 'utf8')
      if (/runProfile/u.test(content) && content.length < 400) return candidate.path
    } catch { /* 跳过不可读候选 */ }
  }
  return candidates[0]?.path ?? null
}

// ── 1. 接收主进程的 desktop-auth 凭据 ──────────────────────────────
let secret = null
let secretSettled = false
const waitSecret = new Promise((resolve, reject) => {
  const onMessage = (message) => {
    if (secretSettled) return
    if (message?.type !== 'desktop-auth') return
    if (typeof message.secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(message.secret)) {
      secretSettled = true
      reject(new Error('desktop-auth 凭据格式非法'))
      return
    }
    secretSettled = true
    secret = message.secret
    resolve(secret)
  }
  process.on('message', onMessage)
  process.on('disconnect', () => {
    if (!secretSettled) reject(new Error('主进程在凭据交付前断开'))
  })
})

// ── 2. runProfile 启动 Host ────────────────────────────────────────
const entry = findProfileBootEntry()
if (entry === null) fail('dsh profile-boot 入口未找到', `lib 目录: ${cliLib}`)

const send = (message) => new Promise((resolve, reject) => {
  if (!process.connected || process.send === undefined) { resolve(); return }
  process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
})

try {
  const secretValue = await waitSecret
  const appBootPath = join(dshRoot, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')
  const appBoot = await import(pathToFileURL(appBootPath).href)
  const profileBoot = await import(pathToFileURL(entry).href)
  const loadLayeredEnv = appBoot.loadLayeredEnv
  const { ctx, shutdown } = await profileBoot.runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: 'desktop',
    patchFiles: [],
    args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
  })

  // ── 3. 内存闭包挂载鉴权插件（凭据不落盘） ─────────────────────
  const authPlugin = await import(pathToFileURL(authPluginLib).href)
  try {
    await ctx.plugin(authPlugin, { readSecret: () => secretValue }).await()
  } catch (error) {
    // 挂载失败降级：Host 继续运行，无鉴权插件（请求将 401，主进程可探测）
    console.error('[host-launcher] authentication-desktop 挂载失败:', error?.message ?? error)
  }

  // ── 4. ready + ctx 事件转发（托盘/通知订阅） ──────────────────
  try {
    process.send?.({ type: 'starting' })
  } catch { /* 忽略 */ }
  const url = `http://127.0.0.1:${ctx.webServer.port}/`
  process.send?.({ type: 'ready', url })

  // Host ctx 事件 → 主进程（session/event、agent/error、agent/status）
  const forwarded = ['session/event', 'agent/error', 'agent/status']
  for (const name of forwarded) {
    ctx.on(name, (...args) => {
      try {
        process.send?.({ type: 'host-event', name, args })
      } catch { /* 不可序列化的事件帧丢弃，不影响 Host */ }
    })
  }

  // ── 5. shutdown ────────────────────────────────────────────────
  process.on('message', async (message) => {
    if (message?.type !== 'shutdown') return
    try { await shutdown.shutdown(0) } catch { /* 关闭错误已由 Host 记录 */ }
    try { await send({ type: 'shutdown-complete' }) } catch { /* 已断开 */ }
    process.disconnect?.()
  })
} catch (error) {
  fail('Host 启动失败', error instanceof Error ? `${error.stack ?? error.message}` : String(error))
}
