#!/usr/bin/env node
// 真窗口验代码块的收尾围栏、空代码块、自动补收尾围栏，以及文末各种块按 ↓ / ⌘Enter 离开。
// 收尾围栏在渲染模式下只是语法：看不见、光标停不进去，打字、回车、删除都不能把它写坏。
// 每一项都用真实按键、点击和输入法事件，最后核对源码原文。
import { parser } from '@lezer/markdown'
import { micromark } from 'micromark'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertBuildFresh } from './build-freshness.mjs'
import { verifyWorkdir, stopVerifyApp } from './verify-workdir.mjs'

assertBuildFresh()
const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const fence = '`'.repeat(3)
const F = (s) => s.replaceAll('```', fence)

let count = 0
const failures = []
function check(name, actual, expected = true) {
  try {
    assert.deepEqual(actual, expected, name)
    console.log('✓ ' + name)
    count++
  } catch (error) {
    console.log('✗ ' + name + '\n    实际 ' + JSON.stringify(actual) + '\n    期望 ' + JSON.stringify(expected))
    failures.push(name)
  }
}

// 对照预期 Markdown 的 Lezer 树和实际保存文本的 CommonMark 渲染。
// 紧凑列表的段落没有 <p>，按容器边界和每个代码块的正文判断后文有没有被吞。
function checkFence(name, actual, expected) {
  check(name, actual, expected)
  const doc = Array.isArray(actual) ? actual[0] : actual
  const source = Array.isArray(expected) ? expected[0] : expected
  const tags = { BulletList: 'ul', OrderedList: 'ol', ListItem: 'li', Blockquote: 'blockquote' }
  const structure = []
  parser.parse(source).iterate({
    enter(node) {
      if (tags[node.name]) structure.push('<' + tags[node.name] + '>')
      if (node.name !== 'FencedCode' && node.name !== 'CodeBlock') return
      const code = node.node.getChildren('CodeText').map(n => source.slice(n.from, n.to)).join('')
      structure.push({ code: code.trimEnd() })
    },
    leave(node) {
      if (tags[node.name]) structure.push('</' + tags[node.name] + '>')
    },
  })
  const html = micromark(doc)
  const blocks = /<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>|<(\/?(?:ul|ol|li|blockquote))[^>]*>/g
  const rendered = Array.from(html.matchAll(blocks), ([, code, tag]) =>
    tag ? '<' + tag + '>' : { code: code.trimEnd().replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&quot;', '"').replaceAll('&amp;', '&') })
  check(name + '（CommonMark）', rendered, structure)
  return html
}

const { dir, udd } = verifyWorkdir('code-fence')
const fixture = join(dir, '代码块.md')
writeFileSync(fixture, '# 代码块\n\n测试正文。\n')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
const port = 9391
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
  check('打开未编辑文件逐字保真', readFileSync(fixture, 'utf8'), '# 代码块\n\n测试正文。\n')

  const settle = async () => {
    await evaluate('new Promise(r => { v.requestMeasure({ read() {}, write() { r() } }) })')
    await sleep(40)
  }
  const reset = async (doc, head = 0) => {
    await evaluate(`v.setState(v.state.constructor.create({doc:${JSON.stringify(F(doc))},selection:{anchor:${head}},extensions:v.state.config.base}));v.focus()`)
    await settle()
  }
  const text = () => evaluate('v.state.doc.toString()')
  const head = () => evaluate('v.state.selection.main.head')
  const at = async pos => { await evaluate(`v.dispatch({selection:{anchor:${pos}}});v.focus()`); await settle() }
  const atText = async (doc, word, after = true) => at(F(doc).indexOf(word) + (after ? word.length : 0))
  const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 }
  const key = async (key, modifiers = 0) => {
    const code = { z: 'KeyZ', Enter: 'Enter', Backspace: 'Backspace', Delete: 'Delete', ArrowLeft: 'ArrowLeft', ArrowUp: 'ArrowUp', ArrowRight: 'ArrowRight', ArrowDown: 'ArrowDown', End: 'End', Escape: 'Escape' }[key] ?? key
    const windowsVirtualKeyCode = { z: 90, Enter: 13, Backspace: 8, Delete: 46, End: 35, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Escape: 27 }[key]
    if (key === 'z' && (modifiers & MOD.shift)) key = 'Z'
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, modifiers, windowsVirtualKeyCode })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, modifiers, windowsVirtualKeyCode })
    await settle()
  }
  const type = async value => {
    // 临时段落的输入框在编辑器外：输入事件要送到当前焦点上，和真实打字一样。
    await send('Input.insertText', { text: value })
    await settle()
  }
  const pending = () => evaluate("!!document.querySelector('.cm-md-table-paragraph-input')")
  const click = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    await settle()
  }
  const codeLines = () => evaluate(`[...v.contentDOM.querySelectorAll(':scope > .cm-line.cm-md-codeblock')].map(el => ({
    text: el.textContent.replace('Copy','').replace('复制',''), fence: el.dataset.codeFence, last: el.classList.contains('cm-md-codeblock-last')
  }))`)

  // ── 收尾围栏收起：代码块在最后一行代码处结束，上下留白对称 ─────────────────
  for (const [name, doc] of [
    ['顶层', '前文\n\n```js\nconst a = 1\n```\n\n后文'],
    ['列表里', '- 列表\n\n  ```js\n  const a = 1\n  ```\n\n后文'],
    ['引用里', '> 引用\n>\n> ```js\n> const a = 1\n> ```\n\n后文'],
    ['文末', '前文\n\n```js\nconst a = 1\n```'],
  ]) {
    await reset(doc)
    const lines = await codeLines()
    check(`${name}：收尾行不再单独占一行`, lines.map(line => line.text.trim()), ['js', 'const a = 1'])
    check(`${name}：最后一行代码带收尾样式`, lines.map(line => line.last), [false, true])
    // 首行上内边距和末行下内边距相同、行高相同：底色上下留白一样厚。
    const gap = await evaluate(`(() => {
      const lines = [...v.contentDOM.querySelectorAll(':scope > .cm-line.cm-md-codeblock')]
      const first = getComputedStyle(lines[0]), last = getComputedStyle(lines.at(-1))
      return { top: parseFloat(first.paddingTop), bottom: parseFloat(last.paddingBottom), firstLine: parseFloat(first.lineHeight), lastLine: parseFloat(last.lineHeight) }
    })()`)
    check(`${name}：代码块上下留白对称`, gap.top > 0 && gap.top === gap.bottom && gap.firstLine === gap.lastLine || gap)
    check(`${name}：原文未改`, await text(), F(doc))
    check(`${name}：最后一行代码不当成围栏丢弃`, lines.at(-1)?.fence, '')
    await evaluate('v.dispatch({selection:{anchor:0,head:v.state.doc.length}})')
    await settle()
    const bands = await evaluate(`[...v.dom.querySelectorAll('.cm-selectionBackground')].map(el => el.getBoundingClientRect().top)`)
    check(`${name}：跨代码块选区每行只画一次`, bands.length > 0 && new Set(bands).size === bands.length || bands)
  }
  {
    await reset('```js\n```\n\n后文', 6)
    const lines = await codeLines()
    check('空代码块：保留一行可输入的空白', lines.map(line => [line.text.trim(), line.fence]), [['js', 'open'], ['', 'close']])
  }

  // ── 光标停不进收尾行 ─────────────────────────────────────────────────────────
  for (const [name, doc, next] of [
    ['隔空行接正文', '```js\nconst a = 1\n```\n\n正文甲乙', '正文甲乙'],
    ['紧接正文', '```js\nconst a = 1\n```\n正文甲乙', '正文甲乙'],
    ['引用里紧接正文', '> ```js\n> const a = 1\n> ```\n> 正文甲乙', '正文甲乙'],
  ]) {
    const source = F(doc)
    const codeEnd = source.indexOf('const a = 1') + 11
    const nextStart = source.indexOf(next)
    await reset(doc, codeEnd)
    await key('ArrowDown')
    const down = await head()
    check(`${name}：代码末行 ↓ 到下一段`, down >= nextStart && down <= nextStart + next.length || down)
    await reset(doc, codeEnd)
    await key('ArrowRight')
    check(`${name}：代码行尾 → 越过收尾围栏到下一段`, await head(), nextStart)
    await key('ArrowLeft')
    check(`${name}：下一段开头 ← 回到代码末尾`, await head(), codeEnd)
    await reset(doc, nextStart + 2)
    await key('ArrowUp')
    check(`${name}：下一段 ↑ 回到最后一行代码并保持列`, await head(), source.indexOf('const a = 1') + 2)
    await reset(doc, codeEnd)
    await key('Delete')
    check(`${name}：代码末尾 Delete 不删围栏`, [await text(), await head()], [source, codeEnd])
    await reset(doc, nextStart)
    await key('Backspace')
    check(`${name}：下一段开头退格回到代码末尾，不接进围栏`, [await text(), await head()], [source, codeEnd])
    await reset(doc, codeEnd)
    await key('Enter')
    await type('正')
    check(`${name}：代码末尾回车新起代码行`, await text(), source.replace('const a = 1', 'const a = 1\n' + (name.startsWith('引用') ? '> ' : '') + '正'))
  }
  {
    const doc = '```js\nconst a = 1\n```\n\n后文'
    const source = F(doc)
    const codeEnd = source.indexOf('const a = 1') + 11
    await reset(doc, codeEnd)
    // 点最后一行代码右侧的空白：光标停在代码末尾，打字仍在代码里。
    const point = await evaluate(`(() => { const r = v.coordsAtPos(${codeEnd}); const line = [...v.contentDOM.querySelectorAll('.cm-md-codeblock-last')][0].getBoundingClientRect(); return [line.right - 20, (r.top + r.bottom) / 2] })()`)
    await click(point[0], point[1])
    check('点最后一行代码右侧：光标停在代码末尾', await head(), codeEnd)
    // 点代码块底部留白（最后一行代码下方、块内）
    const bottom = await evaluate(`(() => { const line = document.querySelector('.cm-md-codeblock-last').getBoundingClientRect(); return [line.left + 60, line.bottom - 3] })()`)
    await click(bottom[0], bottom[1])
    const inside = await head()
    check('点代码块底部留白：光标落在最后一行代码里', inside > source.indexOf('const') && inside <= codeEnd || inside)
    await at(codeEnd)
    await click(point[0], point[1])
    await type('Z')
    check('点击后打字写进代码', await text(), source.replace('const a = 1', 'const a = 1Z'))
  }
  {
    // 空段落夹在代码块和正文之间：退格只撤掉空段，围栏留着，光标回到代码末尾。
    const doc = '```js\nconst a = 1\n```\n\n\n\n后文'
    const source = F(doc)
    await reset(doc, source.indexOf('后文') - 2)
    await key('Backspace')
    check('代码块后的空段退格：只撤掉空段，围栏完好', [await text(), await head()], [F('```js\nconst a = 1\n```\n\n后文'), source.indexOf('const a = 1') + 11])
  }
  {
    // ⌘↓ 到文末：落在代码末尾，打字仍在代码里，不写到围栏后面。
    const doc = '前文\n\n```js\nconst a = 1\n```'
    await reset(doc, 0)
    await key('ArrowDown', MOD.meta)
    await type('Z')
    check('文末代码块 ⌘↓ 后打字写进代码', await text(), F(doc).replace('const a = 1', 'const a = 1Z'))
  }
  for (const [name, doc, last] of [
    ['代码块', '```js\ngraph TD; A-->B;\n```\n\n后文', 'graph TD; A-->B;'],
    ['Mermaid 源码', '```mermaid\ngraph TD; A-->B;\n```\n\n后文', 'graph TD; A-->B;'],
  ]) {
    // End 的落点可能先落进块间分隔，再被推回分隔起点；收尾围栏的修正要在最后，不能停在围栏上。
    await reset(doc, F(doc).indexOf(last))
    await key('End')
    const codeEnd = F(doc).indexOf(last) + last.length
    check(`${name}最后一行按 End 停在代码末尾`, await head(), codeEnd)
    await type('Z')
    check(`${name}最后一行 End 后打字写进代码`, await text(), F(doc).replace(last, last + 'Z'))
  }
  {
    // 光标在 Mermaid 源码里时整块展开成代码，收尾行照样收起；离开后换回图表。
    const doc = '```mermaid\ngraph TD\nA-->B\n```\n\n后文'
    await reset(doc, F(doc).indexOf('A-->B') + 2)
    check('编辑 Mermaid 源码：收尾行收起', (await codeLines()).map(line => line.text.trim()), ['mermaid', 'graph TD', 'A-->B'])
    await at(F(doc).indexOf('后文'))
    await sleep(300)
    check('离开 Mermaid 源码：换回图表，原文未改', [await evaluate("!!v.contentDOM.querySelector('.cm-md-mermaid')"), await text()], [true, F(doc)])
  }

  // ── 文末的块按 ↓ 离开 ──────────────────────────────────────────────────────
  const leave = [
    ['代码块', '```js\nconst a = 1\n```', 'const a = 1', '```js\nconst a = 1\n```\n\n正'],
    ['文末带换行的代码块', '```js\nconst a = 1\n```\n', 'const a = 1', '```js\nconst a = 1\n```\n正'],
    ['列表里的代码块', '- 列表\n\n  ```js\n  const a = 1\n  ```', 'const a = 1', '- 列表\n\n  ```js\n  const a = 1\n  ```\n\n  正'],
    ['引用里的代码块', '> ```js\n> const a = 1\n> ```', 'const a = 1', '> ```js\n> const a = 1\n> ```\n>\n> 正'],
    ['数学块（公式最后一行）', '$$\nx+1\n$$', 'x+1', '$$\nx+1\n$$\n\n正'],
    ['数学块（收尾行）', '$$\nx+1\n$$', 'x+1\n$$', '$$\nx+1\n$$\n\n正'],
    ['引用', '> 引用末尾', '引用末尾', '> 引用末尾\n\n正'],
    ['列表', '- 第一项\n- 最后一项', '最后一项', '- 第一项\n- 最后一项\n\n正'],
    ['标题', '# 标题', '标题', '# 标题\n\n正'],
    ['分隔线', '正文\n\n---', '---', '正文\n\n---\n\n正'],
    ['表格', '| A | B |\n| --- | --- |\n| x | last |', 'last', '| A | B |\n| --- | --- |\n| x | last |\n\n正'],
  ]
  for (const [name, doc, word, expected] of leave) {
    await reset(doc)
    await atText(doc, word)
    await key('ArrowDown')
    await type('正')
    check(`文末${name}按 ↓ 后打字新起一段`, await text(), F(expected))
  }
  for (const [name, doc, word] of leave.slice(0, 4)) {
    await reset(doc)
    await atText(doc, word)
    const before = await head()
    await key('ArrowDown')
    const opened = await pending()
    await key('ArrowUp')
    check(`文末${name}：↓ 只给临时输入位置，↑ 回来原文不变`, [opened, await text(), await head()], [name === '文末带换行的代码块' ? false : true, F(doc), before])
  }
  {
    // 留在列表里：临时输入位置和列表正文列对齐。
    await reset('- 列表\n\n  ```js\n  const a = 1\n  ```')
    await atText('- 列表\n\n  ```js\n  const a = 1\n  ```', 'const a = 1')
    await key('ArrowDown')
    await sleep(60)
    const aligned = await evaluate(`(() => {
      const input = document.querySelector('.cm-md-table-paragraph-input').getBoundingClientRect().left
      const range = document.createRange(); const walk = document.createTreeWalker([...v.contentDOM.querySelectorAll(':scope > .cm-line')].find(el => el.textContent.includes('列表')), NodeFilter.SHOW_TEXT)
      let n; while ((n = walk.nextNode())) { const i = n.textContent.indexOf('列'); if (i >= 0) { range.setStart(n, i); range.setEnd(n, i + 1); break } }
      return [input, range.getBoundingClientRect().left]
    })()`)
    check('列表里代码块后的输入位置与列表正文列对齐', Math.abs(aligned[0] - aligned[1]) <= 1.5 || aligned)
    await key('Escape')
  }
  {
    // 留在引用里：临时输入位置接着画引用的竖线和底色，和代码块之间不断开。
    const doc = '> 引用\n>\n> ```js\n> const a = 1\n> ```'
    await reset(doc)
    await atText(doc, 'const a = 1')
    await key('ArrowDown')
    await sleep(60)
    const joint = await evaluate(`(() => {
      const block = document.querySelector('.cm-md-table-paragraph')
      const last = document.querySelector('.cm-md-codeblock-last')
      return [block.classList.contains('cm-md-blockquote'), Math.round((block.getBoundingClientRect().top - last.getBoundingClientRect().bottom) * 10) / 10]
    })()`)
    check('引用里代码块后的输入位置带着引用竖线，与上一行相接', joint, [true, 0])
    await key('Escape')
  }
  {
    // 普通正文在文末：本来就能接着写，不另起临时位置。
    await reset('正文末尾')
    await at(4)
    await key('ArrowDown')
    check('文末普通正文按 ↓ 不另起临时段落', [await pending(), await head()], [false, 4])
  }
  {
    // 块公式在中间：↓ 越过收尾的 $$ 到下一段。
    const doc = '$$\nx+1\n$$\n\n后文'
    await reset(doc)
    await atText(doc, 'x+1')
    await key('ArrowDown')
    check('中间的块公式：最后一行 ↓ 越过收尾 $$', [(await head()) > doc.indexOf('$$', 3) + 2, await text()], [true, doc])
  }

  // ── ⌘Enter 跳出代码块 ──────────────────────────────────────────────────────
  for (const [name, doc, word, expected] of [
    ['文末', '```js\nconst a = 1\nconst b = 2\n```', 'const a', '```js\nconst a = 1\nconst b = 2\n```\n\n正'],
    ['列表里文末', '- 列表\n\n  ```js\n  const a = 1\n  ```', 'const a', '- 列表\n\n  ```js\n  const a = 1\n  ```\n\n  正'],
    ['中间', '```js\nconst a = 1\n```\n\n后文', 'const a', '```js\nconst a = 1\n```\n\n正后文'],
  ]) {
    await reset(doc)
    await atText(doc, word)
    await key('Enter', MOD.meta)
    await type('正')
    check(`${name}代码块 ⌘Enter 跳出后打字`, await text(), F(expected))
  }

  // ── 空代码块 ────────────────────────────────────────────────────────────────
  for (const [name, doc, prefix] of [['顶层', '```js\n```', ''], ['引用里', '> ```js\n> ```', '> '], ['列表里', '- 列表\n\n  ```js\n  ```', '  ']]) {
    const source = F(doc)
    const fenceStart = source.lastIndexOf(fence)
    await reset(doc, fenceStart)
    // 点那一行空白：光标停在围栏前。
    const point = await evaluate(`(() => { const el = [...v.contentDOM.querySelectorAll('.cm-md-codeblock')].at(-1).getBoundingClientRect(); return [el.left + 80, (el.top + el.bottom) / 2] })()`)
    await click(point[0], point[1])
    check(`${name}空代码块：点空白行光标停在围栏前`, await head(), fenceStart)
    await key('ArrowRight')
    check(`${name}空代码块：→ 不进围栏`, await head(), fenceStart)
    await at(fenceStart)
    await type('正')
    check(`${name}空代码块：打字成为第一行代码`, [await text(), await head()], [source.slice(0, fenceStart) + '正\n' + prefix + fence, fenceStart + 1])
    check(`${name}空代码块：打字后收尾行收起`, (await codeLines()).map(line => line.text.trim()), ['js', '正'])
    await reset(doc, fenceStart)
    await key('Enter')
    check(`${name}空代码块：回车得到两行空代码，光标在第二行`, [await text(), await head()],
      [source.slice(0, fenceStart) + '\n' + prefix + (prefix === '> ' ? '\n> ' : '\n' + prefix) + fence, fenceStart + 1 + prefix.length])
    await reset(doc, fenceStart)
    await send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
    if (process.env.DEBUG_IME) console.log('组字中', JSON.stringify(await text()), await head(), await evaluate('v.composing'))
    await send('Input.insertText', { text: '中' })
    await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    await settle()
    if (process.env.DEBUG_IME) console.log('提交后', JSON.stringify(await text()), await head())
    check(`${name}空代码块：输入法组字写成代码`, await text(), source.slice(0, fenceStart) + '中\n' + prefix + fence)
    await reset(doc, fenceStart)
    await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', '甲\\n乙'); v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
    await settle()
    check(`${name}空代码块：粘贴多行写成代码`, await text(), source.slice(0, fenceStart) + '甲\n' + prefix + '乙\n' + prefix + fence)
    await reset(doc, fenceStart)
    await at(fenceStart)
    await type('正')
    await key('z', MOD.meta)
    check(`${name}空代码块：打字一步撤销`, await text(), source)
    await reset(doc, fenceStart)
    await key('Delete')
    check(`${name}空代码块：Delete 不删围栏`, await text(), source)
    await key('Backspace')
    check(`${name}空代码块：退格撤掉整个空块`, await text(), source.slice(0, source.indexOf(fence)))
  }

  // 逐键打出开头围栏，在回车前就检查源码和渲染结果。
  const typeMark = async (mark = fence) => {
    for (const ch of mark) {
      const params = { key: ch, code: 'Backquote', windowsVirtualKeyCode: 192, modifiers: ch === '~' ? MOD.shift : 0 }
      await send('Input.dispatchKeyEvent', { ...params, type: 'keyDown', text: ch })
      await send('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
    }
    await settle()
  }
  // 同时保留下一个列表项、独立段落和原有代码块。行尾的行内标记不能开块。
  for (const [name, before, prefix, mark = fence] of [
    ['顶层', '', ''],
    ['引用', '> ', '> '],
    ['无序空项', '- 前文\n- ', '  '],
    ['无序非空项续行', '- 前文\n  ', '  '],
    ['有序列表', '1. ', '   '],
    ['多位序号', '10. ', '    '],
    ['引用里的列表', '> - ', '>   '],
    ['列表里的引用', '- > ', '  > '],
    ['Tab 缩进的列表', '- 父项\n\t- ', '\t  '],
    ['波浪线', '- ', '  ', '~~~'],
  ]) {
    const suffix = '\n- 下面正文\n\n独立段落\n\n```js\nconst x = 1\n```\n'
    await reset(before + suffix, before.length)
    await typeMark(mark)
    for (const enter of [false, true]) {
      if (enter) await key('Enter')
      const label = name + (enter ? '回车后' : '自动配对')
      const expected = before + mark + (enter ? '\n' + prefix : '') + '\n' + prefix + mark + suffix
      const html = checkFence(label, await text(), expected)
      check(label + '保留空块、下一项、正文和原代码块', html.endsWith(
        '<li>下面正文</li>\n</ul>\n<p>独立段落</p>\n<pre><code class="language-js">const x = 1\n</code></pre>\n'
      ) && /<pre><code>\n?<\/code><\/pre>/.test(html))
    }
  }
  const item = '- 前文'
  await reset(item + '\n- 下面正文', item.length)
  await typeMark()
  checkFence('无序非空项行尾不补围栏', await text(), item + fence + '\n- 下面正文')

  const undo = () => key('z', MOD.meta)
  const redo = () => key('z', MOD.meta | MOD.shift)
  for (const [name, before, prefix, after, mark] of [
    ['顶层', '1111\n\n', '', '\n\n2222', fence],
    ['引用', '> 1111\n>\n> ', '> ', '\n>\n> 2222', fence],
    ['列表', '- 1111\n- ', '  ', '\n- 2222', fence],
    ['波浪号', '1111\n\n', '', '\n\n2222', '~~~'],
    ['四反引号', '1111\n\n', '', '\n\n2222', fence + '`'],
  ]) {
    const suffix = after + '\n\n```js\n3333\n```\n\n4444'
    const start = before.length
    const resetLine = () => reset(before + suffix, start)
    const end = '\n' + prefix + mark
    const typed = mark + 'js'
    const entered = typed + '\n' + prefix
    const expect = async (step, value, offset, block = false) => {
      const lines = await codeLines()
      const line = await evaluate(`(() => {
        const {node} = v.domAtPos(${start})
        const el = (node.nodeType === 1 ? node : node.parentElement).closest('.cm-line')
        return el && !el.querySelector('.code-copy-btn,.cm-md-codeinfo') && el.textContent
      })()`)
      checkFence('逐步 ' + name + step, [await text(), await head(), lines.map(l => l.text.trim()), block || typeof line === 'string' && line.endsWith(value.split('\n')[0])],
        [before + value + suffix, start + offset, [...(block ? [name === '列表' ? '•js' : 'js', value.includes('5555') ? '5555' : ''] : []), 'js', '3333'], true])
    }
    await resetLine()
    for (let i = 1; i <= mark.length; i++) {
      await typeMark(mark[i - 1])
      const run = mark.slice(0, i)
      await expect('第' + i + '键', run + (i < 3 ? '' : '\n' + prefix + run), i)
    }
    await type('js')
    await expect('语言', typed + end, typed.length)
    await key('Enter')
    await expect('回车', entered + end, entered.length, true)
    await undo()
    await expect('撤销回车', typed + end, typed.length)
    await undo()
    await expect('撤销输入', '', 0)
    await redo()
    await expect('重做输入', typed + end, typed.length)
    await redo()
    await expect('重做回车', entered + end, entered.length, true)
    await type('5555')
    await expect('写入', entered + '5555' + end, entered.length + 4, true)
    await resetLine()
    await typeMark(mark)
    await undo()
    await expect('直接撤销', '', 0)
    await redo()
    await expect('直接重做', mark + end, mark.length)
    if (mark.length === 3) {
      await resetLine()
      await typeMark(mark)
      for (const n of [2, 1]) {
        await key('Backspace')
        await expect('退格剩' + n, mark.slice(0, n), n)
      }
    }
    for (const action of ['ArrowDown', 'ArrowUp', '点击']) {
      await resetLine()
      await typeMark(mark)
      if (action === '点击') {
        const [x, y] = await evaluate("(() => {const p = v.coordsAtPos(v.state.doc.toString().indexOf('2222') + 1); return [p.left, (p.top+p.bottom)/2]})()")
        await click(x, y)
      } else await key(action)
      const pos = await head()
      checkFence('逐步 ' + name + action, [await text(), pos < start - before.split('\n').at(-1).length || pos > start + mark.length + end.length, (await codeLines()).map(l => l.text.trim())],
        [before + mark + end + suffix, true, [name === '列表' ? '•' : '', '', 'js', '3333']])
    }
  }
  await reset('```\n```\n\n正文')
  await evaluate('v.dispatch({selection:{anchor:0,head:3}})')
  await key('Backspace')
  checkFence('逐步 选删开头', await text(), '\n\n正文')
  await reset('目标\n\n正文')
  await evaluate("v.dispatch({changes:{from:0,to:2,insert:'```'},userEvent:'input.replace'})")
  checkFence('逐步 替换开头', await text(), '```\n```\n\n正文')
  for (const [name, initial, changes, expected, userEvent] of [
    ['程序插在已有块正前方', '```js\nx\n```\n正文', { from: 0, insert: '```\n' }, '```\n```\n```js\nx\n```\n正文'],
    ['替换空块标记前缀', '```\n```\n正文', { from: 0, insert: 'x' }, 'x```\n正文', 'input.replace'],
    ['拖入围栏', '\n正文', { from: 0, insert: fence }, '```\n```\n正文', 'input.drop'],
    ['两处替换', 'a\n正文\nb\n结尾', [{ from: 0, to: 1, insert: '```js' }, { from: 5, to: 6, insert: '~~~' }], '```js\n```\n正文\n~~~\n~~~\n结尾', 'input.replace.all'],
    ['旧未闭合块改语言', '```\n旧代码', { from: 3, insert: 'js' }, '```js\n旧代码', 'input.type'],
  ]) {
    await reset(initial)
    await evaluate(`v.dispatch(${JSON.stringify({ changes, userEvent })})`)
    checkFence('逐步 ' + name, await text(), expected)
    await undo()
    check('逐步 撤销' + name, await text(), initial)
  }
  {
    const body = '\n\n后文'
    const paired = fence + '\n' + fence + body
    await reset(body)
    await typeMark()
    checkFence('第三键就补齐围栏，光标留在开头行末', [await text(), await head()], [paired, 3])
    check('编辑中只显示文字，后文仍为正文', await codeLines(), [])
    await type('js')
    await key('Enter')
    checkFence('输入语言后回车进入空代码行，只保留一条收尾围栏', [await text(), await head()], [fence + 'js\n\n' + fence + body, 6])
    await reset(body)
    await typeMark()
    await typeMark('`')
    checkFence('第四键同步加长收尾围栏，后文仍为正文', [await text(), (await codeLines()).length], ['````\n````' + body, 0])
    await reset(body)
    await typeMark()
    await key('z', MOD.meta)
    checkFence('一次撤销整组', await text(), body)
    await redo()
    checkFence('一次重做恢复完整配对', await text(), paired)
    await typeMark('`')
    checkFence('重做后继续加长，按新长度补齐', await text(), '````\n````' + body)
    await reset(body)
    await send('Input.imeSetComposition', { text: 'abc', selectionStart: 3, selectionEnd: 3 })
    await send('Input.insertText', { text: fence })
    await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    await settle()
    checkFence('组字提交开头围栏也补齐', await text(), paired)
    await reset('\n代码\n```' + body)
    await typeMark()
    checkFence('下方未闭合的开头围栏可作收尾，不重复补', await text(), '```\n代码\n```' + body)
    check('两条围栏配成一个块，后文恢复为正文', (await codeLines()).map(line => line.text.trim()), ['', '代码'])
  }
  const paste = async value => {
    await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(value)}); v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
    await settle()
  }
  const intro = '# 复现\n\n前文\n\n'
  const below = '\n\n下面这段不应被吞进代码。\n\n- 列表项\n\n```js\nconst x = 1\n```\n\n结尾\n'
  for (const [name, before, after, prefix, language] of [
    ['第三键', intro, below, '', 'js'],
    ['输入语言再回车', intro, below, '', 'js'],
    ['粘贴开头再回车', intro, below, '', 'js'],
    ['列表里', '- ', '\n  正文\n  ```js\n  const x = 1\n  ```', '  ', 'js'],
    ['引用里原块没有语言', '> ', '\n> 正文\n> ```\n> const x = 1\n> ```', '> ', ''],
  ]) {
    await reset(before + after, before.length)
    const lang = name.endsWith('回车') ? 'js' : ''
    if (name === '粘贴开头再回车') await paste(fence)
    else await typeMark()
    if (lang) {
      await type(lang)
      await key('Enter')
    }
    checkFence(name + '不借用下方代码块的围栏', await text(), before + fence + lang + (lang ? '\n' + prefix : '') + '\n' + prefix + fence + after)
    const lines = (await codeLines()).map(line => line.text.trim())
    check(name + '保留中间正文和原代码块', [lines.length, ...lines.slice(-2)], [lang ? 4 : 2, language, 'const x = 1'])
  }
  for (const [prefix, mark, continuation] of [['- ', fence, '  '], ['> ', fence, '> '], ['', '~~~', '']]) {
    await reset(prefix, prefix.length)
    await typeMark(mark)
    checkFence(prefix + mark + ' 立即按续行前缀补齐', await text(), prefix + mark + '\n' + continuation + mark)
  }

  for (const [name, before, after] of [
    ['块公式', '$$\n', '\n$$'],
    ['属性区', '---\ntitle: a\n', '\n---\n正文'],
    ['HTML 块', '<pre>\n', '\n</pre>'],
    ['较长围栏内', '````\n', '\n````'],
    ['行内', '正文', ''],
  ]) {
    await reset(before + after, before.length)
    await typeMark()
    check(name + '不补围栏', await text(), before + fence + after)
  }
  await reset('')
  await paste(fence)
  checkFence('粘贴立即闭合', await text(), fence + '\n' + fence)
  await key('Enter')
  checkFence('粘贴后回车进入代码行', await text(), fence + '\n\n' + fence)

  // ── 开头围栏回车写入空代码行 ────────────────────────────────────────────
  for (const [name, before, typed, after] of [
    ['空文档', '', '```js', '```js\n\n```'],
    ['后面还有正文', '\n\n后文', '```js', '```js\n\n```\n\n后文'],
    ['列表项里', '- ', '```js', '- ```js\n  \n  ```'],
    ['引用里', '> ', '```js', '> ```js\n> \n> ```'],
    ['波浪线围栏', '', '~~~', '~~~\n\n~~~'],
  ]) {
    const start = F(before).indexOf('\n') === 0 ? 0 : F(before).length
    await reset(before, start)
    for (const ch of F(typed)) await send('Input.insertText', { text: ch })
    await settle()
    await key('Enter')
    const source = F(after)
    checkFence(`${name}：开头围栏回车后只有一条收尾围栏`, await text(), source)
    const fenceStart = source.indexOf('\n', source.indexOf(F(typed))) + 1 + (name === '列表项里' ? 2 : name === '引用里' ? 2 : 0)
    check(`${name}：光标在两条围栏之间`, await head(), fenceStart)
    await type('a')
    checkFence(`${name}：接着打字写进代码`, await text(), source.slice(0, fenceStart) + 'a' + source.slice(fenceStart))
  }
  {
    // 已有开头围栏时，敲的 ``` 是收尾围栏：不再补一条。
    const doc = '```js\nconst a = 1\n'
    await reset(doc, F(doc).length)
    for (const ch of fence) await send('Input.insertText', { text: ch })
    await settle()
    check('亲手敲的收尾围栏：光标还在这一行时照常显示', (await codeLines()).map(line => line.text.trim()), ['js', 'const a = 1', fence])
    await key('Enter')
    check('收尾围栏回车：不再补围栏，换到块后', await text(), F('```js\nconst a = 1\n```\n'))
    check('收尾围栏回车后：收尾行收起', (await codeLines()).map(line => line.text.trim()), ['js', 'const a = 1'])
  }

  // ── 复制：收尾行收起后，代码块的 HTML 仍完整 ────────────────────────────────
  {
    const doc = '前文\n\n```js\nconst a = 1\nconst b = 2\n```\n\n后文'
    await reset(doc)
    await evaluate('v.dispatch({selection:{anchor:0, head:v.state.doc.length}});v.focus()')
    await settle()
    const copied = await evaluate(`(() => { const dt = new DataTransfer(); v.contentDOM.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true })); return [dt.getData('text/plain'), dt.getData('text/html')] })()`)
    check('全选复制的纯文本保留收尾围栏', copied[0], F(doc))
    check('全选复制的 HTML 代码块完整', /<pre><code>const a = 1\nconst b = 2<\/code><\/pre>/.test(copied[1]) || copied[1])
  }

  // ── 隐藏的收尾围栏不受任何编辑路径影响 ────────────────────────────────────
  {
    const doc = '```js\nx\n```\n\npost'
    for (const [name, steps] of [
      ['⇧→ 选到下一段再 Delete', async () => { await key('ArrowRight', MOD.shift); await key('Delete') }],
      ['Ctrl-K 删到行尾', async () => { await key('k', MOD.ctrl) }],
    ]) {
      await reset(doc, F(doc).indexOf('x') + 1)
      await steps()
      check(`代码末尾${name}：围栏仍独占一行`, await text(), F('```js\nx\n```\npost'))
    }
    await reset(doc, F(doc).indexOf('x') + 1)
    await key('ArrowRight', MOD.shift)
    await type('Z')
    check('代码末尾 ⇧→ 选到下一段再打字：字写进代码', await text(), F('```js\nxZ\n```\npost'))
    await reset(doc)
    // 程序定位不做落点修正：光标放在看不见的围栏前面，打字也要写进代码末尾。
    await evaluate(`v.dispatch({selection:{anchor:${F(doc).lastIndexOf('```')}}});v.focus()`)
    await type('Z')
    check('程序把光标放在看不见的围栏前，打字仍写进代码末尾', await text(), F('```js\nxZ\n```\n\npost'))
  }
  {
    // 亲手敲完第一块的收尾围栏后 ⌘↓：落到第二块的收尾围栏上要挪开，豁免只给正在敲的那一条。
    const doc = '```js\nx\n\n\n~~~py\ny\n~~~'
    await reset(doc, F(doc).indexOf('x\n') + 2)
    for (const c of '```') await type(c)
    await key('ArrowDown', MOD.meta)
    await type('Z')
    check('敲完收尾围栏后 ⌘↓ 不停在下一块的围栏上', await text(), F('```js\nx\n```\n\n~~~py\nyZ\n~~~'))
  }
  {
    const doc = '> ```js\n> ```'
    await reset(doc, F(doc).lastIndexOf('```'))
    await type('Z')
    await key('z', MOD.meta)
    await key('z', MOD.meta | MOD.shift)
    await type('X')
    check('空代码块打字、撤销、重做后继续打字', await text(), F('> ```js\n> ZX\n> ```'))
  }
  {
    const doc = '```js\n```'
    await reset(doc, F(doc).lastIndexOf('```'))
    await send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 })
    await settle()
    await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    await settle()
    check('空代码块取消组字：原文不变', await text(), F(doc))
  }
  for (const [name, doc, start, expected] of [
    ['代码块紧接代码块 ⌘Enter', '```js\nx\n```\n\n```py\ny\n```', 'x', '```js\nx\n```\n\nZ\n\n```py\ny\n```'],
    ['引用里代码块紧接代码块 ⌘Enter', '> ```js\n> x\n> ```\n>\n> ```py\n> y\n> ```', 'x', '> ```js\n> x\n> ```\n>\n> Z\n>\n> ```py\n> y\n> ```'],
    ['列表里代码块紧接代码块 ⌘Enter', '- a\n\n  ```js\n  x\n  ```\n\n  ```py\n  y\n  ```', 'x', '- a\n\n  ```js\n  x\n  ```\n\n  Z\n\n  ```py\n  y\n  ```'],
    ['块公式紧挨代码块 ↓', '$$\nx+1\n$$\n```py\ny\n```', 'x+1', '$$\nx+1\n$$\n\nZ\n\n```py\ny\n```'],
  ]) {
    await reset(doc, F(doc).indexOf(start) + start.length)
    await key(name.endsWith('↓') ? 'ArrowDown' : 'Enter', name.endsWith('↓') ? 0 : MOD.meta)
    check(`${name}：下一块开头是语法，给临时输入位置`, await pending(), true)
    await type('Z')
    check(`${name}：打字新起一段`, await text(), F(expected))
  }
  {
    // 属性区里的 YAML 不是代码块：回车不补围栏，↓ 不被拉回。
    const doc = '---\nexample: |\n  ```js\n  abc\n---\n\npost'
    await reset(doc, F(doc).indexOf('js') + 2)
    await key('Enter')
    check('属性区里的围栏行回车不补收尾围栏', (await text()).split('```').length - 1, 1)
    const closed = '---\nexample: |\n  ```js\n  abc\n  ```\n---\n\npost'
    await reset(closed, F(closed).indexOf('abc') + 3)
    await key('ArrowDown')
    check('属性区里的围栏不收起，↓ 照常下移', await head() > F(closed).indexOf('abc') + 3, true)
  }
  {
    const doc = '> ```js\n> x\n> ```\n'
    await reset(doc, F(doc).indexOf('x') + 1)
    await key('ArrowDown')
    await type('Z')
    check('文末带换行的引用代码块 ↓ 后打字仍在引用里', await text(), F('> ```js\n> x\n> ```\n>\n> Z\n'))
    await reset(doc, F(doc).indexOf('x') + 1)
    await key('ArrowDown')
    await key('Escape')
    check('文末带换行时 Esc 回到代码行', await head(), F(doc).indexOf('x') + 1)
  }
  for (const [name, doc, word, expected] of [
    ['引用', '> 引用\n', '引用', '> 引用\n\nZ\n'],
    ['列表', '- 列表\n', '列表', '- 列表\n\nZ\n'],
  ]) {
    // 文件末尾的空行上打字会被懒续行接回引用、列表里，按到底处理。
    await reset(doc, F(doc).indexOf(word) + word.length)
    await key('ArrowDown')
    await type('Z')
    check(`文末带换行的${name} ↓ 后打字新起一段`, await text(), F(expected))
  }
  {
    const doc = '- a\n\n  ```js\n  x\n  ```'
    await reset(doc, F(doc).indexOf('x') + 1)
    await key('ArrowDown')
    await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'A\\n\\nB'); document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
    await settle()
    check('列表里代码块后的临时输入位置粘贴多行：每行都留在列表里', await text(), F('- a\n\n  ```js\n  x\n  ```\n\n  A\n\n  B'))
  }
  for (const [name, keyName, modifiers] of [['↓', 'ArrowDown', 0], ['⌘Enter', 'Enter', MOD.meta]]) {
    const doc = '```js\ncode'
    await reset(doc, F(doc).length)
    await key(keyName, modifiers)
    await type('Z')
    checkFence(`未闭合的代码块 ${name} 离开：先补收尾围栏再新起一段`, await text(), F('```js\ncode\n```\n\nZ'))
  }

  // ── 按坐标的编辑、相邻块、输入法提交、粘贴围栏 ──────────────────────────
  {
    const doc = '~~~js\nabc\n~~~\n\npost\n\ntarget\n\nlater'
    await reset(doc, 7)
    for (let i = 0; i < 3; i++) await key('ArrowRight', MOD.shift)
    // 只看 dragstart 有没有被拦；没拦住时编辑器进入拖动状态，补一个 dragend 收尾，免得影响后面的输入。
    const dragFrom = "(() => { const line = v.contentDOM.querySelector('.cm-line'); const e = new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }); line.dispatchEvent(e); line.dispatchEvent(new DragEvent('dragend', { bubbles: true })); return e.defaultPrevented })()"
    check('跨过看不见的围栏的选区拖不起来', await evaluate(dragFrom), true)
    await evaluate('v.dispatch({ selection: { anchor: 6, head: 8 } })')
    check('代码里的选区照常能拖', await evaluate(dragFrom), false)
    const lines = '~~~js\nabc\n~~~\n\npost'
    await reset(lines, 8)
    await key('ArrowDown', MOD.alt)
    check('⌥↓ 挪最后一行代码不跨过看不见的围栏', await text(), lines)
    const replace = '~~~js\nx\n~~~\n\npost'
    await reset(replace)
    await evaluate("v.dispatch({ changes: [{ from: 0, to: 3, insert: '```' }, { from: 8, to: 11, insert: '```' }], userEvent: 'input.replace.all' })")
    check('全部替换按匹配坐标改两条围栏', await text(), '```js\nx\n```\n\npost')
  }
  for (const [name, doc, expected] of [
    ['块间', '~~~js\nx\n~~~\n~~~py\ny\n~~~', '~~~js\nx\n~~~\n\nZQ\n\n~~~py\ny\n~~~'],
    ['文末', '~~~js\nx\n~~~', '~~~js\nx\n~~~\n\nZQ'],
  ]) {
    await reset(doc, 7)
    await key('Enter', MOD.meta)
    await type('Z')
    await evaluate('v.focus()')
    await key('z', MOD.meta)
    await key('z', MOD.meta | MOD.shift)
    await type('Q')
    check(`${name}临时输入位置写入后撤销、重做，再打字接在后面`, await text(), expected)
  }
  for (const [name, doc, at, expected] of [
    ['半角 >', '~~~js\n~~~', 6, '~~~js\n>\n~~~'],
    ['空格', '~~~js\n~~~', 6, '~~~js\n \n~~~'],
    ['引用里半角 >', '> ~~~js\n> ~~~', 10, '> ~~~js\n> >\n> ~~~'],
  ]) {
    const char = name.includes('空格') ? ' ' : '>'
    await reset(doc, at)
    await send('Input.imeSetComposition', { text: char, selectionStart: 1, selectionEnd: 1 })
    await settle()
    await send('Input.insertText', { text: char })
    await settle()
    check(`空代码块输入法提交${name}：保留提交的字`, await text(), expected)
  }
  {
    const doc = '~~~js\nx\n    '
    await reset(doc, doc.length)
    await key('ArrowDown')
    await type('Z')
    checkFence('未闭合代码块末行有缩进：另起一行补收尾围栏', await text(), '~~~js\nx\n    \n~~~\n\nZ')
  }
  for (const [name, doc, at, keyName, modifiers, expected] of [
    ['下一块是列表项里的代码块', '~~~js\nx\n~~~\n- ~~~py\n  y\n  ~~~', 7, 'Enter', MOD.meta, '~~~js\nx\n~~~\n\nZ\n\n- ~~~py\n  y\n  ~~~'],
    ['块公式后是列表项里的代码块', '$$\nx+1\n$$\n- ~~~py\n  y\n  ~~~', 6, 'ArrowDown', 0, '$$\nx+1\n$$\n\nZ\n\n- ~~~py\n  y\n  ~~~'],
    ['下一块是标题', '~~~js\nx\n~~~\n# title', 7, 'Enter', MOD.meta, '~~~js\nx\n~~~\n# Ztitle'],
    ['引用里下一块是标题', '> ~~~js\n> x\n> ~~~\n>\n> # title', 11, 'Enter', MOD.meta, '> ~~~js\n> x\n> ~~~\n>\n> # Ztitle'],
  ]) {
    await reset(doc, at)
    await key(keyName, modifiers)
    await type('Z')
    check(`跳出代码块，${name}：不改动下一块的标记`, await text(), expected)
  }
  for (const [name, doc, at, paste, expected] of [
    ['空代码块', '~~~js\n~~~\n\nAFTER', 6, 'A\n~~~\nB', '~~~~js\nA\n~~~\nB\n~~~~\n\nAFTER'],
    ['代码行末', '~~~js\nx\n~~~\n\nAFTER', 7, '\n~~~~\nB', '~~~~~js\nx\n~~~~\nB\n~~~~~\n\nAFTER'],
  ]) {
    await reset(doc, at)
    await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(paste)}); v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
    await settle()
    checkFence(`${name}粘贴含同样围栏的内容：外层围栏加长，后文不被吞`, await text(), expected)
  }
  {
    const doc = '~~~js\nx\n~~~\n~~~py\ny\n~~~'
    await reset(doc, 7)
    await key('Enter', MOD.meta)
    await key('ArrowUp')
    check('块间临时输入位置 ↑ 回到上面的代码', [await pending(), await head()], [false, 7])
    await reset(doc, 7)
    await key('Enter', MOD.meta)
    await key('ArrowDown')
    check('块间临时输入位置 ↓ 进到下一块的第一行代码', [await pending(), await head()], [false, F(doc).indexOf('\ny\n') + 1])
    const two = '~~~js\nx\ny\n~~~'
    await reset(two, 7)
    await key('Enter', MOD.meta)
    await key('Escape')
    check('文末代码块 ⌘Enter 后 Esc 回到原来的行', await head(), 7)
  }

  // ── 代码块里拼出能闭合它的围栏行 ─────────────────────────────────────────
  for (const [name, doc, select, paste, typed, expected] of [
    ['有序列表里粘贴', '100. ~~~js\n     abc\n     ~~~\n\nPOST', ['abc', 3, 3], '\n~~~\nmore', null, '100. ~~~~js\n     abc\n     ~~~\n     more\n     ~~~~\n\nPOST'],
    ['选中后粘贴拼成围栏', '~~~js\n~zzz\n~~~\n\nPOST', ['zzz', 0, 3], '~~\nnew', null, '~~~~js\n~~~\nnew\n~~~~\n\nPOST'],
    ['空代码块里连打三个 ~', '~~~js\n~~~\n\nPOST', null, null, '~~~', '~~~~js\n~~~\n~~~~\n\nPOST'],
  ]) {
    const source = F(doc)
    await reset(doc, select ? source.indexOf(select[0]) + select[1] : source.lastIndexOf('~~~'))
    if (select) await evaluate(`v.dispatch({ selection: { anchor: ${source.indexOf(select[0])}, head: ${source.indexOf(select[0]) + select[2]} } })`)
    if (select && select[1] === select[2]) await evaluate(`v.dispatch({ selection: { anchor: ${source.indexOf(select[0]) + select[1]} } })`)
    if (paste) {
      await evaluate(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(paste)}); v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) })()`)
      await settle()
    }
    if (typed) for (const c of typed) await type(c)
    checkFence(`${name}：外层围栏加长，后文不被吞`, await text(), F(expected))
  }
  {
    const doc = '~~~js\nx\n~~~\n~~~py\ny\n~~~\n\nPOST'
    await reset(doc, 7)
    await key('Enter', MOD.meta)
    await key('ArrowDown')
    await type('Q')
    check('块间临时输入位置 ↓ 进到下一块的第一行代码', await text(), F('~~~js\nx\n~~~\n~~~py\nQy\n~~~\n\nPOST'))
  }
  for (const [name, keyName, modifiers] of [['⌘Enter', 'Enter', MOD.meta], ['↓', 'ArrowDown', 0]]) {
    const doc = '> ~~~js\n> x\n'
    await reset(doc, 11)
    await key(keyName, modifiers)
    check(`文末带换行的未闭合引用代码块 ${name}：只给临时输入位置`, [await pending(), await text()], [true, F(doc)])
    await type('Q')
    checkFence(`文末带换行的未闭合引用代码块 ${name} 后打字：补围栏，留在引用里`, await text(), F('> ~~~js\n> x\n> ~~~\n>\n> Q\n'))
  }
  for (const [name, doc, at, expected] of [
    ['同缩进的兄弟列表项之间', '- parent\n  - ~~~js\n    x\n    ~~~\n  - ~~~go\n    y\n    ~~~', 'x', '- parent\n  - ~~~js\n    x\n    ~~~\n\n  Q\n\n  - ~~~go\n    y\n    ~~~'],
    ['下一块是空标题', '~~~js\nx\n~~~\n##', 'x', '~~~js\nx\n~~~\n\nQ\n\n##'],
  ]) {
    await reset(doc, F(doc).indexOf(at) + 1)
    await key('Enter', MOD.meta)
    await type('Q')
    check(`跳出代码块，${name}：新段落写在共同的容器里`, await text(), F(expected))
  }

  // ── 编辑不打乱代码块的结构 ───────────────────────────────────────────────
  // [名称, 原文, 选区起点, 选区终点（位置，或 [字, 偏移]）, 输入（字符或 Backspace）, 期望]
  for (const [name, doc, anchor, head, input, expected] of [
    ['有序列表里拼出同缩进的围栏：外层加长', '123. ~~~js\n     ~~\n      ~~~\n\nPOST', 13, 13, '~', '123. ~~~~js\n     ~~~\n      ~~~~\n\nPOST'],
    ['跨两个代码块选中后打字：合成一块', '~~~js\nabc\n~~~\n\n~~~py\ndef\n~~~\n\nPOST', ['abc', 1], ['def', 1], 'X', '~~~js\naXef\n~~~\n\nPOST'],
    ['围栏更长的代码块跨块退格：收尾围栏配回', '~~~~js\nabc\n~~~~\n\n~~~py\ndef\n~~~\n\nPOST', ['abc', 1], ['def', 1], 'Backspace', '~~~~js\naef\n~~~~\n\nPOST'],
    ['从引用里的代码块删到顶层代码块：收尾围栏留在引用里', '> ~~~js\n> abc\n> ~~~\n\n~~~py\ndef\n~~~\n\nPOST', ['abc', 1], ['def', 1], 'X', '> ~~~js\n> aXef\n> ~~~\n\nPOST'],
    ['从正文删进代码块：没了开头的收尾围栏一起删掉', 'PRE\n\n~~~js\nabc\n~~~\n\nPOST', 1, ['abc', 1], 'Backspace', 'Pbc\n\nPOST'],
    ['选到隐藏围栏后面再打 ~ 拼出围栏：外层加长', '~~~js\n~~X\n~~~\n\nPOST', ['X'], ['POST'], '~', '~~~~js\n~~~\n~~~~\nPOST'],
    ['属性区里打字只改光标处', '---\nexample: |\n  ~~~js\n  ~~\n  ~~~\n---\n\nPOST', ['  ~~\n', 4], ['  ~~\n', 4], '~', '---\nexample: |\n  ~~~js\n  ~~~\n  ~~~\n---\n\nPOST'],
  ]) {
    const pos = p => typeof p === 'number' ? p : doc.indexOf(p[0]) + (p[1] ?? 0)
    await reset(doc)
    await evaluate(`v.dispatch({ selection: { anchor: ${pos(anchor)}, head: ${pos(head)} } })`)
    if (input === 'Backspace') await key('Backspace')
    else await type(input)
    checkFence(name, await text(), expected)
  }

  // ── 跳出代码块、块公式的落点 ─────────────────────────────────────────────────
  // [名称, 原文, 光标所在的字, 按键, 期望]
  for (const [name, doc, word, keyName, expected] of [
    ['下一块是缩进的代码块：不写进缩进里', '~~~\nx\n~~~\n  ~~~go\nabc\n~~~', 'x', '⌘Enter', '~~~\nx\n~~~\n\nQ\n\n  ~~~go\nabc\n~~~'],
    ['下一块是缩进的标题：写进标题正文', '~~~js\nx\n~~~\n  # title', 'x', '⌘Enter', '~~~js\nx\n~~~\n  # Qtitle'],
    ['引用被空行结束的未闭合代码块：写在引用结束处', '> ~~~\n> x\n\n', 'x', '↓', '> ~~~\n> x\n> ~~~\n>\n> Q\n\n'],
    ['以换行结尾的未闭合代码块 ↓：补围栏后新起一段', '~~~\nx\n', 'x', '↓', '~~~\nx\n~~~\n\nQ'],
    ['Tab 缩进的列表项：新段落前缀按列宽对齐', '-\ta\n\n\t~~~js\n\tx\n\t~~~\n\n\t~~~py\n\ty\n\t~~~', 'x', '⌘Enter', '-\ta\n\n\t~~~js\n\tx\n\t~~~\n\n    Q\n\n\t~~~py\n\ty\n\t~~~'],
    ['两行块公式 ↓：越过收尾定界符并保持原列', '$$ x\n$$\n\nPOST', 'x', '↓', '$$ x\n$$\n\nPOSQT'],
    ['文末带换行的顶层代码块 ⌘Enter：和 ↓ 一样落到末尾空行', '~~~\nx\n~~~\n', 'x', '⌘Enter', '~~~\nx\n~~~\nQ'],
    ['缩进代码块 ⌘Enter 跳出', '    abc', 'abc', '⌘Enter', '    abc\n\nQ'],
    ['跳到待办事项时 ⌘Enter 不切换勾选', '~~~\nx\n~~~\n\n- [ ] task', 'x', '⌘Enter', '~~~\nx\n~~~\n\n- [ ] Qtask'],
  ]) {
    await reset(doc, doc.indexOf(word) + word.length)
    await key(keyName === '↓' ? 'ArrowDown' : 'Enter', keyName === '↓' ? 0 : MOD.meta)
    await type('Q')
    checkFence(`跳出：${name}`, await text(), expected)
  }
  for (const [name, doc, expected] of [
    ['下一块是单行块公式：不落到块外', '~~~js\nx\n~~~\n$$ y $$\nPOST', null],
    ['下一块收尾围栏缩进更多：落在第一行代码开头', '~~~js\nx\n~~~\n~~~py\ny\n  ~~~', '~~~js\nx\n~~~\n~~~py\nQy\n  ~~~'],
  ]) {
    await reset(doc, doc.indexOf('x') + 1)
    await key('Enter', MOD.meta)
    await key('ArrowDown')
    await type('Q')
    if (expected) check(`临时输入位置 ↓ 进下一块，${name}`, await text(), expected)
    else check(`临时输入位置 ↓ 进下一块，${name}`, (await text()).includes('QPOST'), false)
  }

  // ── 历史 ────────────────────────────────────────────────────────────────────
  {
    const doc = '```js\nconst a = 1\n```'
    await reset(doc)
    await atText(doc, 'const a = 1')
    await key('ArrowDown')
    await type('正')
    await evaluate('v.focus()')
    await key('z', MOD.meta)
    check('文末新起的段落一步撤销', await text(), F(doc))
  }

} finally {
  socket?.close()
  stopVerifyApp(udd)
  app.kill()
}
if (failures.length) {
  console.log(`\n${failures.length} 项失败：\n- ` + failures.join('\n- '))
  process.exit(1)
}
console.log(`\n代码块围栏验收通过：${count} 项。`)
