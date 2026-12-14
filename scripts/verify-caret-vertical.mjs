// 离屏真窗口按上下键，同时核对源码偏移、编辑器几何和实际绘制的光标。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertBuildFresh } from './build-freshness.mjs'
import { verifyWorkdir, stopVerifyApp } from './verify-workdir.mjs'

assertBuildFresh()
const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const { dir, udd } = verifyWorkdir('caret-vertical')
const fixture = join(dir, '代码块.md')
writeFileSync(fixture, '# 代码块\n\n测试正文。\n')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const port = 9397
const app = spawn(join(ROOT, 'node_modules/.bin/electron'), [
  join(ROOT, 'scripts/offscreen-window.cjs'), fixture, `--user-data-dir=${udd}`,
  `--remote-debugging-port=${port}`,
], { cwd: ROOT, env, stdio: 'ignore' })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let socket

async function connect() {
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
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1100, deviceScaleFactor: 1, mobile: false })
  await evaluate("window.v=document.querySelector('.cm-content').cmTile.root.view;void 0")
  const settle = async () => {
    await evaluate('new Promise(r => { v.requestMeasure({ read() {}, write() { r() } }) })')
    await sleep(40)
  }
  const reset = async (doc, head = 0) => {
    await evaluate(`v.setState(v.state.constructor.create({doc:${JSON.stringify(doc)},selection:{anchor:${head}},extensions:v.state.config.base}));v.focus()`)
    await settle()
  }
  const snapshot = () => evaluate(`(() => {
    const r = v.state.selection.main, line = v.state.doc.lineAt(r.head)
    const c = v.coordsAtPos(r.head, r.assoc || 1)
    const drawn = document.querySelector('.cm-cursor')?.getBoundingClientRect()
    return { head:r.head, line:line.number, offset:r.head-line.from, goal:r.goalColumn, assoc:r.assoc,
      x:c?.left, y:c?.top, drawn:drawn?.left, pending:!!document.querySelector('.cm-md-table-paragraph-input') }
  })()`)
  const failures = []
  const a = '甲乙丙丁戊己庚辛壬癸'
  const b = '一二三四五六七八九十'
  async function trip(name, doc, start, direction, lines) {
    await reset(doc, start)
    const origin = await snapshot()
    const path = [origin]
    const errors = []
    if (origin.head !== start || !(Math.abs(origin.x-origin.drawn) <= 2)) errors.push('起点错误')
    for (const target of [...lines, ...lines.slice(0,-1).reverse(), origin.line]) {
      const down = (path.length <= lines.length) === (direction > 0)
      const key = down ? 'ArrowDown' : 'ArrowUp'
      for (const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent', { type, key, code:key, windowsVirtualKeyCode:down ? 40 : 38 })
      await settle()
      const p = await snapshot()
      path.push(p)
      if (target === '临时') {
        if (!p.pending) errors.push('未进入临时段落')
        continue
      }
      if (p.pending || p.line !== target) errors.push('应到第' + target + '行')
      if (!(Math.abs(p.x-p.drawn) <= 2)) errors.push('绘制偏移')
      const line = doc.split('\n')[p.line-1]
      const emptyCode = line === '```' && doc.split('\n')[p.line-2] === '```'
      const end = line.startsWith('| ') ? line.indexOf(' |') : emptyCode ? 0 : line.length
      if ((Math.abs(p.x-origin.x) > 16 || Math.abs(p.drawn-origin.drawn) > 16) &&
        !(p.offset === end && p.x < origin.x)) errors.push('偏列')
      const previous = path.at(-2)
      if (!previous.pending && (down ? p.y <= previous.y : p.y >= previous.y)) errors.push('未到相邻视觉行')
    }
    if (path.at(-1).head !== start) errors.push('往返偏移')
    if (await evaluate('v.state.doc.toString()') !== doc) errors.push('改写文档')
    console.log(JSON.stringify({ name, errors, path }))
    if (errors.length) failures.push(name)
  }
  async function pair(name, first, second, gap = '\n\n') {
    const doc = first + gap + second
    const line = doc.split('\n').length
    await trip(name+'↓', doc, first.indexOf(a)+4, 1, [line])
    await trip(name+'↑', doc, doc.indexOf(b)+4, -1, [1])
  }
  await pair('段落', a,b)
  await pair('引用', a,'> '+b)
  await pair('嵌套引用', '> '+a,'> > '+b,'\n')
  for (const prefix of ['- ','1. ','10. ']) await pair(prefix,a,prefix+b)
  await pair('续行','- '+a,'  '+b,'\n')
  await pair('列表引用','- '+a,'  > '+b,'\n')
  await pair('标题',a,'## '+b)
  const table = a+'\n\n| '+b+' | B |\n| --- | --- |\n| '+b+' | C |\n\n'+a
  await trip('表头',table,4,1,[3,5,7])
  await trip('表尾',table,table.length-6,-1,[5,3,1])
  await trip('短行',a+'\n\n短\n\n'+b,4,1,[3,5])
  await trip('空段',a+'\n\n\n\n'+b,4,1,[3,5])
  await trip('分隔线',a+'\n\n---\n\n'+b,4,1,[3,5])
  await trip('折行',a.repeat(16),4,1,[1,1])
  await trip('文首引用','> '+a,6,-1,['临时'])
  await trip('短标题',a+'\n\n## 短\n\n'+b,4,1,[3,5])
  await trip('短引用',a+'\n\n> 短\n\n'+b,4,1,[3,5])
  await trip('短列表',a+'\n\n- 短\n\n'+b,4,1,[3,5])
  await trip('短表格', table.replaceAll(b,'短'),4,1,[3,5,7])
  await trip('文首短引用', '> 短\n\n'+b,9,-1,[1,'临时'])
  await trip('文末短表格',table.replaceAll(b,'短').split('\n').slice(0,5).join('\n'),4,1,[3,5,'临时'])
  const fence = '```'
  const user = '这是一个 [示例链接](https://example.com)。\n\n```js\nfunction g(){\nif(x){\nreturn 1\n}\n}\n```\n\n> 文末是一个引用块。光标放在这里按 ↓。'
  await trip('用户原文',user,user.indexOf('文末')+4,-1,[8])
  await trip('用户原文多行',user,user.indexOf('文末')+4,-1,[8,7,6])
  for (const prefix of ['', '> ', '- ']) {
    const indent = prefix === '- ' ? '  ' : prefix
    const doc = prefix+a+'\n\n'+indent+fence+'js\n'+indent+b+'\n'+indent+'}\n'+indent+fence+'\n\n'+indent+a
    await trip(prefix+'代码首行',doc,prefix.length+4,1,[3,4])
    await trip(prefix+'代码末行',doc,doc.length-6,-1,[5,4])
    await trip(prefix+'代码向下',doc,doc.indexOf(b)+4,1,[5,8])
  }
  const single = a+'\n\n'+fence+'js\n'+b+'\n'+fence+'\n\n'+a
  await trip('长代码末行向上', single, single.lastIndexOf(a)+4, -1, [4])
  await trip('长代码末行向下', single, single.indexOf(b)+4, 1, [7])
  await trip('空代码',a+'\n\n'+fence+'\n'+fence+'\n\n'+b,4,1,[3,4,6])
  await trip('空代码向上',a+'\n\n'+fence+'\n'+fence+'\n\n'+b,25,-1,[4,3,1])
  await trip('文末引用','> '+a,6,1,['临时'])
  await trip('文末代码',fence+'\n'+a+'\n'+fence,8,1,['临时'])
  const math = a+'\n\n$$\nabcdefghijk\n$$\n\n'+b
  await trip('正文下移进公式', math, 4, 1, [2,3])
  await trip('正文上移进公式', math, math.indexOf(b)+4, -1, [4])
  await trip('公式越过收尾再返回', math, math.indexOf('abc')+4, 1, [7])
  const inlineBlock = a+'\n$$ abcdefghijk $$\n'+b
  await trip('单行块公式向下', inlineBlock, 4, 1, [2])
  await trip('单行块公式向上', inlineBlock, inlineBlock.indexOf(b)+4, -1, [2])
  await trip('文末短代码', a+'\n\n'+fence+'js\n}\n'+fence,4,1,[3,4,'临时'])
  await trip('文末短引用', a+'\n\n> 短',4,1,[3,'临时'])
  assert.deepEqual(failures, [])
} finally {
  socket?.close()
  stopVerifyApp(udd)
  app.kill()
}
