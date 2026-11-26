// 验收脚本的工作目录：**每个脚本固定一个路径，跑完自己擦掉**。
//
// 以前每次运行都新开 `colamd-verify-xxx-<时间戳>`，连跑几轮下来 Caches 里躺了十几个
// profile、两百多兆（2026-10-06 用户问「真的有必要开这么多 profile 吗」）。用户是在
// 自己机器上干活的，测试不该在任何地方留下残渣：同一个脚本复用同一个目录，开跑前先擦
// 干净（上一次被强杀留下的也在这一步清掉），退出时再擦一次。
//
// profile 不能所有脚本共用一份：localStorage 里存着主题、列宽这些偏好，串起来会让
// 「换个脚本跑就换了初始状态」的假红。所以是每个脚本一份，而不是全仓一份。
import { mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:net'

const ROOT = join(homedir(), 'Library', 'Caches', 'colamd-verify')

function wipe(path) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 })
    // 连根目录也一起收掉：跑完一轮，Caches 里一点痕迹都不该留下
    if (path !== ROOT) rmSync(ROOT, { recursive: false, force: true })
  } catch {
    // 删不掉不致命：下次开跑第一步还是擦它
  }
}

/**
 * 按标记（profile 路径）结束测试用的 Electron，先 SIGTERM 再 SIGKILL。
 *
 * 为什么要按路径杀而不是 `process.kill(-child.pid)`：脚本自己被强杀（timeout、
 * Ctrl-C、我手滑）时那个 finally 根本不会跑到，窗口虽然是离屏的，进程照样挂在
 * 机器上。2026-10-06 用户看见「还开着七个 app」，清出来 42 个进程，最早的是当天早上
 * 的探针。杀完再确认一次，所以这里连 SIGKILL 都要来一遍。
 */
export function stopVerifyApp(marker = ROOT) {
  for (const signal of ['-TERM', '-KILL']) {
    spawnSync('pkill', [signal, '-f', marker], { stdio: 'ignore' })
  }
}

export function verifyWorkdir(name) {
  const dir = join(ROOT, name)
  // 只擦自己名下这一格，别碰 Caches 里别人的东西
  if (!dir.startsWith(`${ROOT}/`)) throw new Error(`工作目录必须落在 ${ROOT} 下：${dir}`)
  // 上一轮要是被强杀了，先把它的进程收掉，再擦目录：不然进程还占着文件。
  // 只收自己名下的：收全部会把同时在跑的别的验收杀掉，几个脚本就只能排队跑。
  // 带上结尾的 `/`，`table` 不会连 `table-caret` 一起命中。
  stopVerifyApp(`${dir}/`)
  wipe(dir)
  mkdirSync(dir, { recursive: true })
  process.on('exit', () => wipe(dir))
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      wipe(dir)
      process.exit(1)
    })
  }
  // 主 profile 叫 udd-main 而不是 udd：按标记杀进程是子串匹配，`udd` 会连
  // `udd-cheatsheet` 一起命中。verify:features 同时开两扇窗口，那样会误杀。
  return { dir, udd: join(dir, 'udd-main') }
}

/**
 * 系统分给的空闲端口。以前各脚本在固定区间里随机挑，区间互相重叠，
 * 同时跑几个脚本时会撞上同一个调试端口，连到别人的窗口上。
 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}
