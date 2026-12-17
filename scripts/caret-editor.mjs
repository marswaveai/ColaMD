import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertBuildFresh } from './build-freshness.mjs'
import { verifyWorkdir, stopVerifyApp, waitForDebugPort } from './verify-workdir.mjs'
import electron from 'electron'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function withCaretEditor(name, run, system = false) {
  assertBuildFresh()
  const { dir, udd } = verifyWorkdir(name)
  const fixture = join(dir, '代码块.md')
  writeFileSync(fixture, '# 代码块\n\n测试正文。\n')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env.COLAMD_VERIFY_VISIBLE = system ? '1' : '0'
  const app = spawn(electron, [
    join(ROOT, 'scripts/offscreen-window.cjs'), fixture, `--user-data-dir=${udd}`,
    '--remote-debugging-port=0',
  ], { cwd: ROOT, env, stdio: 'ignore' })
  let socket

  async function connect() {
    const port = await waitForDebugPort(udd, app)
    let page
    for (let i = 0; i < 150 && !page; i++) {
      try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.type === 'page') } catch {}
      if (!page) await sleep(100)
    }
    assert.ok(page, 'Electron 窗口启动')
    socket = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject) })
    let id = 0
    const pending = new Map()
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data), entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      clearTimeout(entry.timer)
      message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result)
    })
    return (method, params = {}) => new Promise((resolve, reject) => {
      const key = ++id
      const timer = setTimeout(() => { pending.delete(key); reject(new Error(method + ' 超时')) }, 15000)
      pending.set(key, { resolve, reject, timer })
      socket.send(JSON.stringify({ id: key, method, params }))
    })
  }

  try {
    const send = await connect()
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
      return result.result.value
    }
    for (let i = 0; i < 100; i++) {
      if (await evaluate("document.querySelector('.cm-content')?.cmTile?.root?.view?.state.doc.toString().includes('测试正文。')")) break
      await sleep(100)
    }
    if (!system) await send('Emulation.setFocusEmulationEnabled', { enabled: true })
    if (!system) await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1100, deviceScaleFactor: 1, mobile: false })
    await evaluate("window.v=document.querySelector('.cm-content').cmTile.root.view;void 0")
    const settle = async () => {
      await evaluate('new Promise(r => { v.requestMeasure({ read() {}, write() { r() } }) })')
      await sleep(40)
    }
    const reset = async (doc, head = 0) => {
      await evaluate(`v.setState(v.state.constructor.create({doc:${JSON.stringify(doc)},selection:{anchor:${head}},extensions:v.state.config.base}));v.focus()`)
      await settle()
    }
    await run({ send, evaluate, reset, settle, pid: app.pid })
  } finally {
    socket?.close()
    stopVerifyApp(udd)
    app.kill()
  }
}
