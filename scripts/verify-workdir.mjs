// 每轮验收拥有独立的 profile。退出时只清理本轮，顺带回收同名脚本已退出的旧轮次。
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'

const ROOT = join(homedir(), 'Library', 'Caches', 'colamd-verify')

export function stopVerifyApp(profile) {
  // 用独立 profile 标识测试窗口，匹配目录本身或其子目录。
  const path = profile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const marker = `(^|[[:space:]])--user-data-dir=${path}(/|[[:space:]]|$)`
  for (const signal of ['-TERM', '-KILL']) {
    spawnSync('pkill', [signal, '-f', '--', marker], { stdio: 'ignore' })
  }
}

function wipe(dir) {
  stopVerifyApp(dir)
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
}

export function verifyWorkdir(name) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`无效的验收名称：${name}`)
  mkdirSync(ROOT, { recursive: true })
  const prefix = `${name}-`
  for (const entry of readdirSync(ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
    const owner = /^(\d+)-[\w]{6}$/.exec(entry.name.slice(prefix.length))
    if (!owner) continue
    try {
      process.kill(Number(owner[1]), 0)
    } catch (error) {
      if (error.code === 'ESRCH') wipe(join(ROOT, entry.name))
    }
  }
  const dir = mkdtempSync(join(ROOT, `${prefix}${process.pid}-`))
  process.once('exit', () => wipe(dir))
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => process.exit(1))
  }
  return { dir, udd: join(dir, 'udd-main') }
}

// 调试监听器自己绑定端口 0。读取已绑定的地址，避免在两次 bind 中间释放端口。
export async function waitForDebugPort(profile, child, kind = 'renderer') {
  const file = join(profile, kind === 'main' ? 'InspectorPort' : 'DevToolsActivePort')
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const portText = await readFile(file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return ''
    })
    const port = Number(portText.split('\n', 1)[0])
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Electron 在调试端口就绪前退出：${child.exitCode ?? child.signalCode}`)
    await pause(50)
  }
  throw new Error(`等不到 Electron 调试端口：${file}`)
}
